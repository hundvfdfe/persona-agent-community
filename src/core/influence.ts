/**
 * 非创建者轻度影响（严格受限，绝不碰核心人格）。
 *
 * 允许影响（仅表层）：
 *  - style.replyLength / style.memeDensity / style.emojiDensity（互动习惯三维）
 *  - 对特定群友的熟悉度（走 PersonBook，本来就该有）
 * 绝对不动：Kernel 任何字段、对主用户的认知、Adaptive 演化门禁证据池、隐私与作用域。
 *
 * 护栏：
 *  - 单次 |Δ| ≤ 0.02×权重；累计 |Δ| ≤ 0.1，到顶锁死；
 *  - 24h 内与该用户无互动 → 该用户的贡献回落为 0；
 *  - 权重：创建者私聊 1.0 / 群友 0.3 / 普通网友 0.1；
 *  - 每次变更写 audit（时间、来源、维度、改前、改后）。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type InfluenceDim = 'style.replyLength' | 'style.memeDensity' | 'style.emojiDensity';

export interface InfluenceEntry {
  at: number;
  uid: string;
  platform: string;
  weight: number;
  dim: InfluenceDim;
  delta: number;
  before: number;
  after: number;
  source: 'creator' | 'group' | 'stranger';
}

export interface InfluenceState {
  entries: InfluenceEntry[];
  /** 每个维度的当前累计偏移（由 entries 重算，避免漂移） */
  offsets: Record<InfluenceDim, number>;
  locked: Record<InfluenceDim, boolean>;
}

const DIMS: InfluenceDim[] = ['style.replyLength', 'style.memeDensity', 'style.emojiDensity'];
const PER_CALL = 0.02;
const CAP = 0.1;
const IDLE_MS = 24 * 3_600_000;

export function weightOf(kind: 'creator' | 'group' | 'stranger'): number {
  return kind === 'creator' ? 1.0 : kind === 'group' ? 0.3 : 0.1;
}

function emptyOffsets(): Record<InfluenceDim, number> {
  return { 'style.replyLength': 0, 'style.memeDensity': 0, 'style.emojiDensity': 0 };
}

function emptyLocked(): Record<InfluenceDim, boolean> {
  return { 'style.replyLength': false, 'style.memeDensity': false, 'style.emojiDensity': false };
}

export class InfluenceBook {
  readonly root: string;
  private file: string;

  constructor(memoryRoot: string) {
    this.root = join(memoryRoot, 'runtime');
    this.file = join(this.root, 'influence.json');
  }

  async load(): Promise<InfluenceState> {
    let entries: InfluenceEntry[] = [];
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as { entries?: InfluenceEntry[] };
      entries = Array.isArray(raw.entries) ? raw.entries : [];
    } catch {
      entries = [];
    }
    return this.recompute(entries);
  }

  private recompute(entries: InfluenceEntry[]): InfluenceState {
    const offsets = emptyOffsets();
    const locked = emptyLocked();
    for (const e of entries) offsets[e.dim] = Math.round((offsets[e.dim] + e.delta) * 10000) / 10000;
    for (const d of DIMS) {
      offsets[d] = Math.max(-CAP, Math.min(CAP, offsets[d]));
      locked[d] = Math.abs(offsets[d]) >= CAP - 1e-9;
    }
    return { entries, offsets, locked };
  }

  private async save(state: InfluenceState): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.file, JSON.stringify({ entries: state.entries }, null, 2), 'utf8');
  }

  /** 24h 无互动 → 该用户的贡献回落为 0（返回被移除的条目） */
  async decay(now = Date.now()): Promise<InfluenceEntry[]> {
    const st = await this.load();
    const lastByUser = new Map<string, number>();
    for (const e of st.entries) lastByUser.set(e.uid, Math.max(lastByUser.get(e.uid) ?? 0, e.at));
    const dropped = st.entries.filter((e) => now - (lastByUser.get(e.uid) ?? e.at) > IDLE_MS);
    if (!dropped.length) return [];
    const keep = st.entries.filter((e) => !dropped.includes(e));
    await this.save(this.recompute(keep));
    return dropped;
  }

  /** 应用一次影响；返回改前/改后与实际 delta，超上限锁死时 delta=0 */
  async apply(input: { uid: string; platform: string; source: 'creator' | 'group' | 'stranger'; dim: InfluenceDim; direction: 1 | -1 }, now = Date.now()): Promise<{ ok: boolean; locked: boolean; before: number; after: number; delta: number }> {
    await this.decay(now);
    const st = await this.load();
    const before = st.offsets[input.dim];
    const weight = weightOf(input.source);
    const requested = PER_CALL * weight * input.direction;
    // 还能往这个方向走多少（正方向 = 上限-当前；负方向 = 当前-下限）
    const availMag = input.direction > 0 ? CAP - before : before + CAP;
    const delta = availMag <= 1e-9 ? 0 : Math.min(Math.abs(requested), availMag) * Math.sign(requested);
    if (Math.abs(delta) < 1e-9) return { ok: false, locked: true, before, after: before, delta: 0 };
    const after = Math.round((before + delta) * 10000) / 10000;
    const entry: InfluenceEntry = { at: now, uid: input.uid, platform: input.platform, weight, dim: input.dim, delta: Math.round(delta * 10000) / 10000, before, after, source: input.source };
    const entries = [...st.entries, entry];
    const next = this.recompute(entries);
    await this.save(next);
    return { ok: true, locked: next.locked[input.dim], before, after, delta: entry.delta };
  }

  /** 一键恢复基线：只清非创建者，创建者的影响保留 */
  async resetNonCreator(): Promise<{ removed: number; kept: number }> {
    const st = await this.load();
    const kept = st.entries.filter((e) => e.source === 'creator');
    await this.save(this.recompute(kept));
    return { removed: st.entries.length - kept.length, kept: kept.length };
  }
}

/** 从一句话里识别“影响哪个维度、往哪边调” */
export function parseInfluenceIntent(text: string): Array<{ dim: InfluenceDim; direction: 1 | -1 }> {
  const t = String(text ?? '');
  const out: Array<{ dim: InfluenceDim; direction: 1 | -1 }> = [];
  const shorter = /(说话|回复|回答|说).{0,4}(太|有点|有些)?长|短一点|简短点|话少点|别啰嗦/.test(t);
  const longer = /(说话|回复|回答).{0,4}(太|有点)?短|多说点|话多点/.test(t);
  if (shorter) out.push({ dim: 'style.replyLength', direction: -1 });
  else if (longer) out.push({ dim: 'style.replyLength', direction: 1 });
  const lessMeme = /(玩梗|梗|玩笑).{0,4}(太|有点)?多|少点梗|别玩梗/.test(t);
  const moreMeme = /(玩梗|梗).{0,4}(太|有点)?少|多玩点梗/.test(t);
  if (lessMeme) out.push({ dim: 'style.memeDensity', direction: -1 });
  else if (moreMeme) out.push({ dim: 'style.memeDensity', direction: 1 });
  const lessEmoji = /(表情|表情包).{0,4}(太|有点)?多|少发点表情|别发表情/.test(t);
  const moreEmoji = /(表情|表情包).{0,4}(太|有点)?少|多发点表情/.test(t);
  if (lessEmoji) out.push({ dim: 'style.emojiDensity', direction: -1 });
  else if (moreEmoji) out.push({ dim: 'style.emojiDensity', direction: 1 });
  return out;
}

/** 给 prompt 用的一行语气微调（仅在非零时注入） */
export function styleHint(offsets: Record<InfluenceDim, number>): string | null {
  const parts: string[] = [];
  if (offsets['style.replyLength']) parts.push(`回复长度${offsets['style.replyLength'] > 0 ? '略长' : '略短'}（${offsets['style.replyLength'].toFixed(3)}）`);
  if (offsets['style.memeDensity']) parts.push(`玩梗密度${offsets['style.memeDensity'] > 0 ? '略高' : '略低'}（${offsets['style.memeDensity'].toFixed(3)}）`);
  if (offsets['style.emojiDensity']) parts.push(`表情密度${offsets['style.emojiDensity'] > 0 ? '略高' : '略低'}（${offsets['style.emojiDensity'].toFixed(3)}）`);
  return parts.length ? `【语气微调（来自互动习惯，不影响事实与边界）】${parts.join('；')}` : null;
}

/** 只读摘要：给 UI 与测试用 */
export async function influenceSummary(memoryRoot: string, now = Date.now()): Promise<{ offsets: Record<InfluenceDim, number>; locked: Record<InfluenceDim, boolean>; warn: boolean; recent: InfluenceEntry[]; total: number }> {
  const book = new InfluenceBook(memoryRoot);
  const st = await book.load();
  const recent = st.entries.filter((e) => now - e.at < 7 * 86_400_000).slice(-20).reverse();
  const warn = DIMS.some((d) => Math.abs(st.offsets[d]) > 0.08);
  return { offsets: st.offsets, locked: st.locked, warn, recent, total: st.entries.length };
}

export function dimsList(): InfluenceDim[] {
  return [...DIMS];
}

export function influenceFileExists(memoryRoot: string): boolean {
  return existsSync(join(memoryRoot, 'runtime', 'influence.json'));
}
