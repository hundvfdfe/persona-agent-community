/**
 * 显卡护栏（2026-11-21）：这台机器「一天没管就死机」的真凶不是应用逻辑，是显卡驱动 TDR。
 *
 * 现场证据（Windows 事件日志 + 应用日志）：
 *  - 11-20 23:43/23:46 与 11-21 00:37/01:04 各有一次 `nvlddmkm` EventID **153**（GPU 驱动 2 秒不响应，被系统重置）；
 *  - 23:54/23:55 `dwm.exe` 崩溃两次（桌面窗口管理器，画面卡死/黑屏就是它）；
 *  - 23:41 `msedge.exe` 崩溃；
 *  - 之后应用侧出现 `lms_ps_unavailable`、单次模型请求 477 秒、`model_circuit_open` —— 整条链路被判"离线"。
 *
 * 机理：16GB 卡上任何一次"两个模型短暂共存"或"显存打满"都会让驱动超时；驱动一重置，
 * CUDA 上下文就废了，LM Studio / ComfyUI 的进程还在但完全不响应，用户看到的就是死机。
 *
 * 这个模块做三件事（都是"装模型/重建上下文之前"的前置检查）：
 *  ① 显存闸门：装大模型前先看余量，不够就先清场（卸 LM Studio + ComfyUI /free）再等；
 *  ② TDR 感知：最近刚发生过驱动重置，就别急着再压一次，先等它恢复；
 *  ③ 状态落盘：`runtime/gpu-guard.json` 留痕，排障时能对上时间线。
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface GpuState {
  checkedAt: number;
  totalMiB: number;
  usedMiB: number;
  freeMiB: number;
  /** 最近一次驱动重置（TDR）的时间，0 = 查不到/没有 */
  lastTdrAt: number;
  detail: string;
}

let memo: GpuState | null = null;
let tdrCheckedAt = 0;
let lastTdrAt = 0;

const CACHE_MS = 20_000;
const TDR_CACHE_MS = 5 * 60_000;
/** TDR 之后多久内不再往卡上塞大模型（留给驱动恢复） */
const TDR_COOLDOWN_MS = 3 * 60_000;

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((res) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      res({ ok: !err, out: `${stdout ?? ''}${stderr ?? ''}`.trim() });
    });
  });
}

/** 读显存用量（nvidia-smi；没有 N 卡就返回 0，调用方按"不拦"处理） */
async function readVram(): Promise<Pick<GpuState, 'totalMiB' | 'usedMiB' | 'freeMiB'>> {
  const r = await run('nvidia-smi', ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'], 12_000);
  if (!r.ok) return { totalMiB: 0, usedMiB: 0, freeMiB: 0 };
  const first = r.out.split(/\r?\n/).find((l) => /\d/.test(l)) ?? '';
  const nums = first.split(',').map((x) => Number(x.trim()));
  if (nums.length < 3 || nums.some((n) => !Number.isFinite(n))) return { totalMiB: 0, usedMiB: 0, freeMiB: 0 };
  return { totalMiB: nums[0], usedMiB: nums[1], freeMiB: nums[2] };
}

/**
 * 最近有没有发生过「显卡驱动被系统重置」（TDR）。
 * 用 Windows 事件日志，查不到就当没有（老系统/权限不足时不误拦）。
 */
async function readLastTdr(minutes = 180): Promise<{ at: number; detail: string }> {
  const script = [
    `$ErrorActionPreference='SilentlyContinue'`,
    `$e = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='nvlddmkm'; Id=153; StartTime=(Get-Date).AddMinutes(-${minutes})} -MaxEvents 1`,
    `if ($e) { $e.TimeCreated.ToUniversalTime().ToString('o') }`,
  ].join('; ');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20_000);
 if (!r.ok || !r.out.trim()) return { at: 0, detail: 'tdr_none_or_unavailable' };
  const t = Date.parse(r.out.trim());
  return { at: Number.isFinite(t) ? t : 0, detail: `tdr_at ${r.out.trim()}` };
}

/** 当前显卡状态（带缓存，避免每次装模型都起一次 nvidia-smi + powershell） */
export async function gpuState(force = false): Promise<GpuState> {
  const now = Date.now();
  if (!force && memo && now - memo.checkedAt < CACHE_MS) return memo;
  const vram = await readVram();
  if (force || now - tdrCheckedAt > TDR_CACHE_MS) {
    const t = await readLastTdr();
    lastTdrAt = t.at;
    tdrCheckedAt = now;
    memoDetail = t.detail;
  }
  memo = { checkedAt: now, ...vram, lastTdrAt, detail: memoDetail };
  return memo;
}

let memoDetail = '';

/** 把状态写到 runtime/gpu-guard.json（排障对时间线用） */
export function persistGpuState(root: string, st: GpuState & { gate?: string }): void {
  try {
    const dir = join(root, 'runtime');
    if (!existsSync(dir)) return;
    const file = join(dir, 'gpu-guard.json');
    let prev: Record<string, unknown> = {};
    try {
      prev = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      prev = {};
    }
    writeFileSync(
      file,
      JSON.stringify({ ...prev, ...st, at: Date.now() }, null, 2),
      'utf8',
    );
  } catch {
    /* 留痕失败不影响主流程 */
  }
}

export interface GpuGateResult {
  ok: boolean;
  detail: string;
  freeMiB: number;
  totalMiB: number;
}

/**
 * 装大模型前的闸门。
 * @param needMiB 这次要往卡上塞多少（主模型 ~16000、7B ~9000、ComfyUI 图像 ~8000）
 * @param root 数据根（用于清场后落痕）；给了才会写 gpu-guard.json
 */
export async function gpuGate(needMiB: number, root = '', label = 'model'): Promise<GpuGateResult> {
  let st = await gpuState(true);
  // ① 刚发生过驱动重置：给驱动一点恢复时间，别在伤口上再加压
  if (st.lastTdrAt && Date.now() - st.lastTdrAt < TDR_COOLDOWN_MS) {
    const waitSec = Math.round((TDR_COOLDOWN_MS - (Date.now() - st.lastTdrAt)) / 1000);
    const detail = `gpu_recovering:${waitSec}s(${st.detail})`;
    if (root) persistGpuState(root, { ...st, gate: `${label}:${detail}` });
    return { ok: false, detail, freeMiB: st.freeMiB, totalMiB: st.totalMiB };
  }
  // ② 没 N 卡 / 查不到 → 不拦（别人的机器上可能是纯 CPU）
  if (!st.totalMiB) {
    return { ok: true, detail: 'gpu_unknown_allow', freeMiB: 0, totalMiB: 0 };
  }
  // ③ 余量够就不折腾
  if (st.freeMiB >= needMiB) {
    return { ok: true, detail: `free=${st.freeMiB}MiB>=${needMiB}`, freeMiB: st.freeMiB, totalMiB: st.totalMiB };
  }
  // ④ 余量不够：清场（LM Studio 卸空 + ComfyUI 释放），等 5 秒再看
  const notes: string[] = [`free=${st.freeMiB}MiB<${needMiB}`];
  try {
    const { execFile: ef } = await import('node:child_process');
    await new Promise<void>((res) => {
      ef('lms', ['unload', '--all'], { windowsHide: true, timeout: 60_000 }, () => res());
    });
    notes.push('lms unload --all');
  } catch {
    notes.push('lms_unload_skip');
  }
  try {
    await fetch('http://127.0.0.1:8188/free', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(10_000),
    });
    notes.push('comfy free');
  } catch {
    notes.push('comfy_free_skip');
  }
  await new Promise((r) => setTimeout(r, 5000));
  st = await gpuState(true);
  const detail = `${notes.join(' / ')} → free=${st.freeMiB}MiB`;
  if (root) persistGpuState(root, { ...st, gate: `${label}:${detail}` });
  if (st.freeMiB >= needMiB) return { ok: true, detail, freeMiB: st.freeMiB, totalMiB: st.totalMiB };
  // ⑤ 清了还是不够：**不硬拦**，交给 LM Studio 自己试（它有自己的 OOM 重试与 CPU 兜底）。
  //    硬拦的代价太大：这台机器上桌面应用（Edge/豆包/Steam/Photos 的硬件加速）本身就吃 2–3GB 显存，
  //    按"舒适阈值"拦的话主模型会永远装不上、聊天直接不可用。这里只留痕 + 让上游知道"这次很紧"。
  return { ok: true, detail: `${detail} < need=${needMiB}（偏紧，允许尝试）`, freeMiB: st.freeMiB, totalMiB: st.totalMiB };
}
