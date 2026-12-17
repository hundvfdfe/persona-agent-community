/**
 * 主动行为评分（2g）：熟悉度与群聊活跃度作为**乘数**，不独立成层。
 *
 * 评分 = 紧迫度 × 相关性 × 用户接受度历史 × 时间合适度 × 熟悉度系数 × 活跃度系数
 * 门控 = 三层开关（app ∧ session ∧ type）为前置；本函数只管“分数与是否该发”。
 * 决策 = 确定性优先：首选 ≥0.55 且领先次选 ≥0.15 直接采纳；竞争态才加权随机。
 */

export interface ProactiveInput {
  /** 驱力+外部事件给的紧迫度 0..1 */
  urgency: number;
  /** 与当前话题/记忆的相关性 0..1 */
  relevance: number;
  /** 历史接受率 0..1（没有历史给 0.5） */
  acceptance?: number;
  /** 时间合适度 0..1（静默时段应给 0） */
  timing: number;
  /** 熟悉度 0..1 → 系数 0.6..1.3 */
  familiarity?: number;
  /** 群聊活跃度 0..1 → 系数 0.8..1.2 */
  activity?: number;
  /** 是否直接 @/引用（被动回复不受频率上限，但仍受去重） */
  mentioned?: boolean;
}

export interface ProactiveScore {
  score: number;
  factors: { urgency: number; relevance: number; acceptance: number; timing: number; familiarity: number; activity: number };
  /** 是否达到发送阈值 */
  pass: boolean;
  reason: string;
}

export function familiarityFactor(f: number | undefined): number {
  const v = Math.max(0, Math.min(1, f ?? 0.3));
  return Math.round((0.6 + 0.7 * v) * 1000) / 1000; // 0→0.6, 1→1.3
}

export function activityFactor(a: number | undefined): number {
  const v = Math.max(0, Math.min(1, a ?? 0.5));
  return Math.round((0.8 + 0.4 * v) * 1000) / 1000; // 0→0.8, 1→1.2
}

export function scoreProactive(input: ProactiveInput, threshold = 0.35): ProactiveScore {
  const acceptance = input.acceptance ?? 0.5;
  const fFam = familiarityFactor(input.familiarity);
  const fAct = activityFactor(input.activity);
  const base = input.urgency * input.relevance * acceptance * input.timing;
  const score = Math.max(0, Math.min(1.5, base * fFam * fAct));
  const pass = input.mentioned ? score > 0 : score >= threshold;
  return {
    score: Math.round(score * 1000) / 1000,
    factors: {
      urgency: input.urgency,
      relevance: input.relevance,
      acceptance,
      timing: input.timing,
      familiarity: Math.round(fFam * 1000) / 1000,
      activity: Math.round(fAct * 1000) / 1000,
    },
    pass,
    reason: pass ? (input.mentioned ? 'mentioned' : 'above-threshold') : 'below-threshold',
  };
}

export interface Candidate {
  id: string;
  score: number;
}

/**
 * 确定性优先门控：首选概率 ≥0.55 且领先次选 ≥0.15 → 直接选；否则加权随机。
 * rand 可注入（测试用），默认 Math.random。
 */
export function decide(candidates: Candidate[], rand: () => number = Math.random): { chosen: string | null; mode: 'deterministic' | 'weighted-random' | 'none'; lead: number } {
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  if (sorted.length === 0) return { chosen: null, mode: 'none', lead: 0 };
  if (sorted.length === 1) return { chosen: sorted[0].id, mode: 'deterministic', lead: sorted[0].score };
  const top = sorted[0];
  const second = sorted[1];
  const lead = top.score - second.score;
  if (top.score >= 0.55 && lead >= 0.15) return { chosen: top.id, mode: 'deterministic', lead: Math.round(lead * 1000) / 1000 };
  const total = sorted.reduce((a, c) => a + Math.max(0, c.score), 0);
  if (total <= 0) return { chosen: sorted[0].id, mode: 'weighted-random', lead };
  let r = rand() * total;
  for (const c of sorted) {
    r -= Math.max(0, c.score);
    if (r <= 0) return { chosen: c.id, mode: 'weighted-random', lead: Math.round(lead * 1000) / 1000 };
  }
  return { chosen: sorted[0].id, mode: 'weighted-random', lead: Math.round(lead * 1000) / 1000 };
}
