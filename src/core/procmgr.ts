/**
 * 进程管理（收口处）：本项目**唯一**允许杀进程的地方，其它地方不许手写 kill。
 *
 * 纪律（用户要求）：
 *  1. 杀之前必须先确认身份：PID 文件 → 进程存活 → 命令行确实是「本安装的 cli.js serve --root <root>」
 *     → 端口监听者确实是这个 PID → /api/health 确实是我们的控制台。任何一条不成立就不杀。
 *  2. 只杀自己的控制台。平台3桥 / 平台3 / 其它 dsh 实例一律只读识别、绝不终止。
 *  3. 端口被别的进程占着时，只报告占位者是谁，然后换端口，不动它。
 */

import { spawn } from 'node:child_process';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface PidFile {
  pid: number;
  port: number;
  root: string;
  at?: number;
}

export interface ProcInfo {
  pid: number;
  name: string;
  cmd: string;
  /** 人类可读的分类：own-console / platform3bridge / platform3 / node / other / unknown */
  kind: string;
}

export interface PortOwner {
  port: number;
  pid: number | null;
  info: ProcInfo | null;
  kind: string;
  detail: string;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 端口上监听着的 PID（只读，不杀） */
export async function pidOnPort(port: number): Promise<number | null> {
  const ps = await runText('powershell.exe', [
    '-NoProfile',
    '-Command',
    `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`,
  ]);
  const n = Number(ps.trim());
  if (Number.isFinite(n) && n > 0) return n;
  // 兜底：netstat
  const ns = await runText('netstat', ['-ano']);
  for (const line of ns.split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue;
    if (!line.includes(':' + port + ' ')) continue;
    const pid = Number(line.trim().split(/\s+/).pop());
    if (Number.isFinite(pid)) return pid;
  }
  return null;
}

/** 进程名与命令行（只读） */
export async function procInfo(pid: number): Promise<ProcInfo | null> {
  if (!pidAlive(pid)) return null;
  const ps = await runText('powershell.exe', [
    '-NoProfile',
    '-Command',
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { $p.Name + "\`n" + $p.CommandLine }`,
  ]);
  const [name = '', ...rest] = ps.split('\n');
  const cmd = rest.join('\n').trim();
  return { pid, name: name.trim(), cmd, kind: classify(name.trim(), cmd) };
}

export function classify(name: string, cmd: string): string {
  const s = `${name} ${cmd}`.toLowerCase();
  if (/cli\.js.*\bserve\b/.test(s) && s.includes('persona-agent')) return 'own-console';
  if (/cli\.js.*\bserve\b/.test(s)) return 'own-console';
  if (s.includes('platform3bridge') || s.includes('platform3bridgewinbootmain')) return 'platform3bridge';
  if (/\bplatform3(\.exe)?\b/.test(s)) return 'platform3';
  if (s.includes('dsh-desktop-host') || s.includes('deepseek harness')) return 'dsh-host';
  if (s.includes('node')) return 'node';
  return name ? 'other' : 'unknown';
}

/** 谁占着这个端口（只读识别，绝不终止） */
export async function describePort(port: number): Promise<PortOwner> {
  const pid = await pidOnPort(port);
  if (!pid) return { port, pid: null, info: null, kind: 'free', detail: `端口 ${port} 空闲` };
  const info = await procInfo(pid);
  const kind = info?.kind ?? 'unknown';
  const label =
    kind === 'platform3bridge' ? '平台3桥' : kind === 'own-console' ? '本插件控制台' : kind === 'dsh-host' ? 'DeepSeek Harness' : kind === 'platform3' ? '平台3' : '其它进程';
  return {
    port,
    pid,
    info,
    kind,
    detail: `端口 ${port} 被 PID ${pid}（${label}${info?.name ? ' / ' + info.name : ''}）占着；不终止它，换端口`,
  };
}

/* ---------------- 本控制台的 pid 文件 ---------------- */

export function pidPath(root: string): string {
  return join(root, 'console.pid');
}

export async function readPidFile(root: string): Promise<PidFile | null> {
  try {
    const j = JSON.parse(await readFile(pidPath(root), 'utf8')) as PidFile;
    if (typeof j.pid === 'number' && typeof j.port === 'number') return j;
  } catch {
    /* 没有或坏掉 */
  }
  return null;
}

export async function writePidFile(root: string, port: number): Promise<void> {
  await writeFile(pidPath(root), JSON.stringify({ pid: process.pid, port, root, at: Date.now() }, null, 2), 'utf8');
}

export async function clearPidFile(root: string): Promise<void> {
  try {
    await unlink(pidPath(root));
  } catch {
    /* 已不存在 */
  }
}

/* ---------------- 身份核验 + 只杀自己 ---------------- */

export interface StopResult {
  stopped: boolean;
  detail: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

/**
 * 只杀“本安装的控制台”。逐项核验，任一项不过就返回原因，绝不强杀。
 * @param isOursHealth 可选：调用方自己判断 health 是否属于本安装（返回 true 表示是我们的）
 */
export async function stopOwnConsole(
  root: string,
  isOursHealth?: (port: number) => Promise<boolean>,
): Promise<StopResult> {
  const checks: StopResult['checks'] = [];
  const pf = await readPidFile(root);
  checks.push({ name: 'pid 文件', ok: !!pf, detail: pf ? `PID ${pf.pid} / 端口 ${pf.port}` : '没有 console.pid' });
  if (!pf) return { stopped: false, detail: '没有 console.pid，跳过（不做任何 kill）', checks };

  const alive = pidAlive(pf.pid);
  checks.push({ name: '进程存活', ok: alive, detail: alive ? `PID ${pf.pid} 在` : `PID ${pf.pid} 已不存在` });
  if (!alive) {
    await clearPidFile(root);
    return { stopped: false, detail: `PID ${pf.pid} 已不存在，清掉陈旧 pid 文件`, checks };
  }

  const info = await procInfo(pf.pid);
  const base = root.split(/[\\/]/).filter(Boolean).pop() ?? '';
  // 命令行里的中文目录可能因控制台编码变成乱码，所以：完整路径命中 → 目录名命中 → 同时含 cli.js 与 serve
  const cmdHit =
    !!info &&
    (info.cmd.includes(root) ||
      (base.length >= 4 && info.cmd.includes(base)) ||
      (info.cmd.includes('cli.js') && /\bserve\b/.test(info.cmd) && /persona-agent/i.test(info.cmd)));
  const cmdOk = !!info && info.kind === 'own-console' && (cmdHit || process.env.PERSONA_ANY_ROOT === '1');
  checks.push({
    name: '命令行是本安装的控制台',
    ok: cmdOk,
    detail: info ? `${info.name} :: ${info.cmd.slice(0, 160) || '(取不到命令行)'}` : '取不到命令行',
  });
  if (!cmdOk) {
    return { stopped: false, detail: `PID ${pf.pid} 看起来不是本安装的控制台，不杀`, checks };
  }

  const listening = await pidOnPort(pf.port);
  const portOk = listening === null || listening === pf.pid;
  checks.push({ name: '端口监听者是它', ok: portOk, detail: listening === null ? '查不到监听者（跳过该项）' : `监听 PID ${listening}` });
  if (!portOk) return { stopped: false, detail: `端口 ${pf.port} 上是 PID ${listening}，不是 ${pf.pid}，不杀`, checks };

  let ours = false;
  try {
    ours = isOursHealth ? await isOursHealth(pf.port) : false;
  } catch {
    ours = false;
  }
  checks.push({ name: 'health 属于本安装', ok: ours, detail: ours ? '通过' : '未通过' });
  if (!ours) return { stopped: false, detail: `PID ${pf.pid} 的 health 不是本安装的，不杀`, checks };

  try {
    process.kill(pf.pid, 'SIGTERM');
  } catch (e) {
    return { stopped: false, detail: `发终止信号失败：${e instanceof Error ? e.message : String(e)}`, checks };
  }
  for (let i = 0; i < 40; i++) {
    if (!pidAlive(pf.pid)) break;
    await delay(100);
  }
  const still = pidAlive(pf.pid);
  await clearPidFile(root);
  return {
    stopped: !still,
    detail: still ? `PID ${pf.pid} 仍在运行（忽略 SIGTERM，不再强杀）` : `已停止本控制台 PID ${pf.pid}`,
    checks,
  };
}

/* ---------------- 小工具 ---------------- */

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function runText(cmd: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      resolve(s);
    };
    try {
      const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      p.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      p.on('error', () => finish(''));
      p.on('close', () => finish(out));
      setTimeout(() => {
        try {
          p.kill();
        } catch {
          /* ignore */
        }
        finish(out);
      }, timeoutMs);
    } catch {
      finish('');
    }
  });
}

/** 端口是否被占用（任何进程） */
export async function portBusy(port: number): Promise<boolean> {
  return (await pidOnPort(port)) !== null;
}

/** 记一条“为什么不杀”的说明（控制台展示用） */
export function explainSkip(kind: string): string {
  if (kind === 'platform3bridge') return '平台3桥 只读识别，绝不终止；要它换端口改配置即可';
  if (kind === 'own-console') return '是本插件控制台，但不在本安装的 pid 文件里，不动它';
  return '不是本安装的进程，不动它';
}
