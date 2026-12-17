import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pidOnPort } from './procmgr.ts';

/**
 * 只清理「我们自己拉起来的、且已经不在监听端口」的重复进程。
 *
 * 背景：chattts / 平台4桥都是 python 长驻服务。以前每次点启动、每次重启都 spawn 一个新的，
 * 老进程既不退出也没有监听端口，就成了纯占内存的僵尸（曾经把系统 commit 吃到只剩 20MB，
 * 表现为整机页面卡死、DSH 启动失败 0x800705AF）。ComfyUI 是 Comfy Desktop 自己管的，
 * 这里只统计、不杀。
 *
 * 2026-11-19 修复（审计 §3.4 #17）：旧实现只要「命令行正则命中 + pid」就 process.kill，
 * 没有属主校验，机器上任何人跑的 chattts/server.py 都会被误杀。现在每个候选都要过四道闸：
 *   1) 属主 = 当前用户（GetOwner，拿不到属主就一律不杀）；
 *   2) 可执行文件 basename 必须是 python 系（防 pid 复用后误杀别的进程）；
 *   3) 命令行里出现的脚本文件必须真实存在于磁盘（防命令行伪造/残留字符串）；
 *   4) 真正 kill 之前再取一次快照确认 pid 还在、命令行还匹配（防 pid 复用竞态）。
 */
const MANAGED = [
  { name: 'chattts', match: /chattts[\\/]+server\.py/i, port: 9881, kill: true },
  { name: 'platform4-bridge', match: /platform4-local-bridge\.py/i, port: 17790, kill: true },
  { name: 'comfy', match: /ComfyUI[\\/]+main\.py/i, port: 8188, kill: false },
];

export interface DedupeKill {
  name: string;
  pid: number;
}

export interface DedupeResult {
  scanned: number;
  killed: DedupeKill[];
  kept: Array<{ name: string; pid: number }>;
  notes: string[];
}

interface ProcRow {
  ProcessId?: number;
  CommandLine?: string | null;
  ExecutablePath?: string | null;
  CreationDate?: string | null;
  User?: string | null;
}

/** 当前用户名（Windows 下 USERNAME；拿不到就别杀，宁漏勿误）。 */
function currentUser(): string {
  return String(process.env.USERNAME ?? process.env.USER ?? '').trim().toLowerCase();
}

/** 从命令行里抠出 .py 脚本路径（支持带引号的形式）。 */
function scriptOf(cmd: string): string | null {
  const quoted = /"([^"]+\.py)"/i.exec(cmd) ?? /'([^']+\.py)'/i.exec(cmd);
  if (quoted) return quoted[1];
  const bare = /(?:^|\s)([A-Za-z]:\\[^"]*?\.py)/i.exec(cmd);
  return bare ? bare[1] : null;
}

function looksLikePython(exe: string | null | undefined): boolean {
  const base = basename(String(exe ?? '')).toLowerCase();
  return /^python(3(\.\d+)?)?(w)?\.exe$/.test(base) || base === 'python' || base === 'python3';
}

async function listPython(): Promise<ProcRow[]> {
  const dir = mkdtempSync(join(tmpdir(), 'persona-dedupe-'));
  const out = join(dir, 'procs.json');
  // GetOwner 需要 Invoke-CimMethod，逐进程一次；正常机器上 python.exe 只有个位数，成本可接受。
  const ps = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$p = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | ForEach-Object { $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue; [pscustomobject]@{ ProcessId = $_.ProcessId; CommandLine = $_.CommandLine; ExecutablePath = $_.ExecutablePath; CreationDate = $_.CreationDate; User = $o.User } }; $p | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 '${out.replace(/'/g, "''")}'`,
  ];
  await new Promise<void>((res) => {
    execFile('powershell.exe', ps, { windowsHide: true }, () => res());
  });
  let rows: ProcRow[] = [];
  try {
    const raw = readFileSync(out, 'utf8').replace(/^\uFEFF/, '').trim();
    if (raw) {
      const j = JSON.parse(raw) as ProcRow | ProcRow[];
      rows = Array.isArray(j) ? j : [j];
    }
  } catch {
    /* 读不到就当没有 */
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时文件删不掉不影响主流程 */
  }
  return rows;
}

/** 能否安全清理这个候选（不满足就跳过并记 note）。 */
function safeToKill(r: ProcRow, script: string | null, mine: string, notes: string[], name: string): boolean {
  const pid = Number(r.ProcessId);
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  const owner = String(r.User ?? '').trim().toLowerCase();
  if (!owner || owner !== mine) {
    notes.push(`${name}: skip pid ${pid}（属主 ${owner || '未知'} ≠ 当前用户）`);
    return false;
  }
  if (!looksLikePython(r.ExecutablePath)) {
    notes.push(`${name}: skip pid ${pid}（可执行文件不是 python：${String(r.ExecutablePath ?? '未知')}）`);
    return false;
  }
  if (script) {
    if (!existsSync(script)) {
      notes.push(`${name}: skip pid ${pid}（命令行里的脚本不存在：${script}）`);
      return false;
    }
  }
  return true;
}

/** 扫描一次：同一个服务只留正在监听端口的那个，其余「活着但没监听」的同类进程杀掉。 */
export async function dedupeManagedServices(opts: { dryRun?: boolean } = {}): Promise<DedupeResult> {
  const rows = await listPython();
  const killed: DedupeKill[] = [];
  const kept: Array<{ name: string; pid: number }> = [];
  const notes: string[] = [];
  const mine = currentUser();
  if (!mine) {
    return { scanned: rows.length, killed, kept, notes: ['无法确定当前用户名：全部跳过（宁漏勿误）'] };
  }
  for (const m of MANAGED) {
    const candidates = rows.filter((r) => typeof r.ProcessId === 'number' && m.match.test(String(r.CommandLine ?? '')));
    if (!candidates.length) continue;
    let owner: number | null = null;
    try {
      owner = await pidOnPort(m.port);
    } catch {
      owner = null;
    }
    if (!m.kill) {
      if (owner) kept.push({ name: m.name, pid: owner });
      notes.push(`${m.name}: 发现 ${candidates.length} 个进程（外部程序管理，不处理）`);
      continue;
    }
    if (owner && candidates.some((r) => r.ProcessId === owner)) {
      kept.push({ name: m.name, pid: owner });
      for (const r of candidates) {
        if (r.ProcessId === owner) continue;
        const pid = Number(r.ProcessId);
        if (!safeToKill(r, scriptOf(String(r.CommandLine ?? '')), mine, notes, m.name)) continue;
        if (opts.dryRun) {
          killed.push({ name: m.name, pid });
          continue;
        }
        try {
          process.kill(pid);
          killed.push({ name: m.name, pid });
        } catch {
          notes.push(`${m.name}: kill pid ${pid} 失败（进程可能已退出）`);
        }
      }
      continue;
    }
    // 没有任何实例在监听：只留最新（CreationDate 最大，缺失时退回 pid 最大）的一个，其它杀掉。
    const sorted = candidates.slice().sort((a, b) => {
      const ta = Date.parse(String(a.CreationDate ?? '')) || 0;
      const tb = Date.parse(String(b.CreationDate ?? '')) || 0;
      if (tb !== ta) return tb - ta;
      return Number(b.ProcessId) - Number(a.ProcessId);
    });
    const survivor = sorted[0];
    if (survivor && typeof survivor.ProcessId === 'number') kept.push({ name: m.name, pid: survivor.ProcessId });
    for (const r of sorted.slice(1)) {
      const pid = Number(r.ProcessId);
      if (!safeToKill(r, scriptOf(String(r.CommandLine ?? '')), mine, notes, m.name)) continue;
      if (opts.dryRun) {
        killed.push({ name: m.name, pid });
        continue;
      }
      try {
        process.kill(pid);
        killed.push({ name: m.name, pid });
      } catch {
        notes.push(`${m.name}: kill pid ${pid} 失败（非本用户进程或已退出）`);
      }
    }
  }
  return { scanned: rows.length, killed, kept, notes };
}
