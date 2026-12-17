/**
 * 自愈（7x24 保活）原语（社区版）：
 *  - `agentHeartbeat()`：主进程存活心跳（runtime/agent-heartbeat.json），供外部守护/排障判断"是挂了还是活着但没说话"；
 *  - `logCrash()`：崩溃落盘（runtime/crash.log）；
 *  - 退避阶梯 `backoffMs()`：给需要重试的本地任务复用。
 *
 * 本版不内置任何平台协议端的拉起/守护逻辑；平台的连接健康检查由连接器自己负责（/api/connector/doctor）。
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SelfHealState {
  /** 该链路已经连续尝试恢复几次（成功后清零） */
  attempts: number;
  lastTryAt: number;
  lastResult: string;
  lastOkAt: number;
  /** 下一次允许重试的时间（退避） */
  nextTryAt: number;
}

/** 退避阶梯（分钟）：2 → 5 → 10 → 20 → 40 → 60 上限 */
export const RECOVER_BACKOFF_MIN = [2, 5, 10, 20, 40, 60];

export function backoffMs(attempts: number): number {
  const m = RECOVER_BACKOFF_MIN[Math.max(0, Math.min(RECOVER_BACKOFF_MIN.length - 1, Number(attempts) || 0))];
  return m * 60_000;
}

function stateFile(runtimeDir: string): string {
  return join(runtimeDir, 'selfheal.json');
}

export function readSelfHeal(runtimeDir: string): Record<string, SelfHealState> {
  try {
    const raw = JSON.parse(readFileSync(stateFile(runtimeDir), 'utf8')) as Record<string, SelfHealState>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** 纯函数：二维码是否该刷新（保留给需要轮换登录码的扩展复用） */
export function shouldRefreshQr(input: { qrAgeMin: number; refreshMin: number; autoRefresh?: boolean; connected?: boolean }): boolean {
  if (input.autoRefresh === false) return false;
  if (input.connected === true) return false;
  const age = Number(input.qrAgeMin ?? 0);
  const min = Math.max(5, Number(input.refreshMin ?? 15));
  return Number.isFinite(age) && age > min;
}

/** 主进程存活心跳：写 runtime/agent-heartbeat.json（覆盖写，不膨胀） */
export function agentHeartbeat(runtimeDir: string, extra: Record<string, unknown> = {}): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const mem = process.memoryUsage();
    writeFileSync(
      join(runtimeDir, 'agent-heartbeat.json'),
      JSON.stringify({
        at: Date.now(),
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        node: process.version,
        ...extra,
      }),
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

/** 崩溃落盘：runtime/crash.log（追加，带堆栈；供 supervisor 与排障读） */
export function logCrash(runtimeDir: string, kind: string, err: unknown): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const e = err as { stack?: string; message?: string };
    const text = [`[${new Date().toISOString()}] ${kind} pid=${process.pid} uptime=${Math.round(process.uptime())}s`, String(e?.stack ?? e?.message ?? err).slice(0, 4000), ''].join('\n');
    appendFileSync(join(runtimeDir, 'crash.log'), text, 'utf8');
  } catch {
    /* 落盘失败也不能因为日志再崩一次 */
  }
}

/** 读心跳（控制台/排障用）：返回 ageMs，超过阈值即视为可疑 */
export function readAgentHeartbeat(runtimeDir: string): { at: number; pid: number; uptimeSec: number; ageMs: number } | null {
  try {
    const raw = JSON.parse(readFileSync(join(runtimeDir, 'agent-heartbeat.json'), 'utf8')) as { at?: number; pid?: number; uptimeSec?: number };
    const at = Number(raw?.at ?? 0);
    if (!at) return null;
    return { at, pid: Number(raw?.pid ?? 0), uptimeSec: Number(raw?.uptimeSec ?? 0), ageMs: Math.max(0, Date.now() - at) };
  } catch {
    return null;
  }
}