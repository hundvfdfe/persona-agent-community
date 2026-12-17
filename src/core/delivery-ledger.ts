/**
 * 外发回执账本（不碰 L0 archive）。
 *
 * 为什么需要它：
 * - 引擎在“生成回复”时就会把 assistant 行写进 L0，而真正的平台外发发生在这之后。
 * - 以前控制台“多平台会话流”直接读 L0，于是发送失败（例如平台1表情上传超时）也会
 *   显示成一条已发出的回复，主人以为对方收到了，实际没有。
 * - 这里按 archive 的 seq 记一条独立回执：sent / failed / pending。
 *   L0 正文仍然只追加、不改写；控制台按 seq 叠加回执状态。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type DeliveryStatus = 'sent' | 'failed' | 'pending';

export interface DeliveryReceipt {
  status: DeliveryStatus;
  at: number;
  channel?: string;
  error?: string;
}

const FILE = 'delivery-receipts.json';
const KEEP_MS = 7 * 86_400_000;
const MAX = 800;

function fileOf(runtimeDir: string): string {
  return join(runtimeDir, FILE);
}

function load(runtimeDir: string): Record<string, DeliveryReceipt> {
  try {
    const raw = JSON.parse(readFileSync(fileOf(runtimeDir), 'utf8')) as Record<string, DeliveryReceipt>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/**
 * 回执键必须带日期：seq 是按「当天 archive 文件」从 1 重新数的，
 * 只存 seq 会让今天第 11 条群消息误吃上周第 11 条私信的发失败回执，
 * 控制台就显示成「群 7666… 未送达」。
 */
export function deliveryKey(seq: number | undefined, at = Date.now()): string {
  const n = Number(seq ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  const day = new Date(Number(at)).toISOString().slice(0, 10);
  return `${day}#${n}`;
}

/** 记一条回执；seq 来自 store.appendArchive() 的返回值。 */
export function markDelivery(
  runtimeDir: string,
  seq: number | undefined,
  status: DeliveryStatus,
  extra: { channel?: string; error?: string } = {},
): void {
  const n = Number(seq ?? 0);
  if (!runtimeDir || !Number.isFinite(n) || n <= 0) return;
  const now = Date.now();
  const map = load(runtimeDir);
  map[deliveryKey(n, now)] = { status, at: now, channel: extra.channel, error: extra.error ? String(extra.error).slice(0, 160) : undefined };
  // 只保留最近 7 天 / 最多 800 条，避免小文件长成大日志
  const pruned: Record<string, DeliveryReceipt> = {};
  for (const [k, v] of Object.entries(map)) {
    if (now - Number(v?.at ?? 0) <= KEEP_MS) pruned[k] = v;
  }
  const keys = Object.keys(pruned).sort((a, b) => Number(pruned[b]?.at ?? 0) - Number(pruned[a]?.at ?? 0));
  const out: Record<string, DeliveryReceipt> = {};
  for (const k of keys.slice(0, MAX)) out[k] = pruned[k];
  try {
    writeFileSync(fileOf(runtimeDir), JSON.stringify(out), 'utf8');
  } catch {
    /* 回执写失败不能影响发送本身；控制台最多显示“未确认” */
  }
}

/** 供控制台批量读取；返回 `YYYY-MM-DD#seq` -> 状态。旧的无日期键按回执时间补日期后兼容。 */
export function loadDeliveryReceipts(runtimeDir: string): Record<string, DeliveryReceipt> {
  const raw = load(runtimeDir);
  const out: Record<string, DeliveryReceipt> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/^\d+$/.test(k)) {
      const migrated = deliveryKey(Number(k), Number(v?.at ?? 0));
      if (migrated) {
        out[migrated] = v;
        continue;
      }
    }
    out[k] = v;
  }
  return out;
}
