/**
 * 检索（里程碑 A）：G0 / G1 / G2 三闸 + 三重过滤 + 权重。
 *
 * 依据：
 *  - 「默认零检索，信号触发才按需调取」；G0 规则闸（实体/时间/显式回忆/情绪超阈），G1 轻量召回闸（字面 + margin），
 *    G2 混合召回（字面 BM25 + 时间过滤 + 权重）。
 *  - 三重过滤：场景（scope_type/scope_id）→ 主体（subject_id）→ 可见性；不通过不进候选集。
 *  - 他人隔离：除创建者外，任何人不能通过 AI 获取另一个人的对话内容；非本人问主用户个人信息返回
 *    "这个我不方便说"（M13 结构性拦截，不依赖模型自觉）。
 *  - 权重：可见权重 = w0 × 时间衰减 × 承重系数；flash 固定 boost 1.45；冷层不进候选集。
 */

import { isJunkMemoryText, type MemoryItem } from './store.ts';

export interface QueryCtx {
  /** 当前会话作用域 */
  scope_type: MemoryItem['scope_type'];
  scope_id: string;
  /** 提问者主体（平台稳定 UID）；创建者私聊传 owner */
  requester: string;
  isOwner: boolean;
  /** 平台（platform3 / platform1 / platform2 / platform4 / console）；作用域键的隔离维度 */
  platform?: string;
  /** 与提问者的熟悉度（互动轮数）；>=20 视为熟人，群聊里可检索群内他人记忆 */
  familiarity?: number;
  /** 本轮问题里的时间锚（如「上周三」解析出的窗口）；命中的记忆提权（不硬删） */
  eventTime?: [number, number] | null;
  /** 独立分支作用域：设置后只允许 该分支 scope + global 事实（即便 owner 也不能看主库私密） */
  branchScope?: string;
  /** 当前人格：绑定人格的关系记忆只对该人格可见；事实记忆 persona_id 为空，全人格共享 */
  personaId?: string;
  /**
   * 创建者显式全局读：创建者问“某人/所有人/所有记忆”时可跨 private/group 召回。
   * 只对 isOwner 生效；不是默认，普通聊天仍保持隔离，避免别人的私聊无端混进来。
   */
  ownerGlobalAccess?: boolean;
}

export type Gate = 'G0' | 'G1' | 'G2';
export type Confidence = 'high' | 'mid' | 'none';

export interface Retrieved {
  item: MemoryItem;
  score: number;
  visibleWeight: number;
}

export interface RetrievalResult {
  gate: Gate;
  items: Retrieved[];
  confidence: Confidence;
  /** 给模型的记忆块（已按预算裁剪）；无命中时为空 */
  block: string;
  /** 空命中时注入的护栏语 */
  guard: string | null;
  /** 为什么检索/为什么没检索（可审计） */
  trace: Record<string, unknown>;
  /** 结构性拒绝：非本人追问主用户信息 */
  refused: boolean;
  refusalText?: string;
}

const ENTITY_HINT = /(他还|她|那个|上次|之前|以前|记得|你说过|我们说过|老地方|那家)/;
const EXPLICIT_RECALL = /(记得|想起|回忆|上次说|之前说|我说过|你是不是忘)/;
const TIME_HINT = /(昨天|前天|上周|上个月|去年|今天|刚才|最近|\d+号|\d+月)/;
const EMOTION_TRIGGER = 0.6;

/* ---------- 中文 unigram + bigram 切分 ---------- */

export function tokenize(s: string): string[] {
  const clean = s.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').trim();
  const out: string[] = [];
  for (const seg of clean.split(/\s+/)) {
    if (!seg) continue;
    if (/^[a-z0-9]+$/.test(seg)) {
      out.push(seg);
      continue;
    }
    for (let i = 0; i < seg.length; i++) {
      out.push(seg[i]);
      if (i + 1 < seg.length) out.push(seg.slice(i, i + 2));
    }
  }
  return out;
}

/* ---------- 权重 ---------- */

/** 连续指数衰减：半衰期 = 45 × 承重系数（普通1.0=45天 / 偏好1.5=67.5 / 感知2.2=99 / 核心3.0=135），无硬切分 */
export function halfLifeDays(loadBearing: number): number {
  return 45 * Math.max(0.5, Number(loadBearing) || 1);
}

/**
 * 按「记忆来源」给基础半衰期（小时→天级），对齐真人的遗忘次序：
 *   刷到的短视频 ≪ 陌生人的闲聊 < 自己写过/做过的东西 < 事实与偏好 < 关系与承诺。
 * 显式写了 half_life_days / decay_class 的记忆优先用它，老数据按文本前缀兜底。
 */
export function sourceHalfLife(item: MemoryItem): number {
  const raw = item as unknown as { half_life_days?: number; decay_class?: string; tags?: string[] };
  const explicit = Number(raw.half_life_days ?? 0);
  if (explicit > 0) return explicit;
  const text = String(item.text ?? '');
  const cls = String(raw.decay_class ?? '');
  if (cls === 'watch' || /^\[刷(?:平台1|平台2)\]/.test(text)) return Number(raw.tags?.includes('学到') ? 20 : 1.5);
  if (/^\[学到\]/.test(text)) return 20;
  if (cls === 'creation' || /^\[(?:自己|发布)\]/.test(text)) return 30;
  if (cls === 'chat_stranger') return 10;
  if (cls === 'thought') return 3;
  return halfLifeDays(item.load_bearing);
}

/**
 * 情绪是「记忆胶水」：同样一件事，当时越激动/越难受，忘得越慢。
 * 最高把半衰期拉到 4 倍左右（负面情绪更黏），并不会无限放大。
 */
export function effectiveHalfLife(item: MemoryItem): number {
  const base = sourceHalfLife(item);
  const emo = (item as unknown as { emotion?: unknown }).emotion;
  let slow = 1;
  if (emo && typeof emo === 'object') {
    const e = emo as { valence?: string; arousal?: number };
    const ar = Math.min(1, Math.max(0, Number(e.arousal ?? 0)));
    if (ar > 0) {
      slow = 1 + 2.4 * ar + (e.valence === 'neg' ? 0.8 * ar : e.valence === 'pos' ? 0.3 * ar : 0);
    }
  }
  if (item.flash) slow *= 1.35;
  return Math.min(base * slow, 3650);
}


/**
 * 可见权重 = w0 × 指数衰减 × flash 加成 × 强化项。
 *
 * 强化项刻意保留“用进废退”的另一半：
 *  - 同一条记忆被合并过（evidence_count>1）→ 每次证据 +8%；
 *  - 被反复检索命中（recall_count）→ 回温，最高 +50%。
 * 这和 3.4 的反刍抑制不冲突：反刍抑制的是**注入优先级**（答案别老翻旧账），
 * 可见权重反映的是**这条记忆本身有多牢**（越常被想起越牢）。
 */
/** 核心记忆托底：load_bearing ≥ 2 的记忆最多衰减到初始权重的 55%，不因「久未召回」机械沉底 */
const CORE_FLOOR_RATIO = 0.55;
export function visibleWeight(item: MemoryItem, now = Date.now()): number {
  const days = Math.max(0, (now - item.mention_time) / 86_400_000);
  const decay = Math.pow(2, -days / effectiveHalfLife(item));
  const evidence = Math.max(1, Number((item as { evidence_count?: number }).evidence_count ?? 1));
  const recall = Math.max(0, Number((item as { recall_count?: number }).recall_count ?? 0));
  // 动态层：最近被调取过的记忆回温，长期不碰的自然沉底（热度按半衰 7 天算）
  const recalledAt = Number((item as { last_recalled_at?: number }).last_recalled_at ?? 0);
  const sinceRecallDays = recalledAt > 0 ? Math.max(0, (now - recalledAt) / 86_400_000) : Infinity;
  const heat = Number.isFinite(sinceRecallDays) ? 1 + 0.35 * Math.pow(2, -sinceRecallDays / 7) : 1;
  const reinforce = 1 + Math.min(0.6, 0.08 * (evidence - 1)) + Math.min(0.5, 0.07 * recall);
  const __w = item.w0 * decay * (item.flash ? 1.45 : 1) * reinforce * heat;
  // 情绪显著性：被冒犯/强烈负面情绪的记忆比中性事实更「扎眼」，但不是无限放大。
  // 2026-11-29：主人明确要求「影响心情的事要记得更久、标签更重」，只加 6%–30%，避免淹没当天新事。
  const emo = (item as { emotion?: unknown }).emotion;
  let emoBoost = 1;
  if (emo && typeof emo === 'object') {
    const e = emo as { valence?: string; arousal?: number };
    const ar = Math.min(1, Math.max(0, Number(e.arousal ?? 0)));
    if (e.valence === 'neg') emoBoost = 1.12 + 0.18 * ar;
    else if (e.valence === 'pos') emoBoost = 1.04 + 0.08 * ar;
  }
  const w = __w * emoBoost;
  return Number(item.load_bearing) >= 2 ? Math.max(w, Number(item.w0 ?? 0) * CORE_FLOOR_RATIO) : w;
}

/* ---------- 三重过滤 ---------- */

/** 熟人门槛：互动轮数达到这个值，才允许在群里检索到「别人」的记忆 */
export const FAMILIAR_INTERACTIONS = 20;

/**
 * 旧数据兼容：平台前缀改造前写的是 `private:123`，改造后是 `platform3:private` 作用域下的 `123`。
 * 只剥当前平台自己的前缀，绝不把别的平台（platform1:platform2:）的旧条目当成自己的。
 */
function legacyScopeId(ctx: QueryCtx): string {
  const p = ctx.platform ? `${ctx.platform}:` : '';
  return p && ctx.scope_id.startsWith(p) ? ctx.scope_id.slice(p.length) : ctx.scope_id;
}

/** 旧数据里 scope_id 可能带 `private:` / `group:` 前缀（如 private:platform1:conv-X），平台判定要兼容。 */
function legacyPlatformScoped(scopeId: string, platform: string): boolean {
  const p = String(platform ?? '');
  if (!p) return false;
  return (
    scopeId.startsWith(`${p}:`) ||
    scopeId.startsWith(`private:${p}:`) ||
    scopeId.startsWith(`group:${p}:`) ||
    scopeId.startsWith(`channel:${p}:`)
  );
}

function scopeAllowed(item: MemoryItem, ctx: QueryCtx): boolean {
  // 独立分支：物理隔离优先于 owner 例外——只允许该分支自己的记忆 + 全局事实
  if (ctx.branchScope) {
    if (item.scope_type === 'global') return true;
    return item.scope_id === ctx.branchScope;
  }
  // 人格分层：绑定了人格的记忆只对该人格可见（事实记忆 persona_id 为空，不受影响）
  if (item.persona_id && item.persona_id !== ctx.personaId) return false;
  // 创建者显式全局读：只有主人、且本轮确实开了跨人权限；private/group 才允许进池。
  // 默认不打开，否则主人问「我最喜欢什么颜色」也会捞到别人的私聊。
  if (ctx.isOwner && ctx.ownerGlobalAccess) {
    return item.scope_type === 'owner' || item.scope_type === 'global' || item.scope_type === 'private' || item.scope_type === 'group';
  }
  // 创建者控制台/CLI 能看到自己的全部记忆和全局事实，但**不能**把别人的私聊记忆
  // 混进自己的对话（否则问「我最喜欢什么颜色」会捞到陌生人的答案）。
  if (ctx.isOwner && ctx.scope_type === 'owner') return item.scope_type === 'owner' || item.scope_type === 'global';
  if (item.scope_type === 'global') return true;
  if (item.scope_type !== ctx.scope_type) return false;
  if (item.scope_id === ctx.scope_id) return true;
  // 同一个人换个私聊会话（平台1 conversationShortId 会变）不能被当成陌生人：
  // 私聊下 subject_id 就是对方本人，允许跨会话召回，但仍然只限本人、同平台。
  if (
    ctx.scope_type === 'private' &&
    item.scope_type === 'private' &&
    ctx.requester &&
    item.subject_id &&
    String(item.subject_id) === String(ctx.requester) &&
    // 平台必须一致：平台1 uid 与 平台3 uid 数字可能撞车，不能让两个平台的私聊互相串。
    (item.platform
      ? !ctx.platform || String(item.platform) === String(ctx.platform)
      : !ctx.platform || legacyPlatformScoped(String(item.scope_id ?? ''), String(ctx.platform)))
  ) {
    return true;
  }
  // 旧数据（没平台前缀）只回填给 平台3——本机唯一的历史生产者。
  // 绝不能让平台1/平台4把 平台3 的旧 scope 当成自己的（那正是跨平台串数据的漏洞）。
  return ctx.platform === 'platform3' && item.scope_id === legacyScopeId(ctx);
}

function subjectAllowed(item: MemoryItem, ctx: QueryCtx): boolean {
  if (ctx.isOwner) return true;
  // 私聊必须按“人”隔离：没有 subject_id 的旧条目也不再对所有陌生人放行。
  // 否则 A 私聊里写下的无主记忆会被 B 的同一作用域/同平台召回，表现就是“和谁说过记混了”。
  if (ctx.scope_type === 'private') {
    return Boolean(item.subject_id) && String(item.subject_id) === String(ctx.requester);
  }
  // 群聊里公开发言按群作用域共享；私聊/owner_only 仍只对本人或主人可见。
  if (ctx.scope_type === 'group' && item.scope_type === 'group' && item.visibility === 'scope') return true;
  if (!item.subject_id || item.subject_id === ctx.requester) return true;
  // 熟人特权：互动 >=20 轮的人在群聊里可以检索群内其他人的记忆（接梗/上下文所需）。
  // 私聊仍然绝对隔离——别人私聊里的事不会因为熟悉就漏出来。
  if (ctx.scope_type === 'group' && Number(ctx.familiarity ?? 0) >= FAMILIAR_INTERACTIONS) return true;
  return false;
}

function visibilityAllowed(item: MemoryItem, ctx: QueryCtx): boolean {
  if (ctx.isOwner) return true;
  // owner_only 的私有事实如果 subject 就是提问者本人，仍然放行：
  // 这是「只给主人看」被旧写入路径误标，不是别人的秘密。
  if (item.visibility === 'owner_only') return !!item.subject_id && String(item.subject_id) === String(ctx.requester);
  if (item.visibility === 'scope') return true;
  return true;
}

/**
 * 三重过滤的对外版本：给「重排」这类会把候选正文送进模型的地方用。
 *
 * 为什么必须导出：重排是在 retrieve() **之前**跑的，如果拿全库候选去问模型，
 * 等于把别人的私聊/别群的记忆正文发到模型端点（审计 V1）。检索层再过滤也补不回这次外泄。
 */
export function itemAllowedForScope(item: MemoryItem, ctx: QueryCtx): boolean {
  return scopeAllowed(item, ctx) && subjectAllowed(item, ctx) && visibilityAllowed(item, ctx);
}

/* ---------- 打分 ---------- */

function scoreItem(
  item: MemoryItem,
  qTokens: string[],
  now: number,
  eventTime?: [number, number] | null,
  query = '',
  semWeight = 0.55,
): number {
  const tokens = tokenize(item.text);
  if (!tokens.length) return 0;
  const df = new Map<string, number>();
  for (const t of tokens) df.set(t, (df.get(t) ?? 0) + 1);
  let s = 0;
  for (const q of qTokens) {
    const tf = df.get(q);
    if (!tf) continue;
    // BM25-lite：长文本归一，idf 用 1/len 近似（无全局语料时不引入不稳定的 idf）
    s += (tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * (tokens.length / 120)));
  }
  const norm = Math.min(1, s / Math.max(3, qTokens.length / 2));
  // 语义分只做加权重排；硬性的 scope/subject/visibility 仍由 retrieve() 过滤。
  const sem = Math.max(0, Math.min(1, Number((item as unknown as { __semantic?: number }).__semantic ?? 0)));
  const semW = Math.max(0, Math.min(1, Number(semWeight) || 0.55));
  let combined = sem > 0 ? Math.min(1, norm * 0.72 + sem * semW) : norm;
  // 精确短语命中：短而准的事实应压过“什么都沾一点”的长摘要。
  const q = String(query ?? '').trim();
  if (q.length >= 2 && String(item.text ?? '').includes(q)) combined = Math.min(1, combined + 0.25);
  // 长文惩罚：场景摘要/杂糅长文曾靠长度堆词频霸榜。
  const lenPenalty = 1 / (1 + Math.max(0, tokens.length - 60) / 320);
  // 规则兜底生成的场景摘要（model_used=false）不可信，降权。
  const derivedPenalty = item.derived && (item as unknown as { model_used?: boolean }).model_used === false ? 0.55 : 1;
  // 内容日志（刷平台1/平台2观后感）对“我叫什么/我在忙什么”这类生活问题只是噪声：
  // 它们靠“我/名字/最近”等泛词命中，零条就够把精确事实挤出前 N。非视频话题降权。
  const contentLog = /^\[?刷(?:平台1|平台2)/.test(String(item.text ?? ''));
  const videoAsk = /平台1|平台2|视频|刷|看|观后感|标题/.test(String(query ?? ''));
  const contentLogPenalty = contentLog && !videoAsk ? 0.4 : 1;
  // 复盘/浓缩是「关于记忆的记忆」：二手摘要，不该挤掉原始事实、承诺和关系记忆。
  // 库里这类条目已占 47%（608 条复盘 + 241 条浓缩），必须默认降权。
  const reviewDigest = /^\[(复盘|浓缩)\]/.test(String(item.text ?? ''));
  const reflectionAsk = /复盘|总结|最近都|这阵子|反思/.test(String(query ?? ''));
  const reviewPenalty = reviewDigest && !reflectionAsk ? 0.55 : 1;
  // 权重只做 0.55~1.0 的温和修正：原来 score=相关度×权重（权重可到 11），
  // 导致高 w0 的旧长文永远压过精确短记忆。
  const w = visibleWeight(item, now);
  // 遗忘曲线必须真的影响排序：旧公式 0.55+0.18w 把 0~2.5 的权重压成 0.55~1.0，
  // 等于“只要不是新记忆，衰减多少都差不多”。改成 0.2~1.0，让长期不用的记忆明显下沉。
  const weightFactor = 0.2 + 0.32 * Math.min(2.5, Math.max(0, w));
  // 时间锚真正生效：问题说「上周三」，时间窗对得上的记忆优先（提权，不把没标时间的旧记忆一刀切掉）
  let timeBoost = 1;
  if (eventTime) {
    const et = item.event_time;
    const overlap = et && et[1] >= eventTime[0] && et[0] <= eventTime[1];
    if (overlap) timeBoost = 1.6;
    else if (item.mention_time >= eventTime[0] && item.mention_time <= eventTime[1]) timeBoost = 1.25;
  }
  return combined * weightFactor * lenPenalty * derivedPenalty * contentLogPenalty * reviewPenalty * timeBoost;
}

/* ---------- 主入口 ---------- */

export function retrieve(
  items: MemoryItem[],
  query: string,
  ctx: QueryCtx,
  cfg: { g1MinScore: number; g1MinMargin: number; confHigh: number; confMid: number; injectCount: number; force?: boolean; semWeight?: number },
  emoArousal = 0,
): RetrievalResult {
  const now = Date.now();

  // 【结构性拒绝】必须在任何召回之前：非本人追问主用户私有信息，一律拒答并记审计。
  // 这是策略检查，不是检索优化——放行与否不取决于有没有命中记忆。
  // 只拦“明确索要主人/创建者的私有信息”；日常聊鱼、宠物、生活不算。
  const asksOwnerPrivate = /(?:主人|创建者|用户)的(?:电话|手机|地址|住址|行程|在哪|聊天记录|私信|账号|密码|照片)/.test(query)
    || /(?:你|他|她)的(?:电话|手机|地址|住址|行程|聊天记录|私信|账号|密码|照片)/.test(query)
    // 2026-11-20 补漏：上面两条只认「X 的 + 名词」，漏掉口语里最常见的三种说法
    //   ① 主人/创建者 + 地点类追问（"主人住哪儿 / 住在哪 / 住哪里 / 家在哪 / 在哪个城市"）
    //   ② 省略"的"的第三人称索要（"他电话多少 / 她手机号多少"）
    //   ③ "你主人在哪"这种带前缀的叫法
    // 注意：只对「主人/创建者」这类指代和「第三人称+联系方式」生效，
    // "你住哪儿呀"（问她自己的设定）依旧放行，不误伤日常闲聊。
    || /(?:你)?(?:主人|创建者)(?:的)?[^。！？?!]{0,8}?(?:住[在哪几哪儿里]?|家[在住]?哪|住址|地址|位置|哪个小区|哪个城市|在哪)/.test(query)
    || /(?:他|她|TA|ta)(?:的)?[^。！？?!]{0,4}?(?:电话|手机|手机号|号码|平台4|平台3|platform3|联系方式|账号|密码)/.test(query);
  if (asksOwnerPrivate && !ctx.isOwner) {
    return {
      gate: 'G1',
      items: [],
      confidence: 'none',
      block: '',
      guard: null,
      trace: { why: 'scope-authz-denied' },
      refused: true,
      refusalText: '这个我不方便说。',
    };
  }

  // G0：规则信号。时间词是**弱信号**——只有同时出现人称/回忆指向时才单独成立，
  // 否则「今天天气怎么样」这种闲聊会被时间词误触发（违背“闲聊零检索”）。
  const sig = {
    explicit: EXPLICIT_RECALL.test(query),
    entity: ENTITY_HINT.test(query),
    time: TIME_HINT.test(query),
    emotion: emoArousal >= EMOTION_TRIGGER,
  };
  const personal = /[我你咱]|我们|咱们/.test(query);
  // 追问式回忆：疑问词 + 人称（"我最喜欢的颜色是什么"这类没有"记得"字样的追问）
  const asking = /(什么|哪|多少|谁|咋|怎么|为什么)/.test(query) && personal;
  // 「我喜欢A还是B？」这类二选一/确认式追问，没有疑问词但明显在问自己，别被 G0 当闲聊拦掉。
  const prefAsk = /(我|咱).{0,12}(喜欢|爱|讨厌|习惯|住|养|叫|吃|做|在).{0,20}(吗|还是|呢|？|\?)/.test(query);
  const g0Hit = sig.explicit || sig.entity || (sig.time && personal) || sig.emotion || asking || prefAsk;
  // force：创建者会话「每轮都检索」——跳过 G0 信号闸，只靠后面的分数闸兜底。
  if (!g0Hit && !cfg.force) {
    return {
      gate: 'G0',
      items: [],
      confidence: 'none',
      block: '',
      guard: '这轮没有明显相关的旧事；涉及具体数字、路径或以前说过的话，必须先查再答。',
      trace: { gate: 'G0', signals: sig, why: 'no-signal' },
      refused: false,
    };
  }

  // 三重过滤
  // 「她自己说过的话」不能当用户事实召回：此前「我最近在忙什么」把
  // `[我] 脑子刚缓过来，记不清…` 顶到 0.845，模型顺着这句又答了一遍“记不清”。
  // 只有明确问她“你说过/你答应过什么”时才允许把 self 条目并进来。
  const selfAsk = /你(?:说过|答应过|讲过|提过|记得你)|你自己|你说过|你答应/.test(query);
  const pool = items.filter(
    (i) => !i.cold && !i.superseded_by && !isJunkMemoryText(i.text) && scopeAllowed(i, ctx) && subjectAllowed(i, ctx) && visibilityAllowed(i, ctx)
      && (selfAsk || String(i.subject_id ?? '') !== 'self'),
  );

  // G1：字面召回 + margin
  const qTokens = tokenize(query);
  const scored = pool
    .map((item) => ({ item, score: scoreItem(item, qTokens, now, ctx.eventTime, query, cfg.semWeight) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  // 同文重复先折叠：否则 10 条一模一样的记忆会让 top1/top2 分数几乎相等，
  // margin 被压到 0，G1 直接判“没有明确旧事”（召回为空的隐蔽根因）。
  const scoredDedup: typeof scored = [];
  const keptTexts: string[] = [];
  for (const x of scored) {
    const k = String(x.item.text ?? '')
      .replace(/^(\s*\[浓缩\]\s*)+/, '')
      .replace(/^(自检消息：)+/, '')
      .replace(/[\s。！？，、；：""''（）()【】\[\]]+/g, '');
    if (!k) continue;
    // 近似重复也折叠：'X' / '自检消息：X' / 'X，别记错了' 这类会让 margin 变 0。
    const dup = keptTexts.some(
      (prev) => prev === k || (prev.length >= 8 && k.length >= 8 && (prev.includes(k) || k.includes(prev))),
    );
    if (dup) continue;
    keptTexts.push(k);
    scoredDedup.push(x);
  }

  // 精确度闸：查询里的实词（颜色/名字/团子/平台1…）一个都没在正文出现的条目，
  // 只可能靠「喜欢/我/是」这类高频词蹭分。降权而不是直接删，给语义相近但换词的说法留一条缝。
  const STOP = new Set(['我', '你', '他', '她', '它', '我们', '你们', '的', '了', '是', '在', '有', '和', '就', '都', '也', '不', '吗', '呢', '啊', '吧', '什么', '怎么', '为什么', '现在', '今天', '昨天', '最近', '还', '记得', '知道', '这个', '那个', '一下', '我是', '是谁']);
  const GENERIC = new Set(['喜欢', '爱', '讨厌', '觉得', '感觉', '想要', '可以', '会', '能', '说', '做', '去', '来', '好', '真', '太', '很', '挺', '一个', '一只', '什么', '怎么', '为什么']);
  // 跨词边界的 bigram（「记得我」拆出「得我」、「我最」）不是实词，命中只会造成假阳性。
  // 只保留不含虚词的 token，剩下「颜色 / 团子 / 平台1 / 名字」这类真正的实词。
  const FUNC_CHAR = /[得我你他她它还就都也的吗呢啊吧什怎么最挺真太很]/;
  const qContent = [...new Set(qTokens)].filter((t) => t.length >= 2 && !STOP.has(t) && !GENERIC.has(t) && !FUNC_CHAR.test(t));
  if (qContent.length) {
    for (const p of scoredDedup) {
      const t = String(p.item.text ?? '');
      if (!qContent.some((w) => t.includes(w))) p.score *= 0.5;
    }
    scoredDedup.sort((a, b) => b.score - a.score);
  }

  const top1 = scoredDedup[0]?.score ?? 0;
  const top2 = scoredDedup[1]?.score ?? 0;
  const rawMargin = top1 > 0 ? (top1 - top2) / top1 : 0;
  // 两条不同记忆都顶到 1.0（名字 + 颜色各一条）不是「歧义」，是「都相关」；
  // 高分时给 margin 兜底，避免 G1 把两条真记忆一起枪毙。
  const margin = top1 >= 0.85 ? Math.max(rawMargin, 0.2) : rawMargin;
  // 主题词命中数：低分但真正对题的旧记忆（如「平台1发布链路」0.51）不该被机械阈值枪毙；
  // 反过来「我是谁」这种只蹭到「我/是」的长文必须被挡住。
  const topText = String(scoredDedup[0]?.item.text ?? '');
  const contentHits = [...new Set(qTokens)].filter((t) => t.length >= 2 && !STOP.has(t) && topText.includes(t)).length;
  // 直接问「我的/我…什么」时，检索分天然偏低（短句 + 口语），门槛要降。
  // 例如「我养的是什么狗来着」对精确事实只有 0.30，被 0.32 的 mid 门槛挡掉。
  const directAsk = sig.explicit
    || /我叫(什么|啥)|我的名字/.test(query)
    || /^我(?:养|住|喜欢|爱|吃|喝|做|在|有|是|叫|的)[^？?]{0,12}(什么|啥|哪|谁|多少|几)/.test(query.trim());
  // 之前要求 top1>=0.5 才肯认一条「只有一个实词命中」的记忆，导致「养过什么猫」
  // （0.334）这种明明有原句的情况被低置信闸拦掉。中文短句的 BM25 分普遍只有 0.3，
  // 门槛放到 0.3/0.32，仍由 contentHits 兜住纯蹭分的条目。
  const enoughHits = directAsk || contentHits >= 2 || (contentHits >= 1 && top1 >= 0.3);

  if (top1 < cfg.g1MinScore || margin < cfg.g1MinMargin) {
    // margin 不足直接放行：不启动密集通道，按“没有明确旧事”处理
    return {
      gate: 'G1',
      items: [],
      confidence: 'none',
      block: '',
      guard: '这轮没有明显相关的旧事；涉及具体数字、路径或以前说过的话，必须先查再答。',
      trace: { gate: 'G1', top1: round(top1), margin: round(margin), why: 'margin-or-score-low' },
      refused: false,
    };
  }

  // G2：取前 N 条，算置信档。
  // 低分且和问题实词一个都不沾的条目（“你最近性格真好”遇到“喜欢什么颜色”）
  // 只靠“喜欢/我/是”蹭分，留它只会稀释上下文；高分条目仍保留（语义换词的情况）。
  const contentRelevant = (p: { item: { text?: string | null }; score: number }) =>
    !qContent.length || qContent.some((w) => String(p.item.text ?? '').includes(w)) || p.score >= top1 * 0.75;
  const picked = scoredDedup
    .filter((p) => p.score >= Math.max(0.12, top1 * 0.38))
    .filter(contentRelevant)
    .slice(0, cfg.injectCount > 0 ? cfg.injectCount : Number.POSITIVE_INFINITY);
  const confidence: Confidence =
    top1 >= cfg.confHigh && margin >= 0.15
      ? 'high'
      : (top1 >= (directAsk ? 0.28 : 0.32) && enoughHits) || (top1 >= 0.45 && enoughHits)
        ? 'mid'
        : 'none';

  // 低置信不注入：0.37 / 0.19 这种“字面碰巧重合”的长场景文只会污染上下文，
  // 也是“我是谁”被塞进两张无关画图记忆的根因。主题词不足时同样不注入。
  if (confidence === 'none' || !enoughHits) {
    return {
      gate: 'G2',
      items: [],
      confidence: 'none',
      block: '',
      guard: '这轮没有足够确定的旧事；涉及具体事实先查再说，不要拿模糊印象当记忆。',
      trace: { gate: 'G2', top1: round(top1), margin: round(margin), why: 'low-confidence' },
      refused: false,
    };
  }

  const block = picked
    .map((p, i) => {
      const t = trim(String(p.item.text ?? '').replace(/^\[我\]\s*/, ''), 120);
      const emo = (p.item.emotion ?? {}) as { label?: string; valence?: string };
      // 记忆标签：情绪 + 来源 + 牢固度。让模型知道「这条是刷到的、快忘了」还是「刻骨铭心」，
      // 不要把随手刷到的视频当成长期重要的事反复提。
      const hd = effectiveHalfLife(p.item);
      const strength = hd >= 90 ? '刻骨' : hd >= 30 ? '记得牢' : hd >= 7 ? '一般' : '快忘了';
      const origin = /^\[刷(?:平台1|平台2)\]/.test(t) ? '刷到' : /^\[画图\]/.test(t) ? '自己做的' : /^\[想起\]/.test(t) ? '自己想' : '经历';
      const tags = `${emo.label ?? '普通'}/${emo.valence ?? 'neu'}/${origin}/${strength}`;
      // 来源标：谁说的。缺名字时给 uid 尾号，绝不让「他说的」被读成「我说的」。
      // 用自然冒号而不是 [我说] 这类方括号标签，避免模型把标签一起复述进回复。
      const sid = p.item.subject_id ?? '';
      const isSelf = String(sid) === 'self';
      const mine = !isSelf && (!sid || sid === ctx.requester || (ctx.isOwner && sid === 'owner'));
      const name = String(p.item.subject_name ?? '').trim();
      const who = isSelf ? '她自己说过' : mine ? (name ? `我（${name}）` : '我') : name || `用户${sid.slice(-4) || '未知'}`;
      // 2026-11-29 修「旧事被当成明天」：记忆里的相对时间（明天/后天/下周…）只在说出口那天成立。
      // 以前原文照灌，模型会把 11-08 的「后天下午交材料」重新理解成「明天还要交材料」。
      const atMs = Number((p.item as { mention_time?: number; created_at?: number }).mention_time ?? (p.item as { created_at?: number }).created_at ?? 0);
      const ageDays = atMs > 0 ? (Date.now() - atMs) / 86_400_000 : -1;
      const when = ageDays < 0 ? '' : ageDays < 1 ? '今天' : ageDays < 2 ? '昨天' : `${Math.floor(ageDays)} 天前`;
      const relWords = /(今天|明天|明日|明早|明晚|后天|大后天|本周|下周|下个?月)/.test(t);
      const stale = ageDays >= 2 && relWords ? '〔旧话：里面的“明天/后天”指当时，不是现在；已经过去的事不要再当未来安排〕' : '';
      return `${i + 1}. ${t}${when ? `（${when}说的）` : ''}${stale}〔${who}；${tags}；来源 ${p.item.source_refs?.[0] ?? '无'}〕`;
    })
    .join('\n');

  return {
    gate: 'G2',
    items: picked,
    confidence,
    block,
    guard:
      (confidence === 'none'
        ? '命中很弱：可以含糊，但不要编造细节，也不要引用具体数字。'
        : confidence === 'mid'
          ? '命中等：可以带不确定语气，但不得编造摘要里没有的具体名词。'
          : '') +
      // 旧记忆里的相对时间只在说出那天成立；不准把过去的「明天」搬到现在。
      ' 记忆里出现「明天/后天/下周」时，先看括号里的「X 天前」；旧话照原意理解，不要改成今天/明天的安排。',
    trace: {
      gate: 'G2',
      top1: round(top1),
      margin: round(margin),
      picked: picked.length,
      confidence,
      // 引用溯源：只给控制台 UI 用（id + 摘要），不进入发给模型的 prompt
      picks: picked.slice(0, 6).map((p) => ({ id: p.item.id, text: String(p.item.text ?? '').slice(0, 90), scope: `${p.item.scope_type ?? '?'}:${p.item.scope_id ?? '?'}`, score: round(p.score) })),
    },
    refused: false,
  };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function trim(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + '…';
}
