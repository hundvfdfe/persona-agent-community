/**
 * pending.ts —— 「心里还挂着的事」
 *
 * 用户口径（2026-11-24）：
 *   "第二天也能想起，比如突然想吐槽一下，或者记得昨天有啥事、有朋友不理他啥的，
 *    都有可能吐槽。目前全是自己看过的视频，比较死板。"
 *
 * 病灶：她的"素材"只有刷视频的观后感 + 目标池（在办的事）。缺一类东西——
 *   **没结果的情绪与人际牵挂**：谁没回她、什么让她憋着、什么事拖着没办完。
 *   这类东西天然会"第二天又想起来"，是自主吐槽最真实的来源。
 *
 * 做法：
 *   1) 每轮真实对话后，用规则从她/你说的句子里抠出"未了"的句子（零模型调用、零延迟）；
 *   2) 存 runtime/pending.json，7 天内有效，去重、最多 40 条；
 *   3) 表达/选题时把它们当"由头"喂进去（"昨天有人没回我"），由她自己决定提不提。
 *
 * 明确不做：不替她决定"必须提哪条"，不按时间硬推，也不假装事情解决了。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type PendingKind = 'social' | 'mood' | 'task';

export type PendingItem = {
  id: string;
  at: number;
  text: string;
  kind: PendingKind;
  /** 在最新一次被想起/提到的时间（用于排序与"又提了一遍"） */
  touched: number;
  hits: number;
};

const SIGNALS: Array<{ re: RegExp; kind: PendingKind }> = [
  { re: /(没回我|不回我|已读不回|没理我|晾着|装没看见|没搭理|不理)/, kind: 'social' },
  { re: /(等(她|他|回复|消息)|一直等|等到现在|还没等到)/, kind: 'social' },
  { re: /(有点烦|好烦|烦死|不开心|生气|郁闷|委屈|不爽|憋着|心里堵|气死)/, kind: 'mood' },
  { re: /(还没|没有解决|一直没|拖了|拖着|改天|下次吧|回头再|等有空)/, kind: 'task' },
];

const MAX_ITEMS = 40;
const KEEP_DAYS = 7;

const fileOf = (runtimeDir: string): string => join(runtimeDir, 'pending.json');

function load(runtimeDir: string): PendingItem[] {
  try {
    const raw = JSON.parse(readFileSync(fileOf(runtimeDir), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .map((r) => r as Partial<PendingItem>)
      .filter((r) => r && typeof r.text === 'string' && r.text.trim())
      .map((r) => ({
        id: String(r.id ?? ''),
        at: Number(r.at ?? 0),
        text: String(r.text ?? '').trim(),
        kind: (['social', 'mood', 'task'] as PendingKind[]).includes(r.kind as PendingKind) ? (r.kind as PendingKind) : 'mood',
        touched: Number(r.touched ?? r.at ?? 0),
        hits: Number(r.hits ?? 0),
      }));
  } catch {
    return [];
  }
}

function save(runtimeDir: string, items: PendingItem[]): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(fileOf(runtimeDir), JSON.stringify(items.slice(0, MAX_ITEMS), null, 0), 'utf8');
  } catch { /* 写不进去就算了，不阻塞对话 */ }
}

/** 按句切分（中英文句号、问号、感叹号、换行） */
function sentences(text: string): string[] {
  return String(text || '')
    .split(/[。！？!?\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 60);
}

/**
 * 从一段文本里记录"未了的事"。返回新增条数。
 * 只认命中信号词的句子，别把普通闲聊全塞进来（否则提示词会被噪音淹没）。
 */
export function recordPending(runtimeDir: string, text: string, opts: { now?: number; source?: string } = {}): number {
  const now = opts.now ?? Date.now();
  const items = load(runtimeDir);
  let added = 0;
  const existing = new Set(items.map((i) => i.text.replace(/\s+/g, '')));
  for (const s of sentences(text)) {
    const hit = SIGNALS.find((x) => x.re.test(s));
    if (!hit) continue;
    const norm = s.replace(/\s+/g, '');
    if (existing.has(norm)) continue;
    // 第一人称/第三人称都不管，原句保留；去掉她的名字前缀之类的噪音交给上层
    const id = 'pd-' + createHash('sha1').update(norm + '|' + hit.kind).digest('hex').slice(0, 12);
    items.unshift({ id, at: now, text: s, kind: hit.kind, touched: now, hits: 0 });
    existing.add(norm);
    added++;
    if (added >= 4) break; // 一轮最多存 4 条，防止一句话刷屏
  }
  if (added) {
    // 顺手清理：超过 KEEP_DAYS 的丢掉，最多 MAX_ITEMS
    const keep = items.filter((i) => now - i.at <= KEEP_DAYS * 86400000).slice(0, MAX_ITEMS);
    save(runtimeDir, keep);
  }
  return added;
}

/** 取出还挂着的（默认 7 天内），按最近被想起排序 */
export function listPending(runtimeDir: string, opts: { withinDays?: number; limit?: number; now?: number } = {}): PendingItem[] {
  const now = opts.now ?? Date.now();
  const within = (opts.withinDays ?? KEEP_DAYS) * 86400000;
  return load(runtimeDir)
    .filter((i) => now - i.at <= within)
    .sort((a, b) => b.touched - a.touched)
    .slice(0, Math.max(1, opts.limit ?? 5));
}

/** 标记某条被想起/提到了一次（不影响是否保留，只影响排序） */
export function touchPending(runtimeDir: string, id: string, now = Date.now()): void {
  const items = load(runtimeDir);
  const it = items.find((i) => i.id === id);
  if (!it) return;
  it.touched = now;
  it.hits = (it.hits ?? 0) + 1;
  save(runtimeDir, items);
}

/**
 * 给提示词用的一段话。没有就返回空串（绝不编造"她心里有事"）。
 */
export function pendingBrief(runtimeDir: string, opts: { limit?: number; now?: number } = {}): string {
  const items = listPending(runtimeDir, { limit: opts.limit ?? 3, now: opts.now });
  if (!items.length) return '';
  const label: Record<PendingKind, string> = { social: '还没回应的', mood: '心里还没过去的', task: '还没办完的' };
  const lines = items.map((i, n) => `${n + 1}. [${label[i.kind]}] ${i.text}`);
  return lines.join('\n');
}

/** 随机挑一条"突然想起来"的由头（给自主表达用）；没有则空 */
export function pickPending(runtimeDir: string, opts: { now?: number } = {}): PendingItem | null {
  const items = listPending(runtimeDir, { limit: 8, now: opts.now });
  if (!items.length) return null;
  // 越久没被提起的越容易被"突然想起"，给一点权重
  const weighted = items.map((i) => ({ i, w: 1 + Math.min(3, (Date.now() - i.touched) / 86400000) }));
  const total = weighted.reduce((s, x) => s + x.w, 0);
  let r = Math.random() * total;
  for (const x of weighted) {
    r -= x.w;
    if (r <= 0) return x.i;
  }
  return items[0] ?? null;
}

export function clearPending(runtimeDir: string, id?: string): number {
  const items = load(runtimeDir);
  if (!id) {
    save(runtimeDir, []);
    return items.length;
  }
  const left = items.filter((i) => i.id !== id);
  save(runtimeDir, left);
  return items.length - left.length;
}

export function pendingFile(runtimeDir: string): string {
  return fileOf(runtimeDir);
}

export function existsPendingFile(runtimeDir: string): boolean {
  return existsSync(fileOf(runtimeDir));
}
