/**
 * 首次运行自检 + 缺依赖一键下载（模块五缺口2）。
 *
 * 原则：
 *  - 检测到关键组件缺失 → 控制台弹窗「首次运行需要下载环境组件（约 XX MB），是否同意？」；
 *  - 同意 → 后台静默下载 + 解压 + 写路径（不阻塞主程序）；
 *  - 拒绝/失败 → **静默降级**（关闭语音/抽帧等能力），写审计与日志，主程序照常双击启动；
 *  - 组件清单可配置、可被测试注入（SETUP_COMPONENTS）。绝不硬编码本机绝对路径。
 */
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
// ffmpeg 装完要把解析缓存作废，否则语音链路还在用旧的（缺失的）解析结果（P1-6）
import { resetFfmpegCache } from './voice-audio.ts';

export interface SetupComponent {
  id: string;
  label: string;
  /** 估算下载体积（MB），只用于弹窗提示 */
  sizeMB: number;
  /** 直链（zip）；为空表示只能手动安装 */
  url: string;
  /** 解压后要探测的相对路径（相对 <memoryRoot>/tools/<id>） */
  probe: string;
  /** 下载后要写入的设置键（可空） */
  settingsKey?: string;
  /** 缺失时影响的能力（用于降级） */
  affects: Array<'voice' | 'video' | 'frame'>;
}

export const SETUP_COMPONENTS: SetupComponent[] = [
  {
    id: 'ffmpeg',
    label: 'ffmpeg（抽帧 / 拼接 / 音画合成）',
    sizeMB: 95,
    url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    probe: 'bin/ffmpeg.exe',
    settingsKey: 'dynamic.ffmpegPath',
    // P2-25：语音链路也依赖 ffmpeg（分块合并、韵律后处理、克隆音频转码），以前这里漏了 'voice'
    affects: ['video', 'frame', 'voice'],
  },
  {
    id: 'python',
    label: 'Python 运行时（本地语音合成）',
    sizeMB: 11,
    url: 'https://www.python.org/ftp/python/3.12.7/python-3.12.7-embed-amd64.zip',
    probe: 'python.exe',
    affects: ['voice'],
  },
];

export interface SetupItem {
  id: string;
  label: string;
  sizeMB: number;
  present: boolean;
  path: string;
  affects: SetupComponent['affects'];
}

export interface SetupStatus {
  ok: boolean;
  /** 全部缺失组件的估算体积 */
  missingMB: number;
  items: SetupItem[];
  declined: boolean;
  degrade: Record<string, boolean>;
  updatedAt: number;
}

interface SetupState {
  declined: boolean;
  degrade: Record<string, boolean>;
  installed: Record<string, string>;
  /** P2-25：语音总开关是被「缺 python」自动关掉的吗？装回来要能自动恢复 */
  voiceAutoDisabled?: boolean;
  /** 自动关闭前的原值（恢复时写回原值，而不是无条件 true） */
  voiceEnabledBackup?: boolean;
  comfyAutoDisabled?: boolean;
  comfyEnabledBackup?: boolean;
  /** 2026-11-24：缺 ffmpeg 时自动关「图→视频合成」，装回来后恢复 */
  videoAutoDisabled?: boolean;
  videoEnabledBackup?: boolean;
  updatedAt: number;
}

const stateFile = (root: string) => join(root, 'runtime', 'setup-state.json');
const toolsDir = (root: string) => join(root, 'tools');

function readState(root: string): SetupState {
  try {
    const j = JSON.parse(readFileSync(stateFile(root), 'utf8')) as Partial<SetupState>;
    return {
      declined: Boolean(j.declined),
      degrade: j.degrade ?? {},
      installed: j.installed ?? {},
      voiceAutoDisabled: Boolean(j.voiceAutoDisabled),
      voiceEnabledBackup: j.voiceEnabledBackup,
      comfyAutoDisabled: Boolean(j.comfyAutoDisabled),
      comfyEnabledBackup: j.comfyEnabledBackup,
      videoAutoDisabled: Boolean(j.videoAutoDisabled),
      videoEnabledBackup: j.videoEnabledBackup,
      updatedAt: Number(j.updatedAt ?? 0),
    };
  } catch {
    return { declined: false, degrade: {}, installed: {}, updatedAt: 0 };
  }
}

function writeState(root: string, st: SetupState): void {
  mkdirSync(join(root, 'runtime'), { recursive: true });
  writeFileSync(stateFile(root), JSON.stringify({ ...st, updatedAt: Date.now() }), 'utf8');
}

/** 运行一条命令并抓输出（用于版本探测，不弹窗、不阻塞） */
function runProbe(cmd: string, args: string[]): { ok: boolean; out: string; path: string } {
  try {
    const r = spawnSync(cmd, args, { windowsHide: true, encoding: 'utf8', timeout: 8000 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
    return { ok: r.status === 0 && out.length > 0, out, path: '' };
  } catch {
    return { ok: false, out: '', path: '' };
  }
}

/** 找命令在 PATH 上的真实可执行文件（Windows 优先 .exe） */
function whichSync(cmd: string): string {
  const r = spawnSync('where.exe', [cmd], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  if (r.status === 0) {
    const first = String(r.stdout ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0];
    if (first) return first;
  }
  return '';
}

/**
 * 探测本机是否已有该组件：
 *  1) 设置里配置的路径
 *  2) <memoryRoot>/tools/<id>/<probe>（一键下载装的位置）
 *  3) PATH 上的命令（用户自己装过：ffmpeg / python / py 都算）
 *  4) 常见安装目录（Python 官方安装器、Anaconda、WindowsApps 等）
 */
export function componentPath(c: SetupComponent, root: string, configured = ''): string {
  if (configured && existsSync(configured)) return configured;
  const local = join(toolsDir(root), c.id, c.probe);
  if (existsSync(local)) return local;
  const exe = c.probe.split('/').pop() ?? c.probe;
  const base = exe.replace(/\.exe$/i, '');
  const fromPath = whichSync(base);
  if (fromPath && existsSync(fromPath)) return fromPath;
  if (c.id === 'python') {
    for (const alias of ['python3', 'py']) {
      const alt = whichSync(alias);
      if (alt && existsSync(alt)) return alt;
    }
  }
  if (c.id === 'python') {
    for (const c of pythonCandidates(root)) {
      if (existsSync(c)) return c;
    }
  }
  return '';
}

/** 常见 Python 安装位置（官方安装器 / Anaconda / 本机 tools） */
export function pythonCandidates(root: string): string[] {
  const out: string[] = [];
  const push = (p: string) => out.push(p);
  push(join(toolsDir(root), 'python', 'python.exe'));
  const local = String(process.env.LOCALAPPDATA ?? '');
  if (local) {
    for (const base of [join(local, 'Programs', 'Python')]) {
      try {
        for (const d of (fsReadDirSync(base) as string[])) push(join(base, d, 'python.exe'));
      } catch {
        /* ignore */
      }
    }
  }
  for (const c of ['C:\\Python312\\python.exe', 'C:\\Python311\\python.exe', 'C:\\Python310\\python.exe', 'C:\\Python39\\python.exe']) push(c);
  if (local) push(join(local, 'Microsoft', 'WinGet', 'Links', 'python.exe'));
  const prog = String(process.env.ProgramData ?? '');
  if (prog) {
    push(join(prog, 'Anaconda3', 'python.exe'));
    push(join(prog, 'miniconda3', 'python.exe'));
  }
  const home = String(process.env.USERPROFILE ?? '');
  if (home) {
    for (const base of [join(home, 'anaconda3'), join(home, 'miniconda3')]) push(join(base, 'python.exe'));
    // DSH 随附的 Python 运行时（persona-agent 作为 DSH 插件时最常见的可用组件）
    const runtimes = join(home, '.dsh', 'dsh-runtimes');
    try {
      for (const rt of readdirSync(runtimes)) {
        push(join(runtimes, rt, 'dependencies', 'python', 'python.exe'));
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

function fsReadDirSync(dir: string): string[] {
  try {
    return readdirSync(dir).map(String);
  } catch {
    return [];
  }
}

/** 组件是否真的可执行：存在路径还不够，Python 要能报版本（排除 WindowsApps 假 stub） */
export async function componentUsable(c: SetupComponent, path: string): Promise<boolean> {
  if (!path) return false;
  if (c.id === 'python') {
    const r = runProbe(path, ['--version']);
    return r.ok && /Python\s*3\./i.test(r.out);
  }
  if (c.id === 'ffmpeg') {
    const r = runProbe(path, ['-version']);
    return r.ok && /ffmpeg version/i.test(r.out);
  }
  return true;
}
export async function checkSetup(
  root: string,
  values: Record<string, unknown> = {},
): Promise<SetupStatus> {
  const st = readState(root);
  const items: SetupItem[] = [];
  for (const c of SETUP_COMPONENTS) {
    const configured = c.settingsKey ? String(values[c.settingsKey] ?? '') : '';
    const p = componentPath(c, root, configured);
    const present = await componentUsable(c, p);
    items.push({ id: c.id, label: c.label, sizeMB: c.sizeMB, present, path: p, affects: c.affects });
  }
  const missing = items.filter((i) => !i.present);
  return {
    ok: missing.length === 0,
    missingMB: missing.reduce((n, i) => n + i.sizeMB, 0),
    items,
    declined: st.declined,
    degrade: st.degrade,
    updatedAt: Date.now(),
  };
}

/** 静默降级：缺什么关什么（写设置 + 审计），主程序不崩 */
export async function degradeFor(
  root: string,
  status: SetupStatus,
  settings?: { patch: (v: Record<string, unknown>) => Promise<unknown> },
  audit?: (detail: Record<string, unknown>) => void,
  values?: Record<string, unknown>,
): Promise<Record<string, boolean>> {
  const missing = status.items.filter((i) => !i.present);
  const degrade: Record<string, boolean> = {};
  for (const i of missing) for (const a of i.affects) degrade[a] = true;
  const st = readState(root);
  st.degrade = degrade;
  writeState(root, st);
  try {
    if (settings && degrade.voice) {
      // P2-25：以前是一关了之（用户后来自己装好 Python 也没有恢复路径）。
      // 现在记录原值 + 自动关标记，由 restoreDegraded() 在组件回来时写回原值。
      if (!st.voiceAutoDisabled) {
        st.voiceEnabledBackup = values?.['voice.enabled'] !== false;
        st.voiceAutoDisabled = true;
        writeState(root, st);
      }
      await settings.patch({ 'voice.enabled': false });
    }
    if (settings && (degrade.video || degrade.frame)) {
      // 2026-11-24 修正：缺 ffmpeg 只该关「图→视频/抽帧」，**不能顺手把 comfy.enabled 关掉**——
      // 出静态图不需要 ffmpeg，之前一刀切会让别人的电脑「没装 ffmpeg → 一张图都出不来 → 只剩纯文字」。
      if (!st.videoAutoDisabled) {
        st.videoEnabledBackup = values?.['dynamic.videoEnabled'] !== false;
        st.videoAutoDisabled = true;
        writeState(root, st);
      }
      await settings.patch({ 'dynamic.videoEnabled': false });
    }
  } catch {
    /* 设置写不进去也不能崩 */
  }
  try {
    audit?.({ action: 'setup-degrade', degrade, missing: missing.map((i) => i.id) });
  } catch {
    /* ignore */
  }
  return degrade;
}

/**
 * 组件装回来了 → 撤销自动降级（P2-25 的恢复路径）。
 * 只处理「当初是 setup 自动关的」能力，用户手动关掉的（没标记）不动。
 */
export async function restoreDegraded(
  root: string,
  status: SetupStatus,
  settings?: { patch: (v: Record<string, unknown>) => Promise<unknown> },
  audit?: (detail: Record<string, unknown>) => void,
): Promise<{ restored: string[] }> {
  const restored: string[] = [];
  if (!settings) return { restored };
  const st = readState(root);
  const has = (id: string) => status.items.some((i) => i.id === id && i.present);
  const degrade: Record<string, boolean> = { ...st.degrade };
  try {
    if (st.voiceAutoDisabled && has('python')) {
      await settings.patch({ 'voice.enabled': st.voiceEnabledBackup ?? true });
      st.voiceAutoDisabled = false;
      delete degrade.voice;
      restored.push('voice');
    }
    if (st.comfyAutoDisabled && has('ffmpeg')) {
      await settings.patch({ 'comfy.enabled': st.comfyEnabledBackup ?? true });
      st.comfyAutoDisabled = false;
      delete degrade.video;
      delete degrade.frame;
      restored.push('comfy');
    }
    // 2026-11-24：ffmpeg 装回来 → 恢复「图→视频合成」（出图一直是开着的，不用动 comfy.enabled）
    if (st.videoAutoDisabled && has('ffmpeg')) {
      await settings.patch({ 'dynamic.videoEnabled': st.videoEnabledBackup ?? true });
      st.videoAutoDisabled = false;
      delete degrade.video;
      delete degrade.frame;
      if (!restored.includes('video')) restored.push('video');
    }
  } catch {
    /* ignore */
  }
  st.degrade = degrade;
  writeState(root, st);
  if (restored.length) {
    try {
      audit?.({ action: 'setup-restore', restored });
    } catch {
      /* ignore */
    }
  }
  return { restored };
}

export async function declineSetup(
  root: string,
  settings?: { patch: (v: Record<string, unknown>) => Promise<unknown> },
  audit?: (detail: Record<string, unknown>) => void,
): Promise<SetupStatus> {
  const st = readState(root);
  st.declined = true;
  writeState(root, st);
  const status = await checkSetup(root);
  const degrade = await degradeFor(root, status, settings, audit);
  return { ...status, declined: true, degrade };
}

/** 一键下载 + 解压 + 写路径。返回该组件的可执行路径；失败抛错由调用方转成提示 */
export async function installComponent(
  root: string,
  id: string,
  settings?: { patch: (v: Record<string, unknown>) => Promise<unknown> },
  onProgress?: (pct: number, message: string) => void,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const c = SETUP_COMPONENTS.find((x) => x.id === id);
  if (!c) return { ok: false, error: 'unknown_component' };
  if (!c.url) return { ok: false, error: 'manual_install_required' };
  const dir = join(toolsDir(root), c.id);
  const zipPath = join(toolsDir(root), `${c.id}.zip`);
  mkdirSync(dir, { recursive: true });
  try {
    onProgress?.(0, 'downloading');
    const res = await fetch(c.url, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`http_${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    let got = 0;
    const out = createWriteStream(zipPath);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      out.write(Buffer.from(value));
      onProgress?.(total ? Math.min(99, Math.round((got / total) * 100)) : 50, 'downloading');
    }
    await new Promise<void>((r) => out.end(() => r()));
    onProgress?.(100, 'extracting');
    await new Promise<void>((resolve, reject) => {
      const ps = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`], { windowsHide: true });
      ps.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('unzip_failed:' + code))));
      ps.on('error', reject);
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  // 解压目录可能是嵌套一层（如 ffmpeg-7.0-essentials_build/bin/ffmpeg.exe）
  let found = join(dir, c.probe);
  if (!existsSync(found)) {
    try {
      const { readdirSync } = await import('node:fs');
      for (const sub of readdirSync(dir)) {
        const cand = join(dir, sub, c.probe);
        if (existsSync(cand)) {
          found = cand;
          break;
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (!existsSync(found)) return { ok: false, error: 'probe_missing_after_extract' };
  const st = readState(root);
  st.installed[c.id] = found;
  writeState(root, st);
  if (c.settingsKey && settings) {
    try {
      await settings.patch({ [c.settingsKey]: found });
      // P1-6：写回 dynamic.ffmpegPath 后必须让语音/视频链路立刻重新解析（否则拿到的是旧的「找不到」缓存）
      if (c.id === 'ffmpeg') resetFfmpegCache();
    } catch {
      /* ignore */
    }
  }
  return { ok: true, path: found };
}

/** serve() 启动时调用：只检测，不弹窗（弹窗由控制台页面做）、不阻塞 */
export async function initSetup(
  root: string,
  values: Record<string, unknown> = {},
  settings?: { patch: (v: Record<string, unknown>) => Promise<unknown> },
  audit?: (detail: Record<string, unknown>) => void,
): Promise<SetupStatus> {
  const status = await checkSetup(root, values);
  // 之前因缺组件被自动关掉的能力，组件回来后自动恢复（P2-25）
  try {
    await restoreDegraded(root, status, settings, audit);
  } catch {
    /* 恢复失败不能挡住启动 */
  }
  const st = readState(root);
  st.updatedAt = Date.now();
  writeState(root, st);
  return status;
}
