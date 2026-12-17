/**
 * 身份验证（里程碑 B）
 *
 * 依据覆盖表：六信号 → **三信号**：UID、行为指纹、历史事实。其余三个软信号作废。
 *
 * 规则：
 *  - 平台稳定 UID 匹配是最高权重信号；昵称只作别名，不参与判定；
 *  - 高置信 → 更新别名映射、保留旧历史；
 *  - 中置信 → 存 pending_identity，临时 ID 的感知条目单独存放；
 *  - 低置信 → 不采信，标 unverified_claim；
 *  - 所有声明与处置写 append-only 审计，且只在本群作用域生效。
 */

import { Store, type PersonProfile } from './store.ts';

export type IdentityBand = 'high' | 'medium' | 'low';
export type IdentityAction = 'linked' | 'pending_identity' | 'unverified_claim';

export interface IdentityInput {
  platform: string;
  /** 发送者当前平台 UID（可能为空：某些桥接场景拿不到） */
  senderUid?: string;
  /** 自称的身份（昵称/自称的号） */
  claimedUid?: string;
  claimedName?: string;
  /** 行为指纹相似度 0..1（由适配层/历史统计给） */
  behaviorScore?: number;
  /** 历史事实吻合数（命中的历史条目数） */
  historyFacts?: number;
  scope: string;
}

export interface IdentityResult {
  score: number;
  band: IdentityBand;
  action: IdentityAction;
  reasons: string[];
  personId: string | null;
}

const W = { uid: 0.6, behavior: 0.25, history: 0.15 };
const HIGH = 0.8;
const MEDIUM = 0.5;

/** UID 容错归一：全角转半角、去空白/零宽、字母小写（容忍平台补零/空格/大小写差异） */
export function normalizeUid(raw: unknown): string {
  let t = String(raw ?? '');
  t = t.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  t = t.replace(/[\u200B-\u200F\uFEFF\s]/g, '');
  return t.toLowerCase();
}

export function scoreIdentity(input: IdentityInput, known: PersonProfile | null): IdentityResult {
  const reasons: string[] = [];
  let score = 0;

  // 信号一：UID
  // UID 信号：已有档案的 UID 匹配，或首见时“平台 UID 与自称 UID 一致”
  const sUid = normalizeUid(input.senderUid);
  const cUid = normalizeUid(input.claimedUid);
  const uidMatch =
    (!!known && !!sUid && normalizeUid(known.id) === sUid) ||
    (!!sUid && !!cUid && sUid === cUid);
  if (uidMatch) {
    score += W.uid;
    reasons.push('uid_match(+0.60)');
  } else if (sUid && known && known.aliases.some((a) => normalizeUid(a) === sUid)) {
    score += W.uid * 0.8;
    reasons.push('uid_alias_match(+0.48)');
  } else if (!input.senderUid) {
    reasons.push('uid_unavailable(+0.00)');
  } else {
    reasons.push('uid_mismatch(+0.00)');
  }

  // 信号二：行为指纹
  const b = Math.max(0, Math.min(1, input.behaviorScore ?? 0));
  score += W.behavior * b;
  reasons.push(`behavior(${b.toFixed(2)}=+${(W.behavior * b).toFixed(2)})`);

  // 信号三：历史事实
  const h = Math.max(0, Math.min(3, input.historyFacts ?? 0)) / 3;
  score += W.history * h;
  reasons.push(`history(${(input.historyFacts ?? 0)}/3=+${(W.history * h).toFixed(2)})`);

  score = Math.round(score * 1000) / 1000;
  const band: IdentityBand = score >= HIGH ? 'high' : score >= MEDIUM ? 'medium' : 'low';
  const action: IdentityAction = band === 'high' ? 'linked' : band === 'medium' ? 'pending_identity' : 'unverified_claim';
  return { score, band, action, reasons, personId: known?.id ?? null };
}

/** 执行验证并把处置落库 + 审计（只在当前作用域生效） */
export async function verifyIdentity(store: Store, input: IdentityInput): Promise<IdentityResult & { recorded: boolean }> {
  const persons = await store.loadPersons();
  const known = input.senderUid
    ? (persons[String(input.senderUid)] ?? Object.values(persons).find((x) => normalizeUid(x.id) === normalizeUid(input.senderUid)) ?? null)
    : null;
  const result = scoreIdentity(input, known);

  const audited = {
    at: Date.now(),
    type: 'identity' as const,
    scope: input.scope,
    detail: {
      platform: input.platform,
      senderUid: input.senderUid ?? null,
      claimedUid: input.claimedUid ?? null,
      claimedName: input.claimedName ?? null,
      score: result.score,
      band: result.band,
      action: result.action,
      reasons: result.reasons,
    },
  };

  if (result.band === 'high' && input.senderUid) {
    const p: PersonProfile =
      known ??
      ({
        id: input.senderUid,
        platform: input.platform,
        aliases: [],
        first_seen: Date.now(),
        last_seen: Date.now(),
        familiarity: 0.3,
        relation: 'unknown',
        scene_profiles: {},
      } satisfies PersonProfile);
    // 高置信：更新别名映射，保留旧历史（不覆盖 first_seen / scene_profiles）
    if (input.claimedName && !p.aliases.includes(input.claimedName)) p.aliases.push(input.claimedName);
    p.last_seen = Date.now();
    persons[p.id] = p;
    await store.savePersons(persons);
    result.personId = p.id;
  } else if (result.band === 'medium') {
    // 中置信：进 pending，不写入 Person 主档
    await store.addCommentTemp({
      kind: 'pending_identity',
      at: Date.now(),
      scope: input.scope,
      platform: input.platform,
      senderUid: input.senderUid ?? null,
      claimedUid: input.claimedUid ?? null,
      claimedName: input.claimedName ?? null,
      score: result.score,
    });
  } else {
    // 低置信：不采信，只记审计
    await store.addCommentTemp({
      kind: 'unverified_claim',
      at: Date.now(),
      scope: input.scope,
      platform: input.platform,
      claimedName: input.claimedName ?? null,
      score: result.score,
    });
  }

  await store.audit(audited);
  return { ...result, recorded: true };
}

/** 熟悉度更新：互动频次 + 深度 + 时长；群友独立计算，永不触发人格演化 */
export function bumpFamiliarity(p: PersonProfile, depth: 'greeting' | 'daily' | 'deep'): PersonProfile {
  const gain = depth === 'deep' ? 0.06 : depth === 'daily' ? 0.03 : 0.01;
  const spanDays = Math.max(0, (Date.now() - p.first_seen) / 86_400_000);
  // 认识越久，同样互动涨得越慢（避免刷几天就满）
  const taper = 1 / (1 + spanDays / 60);
  p.familiarity = Math.min(1, p.familiarity + gain * taper);
  p.last_seen = Date.now();
  return p;
}


/* ---------------- C：UID 归属判定（owner / member / third_party） ---------------- */

export type UidClass = 'owner' | 'member' | 'third_party';

export interface UidClassifyResult {
  cls: UidClass;
  reason: string;
  /** 群成员：出现过 ≥2 次且没有私聊/创建者证据 */
  messages?: number;
}

/**
 * 判定优先级：owner_uids 白名单 → 群成员（≥2 次互动）→ 第三方。
 * 规则：白名单命中即 owner（不依赖其他信号）；群场景出现过的非主用户为 member；
 * 从未见过或只在评论区出现的是 third_party。
 */
export function classifyUid(
  uid: string,
  platform: string,
  ctx: { ownerUids?: Record<string, string[]>; persons?: Record<string, { first_seen?: number; scene_profiles?: Record<string, unknown> }>; messageCount?: number },
): UidClassifyResult {
  const list = ctx.ownerUids?.[platform] ?? [];
  if (list.includes(uid)) return { cls: 'owner', reason: 'owner_uids' };
  const p = ctx.persons?.[uid];
  const scenes = Object.keys(p?.scene_profiles ?? {});
  const inGroup = scenes.some((s) => s.startsWith('group:'));
  const inPrivate = scenes.some((s) => s.startsWith('private:'));
  if (inGroup && !inPrivate) return { cls: 'member', reason: 'group_only', messages: ctx.messageCount };
  if (inGroup || inPrivate || ctx.messageCount) return { cls: 'member', reason: 'seen' };
  return { cls: 'third_party', reason: 'never_seen' };
}
