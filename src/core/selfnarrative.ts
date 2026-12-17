/**
 * 自我叙事（第五根柱子）：让她记得「自己说过什么、答应过什么、在乎什么」。
 *
 * 原来的缺口：事实抽取只喂**用户**的文本，assistant 的回复只进 L0 归档；
 * 归档 12 轮后被折叠成「折叠了 N 条早期对话」这种账本摘要。
 * 结果是她答应过的事、说过的心里话，过一夜就与自己无关了。
 *
 * 这里补两件事：
 *  1) 从她自己的回复里抽「自我条目」（承诺 / 自我表露 / 情绪），落成 subject='self' 的记忆；
 *  2) 每轮把最近的自我条目注入 prompt（[我自己的近况]），让"我"跨轮连续。
 *
 * 纯规则、不调模型（她的话已经是模型产物，不需要再问一次模型"你说了什么"）。
 */

import type { Engine } from './pipeline.ts';

export const SELF_SUBJECT = 'self';
/** 自我条目的来源标记（供 grounding / 检索识别"这是我的事，不是对方说的"） */
export const SELF_TAG = '[我]';

export type SelfKind = 'commitment' | 'self' | 'feeling';

export interface SelfMemory {
  text: string;
  kind: SelfKind;
  /** 承重：承诺最重，其次自我表露，最后情绪 */
  loadBearing: number;
}

/** 承诺：说出口就要能兑现的东西（最能体现"她记不记得自己说过什么"） */
const COMMITMENT = /(答应|保证|说好|约好|我会|我陪你|明天|后天|下次|回头|等我|记得|别忘了|提醒你|带你)/;
/** 自我表露：偏好 / 边界 / 在意的东西 */
const DISCLOSE = /(我喜欢|我不喜欢|我讨厌|我害怕|我在意|我习惯|我最|我想要|我不想|我需要|我受不了|我的原则|我舍不得)/;
/** 情绪自陈：她自己的状态（不是复述对方）。允许「我其实也怕…」这类副词链 */
const FEELING = /我(?:其实|也|有点|有些|真的|挺|好|超|不太|不|还|一直|就是)*[^。！？\n]{0,4}(?:开心|难过|生气|委屈|累|困|饿|高兴|烦|失望|担心|害怕|怕|在意|舍不得|想念|想你)/;

/** 切句：保留标点，按句末/逗号切成可独立成立的短句 */
export function splitClauses(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  for (const ch of String(text ?? '')) {
    buf += ch;
    if (/[。！？!?…；;\n]/.test(ch)) {
      const t = buf.trim();
      if (t) out.push(t);
      buf = '';
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * 从她的回复里抽自我条目。最多 3 条，每条 ≤ 80 字；
 * 排除：反问句（"你还好吗"）、纯表情标记、指令式客服句。
 */
export function extractSelfMemories(reply: string, opts: { max?: number } = {}): SelfMemory[] {
  const max = Math.max(0, Math.min(4, Number(opts.max ?? 3)));
  if (!max) return [];
  const text = String(reply ?? '').trim();
  if (!text) return [];
  const out: SelfMemory[] = [];
  const seen = new Set<string>();
  for (const clause of splitClauses(text)) {
    const c = clause.replace(/[〔【\[][^〕】\]]{1,8}[〕】\]]/g, '').replace(/\s+/g, ' ').trim();
    if (!c || c.length < 6 || c.length > 90) continue;
    // 反问 / 只问不答：不是她的表露
    if (/[?？]\s*$/.test(c) && !COMMITMENT.test(c)) continue;
    let kind: SelfKind | null = null;
    if (COMMITMENT.test(c)) kind = 'commitment';
    else if (DISCLOSE.test(c)) kind = 'self';
    else if (FEELING.test(c)) kind = 'feeling';
    if (!kind) continue;
    const body = c.replace(/^[，,。、\s]+/, '').slice(0, 80);
    if (seen.has(body)) continue;
    seen.add(body);
    out.push({ text: body, kind, loadBearing: kind === 'commitment' ? 1.6 : kind === 'self' ? 1.2 : 0.9 });
    if (out.length >= max) break;
  }
  return out;
}

/** 写自我条目（失败不影响本轮回复） */
export async function recordSelfMemories(
  engine: Engine,
  reply: string,
  ctx: { scope_type: string; scope_id: string; personaId: string; now?: number },
): Promise<string[]> {
  const now = Number(ctx.now ?? Date.now());
  const items = extractSelfMemories(reply).filter((m) => m.text.length >= 6);
  const ids: string[] = [];
  for (const m of items) {
    try {
      const rec = await engine.store.addMemory({
        text: `${SELF_TAG} ${m.text}`,
        kind: m.kind === 'commitment' ? 'commitment' : 'event',
        layer: 'L1',
        scope_type: ctx.scope_type as never,
        scope_id: ctx.scope_id,
        visibility: 'owner_only',
        subject_id: SELF_SUBJECT,
        subject_name: null,
        persona_id: ctx.personaId || null,
        source_refs: [],
        mention_time: now,
        event_time: null,
        valid_range: null,
        w0: 1.4,
        load_bearing: m.loadBearing,
        flash: false,
        emotion: { valence: 'neu', arousal: 0.3, label: '平静', source: 'rule' } as never,
        location: false,
        evidence_count: 1,
        recall_count: 0,
        derived: true,
      });
      ids.push(rec.id);
    } catch {
      /* 单条失败不影响其他条目与回复 */
    }
  }
  return ids;
}

/**
 * 最近 7 天的自我条目（按人格过滤），给 prompt 用。
 * 承诺优先（她说过要做的事必须一直记得），其次是自我表露。
 */
export async function recentSelfMemories(
  engine: Engine,
  opts: { personaId?: string; days?: number; limit?: number; now?: number; scopeTypes?: string[]; scopeIds?: string[]; subjects?: string[] } = {},
): Promise<Array<{ id: string; text: string; kind: string; at: number; derived?: boolean }>> {
  const now = Number(opts.now ?? Date.now());
  const days = Math.max(1, Math.min(60, Number(opts.days ?? 7)));
  const limit = Math.max(0, Math.min(12, Number(opts.limit ?? 4)));
  // 2026-11-28：默认只看「她自己」的自我条目；晚间总结还要看「创建者本人」的记忆，
  // 否则永远 no_material（实测一天跳过 50 次）。
  const subjects = opts.subjects && opts.subjects.length ? opts.subjects : [SELF_SUBJECT];
  try {
    const all = engine.store.memorySince(now - days * 86_400_000, 400) as Array<Record<string, unknown>>;
    return all
      .filter((m) => subjects.includes(String(m.subject_id ?? '')))
      .filter((m) => !opts.scopeTypes || opts.scopeTypes.includes(String(m.scope_type ?? '')))
      // 自我条目也按会话隔离：和 A 说过的话不能作为「我自己的近况」喂给 B。
      .filter((m) => {
        if (!opts.scopeIds || !opts.scopeIds.length) return true;
        const sid = String(m.scope_id ?? '');
        return opts.scopeIds.some((want) => sid === want || sid.endsWith(`:${want}`));
      })
      .filter((m) => !m.superseded_by && !m.cold)
      // 2026-11-27：L2 归纳（derived）不是她的原话，是模型对多条日志的概括，
      // 里面会夹带"便利店/女仆装"这类编出来的场景。作为"我自己的近况"喂回去等于自我污染，直接排除。
      .filter((m) => m.derived !== true && !/【(场景记忆|记忆归纳)】/.test(String(m.text ?? '')))
      .filter((m) => !opts.personaId || !m.persona_id || String(m.persona_id) === String(opts.personaId))
      .filter((m) => String(m.text ?? '').trim().length > 0)
      .sort((a, b) => {
        const ca = String(a.kind ?? '') === 'commitment' ? 1 : 0;
        const cb = String(b.kind ?? '') === 'commitment' ? 1 : 0;
        if (ca !== cb) return cb - ca;
        return Number(b.mention_time ?? 0) - Number(a.mention_time ?? 0);
      })
      .slice(0, limit)
      .map((m) => ({
        id: String(m.id ?? ''),
        text: String(m.text ?? ''),
        kind: String(m.kind ?? ''),
        at: Number(m.mention_time ?? 0),
        derived: m.derived === true,
      }));
  } catch {
    return [];
  }
}

/** 拼成 prompt 一行；没有自我条目返回 null */
export function selfNarrativeLine(items: Array<{ text: string; kind: string; at: number }>, now = Date.now()): string | null {
  if (!items.length) return null;
  const fmt = (t: number): string => {
    const d = Math.max(0, now - t);
    if (d < 3_600_000) return '刚刚';
    if (d < 86_400_000) return `${Math.max(1, Math.round(d / 3_600_000))} 小时前`;
    return `${Math.round(d / 86_400_000)} 天前`;
  };
  const lines = items.map((m) => `- （${fmt(m.at)}）${m.text}`);
  return `[我自己的近况·你自己说过/答应过的事，别否认也别复述成对方说的]\n${lines.join('\n')}`;
}
