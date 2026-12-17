/**
 * 身份卡（Person 节点）+ 感知条目 + 感知卡（五维）+ 六信号身份验证。
 *
 * 设计取舍（按 200 页报告 3.9 + 用户新增需求）：
 *  - 任何人在任一平台第一次说话，就先建一张「匿名用户卡」：平台/账号/昵称/首见/轮数；
 *  - 创建者身份**按平台独立**：该平台昵称 + 该平台号同时匹配，才把这张卡升为「该平台创建者卡」；
 *  - 升级不搬数据：记忆本来就按 subject_id（=平台 uid）挂，卡只是视图；旧卡状态改 creator，不物理删；
 *  - 感知条目每轮实时写（谁说的/说的是谁/内容/置信度/独立性分组/L0 指针）；
 *  - 感知卡五维（交流风格/情绪倾向/对主用户态度/互动模式/可靠性）只在夜间巩固时汇总。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenize } from './retrieval.ts';

export type CardStatus = 'anonymous' | 'creator' | 'merged';
export type CardPlatform = 'platform3' | 'platform1' | 'platform2' | 'platform4';
export type CardRetentionTier = 'core' | 'warm' | 'cold' | 'archive';

export interface CardRetention {
  /** 0–1；不是“好感”，是这张卡值不值得长期保留细节 */
  score: number;
  tier: CardRetentionTier;
  lastDecayAt: number;
  /** 距最后一次互动多少天 */
  idleDays: number;
  /** 给记忆衰减用的粗档：hold / slow / normal / fast */
  memoryDecay: 'hold' | 'slow' | 'normal' | 'fast';
}

export interface PersonCard {
  personId: string;
  platform: CardPlatform;
  uid: string;
  displayAlias: string;
  aliases: string[];
  scopeId: string;
  relationshipType: 'creator' | 'stranger' | 'friend' | 'unknown';
  firstSeenAt: number;
  lastSeenAt: number;
  interactionCount: number;
  status: CardStatus;
  mergedInto?: string;
  /** 互关/关注后置位；关注不是聊天，不增加 interactionCount */
  followed?: boolean;
  followedAt?: number;
  /** 人物卡留存（夜间巩固时算；卡本身不删，只压缩细节） */
  retention?: CardRetention;
  /** 专属称呼（创建者固定；熟人由 AI 提议、创建者审批） */
  address?: string;
  addressState?: 'none' | 'pending' | 'active';
  addressReason?: string;
  addressEvidence?: string[];
  /** 该卡名下的记忆条数（按 subject_id 聚合，读时算） */
  memoryCount?: number;
  prefs?: string[];
  /** 熟悉度：最后一次聊天的本地日期（YYYY-MM-DD） */
  lastChatDay?: string;
  /** 连续聊天天数（中间断一天就归 1） */
  chatStreakDays?: number;
  /** 累计聊天天数（去重按日） */
  totalChatDays?: number;
  /** 用户反馈形成的信任/边界/表达策略；只作为软提示，不改变事实层 */
  trust?: number;
  likes?: number;
  corrections?: number;
  blocks?: number;
  styleHint?: string;
  lastFeedbackAt?: number;
  /** 由主模型判定的关系阶段；没有时走规则兜底 */
  relationshipStage?: 'stranger' | 'acquaintance' | 'friend' | 'close';
  relationshipReason?: string;
  relationshipEvidence?: string[];
  relationshipUpdatedAt?: number;
}

export interface PerceptionEntry {
  at: number;
  platform: string;
  speakerUid: string;
  speakerName: string;
  aboutUid: string;
  statement: string;
  /** 规则置信度：明确自述 0.9 / 陈述他人 0.6 / 推测 0.35 */
  confidence: number;
  /** 独立性分组：同一会话同一天算一组，避免同一件事被重复计数 */
  independenceGroup: string;
  l0: string | null;
}

export interface PersonCard5 {
  personId: string;
  /** 平台稳定 uid（注入 prompt 时按它匹配当前对话对象） */
  uid?: string;
  platform?: string;
  updatedAt: number;
  /** 交流风格 */
  style: string;
  /** 情绪倾向 */
  emotion: string;
  /** 对主用户态度 */
  attitudeToOwner: string;
  /** 互动模式 */
  interaction: string;
  /** 可靠性（自述与历史吻合的比例） */
  reliability: number;
  /** 证据条目数 */
  evidence: number;
  /** 归纳后的当前印象（给 prompt/身份卡用；会随时间淡出、被新互动重写） */
  impression?: string;
  /** 印象来源：model = 模型自己写的一句；template = 夜间汇总的模板句 */
  impressionSource?: 'model' | 'template';
  /** 模型印象写入时间（模板汇总不能覆盖它） */
  impressionAt?: number;
  /** 印象置信度 0–1（证据量+时间新鲜度，不是拍脑袋） */
  confidence?: number;
  /** 衰减提示：卡还留着、细节转冷；不覆盖 model 原句 */
  decayNotice?: string;
  decayedAt?: number;
}

const PLATFORM_LABEL: Record<CardPlatform, string> = { platform3: '平台3', platform1: '平台1', platform2: '平台2', platform4: '平台4' };

export function platformLabel(p: string): string {
  return PLATFORM_LABEL[p as CardPlatform] ?? p;
}

/**
 * 人物卡留存分：不按“好感”算，而按“值不值得长期记住这个人的细节”算。
 * 依据：互动量、聊天天数、连续天数、最近性、情绪事件（喜欢/纠正/拉黑）。
 * 只聊过一两次且很久没来的卡会低分；长期聊、连续来、有情绪波动的卡会高分。
 * 创建者永远 core；卡本身不删除，低分只压缩细节并把 familiarity 降下去。
 */
export function scorePersonRetention(card: PersonCard, now = Date.now()): CardRetention {
  const day = 86_400_000;
  const idleDays = Math.max(0, (now - Number(card.lastSeenAt ?? now)) / day);
  const interactions = Math.max(0, Number(card.interactionCount ?? 0));
  const totalDays = Math.max(0, Number(card.totalChatDays ?? 0));
  const streak = Math.max(0, Number(card.chatStreakDays ?? 0));
  const emotional = Math.min(
    1,
    (Number(card.likes ?? 0) + Number(card.corrections ?? 0) * 0.9 + Number(card.blocks ?? 0) * 0.7) / 8,
  );
  const recency = Math.exp(-idleDays / 60);
  let score =
    0.3 * Math.min(1, interactions / 25) +
    0.22 * Math.min(1, totalDays / 21) +
    0.16 * Math.min(1, streak / 10) +
    0.16 * recency +
    0.16 * emotional;
  if (card.relationshipStage === 'friend') score += 0.06;
  if (card.relationshipStage === 'close') score += 0.16;
  if (card.status === 'creator') score = 1;
  // 只来一次、很久没来、没有任何情绪事件：明显加速淡出，但不伪装成删除。
  if (interactions <= 2 && idleDays >= 35 && emotional < 0.08) score *= 0.55;
  score = Math.max(0, Math.min(1, Number(score.toFixed(3))));

  let tier: CardRetentionTier;
  if (card.status === 'creator' || score >= 0.68 || card.relationshipStage === 'close') tier = 'core';
  else if (score >= 0.4) tier = 'warm';
  else if (interactions <= 2 && idleDays >= 30 && totalDays <= 2 && emotional < 0.08) tier = 'archive';
  else tier = 'cold';

  const memoryDecay = tier === 'core' ? 'hold' : tier === 'warm' ? 'slow' : tier === 'cold' ? 'normal' : 'fast';
  return { score, tier, lastDecayAt: now, idleDays: Math.round(idleDays * 10) / 10, memoryDecay };
}

/** 本地日期键（YYYY-MM-DD，用于连续聊天天数；跨零点算新的一天） */
export function localDayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class PersonBook {
  readonly root: string;
  private cardsFile: string;
  private cards5File: string;
  private perceptionFile: string;

  constructor(memoryRoot: string) {
    this.root = join(memoryRoot, 'persons');
    this.cardsFile = join(this.root, 'cards.json');
    this.cards5File = join(this.root, 'cards5.json');
    this.perceptionFile = join(this.root, 'perception.jsonl');
  }

  async cards(): Promise<PersonCard[]> {
    try {
      const raw = JSON.parse(await readFile(this.cardsFile, 'utf8')) as { cards?: PersonCard[] };
      return Array.isArray(raw.cards) ? raw.cards : [];
    } catch {
      return [];
    }
  }

  private async saveCards(cards: PersonCard[]): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.cardsFile, JSON.stringify({ cards }, null, 2), 'utf8');
  }

  /** 第一次说话就建卡；之后更新最近互动、轮数与连续聊天天数 */
  async touch(platform: CardPlatform, uid: string, name: string): Promise<PersonCard> {
    const cards = await this.cards();
    const now = Date.now();
    const today = localDayKey(now);
    const yesterday = localDayKey(now - 86_400_000);
    let card = cards.find((c) => c.platform === platform && c.uid === uid);
    const bumpDay = (c: PersonCard) => {
      if (c.lastChatDay === today) return;
      c.totalChatDays = Math.max(1, Number(c.totalChatDays ?? 0) + 1);
      c.chatStreakDays = c.lastChatDay === yesterday ? Math.max(1, Number(c.chatStreakDays ?? 0) + 1) : 1;
      c.lastChatDay = today;
    };
    if (!card) {
      card = {
        personId: `person-${platform}-${uid}`,
        platform,
        uid,
        displayAlias: name || `${platformLabel(platform)}用户 ${uid.slice(-4)}`,
        aliases: name ? [name] : [],
        scopeId: `${platform}:${uid}`,
        relationshipType: 'unknown',
        firstSeenAt: now,
        lastSeenAt: now,
        interactionCount: 1,
        status: 'anonymous',
        lastChatDay: today,
        chatStreakDays: 1,
        totalChatDays: 1,
      };
      cards.push(card);
    } else {
      card.interactionCount += 1;
      card.lastSeenAt = now;
      bumpDay(card);
      if (name && !card.aliases.includes(name)) {
        card.aliases.push(name);
        card.displayAlias = name; // 用最新昵称展示，别名保留历史
      } else if (!name && /^[^ ]+用户 \d+$/.test(card.displayAlias || '') && !card.displayAlias.includes(uid)) {
        // 陌生人卡先用稳定平台编码，互关/拿到昵称后再由上面的 name 分支改成名字；
        // 旧卡的后四位别名会撞车，这里升级成全 uid，保证每个人独立可定位。
        card.displayAlias = `${platformLabel(platform)}用户 ${uid}`;
      }
    }
    await this.saveCards(cards);
    return card;
  }

  /**
   * 关注/回关：把“陌生人卡”升成有名字的朋友卡。
   * 平台1的稳定锚点是 uid；昵称只改显示，不新建第二张卡，避免同一个人出现两张身份。
   * 关注不是聊天，因此不增加 interactionCount。
   */
  async markFollowed(platform: CardPlatform, uid: string, name = ''): Promise<PersonCard> {
    const cards = await this.cards();
    const now = Date.now();
    const cleanName = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    let card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) {
      card = {
        personId: `person-${platform}-${uid}`,
        platform,
        uid,
        displayAlias: cleanName || `${platformLabel(platform)}用户 ${uid.slice(-4)}`,
        aliases: cleanName ? [cleanName] : [],
        scopeId: `${platform}:${uid}`,
        relationshipType: 'friend',
        firstSeenAt: now,
        lastSeenAt: now,
        interactionCount: 0,
        status: 'anonymous',
        followed: true,
        followedAt: now,
      };
      cards.push(card);
    } else {
      if (cleanName) {
        if (!card.aliases.includes(cleanName)) card.aliases.push(cleanName);
        card.displayAlias = cleanName;
      }
      if (card.relationshipType !== 'creator') card.relationshipType = 'friend';
      if (!card.relationshipStage || card.relationshipStage === 'stranger') card.relationshipStage = 'acquaintance';
      card.followed = true;
      card.followedAt = card.followedAt ?? now;
      card.lastSeenAt = Math.max(Number(card.lastSeenAt ?? 0), now);
    }
    await this.saveCards(cards);
    return card;
  }

  /**
   * 夜间人物卡留存：给每张卡算 retention；低分卡保留“席位”，清掉偏好/细节，
   * 并把 cards5 的印象压成一句淡忘提示。卡本身永远不物理删除。
   */
  async decayCards(opts: { maxCards?: number } = {}): Promise<{ updated: number; archived: number; cards: PersonCard[] }> {
    const now = Date.now();
    const cards = await this.cards();
    let archived = 0;
    for (const c of cards) {
      if (c.status === 'merged') continue;
      const r = scorePersonRetention(c, now);
      c.retention = r;
      if (r.tier === 'archive') archived += 1;
      if (r.tier === 'archive') {
        // 只有真正“只聊过一两次、很久没来”的归档卡才清细节；
        // cold 只表示最近不活跃，不能把长期聊过的人的偏好清空。
        c.prefs = [];
        if (!c.blocks) c.styleHint = undefined;
        c.address = undefined;
        c.addressState = 'none';
      }
    }
    // 硬上限只是兜底：超了不删，只把最低分的卡标成 archive（界面仍能查到）。
    const cap = Math.max(100, Math.min(20_000, Number(opts.maxCards ?? 3000)));
    if (cards.length > cap) {
      const active = cards.filter((c) => c.status !== 'merged').sort((a, b) => (a.retention?.score ?? 0) - (b.retention?.score ?? 0));
      for (const c of active.slice(0, cards.length - cap)) {
        if (c.status === 'creator') continue;
        c.retention = { ...(c.retention ?? scorePersonRetention(c, now)), tier: 'archive', memoryDecay: 'fast' };
        c.prefs = [];
        c.address = undefined;
        c.addressState = 'none';
      }
    }
    await this.saveCards(cards);

    // cards5：低分卡不再保留长侧写，只留下“这个人还在，但细节淡了”。
    try {
      const c5 = await this.cards5();
      for (const p of c5) {
        const card = cards.find((c) => c.personId === p.personId || (c.platform === p.platform && c.uid === p.uid));
        if (!card || !card.retention) continue;
        const tier = card.retention.tier;
        if (tier === 'archive' || tier === 'cold') {
          // 只追加“淡忘标记”，绝不覆盖 impressionSource=model 的原句：
          // 模型写的侧写是她真正记得的东西，低温只是说明细节不再活跃，不是把记忆改成模板。
          p.decayNotice = tier === 'archive' ? '很久没聊，细节已淡出' : '最近聊得少，细节转冷';
          p.decayedAt = now;
          p.confidence = Math.min(Number(p.confidence ?? 0.5), tier === 'archive' ? 0.1 : 0.22);
          if (p.impressionSource !== 'model') {
            p.impression = `太久没聊，细节淡了；只记得「${card.displayAlias}」这个人。`;
            p.impressionSource = 'template';
            p.updatedAt = now;
            if (tier === 'archive') {
              p.style = '资料淡出';
              p.emotion = '淡忘';
              p.interaction = '很久没聊';
              p.evidence = 0;
            }
          }
        }
      }
      await mkdir(this.root, { recursive: true });
      await writeFile(this.cards5File, JSON.stringify({ cards: c5 }, null, 2), 'utf8');
    } catch { /* 五维卡不存在不阻断 */ }

    return { updated: cards.length, archived, cards };
  }

  /**
   * 把人物卡留存分同步进 memory/persons.json：
   * 这样 forgetSweep 的 familiarity 衰减、主动社交和记忆可见度都跟同一张卡绑定，
   * 不会出现“卡还在、记忆库还以为很熟”的分裂。
   */
  async syncToPersons(store: {
    loadPersons: () => Promise<Record<string, Record<string, unknown>>>;
    savePersons: (all: Record<string, Record<string, unknown>>) => Promise<void>;
  }): Promise<number> {
    const cards = (await this.cards()).filter((c) => c.status !== 'merged');
    const all = await store.loadPersons();
    let changed = 0;
    for (const c of cards) {
      const id = c.uid;
      if (!id) continue;
      const old = (all[id] && typeof all[id] === 'object' ? all[id] : {}) as Record<string, unknown>;
      const fam = c.status === 'creator' ? 1 : Math.max(0.05, Number(c.retention?.score ?? Math.min(1, c.interactionCount / 20)));
      const oldFam = Number(old.familiarity);
      const nextFamiliarity = Number.isFinite(oldFam) ? oldFam : fam;
      const next: Record<string, unknown> = {
        ...old,
        id,
        platform: c.platform,
        aliases: c.aliases,
        first_seen: Math.min(Number(old.first_seen ?? c.firstSeenAt), c.firstSeenAt),
        last_seen: Math.max(Number(old.last_seen ?? 0), c.lastSeenAt),
        // 熟悉度仍由 nightly 的 familiarity 衰减维护；这里不覆盖已有值，只补缺失。
        // 卡片留存分单独放 person_card_tier，避免“一次结算把熟人突然变陌生”。
        familiarity: nextFamiliarity,
        relation: c.relationshipStage ?? c.relationshipType,
        person_card_tier: c.retention?.tier ?? 'warm',
        person_card_decay: c.retention?.memoryDecay ?? 'slow',
        followed: Boolean(c.followed),
      };
      all[id] = next;
      if (Number(old.familiarity ?? -1) !== nextFamiliarity) changed += 1;
    }
    await store.savePersons(all);
    return changed;
  }

  /**
   * 用户反馈进入熟悉度/边界/表达策略，而不是只改提示词：
   *  correction 降信任并收紧表达；block 明显降信任；like/outcome 缓慢加信任。
   */
  /** 主模型判定关系阶段后写回；只改关系视图，不伪造平台好友关系。 */
  async setRelationship(
    platform: CardPlatform,
    uid: string,
    stage: 'stranger' | 'acquaintance' | 'friend' | 'close',
    reason: string,
    evidence: string[] = [],
  ): Promise<PersonCard | null> {
    const cards = await this.cards();
    const i = cards.findIndex((c) => c.platform === platform && c.uid === uid);
    if (i < 0) return null;
    cards[i] = {
      ...cards[i],
      relationshipStage: stage,
      relationshipReason: String(reason).slice(0, 240),
      relationshipEvidence: evidence.map((x) => String(x).slice(0, 120)).slice(0, 6),
      relationshipUpdatedAt: Date.now(),
    };
    await this.saveCards(cards);
    return cards[i];
  }

  async recordFeedback(
    platform: CardPlatform,
    uid: string,
    kind: 'correction' | 'like' | 'block' | 'outcome',
    note = '',
  ): Promise<{ ok: boolean; card?: PersonCard; error?: string }> {
    const cards = await this.cards();
    const card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) return { ok: false, error: 'card_not_found' };
    const trust = Math.max(0, Math.min(1, Number(card.trust ?? 0.5)));
    if (kind === 'like') { card.likes = Number(card.likes ?? 0) + 1; card.trust = Math.min(1, trust + 0.05); }
    else if (kind === 'outcome') { card.trust = Math.min(1, trust + 0.02); }
    else if (kind === 'correction') { card.corrections = Number(card.corrections ?? 0) + 1; card.trust = Math.max(0, trust - 0.08); card.styleHint = note.trim().slice(0, 120) || '表达收一点，先确认再下结论'; }
    else if (kind === 'block') { card.blocks = Number(card.blocks ?? 0) + 1; card.trust = Math.max(0, trust - 0.25); card.styleHint = note.trim().slice(0, 120) || '不要主动打扰，等对方先开口'; }
    card.lastFeedbackAt = Date.now();
    await this.saveCards(cards);
    return { ok: true, card };
  }

  /** 该平台昵称+号双匹配通过 → 把这张卡升成该平台创建者卡（旧卡状态改掉，不搬数据） */
  async markCreator(platform: CardPlatform, uid: string, name: string): Promise<{ ok: boolean; card?: PersonCard; upgraded?: boolean }> {
    if (!uid || uid === 'owner' || uid === 'unknown') return { ok: false };
    const cards = await this.cards();
    let card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) {
      card = {
        personId: `person-${platform}-${uid}`,
        platform,
        uid,
        displayAlias: name,
        aliases: [name],
        scopeId: `${platform}:${uid}`,
        relationshipType: 'creator',
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
        interactionCount: 0,
        status: 'creator',
      };
      cards.push(card);
      await this.saveCards(cards);
      return { ok: true, card, upgraded: false };
    }
    const upgraded = card.status !== 'creator';
    card.status = 'creator';
    card.relationshipType = 'creator';
    if (name && !card.aliases.includes(name)) card.aliases.push(name);
    card.displayAlias = name || card.displayAlias;
    await this.saveCards(cards);
    return { ok: true, card, upgraded };
  }

  /**
   * 熟人专属称呼：只有「连续多天互动」且轮数够的熟人才给；陌生人一律不生成。
   * autoActivate=true 时直接生效（默认由调用方按设置决定），否则保持 pending 等审批。
   */
  async proposeAddress(
    platform: CardPlatform,
    uid: string,
    basis: string[],
    opts: { minStreakDays?: number; minTurns?: number; autoActivate?: boolean; address?: string } = {},
  ): Promise<{ ok: boolean; error?: string; card?: PersonCard }> {
    const cards = await this.cards();
    const card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) return { ok: false, error: 'card_not_found' };
    if (card.status === 'creator') return { ok: false, error: 'creator_has_fixed_address' };
    if (card.addressState === 'active' && card.address) return { ok: false, error: 'already_has_address' };
    const active = cards.filter((c) => c.addressState === 'active' && c.status !== 'creator').length;
    if (active >= 10) return { ok: false, error: 'address_limit_10' };
    const minStreak = Math.max(2, Number(opts.minStreakDays ?? 3));
    const minTurns = Math.max(6, Number(opts.minTurns ?? 12));
    const streak = Number(card.chatStreakDays ?? 0);
    if (streak < minStreak || card.interactionCount < minTurns) {
      return { ok: false, error: `not_familiar_enough:${streak}天/${card.interactionCount}轮` };
    }
    const clean = basis.map((b) => String(b).trim()).filter(Boolean).slice(0, 3);
    if (!clean.length && !opts.address) return { ok: false, error: 'no_evidence' };
    // 优先用模型起的称呼；没有证据/模型失败才用「爱聊X的那位」
    const topic = (clean[0] ?? '').replace(/[，。,.!！?？\s]/g, '').slice(0, 8);
    card.address = String(opts.address ?? (topic ? `爱聊${topic}的那位` : '')).slice(0, 12);
    card.addressState = opts.autoActivate === false ? 'pending' : 'active';
    card.addressReason = `连续 ${streak} 天、互动 ${card.interactionCount} 轮，依据：${clean.join(' / ') || '长期聊天'}`;
    card.addressEvidence = clean;
    await this.saveCards(cards);
    return { ok: true, card };
  }

  /** 直接写入/覆盖称呼（模型生成后调用；仅限已够熟悉的卡，防越权） */
  async setAddress(platform: CardPlatform, uid: string, address: string, reason = ''): Promise<{ ok: boolean; error?: string }> {
    const cards = await this.cards();
    const card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) return { ok: false, error: 'card_not_found' };
    if (card.status === 'creator') return { ok: false, error: 'creator_has_fixed_address' };
    const addr = String(address ?? '').trim().slice(0, 12);
    if (!addr) return { ok: false, error: 'empty_address' };
    card.address = addr;
    card.addressState = 'active';
    card.addressReason = reason.slice(0, 200);
    await this.saveCards(cards);
    return { ok: true };
  }

  async decideAddress(platform: CardPlatform, uid: string, action: 'approve' | 'reject' | 'clear', value?: string): Promise<{ ok: boolean; card?: PersonCard; error?: string }> {
    const cards = await this.cards();
    const card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card) return { ok: false, error: 'card_not_found' };
    if (action === 'approve') {
      card.addressState = 'active';
      if (value) card.address = String(value).slice(0, 12);
    } else if (action === 'reject') {
      card.addressState = 'none';
      card.address = undefined;
    } else {
      card.address = undefined;
      card.addressState = 'none';
    }
    await this.saveCards(cards);
    return { ok: true, card };
  }

  async addressFor(platform: CardPlatform, uid: string): Promise<string | null> {
    const cards = await this.cards();
    const c = cards.find((x) => x.platform === platform && x.uid === uid);
    return c && c.addressState === 'active' && c.address ? c.address : null;
  }

  /** 删除身份卡（只删卡与五维卡，不删聊天记忆；用于清理测试号）。 */
  async remove(personIds: string[]): Promise<{ ok: boolean; removed: number }> {
    const ids = new Set(personIds.map(String).filter(Boolean));
    if (!ids.size) return { ok: true, removed: 0 };
    const cards = await this.cards();
    const keep = cards.filter((c) => !ids.has(c.personId));
    const removed = cards.length - keep.length;
    await this.saveCards(keep);
    try {
      const raw = JSON.parse(await readFile(this.cards5File, 'utf8')) as { cards?: PersonCard5[] };
      const out = (Array.isArray(raw.cards) ? raw.cards : []).filter((c) => !ids.has(String(c.personId)));
      await writeFile(this.cards5File, JSON.stringify({ cards: out }, null, 2), 'utf8');
    } catch { /* 五维卡不存在就跳过 */ }
    // 感知流水也按「还在卡里的人」过滤，避免测试号的专属印象残留
    try {
      const valid = new Set(keep.map((c) => `${c.platform}:${c.uid}`));
      const raw = await readFile(this.perceptionFile, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const kept = lines.filter((line) => {
        try {
          const e = JSON.parse(line) as { platform?: string; speakerUid?: string };
          if (!e.speakerUid) return true;
          return valid.has(`${e.platform ?? ''}:${e.speakerUid}`);
        } catch { return false; }
      });
      if (kept.length !== lines.length) await writeFile(this.perceptionFile, kept.map((l) => l + '\n').join(''), 'utf8');
    } catch { /* 感知文件不存在就跳过 */ }
    return { ok: true, removed };
  }

  /** 合并（手动/关注锚定）：卡、五维侧写、感知流水一起并；记忆按 uid 挂，不做物理搬迁。 */
  async merge(fromId: string, intoId: string): Promise<{ ok: boolean; error?: string }> {
    const cards = await this.cards();
    const from = cards.find((c) => c.personId === fromId);
    const into = cards.find((c) => c.personId === intoId);
    if (!from || !into) return { ok: false, error: 'card_not_found' };
    if (from.personId === into.personId) return { ok: false, error: 'same_card' };
    if (into.status === 'merged') return { ok: false, error: 'into_is_merged' };
    from.status = 'merged';
    from.mergedInto = into.personId;
    into.aliases = [...new Set([...into.aliases, ...from.aliases])];
    into.interactionCount += from.interactionCount;
    into.totalChatDays = Math.max(Number(into.totalChatDays ?? 0), Number(from.totalChatDays ?? 0));
    into.chatStreakDays = Math.max(Number(into.chatStreakDays ?? 0), Number(from.chatStreakDays ?? 0));
    into.likes = Number(into.likes ?? 0) + Number(from.likes ?? 0);
    into.corrections = Number(into.corrections ?? 0) + Number(from.corrections ?? 0);
    into.blocks = Number(into.blocks ?? 0) + Number(from.blocks ?? 0);
    into.followed = Boolean(into.followed || from.followed);
    into.followedAt = Math.min(...[into.followedAt, from.followedAt].filter((x): x is number => !!x), Number.MAX_SAFE_INTEGER);
    if (into.followedAt === Number.MAX_SAFE_INTEGER) into.followedAt = undefined;
    into.firstSeenAt = Math.min(into.firstSeenAt, from.firstSeenAt);
    into.lastSeenAt = Math.max(into.lastSeenAt, from.lastSeenAt);
    if (!into.address && from.address && from.addressState === 'active') {
      into.address = from.address;
      into.addressState = 'active';
      into.addressReason = from.addressReason;
      into.addressEvidence = from.addressEvidence;
    }
    await this.saveCards(cards);

    // 五维侧写：保留“更像人”的那句；没有就搬到保留卡上，不能留在已合并卡里当幽灵。
    try {
      const c5 = await this.cards5();
      const f5 = c5.find((p) => p.personId === from.personId || (p.platform === from.platform && p.uid === from.uid));
      const t5 = c5.find((p) => p.personId === into.personId || (p.platform === into.platform && p.uid === into.uid));
      if (f5) {
        if (t5) {
          if (!t5.impression || f5.impressionSource === 'model') {
            t5.impression = f5.impression ?? t5.impression;
            t5.impressionSource = f5.impressionSource ?? t5.impressionSource;
            t5.impressionAt = f5.impressionAt ?? t5.impressionAt;
          }
          t5.evidence = Number(t5.evidence ?? 0) + Number(f5.evidence ?? 0);
          t5.confidence = Math.max(Number(t5.confidence ?? 0), Number(f5.confidence ?? 0));
          t5.updatedAt = Date.now();
        } else {
          c5.push({ ...f5, personId: into.personId, uid: into.uid, platform: into.platform, updatedAt: Date.now() });
        }
        const keep = c5.filter((p) => !(p.personId === from.personId || (p.platform === from.platform && p.uid === from.uid)));
        await writeFile(this.cards5File, JSON.stringify({ cards: keep }, null, 2), 'utf8');
      }
    } catch { /* 五维卡不存在就跳过 */ }

    // 感知流水：同一 platform 下 from uid → into uid，避免侧写证据继续挂在已合并卡上。
    if (from.platform === into.platform && from.uid !== into.uid) {
      try {
        const raw = await readFile(this.perceptionFile, 'utf8');
        const lines = raw.split('\n').filter(Boolean).map((line) => {
          try {
            const e = JSON.parse(line) as PerceptionEntry;
            if (e.platform === from.platform && e.speakerUid === from.uid) e.speakerUid = into.uid;
            if (e.platform === from.platform && e.aboutUid === from.uid) e.aboutUid = into.uid;
            return JSON.stringify(e);
          } catch { return line; }
        });
        await writeFile(this.perceptionFile, lines.map((l) => l + '\n').join(''), 'utf8');
      } catch { /* 流水不存在就跳过 */ }
    }
    return { ok: true };
  }

  /** 每轮实时写一条感知条目（谁说的 / 说的是谁 / 内容 / 置信度 / 独立性分组 / L0 指针） */
  async addPerception(e: Omit<PerceptionEntry, 'at'>): Promise<PerceptionEntry> {
    const entry: PerceptionEntry = { ...e, at: Date.now() };
    try {
      await mkdir(this.root, { recursive: true });
      await appendFile(this.perceptionFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      /* 写失败不影响对话 */
    }
    return entry;
  }

  async perception(limit = 60): Promise<PerceptionEntry[]> {
    try {
      const raw = await readFile(this.perceptionFile, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .slice(-limit)
        .map((l) => {
          try {
            return JSON.parse(l) as PerceptionEntry;
          } catch {
            return null;
          }
        })
        .filter((x): x is PerceptionEntry => !!x);
    } catch {
      return [];
    }
  }

  /**
   * 写入「我对这个人的印象」（模型自己写的一句话，≤120 字）。
   * 用户口径 2026-11-11：人物卡要短、要像人自己写的，聊到这个人的时候自动带上。
   */
  async setImpression(platform: string, uid: string, impression: string): Promise<boolean> {
    const text = String(impression ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!text) return false;
    const cards = await this.cards5();
    const now = Date.now();
    const idx = cards.findIndex((c) => c.platform === platform && c.uid === uid);
    if (idx >= 0) {
      cards[idx] = { ...cards[idx], impression: text, impressionSource: 'model', impressionAt: now, updatedAt: now } as PersonCard5;
    } else {
      cards.push({ platform: platform as never, uid, personId: uid, updatedAt: now, impression: text, impressionSource: 'model', impressionAt: now, evidence: 0, confidence: 0.4 } as PersonCard5);
    }
    await mkdir(this.root, { recursive: true });
    await writeFile(this.cards5File, JSON.stringify({ cards }, null, 2), 'utf8');
    return true;
  }

  async cards5(): Promise<PersonCard5[]> {
    try {
      const raw = JSON.parse(await readFile(this.cards5File, 'utf8')) as { cards?: PersonCard5[] };
      return Array.isArray(raw.cards) ? raw.cards : [];
    } catch {
      return [];
    }
  }

  /**
   * 五维卡：只在夜间巩固时汇总。
   * 规则（不调模型）：风格看句子长度与问句比例；情绪看情感词；态度看对 owner 的称呼/感谢；
   * 互动看轮数；可靠性 = 自述与已存记忆吻合比例（这里用“自述类条目占比”近似）。
   */
  async aggregateCards(): Promise<{ updated: number; cards: PersonCard5[] }> {
    const cards = (await this.cards()).filter((c) => c.status !== 'merged');
    const entries = await this.perception(2000);
    // 夜间汇总只更新「五维」，不能把模型自己写的那句印象覆盖掉。
    // 以前这里每张卡都无条件写模板句，35 张卡里 34 张变成同一句「话少、短句…」。
    const previous = await this.cards5();
    const prevBy = new Map(previous.map((p) => [`${p.platform ?? ''}:${String(p.uid ?? p.personId ?? '')}`, p]));
    const now = Date.now();
    const DAY = 86_400_000;
    const out: PersonCard5[] = [];
    for (const c of cards) {
      const mine = entries.filter((e) => e.speakerUid === c.uid && e.platform === c.platform);
      // 时间衰减 + 自述置信度 + 创建者加权：旧的印象会淡，主人的互动权重更高。
      let sumW = 0, sumLen = 0, sumQ = 0, sumPos = 0, sumNeg = 0, sumAtt = 0;
      for (const e of mine) {
        const ageDays = Math.max(0, (now - Number(e.at ?? now)) / DAY);
        const recency = Math.pow(0.5, ageDays / 14);
        const trust = 0.5 + 0.5 * Math.min(1, Math.max(0, Number(e.confidence ?? 0.6)));
        const w = recency * trust * (c.status === 'creator' ? 2 : 1);
        const t = String(e.statement ?? '');
        sumW += w;
        sumLen += w * t.length;
        if (/[?？]|什么|怎么/.test(t)) sumQ += w;
        if (/(喜欢|开心|谢谢|太好了|爱)/.test(t)) sumPos += w;
        if (/(讨厌|烦|累|难过|生气)/.test(t)) sumNeg += w;
        if (/(你|主人|陪我)/.test(t)) sumAtt += w;
      }
      const avgLen = sumW ? sumLen / sumW : 0;
      const style = !sumW ? '资料不足' : avgLen > 28 ? '话多、句子长' : avgLen > 12 ? '句子中等' : '话少、短句';
      const emotion = !sumW ? '中性' : sumPos > sumNeg * 1.15 ? '偏积极' : sumNeg > sumPos * 1.15 ? '偏消极' : '中性';
      const attitudeToOwner = sumW && sumAtt / sumW > 0.3 ? '主动亲近' : '偏被动';
      const interaction = sumW >= 8 ? '高频' : sumW >= 2.5 ? '中频' : '低频';
      const reliability = Math.round((sumQ / Math.max(1, sumW)) * 100) / 100;
      const confidence = Math.round((1 - Math.pow(0.5, sumW / 6)) * (mine.length ? 1 : 0.3) * 100) / 100;
      const key = `${c.platform}:${String(c.uid ?? '')}`;
      const old = prevBy.get(key);
      const oldImpression = String(old?.impression ?? '').trim();
      const oldIsTemplate = !oldImpression || /（近因加权，旧印象会淡）$/.test(oldImpression);
      const keepModel = Boolean(oldImpression) && (old?.impressionSource === 'model' || !oldIsTemplate);
      const template = sumW
        ? `${style}，最近${emotion}，${attitudeToOwner}；互动${interaction}（近因加权，旧印象会淡）`
        : '还没怎么聊开，先按普通网友对待。';
      out.push({
        personId: c.personId,
        uid: c.uid,
        platform: c.platform,
        updatedAt: now,
        style,
        emotion,
        attitudeToOwner,
        interaction,
        reliability,
        evidence: mine.length,
        confidence: Math.max(0, Math.min(0.95, confidence || (c.interactionCount > 0 ? 0.35 : 0.1))),
        impression: keepModel ? oldImpression : template,
        impressionSource: keepModel ? 'model' : 'template',
        impressionAt: keepModel ? Number(old?.impressionAt ?? old?.updatedAt ?? now) : now,
      });
    }
    // cards5 里已有、但 cards.json 找不到对应卡的对象不能凭空丢（之前 35 张 cards / 33 张 cards5 的缺口就是这样来的）。
    for (const p of previous) {
      if (!out.some((o) => o.platform === p.platform && String(o.uid ?? '') === String(p.uid ?? ''))) out.push({ ...p, updatedAt: now });
    }
    await mkdir(this.root, { recursive: true });
    await writeFile(this.cards5File, JSON.stringify({ cards: out }, null, 2), 'utf8');
    return { updated: out.length, cards: out };
  }


  static prefsFrom(texts: string[]): string[] {
    const stop = new Set(['我', '你', '的', '了', '是', '在', '有', '和', '就', '不', '也', '都', '很', '喜欢', '讨厌', '吃', '叫']);
    const count = new Map<string, number>();
    for (const t of texts) {
      for (const w of tokenize(t)) {
        if (w.length < 2 || stop.has(w)) continue;
        count.set(w, (count.get(w) ?? 0) + 1);
      }
    }
    return [...count.entries()]
      .filter(([, n]) => n >= 1)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([w]) => w);
  }
}

/* ---------------- 六信号身份验证 ---------------- */

export interface SixSignalInput {
  platform: string;
  uid: string;
  nickname?: string;
  claimedUid?: string;
  claimedName?: string;
  behaviorScore?: number;
  historyFacts?: number;
  thirdPartyVerified?: boolean;
  claimConsistent?: boolean;
  modelAssist?: boolean;
}

export interface SixSignalResult {
  score: number;
  band: 'high' | 'medium' | 'low';
  signals: Array<{ name: string; weight: number; hit: boolean; detail: string }>;
  reasons: string[];
}

/**
 * 六信号（权重合计 1.0）：
 * 平台 UID 0.30 / 行为指纹 0.15 / 历史事实 0.15 / 第三方佐证 0.15 / 声明一致性 0.15 / 模型辅助 0.10
 * 高 ≥0.75 / 中 ≥0.45 / 低 <0.45
 */
export function scoreSixSignals(input: SixSignalInput): SixSignalResult {
  const signals: SixSignalResult['signals'] = [];
  const add = (name: string, weight: number, hit: boolean, detail: string) => signals.push({ name, weight, hit, detail });
  add('平台UID', 0.3, Boolean(input.uid && input.claimedUid && input.uid === input.claimedUid), input.uid && input.claimedUid ? (input.uid === input.claimedUid ? '一致' : '不一致') : '缺失');
  add('行为指纹', 0.15, Number(input.behaviorScore ?? 0) >= 0.6, `相似度 ${Number(input.behaviorScore ?? 0).toFixed(2)}`);
  add('历史事实', 0.15, Number(input.historyFacts ?? 0) >= 2, `命中 ${Number(input.historyFacts ?? 0)} 条`);
  add('第三方佐证', 0.15, Boolean(input.thirdPartyVerified), input.thirdPartyVerified ? '其他平台已核验' : '无');
  add('声明一致性', 0.15, Boolean(input.claimConsistent), input.claimConsistent ? '与本轮/历史自称一致' : '不一致或首次自称');
  add('模型辅助', 0.1, Boolean(input.modelAssist), input.modelAssist ? '模型判定像本人' : '未启用');
  const score = signals.reduce((a, s) => a + (s.hit ? s.weight : 0), 0);
  const band = score >= 0.75 ? 'high' : score >= 0.45 ? 'medium' : 'low';
  return { score: Math.round(score * 1000) / 1000, band, signals, reasons: signals.filter((s) => s.hit).map((s) => `${s.name}(${s.weight})`) };
}
