/**
 * 3.5 检索重排：混合召回 Top-50 → 重排 → Top-5。
 *
 * 两段式（与报告一致）：
 *  1. 混合召回：FTS5 命中 + 关键词重叠 + 时间/权重先验，合成候选池（默认 50 条）；
 *  2. 重排：有可用模型就让模型给「与问题最相关」的编号排序；模型不可用/超时/答非所问，
 *     降级为 RRF（Reciprocal Rank Fusion）直接取前 5 —— 保证永远有结果，不卡死。
 *
 * 重排只决定“谁进下一层”，可见性/作用域的硬过滤仍在 retrieve() 里做，不能被重排绕过。
 */

import type { MemoryItem } from './store.ts';
import { tokenize } from './retrieval.ts';

export interface RerankCandidate {
  item: MemoryItem;
  ftsRank: number | null;
  kwScore: number;
  recency: number;
}

export interface RerankResult {
  picked: MemoryItem[];
  by: 'model' | 'rrf';
  detail: string;
  candidates: number;
  /** 重排前的原始顺序（前 5），用于对比“重排到底改变了什么” */
  before: string[];
  /** 重排后的顺序（前 5） */
  after: string[];
  /** 位置变化：正数=被提前，负数=被推后 */
  moves: Array<{ text: string; from: number; to: number; delta: number }>;
}

function recencyScore(at: number, now: number): number {
  const days = Math.max(0, (now - at) / 86_400_000);
  return 1 / (1 + days / 7);
}

/** 混合召回：先把候选池做出来（不做最终的可见性判定） */
export function hybridRecall(
  items: MemoryItem[],
  query: string,
  ftsIds: string[],
  opts: { limit?: number; now?: number } = {},
): RerankCandidate[] {
  const now = opts.now ?? Date.now();
  const limit = opts.limit && opts.limit > 0 ? opts.limit : Number.POSITIVE_INFINITY;
  const q = new Set(tokenize(query));
  const ftsRank = new Map<string, number>();
  ftsIds.forEach((id, i) => ftsRank.set(id, i));
  const out: RerankCandidate[] = [];
  for (const it of items) {
    if (ftsRank.has(it.id)) {
      out.push({ item: it, ftsRank: ftsRank.get(it.id) ?? null, kwScore: 0, recency: recencyScore(it.mention_time, now) });
    }
  }
  // 关键词补充：FTS 没命中但词面重合的也进候选池
  const have = new Set(out.map((c) => c.item.id));
  for (const it of items) {
    if (have.has(it.id) || !q.size) continue;
    const words = new Set(tokenize(it.text));
    let inter = 0;
    for (const w of q) if (words.has(w)) inter++;
    if (!inter) continue;
    out.push({ item: it, ftsRank: null, kwScore: inter / Math.max(1, q.size), recency: recencyScore(it.mention_time, now) });
    have.add(it.id);
  }
  out.sort((a, b) => {
    const sa = (a.ftsRank === null ? 0.35 : 1 - a.ftsRank / Math.max(1, ftsIds.length)) + a.kwScore + a.recency * 0.15;
    const sb = (b.ftsRank === null ? 0.35 : 1 - b.ftsRank / Math.max(1, ftsIds.length)) + b.kwScore + b.recency * 0.15;
    return sb - sa;
  });
  return out.slice(0, limit);
}

/** RRF：按（FTS 排名、关键词排名、时间排名）融合，不依赖模型 */
export function rrfTop(cands: RerankCandidate[], k = 5, rrfK = 60): MemoryItem[] {
  const byKw = [...cands].sort((a, b) => b.kwScore - a.kwScore).map((c) => c.item.id);
  const byRec = [...cands].sort((a, b) => b.recency - a.recency).map((c) => c.item.id);
  const kwRank = new Map(byKw.map((id, i) => [id, i]));
  const recRank = new Map(byRec.map((id, i) => [id, i]));
  const score = new Map<string, number>();
  for (const c of cands) {
    const id = c.item.id;
    let s = 0;
    if (c.ftsRank !== null) s += 1 / (rrfK + c.ftsRank);
    s += 1 / (rrfK + (kwRank.get(id) ?? 999));
    s += 0.5 / (rrfK + (recRank.get(id) ?? 999));
    score.set(id, s);
  }
  return cands
    .map((c) => ({ c, s: score.get(c.item.id) ?? 0 }))
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.c.item);
}

/**
 * 模型重排：把候选按编号列给模型，要求只回编号。
 * 解析不出来 / 编号越界 / 超时 → 返回 null，让调用方降级 RRF。
 */
export async function modelRerank(
  cands: RerankCandidate[],
  query: string,
  call: (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>) => Promise<{ text: string; offline: boolean }>,
  k = 5,
): Promise<{ picked: MemoryItem[]; detail: string } | null> {
  if (cands.length <= k) return null;
  const list = cands
    .slice(0, 30)
    .map((c, i) => `${i + 1}. ${c.item.text.slice(0, 80)}`)
    .join('\n');
  const messages = [
    { role: 'system' as const, content: '你是检索重排器。只输出与问题最相关的编号，用逗号分隔，按相关性从高到低，最多 5 个。不要解释。' },
    { role: 'user' as const, content: `问题：${query}\n\n候选：\n${list}\n\n只回编号，例如：3,7,1` },
  ];
  let r: { text: string; offline: boolean };
  try {
    r = await call(messages);
  } catch {
    return null;
  }
  if (!r.text || r.offline) return null;
  const nums = (r.text.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= Math.min(30, cands.length));
  const uniq = [...new Set(nums)].slice(0, k);
  if (uniq.length < Math.min(3, k)) return null;
  return { picked: uniq.map((n) => cands[n - 1].item), detail: `模型重排：${uniq.join(',')}` };
}

/** 一步到位：混合召回 → 模型重排（可选）→ RRF 兜底 */
export async function recallAndRerank(
  items: MemoryItem[],
  query: string,
  ftsIds: string[],
  opts: {
    call?: (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>) => Promise<{ text: string; offline: boolean }>;
    k?: number;
    pool?: number;
    now?: number;
  } = {},
): Promise<RerankResult> {
  const cands = hybridRecall(items, query, ftsIds, { limit: opts.pool ?? 0, now: opts.now });
  // k 留空或 0 = 不限：召回多少就带多少（要收紧在前端设置里调，别在代码里固定写死）
  const k = opts.k && opts.k > 0 ? Math.min(opts.k, cands.length) : cands.length;
  const pre = cands.slice(0, k).map((c) => c.item);
  const before = pre.map((i) => i.text.slice(0, 40));
  const finish = (picked: MemoryItem[], by: 'model' | 'rrf', detail: string): RerankResult => {
    const after = picked.map((i) => i.text.slice(0, 40));
    const moves = before.map((text, i) => {
      const to = after.indexOf(text);
      return { text, from: i + 1, to: to < 0 ? 0 : to + 1, delta: to < 0 ? -99 : i - to };
    }).filter((m) => m.delta !== 0);
    return { picked, by, detail, candidates: cands.length, before, after, moves };
  };
  if (cands.length <= k) {
    return finish(cands.map((c) => c.item), 'rrf', `候选只有 ${cands.length} 条，直接全取`);
  }
  if (opts.call) {
    const m = await modelRerank(cands, query, opts.call, k);
    if (m) return finish(m.picked, 'model', m.detail);
  }
  return finish(rrfTop(cands, k), 'rrf', `RRF 直取 ${k} 条（模型重排不可用）`);
}
