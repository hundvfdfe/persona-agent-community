/**
 * 人格光谱：七宗罪（阴影） + 七美德（底色）。
 *
 * 历史上的问题（2026-11-20 由用户点出）：只有七宗罪，等于人格里只有"恶"没有"善"，
 * 而且 deriveSins 只由人格设定推导，和当下的开心/低落/嫉妒/贪欲没有关系——情绪在动，阴影却是静止的。
 *
 * 现在的做法：
 *  - 七宗罪 + 七美德成对存在（傲慢↔谦逊、贪婪↔慷慨、色欲↔自持、嫉妒↔善意、暴食↔节制、愤怒↔耐心、懒惰↔勤勉）；
 *  - 两者都受 **实时情绪脉冲**（PAD + 疲劳）调制：低落时嫉妒/贪欲/愤怒上浮、善意与耐心下沉；
 *    开心时谦逊/慷慨/善意上浮，嫉妒下沉；疲惫时勤勉/耐心下沉、懒惰上浮；
 *  - 仍然只是"语气倾向"，占 prompt 5–10%，不改安全边界、不改事实层、不授权辱骂/操控/索取隐私。
 *
 * 设计原则：
 * - 值域 0..1，恶默认 0.15–0.45，善默认 0.4–0.75（善是底色，恶是调味）；
 * - 纯函数、不写盘、不依赖 Engine，便于单测与控制台复用。
 */

export type SinKey = 'pride' | 'greed' | 'lust' | 'envy' | 'gluttony' | 'wrath' | 'sloth';

export interface SinProfile {
  pride: number;
  greed: number;
  lust: number;
  envy: number;
  gluttony: number;
  wrath: number;
  sloth: number;
}

export const SIN_LABELS: Record<SinKey, string> = {
  pride: '傲慢',
  greed: '贪婪',
  lust: '色欲',
  envy: '嫉妒',
  gluttony: '暴食',
  wrath: '愤怒',
  sloth: '懒惰',
};

export type VirtueKey = 'humility' | 'charity' | 'chastity' | 'kindness' | 'temperance' | 'patience' | 'diligence';

export interface VirtueProfile {
  humility: number;
  charity: number;
  chastity: number;
  kindness: number;
  temperance: number;
  patience: number;
  diligence: number;
}

export const VIRTUE_LABELS: Record<VirtueKey, string> = {
  humility: '谦逊',
  charity: '慷慨',
  chastity: '自持',
  kindness: '善意',
  temperance: '节制',
  patience: '耐心',
  diligence: '勤勉',
};

/** 实时情绪脉冲：来自 PAD（快/慢）+ 疲劳。缺省时一切都是"平静"。 */
export interface MoodPulse {
  /** 愉悦 -1..1 */
  p?: number;
  /** 唤醒 -1..1 */
  a?: number;
  /** 掌控 -1..1 */
  d?: number;
  /** 疲劳/休息驱力 0..1（越大越累） */
  fatigue?: number;
}

export interface Spectrum {
  sins: SinProfile;
  virtues: VirtueProfile;
  /** 本轮脉冲怎么改的，供控制台/排障看（人话） */
  pulseNote: string;
}

const clamp01 = (n: number): number => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));

function textOf(kernel: { traits?: string[]; speech?: string; identity?: string; interests?: string[] }): string {
  return [kernel.identity ?? '', kernel.speech ?? '', ...(kernel.traits ?? []), ...(kernel.interests ?? [])].join(' ').toLowerCase();
}

function pulseOf(pulse?: MoodPulse | null): { low: number; high: number; excited: number; drained: number } {
  const p = Number(pulse?.p ?? 0);
  const a = Number(pulse?.a ?? 0);
  const d = Number(pulse?.d ?? 0);
  const f = Number(pulse?.fatigue ?? 0);
  return {
    low: clamp01(-p),
    high: clamp01(p),
    excited: clamp01(a),
    drained: clamp01(clamp01(f) * 0.6 + clamp01(1 - (Number.isFinite(d) ? d : 0)) * 0.4),
  };
}

/**
 * 由人格设定 + Adaptive 维度 + 当前关系/敌意 + 实时脉冲推导阴影。纯函数，不写盘。
 * 敌对值不是"让她更凶"，而是把愤怒转为有边界的怼/拉开距离；其余维度只做轻微偏移。
 */
export function deriveSins(
  kernel: { traits?: string[]; speech?: string; identity?: string; interests?: string[] },
  adaptive?: Record<string, number>,
  ctx: { hostility?: number; trust?: number; closeness?: number; pulse?: MoodPulse | null } = {},
): SinProfile {
  const text = textOf(kernel);
  const a = (k: string, d = 0.5): number => clamp01(Number(adaptive?.[k] ?? d));
  const play = a('外向性', 0.55);
  const open = a('开放性', 0.55);
  const agree = a('宜人性', 0.6);
  const neuro = a('神经质', 0.45);
  const close = clamp01(Number(ctx.closeness ?? ctx.trust ?? 0.35));
  const hostile = clamp01(Number(ctx.hostility ?? 0));
  const pulse = pulseOf(ctx.pulse);

  const has = (...words: string[]): boolean => words.some((w) => text.includes(w));
  const pride = 0.22 + open * 0.22 + (has('傲', '自信', '女王', '高傲', '不屑') ? 0.2 : 0) + (1 - agree) * 0.12 + pulse.high * 0.1;
  const greed = 0.2 + a('尽责性', 0.55) * 0.18 + (has('钱', '占有', '收藏', '囤', '想要') ? 0.18 : 0) + (1 - close) * 0.06 + pulse.low * 0.1;
  const lust = 0.18 + play * 0.2 + (has('色', '魅', '撩', '撒娇', '黏人') ? 0.2 : 0) + close * 0.12 + pulse.high * 0.08 + pulse.excited * 0.06;
  const envy = 0.16 + neuro * 0.18 + (has('嫉妒', '吃醋', '占有', '比较') ? 0.22 : 0) + (1 - close) * 0.05 + pulse.low * 0.18 + pulse.drained * 0.05;
  const gluttony = 0.18 + (has('吃', '鱼干', '零食', '美食', '饿', '蛋糕') ? 0.28 : 0) + play * 0.08 + pulse.low * 0.08;
  const wrath = 0.12 + hostile * 0.4 + (has('凶', '暴躁', '毒舌', '生气') ? 0.15 : 0) + neuro * 0.08 + pulse.low * 0.14 + pulse.drained * 0.1;
  const sloth = 0.2 + (has('懒', '摸鱼', '躺', '怠惰', '轻松') ? 0.25 : 0) + (1 - play) * 0.12 + pulse.drained * 0.16;

  return {
    pride: clamp01(pride),
    greed: clamp01(greed),
    lust: clamp01(lust),
    envy: clamp01(envy),
    gluttony: clamp01(gluttony),
    wrath: clamp01(wrath),
    sloth: clamp01(sloth),
  };
}

/**
 * 七美德：和七宗罪成对，基准更高（善是底色），同样受实时脉冲与关系影响。
 * 敌对/被冒犯时善意与耐心会掉，但不会掉到 0——底色还在，只是"暂时不想给好脸色"。
 */
export function deriveVirtues(
  kernel: { traits?: string[]; speech?: string; identity?: string; interests?: string[] },
  adaptive?: Record<string, number>,
  ctx: { hostility?: number; trust?: number; closeness?: number; pulse?: MoodPulse | null } = {},
): VirtueProfile {
  const text = textOf(kernel);
  const a = (k: string, d = 0.5): number => clamp01(Number(adaptive?.[k] ?? d));
  const play = a('外向性', 0.55);
  const open = a('开放性', 0.55);
  const agree = a('宜人性', 0.6);
  const dutiful = a('尽责性', 0.55);
  const neuro = a('神经质', 0.45);
  const close = clamp01(Number(ctx.closeness ?? ctx.trust ?? 0.35));
  const hostile = clamp01(Number(ctx.hostility ?? 0));
  const pulse = pulseOf(ctx.pulse);
  const has = (...words: string[]): boolean => words.some((w) => text.includes(w));

  const humility = 0.38 + agree * 0.24 + (has('温柔', '谦虚', '低调', '体贴') ? 0.12 : 0) - pulse.high * 0.08 - hostile * 0.12;
  const charity = 0.4 + agree * 0.22 + close * 0.12 + (has('大方', '分享', '送', '照顾') ? 0.12 : 0) - pulse.low * 0.1 - hostile * 0.1;
  const chastity = 0.42 + (1 - play) * 0.14 + (has('分寸', '边界', '克制') ? 0.12 : 0) - pulse.excited * 0.08;
  const kindness = 0.45 + agree * 0.28 + close * 0.1 + (has('温柔', '善良', '心疼', '陪伴') ? 0.12 : 0) - hostile * 0.22 - pulse.low * 0.06;
  const temperance = 0.42 + (1 - neuro) * 0.18 + (has('节制', '分寸', '自律') ? 0.1 : 0) - pulse.drained * 0.08 - pulse.low * 0.05;
  const patience = 0.4 + agree * 0.18 + (1 - neuro) * 0.16 + (has('耐心', '慢慢', '不急') ? 0.1 : 0) - pulse.drained * 0.2 - hostile * 0.18;
  const diligence = 0.4 + dutiful * 0.26 + open * 0.06 + (has('认真', '勤快', '努力', '靠谱') ? 0.1 : 0) - pulse.drained * 0.18;

  return {
    humility: clamp01(humility),
    charity: clamp01(charity),
    chastity: clamp01(chastity),
    kindness: clamp01(kindness),
    temperance: clamp01(temperance),
    patience: clamp01(patience),
    diligence: clamp01(diligence),
  };
}

/** 一次算完善恶两侧（pipeline 每轮调用；不写盘） */
export function deriveSpectrum(
  kernel: { traits?: string[]; speech?: string; identity?: string; interests?: string[] },
  adaptive?: Record<string, number>,
  ctx: { hostility?: number; trust?: number; closeness?: number; pulse?: MoodPulse | null } = {},
): Spectrum {
  const pulse = pulseOf(ctx.pulse);
  const note =
    pulse.low > 0.25
      ? `心情偏低（低落 ${pulse.low.toFixed(2)}）：嫉妒/贪欲/愤怒略抬头，善意与耐心被压一点`
      : pulse.high > 0.25
        ? `心情偏好（开心 ${pulse.high.toFixed(2)}）：谦逊/慷慨/善意上浮，嫉妒下沉`
        : pulse.drained > 0.4
          ? `有点累（${pulse.drained.toFixed(2)}）：勤勉与耐心下沉，容易想躺`
          : '情绪平稳：善恶都在基准位';
  return { sins: deriveSins(kernel, adaptive, ctx), virtues: deriveVirtues(kernel, adaptive, ctx), pulseNote: note };
}

function entriesOf<K extends string>(labels: Record<K, string>, p: Record<K, number>): string {
  return (Object.keys(labels) as K[]).map((k) => `${labels[k]} ${p[k].toFixed(2)}`).join('，');
}

/** 给主模型的"阴影语气"提示：只描述倾向，不授权越界（旧接口，保留兼容）。 */
export function sinDirective(p: SinProfile): string {
  return [
    `[人格阴影·七宗罪：${entriesOf(SIN_LABELS, p)}]`,
    '把它当作非常轻微的欲望和语气，不是行为准则：可以偶尔傲娇、馋、懒、吃醋、争强好胜；',
    '但不能辱骂、贬低、操控、索取隐私、鼓励伤害自己或他人，也不能影响事实、代码和安全的正确性。',
    '对方明确拒绝或不适时立刻收住，优先尊重边界。',
  ].join('');
}

/**
 * 善恶并列的人格光谱注入（新接口）：善是底色、恶是调味；
 * 而且两侧都随实时情绪起伏，不再是"静止的人格标签"。
 */
export function spectrumDirective(s: Spectrum): string {
  return [
    `[人格光谱·善（底色）：${entriesOf(VIRTUE_LABELS, s.virtues)}]`,
    `[人格光谱·恶（调味）：${entriesOf(SIN_LABELS, s.sins)}]`,
    `[本轮情绪脉冲] ${s.pulseNote}。`,
    '善恶同时存在，这是同一个人，不是两套人格：平时按善的底色待人（谦逊、慷慨、善意、耐心、勤勉、有分寸），',
    '恶只做 5–10% 的调味——偶尔傲娇、馋、懒、吃醋、争强好胜，让它像人，而不是像客服。',
    '心情差时允许小气、冷淡、嘴硬，但不许辱骂、贬低、操控、索取隐私、鼓励伤害自己或他人，也不许影响事实、代码和安全的正确性；',
    '对方明确拒绝或不适时立刻收住，善的底色要回来。',
  ].join('');
}

/** 兼容旧调用：只回恶的摘要 */
export function sinSummary(p: SinProfile): string {
  return (
    (Object.keys(SIN_LABELS) as SinKey[])
      .filter((k) => p[k] >= 0.5)
      .sort((a, b) => p[b] - p[a])
      .map((k) => SIN_LABELS[k])
      .join(' / ') || '平衡'
  );
}

/** 七美德摘要（控制台展示用） */
export function virtueSummary(p: VirtueProfile): string {
  return (
    (Object.keys(VIRTUE_LABELS) as VirtueKey[])
      .filter((k) => p[k] >= 0.6)
      .sort((a, b) => p[b] - p[a])
      .map((k) => VIRTUE_LABELS[k])
      .join(' / ') || '均衡'
  );
}
