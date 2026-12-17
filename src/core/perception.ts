/**
 * 感知卡（2f）：五维结构化，只在夜间巩固中更新，行为信号驱动。
 *
 * 维度：交流风格 / 情绪倾向 / 对主用户态度 / 互动模式 / 可靠性。
 * 约束：
 *  - **单条陈述不得更新**（只吃行为统计：消息条数、平均长度、情绪词分布、会话跨度）；
 *  - 只在巩固里跑（由 consolidate.ts 调用）；
 *  - 群友感知卡永不触发 Adaptive 演化（这里只写画像，不碰人格）。
 */

import { Store, type PersonProfile, type ArchiveRecord } from './store.ts';
import { tokenize } from './retrieval.ts';

export interface PerceptionCard {
  /** 交流风格：简洁 ↔ 絮叨（0..1，越大越长） */
  styleVerbosity: number;
  /** 情绪倾向：负 ↔ 正（-1..1） */
  affectTendency: number;
  /** 对主用户态度：疏 ↔ 亲（0..1） */
  attitudeToOwner: number;
  /** 互动模式：偶发 ↔ 高频（0..1） */
  interactionFrequency: number;
  /** 可靠性：发言与事实的自洽度（0..1，暂无事实核验时给中性 0.5） */
  reliability: number;
  /** 证据计数与更新时间（用于 UI 与审计） */
  evidenceMessages: number;
  updatedAt: number;
}

const POS = ['好', '开心', '喜欢', '谢谢', '棒', '顺利', '哈哈', '不错'];
const NEG = ['烦', '累', '难过', '讨厌', '生气', '崩溃', '不行', '差'];

export function emptyCard(): PerceptionCard {
  return {
    styleVerbosity: 0.5,
    affectTendency: 0,
    attitudeToOwner: 0.5,
    interactionFrequency: 0.3,
    reliability: 0.5,
    evidenceMessages: 0,
    updatedAt: 0,
  };
}

/** 只从行为信号估计，不从任何一句话的内容下结论 */
export function estimateCard(records: ArchiveRecord[], person: PersonProfile): PerceptionCard {
  const msgs = records.filter((r) => r.role !== 'system_event' && !r.event);
  if (msgs.length === 0) return { ...emptyCard(), updatedAt: Date.now() };
  const lens = msgs.map((m) => m.text.length);
  const avgLen = lens.reduce((a, b) => a + b, 0) / lens.length;
  // 平均长度：20 字以下偏简洁，80 字以上偏絮叨
  const styleVerbosity = Math.max(0, Math.min(1, (avgLen - 20) / 60));

  let pos = 0;
  let neg = 0;
  for (const m of msgs) {
    for (const w of POS) if (m.text.includes(w)) pos++;
    for (const w of NEG) if (m.text.includes(w)) neg++;
  }
  const affectTendency = pos + neg === 0 ? 0 : Math.max(-1, Math.min(1, (pos - neg) / (pos + neg)));

  const days = Math.max(1, (Date.now() - person.first_seen) / 86_400_000);
  const interactionFrequency = Math.max(0, Math.min(1, msgs.length / Math.max(1, days * 6)));

  // 对主用户态度：与主用户同会话出现越多、语气越正，越亲近（行为统计，不看单句）
  const toOwner = records.filter((r) => r.scope_type === 'owner' || r.subject_id === 'owner').length;
  const share = toOwner / Math.max(1, records.length);
  const attitudeToOwner = Math.max(0, Math.min(1, 0.35 + 0.4 * share + 0.25 * Math.max(0, affectTendency)));

  return {
    styleVerbosity: Math.round(styleVerbosity * 1000) / 1000,
    affectTendency: Math.round(affectTendency * 1000) / 1000,
    attitudeToOwner: Math.round(attitudeToOwner * 1000) / 1000,
    interactionFrequency: Math.round(interactionFrequency * 1000) / 1000,
    reliability: 0.5,
    evidenceMessages: msgs.length,
    updatedAt: Date.now(),
  };
}

/**
 * 夜间巩固里更新感知卡：按 person 的各个场景档案分别算，写回 scene_profiles[sid].card。
 * 返还更新了几张卡。
 *
 * 2026-11 修复：`scene_profiles` 从来没有代码去填充（identity 建人时是 `{}`），
 * 于是这里永远遍历空对象、永远返回 0——「感知卡」整条链路是死的。
 * 现在场景键从**归档的实际 scope** 推导（该人作为 subject 或私聊对方出现的会话）。
 */
export async function updatePerceptionCards(store: Store): Promise<number> {
  const persons = await store.loadPersons();
  const all = await store.readArchive();
  let updated = 0;
  for (const p of Object.values(persons)) {
    const pid = String((p as { id?: string }).id ?? '');
    const uid = String((p as { uid?: string }).uid ?? pid);
    const mine = all.filter((r) => {
      if (r.event || r.role === 'system_event') return false;
      // 群聊是独立会话类型：群里的发言不能产出/更新任何成员的人物侧写场景卡。
      if (r.scope_type === 'group') return false;
      const subject = String(r.subject_id ?? '');
      const scopeId = String(r.scope_id ?? '');
      return (pid && subject === pid) || (uid && subject === uid) || (r.scope_type === 'private' && ((pid && scopeId === pid) || (uid && scopeId === uid)));
    });
    const scenes = new Map<string, ArchiveRecord[]>();
    for (const r of mine) {
      const key = `${r.scope_type}:${r.scope_id}`;
      const arr = scenes.get(key) ?? [];
      arr.push(r);
      scenes.set(key, arr);
    }
    const profiles = (((p as { scene_profiles?: Record<string, unknown> }).scene_profiles ??= {}) as Record<string, { card?: PerceptionCard }>);
    let changed = false;
    for (const [sid, records] of scenes) {
      if (records.length < 2) continue;
      profiles[sid] = { ...(profiles[sid] ?? {}), card: estimateCard(records, p as never) };
      updated++;
      changed = true;
    }
    if (changed) await store.upsertPerson(p);
  }
  return updated;
}

/** 只读视图（UI 用） */
export function cardSummary(card: PerceptionCard): string {
  const f = (n: number) => n.toFixed(2);
  return `风格${f(card.styleVerbosity)} 情绪${f(card.affectTendency)} 态度${f(card.attitudeToOwner)} 频率${f(card.interactionFrequency)} 可靠${f(card.reliability)}`;
}

/**
 * 五维卡（PersonBook.aggregateCards 产出的字符串版）→ 一句人话。
 * 与 cardNarrative 分工：cardNarrative 读数字卡（场景档案），这里读夜间汇总的字符串卡。
 */
export function card5Narrative(c: { style?: string; emotion?: string; attitudeToOwner?: string; interaction?: string; evidence?: number; impression?: string; confidence?: number } | null | undefined): string {
  if (!c || Number(c.evidence ?? 0) < 2) return '';
  const base = String(c.impression ?? '').trim();
  const parts = base
    ? [base]
    : [c.style, c.emotion, `找你${c.interaction ?? '不常'}`, `对你${c.attitudeToOwner ?? '一般'}`];
  const conf = Number(c.confidence ?? 0);
  if (conf > 0 && conf < 0.35) parts.push('这条印象还不稳，别当成定论');
  return parts.filter((x) => typeof x === 'string' && x.length > 0).join('、');
}

/**
 * 把感知卡翻成人话（注入 prompt 用）。
 *
 * 此前感知卡只在控制台里给人看，模型一个字也看不到——「她私底下给你算了画像，
 * 转头跟你说话时一句也不用」。这里按维度取词组，永远不出现裸数字。
 */
export function cardNarrative(card: PerceptionCard | null | undefined): string {
  if (!card || Number(card.evidenceMessages ?? 0) < 2) return '';
  const pick = (v: number, words: string[]): string => {
    const x = Math.max(0, Math.min(1, Number(v)));
    const idx = x < 0.2 ? 0 : x < 0.4 ? 1 : x < 0.6 ? 2 : x < 0.8 ? 3 : 4;
    return words[idx];
  };
  const parts = [
    `说话${pick(card.styleVerbosity, ['很短', '偏短', '长短适中', '说得比较多', '话很多'])}`,
    `情绪${pick((card.affectTendency + 1) / 2, ['偏负面', '偏沉', '平稳', '偏正面', '很正面'])}`,
    `对你${pick(card.attitudeToOwner, ['很疏远', '有点距离', '一般', '比较亲近', '很亲近'])}`,
    `找你${pick(card.interactionFrequency, ['很少', '不太频繁', '时有时无', '比较频繁', '很频繁'])}`,
  ];
  return parts.join('、');
}

export { tokenize };
