// 截图/临时文件保留策略：只留最近 N 个，其余立即删除。
// 用户要求（m01178 / m01563 / m01888）：视觉操作的截图随用随删，测试文件别留，防止占空间；
// 识屏（视觉识别）用的截图一律不留，崩在中间产生的残留也要在下一次识屏时清掉。
import { readdirSync, statSync, rmSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const SHOT_EXT = /\.(png|jpe?g|webp)$/i;

/** 只保留 dir 下最近 keep 张截图（按修改时间倒序），其余删除。返回删除数量。 */
export function pruneShots(dir: string, keep = 20): number {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const rows: Array<{ p: string; t: number }> = [];
  for (const n of names) {
    if (!SHOT_EXT.test(n)) continue;
    const p = join(dir, n);
    try {
      rows.push({ p, t: statSync(p).mtimeMs });
    } catch {
      /* 文件刚被别处删掉就算了 */
    }
  }
  if (rows.length <= keep) return 0;
  rows.sort((a, b) => b.t - a.t);
  let n = 0;
  for (const r of rows.slice(keep)) {
    try {
      rmSync(r.p, { force: true });
      n++;
    } catch {
      /* 删不掉不影响主流程 */
    }
  }
  return n;
}

/**
 * 按前缀只保留最近 keep 张截图（用户要求：所有视觉方案的截图，电脑上最多 5 张，超出立刻删）。
 * 与 pruneShots 的区别：只碰匹配前缀的文件，避免误删同目录下别的程序的文件（tmpdir 尤其危险）。
 */
export function pruneShotsByPrefix(dir: string, prefix: string, keep = 5): number {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const rows: Array<{ p: string; t: number }> = [];
  for (const n of names) {
    if (!SHOT_EXT.test(n)) continue;
    if (prefix && !n.startsWith(prefix)) continue;
    const p = join(dir, n);
    try {
      rows.push({ p, t: statSync(p).mtimeMs });
    } catch {
      /* 文件刚被别处删掉就算了 */
    }
  }
  if (rows.length <= keep) return 0;
  rows.sort((a, b) => b.t - a.t);
  let n = 0;
  for (const r of rows.slice(keep)) {
    try {
      rmSync(r.p, { force: true });
      n++;
    } catch {
      /* 删不掉不影响主流程 */
    }
  }
  return n;
}

/** 清掉 dir 下「匹配前缀 + 超过 maxAgeMs」的截图（处理上次崩溃留下的残留）。返回删除数量。 */
export function pruneShotsByAge(dir: string, prefix: string, maxAgeMs = 10 * 60 * 1000): number {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const now = Date.now();
  let n = 0;
  for (const name of names) {
    if (!SHOT_EXT.test(name)) continue;
    if (prefix && !name.startsWith(prefix)) continue;
    const p = join(dir, name);
    try {
      if (now - statSync(p).mtimeMs < maxAgeMs) continue;
      rmSync(p, { force: true });
      n++;
    } catch {
      /* 删不掉不影响主流程 */
    }
  }
  return n;
}

/** 删掉单个临时文件（用完即删用）。 */
export function disposeFile(p: string): boolean {
  try {
    rmSync(p, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 定时清扫截图目录：超过 maxAgeMs 的必删，剩下的按「每目录最多 keepPerDir 张」保留最新的。
 * 用于空闲循环每小时扫一次 data 根、runtime/platform1-web、runtime/platform1-toolkit-data，
 * 保证调试/失败截图不会越堆越大（用户明确要求：这类截图不要长期留在电脑里）。
 * 登录二维码（login-qrcode*）是功能文件，白名单跳过。
 */
export function sweepScreenshotDirs(
  dirs: string[],
  opts: { maxAgeMs?: number; keepPerDir?: number; protect?: RegExp } = {},
): { removed: number; bytes: number } {
  const maxAgeMs = Math.max(0, Number(opts.maxAgeMs ?? 24 * 3_600_000));
  const keepPerDir = Math.max(0, Number(opts.keepPerDir ?? 1));
  const protect = opts.protect ?? /(login-qrcode|qrcode-crop|avatar|selfie)/i;
  const now = Date.now();
  let removed = 0;
  let bytes = 0;
  for (const dir of dirs) {
    if (!dir) continue;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const rows: Array<{ p: string; t: number; size: number }> = [];
    for (const n of names) {
      if (!SHOT_EXT.test(n) || protect.test(n)) continue;
      const p = join(dir, n);
      try {
        const st = statSync(p);
        if (st.isFile()) rows.push({ p, t: st.mtimeMs, size: st.size });
      } catch {
        /* 刚被删掉就算了 */
      }
    }
    rows.sort((a, b) => b.t - a.t); // 新的在前
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!(now - r.t > maxAgeMs || i >= keepPerDir)) continue;
      try {
        rmSync(r.p, { force: true });
        removed++;
        bytes += r.size;
      } catch {
        /* 删不掉不影响主流程 */
      }
    }
  }
  return { removed, bytes };
}

/**
 * 目录按「文件数 + 总体积」双上限淘汰（旧的先删）。
 * 用于 textcard / voice-segs 这类「每次运行都产出一个文件」的目录，避免长期只增不减。
 */
export function pruneDirBudget(dir: string, opts: { keep?: number; maxBytes?: number } = {}): number {
  const keep = Math.max(1, Number(opts.keep ?? 50));
  const maxBytes = Math.max(0, Number(opts.maxBytes ?? 0));
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const rows: Array<{ p: string; t: number; size: number }> = [];
  for (const n of names) {
    const p = join(dir, n);
    try {
      const st = statSync(p);
      if (!st.isFile()) continue;
      rows.push({ p, t: st.mtimeMs, size: st.size });
    } catch {
      /* 刚被删掉就算了 */
    }
  }
  if (rows.length <= 1) return 0;
  rows.sort((a, b) => b.t - a.t); // 新的在前
  let total = rows.reduce((s, r) => s + r.size, 0);
  let n = 0;
  // 从最旧的开始删：要么超出个数上限，要么超出体积上限
  for (let i = rows.length - 1; i >= 0; i--) {
    const over = i >= keep || (maxBytes > 0 && total > maxBytes);
    if (!over) break;
    try {
      rmSync(rows[i].p, { force: true });
      total -= rows[i].size;
      n++;
    } catch {
      /* 删不掉不影响主流程 */
    }
  }
  return n;
}

/**
 * 按目录预算淘汰子目录（旧的整体删掉）。
 * 用于 runtime/voice-segs 这类「每次合成建一个时间戳子目录」的结构。
 */
export function pruneSubdirBudget(dir: string, opts: { keepDirs?: number; maxBytes?: number } = {}): number {
  const keepDirs = Math.max(1, Number(opts.keepDirs ?? 10));
  const maxBytes = Math.max(0, Number(opts.maxBytes ?? 0));
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const rows: Array<{ p: string; t: number; size: number }> = [];
  for (const n of names) {
    const p = join(dir, n);
    let total = 0;
    try {
      if (!statSync(p).isDirectory()) continue;
      const stack = [p];
      while (stack.length) {
        const cur = stack.pop() as string;
        for (const c of readdirSync(cur)) {
          const q = join(cur, c);
          const st = statSync(q);
          if (st.isDirectory()) stack.push(q);
          else total += st.size;
        }
      }
      rows.push({ p, t: statSync(p).mtimeMs, size: total });
    } catch {
      /* 读不到就跳过 */
    }
  }
  if (rows.length <= 1) return 0;
  rows.sort((a, b) => b.t - a.t);
  let sum = rows.reduce((s, r) => s + r.size, 0);
  let n = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const over = i >= keepDirs || (maxBytes > 0 && sum > maxBytes);
    if (!over) break;
    try {
      rmSync(rows[i].p, { recursive: true, force: true });
      sum -= rows[i].size;
      n++;
    } catch {
      /* 删不掉不影响主流程 */
    }
  }
  return n;
}

/**
 * 清浏览器 profile 里纯缓存/遥测目录（登录态不在这里：Cookies、Local Storage、IndexedDB 都保留）。
 * 平台1 profile 已长到 1.09GB，其中 Cache 359MB + Code Cache 65MB + component_crx_cache 201MB
 * + ProvenanceData 169MB + BrowserMetrics 80MB + Crashpad 60MB 都是可再生成的。
 * 返回删掉的目录数；Edge 正在用这个 profile 时删除会失败（不影响登录态）。
 */
export function pruneProfileCaches(profileDir: string): number {
  const targets = [
    'Default/Cache',
    'Default/Code Cache',
    'Default/GPUCache',
    'Default/DawnGraphiteCache',
    'Default/DawnWebGPUCache',
    'component_crx_cache',
    'ProvenanceData',
    'BrowserMetrics',
    'Crashpad',
    'GrShaderCache',
    'ShaderCache',
  ];
  let n = 0;
  for (const rel of targets) {
    const p = join(profileDir, ...rel.split('/'));
    try {
      if (!statSync(p).isDirectory()) continue;
      rmSync(p, { recursive: true, force: true });
      n++;
    } catch {
      /* 正在被浏览器使用就跳过 */
    }
  }
  return n;
}

/**
 * JSONL 追加日志按体积滚动：超过 maxBytes 就只保留最后 keepLines 行（先写 tmp 再 rename，避免写坏）。
 * 用于 runtime/link-heartbeat.jsonl、proactive-run.jsonl、console-supervisor.log 这类只追加的文件。
 */
export function rotateJsonl(file: string, maxBytes: number, keepLines = 800): boolean {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    const tail = lines.slice(Math.max(0, lines.length - keepLines)).join('\n') + '\n';
    const tmp = `${file}.rotating`;
    writeFileSync(tmp, tail, 'utf8');
    try {
      renameSync(tmp, file);
    } catch {
      // Windows 上日志文件常被 cmd 重定向/其它进程持有句柄，rename 会 EPERM：
      // 退化成原地覆盖（截断后写回最后 N 行），句柄仍可继续追加。
      writeFileSync(file, tail, 'utf8');
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 临时文件删不掉也没关系 */
      }
    }
    return true;
  } catch {
    return false;
  }
}


