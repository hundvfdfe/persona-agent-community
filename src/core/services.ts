/**
 * 本机「被意外关掉也能自己拉起来」的服务守卫。
 *
 * 用户口径（2026-11-11 m05578）：LM Studio 或 ComfyUI 经常被意外关掉，
 * 关掉之后应用就拽不起来、整条链路崩。这里负责：探活 → 不在就拉起来 → 等就绪。
 * 只负责「启动」，不负责卸载；显存互斥在 comfy.ts / voice.ts 各自处理。
 */
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { freemem, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const LM_PROBE = 'http://127.0.0.1:1234/v1/models';

/**
 * 「软件可能装在哪些根目录」——全部从环境变量来，不写死盘符。
 * 这样 Program Files / 用户目录搬到别的盘（或非 C 盘安装）都能命中。
 */
function installRoots(): string[] {
  const env = process.env;
  const out = [
    env.LOCALAPPDATA ?? '',
    env.APPDATA ?? '',
    env.ProgramFiles ?? '',
    env['ProgramFiles(x86)'] ?? '',
    env.ProgramW6432 ?? '',
    env.ProgramData ?? '',
  ];
  return out.map((p) => String(p).trim()).filter(Boolean);
}

/** 真实存在的盘符根（A:\–Z:\），用来兜住装在非系统盘的软件；existsSync 很便宜。 */
function driveRoots(): string[] {
  const out: string[] = [];
  for (let i = 65; i <= 90; i++) {
    const root = `${String.fromCharCode(i)}:\\`;
    try {
      if (existsSync(root)) out.push(root);
    } catch {
      /* 没有权限的盘直接跳过 */
    }
  }
  return out;
}

/** LM Studio 可执行文件的自动探测候选（设置页没填时用）。 */
function lmStudioCandidates(): string[] {
  const cands: string[] = [];
  const push = (p: string) => {
    const t = String(p ?? '').trim();
    if (t && !cands.includes(t)) cands.push(t);
  };
  for (const r of installRoots()) {
    push(join(r, 'LM Studio', 'LM Studio.exe'));
    push(join(r, 'Programs', 'LM Studio', 'LM Studio.exe'));
    push(join(r, 'Programs', 'lms', 'LM Studio.exe'));
  }
  for (const d of driveRoots()) {
    push(join(d, 'LM Studio', 'LM Studio.exe'));
    push(join(d, 'Program Files', 'LM Studio', 'LM Studio.exe'));
    push(join(d, 'Program Files (x86)', 'LM Studio', 'LM Studio.exe'));
  }
  return cands;
}

/** ComfyUI 安装目录（带 .venv 的那一层）的自动探测候选（设置页没填时用）。 */
function comfyDirCandidates(): string[] {
  const cands: string[] = [];
  const push = (p: string) => {
    const t = String(p ?? '').trim();
    if (t && !cands.includes(t)) cands.push(t);
  };
  push(process.env.PERSONA_COMFY_DIR ?? '');
  for (const r of installRoots()) {
    push(join(r, 'ComfyUI'));
    push(join(r, 'Programs', 'ComfyUI'));
    push(join(r, 'Programs', '@comfyorgcomfyui-electron', 'resources', 'ComfyUI'));
  }
  for (const d of driveRoots()) {
    push(join(d, 'ComfyUI'));
    push(join(d, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'));
    push(join(d, 'Comfy-Desktop', 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'));
    push(join(d, 'ComfyUI_windows_portable'));
    push(join(d, 'ComfyUI_windows_portable', 'ComfyUI'));
  }
  return cands;
}

/** 设置项类型是 unknown，这里统一取字符串（没填就是空串）。 */
function settingString(values: Record<string, unknown> | undefined, key: string): string {
  const v = values?.[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** 等服务的超时秒数：设置页 services.startTimeoutSec 优先，否则用调用处的兜底值。 */
function startTimeoutSec(values: Record<string, unknown> | undefined, fallbackSec: number): number {
  const raw = Number(values?.['services.startTimeoutSec']);
  if (Number.isFinite(raw) && raw > 0) return Math.min(300, Math.max(10, Math.round(raw)));
  return fallbackSec;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 找出 ComfyUI 自己的 output 目录（可能不止一个），只返回真实存在的。
 * 顺序：① 设置里手填的 limits.comfyOutputDir；② 从 comfy.dir 安装目录推导
 * （<安装目录>\output、安装目录旁的 ComfyUI-Shared\output）；③ 历史默认位置。
 * 为什么要这么绕：分发到别人电脑后安装位置完全不同，硬编码一个 E 盘路径必然失效。
 */
export function comfyOutputDirs(explicit: string, installDir: string): string[] {
  const cands: string[] = [];
  const push = (p: string) => {
    const t = String(p ?? '').trim();
    if (t && !cands.includes(t)) cands.push(t);
  };
  if (String(explicit ?? '').trim()) {
    push(explicit);
  } else {
    const inst = String(installDir ?? '').trim();
    if (inst) {
      push(join(inst, 'output'));
      push(join(inst, '..', 'ComfyUI-Shared', 'output'));
      push(join(inst, '..', '..', '..', 'ComfyUI-Shared', 'output'));
    }
    if (process.env.PERSONA_COMFY_SHARED) push(join(process.env.PERSONA_COMFY_SHARED, 'output'));
  }
  return cands.filter((d) => {
    try {
      return existsSync(d);
    } catch {
      return false;
    }
  });
}

async function ping(url: string, ms = 1500): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * LM Studio 可执行文件。顺序：设置页 services.lmstudioPath → 环境变量 PERSONA_LMSTUDIO_PATH
 * → 自动探测（环境变量根目录 + 各盘符，不假设装在 C 盘）。填了但路径不存在时不静默退回探测，
 * 否则用户会以为设置没生效却起错了软件，这里仍然返回空串让上层报「找不到」。
 */
export function lmStudioExe(values?: Record<string, unknown>): string {
  const configured = settingString(values, 'services.lmstudioPath') || String(process.env.PERSONA_LMSTUDIO_PATH ?? '').trim();
  if (configured) return existsSync(configured) ? configured : '';
  return lmStudioCandidates().find((p) => p && existsSync(p)) ?? '';
}

/**
 * 从用户填的一个目录里认出两种常见 ComfyUI 安装：
 * ① 独立版：目录\main.py + 目录\.venv\Scripts\python.exe；
 * ② 便携版：目录\ComfyUI\main.py + 目录\python_embeded\python.exe；
 * 也认「用户点进 ComfyUI 子目录」的情况（python_embeded 在上一级）。
 */
function comfyLayoutFromDir(custom: string): { python: string; dir: string } {
  const root = String(custom ?? '').trim();
  if (!root) return { python: '', dir: '' };
  const venvPy = join(root, '.venv', 'Scripts', 'python.exe');
  if (existsSync(venvPy) && existsSync(join(root, 'main.py'))) return { python: venvPy, dir: root };
  const embeddedPy = join(root, 'python_embeded', 'python.exe');
  if (existsSync(embeddedPy) && existsSync(join(root, 'ComfyUI', 'main.py'))) return { python: embeddedPy, dir: join(root, 'ComfyUI') };
  const parent = join(root, '..');
  const siblingEmbedded = join(parent, 'python_embeded', 'python.exe');
  if (existsSync(siblingEmbedded) && existsSync(join(root, 'main.py'))) return { python: siblingEmbedded, dir: root };
  return { python: '', dir: '' };
}

/** 桌面版 / 便携版启动器候选（用户只给了目录时，直接在目录里找）。 */
function findComfyLauncher(dir: string): string {
  const cands = ['ComfyUI.exe', 'run_nvidia_gpu.bat', 'run_nvidia_gpu_fast_fp16_accumulation.bat', 'run_nvidia_gpu_fast_fp16.bat', 'run_cpu.bat', 'run_amd_gpu.bat'];
  for (const name of cands) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return '';
}

/**
 * ComfyUI 的 python + 实际工作目录。顺序：设置页 comfy.dir（customDir）→ 自动探测。
 * 兼容独立 .venv 与 Windows 便携版 python_embeded；桌面版由 services.comfyExe 启动。
 */
export function comfyPython(customDir?: string): { python: string; dir: string } {
  const custom = String(customDir ?? '').trim();
  if (custom) {
    const found = comfyLayoutFromDir(custom);
    if (found.python) return found;
  }
  for (const dir of comfyDirCandidates()) {
    const found = comfyLayoutFromDir(dir);
    if (found.python) return found;
  }
  return { python: '', dir: '' };
}

/**
 * `lms` 命令行程序的位置。优先设置 services.lmsPath，其次官方默认的
 * `%USERPROFILE%\.lmstudio\bin\lms.exe`，最后交给 PATH。
 * 有它就不必为了起服务而把整个 GUI 窗口拉出来（见下面 ensureLmStudio 的 2026-11-21 事故注释）。
 */
function lmsBin(values?: Record<string, unknown>): string {
  const configured = settingString(values, 'services.lmsPath');
  if (configured) return existsSync(configured) ? configured : 'lms';
  const home = String(process.env.USERPROFILE ?? '').trim();
  const cands = [
    String(process.env.PERSONA_LMS_PATH ?? '').trim(),
    home ? join(home, '.lmstudio', 'bin', 'lms.exe') : '',
  ].filter(Boolean);
  const hit = cands.find((p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  });
  return hit ?? 'lms';
}

/** LM Studio GUI 进程的 PID 列表（Windows tasklist 解析；非 Windows 返回空）。 */
async function lmStudioPids(): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  const out = await new Promise<string>((resolve) => {
    try {
      execFile('tasklist', ['/FI', 'IMAGENAME eq LM Studio.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 1024 * 1024 }, (_e, so) => resolve(String(so ?? '')));
    } catch {
      resolve('');
    }
  });
  const pids: number[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/"LM Studio\.exe","(\d+)"/i);
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

/** 每隔 2 秒探一次 1234，直到能应答或超时。 */
async function waitProbe(ms: number): Promise<boolean> {
  const ticks = Math.max(2, Math.ceil(ms / 2000));
  for (let i = 0; i < ticks; i++) {
    await sleep(2000);
    if (await ping(LM_PROBE, 2000)) return true;
  }
  return false;
}

/**
 * LM Studio 没在跑就拉起来。三种手段按顺序试，越往后越暴力：
 *  ① `lms server start`（无窗口、几十秒内就绪）；
 *  ② CLI 也起不来但 GUI 进程还挂着 → 判定僵尸，清掉再起一次；
 *  ③ 全部失败才回退「直接 spawn GUI + 等 60 秒」的老路径。
 *
 * 2026-11-21 真机事故：LM Studio 的 GUI 进程从凌晨 0:26 起就僵死了（进程还在、
 * 每个只有几十 MB、1234 早已拒绝连接），此时 spawn GUI 会因为单例锁变成空等，
 * 于是「放一天没人管」之后聊天一律回「连不上大脑」。走 CLI + 清僵尸才能自愈。
 * 超时秒数仍可用 services.startTimeoutSec 覆盖（作用于第 ③ 步）。
 */
export async function ensureLmStudio(values?: Record<string, unknown>): Promise<{ ok: boolean; started: boolean; detail: string }> {
  if (await ping(LM_PROBE)) return { ok: true, started: false, detail: 'already_running' };

  // ① 官方 CLI 直接起服务
  const lms = lmsBin(values);
  const cli = await execFileAsync(lms, ['server', 'start'], 45_000);
  if (await waitProbe(25_000)) return { ok: true, started: true, detail: cli.ok ? 'lms_server_start' : 'lms_server_start_late' };

  // ② CLI 失败且 GUI 进程残留 → 僵尸锁住了内部服务，清掉再来一次
  const pids = await lmStudioPids();
  if (pids.length) {
    for (const pid of pids) {
      await new Promise<void>((res) => {
        try {
          execFile('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true }, () => res());
        } catch {
          res();
        }
      });
    }
    await sleep(3000);
    const retry = await execFileAsync(lms, ['server', 'start'], 45_000);
    if (await waitProbe(30_000)) {
      return { ok: true, started: true, detail: `revived_after_kill:${pids.length}${retry.ok ? '' : '~cli_no_out'}` };
    }
  }

  // ③ 回退旧路径：拉起 GUI 等它就绪
  const exe = lmStudioExe(values);
  if (!exe) {
    return {
      ok: false,
      started: false,
      detail: 'lmstudio_exe_not_found: 没找到 LM Studio，请在「设置 → 连接 → LM Studio 可执行文件」填它的绝对路径（或在 PATH 里提供 lms）',
    };
  }
  try {
    spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  } catch (e) {
    return { ok: false, started: false, detail: `spawn_failed:${e instanceof Error ? e.message : String(e)}` };
  }
  const timeoutSec = startTimeoutSec(values, 60);
  if (await waitProbe(timeoutSec * 1000)) return { ok: true, started: true, detail: 'started' };
  return { ok: false, started: true, detail: `start_timeout_${timeoutSec}s` };
}

/**
 * 后台巡检：模型服务（1234）不通就试着拉起来，并记一笔 runtime/selfheal-model.json。
 * 由 cli.js 的 serve 分支定时调用 —— 目的是「放一天没人管」也能在被用到之前自愈，
 * 而不是等用户发来一句话才发现整条链路是死的。
 */
let modelReviveAt = 0;
export async function modelServiceTick(runtimeDir: string): Promise<{ ok: boolean; revived: boolean; detail: string }> {
  if (Date.now() - modelReviveAt < 3 * 60_000) return { ok: true, revived: false, detail: 'cooldown' };
  if (await ping(LM_PROBE, 2500)) return { ok: true, revived: false, detail: 'up' };
  modelReviveAt = Date.now();
  const r = await ensureLmStudio().catch((e) => ({ ok: false, started: false, detail: String(e) }));
  try {
    const dir = String(runtimeDir ?? '').replace(/[\\/]+$/, '') || '.';
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'selfheal-model.json');
    const prev = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as { tries?: number } : {};
    writeFileSync(
      f,
      JSON.stringify({
        at: Date.now(),
        ok: r.ok,
        detail: r.detail,
        tries: Number(prev.tries ?? 0) + 1,
      }),
    );
  } catch (e) {
    // 记账失败不影响自愈，但要能在日志里看见原因（之前这里静默吞掉过一次缺 import 的错误）
    console.log(`[selfheal] 记账失败：${e instanceof Error ? e.message : String(e)}`);
  }
  console.log(`[selfheal] 模型服务巡检：${r.ok ? '已拉起来' : '拉起失败'}（${r.detail}）`);
  return { ok: r.ok, revived: r.ok, detail: r.detail };
}

/**
 * 内存看护（2026-11-22 实测立项）：
 * 用户 32GB 的机器上，主模型常驻 14.8GB + 浏览器/编辑器一堆进程，把「提交内存」顶到 51.7/54.3GB；
 * 系统事件 Resource-Exhaustion-Detector 2004 两天里刷了几百次 —— 表现就是豆包客户端先掉线，
 * 之后整机发涩甚至死机。这里在可用物理内存低于阈值、且当前没有正在跑的任务时，把主模型卸掉。
 * 阈值故意保守（默认 2GB），每 10 分钟最多动作一次，免得把正常做图/说话打断。
 */
let memGuardAt = 0;
export async function memGuardTick(
  runtimeDir: string,
  opts: { thresholdGB?: number; idle?: boolean; unload?: () => Promise<{ ok: boolean; detail: string }> } = {},
): Promise<{ acted: boolean; freeGB: number; detail: string }> {
  const freeGB = Math.round((freemem() / 1024 / 1024 / 1024) * 10) / 10;
  const threshold = Number(opts.thresholdGB ?? 1.5);
  if (Date.now() - memGuardAt < 5 * 60_000) return { acted: false, freeGB, detail: 'cooldown' };
  // 2026-11-22 现场事故：`lms load` 的十几 GB 权重是 mmap 进来的，加载瞬间 free physical 会掉到
  // 0.3GB（其实可回收），这里一刀卸下去＝把正在装载的主模型掐死 → 她收到消息却永远生成不出来。
  // 有加载锁（含 6 分钟残留判定）就一律不动手。
  try {
    const st = statSync(join(tmpdir(), 'persona-lms-load.lock'));
    if (Date.now() - st.mtimeMs < 6 * 60_000) return { acted: false, freeGB, detail: 'model_loading' };
  } catch {
    /* 没有锁就代表没在加载 */
  }
  if (freeGB > threshold) return { acted: false, freeGB, detail: 'ok' };
  if (opts.idle === false) return { acted: false, freeGB, detail: 'busy' };
  if (!opts.unload) return { acted: false, freeGB, detail: 'no_unloader' };
  memGuardAt = Date.now();
  const r = await opts.unload().catch((e) => ({ ok: false, detail: String(e) }));
  try {
    const dir = String(runtimeDir ?? '').replace(/[\\/]+$/, '') || '.';
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mem-guard.json'), JSON.stringify({ at: Date.now(), freeGB, threshold, ok: r.ok, detail: r.detail }));
  } catch {
    /* 记账失败不影响动作 */
  }
  const after = Math.round((freemem() / 1024 / 1024 / 1024) * 10) / 10;
  console.log(`[memguard] 可用内存 ${freeGB}GB ≤ ${threshold}GB，已卸主模型：${r.ok ? '成功' : r.detail}（现在 ${after}GB）`);
  return { acted: true, freeGB: after, detail: r.ok ? 'unloaded' : r.detail };
}

/** ComfyUI 没在跑就拉起来（最多等 150 秒；首次加载自定义节点会慢）。 */
/**
 * 硬重置本地推理服务：LM Studio 的 llama-server 有时会卡在「权重已卸、进程还占着 100% GPU」，
 * 这时 lms load 也不一定救得回来。直接把 llama-server 杀掉重拉（用户口径 m05578：拽不起来要能自己拉起来）。
 */
export async function resetLmStudio(model: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const { execFile } = await import('node:child_process');
    await new Promise<void>((res) => {
      execFile('taskkill', ['/F', '/IM', 'llama-server.exe'], { windowsHide: true }, () => res());
    });
    await sleep(2500);
    const r = await execFileAsync('lms', ['load', model, '--gpu', 'max', '--context-length', '8192', '-y'], 240_000);
    if (!r.ok) return { ok: false, detail: `lms_load_failed:${r.detail}` };
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      if (await ping(LM_PROBE, 2000)) return { ok: true, detail: 'reset_and_loaded' };
    }
    return { ok: true, detail: 'reset_loaded_slow' };
  } catch (e) {
    return { ok: false, detail: `reset_failed:${e instanceof Error ? e.message : String(e)}` };
  }
}

function execFileAsync(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, detail: String(stderr || err.message).slice(0, 200) });
        else resolve({ ok: true, detail: String(stdout).slice(0, 200) });
      });
    }).catch((e) => resolve({ ok: false, detail: String(e) }));
  });
}

function comfyExtraArgs(installDir?: string): string[] {
  // 16GB 显存跑 H3 视频（19.5GB 权重 + 14.6GB 文本编码器）必须低显存分层加载；
  // 不用 --lowvram 会在 SamplerCustomAdvanced 直接 CUDA OOM。
  const args = ['--disable-pinned-memory', '--reserve-vram', '1', '--disable-async-offload', '--lowvram'];
  try {
    const yamlDir = join(process.env.APPDATA ?? '', 'Comfy Desktop', 'instance-model-paths');
    const yaml = readdirSync(yamlDir).filter((f) => f.endsWith('.yaml')).sort().pop();
    if (yaml) args.push('--extra-model-paths-config', join(yamlDir, yaml));
  } catch {
    /* 没有桌面版共享模型清单就按默认路径启动 */
  }
  // 共享 input/output 目录：优先环境变量，其次安装目录旁的 ComfyUI-Shared（桌面版布局）。
  const sharedCandidates = [
    process.env.PERSONA_COMFY_SHARED ?? '',
    installDir ? join(installDir, '..', '..', '..', 'ComfyUI-Shared') : '',
  ].filter(Boolean);
  for (const shared of sharedCandidates) {
    if (existsSync(join(shared, 'input'))) { args.push('--input-directory', join(shared, 'input')); break; }
  }
  for (const shared of sharedCandidates) {
    if (existsSync(join(shared, 'output'))) { args.push('--output-directory', join(shared, 'output')); break; }
  }
  return args;
}

function logTail(path: string, max = 500): string {
  try {
    const s = readFileSync(path, 'utf8');
    return s.slice(-max).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

/** 主模型刚卸完时 ComfyUI 后端常常已经死了；启动参数要避开 pinned memory，否则 13GB 一申请就崩。 */
let comfyStarting: Promise<{ ok: boolean; started: boolean; detail: string }> | null = null;
/** 只有「我们自己 spawn 的」ComfyUI 才允许自动杀；桌面版 ComfyUI 归用户管，绝不杀。 */
let comfyOwnedPid: number | null = null;
let comfyLastUseAt = 0;

/** 找出占用某个本地端口的进程 PID（netstat 解析，读不到就 null）。 */
/**
 * 按端口找监听进程。2026-11-29 修：旧实现用 `line.includes(':8188')`，
 * 会把「远端地址恰好含 :8188」的连接也算进去；只认本地地址以 :port 结尾且状态 LISTENING 的行。
 */
async function pidOnPort(port: number): Promise<number | null> {
  const r = await new Promise<string>((resolve) => {
    execFile('netstat', ['-ano'], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out || '')));
  });
  for (const line of r.split(/\r?\n/)) {
    const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (!m) continue;
    if (Number(m[1]) !== port) continue;
    const pid = Number(m[2]);
    if (pid > 0) return pid;
  }
  return null;
}

/** 端口上的 python 如果是我们这套 standalone-env（不是桌面版），就认领为「自己起的」。 */
async function adoptComfyPid(port = 8188): Promise<number | null> {
  const pid = await pidOnPort(port);
  if (!pid) return null;
  try {
    const p = await new Promise<string>((resolve) => {
      execFile('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`], { windowsHide: true }, (err, out) => resolve(err ? '' : String(out || '').trim()));
    });
    if (/standalone-env|ComfyUI-Installs/i.test(p)) return pid;
  } catch {
    /* 认领失败就不动它 */
  }
  return null;
}

/** 每次真正提交生成前调用：刷新「最近一次使用」时间，空闲自动杀按这个算。 */
export function touchComfyUse(): void {
  comfyLastUseAt = Date.now();
}

/**
 * 空闲回收：自己起的 ComfyUI 且超过 idleMin 分钟没用来生成 → 杀掉进程树。
 * 队列里还有任务（queue_running/queue_pending 非空）时不动，避免杀到一半的生成。
 */
export async function stopComfyIfIdle(cfg: { idleMin: number; enabled: boolean }): Promise<{ ok: boolean; skipped?: string; killed?: boolean; detail?: string }> {
  const idleMin = Number(cfg.idleMin);
  if (!cfg.enabled) return { ok: true, skipped: 'disabled' };
  if (idleMin <= 0) return { ok: true, skipped: 'disabled' };
  // 进程重启后旧 PID 丢了：按端口找回来，确认是我们这套环境再认领（桌面版 ComfyUI 永远不动）
  if (!comfyOwnedPid) {
    const adopted = await adoptComfyPid(8188);
    if (!adopted) return { ok: true, skipped: 'not_owned' };
    comfyOwnedPid = adopted;
    if (!comfyLastUseAt) comfyLastUseAt = Date.now();
  }
  if (!comfyLastUseAt) return { ok: true, skipped: 'never_used' };
  const idleMs = Date.now() - comfyLastUseAt;
  if (idleMs < idleMin * 60_000) return { ok: true, skipped: 'not_idle', detail: `${Math.round(idleMs / 60000)}min` };
  try {
    const res = await fetch('http://127.0.0.1:8188/queue', { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const q = (await res.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
      if ((q.queue_running?.length ?? 0) > 0 || (q.queue_pending?.length ?? 0) > 0) return { ok: true, skipped: 'busy' };
    }
  } catch {
    /* 探不到队列就按空闲处理 */
  }
  const pid = comfyOwnedPid;
  // 杀之前再验一次：PID 可能被系统复用，或被 pidOnPort 误认成别的程序。
  // 2026-11-29 真实事故：把 serve 自己拉起的 Edge 进程树当成 ComfyUI 杀掉，服务随后失联。
  const verified = await adoptComfyPid(8188).catch(() => null);
  if (!verified || verified !== pid) {
    comfyOwnedPid = verified;
    return { ok: true, skipped: verified ? 'pid_changed' : 'not_owned', detail: `owned=${pid} verified=${verified ?? 0}` };
  }
  const r = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err, out) => {
      resolve({ ok: !err, detail: String(err ? err.message : out || '').slice(0, 200) });
    });
  });
  if (r.ok) comfyOwnedPid = null;
  return { ok: r.ok, killed: r.ok, detail: r.detail };
}

/**
 * 内存吃紧时把「我们自己起的」ComfyUI 整个停掉。
 * 2026-11-18 真机：llama-server 吃 19–21GB 提交内存 + ComfyUI 两个 python 6.5–9.7GB + Edge 1.5GB，
 * 32GB 物理内存 + 25GB 页面文件顶不住 → Windows 判虚拟内存不足、直接杀 llama-server（表现为「模型没加载」、
 * 前端回兜底句、console code=-1 重启）。
 * 只动 standalone-env 认领得到的进程，桌面版永远不动；下次画图 ensureComfy 会自动再拉起。
 */
export async function stopComfyIfTight(minFreeGB = 12): Promise<{ ok: boolean; stopped?: boolean; reason: string }> {
  const freeGB = freemem() / 1024 ** 3;
  if (freeGB >= minFreeGB) return { ok: true, stopped: false, reason: `free_enough:${freeGB.toFixed(1)}GB` };
  if (!comfyOwnedPid) {
    const adopted = await adoptComfyPid(8188);
    if (!adopted) return { ok: true, stopped: false, reason: `not_owned:free=${freeGB.toFixed(1)}GB` };
    comfyOwnedPid = adopted;
  }
  const pid = comfyOwnedPid;
  // 同上：紧内存兜底前也要验身份，绝不误杀非 ComfyUI 的进程树。
  const verified = await adoptComfyPid(8188).catch(() => null);
  if (!verified || verified !== pid) {
    comfyOwnedPid = verified;
    return { ok: true, stopped: false, reason: verified ? `pid_changed:free=${freeGB.toFixed(1)}GB` : `not_owned:free=${freeGB.toFixed(1)}GB` };
  }
  const r = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err, out) => {
      resolve({ ok: !err, detail: String(err ? err.message : out || '').slice(0, 200) });
    });
  });
  if (r.ok) comfyOwnedPid = null;
  return { ok: r.ok, stopped: r.ok, reason: `stopped_comfy:free=${freeGB.toFixed(1)}GB:${r.detail}` };
}

export function ensureComfy(values: Record<string, unknown>): Promise<{ ok: boolean; started: boolean; detail: string }> {
  if (comfyStarting) return comfyStarting;
  comfyStarting = startComfy(values).finally(() => {
    comfyStarting = null;
  });
  return comfyStarting;
}

/** 后端 HTTP 起来 ≠ 模型清单就绪；冷启动立刻提交会得到 invalid_workflow: Value not in list。 */
async function comfyModelsReady(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/object_info`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    const j = (await res.json()) as Record<string, any>;
    const unets = j?.UNETLoader?.input?.required?.unet_name?.[0];
    const ckpts = j?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
    return (Array.isArray(unets) && unets.length > 0) || (Array.isArray(ckpts) && ckpts.length > 0);
  } catch {
    return false;
  }
}

async function startComfy(values: Record<string, unknown>): Promise<{ ok: boolean; started: boolean; detail: string }> {
  const url = String(values['comfy.url'] ?? '').trim() || 'http://127.0.0.1:8188';
  if (await ping(`${url}/system_stats`, 2500)) {
    for (let i = 0; i < 20; i++) {
      if (await comfyModelsReady(url)) {
        // 已经在跑：如果它不是桌面版、而是我们这套 standalone-env，就认领并开始计时，之后照样空闲回收
        if (!comfyOwnedPid) {
          let pn = 8188;
          try { pn = Number(new URL(url).port || 8188); } catch { /* 默认 8188 */ }
          const p = await adoptComfyPid(pn);
          if (p) {
            comfyOwnedPid = p;
            comfyLastUseAt = Date.now();
          }
        }
        return { ok: true, started: false, detail: 'already_running' };
      }
      await sleep(1500);
    }
    return { ok: true, started: false, detail: 'already_running_models_not_ready' };
  }
  const customDir = String(values['comfy.dir'] ?? '').trim();
  // 用户可能填「目录」，也可能填「启动器 / 可执行文件」。
  // 只给目录时，先按 .venv / python_embeded / 桌面版启动器三种布局自己认。
  const configuredRaw = settingString(values, 'services.comfyExe');
  let exe = '';
  let dir = '';
  let isLauncher = false;
  if (configuredRaw && existsSync(configuredRaw)) {
    const st = statSync(configuredRaw);
    if (st.isDirectory()) {
      const found = comfyPython(configuredRaw);
      if (found.python) { exe = found.python; dir = found.dir; }
      else {
        const launcher = findComfyLauncher(configuredRaw);
        if (launcher) { exe = launcher; dir = configuredRaw; isLauncher = true; }
      }
    } else {
      exe = configuredRaw;
      dir = customDir || dirname(configuredRaw);
      isLauncher = true;
    }
  }
  if (!exe) {
    // 用户明确填了目录时，必须先认这个目录自己的布局/启动器；
    // 以前这里直接 comfyPython(customDir) 会在找不到 python 后继续扫描其他盘，
    // 结果把真正想启动的桌面版/便携版目录跳过，拉起另一套 ComfyUI。
    if (customDir && existsSync(customDir)) {
      const st = statSync(customDir);
      if (st.isDirectory()) {
        const found = comfyLayoutFromDir(customDir);
        if (found.python) { exe = found.python; dir = found.dir; }
        else {
          const launcher = findComfyLauncher(customDir);
          if (launcher) { exe = launcher; dir = customDir; isLauncher = true; }
        }
      } else if (st.isFile()) {
        exe = customDir;
        dir = dirname(customDir);
        isLauncher = true;
      }
    }
  }
  if (!exe) {
    const found = comfyPython(customDir);
    exe = found.python;
    dir = found.dir;
  }
  if (!exe) {
    return {
      ok: false,
      started: false,
      detail:
        'comfy_not_found: 请在「绘图（ComfyUI）→ ComfyUI 安装位置」填 ComfyUI 目录，或填 ComfyUI.exe / run_nvidia_gpu.bat；也可以只填 comfy.url（ComfyUI 已经手动启动时）',
    };
  }
  const logPath = dir ? join(dir, 'user', 'persona-agent-comfy.log') : join(tmpdir(), 'persona-agent-comfy.log');
  let port = '8188';
  try {
    port = new URL(url).port || '8188';
  } catch {
    /* 地址不合法就用默认端口 */
  }
  let logFd: number | undefined;
  try {
    if (dir) mkdirSync(join(dir, 'user'), { recursive: true });
    logFd = openSync(logPath, 'a');
  } catch {
    /* 日志打不开就静默启动，仍然可以探活 */
  }
  let exitCode: number | null = null;
  try {
    // 2026-11-22 修复：`-s` 会跳过 site-packages，venv 里装的 torch 等包就全找不到 → 内核秒退。
    // 独立 embeddable 版才需要 `-s`；`.venv\Scripts\python.exe` 必须不加。之前唱歌自动拉起失败就是这个。
    const isVenvPython = /[\\/]\.venv[\\/]Scripts[\\/]python[^\\/]*\.exe$/i.test(exe);
    const args = isLauncher ? [] : [...(isVenvPython ? [] : ['-s']), 'main.py', '--port', port, '--enable-assets', ...comfyExtraArgs(dir)];
    // Windows 的 .bat/.cmd 不能直接 CreateProcess（Node 会抛 spawn EINVAL）。
    // 便携版/桌面版常常只给 run_nvidia_gpu.bat，这里必须走 cmd.exe /c。
    const isBatch = /\.(bat|cmd)$/i.test(exe);
    const spawnExe = isBatch ? (process.env.ComSpec || 'cmd.exe') : exe;
    // 不能写成 ['/s', '/c', `"${exe}"`]：cmd 会把带引号的路径本身当成命令名（实测 EINVAL 修完后又报“不是内部或外部命令”）。
    // 用 call + 独立参数，让 Node 负责给含空格/中文的路径加引号。
    const spawnArgs = isBatch ? ['/d', '/c', 'call', exe] : args;
    const child = spawn(spawnExe, spawnArgs, {
      cwd: dir || undefined,
      detached: true,
      stdio: logFd !== undefined ? ['ignore', logFd, logFd] : 'ignore',
      windowsHide: true,
      env: isLauncher ? process.env : { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    child.once('exit', (code) => {
      exitCode = code ?? -1;
      if (comfyOwnedPid === (child.pid ?? -1)) comfyOwnedPid = null;
    });
    comfyOwnedPid = child.pid ?? null;
    comfyLastUseAt = Date.now();
    child.unref();
  } catch (e) {
    return { ok: false, started: false, detail: `spawn_failed:${e instanceof Error ? e.message : String(e)}` };
  } finally {
    if (logFd !== undefined) {
      try { closeSync(logFd); } catch { /* ignore */ }
    }
  }
  const timeoutSec = startTimeoutSec(values, 150);
  const ticks = Math.max(3, Math.ceil((timeoutSec * 1000) / 3000));
  for (let i = 0; i < ticks; i++) {
    await sleep(3000);
    if (exitCode !== null) {
      return { ok: false, started: true, detail: `comfy_exited_${exitCode}:${logTail(logPath)}` };
    }
    if (await ping(`${url}/system_stats`, 2500)) {
      if (await comfyModelsReady(url)) return { ok: true, started: true, detail: 'started' };
      // HTTP 已经起来但模型清单还在扫盘：继续等，提前返回会让第一条工作流报 Value not in list。
    }
  }
  return { ok: false, started: true, detail: `start_timeout_${timeoutSec}s:${logTail(logPath)}` };
}
