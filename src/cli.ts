#!/usr/bin/env node
/**
 * CLI（里程碑 A）
 *   serve [--port 7420] [--root <dir>]   起 Web 面板 + API
 *   chat  [--root <dir>]                 终端对话
 *   run <text>                           单轮
 *   selftest                             自检（等同 test/smoke.ts）
 */

import { homedir } from 'node:os';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Engine } from './core/pipeline.ts';
import { serve } from './server.ts';
import { openBrowser } from './open.ts';
import {
  pidPath,
  readPidFile,
  writePidFile,
  clearPidFile,
  pidAlive,
  pidOnPort,
  procInfo,
  describePort,
  stopOwnConsole as stopOwnConsoleRaw,
  type PidFile,
} from './core/procmgr.ts';

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** 读这个安装的访问 token（CLI 侧用） */
async function readTokenFor(root: string): Promise<string> {
  const { resolveToken } = await import('./core/auth.ts');
  return resolveToken(root);
}

/**
 * 只杀“本控制台”：全部核验在 core/procmgr.ts 里（pid 文件 → 存活 → 命令行 → 端口 → health），
 * 任一不满足就不杀；平台3桥 / 平台3 / 其它 dsh 实例一律不碰。
 */
async function stopOwnConsole(root: string): Promise<{ stopped: boolean; detail: string; checks?: unknown }> {
  const tok = await readTokenFor(root);
  return stopOwnConsoleRaw(root, async (port) => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-persona-token': tok } });
      if (!r.ok) return false;
      const j = (await r.json()) as { ok?: boolean };
      return !!j.ok;
    } catch {
      return false;
    }
  });
}

/** 探测某个端口上是不是我们的控制台；带 token 才算 200，未认证但返回我们的 401 也算“在场” */
async function probeConsole(port: number, token?: string): Promise<{ ok: boolean; url: string; error?: string }> {
  const url = `http://127.0.0.1:${port}`;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1200);
    const headers: Record<string, string> = token ? { 'x-persona-token': token } : {};
    const r = await fetch(`${url}/api/health`, { signal: ac.signal, headers });
    clearTimeout(timer);
    if (r.ok) {
      const j = (await r.json()) as { ok?: boolean };
      return { ok: !!j.ok, url, error: j.ok ? undefined : 'bad_body' };
    }
    if (r.status === 401) {
      const body = await r.text();
      // 我们的 401 带固定形状；别的服务不会这样回答
      if (body.includes('unauthorized')) return { ok: true, url, error: 'needs_token' };
    }
    return { ok: false, url, error: `http_${r.status}` };
  } catch (e) {
    return { ok: false, url, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 端口是否被任意进程占用（仅用于换端口决策） */
async function isPortBusy(port: number): Promise<boolean> {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.once('listening', () => srv.close(() => resolve(false)));
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * 就绪判定：`/api/health` **连续 3 次**返回 200（间隔 200ms）才弹浏览器；
 * 8 秒仍未就绪则只打印地址，绝不乱弹。
 */
function openWhenReady(base: string, openUrl: string, token: string, timeoutMs = 8000): void {
  const deadline = Date.now() + timeoutMs;
  let streak = 0;
  const tick = async () => {
    try {
      const r = await fetch(base + '/api/health', { headers: { 'x-persona-token': token } });
      streak = r.ok ? streak + 1 : 0;
    } catch {
      streak = 0;
    }
    if (streak >= 3) {
      const b = openBrowser(openUrl);
      console.log(b.ok ? `  已在浏览器打开: ${openUrl}` : `  自动打开失败（${b.detail}），请手动访问: ${openUrl}`);
      return;
    }
    if (Date.now() > deadline) {
      console.log(`  服务未在 ${timeoutMs}ms 内连续就绪，未自动弹窗。请手动打开: ${openUrl}`);
      return;
    }
    setTimeout(tick, 200);
  };
  void tick();
}

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

/** 启动根目录：显式 --root > PERSONA_ROOT > 上次切换写下的启动指针 > 默认 */
async function resolveRoot(): Promise<string> {
  const explicit = arg('root') ?? process.env.PERSONA_ROOT;
  if (explicit) return explicit;
  const bp =
    process.env.PERSONA_BOOTSTRAP ??
    join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'persona-agent', 'pointer.json');
  try {
    const j = JSON.parse(await readFile(bp, 'utf8')) as { memoryRoot?: string };
    if (j.memoryRoot) return j.memoryRoot;
  } catch {
    /* 没有指针就用默认 */
  }
  return join(homedir(), '.persona-agent');
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'serve';

  // 解包/全局安装后第一件事就是敲 --help / --version：这两个不能报「未知命令」
  if (cmd === '--help' || cmd === '-h' || cmd === 'help' || cmd === '--version' || cmd === '-v') {
    const pj = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    if (cmd === '--version' || cmd === '-v') { console.log(pj.version ?? '0.0.0'); return; }
    console.log(`persona-agent ${pj.version ?? ''} — 本地优先的陪伴型 Agent

用法: persona-agent <命令> [选项]

  serve    [--port 7420] [--root <数据目录>] [--no-open]   起 Web 控制台 + API（默认命令）
  doctor                                                  环境自检（node / python / ffmpeg / 端口 / 数据目录）
  chat     [--root <目录>]                                终端对话
  run <text> [--root <目录>]                              单轮对话后退出
  selftest                                                端到端自检（会真的跑一轮对话并写一条记忆）
  sessions | backups | backup | restore | export | fold | consolidate   维护命令，详见 README

数据目录默认 ~/.persona-agent（Windows: C:\\Users\\<你>\\.persona-agent）；
要换目录用 --root <目录>，或设环境变量 PERSONA_ROOT。`);
    return;
  }

  const root = await resolveRoot();

  if (cmd === 'serve') {
    const wantPort = Number(arg('port', '7420'));
    const silent = hasFlag('no-open');

    // 端口已被占用时：如果占用者是本控制台（health 正常）就直接复用并弹窗，不再起第二个实例
    const existingTok = await readTokenFor(root);
    const existing = await probeConsole(wantPort, existingTok);
    if (existing.ok) {
      const openUrl = existing.url + '/?token=' + encodeURIComponent(existingTok);
      console.log(`控制台已在运行: ${existing.url}（不会再启动第二个实例）`);
      if (!silent) openWhenReady(existing.url, openUrl, existingTok);
      else console.log(`  已跳过自动打开（--no-open）；地址: ${openUrl}`);
      return;
    }

    // 端口占用但不是本控制台 → 顺延找一个空闲端口
    let port = wantPort;
    for (let i = 0; i < 10; i++) {
      const p = wantPort + i;
      const probe = await probeConsole(p, existingTok);
      if (!probe.ok && !(await isPortBusy(p))) {
        port = p;
        break;
      }
      if (probe.ok) {
        console.log(`控制台已在 ${p} 运行: ${probe.url}`);
        if (!silent) openWhenReady(probe.url, probe.url + '/?token=' + encodeURIComponent(existingTok), existingTok);
        return;
      }
    }

    const occupant = await pidOnPort(port);
    if (occupant && occupant !== process.pid) {
      const tokCheck = await readTokenFor(root);
      let ours = false;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-persona-token': tokCheck } });
        ours = r.ok;
      } catch {
        ours = false;
      }
      if (!ours) {
        console.error(`端口 ${port} 已被 PID ${occupant} 占用（不是本控制台），未做任何处理。可改用 --port 指定其它端口。`);
        process.exit(1);
      }
    }
    // 2026-11-21 开源分发：第一次跑到一台新电脑上（或别人用 Ollama / llama.cpp / vLLM），
    // 配置里模型名是空的 → 先按常见端口探一遍，探到就把 baseUrl + 模型名填好；
    // 否则用户打开控制台只会看到「连不上大脑」，还以为程序坏了。
    // 注意：必须放在 serve 之后 —— settings.json 是引擎初始化时才落盘的。
    const busy = await pidOnPort(port);
    if (busy && busy !== process.pid) {
      const tokB = await readTokenFor(root);
      let ours = false;
      try { ours = (await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-persona-token': tokB } })).ok; } catch { ours = false; }
      if (!ours) { console.error(`端口 ${port} 已被 PID ${busy} 占用（不是本控制台）。按约定不换端口、不杀进程。`); process.exit(1); }
    }
    const s = await serve({ memoryRoot: root, port, open: !silent });
    // 2026-11-21 开源分发：serve 之后 settings.json 一定存在了 → 这时再探本机推理服务，
    // 探到就把 baseUrl + 模型名填好（只填空位，不覆盖用户已填的）。
    // 没有这一步，新用户（尤其用 Ollama 的人）打开只会看到「连不上大脑」。
    try {
      const { autofillProvider } = await import('./core/firstrun.ts');
      const af = await autofillProvider(root);
      if (af.changed) console.log(`  已自动识别本机模型服务：${af.detail}（${af.baseUrl}）`);
      else if (af.detail === 'no_local_backend') {
        console.log('  提示：没探到本机模型服务。支持 LM Studio 1234 / Ollama 11434 / llama.cpp 8080 / vLLM 8000；');
        console.log('       打开控制台后在「设置 → 模型服务」里填地址和模型名，或直接配在线 API。');
      }
    } catch {
      /* 探测失败不该挡住启动 */
    }
    // ── 崩溃/未捕获异常：先落盘再退出，交给外层 supervisor 拉起（7x24 的前提）──
    // 不吞异常继续跑：状态可能已经不一致，重启一个干净的进程比带病运行更可靠。
    try {
      const { logCrash, agentHeartbeat } = await import('./core/selfheal.ts');
      const crashDir = join(root, 'runtime');
      process.on('uncaughtException', (err) => {
        logCrash(crashDir, 'uncaughtException', err);
        console.error('[persona-agent] 未捕获异常，已写 runtime/crash.log，进程退出等待 supervisor 重启：', err instanceof Error ? err.message : String(err));
        setTimeout(() => process.exit(1), 200);
      });
      process.on('unhandledRejection', (reason) => {
        logCrash(crashDir, 'unhandledRejection', reason);
        console.error('[persona-agent] 未处理的 Promise 拒绝（已记录，进程继续）：', reason instanceof Error ? reason.message : String(reason));
      });
      agentHeartbeat(crashDir, { phase: 'serving', port });
      const hb = setInterval(() => agentHeartbeat(crashDir, { phase: 'serving', port }), 30_000);
      hb.unref?.();
      // 模型服务巡检（每 5 分钟）：1234 不通就自己拉起来。
      // 2026-11-21 的真实教训：LM Studio 被显卡驱动重置打死后没人管，"放一天"回来聊天全哑；
      // 有了这一条，服务会在用户开口之前自己恢复（同时写 runtime/selfheal-model.json 留痕）。
      const mt = setInterval(() => {
        void import('./core/services.ts').then((m) => m.modelServiceTick(crashDir)).catch(() => undefined);
      }, 5 * 60_000);
      mt.unref?.();
      // 内存看护（每 1 分钟）：整机可用内存 ≤3GB 时卸掉已加载的主模型。
      // 2026-11-22 两次真实教训：31.8GB 的机器只剩 1.2~1.5GB、提交内存 51.7/54.3GB，
      // 事件 Resource-Exhaustion-Detector 2004 刷屏 + 显卡驱动 nvlddmkm 153 重置（黑屏），
      // 先是豆包客户端掉线、接着整机发涩。所以阈值抬到 3GB、频率提到 1 分钟，宁可早卸。
      const mg = setInterval(() => {
        void import('./core/services.ts')
          .then(async (m) => {
            const p = await import('./core/provider.ts');
            return m.memGuardTick(crashDir, {
              thresholdGB: 1.5,
              unload: async () => {
                const ids = await p.unloadAllLmsModels();
                return { ok: ids.length > 0, detail: ids.length ? ids.join(',') : 'nothing_loaded' };
              },
            });
          })
          .catch(() => undefined);
      }, 60_000);
      mg.unref?.();
    } catch {
      /* 自愈模块不可用也不能挡住启动 */
    }
    try {
      // 不写死盘符：地址文件放在「记忆根目录的上一级」，程序装到 C 盘/D 盘都能找到。
      const addr = join(root, '..', '控制台地址.txt');
      await writeFile(addr, s.openUrl + '\n', 'utf8');
    } catch { /* 地址文件写失败不影响启动 */ }
    await writePidFile(root, port);
    const cleanup = async () => {
      await clearPidFile(root).catch(() => undefined);
    };
    process.on('exit', (code) => {
      console.error(`控制台退出（code=${code}）。地址文件：${join(root, '..', '控制台地址.txt')}`);
      void cleanup();
    });
    console.log(`陪伴 Agent 已启动: ${s.url}`);
    console.log(`  记忆根目录: ${root}`);
    console.log(`  控制台地址（含 token）: ${s.openUrl}`);
    // 浏览器在 serve 里"端口一监听就打开"（先看启动动效，就绪自动进控制台），这里不再二次弹窗
    if (silent) console.log('  已跳过自动打开（--no-open）');
    console.log('  Ctrl+C 退出');
    process.on('SIGINT', () => {
      void s.close().then(() => process.exit(0));
    });
    return;
  }

  if (cmd === 'doctor') {
    const port = Number(arg('port', '7420'));
    const tok = await readTokenFor(root);
    const busy = await isPortBusy(port);
    const p = await probeConsole(port, tok);
    console.log(`数据目录: ${root}`);
    console.log(`端口 ${port}: ${busy ? '被占用' : '空闲'}`);
    // 2026-11-27：对方装的 DSH 版本不固定，这里如实报告宿主兼容档，方便对方一眼判断
    // 是"能独立跑"还是"插件那层没挂上"。探测失败不影响后续自检。
    try {
      const { detectDshCompat } = await import('./core/dshcompat.ts');
      const d = detectDshCompat();
      console.log(`DSH 兼容: ${d.dshVersion ? 'DSH ' + d.dshVersion : '未安装（独立模式）'}${d.toolsVersion ? '，dsh-tools ' + d.toolsVersion : ''}`);
      for (const n of d.notes) console.log('  - ' + n);
    } catch {
      /* 探测失败不影响自检 */
    }
    let h: { ok?: boolean; error?: string } | null = null;
    if (p.ok) {
      h = await (await fetch(p.url + '/api/health', { headers: { 'x-persona-token': tok } })).json().catch(() => null);
    }
    // 2026-11-21：以前只要端口有 HTTP 响应就打印「通过」，但 token 不对时其实 health 是 unauthorized，
    // 用户看到「通过 + 需要 token」会以为程序坏了。现在按 health.ok 判定，并说清「是另一个实例」。
    const authed = h?.ok === true;
    console.log(`健康检查: ${authed ? '通过 ' + p.url : '不通过'}`);
    if (authed) {
      console.log('health: ' + JSON.stringify(h));
      console.log('请在浏览器打开: ' + p.url + '/?token=' + encodeURIComponent(tok));
    } else if (p.ok) {
      console.log('端口上有服务在响应，但它不认这个数据目录的 token —— 多半是另一个实例在跑（用了别的 --root）。');
      console.log('  确认用同一份数据目录：node lib/cli.js doctor --root "' + root + '"');
      console.log('  这里读的 token 文件：' + join(root, 'runtime', 'console-token.txt'));
    } else {
      console.log('控制台没在跑。启动：node lib/cli.js serve  （会自动开浏览器）');
    }
    return;
  }

  if (cmd === 'stop') {
    // 第一步永远先报身份，再决定杀不杀；--dry 只报不动手
    const pf = await readPidFile(root);
    const info = pf ? await procInfo(pf.pid) : null;
    const listenPid = pf ? await pidOnPort(pf.port) : null;
    console.log('—— 停止前先把身份报清楚 ——');
    console.log(`pid 文件: ${pf ? pidPath(root) : '（没有 console.pid）'}`);
    console.log(`文件里的 PID: ${pf ? pf.pid : '-'}   端口: ${pf ? pf.port : '-'}   记录根目录: ${pf ? pf.root : '-'}`);
    console.log(`进程: ${info ? `${info.name} (${info.kind})` : '（进程不存在）'}`);
    console.log(`命令行: ${info?.cmd ? info.cmd.slice(0, 200) : '（取不到）'}`);
    console.log(`端口 ${pf?.port ?? '-'} 的监听者 PID: ${listenPid ?? '（没查到）'}`);
    if (hasFlag('dry')) {
      console.log('—— --dry 只报身份，不动手 ——');
      process.exit(0);
    }
    const r = await stopOwnConsole(root);
    for (const c of (r.checks ?? []) as Array<{ name: string; ok: boolean; detail: string }>) {
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}：${c.detail}`);
    }
    console.log(r.detail);
    process.exit(r.stopped ? 0 : 0);
  }

  if (cmd === 'restart') {
    const r = await stopOwnConsole(root);
    console.log(r.detail);
    await new Promise((res) => setTimeout(res, 500));
    // 复用 serve 逻辑：直接递归跑一次 serve
    process.argv = [process.argv[0], process.argv[1], 'serve', '--port', String(Number(arg('port', '7420'))), '--root', root, ...(hasFlag('no-open') ? ['--no-open'] : [])];
    return main();
  }

  if (cmd === 'storage') {
    const engine = await Engine.create(root);
    const info = await engine.storageInfo();
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (cmd === 'storage-migrate') {
    const target = process.argv[3];
    if (!target) {
      console.error('用法: storage-migrate <目标目录> [--empty]');
      process.exit(2);
    }
    const mode = hasFlag('empty') ? 'empty' : 'migrate';
    const engine = await Engine.create(root);
    const { jobId } = engine.startStorageSwitch({ target, mode });
    for (let i = 0; i < 600; i++) {
      const st = engine.storageSwitchStatus(jobId);
      if (st) {
        console.log(`[${st.phase}] ${st.done}/${st.total} ${st.message}`);
        if (st.phase === 'done' || st.phase === 'failed') {
          console.log(JSON.stringify(st.result, null, 2));
          process.exit(st.phase === 'done' ? 0 : 1);
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    console.error('超时：切换任务未结束');
    process.exit(1);
  }

  if (cmd === 'consolidate') {
    const engine = await Engine.create(root);
    const r = await engine.consolidate();
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === 'fold') {
    const id = process.argv[3];
    if (!id) {
      console.error('用法: fold <sessionId>');
      process.exit(2);
    }
    const engine = await Engine.create(root);
    const cfg = await engine.settings.load();
    const { foldSession } = await import('./core/fold.ts');
    const r = await foldSession(engine.store, id, {
      budget: Number(cfg.values['bg.tokenBudget'] ?? 6144),
      watermark: Number(cfg.values['memory.foldWatermark'] ?? 0.72),
      keepRecent: Number(cfg.values['memory.retainTurns'] ?? 12),
      batch: Number(cfg.values['memory.foldBatchTurns'] ?? 20),
    });
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === 'export') {
    const format = (arg('format', 'jsonl') as 'jsonl' | 'csv') ?? 'jsonl';
    const engine = await Engine.create(root);
    const body = await engine.exportCorpus({ format });
    const out = arg('out');
    if (out) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(out, body, 'utf8');
      console.log(`已导出 ${body.split('\n').filter(Boolean).length} 行 -> ${out}（导出不改动 L0）`);
    } else {
      process.stdout.write(body);
    }
    return;
  }

  if (cmd === 'chat') {
    const engine = await Engine.create(root);
    console.log('陪伴 Agent（终端模式）。输入 /quit 退出，/state 看状态。');
    const rl = createInterface({ input: stdin, output: stdout });
    for (;;) {
      const line = (await rl.question('你 > ')).trim();
      if (!line) continue;
      if (line === '/quit') break;
      if (line === '/state') {
        const r = await engine.runTurn({ text: '你好', isOwner: true });
        console.log(JSON.stringify({ emotion: r.state.emotion.fast, drive: r.state.drive.value, fatigue: r.state.fatigue }, null, 2));
        continue;
      }
      const r = await engine.runTurn({ text: line, isOwner: true, scope_type: 'owner', scope_id: 'main' });
      console.log(`AI > ${r.reply}`);
      console.log(
        `    [闸 ${r.gate.storage} | 检索 ${r.retrieval.gate}/${r.retrieval.confidence} | 记忆 +${r.memory.written} | token ${r.prompt.estTokens}/${r.prompt.budget}${r.offline ? ' | 离线' : ''}]`,
      );
    }
    rl.close();
    return;
  }

  if (cmd === 'run') {
    const text = process.argv.slice(3).join(' ').trim();
    if (!text) {
      console.error('用法: run <text>');
      process.exit(2);
    }
    const engine = await Engine.create(root);
    const r = await engine.runTurn({ text, isOwner: true, scope_type: 'owner', scope_id: 'main' });
    console.log(r.reply);
    console.error(JSON.stringify({ gate: r.gate, retrieval: r.retrieval, memory: r.memory, prompt: r.prompt.estTokens, errors: r.errors }));
    return;
  }

  if (cmd === 'selftest') {
    const mod = await import('../test/smoke.ts');
    await mod.run(root);
    return;
  }

  /* ---------------- 会话备份的命令行入口（与 UI/API 走同一条强制备份路径） ---------------- */

  if (cmd === 'sessions') {
    const engine = await Engine.create(root);
    const list = await engine.listSessions();
    if (!list.length) {
      console.log('（还没有会话）');
      return;
    }
    for (const s of list) {
      console.log(`${s.id}\t${s.deleted_at ? '已删' : '在用'}\t${s.messages} 条\t${new Date(s.updated_at).toLocaleString()}\t${s.title}`);
    }
    return;
  }

  if (cmd === 'backups') {
    const engine = await Engine.create(root);
    const list = await engine.backups.list();
    const u = await engine.backups.usage();
    console.log(`共 ${list.length} 份 / ${(u.bytes / 1024).toFixed(1)} KB`);
    for (const b of list) {
      console.log(`${b.backupId}\t${b.sessionId}\t${new Date(b.createdAt).toLocaleString()}\t${b.source}\t${b.integrity.ok ? '校验通过' : '校验失败'}`);
    }
    return;
  }

  if (cmd === 'backup') {
    const id = process.argv[3];
    if (!id) {
      console.error('用法: backup <sessionId>');
      process.exit(2);
    }
    const engine = await Engine.create(root);
    const r = await engine.backups.backupSession(id, { source: 'cli', reason: 'manual-cli' });
    console.log(r.ok ? `已备份: ${r.backupId}\n目录: ${r.dir}` : `备份失败: ${r.error}`);
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === 'session-delete') {
    const id = process.argv[3];
    if (!id) {
      console.error('用法: session-delete <sessionId>   （删除前会强制备份，备份失败则拒绝删除）');
      process.exit(2);
    }
    const engine = await Engine.create(root);
    const r = await engine.backups.deleteSession(id, { source: 'cli' });
    if (!r.ok) {
      console.error(`删除被拒绝: ${r.error}`);
      process.exit(1);
    }
    console.log(`已删除 ${id}（备份 ${r.backupId}，冻结记忆 ${r.frozenItems ?? 0} 条）`);
    return;
  }

  if (cmd === 'restore') {
    const id = process.argv[3];
    const mode = (process.argv[4] as 'current' | 'new' | undefined) ?? 'new';
    if (!id) {
      console.error('用法: restore <backupId> [current|new]');
      process.exit(2);
    }
    const engine = await Engine.create(root);
    const r = await engine.backups.restore(id, mode, { source: 'cli', isOwner: true, confirmPersonaMismatch: false });
    if (!r.ok) {
      console.error(`恢复失败: ${r.error}${r.warning ? ' / ' + r.warning : ''}`);
      if (r.needsPersonaConfirm) console.error('人格已变更：确认后请用 UI 或带 confirmPersonaMismatch 的调用再试');
      process.exit(1);
    }
    console.log(`已恢复：${r.restoredMessages} 条消息、${r.restoredMemory} 条记忆${r.newSessionId ? `，新会话 ${r.newSessionId}` : ''}`);
    return;
  }

  console.error(`未知命令: ${cmd}（可用: serve / doctor / chat / run / selftest / sessions / backups / backup / session-delete / restore / fold / consolidate / export）`);
  process.exit(2);
}

main().catch((e) => {
  console.error('启动失败:', e);
  process.exit(1);
});
