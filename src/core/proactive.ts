/**
 * 主动行为：可重规划队列 + 重评 + 三层开关 + propose_only。
 * 所有阈值来自 settings（proactive.*），不写死。
 *
 * 2026-11-19 修复（审计 §3.4 #14）：
 *  1) `proactive.mode` 的历史默认值 `'act_within_envelope'` 根本不在 `ProactiveConfig['mode']`
 *     里（靠 `as` 强转骗过类型），现在按白名单收敛，未知值一律退到最安全的 `propose_only`。
 *  2) `fail()` 只改内存不落盘 → 重评失败的原因重启即丢；现在统一 await 落盘。
 *  3) `sent` 是死胡同：发出去之后再也没有任何终态，队列只增不减（真机 /api/proactive/state
 *     21 条全是 sent）。新增 `sweep()`：sent 超保留期归档、失败/撤销超保留期也归档。
 */

import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './store.ts';
import { scoreProactive, decide } from './scoring.ts';

export type ProposalState = 'queued' | 'revalidated' | 'sent' | 'withdrawn' | 'expired';

export interface Proposal {
  id: string;
  trigger: 'drive' | 'time' | 'content' | 'manual';
  reason: string;
  /** 至少一条引用（L0 指针 / 视频 BV / 会话 id），否则拒收 */
  citations: string[];
  planAt: number;
  score: number;
  state: ProposalState;
  rechecks: number;
  platform: string;
  sessionId: string;
  type: string;
  text: string;
  createdAt: number;
  lastRecheckAt?: number;
  why?: string;
  /** 软参考超额等情况下的说明（revalidate 里会写） */
  note?: string;
  /** 实际发出时间（markSent 写）；sweep 用它判断保留期 */
  sentAt?: number;
  /** 用户回没回：yes 之后不再计入「已发未回」，也不再被 no_reply_timeout 归档 */
  repliedAt?: number;
}

export interface ProactiveConfig {
  /** queued 到点后必须重评，超过这个窗口未处理 → expired/withdraw */
  revalidateWindowMin: number;
  dailyCap: number;
  quietHours: string;
  threshold: number;
  mode: 'propose_only' | 'auto';
  downgradeAfterNoReply: number;
  downgradeFactor: number;
}

export function configFrom(values: Record<string, unknown>): ProactiveConfig {
  // 审计 §3.4 #14：默认值 'act_within_envelope' 不在 mode 的联合类型里，靠 `as` 强转骗过
  // 编译器；未知值一律退到最保守的 propose_only（只提议、不擅自发言）。
  const rawMode = String(values['proactive.mode'] ?? 'propose_only').trim();
  return {
    revalidateWindowMin: Number(values['proactive.revalidateWindowMin'] ?? 15),
    dailyCap: Number(values['proactive.dailyCap'] ?? 3),
    quietHours: String(values['proactive.quietHours'] ?? '22:00-06:00'),
    threshold: Number(values['proactive.scoreThreshold'] ?? 0.35),
    mode: rawMode === 'auto' ? 'auto' : 'propose_only',
    downgradeAfterNoReply: Number(values['proactive.downgradeAfterNoReply'] ?? 3),
    downgradeFactor: Number(values['proactive.downgradeFactor'] ?? 0.5),
  };
}

export function inQuietHours(quiet: string, now = Date.now()): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(quiet.trim());
  if (!m) return false;
  const toMin = (h: number, mi: number) => h * 60 + mi;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const s = toMin(Number(m[1]), Number(m[2]));
  const e = toMin(Number(m[3]), Number(m[4]));
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e;
}

export class ProactiveQueue {
  private file: string;
  private items: Proposal[] = [];
  /** 已收尾的条目（sent/withdrawn/expired 的旧记录），只留最近 ARCHIVE_CAP 条供审计回看 */
  private archive: Proposal[] = [];
  private seq = 0;
  private static readonly ARCHIVE_CAP = 200;

  constructor(runtimeDir: string) {
    this.file = join(runtimeDir, 'proactive-queue.json');
  }

  async load(): Promise<Proposal[]> {
    const res = await readJsonSafe<{ seq?: number; items?: Proposal[]; archive?: Proposal[] } | null>(
      this.file,
      () => null,
      {
        // 队列坏档：备份留证后按空队列起，别让整个主动行为模块起不来
        onCorrupt: ({ corruptPath }) => process.stderr.write(`[proactive] 队列文件损坏，已备份到 ${corruptPath}\n`),
      },
    );
    if (!res.data || typeof res.data !== 'object') {
      this.items = [];
      this.archive = [];
      this.seq = 0;
      return this.items;
    }
    this.items = Array.isArray(res.data.items) ? res.data.items : [];
    this.archive = Array.isArray(res.data.archive) ? res.data.archive : [];
    this.seq = Number(res.data.seq ?? this.items.length) || this.items.length;
    return this.items;
  }

  async save(): Promise<void> {
    await writeJsonAtomic(this.file, { seq: this.seq, items: this.items, archive: this.archive.slice(-ProactiveQueue.ARCHIVE_CAP) });
  }

  /**
   * 终态回收（审计 §3.4 #14）：`sent` 从来不是终态，旧实现发出去之后条目就永远停在 sent，
   * 真机 /api/proactive/state 21 条全卡在这里。现在：
   *  - sent 超过 noReplyWindowMs 且没人回（无 repliedAt）→ expired(no_reply_timeout)；
   *  - sent / withdrawn / expired 超过 retainMs → 移出活动队列进 archive（留证，不再参与计数与展示）；
   * 返回 { closed, archived }，由频道 idleLoop 或启动补偿定期调用。
   */
  async sweep(
    now = Date.now(),
    opts: { noReplyWindowMs?: number; retainMs?: number } = {},
  ): Promise<{ closed: number; archived: number }> {
    const noReplyWindowMs = Math.max(60_000, Number(opts.noReplyWindowMs ?? 24 * 3_600_000));
    const retainMs = Math.max(noReplyWindowMs, Number(opts.retainMs ?? 7 * 86_400_000));
    let closed = 0;
    let archived = 0;
    const keep: Proposal[] = [];
    for (const p of this.items) {
      const sentAt = Number(p.sentAt ?? (p.state === 'sent' ? p.lastRecheckAt : 0) ?? 0);
      if (p.state === 'sent' && !p.repliedAt && sentAt > 0 && now - sentAt > noReplyWindowMs) {
        p.state = 'expired';
        p.why = 'no_reply_timeout';
        closed++;
      }
      const settleAt = Number(p.sentAt ?? p.lastRecheckAt ?? p.createdAt ?? 0);
      const terminal = p.state === 'sent' || p.state === 'withdrawn' || p.state === 'expired';
      if (terminal && settleAt > 0 && now - settleAt > retainMs) {
        this.archive.push(p);
        archived++;
        continue;
      }
      keep.push(p);
    }
    if (closed || archived) {
      this.items = keep;
      this.archive = this.archive.slice(-ProactiveQueue.ARCHIVE_CAP);
      await this.save();
    }
    return { closed, archived };
  }

  /** 已归档（收尾）的条目，供 UI/审计回看 */
  archived(): Proposal[] {
    return [...this.archive].reverse();
  }

  /** 用户回了话：把最近的 sent 条目标记为已回，避免被 no_reply_timeout 误伤 */
  async markReplied(now = Date.now()): Promise<number> {
    let n = 0;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const p = this.items[i];
      if (p.state === 'sent' && !p.repliedAt) {
        p.repliedAt = now;
        n++;
        break; // 一次回复只结一条（最近发出的那条）
      }
    }
    if (n) await this.save();
    return n;
  }

  /** 入队：无 citation 直接拒收 */
  async enqueue(input: Omit<Proposal, 'id' | 'state' | 'rechecks' | 'createdAt' | 'score'> & { score?: number }): Promise<{ ok: boolean; id?: string; error?: string }> {
    if (!input.citations?.length) return { ok: false, error: 'missing_citation' };
    if (!input.text?.trim() && !input.reason?.trim()) return { ok: false, error: 'empty_proposal' };
    const id = `p-${Date.now().toString(36)}-${++this.seq}`;
    const p: Proposal = {
      ...input,
      id,
      state: 'queued',
      rechecks: 0,
      createdAt: Date.now(),
      score: input.score ?? 0,
    };
    this.items.push(p);
    await this.save();
    return { ok: true, id };
  }

  list(): Proposal[] {
    return [...this.items].reverse();
  }

  get(id: string): Proposal | undefined {
    return this.items.find((x) => x.id === id);
  }

  /** 启动补偿：过期（超过重评窗口）的排队项 withdraw，不补发 */
  async compensate(now = Date.now(), cfg?: { revalidateWindowMin: number }): Promise<number> {
    const win = (cfg?.revalidateWindowMin ?? 15) * 60_000;
    let n = 0;
    for (const p of this.items) {
      if ((p.state === 'queued' || p.state === 'revalidated') && now - p.planAt > win) {
        p.state = 'withdrawn';
        p.why = 'expired_on_startup';
        n++;
      }
    }
    if (n) await this.save();
    return n;
  }

  /**
   * 发送前重评（到点≠授权）：静默时段/每日上限/降频/阈值/开关，全过才允许。
   * sentToday / noReplyStreak / canSendBySwitch 由调用方注入。
   */
  async revalidate(
    id: string,
    ctx: { now: number; sentToday: number; noReplyStreak: number; switchesOn: boolean; cfg: ProactiveConfig },
  ): Promise<{ ok: boolean; state: ProposalState; why?: string; score: number }> {
    const p = this.get(id);
    if (!p) return { ok: false, state: 'withdrawn', why: 'not_found', score: 0 };
    p.rechecks++;
    p.lastRecheckAt = ctx.now;
    p.state = 'revalidated';
    const { cfg } = ctx;
    // 先看授权：开关关时不该报“静默”这种误导性原因
    if (!ctx.switchesOn) return this.fail(p, 'switch_off');
    if (inQuietHours(cfg.quietHours, ctx.now)) return this.fail(p, 'quiet_hours');
    // 每日上限是硬约束：设置里的「主动私聊每日上限」改成多少，行为当天就卡在多少，
    // 不再只是“超过后降频”。“此刻”页的主动私聊 x/上限读同一个配置，数字不会和行为脱节。
    if (cfg.dailyCap > 0 && ctx.sentToday >= cfg.dailyCap) return this.fail(p, 'daily_cap');
    let score = p.score;
    if (ctx.noReplyStreak >= cfg.downgradeAfterNoReply) score *= Math.max(0.1, cfg.downgradeFactor);
    // 与自动主动共用同一套评分（outreachScore 已在提案时算好），这里只做阈值判定 + 降频，
    // 不再经过 scoreProactive 的二次乘数——旧口径会把 0.7 的创建者提案压到 0.34 永远发不出去。
    if (score < cfg.threshold) return this.fail(p, 'below_threshold');
    await this.save();
    return { ok: true, state: 'revalidated', score, why: 'revalidated' };
  }

  private async fail(p: Proposal, why: string): Promise<{ ok: boolean; state: ProposalState; why: string; score: number }> {
    p.state = 'withdrawn';
    p.why = why;
    // 审计 §3.4 #14：旧实现只改内存不落盘，失败原因重启即丢、UI 也看不到
    await this.save();
    return { ok: false, state: 'withdrawn', why, score: 0 };
  }

  /**
   * 3.12 重规划：不是所有“没过”都该永久撤销。
   *  - quiet_hours / daily_cap / 降频后低于阈值 → 改期重排（保留引用与理由），到点再重评；
   *  - switch_off / 没有 citation → 撤销（用户明确说不 / 无依据）。
   */
  async replan(
    id: string,
    why: string,
    cfg: ProactiveConfig,
    now = Date.now(),
  ): Promise<{ replanned: boolean; planAt?: number; reason?: string }> {
    const p = this.get(id);
    if (!p) return { replanned: false, reason: 'not_found' };
    const nextQuietEnd = (): number => {
      const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(cfg.quietHours.trim());
      if (!m) return now + 60 * 60_000;
      const d = new Date(now);
      const endMin = Number(m[3]) * 60 + Number(m[4]);
      const target = new Date(d);
      target.setHours(Math.floor(endMin / 60), endMin % 60, 30, 0);
      if (target.getTime() <= now) target.setDate(target.getDate() + 1);
      return target.getTime();
    };
    if (why === 'switch_off' || why === 'missing_citation') {
      p.state = 'withdrawn';
      p.why = why;
      await this.save();
      return { replanned: false, reason: why };
    }
    let planAt = now + 60 * 60_000;
    if (why === 'quiet_hours') planAt = nextQuietEnd();
    else if (why === 'daily_cap') {
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      planAt = d.getTime();
    } else if (why === 'below_threshold') {
      // 降频：不丢弃，隔 6 小时再看一次；连续两次不过才撤销
      p.rechecks++;
      if (p.rechecks >= 4) {
        p.state = 'withdrawn';
        p.why = 'below_threshold_after_replans';
        await this.save();
        return { replanned: false, reason: 'gave_up_after_replans' };
      }
      planAt = now + 6 * 60 * 60_000;
    }
    p.state = 'queued';
    p.why = `replanned:${why}`;
    p.planAt = planAt;
    await this.save();
    return { replanned: true, planAt, reason: why };
  }

  /** 3.12 citation 展示：把指针翻译成人能看懂的来源 */
  citationsOf(id: string): Array<{ raw: string; kind: string; label: string }> {
    const p = this.get(id);
    if (!p) return [];
    return (p.citations ?? []).map((raw) => {
      if (/^platform2:BV/i.test(raw)) return { raw, kind: 'video', label: `平台2视频 ${raw.slice(5)}` };
      if (/^https?:\/\//i.test(raw)) return { raw, kind: 'url', label: raw.slice(0, 60) };
      if (/\.jsonl#\d+$/.test(raw)) return { raw, kind: 'l0', label: `原始对话 ${raw}` };
      if (/^[a-z]+:/i.test(raw)) return { raw, kind: 'trace', label: `追溯 ${raw}` };
      return { raw, kind: 'memory', label: `记忆条目 ${raw.slice(0, 18)}` };
    });
  }

  async markSent(id: string): Promise<void> {
    const p = this.get(id);
    if (!p) return;
    p.state = 'sent';
    p.why = 'sent';
    // 日上限的计数读的就是 lastRecheckAt：不在这里写，自动模式发出去的永远不计入（dailyCap 形同失效）
    p.lastRecheckAt = Date.now();
    p.sentAt = p.lastRecheckAt;
    await this.save();
  }

  /** 确定性优先：多个候选里选一个 */
  pick(idList: string[]): { chosen: string | null; mode: string } {
    const cands = idList
      .map((id) => this.get(id))
      .filter((x): x is Proposal => !!x)
      .map((x) => ({ id: x.id, score: x.score }));
    const d = decide(cands);
    return { chosen: d.chosen, mode: d.mode };
  }
}
