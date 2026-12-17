/**
 * 表情包：素材库 + 语义匹配 + 统一发送接口。
 *
 * 规则（P4）：
 *  - 先有情绪，再选图：回复文本 → 规范情绪标签（无语/开心/生气/疲惫/感动/难过/害羞/普通），
 *    只从「同情绪」的素材里挑；**明确打了别的情绪标签的图绝不发**（文字「无语」不发「开心」图）。
 *  - 老素材没有情绪标签（生产库现在就是这样）：按中性兜底参与匹配，但打分低于明确命中；
 *    不在 pick 时静默失败。
 *  - 人设偏好：人格预设的 stickerPreference（例如 fish/food/lazy）加权；换人格立刻换偏好。
 *  - 纯表情回复：对方只发了寒暄/笑声时，只发一张图不带文字，概率走 sticker.emojiOnlyProb（默认 0.15）；
 *    仅私聊默认开，群聊/评论区沿用现有场景开关（proactive.type.groupSpeak / proactive.type.comment）。
 *  - 只存平台引用（URL / file_id），不下载二进制；入库前过隐私闸。
 *  - 素材库为空 / 没有同情绪图 → 不发，不临时生成，不硬凑。
 */

import type { Sticker } from './store.ts';
import type { Engine } from './pipeline.ts';

/**
 * 素材条目在 store.ts 的 Sticker 之上还带几个运行时附加字段（只在 stickers.ts 里声明，
 * 不改 store 的持久化结构：存进 stickers.json 后 loadStickers 读回来依然带得住）：
 *  - url：找到过的可发送地址（可能过期，发之前会再判一次）
 *  - fileId：平台侧的稳定引用（平台3 图 = 平台3桥 的 file_id）
 *  - desc：视觉打标得到的描述（懒补标签时不用再调一次模型）
 *  - tag_source / tagged_at：标签来源与打标时间（audit 用）
 */
export type StickerExtra = { url?: string; fileId?: string; desc?: string; tag_source?: 'vision' | 'rule' | 'manual'; tagged_at?: number };
export type StickerWithExtra = Sticker & StickerExtra;

export interface StickerProvider {
  platform: string;
  send(
    engine: Engine,
    target: { uid: string; scope?: 'private' | 'group'; groupId?: string | null },
    sticker: Sticker,
  ): Promise<{
    ok: boolean;
    via: string;
    error?: string;
    /** 这个平台到底能不能真发（false 时 error/reason 说明原因，不假装） */
    supported?: boolean;
    message_id?: string;
    segment_type?: string;
    note?: string;
    detail?: Record<string, unknown>;
  }>;
}

/* ---------------- 情绪标签体系 ---------------- */

/** 规范情绪标签（素材与回复文本共用同一套；顺序 = 同分时的优先级） */
export const EMOTION_TAGS = ['无语', '开心', '生气', '疲惫', '感动', '难过', '害羞', '普通'] as const;
export type EmotionTag = (typeof EMOTION_TAGS)[number];

/**
 * 回复文本 → 情绪（纯规则，不额外调模型；可读可测）。
 * 命中词多的标签胜出，同分按 EMOTION_TAGS 顺序，一个都不中 → 普通。
 */
const REPLY_EMOTION_WORDS: Array<[EmotionTag, string[]]> = [
  ['无语', ['无语', '服了', '离谱', '醉了', '呵呵', '白眼', '受不了', '绝了', '绷不住', '逆天', '尴尬', '汗']],
  ['开心', ['开心', '高兴', '哈哈', '嘿嘿', '笑死', '好耶', '太好了', '喜欢', '爽', '妙', '笑']],
  ['生气', ['生气', '气死', '烦死', '讨厌', '滚', '火大', '愤怒', '气炸', '别逼我']],
  ['疲惫', ['累', '困', '疲惫', '躺', '瘫', '睡', '摆烂', '没力气', '歇会', '打工']],
  ['感动', ['感动', '谢谢', '呜呜', '泪目', '破防', '暖', '抱抱', '戳中']],
  ['难过', ['难过', '伤心', '哭', '失望', '委屈', '心疼', '难受']],
  ['害羞', ['害羞', '脸红', '不好意思', '别这样']],
];

export interface EmotionFromText {
  tag: EmotionTag;
  scores: Record<string, number>;
  hits: string[];
}

/**
 * 单字情绪词的「假朋友」：出现在这些词里时不算情绪命中（否则「知识的积累」会被判成疲惫）。
 * 只针对会被日常用词大量污染的单字；两字以上的情绪词不受影响。
 */
const SINGLE_CHAR_FALSE_FRIENDS: Record<string, string[]> = {
  累: ['积累', '累计', '累积', '连累', '拖累'],
  困: ['困难', '困惑', '困境', '贫困', '困扰', '围困'],
  笑: ['笑话', '玩笑', '嘲笑', '取笑'],
  哭: ['哭腔'],
  暖: ['暖流'],
  睡: ['睡衣'],
};

/** 文本里是否真的命中了某个情绪词（单字词先排除假朋友） */
export function containsEmotionWord(text: string, word: string): boolean {
  if (word.length >= 2) return text.includes(word);
  const bad = SINGLE_CHAR_FALSE_FRIENDS[word] ?? [];
  let idx = text.indexOf(word);
  if (idx < 0) return false;
  while (idx >= 0) {
    let insideBad = false;
    for (const b of bad) {
      const at = b.indexOf(word);
      if (at < 0) continue;
      const start = idx - at;
      if (start >= 0 && text.slice(start, start + b.length) === b) {
        insideBad = true;
        break;
      }
    }
    if (!insideBad) return true;
    idx = text.indexOf(word, idx + 1);
  }
  return false;
}

export function emotionFromText(text: string): EmotionFromText {
  const t = String(text ?? '');
  const scores: Record<string, number> = {};
  const hits: string[] = [];
  for (const [tag, words] of REPLY_EMOTION_WORDS) {
    let n = 0;
    for (const w of words) {
      if (containsEmotionWord(t, w)) {
        n += 1;
        hits.push(`${tag}:${w}`);
      }
    }
    if (n) scores[tag] = n;
  }
  let tag: EmotionTag = '普通';
  let best = 0;
  for (const candidate of EMOTION_TAGS) {
    const n = scores[candidate] ?? 0;
    if (n > best) {
      best = n;
      tag = candidate;
    }
  }
  return { tag, scores, hits };
}

/** 素材标签里能读出的情绪词（同一套规范标签） */
const STICKER_EMOTION_WORDS: Array<[EmotionTag, string[]]> = [
  ['无语', ['无语', '服了', '离谱', '白眼', '呵呵', '摊手', '尴尬', '汗', '绝了', '醉了', '裂开']],
  ['开心', ['开心', '高兴', '哈哈', '笑', '嘻嘻', '好耶', '喜欢', '爽', '萌', '可爱', '得意', '美滋滋', '耶']],
  ['生气', ['生气', '气死', '怒', '烦', '讨厌', '哼', '暴躁', '翻脸', '摔']],
  ['疲惫', ['累', '困', '疲惫', '睡', '瘫', '摆烂', '躺平', '哈欠', '没力气']],
  ['感动', ['感动', '泪', '哭', '暖', '谢谢', '抱抱', '破防', '鞠躬']],
  ['难过', ['难过', '伤心', '失落', '委屈', '沮丧']],
  ['害羞', ['害羞', '脸红', '羞', '不好意思', '捂脸']],
  ['普通', ['普通', '日常', '平静', '默认']],
];

const lower = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * 从素材标签里读出**明确**情绪标签。
 * 只认明确写了情绪的标签（如「无语」「猫开心」），读不出 → 空数组（= 老素材，按中性兜底）。
 */
export function stickerEmotionTags(tags: string[] | undefined): EmotionTag[] {
  const list = (tags ?? []).map((t) => String(t ?? '').trim()).filter(Boolean);
  const out: EmotionTag[] = [];
  for (const [tag, words] of STICKER_EMOTION_WORDS) {
    const hit = list.some((raw) =>
      words.some((w) => {
        if (raw === w) return true;
        if (w.length >= 2) return raw.includes(w);
        // 单字情绪词：标签里也要排除「困难/积累」这类假朋友
        if (containsEmotionWord(raw, w)) return true;
        return raw.length >= 2 && w.includes(raw);
      }),
    );
    if (hit) out.push(tag);
  }
  return out;
}

/** 从一段自然语言里抠情绪标签（规则兜底；视觉描述/人工描述都走这里） */
export function emotionFromDescription(text: string): EmotionTag | null {
  const t = String(text ?? '');
  if (!t) return null;
  for (const [tag, words] of STICKER_EMOTION_WORDS) {
    if (tag === '普通') continue; // 「普通」只在标签里显式出现才算
    if (words.some((w) => t.includes(w))) return tag;
  }
  return null;
}

/* ---------------- 人设偏好 ---------------- */

/**
 * 人设偏好词的近义表：偏好值是人设里的英文/短词（fish / food / lazy / tea …），
 * 素材标签多是中文（鱼 / 吃 / 摸鱼），所以两边都要能对上。
 */
const PERSONA_SYNONYMS: Record<string, string[]> = {
  fish: ['fish', '鱼', '鲸', '小鱼干', '海洋', '海底', '水'],
  food: ['food', '吃', '美食', '饭', '蛋糕', '团子', '零食', '小鱼干', '奶茶'],
  lazy: ['lazy', '摸鱼', '躺', '摆烂', '懒', '瘫', '偷懒', '闲'],
  polite: ['polite', '礼貌', '请', '谢谢', '鞠躬', '端庄', '含蓄', '得体'],
  tea: ['tea', '茶', '喝茶', '茶道', '杯'],
  classical: ['classical', '古风', '古典', '水墨', '毛笔', '山水', '汉服', '诗词', '折扇'],
  star: ['star', '星', '星空', '星象', '银河'],
  night: ['night', '夜', '月亮', '夜里'],
  gentle: ['gentle', '温柔', '暖', '软'],
  book: ['book', '书', '看书', '折扇'],
  elegant: ['elegant', '优雅', '得体', '大小姐'],
  sunflower: ['sunflower', '向日葵', '花'],
};

/** 命中了哪些人设偏好（返回偏好原值，便于审计/调试） */
export function personaTagsMatched(tags: string[] | undefined, prefs: string[] | undefined): string[] {
  const list = (tags ?? []).map(lower).filter(Boolean);
  const out: string[] = [];
  for (const pref of prefs ?? []) {
    const key = lower(pref);
    if (!key) continue;
    const words = [key, ...(PERSONA_SYNONYMS[key] ?? [])].map(lower);
    const hit = list.some((t) => words.some((w) => t === w || t.includes(w) || (t.length >= 2 && w.includes(t))));
    if (hit && !out.includes(String(pref))) out.push(String(pref));
  }
  return out;
}

/* ---------------- 打分 ---------------- */

export const STICKER_WEIGHTS = {
  /** 明确命中请求情绪的图 */
  emotionExact: 3,
  /** 老素材没有情绪标签：按中性兜底参与匹配（低于明确命中，但不会变成永远不发） */
  emotionNeutral: 0.5,
  /** requireEmotionMatch=false 时，明确错配的图仍然排最后（几乎不会选到） */
  emotionMismatchDisabled: -1,
  /** 人设偏好的追加权重（具体值由 sticker.personaBoost 覆盖） */
  persona: 2,
  freshness: 1,
  recency: 1,
  /** 与对话内容的语义/关键词命中（不是只看情绪） */
  content: 2.5,
};

const HOUR = 3_600_000;

export interface RankContext {
  /** 请求情绪（来自回复文本） */
  emotion: EmotionTag;
  personaPrefs?: string[];
  /** 人设偏好加权（默认 2.0，来自 sticker.personaBoost） */
  personaBoost?: number;
  /** true（默认）= 明确打了别的情绪标签的图直接排除 */
  requireEmotionMatch?: boolean;
  now?: number;
  /** 上一条刚发过的图（硬排除，不重复上一张） */
  lastId?: string;
  recencyWindowMs?: number;
  /** 当前对话上下文：用于内容/关键词匹配，避免只看情绪选到不相关的图 */
  contextText?: string;
  rand?: () => number;
  /** 目标平台：同平台素材给一点加成（不是硬过滤——全库都能用，只是本平台的更顺手） */
  platform?: string;
  /** 同平台加成（默认 0.18；跨平台仍可用，避免"本平台只有 1 张烂图"就把 147 张全废掉） */
  platformBonus?: number;
}

export interface RankedSticker {
  sticker: StickerWithExtra;
  total: number;
  breakdown: { emotion: number; persona: number; content: number; freshness: number; recency: number; platform: number };
  matchedEmotion: EmotionTag[];
  matchedPersona: string[];
  /** 非空 = 不可选（附原因） */
  excluded: string | null;
}

/**
 * 逐张打分：
 *   score = 情绪匹配权重 + 人设偏好权重 + 新鲜度(used_count/last_used_at) - 最近发过(同一张)
 * 同分随机（用注入的 rand，测试可复现）。
 */
export function rankStickers(list: Sticker[], ctx: RankContext): RankedSticker[] {
  const now = Number(ctx.now ?? Date.now());
  const boost = Number(ctx.personaBoost ?? STICKER_WEIGHTS.persona);
  const require = ctx.requireEmotionMatch !== false;
  const window = Number(ctx.recencyWindowMs ?? 6 * HOUR);
  const platformBonus = Number(ctx.platformBonus ?? 0.18);
  const rows: RankedSticker[] = [];
  for (const sticker of list as StickerWithExtra[]) {
    if (!sticker || !sticker.ref) continue;
    const explicit = stickerEmotionTags(sticker.tags);
    const persona = personaTagsMatched(sticker.tags, ctx.personaPrefs);
    let emotionScore = 0;
    let excluded: string | null = null;
    if (explicit.length) {
      if (explicit.includes(ctx.emotion)) emotionScore = STICKER_WEIGHTS.emotionExact;
      else if (require) excluded = `emotion_mismatch(${explicit.join('/')}≠${ctx.emotion})`;
      else emotionScore = STICKER_WEIGHTS.emotionMismatchDisabled;
    } else {
      // 老素材没有情绪标签 → 只给很低的底分（仍可因内容命中被选中），
      // 不再和明确命中情绪的素材同权竞争，否则整池都没标签时等于随机。
      emotionScore = 0.12;
    }
    const used = Number(sticker.used_count ?? 0);
    const freshness = STICKER_WEIGHTS.freshness * (1 / (1 + Math.max(0, used)));
    const last = Number(sticker.last_used_at ?? 0);
    const recency = last > 0 && now - last < window ? -STICKER_WEIGHTS.recency * (1 - Math.max(0, now - last) / window) : 0;
    const personaScore = boost * Math.min(1, persona.length);
    const ctxText = String(ctx.contextText ?? '').toLowerCase();
    const stickerTags = [
      String(sticker.desc ?? ''),
      ...(Array.isArray(sticker.tags) ? sticker.tags.map(String) : []),
    ].map((x) => x.toLowerCase()).filter((x) => x.length >= 2);
    const contentHits = stickerTags.filter((t) => ctxText.includes(t) || t.includes(ctxText)).length;
    const contentScore = ctxText && contentHits ? STICKER_WEIGHTS.content * Math.min(1, contentHits / 2) : 0;
    // 同平台只加一点分，不做硬过滤：147 张里只有 1 张 platform3 素材时，不能让其余 146 张全废。
    const platformScore = ctx.platform && sticker.platform === ctx.platform ? platformBonus : 0;
    const total = emotionScore + personaScore + contentScore + platformScore + freshness + recency;
    if (sticker.id && ctx.lastId && sticker.id === ctx.lastId) excluded = 'same_as_last';
    rows.push({
      sticker,
      total,
      breakdown: { emotion: emotionScore, persona: personaScore, content: contentScore, platform: platformScore, freshness, recency },
      matchedEmotion: explicit,
      matchedPersona: persona,
      excluded,
    });
  }
  // 不可选的（情绪错配 / 上一张）排到最后；其余按总分降序
  rows.sort((a, b) => (a.excluded === null ? 0 : 1) - (b.excluded === null ? 0 : 1) || b.total - a.total);
  // 同分随机（稳定分组后洗牌；分组键带上「是否可选项」，避免洗到一起去）
  const rand = ctx.rand ?? Math.random;
  const groupKey = (r: RankedSticker) => `${r.excluded === null ? 'ok' : 'x'}|${Math.round(r.total * 1e9)}`;
  let i = 0;
  while (i < rows.length) {
    let j = i + 1;
    while (j < rows.length && groupKey(rows[j]) === groupKey(rows[i])) j++;
    if (j - i > 1) {
      const seg = rows.slice(i, j);
      for (let k = seg.length - 1; k > 0; k--) {
        const r = Math.floor(rand() * (k + 1));
        const tmp = seg[k];
        seg[k] = seg[r];
        seg[r] = tmp;
      }
      rows.splice(i, seg.length, ...seg);
    }
    i = j;
  }
  return rows;
}

/** 按情绪 + 人设偏好挑一张（匹配不到 → null） */
export function pickStickerByEmotion(list: Sticker[], ctx: RankContext): StickerWithExtra | null {
  const hit = rankStickers(list, ctx).find((r) => !r.excluded);
  return hit ? hit.sticker : null;
}

/* ---------------- 纯表情回复 ---------------- */

/**
 * 对方「只发了寒暄/笑声/应答」的判断（用于纯表情回复）。
 * 必须整句就是这个，正常对话（哪怕带个哈哈）不触发纯表情。
 */
export const GREETING_ONLY_RE =
  /^(?:在吗|在不在|在么|在嘛|嗨+|hi+|hello|哈+|嘿+|嗯+|哦+|噢+|好|好的|早|早安|早啊|晚安|安安|草|艹|233+|hhh+|你好|您好|来了|收到|在|嗯嗯|[?？!！~～.。…，,\s]+)(?:[\s!！?？~～。.…,，]|呀|啊|啦|咧|噢|喔|哈|呢|吧|嘛|了就)*$/i;

export function greetingOnly(text: string | undefined): boolean {
  const t = String(text ?? '').trim();
  if (!t || t.length > 16) return false;
  return GREETING_ONLY_RE.test(t);
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/**
 * 纯表情回复是否成立：
 *  1) 上下文只发了寒暄/笑声；
 *  2) 场景允许（私聊默认开；群聊/评论区沿用现有场景开关）；
 *  3) 概率掷中 sticker.emojiOnlyProb（默认 0.15）。
 */
export function shouldEmojiOnly(input: {
  contextText?: string;
  scope?: string;
  values?: Record<string, unknown>;
  prob?: number;
  rand?: () => number;
  /** 上下文情绪与选中的表情标签一致（强触发：不用等寒暄，直接甩图） */
  emotionMatched?: boolean;
  contextEmotion?: string;
}): { ok: boolean; why: string } {
  const scope = String(input.scope ?? 'private');
  // 纯表情只对「寒暄/笑声/应答」整句生效；普通聊天和用户发图片时，不要用一张图顶掉文字。
  if (!greetingOnly(input.contextText)) return { ok: false, why: 'context_not_greeting' };
  const v = input.values ?? {};
  let allowed = false;
  if (scope === 'private') allowed = true;
  else if (scope === 'group') allowed = v['proactive.type.groupSpeak'] === true;
  else if (scope === 'comment') allowed = v['proactive.type.comment'] === true;
  if (!allowed) return { ok: false, why: `scope_not_allowed(${scope})` };
  const p = clamp01(Number(input.prob ?? (v['sticker.emojiOnlyProb'] ?? 0.15)));
  const rand = input.rand ?? Math.random;
  const hit = rand() < p;
  const match = input.emotionMatched ? `情绪命中(${input.contextEmotion ?? '?'})` : '寒暄';
  return { ok: hit, why: `emoji_only_roll(${p}；${match})${hit ? 'hit' : 'miss'}` };
}

/* ---------------- 一轮回复的表情决策 ---------------- */

export interface ReplyPlanInput {
  list: Sticker[];
  /** 本轮 AI 回复正文（情绪由它判定） */
  replyText: string;
  /** 对方这一轮发来的文本（判断纯表情是否合适） */
  contextText?: string;
  platform?: string;
  scope?: 'private' | 'group' | 'comment' | string;
  values?: Record<string, unknown>;
  persona?: { id?: string; stickerPreference?: string[] };
  lastId?: string;
  rand?: () => number;
  now?: number;
  /** 带图概率（缺省 1 = 命中就带；pipeline 传现有 proactive.stickerProbMin/Max 区间抽样值） */
  attachProb?: number;
  /** 纯表情概率覆盖（pipeline 用 agency 按 PAD/人格算出，不再只看设置里的固定值） */
  emojiOnlyProb?: number;
  /** 强匹配；缺省取 sticker.requireEmotionMatch（默认 true） */
  requireEmotionMatch?: boolean;
  personaBoost?: number;
}

export interface ReplyPlan {
  sticker: StickerWithExtra | null;
  /** 请求情绪（回复文本判出来的） */
  emotion: EmotionTag;
  emojiOnly: boolean;
  /** 最终要发出去的正文（纯表情时为空串） */
  finalText: string;
  why: string;
  score: number;
  breakdown: Record<string, number> | null;
  matchedTags: string[];
  candidates: number;
  /** 得分表（排障 / 测试打印用） */
  ranked: Array<{ id: string; ref: string; tags: string[]; total: number; breakdown: Record<string, number>; matchedEmotion: EmotionTag[]; matchedPersona: string[]; excluded: string | null }>;
}

/**
 * 一轮回复的表情决策（纯函数，不落盘、不发送）：
 *   情绪 → 过滤/打分 → 纯表情? → 带图概率 → 返回贴纸或 null。
 * 匹配不到情绪标签 → sticker=null，正文原样返回（不硬凑、不临时生成）。
 */
export function planReplySticker(input: ReplyPlanInput): ReplyPlan {
  const v = input.values ?? {};
  const rand = input.rand ?? Math.random;
  const now = Number(input.now ?? Date.now());
  const sig = emotionFromText(input.replyText);
  const require = input.requireEmotionMatch ?? (v['sticker.requireEmotionMatch'] === undefined ? true : Boolean(v['sticker.requireEmotionMatch']));
  const boost = input.personaBoost ?? Number(v['sticker.personaBoost'] ?? STICKER_WEIGHTS.persona);
  // 素材的 platform 是「来源」，不是「只能发这个平台」：本机库全是 平台2封面时，
  // 平台3/平台1也必须能用（URL/本地路径都发得出去）。同平台只是"更顺手"，加一点分，不做硬过滤——
  // 老实现是"同平台非空就只用同平台"，于是本平台只有 1 张烂图时，另外 146 张全被废掉。
  const all = input.list.filter((s) => s && s.ref);
  const same = input.platform ? all.filter((s) => s.platform === input.platform) : [];
  const pool = all;
  const ranked = rankStickers(pool, {
    emotion: sig.tag,
    personaPrefs: input.persona?.stickerPreference,
    personaBoost: boost,
    requireEmotionMatch: require,
    now,
    lastId: input.lastId,
    contextText: input.contextText,
    platform: input.platform,
    rand,
  });
  const eligible = ranked.filter((r) => !r.excluded);
  // 有内容命中的图优先；上下文有明确关键词时，不再只看情绪随便挑一张。
  const contentEligible = eligible.filter((r) => Number(r.breakdown.content ?? 0) > 0);
  // 回复既没有情绪、又没有内容关键词、也不是寒暄 → 这轮根本不需要图，直接不发。
  // （以前这里会从 eligible 里随机挑一张，于是每条普通回复都有 25–35% 挂图。）
  if (!contentEligible.length && sig.tag === '普通' && !greetingOnly(input.replyText) && !greetingOnly(input.contextText)) {
    return {
      sticker: null,
      emotion: sig.tag,
      emojiOnly: false,
      finalText: input.replyText,
      why: 'no_content_or_emotion_match',
      score: 0,
      breakdown: null,
      matchedTags: [],
      candidates: eligible.length,
      ranked: [],
    };
  }
  const bestPool = contentEligible.length ? contentEligible : eligible;
  const base: ReplyPlan = {
    sticker: null,
    emotion: sig.tag,
    emojiOnly: false,
    finalText: input.replyText,
    why: '',
    score: 0,
    breakdown: null,
    matchedTags: [],
    candidates: eligible.length,
    ranked: ranked.slice(0, 8).map((r) => ({
      id: r.sticker.id,
      ref: r.sticker.ref,
      tags: r.sticker.tags,
      total: Math.round(r.total * 1000) / 1000,
      breakdown: Object.fromEntries(Object.entries(r.breakdown).map(([k, n]) => [k, Math.round(n * 1000) / 1000])),
      matchedEmotion: r.matchedEmotion,
      matchedPersona: r.matchedPersona,
      excluded: r.excluded,
    })),
  };
  if (!pool.length) return { ...base, why: input.list.length ? 'no_ref_in_library' : 'empty_library' };
  const poolNote = input.platform && !same.length
    ? `no_same_platform(库里没有 ${input.platform} 素材，用其它平台的 ${pool.length} 张)`
    : input.platform
      ? `platform_pool(全部 ${pool.length} 张可参与，${input.platform} 素材仅加 0.18 分)`
      : '';
  if (!bestPool.length) return { ...base, why: `no_emotion_match(请求=${sig.tag}；素材标签=${ranked.map((r) => `${r.sticker.tags.join('+') || '无标签'}`).slice(0, 3).join(' / ') || '空'})${poolNote ? '；' + poolNote : ''}` };
  const top = bestPool[0];
  const pickBase = {
    ...base,
    score: Math.round(top.total * 1000) / 1000,
    breakdown: Object.fromEntries(Object.entries(top.breakdown).map(([k, n]) => [k, Math.round(n * 1000) / 1000])),
    matchedTags: [...top.matchedEmotion, ...top.matchedPersona],
  };
  // 1) 纯表情：上下文寒暄，或「上下文情绪 = 这张图的情绪」（强触发）+ 场景允许 + 掷中概率，才把正文清空
  const contextEmotion = emotionFromText(input.contextText ?? '');
  const emotionMatched = Boolean(top.matchedEmotion.includes(contextEmotion.tag));
  const emo = shouldEmojiOnly({
    contextText: input.contextText,
    scope: input.scope,
    values: v,
    prob: input.emojiOnlyProb,
    rand,
    emotionMatched,
    contextEmotion: contextEmotion.tag,
  });
  if (emo.ok) {
    return { ...pickBase, sticker: top.sticker, emojiOnly: true, finalText: '', why: `emoji_only(请求=${sig.tag}，选中=${top.sticker.id})` };
  }
  // 2) 普通情况：命中情绪后仍走一次「带不带图」的概率（默认 1，只给 pipeline 用）
  const attach = clamp01(Number(input.attachProb ?? 1));
  if (!(rand() < attach)) {
    return { ...pickBase, sticker: null, why: `attach_skip(${attach})；命中=${top.sticker.id}` };
  }
  return {
    ...pickBase,
    sticker: top.sticker,
    why: `emotion_match(请求=${sig.tag}，选中=${top.sticker.id}，标签=${top.sticker.tags.join('+') || '无'}，${top.matchedEmotion.length ? '明确命中' : '中性兜底'})${poolNote ? '；' + poolNote : ''}`,
  };
}

/* ---------------- 标签：入库派生 + 懒补 ---------------- */

/** 本地规则抠标签（与 platform3bot 的视觉标签规则同源，但这里不依赖 平台3 适配层） */
export function extractTagsFromText(text: string): string[] {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const stop = (w: string) => /^(一张|一幅|一个|这是|这张|图中|画面|照片|图片|表情|表情包)/.test(w) || /^(the|a|an|is|are)\b/i.test(w);
  const out: string[] = [];
  for (const seg of t.split(/[，。；、,.;:：!！?？\n"“”()（）[\]【】…—~～]+/)) {
    for (const part of seg.split(/(?:里面|里头|里|有|的|和|与|正在|在|上|中|是)/)) {
      const w = part.trim().replace(/^[的了着过]+|[的了着过]+$/g, '');
      if (w.length < 2 || w.length > 10) continue;
      if (stop(w)) continue;
      if (!out.includes(w)) out.push(w);
    }
  }
  return out.slice(0, 6);
}

export function dedupeTags(list: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const t = String(raw ?? '').trim();
    if (!t || out.includes(t)) continue;
    out.push(t.slice(0, 16));
  }
  return out;
}

/**
 * 入库/补标签用的标签派生：
 *   视觉描述（现有 vision 打标结果）+ 规则抽词 + 从描述/标签里读情绪，
 *   情绪标签放在最前面（方便人一眼看出这张图是干嘛的）。
 */
export function deriveStickerTags(input: { rawTags?: string[]; visionText?: string }): { tags: string[]; emotion: EmotionTag | null } {
  const tags = dedupeTags(input.rawTags ?? []);
  // 原始标签里有没有明确情绪：只有在原标签没有情绪时，才把抽出来的情绪词补到最前面
  const rawExplicit = stickerEmotionTags(tags);
  for (const w of extractTagsFromText(input.visionText ?? '')) if (!tags.includes(w)) tags.push(w);
  const emotion = emotionFromDescription(`${input.visionText ?? ''} ${tags.join(' ')}`) ?? rawExplicit[0] ?? null;
  // 情绪标签一律排到最前（手填也好、视觉也好）：控制台和排障时一眼能看出这张图是干嘛的
  if (emotion) {
    const idx = tags.indexOf(emotion);
    if (idx > 0) tags.splice(idx, 1);
    if (idx !== 0) tags.unshift(emotion);
  }
  return { tags: dedupeTags(tags).slice(0, 8), emotion };
}

/**
 * 懒补标签（pick 前调用，纯函数 + 就地把补到的标签写回条目）：
 * 只对「没有明确情绪标签」的老素材做，规则从现有 tags / desc 里抽情绪词。
 * 读不出就保持原样（不写假标签），由 retagStickers / 控制台「重新打标」再补。
 */
export function autoTagStickers(list: StickerWithExtra[], now = Date.now()): { list: StickerWithExtra[]; changed: StickerWithExtra[] } {
  const changed: StickerWithExtra[] = [];
  for (const s of list) {
    if (!s || !Array.isArray(s.tags)) continue;
    const derived = deriveStickerTags({ rawTags: s.tags, visionText: s.desc });
    if (!derived.tags.length) continue;
    const merged = [...new Set([...s.tags.map(String), ...derived.tags.map(String)])];
    if (merged.length === s.tags.length) continue;
    s.tags = merged;
    s.tag_source = s.desc ? 'vision' : 'rule';
    s.tagged_at = now;
    changed.push(s);
  }
  return { list, changed };
}

/**
 * 「重新打标」入口（历史素材批量补情绪标签）：
 *   规则层先用现有 tags / desc 抽情绪词（零成本）；
 *   useVision=true 时对仍没有情绪的条目按配置的视觉 provider 重新看一遍图，补 desc + 标签并落盘。
 * 只加标签，不改引用、不改平台。
 */
export async function retagStickers(
  engine: Engine,
  opts: { useVision?: boolean; limit?: number; now?: number } = {},
): Promise<{ ok: boolean; rule: number; vision: number; remaining: number; items: Array<{ id: string; tags: string[]; by: string; emotion: string | null; error?: string }> }> {
  const now = Number(opts.now ?? Date.now());
  const limit = Math.max(0, Number(opts.limit ?? 5));
  const list = (await engine.store.loadStickers()) as StickerWithExtra[];
  const items: Array<{ id: string; tags: string[]; by: string; emotion: string | null; error?: string }> = [];
  let rule = 0;
  let vision = 0;
  for (const s of list) {
    const derived = deriveStickerTags({ rawTags: s.tags, visionText: s.desc });
    if (!derived.tags.length) continue;
    const merged = [...new Set([...(s.tags ?? []).map(String), ...derived.tags.map(String)])];
    if (merged.length === (s.tags ?? []).length) continue;
    s.tags = merged;
    s.tag_source = s.desc ? 'vision' : 'rule';
    s.tagged_at = now;
    rule += 1;
    items.push({ id: s.id, tags: s.tags, by: 'rules', emotion: derived.emotion ?? null });
  }
  if (opts.useVision) {
    const cfg = await engine.settings.load().catch(() => null);
    const v = cfg?.values ?? {};
    const visionCfg = {
      baseUrl: String(v['vision.provider.baseUrl'] ?? ''),
      model: String(v['vision.provider.model'] ?? ''),
      apiKey: cfg?.secrets['vision.provider.apiKey'] || undefined,
      timeoutMs: 90000,
      maxTokens: 700,
    };
    const canVision = Boolean((visionCfg.baseUrl && visionCfg.model) || String(v['vision.fallback.model'] ?? '').trim());
    let tried = 0;
    for (const s of list) {
      if (tried >= limit) break;
      if (stickerEmotionTags(s.tags).length) continue;
      tried += 1;
      if (!canVision) {
        items.push({ id: s.id, tags: s.tags, by: 'vision', emotion: null, error: 'vision_not_configured' });
        continue;
      }
      try {
        const url = String(s.url || s.ref || '');
        // 本地上传的 ref 是相对路径（media_library/uploads/...），必须读本地文件；
        // 老实现只认 http(s)，导致"重新打标"对用户自己传的图永远跳过。
        let got: { ok: boolean; dataUrl?: string; error?: string } = { ok: false, error: 'no_ref' };
        if (/^https?:\/\//i.test(url)) {
          const { fetchImageAsDataUrl } = await import('./vision.ts');
          got = await fetchImageAsDataUrl(url, 8 * 1024 * 1024);
        } else if (url && !/^(?:data:|file:)/i.test(url)) {
          try {
            const { readFile } = await import('node:fs/promises');
            const { join } = await import('node:path');
            const bytes = await readFile(join(engine.store.memoryRoot, url));
            const mt = /\.png$/i.test(url) ? 'image/png' : /\.webp$/i.test(url) ? 'image/webp' : /\.gif$/i.test(url) ? 'image/gif' : 'image/jpeg';
            got = { ok: true, dataUrl: `data:${mt};base64,${bytes.toString('base64')}` };
          } catch (e) {
            got = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        }
        if (got.ok && got.dataUrl) {
          const { shrinkImageDataUrl } = await import('./vision.ts');
          const shrunk = await shrinkImageDataUrl(got.dataUrl, 512);
          if (shrunk.ok && shrunk.dataUrl) got.dataUrl = shrunk.dataUrl;
        }
        if (!got.ok || !got.dataUrl) {
          items.push({ id: s.id, tags: s.tags, by: 'vision', emotion: null, error: String(got.error) });
          continue;
        }
        const { describeImageSmart } = await import('./visionfallback.ts');
        const r = await describeImageSmart(engine, got.dataUrl, undefined, { allowFallback: true });
        if (!r.ok || !r.text) {
          items.push({ id: s.id, tags: s.tags, by: 'vision', emotion: null, error: r.detail || 'vision_empty' });
          continue;
        }
        const derived = deriveStickerTags({ rawTags: s.tags, visionText: r.text });
        s.desc = String(r.text).slice(0, 300);
        s.tags = derived.tags;
        s.tag_source = 'vision';
        s.tagged_at = now;
        vision += 1;
        items.push({ id: s.id, tags: s.tags, by: 'vision', emotion: derived.emotion });
      } catch (e) {
        items.push({ id: s.id, tags: s.tags, by: 'vision', emotion: null, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  await engine.store.saveStickers(list);
  const remaining = list.filter((s) => !stickerEmotionTags(s.tags).length).length;
  try {
    await engine.store.audit({ at: now, type: 'evolve', scope: 'sticker', detail: { action: 'retag', rule, vision, remaining } });
  } catch {
    /* audit 失败不影响结果 */
  }
  return { ok: true, rule, vision, remaining, items };
}

/** 按情绪检索素材（控制台/调试用） */
export function findStickersByEmotion(list: Sticker[], emotion: EmotionTag): Sticker[] {
  return list.filter((s) => stickerEmotionTags(s.tags).includes(emotion));
}

/* ---------------- 兼容层（旧接口保留） ---------------- */

/** 取一条表情：优先未用过的、用得少的；不重复上一条（旧接口，控制台的「发一张」仍用它） */
export function pickSticker(list: Sticker[], lastId?: string): Sticker | null {
  const pool = list.filter((s) => s.id !== lastId && s.ref);
  if (!pool.length) return null;
  pool.sort((a, b) => a.used_count - b.used_count || a.last_used_at - b.last_used_at);
  return pool[0];
}

/** 概率：40–50%，上一条带了 -> 降低（主动聊天的旧口径；回复的表情概率见 planReplySticker） */
export function shouldSticker(prevHadSticker: boolean, rand = Math.random): boolean {
  const p = prevHadSticker ? 0.28 : 0.45;
  return rand() < p;
}

export async function ingestSticker(
  engine: Engine,
  input: {
    platform: string;
    ref: string;
    tags?: string[];
    /** 视觉打标得到的描述（原样留下，懒补标签/重新打标时不用再调模型） */
    desc?: string;
    fromScope?: string;
    fromUser?: string;
    source?: Sticker['source'];
    /** 运行时附加信息（url / fileId），不改变 store 的持久化结构 */
    extra?: StickerExtra;
  },
): Promise<{ ok: boolean; sticker?: Sticker; error?: string }> {
  const ref = String(input.ref ?? '').trim();
  if (!ref) return { ok: false, error: 'empty_ref' };
  // 隐私闸：图片引用也要过闸（不落原文）
  let blocked = false;
  try {
    const { inspect } = await import('./privacy.ts');
    const g = inspect(ref);
    blocked = g.storage === 'block';
  } catch {
    /* 闸不可用时不阻断入库（仍只存引用） */
  }
  if (blocked) return { ok: false, error: 'privacy_blocked' };
  const list = (await engine.store.loadStickers()) as StickerWithExtra[];
  if (list.some((s) => s.ref === ref && s.platform === input.platform)) return { ok: false, error: 'duplicate' };
  // 同一张图换个引用又来一次（平台3 的 rkey URL 会变）：fileId 相同也当重复
  const fid = input.extra?.fileId;
  if (fid && list.some((s) => s.platform === input.platform && s.fileId === fid)) return { ok: false, error: 'duplicate' };
  const now = Date.now();
  // 标签体系：视觉描述 + 规则兜底，情绪标签排最前；没有情绪词就留原样（不是静默失败，统计里能看到 untagged）
  const derived = deriveStickerTags({ rawTags: input.tags, visionText: input.desc });
  const sticker: StickerWithExtra = {
    id: `stk-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    platform: input.platform,
    ref,
    tags: derived.tags,
    source: input.source ?? 'received',
    from_scope: input.fromScope,
    from_user: input.fromUser,
    used_count: 0,
    last_used_at: 0,
    created_at: now,
    ...(input.extra?.url ? { url: String(input.extra.url) } : {}),
    ...(fid ? { fileId: String(fid) } : {}),
    ...(input.desc ? { desc: String(input.desc).slice(0, 300) } : {}),
    ...(derived.emotion ? { tag_source: input.desc ? 'vision' : 'rule' } : {}),
    ...(derived.emotion ? { tagged_at: now } : {}),
  };
  list.push(sticker);
  await engine.store.saveStickers(list.slice(-500));
  await engine.store.audit({ at: now, type: 'evolve', scope: 'sticker', detail: { action: 'ingest', id: sticker.id, platform: sticker.platform, tags: sticker.tags } });
  return { ok: true, sticker };
}

/** 控制台统计：条数 + 标签分布 + 情绪分布 + 还没打情绪标签的条数 */
export async function stickerStats(engine: Engine): Promise<{
  total: number;
  tags: Array<{ tag: string; n: number }>;
  byPlatform: Record<string, number>;
  emotions: Array<{ emotion: EmotionTag; n: number }>;
  untagged: number;
}> {
  const list = await engine.store.loadStickers();
  const tagCount = new Map<string, number>();
  const byPlatform: Record<string, number> = {};
  const emoCount = new Map<EmotionTag, number>();
  let untagged = 0;
  for (const s of list) {
    byPlatform[s.platform] = (byPlatform[s.platform] ?? 0) + 1;
    for (const t of s.tags) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
    const emo = stickerEmotionTags(s.tags);
    if (!emo.length) untagged += 1;
    for (const e of emo) emoCount.set(e, (emoCount.get(e) ?? 0) + 1);
  }
  return {
    total: list.length,
    tags: [...tagCount.entries()].map(([tag, n]) => ({ tag, n })).sort((a, b) => b.n - a.n).slice(0, 12),
    byPlatform,
    emotions: [...emoCount.entries()].map(([emotion, n]) => ({ emotion, n })).sort((a, b) => b.n - a.n),
    untagged,
  };
}

/** 发成功后记账（选表情靠 used_count/last_used_at 轮换，不记账会一直发同一条） */
async function markSent(engine: Engine, sticker: Sticker): Promise<void> {
  try {
    const list = await engine.store.loadStickers();
    const hit = list.find((s) => s.id === sticker.id);
    if (!hit) return;
    hit.used_count += 1;
    hit.last_used_at = Date.now();
    await engine.store.saveStickers(list);
  } catch {
    /* 记账失败不影响发送结果 */
  }
}

/** 三端发送适配（未接通时返回 supported=false，不假装） */
export function providerFor(platform: string): StickerProvider {
  return {
    platform,
    async send(engine, target, sticker) {
      const { getIngest } = await import('./channels.ts');
      // 发送前过隐私闸：引用本身被判定不该出站 → 不发
      try {
        const { inspect } = await import('./privacy.ts');
        const g = inspect(String((sticker as StickerWithExtra).url || sticker.ref || ''));
        if (g.storage === 'block') return { ok: false, via: 'privacy', supported: false, error: 'privacy_blocked' };
      } catch {
        /* 闸不可用：仍只发引用，不阻断 */
      }
      // 社区版：表情包出站统一走连接器（ingest.sendMedia → 连接器 send(kind=image) → 通用 webhook 桥），不含任何平台专有实现
      const ref = String((sticker as StickerWithExtra).url || sticker.ref || '');
      const ing = getIngest();
      if (!ing) return { ok: false, via: platform, supported: false, error: 'ingest_down' };
      const r = await ing.sendMedia(platform as never, target.uid, target.uid, { kind: 'image', path: ref });
      if (r.ok) await markSent(engine, sticker);
      return { ok: r.ok, via: r.via ?? platform, supported: r.ok || undefined, error: r.error ?? undefined, detail: r.detail };
    },
  };
}

/* ---------------- 语义匹配（第五支柱 5.2） ---------------- */

/**
 * 语义候选：图库记录 / 内置包 / 外部语义包的统一视图。
 * 额外字段只在内存里用（不落盘）：
 *  - `emotion`：条目自带的情绪（外部包常见），可以是 8 类标签或含情绪词的说明；
 *  - `title`：这张梗图的意思（参与标签重合打分）；
 *  - `origin`：来源标记（builtin / external），同分时**记录优先于包条目**；
 *  - `local_path`：图库记录的本地相对路径（发送前由 pipeline 转绝对）。
 */
export type SemanticSticker = StickerWithExtra & {
  emotion?: string;
  title?: string;
  origin?: string;
  local_path?: string;
};

export interface SemanticPickInput {
  /** 上下文文本（对方消息 / 本轮回复正文） */
  text: string;
  /** 明确指定的情绪（「来个无语的表情」传 无语）；缺省从 text 判 */
  emotion?: string;
  /** 额外上下文标签（场景/话题词），与素材标签同等参与重合打分 */
  contextTags?: string[];
  /** 上一条发过的 id：不选（防连续复读） */
  lastId?: string;
  personaPrefs?: string[];
  now?: number;
  /** 明确情绪时是否硬性排除不匹配的候选（默认 true；关掉只影响排除不影响打分） */
  requireEmotionMatch?: boolean;
}

export interface SemanticBreakdown {
  emotion: number;
  tags: number;
  freshness: number;
  persona: number;
}

export interface SemanticPickResult {
  /** 没有候选 → null（**绝不退化成随机发**） */
  sticker: SemanticSticker | null;
  /** 0–1，四位小数 */
  score: number;
  /** 人话理由（含 `no_semantic_match` / `avoid_repeat` 这类固定前缀） */
  why: string;
  breakdown: SemanticBreakdown;
  /** 参与打分的候选数 */
  candidates: number;
  /** 本次请求的情绪（没识别出来 → null） */
  emotion: EmotionTag | null;
  /** 命中重合的标签（最多打印前几个） */
  matchedTags: string[];
}

/** 语义打分权重（合计 1.00）：情绪 0.55 / 标签重合 0.30 / 新鲜度 0.10 / 人设偏好 0.05 */
export const SEMANTIC_WEIGHTS = { emotion: 0.55, tags: 0.3, freshness: 0.1, persona: 0.05 };

const CJK_RE = /[\u3400-\u9FFF]/;
const SIX_HOURS = 6 * 3_600_000;

/**
 * 中文分词（轻量、确定、不依赖词典）：
 *  - 英文/数字按 `[a-z0-9]{2,}` 整词；
 *  - 中文按「2–4 字连续切片」切：段 ≤4 字直接整段，>4 字切 2/3/4-gram（上限 max 个）。
 * 目标不是语言学正确，而是让「今天加班好累」能命中标签「加班」。
 */
export function semanticTokens(text: string, max = 240): string[] {
  const t = String(text ?? '').toLowerCase();
  const out = new Set<string>();
  for (const w of t.match(/[a-z0-9]{2,}/g) ?? []) out.add(w);
  for (const seg of t.split(/[^\u3400-\u9FFFa-z0-9]+/)) {
    let run = '';
    for (const ch of seg) if (CJK_RE.test(ch)) run += ch;
    if (run.length < 2) continue;
    if (run.length <= 4) {
      out.add(run);
      continue;
    }
    for (let len = 2; len <= 4 && out.size < max; len += 1) {
      for (let i = 0; i + len <= run.length && out.size < max; i += 1) out.add(run.slice(i, i + len));
    }
  }
  return [...out];
}

/** 条目自带的情绪值 → 规范情绪标签（认不出 → null） */
export function normalizeSemanticEmotion(raw: unknown): EmotionTag | null {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  if ((EMOTION_TAGS as readonly string[]).includes(t)) return t as EmotionTag;
  if (t === '普通') return '普通';
  return emotionFromDescription(t);
}

/**
 * 条目的情绪标签集合：显式素材标签 > `emotion` 字段 > 标题里的情绪词。
 * 空数组 = 「不知道它是什么情绪」（明确要某情绪时会被硬排除，避免乱发）。
 */
export function stickerEmotionValues(s: Sticker): EmotionTag[] {
  const out: EmotionTag[] = [];
  for (const e of stickerEmotionTags(s?.tags)) if (!out.includes(e)) out.push(e);
  const direct = normalizeSemanticEmotion((s as SemanticSticker)?.emotion);
  if (direct && !out.includes(direct)) out.push(direct);
  if (!out.length) {
    const fromTitle = emotionFromDescription(String((s as SemanticSticker)?.title ?? ''));
    if (fromTitle) out.push(fromTitle);
  }
  return out;
}

const escapeReTag = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 标签/关键词重合：素材 tags + title + contextTags 逐条与文本比，
 * 命中方式：整词出现在分词里、整条是中文明文子串、英文按词边界。
 * 归一化 score = min(1, 命中条数 / 3)（3 条命中即满分，避免长标签列表把分数堆满）。
 */
export function stickerTagOverlap(
  s: Sticker,
  text: string,
  tokens: string[],
  contextTags: string[] = [],
): { matched: string[]; score: number } {
  const textLower = String(text ?? '').toLowerCase();
  const compact = textLower.replace(/\s+/g, '');
  const tokenSet = new Set(tokens);
  const all: string[] = [];
  for (const raw of [...(s?.tags ?? []), String((s as SemanticSticker)?.title ?? ''), ...contextTags]) {
    const t = String(raw ?? '').trim().toLowerCase();
    if (t.length < 2) continue;
    if (!all.includes(t)) all.push(t);
  }
  const matched: string[] = [];
  for (const tag of all) {
    const flat = tag.replace(/\s+/g, '');
    let hit = tokenSet.has(tag) || (Boolean(flat) && compact.includes(flat));
    if (!hit && /^[a-z0-9 ]+$/.test(tag)) hit = new RegExp(`\\b${escapeReTag(tag)}\\b`).test(textLower);
    if (hit) matched.push(tag);
  }
  return { matched, score: Math.min(1, matched.length / 3) };
}

/**
 * **语义挑图**（核心入口，纯函数、无 IO）：
 *
 *  score = 0.55*情绪匹配 + 0.30*标签重合 + 0.10*新鲜度 + 0.05*人设偏好
 *    - 情绪匹配：明确请求的情绪在候选情绪集合里 → 1；否则按 `requireEmotionMatch`（默认 true）**直接排除**；
 *      没识别出情绪（普通/空文本）→ 情绪项不参与（0），改由标签重合决定；
 *    - 标签重合：见 `stickerTagOverlap`（min(1, 命中数/3)）；
 *    - 新鲜度：`1/(1+used_count)`，6 小时内发过的按线性扣分（扣到 0）；
 *    - 人设偏好：`personaTagsMatched` 命中数（min 1）。
 *
 *  排序：总分降序 → 图库记录优先于包条目（同分不抢） → 用得少的 → id 字典序（**确定性，不随机**）。
 *  `lastId` 命中的候选直接跳过；只剩它一条时返回 `sticker:null` + `why:'avoid_repeat(...)'`。
 *  没有任何候选 → `sticker:null` + `why:'no_semantic_match(...)'`，**不退化成随机发**。
 */
export function semanticPickSticker(list: Sticker[], input: SemanticPickInput): SemanticPickResult {
  const text = String(input?.text ?? '');
  const now = Number(input?.now ?? Date.now());
  const requireEmotion = input?.requireEmotionMatch !== false;
  const specRaw = String(input?.emotion ?? '').trim();
  const detected: EmotionTag | null = specRaw
    ? normalizeSemanticEmotion(specRaw) ?? emotionFromText(specRaw).tag
    : text.trim()
      ? emotionFromText(text).tag
      : null;
  const requested: EmotionTag | null = detected && detected !== '普通' ? detected : null;
  const tokens = semanticTokens(text);
  const ctx = (input?.contextTags ?? []).map((x) => String(x ?? '').trim()).filter(Boolean);
  const lastId = String(input?.lastId ?? '');

  const rows: Array<{
    sticker: SemanticSticker;
    total: number;
    breakdown: SemanticBreakdown;
    used: number;
    origin: number;
    matchedTags: string[];
  }> = [];
  let skippedRepeat = 0;
  let skippedNoEmotion = 0;
  let skippedMismatch = 0;
  let skippedNoOverlap = 0;
  let skippedNoRef = 0;

  const arr = Array.isArray(list) ? list : [];
  for (const raw of arr) {
    const s = raw as SemanticSticker;
    if (!s) continue;
    // 没有发送引用 → 发不出去，进池子只会挤掉能发的
    if (!String(s.ref ?? '').trim()) {
      skippedNoRef += 1;
      continue;
    }
    if (lastId && String(s.id ?? '') === lastId) {
      skippedRepeat += 1;
      continue;
    }
    const emotions = stickerEmotionValues(s);
    let emotionScore = 0;
    if (requested) {
      if (emotions.includes(requested)) {
        emotionScore = 1;
      } else if (!emotions.length) {
        skippedNoEmotion += 1;
        if (requireEmotion) continue;
      } else {
        skippedMismatch += 1;
        if (requireEmotion) continue;
      }
    }
    const overlap = stickerTagOverlap(s, text, tokens, ctx);
    if (!requested && !overlap.matched.length) {
      // 没有情绪、也没有任何标签重合 → 纯随机，拒绝
      skippedNoOverlap += 1;
      continue;
    }
    const used = Math.max(0, Number(s.used_count ?? 0));
    const fresh = 1 / (1 + used);
    const last = Number(s.last_used_at ?? 0);
    let recency = 0;
    if (last > 0 && now - last < SIX_HOURS) recency = -(1 - Math.max(0, now - last) / SIX_HOURS);
    const freshness = Math.max(0, Math.min(1, fresh + recency));
    const personaMatched = personaTagsMatched([...(s.tags ?? []), String(s.title ?? '')], input?.personaPrefs);
    const personaScore = Math.min(1, personaMatched.length);
    const total =
      SEMANTIC_WEIGHTS.emotion * emotionScore +
      SEMANTIC_WEIGHTS.tags * overlap.score +
      SEMANTIC_WEIGHTS.freshness * freshness +
      SEMANTIC_WEIGHTS.persona * personaScore;
    rows.push({
      sticker: s,
      total,
      used,
      origin: s.origin ? 1 : 0,
      matchedTags: overlap.matched,
      breakdown: { emotion: emotionScore, tags: overlap.score, freshness, persona: personaScore },
    });
  }

  if (!rows.length) {
    const zero: SemanticBreakdown = { emotion: 0, tags: 0, freshness: 0, persona: 0 };
    const none = (why: string): SemanticPickResult => ({ sticker: null, score: 0, why, breakdown: zero, candidates: 0, emotion: requested, matchedTags: [] });
    if (!arr.length) return none('no_semantic_match(empty_pool)');
    if (!skippedNoRef && skippedRepeat > 0 && !skippedNoEmotion && !skippedMismatch && !skippedNoOverlap) {
      return none('avoid_repeat(only_last_id_available)');
    }
    if (requested) {
      const parts = [`no_emotion_match:${requested}`];
      if (skippedNoEmotion) parts.push(`untagged=${skippedNoEmotion}`);
      if (skippedMismatch) parts.push(`mismatch=${skippedMismatch}`);
      return none(`no_semantic_match(${parts.join(',')})`);
    }
    if (skippedNoOverlap) return none(`no_semantic_match(no_tag_overlap:${skippedNoOverlap})`);
    return none('no_semantic_match(no_candidate)');
  }

  rows.sort(
    (a, b) =>
      b.total - a.total ||
      a.origin - b.origin ||
      a.used - b.used ||
      String(a.sticker.id ?? '').localeCompare(String(b.sticker.id ?? '')),
  );
  const top = rows[0];
  const score = Math.round(top.total * 1000) / 1000;
  const why =
    `semantic(emotion=${requested ?? '-'},matched=${top.matchedTags.slice(0, 3).join('/') || '-'},` +
    `score=${score},pool=${arr.length})`;
  return {
    sticker: top.sticker,
    score,
    why,
    breakdown: {
      emotion: Math.round(top.breakdown.emotion * 1000) / 1000,
      tags: Math.round(top.breakdown.tags * 1000) / 1000,
      freshness: Math.round(top.breakdown.freshness * 1000) / 1000,
      persona: Math.round(top.breakdown.persona * 1000) / 1000,
    },
    candidates: rows.length,
    emotion: requested,
    matchedTags: top.matchedTags,
  };
}
