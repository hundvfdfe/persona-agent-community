/**
 * 主动加好友（P4）：默认关闭 + 白名单制 + 严格限制。
 *
 * 设计取舍：
 *  - 默认关（friend.autoAdd=false）：平台对「主动加好友」有风控，没开就一个字都不生成；
 *  - 白名单制：runtime/friend-whitelist.json 里的账号才可能被加，名单外一律拒绝（不猜、不试探）；
 *  - 只加有互动历史的人：身份卡互动轮数 ≥ friend.minGroupRounds，或创建者在白名单条目里
 *    留下过真实提及（evidence）；两条都没有就报 not_enough_interaction；
 *  - 理由必须落地（grounding）：reason 里的「最近一次聊的是 Y」只能来自感知条目原文
 *    或创建者留下的原话，取不到就不生成（no_grounding），绝不编造话题；
 *  - 每日上限 / 同一人冷却 / 连续被拒自动关闭：连续被拒达到 friend.rejectLimit 次，
 *    直接把 friend.autoAdd 写回 false 并记审计，等人来重新打开；
 *  - 审批后才尝试真正执行：适配层没有「主动加好友」能力时明确返回 supported:false + 原因，
 *    并把这次尝试写进 runtime/friend-sends.jsonl，绝不假装加上了。
 *
 * 额度口径：friend.dailyCap 统计「今天生成过、且没被拒」的提议（pending/approved/later）；
 * 被拒的提议不占当天额度，否则 rejectLimit=3 与 dailyCap=2 会互相打死，永远凑不出 3 连拒。
 */

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SettingsStore, FIELDS } from './settings.ts';
import { PersonBook, platformLabel, type CardPlatform } from './persons.ts';

export interface FriendWhitelistEntry {
  platform: string;
  accountId: string;
  note?: string;
  /** 创建者留下的原话（真实提及依据）；只有交互轮数不够时才用得上 */
  evidence?: string;
  addedAt: number;
}

export type FriendRequestStatus = 'pending' | 'approved' | 'rejected' | 'later';

export interface FriendSendResult {
  supported: boolean;
  reason: string;
  detail: string;
  at: number;
}

export interface FriendRequest {
  id: string;
  platform: string;
  accountId: string;
  displayName: string;
  /** 自然语言理由：必须包含真实依据原文 */
  reason: string;
  /** 依据原文条目（感知条目 / 创建者提及） */
  evidence: string[];
  /** 依据来源：互动历史 or 创建者提及 */
  basisKind: 'interaction' | 'creator_mention';
  status: FriendRequestStatus;
  createdAt: number;
  decidedAt?: number;
  /** 该人连续被拒次数（拒一次 +1，同意/稍后不累加，同意会清零） */
  consecutiveRejects: number;
  rejectNote?: string;
  risk: string;
  sendResult?: FriendSendResult;
}

export interface FriendConfig {
  autoAdd: boolean;
  dailyCap: number;
  cooldownDays: number;
  rejectLimit: number;
  minGroupRounds: number;
}

/** 平台「主动加好友」能力现状（诚实表：没有能力就是没有） */
export interface AddFriendCapability {
  platform: string;
  supported: boolean;
  reason: string;
  detail: string;
}

export const ADD_FRIEND_CAPABILITY: Record<string, AddFriendCapability> = {
  platform3: {
    platform: 'platform3',
    supported: false,
    reason: 'platform3bridge11_no_add_friend_action',
    detail:
      '对接协议 只有 set_friend_add_request（处理别人发来的加好友申请），没有「主动加好友」标准动作；平台3桥 亦无该扩展。要做请手动在 平台3 里加。',
  },
  platform4: {
    platform: 'platform4',
    supported: false,
    reason: 'platform4_bridge_has_no_add_friend',
    detail:
      '平台4走的是本地桥（platform4-local-bridge.py），桥只暴露收发消息（/sessions、/messages、/send、/send_image），没有加好友接口，所以这里只记录申请、不能代为添加。需要加好友请在平台4客户端手动操作。',
  },
  platform1: {
    platform: 'platform1',
    supported: false,
    reason: 'adapter_has_no_add_friend',
    detail: '平台1桥只做私信收发（收件箱轮询 + 私信发送），没有加好友动作。需要加好友请在平台1里手动操作。',
  },
  platform2: {
    platform: 'platform2',
    supported: false,
    reason: 'adapter_has_no_add_friend',
    detail: '平台2适配层只做私信（web_im send_msg / get_sessions）与推荐流，没有加好友动作。需要加关注/好友请在 平台2客户端手动操作。',
  },
};

/** 给 UI/日志用的一句人话：为什么这个平台加不了好友 + 用户该怎么做 */
export function addFriendBlockedText(platform: string): string {
  const c = addFriendCapability(platform);
  return `${c.platform || '未知平台'}：暂不支持自动加好友（${c.reason}）。${c.detail}`;
}

export function addFriendCapability(platform: string): AddFriendCapability {
  return (
    ADD_FRIEND_CAPABILITY[String(platform ?? '').toLowerCase()] ?? {
      platform: String(platform ?? ''),
      supported: false,
      reason: 'unknown_platform',
      detail: '未知平台，适配层没有主动加好友能力。',
    }
  );
}

const RISK_NOTE = '有平台风控风险，建议小号测试；平台无主动加好友 API 时会明确返回不支持，不会假装成功。';

function fieldDefault(key: string): unknown {
  return FIELDS.find((f) => f.key === key)?.default;
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function dayKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export class FriendReqBook {
  readonly memoryRoot: string;
  readonly runtimeDir: string;
  readonly auditDir: string;
  private whitelistFile: string;
  private requestsFile: string;
  private sendsFile: string;
  private settings: SettingsStore;
  private persons: PersonBook;

  constructor(memoryRoot: string) {
    this.memoryRoot = memoryRoot;
    this.runtimeDir = join(memoryRoot, 'runtime');
    this.auditDir = join(memoryRoot, 'audit');
    this.whitelistFile = join(this.runtimeDir, 'friend-whitelist.json');
    this.requestsFile = join(this.runtimeDir, 'friend-requests.json');
    this.sendsFile = join(this.runtimeDir, 'friend-sends.jsonl');
    this.settings = new SettingsStore(memoryRoot);
    this.persons = new PersonBook(memoryRoot);
  }

  /* ---------------- 配置（全部走 settings，可在控制台调） ---------------- */

  async config(): Promise<FriendConfig> {
    const cur = await this.settings.load();
    const v = (k: string) => (cur.values[k] === undefined ? fieldDefault(k) : cur.values[k]);
    return {
      autoAdd: Boolean(v('friend.autoAdd')),
      dailyCap: clampInt(v('friend.dailyCap'), 2, 1, 2),
      cooldownDays: clampInt(v('friend.cooldownDays'), 7, 0, 90),
      rejectLimit: clampInt(v('friend.rejectLimit'), 3, 1, 10),
      minGroupRounds: clampInt(v('friend.minGroupRounds'), 5, 1, 100),
    };
  }

  /* ---------------- 白名单 ---------------- */

  async whitelist(): Promise<FriendWhitelistEntry[]> {
    try {
      const raw = JSON.parse(await readFile(this.whitelistFile, 'utf8')) as { entries?: FriendWhitelistEntry[] };
      return Array.isArray(raw.entries) ? raw.entries : [];
    } catch {
      return [];
    }
  }

  private async saveWhitelist(entries: FriendWhitelistEntry[]): Promise<void> {
    await mkdir(this.runtimeDir, { recursive: true });
    await writeFile(this.whitelistFile, JSON.stringify({ entries }, null, 2), 'utf8');
  }

  async addWhitelist(input: { platform?: string; accountId?: string; note?: string; evidence?: string }): Promise<{ ok: boolean; error?: string; entries?: FriendWhitelistEntry[] }> {
    const platform = String(input.platform ?? '').trim().toLowerCase();
    const accountId = String(input.accountId ?? '').trim();
    if (!platform || !accountId) return { ok: false, error: 'bad_args' };
    if (!['platform3', 'platform4', 'platform1', 'platform2'].includes(platform)) return { ok: false, error: 'unknown_platform' };
    const entries = await this.whitelist();
    if (entries.some((e) => e.platform === platform && e.accountId === accountId)) return { ok: false, error: 'already_exists' };
    const entry: FriendWhitelistEntry = {
      platform,
      accountId,
      note: String(input.note ?? '').trim() || undefined,
      evidence: String(input.evidence ?? '').trim() || undefined,
      addedAt: Date.now(),
    };
    entries.push(entry);
    await this.saveWhitelist(entries);
    return { ok: true, entries };
  }

  async removeWhitelist(platform: string, accountId: string): Promise<{ ok: boolean; error?: string; entries?: FriendWhitelistEntry[] }> {
    const entries = await this.whitelist();
    const next = entries.filter((e) => !(e.platform === String(platform).toLowerCase() && e.accountId === String(accountId)));
    if (next.length === entries.length) return { ok: false, error: 'not_found' };
    await this.saveWhitelist(next);
    return { ok: true, entries: next };
  }

  /* ---------------- 提议卡 ---------------- */

  async requests(): Promise<FriendRequest[]> {
    try {
      const raw = JSON.parse(await readFile(this.requestsFile, 'utf8')) as { requests?: FriendRequest[] };
      return Array.isArray(raw.requests) ? raw.requests : [];
    } catch {
      return [];
    }
  }

  private async saveRequests(requests: FriendRequest[]): Promise<void> {
    await mkdir(this.runtimeDir, { recursive: true });
    await writeFile(this.requestsFile, JSON.stringify({ requests }, null, 2), 'utf8');
  }

  /** 今天已经用掉的额度：生成过且没被拒的提议条数 */
  async todayUsed(now = Date.now()): Promise<number> {
    const today = dayKey(now);
    return (await this.requests()).filter((r) => dayKey(r.createdAt) === today && r.status !== 'rejected').length;
  }

  /** 该人最后一次提议（用于冷却与连拒次数） */
  private lastFor(requests: FriendRequest[], platform: string, accountId: string): FriendRequest | undefined {
    return requests
      .filter((r) => r.platform === platform && r.accountId === accountId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  /**
   * 生成一条加好友提议卡。任一前提不满足就明确报错，不假装。
   * 返回 autoDisabled:true 表示该人已连续被拒到上限，同时已经把 friend.autoAdd 写回 false。
   */
  async propose(
    platform: string,
    accountId: string,
    extraEvidence: string[] = [],
  ): Promise<{ ok: boolean; error?: string; request?: FriendRequest; autoDisabled?: boolean; detail?: string }> {
    const plat = String(platform ?? '').trim().toLowerCase();
    const aid = String(accountId ?? '').trim();
    if (!plat || !aid) return { ok: false, error: 'bad_args' };
    const cfg = await this.config();
    const entries = await this.whitelist();
    const entry = entries.find((e) => e.platform === plat && e.accountId === aid);
    const requests = await this.requests();
    const last = this.lastFor(requests, plat, aid);
    const rejects = last?.consecutiveRejects ?? 0;

    // 1) 总开关
    if (!cfg.autoAdd) return { ok: false, error: 'switch_off', detail: '主动加好友是关的（friend.autoAdd=false），先到设置页打开' };
    // 2) 白名单制
    if (!entry) return { ok: false, error: 'not_in_whitelist', detail: '目标不在 runtime/friend-whitelist.json，名单外一律不加' };
    // 3) 该人连续被拒已到上限：自动关闭总开关
    if (rejects >= cfg.rejectLimit) {
      await this.disableAutoAdd(plat, aid, `consecutive_rejects:${rejects}/${cfg.rejectLimit}`);
      return { ok: false, error: 'auto_disabled', autoDisabled: true, detail: `该人已连续被拒 ${rejects} 次（上限 ${cfg.rejectLimit}），已自动关闭 friend.autoAdd` };
    }
    // 4) 互动历史：轮数够，或创建者留过原话
    const cards = await this.persons.cards();
    const card = cards.find((c) => c.platform === (plat as CardPlatform) && c.uid === aid && c.status !== 'merged');
    if (card?.status === 'creator') return { ok: false, error: 'target_is_creator', detail: '创建者不需要加好友' };
    const interactions = card?.interactionCount ?? 0;
    const mentionQuote = String(entry.evidence ?? '').trim();
    let basisKind: 'interaction' | 'creator_mention' | null = null;
    if (interactions >= cfg.minGroupRounds) basisKind = 'interaction';
    else if (mentionQuote) basisKind = 'creator_mention';
    if (!basisKind) {
      return {
        ok: false,
        error: 'not_enough_interaction',
        detail: `互动 ${interactions} 轮 < ${cfg.minGroupRounds} 轮，白名单里也没有创建者提及记录`,
      };
    }
    // 5) 依据必须落地：只用真实感知条目 / 创建者原话
    const perception = (await this.persons.perception(500)).filter((e) => e.speakerUid === aid && String(e.platform) === plat);
    const lastSay = perception.length ? String(perception[perception.length - 1].statement ?? '').trim() : '';
    const evidence: string[] = [];
    if (basisKind === 'creator_mention' && mentionQuote) evidence.push(mentionQuote);
    if (lastSay) evidence.push(lastSay);
    for (const e of extraEvidence) {
      const s = String(e ?? '').trim();
      if (s && !evidence.includes(s)) evidence.push(s);
    }
    if (!evidence.length) {
      return { ok: false, error: 'no_grounding', detail: '找不到任何真实依据原文（感知条目/创建者提及），不编话题' };
    }
    // 6) 当日上限
    const used = await this.todayUsed();
    if (used >= cfg.dailyCap) return { ok: false, error: 'daily_cap', detail: `今天已用 ${used}/${cfg.dailyCap} 条额度` };
    // 7) 同一人冷却
    if (last && cfg.cooldownDays > 0) {
      const elapsedDays = (Date.now() - last.createdAt) / 86_400_000;
      if (elapsedDays < cfg.cooldownDays) {
        return { ok: false, error: 'cooldown', detail: `距上次提议 ${elapsedDays.toFixed(2)} 天 < 冷却 ${cfg.cooldownDays} 天` };
      }
    }

    const displayName = card?.displayAlias || `${platformLabel(plat)}用户 ${aid.slice(-4)}`;
    const quote = basisKind === 'creator_mention' ? mentionQuote : lastSay || evidence[0];
    const reason =
      basisKind === 'interaction'
        ? `我想加${displayName}为好友，因为我们在群里聊过 ${interactions} 次，最近一次聊的是「${quote.slice(0, 24)}」。`
        : `我想加${displayName}为好友，因为你提到过他：「${quote.slice(0, 24)}」。`;
    const request: FriendRequest = {
      id: `freq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      platform: plat,
      accountId: aid,
      displayName,
      reason,
      evidence: evidence.slice(0, 3),
      basisKind,
      status: 'pending',
      createdAt: Date.now(),
      consecutiveRejects: rejects,
      risk: RISK_NOTE,
    };
    requests.push(request);
    await this.saveRequests(requests);
    await this.audit({ type: 'evolve', scope: 'friend', detail: { action: 'propose', id: request.id, platform: plat, accountId: aid, basisKind, interactions, dailyUsed: used + 1, dailyCap: cfg.dailyCap } });
    return { ok: true, request };
  }

  /**
   * 审批：approve 才尝试真正执行；适配层没能力就明确 supported:false，不假装成功。
   * reject 记原因并累加连拒次数；later 只改状态。
   */
  async decide(
    id: string,
    action: 'approve' | 'reject' | 'later',
    note?: string,
  ): Promise<{
    ok: boolean;
    error?: string;
    request?: FriendRequest;
    supported?: boolean;
    reason?: string;
    detail?: string;
    autoDisabled?: boolean;
    rejectCount?: number;
    rejectLimit?: number;
  }> {
    const requests = await this.requests();
    const r = requests.find((x) => x.id === id);
    if (!r) return { ok: false, error: 'request_not_found' };
    if (r.status === 'approved' || r.status === 'rejected') return { ok: false, error: `already_${r.status}` };
    const cfg = await this.config();
    const now = Date.now();

    if (action === 'approve') {
      const cap = addFriendCapability(r.platform);
      r.status = 'approved';
      r.decidedAt = now;
      r.consecutiveRejects = 0;
      r.sendResult = { supported: cap.supported, reason: cap.reason, detail: cap.detail, at: now };
      await this.saveRequests(requests);
      await this.appendSend({
        at: now,
        id: r.id,
        platform: r.platform,
        accountId: r.accountId,
        action: 'add_friend',
        supported: cap.supported,
        reason: cap.reason,
        detail: cap.detail,
        performed: false,
        response: null,
      });
      await this.audit({ type: 'evolve', scope: 'friend', detail: { action: 'approve', id: r.id, platform: r.platform, accountId: r.accountId, supported: cap.supported, reason: cap.reason } });
      return { ok: true, request: r, supported: cap.supported, reason: cap.reason, detail: cap.detail };
    }

    if (action === 'reject') {
      const prev = Math.max(
        0,
        ...requests.filter((x) => x.platform === r.platform && x.accountId === r.accountId && x.id !== r.id).map((x) => Number(x.consecutiveRejects ?? 0)),
      );
      r.status = 'rejected';
      r.decidedAt = now;
      r.rejectNote = String(note ?? '').trim() || undefined;
      r.consecutiveRejects = prev + 1;
      await this.saveRequests(requests);
      await this.audit({ type: 'evolve', scope: 'friend', detail: { action: 'reject', id: r.id, platform: r.platform, accountId: r.accountId, rejectCount: r.consecutiveRejects, rejectLimit: cfg.rejectLimit, note: r.rejectNote ?? null } });
      const autoDisabled = r.consecutiveRejects >= cfg.rejectLimit;
      if (autoDisabled) await this.disableAutoAdd(r.platform, r.accountId, `consecutive_rejects:${r.consecutiveRejects}/${cfg.rejectLimit}`, r.id);
      return { ok: true, request: r, autoDisabled, rejectCount: r.consecutiveRejects, rejectLimit: cfg.rejectLimit };
    }

    r.status = 'later';
    r.decidedAt = now;
    await this.saveRequests(requests);
    await this.audit({ type: 'evolve', scope: 'friend', detail: { action: 'later', id: r.id, platform: r.platform, accountId: r.accountId } });
    return { ok: true, request: r };
  }

  /* ---------------- 内部：审计 / 尝试记录 / 自动关闭 ---------------- */

  async audit(ev: { type: 'evolve' | 'config'; scope: string; detail: Record<string, unknown> }): Promise<void> {
    try {
      await mkdir(this.auditDir, { recursive: true });
      const at = Date.now();
      await appendFile(join(this.auditDir, `${dayKey(at)}.jsonl`), JSON.stringify({ at, ...ev }) + '\n', 'utf8');
    } catch {
      /* 审计写失败不影响主流程 */
    }
  }

  async appendSend(rec: Record<string, unknown>): Promise<void> {
    try {
      await mkdir(this.runtimeDir, { recursive: true });
      await appendFile(this.sendsFile, JSON.stringify(rec) + '\n', 'utf8');
    } catch {
      /* 记录写失败不影响主流程 */
    }
  }

  async sends(limit = 20): Promise<Array<Record<string, unknown>>> {
    try {
      const raw = await readFile(this.sendsFile, 'utf8');
      return raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-Math.max(1, Math.min(200, limit)))
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return { raw: l };
          }
        })
        .reverse();
    } catch {
      return [];
    }
  }

  /** 连续被拒到上限：把总开关写回 false + 记审计（绝不悄悄停在「开着但其实已经不生成」的状态） */
  private async disableAutoAdd(platform: string, accountId: string, cause: string, requestId?: string): Promise<void> {
    try {
      await this.settings.patch({ 'friend.autoAdd': false });
    } catch {
      /* 配置写失败也要记审计 */
    }
    await this.audit({
      type: 'config',
      scope: 'friend',
      detail: { action: 'auto-disable', field: 'friend.autoAdd', value: false, platform, accountId, cause, requestId: requestId ?? null },
    });
  }
}
