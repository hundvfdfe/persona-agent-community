import * as nodeFs from 'node:fs';
/**
 * 看眼色（主动聊天的情绪状态机，借鉴 bigfish 思路自行重写，不打包其代码）。
 *
 * - ignored：主动发出后用户没接 → +1
 * - sulk：连续 2 次没接 → 堵着（注入事实「你说了X，他没接」）
 * - relief：堵着期间被接住 → 30 分钟后恢复
 * - fade：3 小时没露面 → 气淡掉，不翻旧账
 * - grudge：被冒犯之后的**情绪长尾**（默认 6 小时）——不是锁，是"还没缓过来"，
 *   影响回复的延迟/长度/语气，并写进 [心里话]；到期自动消气。
 * - 单独存 said/ 与 self/：注入按时间衰减（12h 内原话、12–48h 统计、48h 以上不注入）
 *
 * 2026-11 重构要点（修的都是"看起来有、其实空转"的坑）：
 *  1) sulk 的判定原来带 `!blockedUntilReply`，但每次发送都会立刻置 blocked=true，
 *     所以「连发两条没人接 → 赌气」这一段**永远进不去**；现在只看 streak。
 *  2) 48h 社交疲劳静默原来几乎不可达（clearLocks 把 fatigue 清零，而每次发送都上锁）；
 *     现在 clearLocks 不再抹掉疲劳，只解除锁与静默，让疲劳真的能累积到阈值。
 *  3) self[]（第一人称自我叙述）原来只写不读；现在会挑最近一条拼进注入。
 *  4) 补上被漏掉的 existsSync 导入（老数据迁移此前每启动都抛 ReferenceError 被吞掉）。
 *
 * 2026-11-19 重构（审计 §3.4 #3 / #4 / #21）：
 *  5) **按会话者隔离**：原来 PAD/赌气/驱力是进程级单例，多平台多人共用一个「她」——
 *     群里某人把她惹了，私聊的另一个人也吃到冷脸。现在状态落 `runtime/mood/<hash(uid)>.json`，
 *     uid 用「平台:用户id」，创建者统一归一成 `owner`。旧函数名保留，默认 uid='owner' 兼容。
 *  6) **原子写**：save() 走 store.ts 的 writeJsonAtomic（tmp → fsync → rename），断电不留半截。
 *  7) **不再伪造「已回」**：settleIgnored 原来把 `item.replied = true` 当"已结算"标记，
 *     于是「她说过、对方没接」这个事实在注入时被抹掉。现在用独立的 `settledAt`，
 *     `replied` 只在对方真的回话时置位。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendAuditEvent, readJsonSafe, writeJsonAtomic } from './store.ts';

export interface MoodState {
  ignored: number;
  /** 连续没接次数（任意一次回应清零） */
  streak: number;
  sulkUntil: number;
  /** 连发/没人接的社交疲劳：累计到阈值就静默（时长由 mood.silenceHours 决定） */
  fatigue?: number;
  /** 疲劳静默到期时间 */
  silenceUntil?: number;
  /** 连发两条没人接 → 一直不主动，直到对方回一句或 @ 我（不是等两小时就自动恢复） */
  blockedUntilReply?: boolean;
  /** 被冒犯后的情绪长尾到期时间（不是锁：仍然会回，只是短、慢、冷） */
  grudgeUntil?: number;
  /** 最近一次被冒犯的时间/次数（诊断与自我叙述用） */
  lastHostilityAt?: number;
  hostilityCount?: number;
  reliefAt: number;
  lastProactiveAt: number;
  lastSeenAt: number;
  /** 每次"我说了但没被接住"的记录：给人格注入用 */
  said: Array<{ at: number; uid: string; text: string; replied: boolean; settledAt?: number }>;
  /** 自己的情绪侧写（很轻）：记录被冷落后的自我叙述，供注入时参考 */
  self: Array<{ at: number; note: string }>;
}

const H = 3_600_000;
/** 气话/期待/失落的注入窗口：超过这个时长就不再翻旧账 */
const CARRY_H = 48;

function emptyState(): MoodState {
  return {
    ignored: 0,
    streak: 0,
    sulkUntil: 0,
    fatigue: 0,
    silenceUntil: 0,
    blockedUntilReply: false,
    grudgeUntil: 0,
    lastHostilityAt: 0,
    hostilityCount: 0,
    reliefAt: 0,
    lastProactiveAt: 0,
    lastSeenAt: 0,
    said: [],
    self: [],
  };
}

/**
 * 会话者 uid 归一：创建者/主人一律归到 `owner`，其余保持「平台:用户id」原样。
 * 空值也归到 owner（旧调用方不传 uid 时的语义）。
 */
export function normalizeMoodUid(uid: string): string {
  const u = String(uid ?? '').trim();
  if (!u || u === 'owner' || u === 'creator') return 'owner';
  return u;
}

/** 文件名：对 uid 取 sha1 前 12 位，避免平台 id 里的 / : 等字符变成路径穿越。 */
function hashOfUid(uid: string): string {
  return createHash('sha1').update(uid, 'utf8').digest('hex').slice(0, 12);
}

/** 已登记的 hash→uid 映射（只在这个进程里记一次，用来给运维看文件名是谁） */
const keyRegistry = new Set<string>();

export class MoodBook {
  /** 当前实例对应的状态文件（owner 的旧代码直接读 this.file，语义不变） */
  readonly file: string;
  /** 当前实例对应的会话者 uid */
  readonly uid: string;
  private readonly memoryRoot: string;
  private readonly personaKey: string;
  private readonly dir: string;

  constructor(memoryRoot: string, uid = 'owner') {
    this.memoryRoot = memoryRoot;
    this.uid = normalizeMoodUid(uid);
    try {
      const raw = nodeFs.readFileSync(join(memoryRoot, 'runtime', 'creator-address.json'), 'utf8');
      const pid = String((JSON.parse(raw) as { preset?: string }).preset ?? '').trim() || 'default';
      this.personaKey = pid.replace(/[^\w.-]+/g, '_');
    } catch {
      this.personaKey = 'default';
    }
    this.dir = join(memoryRoot, 'runtime', 'mood');
    this.file = this.fileFor(this.uid);
    // 老数据迁移：只在该会话者文件不存在时，把 legacy（人格级 mood.*.json / mood.json）拷一份（不删原文件）。
    // 只对 owner 做——旧数据是"进程级唯一一份"，语义上就是创建者的。
    if (this.uid === 'owner' && !existsSync(this.file)) {
      try {
        const candidates = [
          join(memoryRoot, 'runtime', `mood.${this.personaKey}.json`),
          join(memoryRoot, 'runtime', 'mood.json'),
        ];
        for (const legacy of candidates) {
          if (!existsSync(legacy)) continue;
          mkdirSync(this.dir, { recursive: true });
          nodeFs.writeFileSync(this.file, nodeFs.readFileSync(legacy, 'utf8'), 'utf8');
          break;
        }
      } catch {
        /* ignore */
      }
    }
  }

  /** 某个 uid 的状态文件路径（不依赖实例 uid） */
  fileFor(uid: string): string {
    return join(this.dir, `${hashOfUid(normalizeMoodUid(uid))}.json`);
  }

  /** 记住 hash→uid，方便运维直接看文件是谁的（失败无所谓） */
  private rememberKey(uid: string): void {
    if (keyRegistry.has(uid)) return;
    keyRegistry.add(uid);
    try {
      const f = join(this.dir, '_keys.json');
      const cur = existsSync(f) ? (JSON.parse(nodeFs.readFileSync(f, 'utf8')) as Record<string, string>) : {};
      cur[hashOfUid(uid)] = uid;
      nodeFs.writeFileSync(f, JSON.stringify(cur, null, 2), 'utf8');
    } catch {
      /* 索引只是辅助，失败不影响情绪状态 */
    }
  }

  async load(uid?: string): Promise<MoodState> {
    const who = uid ? normalizeMoodUid(uid) : this.uid;
    const file = this.fileFor(who);
    const r = await readJsonSafe<Partial<MoodState> | null>(file, () => null, {
      onCorrupt: ({ corruptPath, error }) => {
        // 状态文件坏了：备份留证 + 审计，回空状态（上层继续跑，不会因为情绪文件挂掉）
        void appendAuditEvent(this.memoryRoot, {
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'mood-corrupt', uid: who, backup: corruptPath.split(/[\\/]/).pop(), error },
        });
      },
    });
    const raw = r.data;
    if (!raw || typeof raw !== 'object') return emptyState();
    return {
      ...emptyState(),
      ignored: Number(raw.ignored ?? 0),
      streak: Number(raw.streak ?? 0),
      sulkUntil: Number(raw.sulkUntil ?? 0),
      fatigue: Number(raw.fatigue ?? 0),
      silenceUntil: Number(raw.silenceUntil ?? 0),
      blockedUntilReply: raw.blockedUntilReply === true,
      grudgeUntil: Number(raw.grudgeUntil ?? 0),
      lastHostilityAt: Number(raw.lastHostilityAt ?? 0),
      hostilityCount: Number(raw.hostilityCount ?? 0),
      reliefAt: Number(raw.reliefAt ?? 0),
      lastProactiveAt: Number(raw.lastProactiveAt ?? 0),
      lastSeenAt: Number(raw.lastSeenAt ?? 0),
      said: Array.isArray(raw.said) ? raw.said : [],
      self: Array.isArray(raw.self) ? raw.self : [],
    };
  }

  async save(s: MoodState, uid?: string): Promise<void> {
    const who = uid ? normalizeMoodUid(uid) : this.uid;
    const clean: MoodState = {
      ...emptyState(),
      ...s,
      said: Array.isArray(s.said) ? s.said.slice(-20) : [],
      self: Array.isArray(s.self) ? s.self.slice(-20) : [],
    };
    // 原子写：tmp-<pid>-<rand> → fsync → rename，断电/被杀不会留下半截状态
    await writeJsonAtomic(this.fileFor(who), clean, { pretty: true });
    this.rememberKey(who);
  }

  private pushSelf(s: MoodState, note: string, now: number): void {
    s.self.push({ at: now, note });
    s.self = s.self.slice(-20);
  }

  /** 主动发出一条，等回应（发出即上锁：对方不接就绝不发第二条） */
  async onProactiveSent(uid: string, text: string, now = Date.now()): Promise<MoodState> {
    const s = await this.load();
    s.lastProactiveAt = now;
    s.blockedUntilReply = true;
    s.said.push({ at: now, uid, text: text.slice(0, 120), replied: false });
    s.said = s.said.slice(-20);
    this.pushSelf(s, `我主动说了「${text.slice(0, 20)}」，等回应（没回就不再发）`, now);
    await this.save(s);
    return s;
  }

  /**
   * 结算「没接」：超过 45 分钟仍无回应 → ignored+1、streak+1、fatigue+1；
   * 连续 2 次 → 立刻进入「等对方开口」的赌气态（sulkUntil 2 小时仅用于记录温度，
   * 真正的解封只有两条路：对方回话，或跨天保底）。
   * 累计 fatigue ≥ 2 → 按 mood.silenceHours 静默（社交疲劳）。
   *
   * 注意：**不写 replied**。replied 只表示"对方真的回了"；这里写的是 settledAt（已结算），
   * 两件事分开记，否则「她说了、对方没接」会被抹成"已回"，注入里就再也看不到这条委屈。
   */
  async settleIgnored(
    now = Date.now(),
    // 2026-11-26：以前这里永远结算 owner 的账——群里某个成员说话时，会把「主人没回我」的旧账
    // 一起结算成"有人接了"，对群里其他人的情绪因此永远不清零也不累积。现在按会话者 uid 结算。
    opts: { silenceHours?: number; uid?: string } = {},
  ): Promise<{ newlyIgnored: number; sulking: boolean }> {
    const silenceHours = Math.max(1, Number(opts.silenceHours ?? 48));
    const s = await this.load(opts.uid ?? 'owner');
    let newly = 0;
    for (const item of s.said) {
      if (item.replied || Number(item.settledAt ?? 0) > 0) continue;
      if (now - item.at <= 45 * 60_000) continue;
      item.settledAt = now;
      s.ignored += 1;
      s.streak += 1;
      s.fatigue = Number(s.fatigue ?? 0) + 1;
      newly += 1;
    }
    // 赌气：不再要求 blockedUntilReply=false（那会让这段永远进不去）；只有真的新增了"没接"才重新上锁，
    // 否则每次结算都会把 sulkUntil 往后推、self[] 越堆越多。
    let sulking = false;
    if (newly > 0 && s.streak >= 2 && now >= Number(s.sulkUntil ?? 0)) {
      s.sulkUntil = now + 2 * H;
      s.blockedUntilReply = true;
      sulking = true;
      this.pushSelf(s, '连续两次主动都没人接，先别再发了，等对方开口', now);
    }
    // 社交疲劳拉满：累计够次数 → 静默（时长可配）。clearLocks 不再清零疲劳，所以这条现在真的会触发
    if (Number(s.fatigue ?? 0) >= 2 && !(Number(s.silenceUntil ?? 0) > now)) {
      s.silenceUntil = now + silenceHours * H;
      s.blockedUntilReply = true;
      this.pushSelf(s, `主动太多次没人接，社交疲劳拉满，安静 ${silenceHours} 小时`, now);
    }
    // 气淡：只清 sulkUntil/streak，不清 blockedUntilReply（"对方三小时没出现"不等于"拒绝"）
    if (now - s.lastSeenAt > 3 * H && s.sulkUntil && now >= s.sulkUntil) {
      s.sulkUntil = 0;
      s.streak = 0;
      this.pushSelf(s, '三个小时没露面，气也淡了，翻篇', now);
    }
    // 情绪长尾到期：给自己的自我叙述收个尾（不然会一直"记仇"）
    if (s.grudgeUntil && now >= s.grudgeUntil) {
      s.grudgeUntil = 0;
      this.pushSelf(s, '那股气慢慢下去了，不再端着', now);
    }
    await this.save(s);
    return { newlyIgnored: newly, sulking };
  }

  /**
   * 解除锁（手动 / 跨天保底）：
   *  - 清 blocked / sulk / silence / streak；
   *  - **不再清零 fatigue**：否则"社交疲劳静默"永远攒不到阈值（老逻辑的坑）；
   *  - 也没有 relief 冷却（保底是"一天最多一次"，不是"立刻贴上去"）。
   */
  async clearLocks(now = Date.now()): Promise<MoodState> {
    const s = await this.load();
    s.blockedUntilReply = false;
    s.sulkUntil = 0;
    s.silenceUntil = 0;
    s.streak = 0;
    s.reliefAt = now + 30 * 60_000;
    this.pushSelf(s, '手动/跨天解除安全锁，允许重新主动一次', now);
    await this.save(s);
    return s;
  }

  async onReply(uid: string, now = Date.now()): Promise<MoodState> {
    const s = await this.load();
    s.lastSeenAt = now;
    s.streak = 0;
    s.fatigue = 0;
    s.silenceUntil = 0;
    const wasBlocked = s.blockedUntilReply === true || (s.sulkUntil > now);
    s.blockedUntilReply = false;
    for (const item of s.said) if (!item.replied && item.uid === uid) item.replied = true;
    if (wasBlocked) {
      // 关键：必须把 sulkUntil 清掉，否则 relief 窗口过去后又会接着堵到原先的 2 小时。
      s.sulkUntil = 0;
      s.reliefAt = now + 30 * 60_000;
      s.ignored = 0;
      this.pushSelf(s, '他回了，气消了；缓半小时就别端着', now);
    }
    // 被接话也是"消气"的一部分：情绪长尾缩短到 10 分钟
    if (s.grudgeUntil && s.grudgeUntil > now + 10 * 60_000) s.grudgeUntil = now + 10 * 60_000;
    await this.save(s);
    return s;
  }

  /**
   * 被冒犯：写入情绪长尾（grudge）。这不是锁——她仍然会回话，
   * 只是这 N 小时内回得更慢、更短、更冷（由 presence.ts 消费）。
   */
  async onHostility(level: 'mild' | 'strong', now = Date.now(), opts: { hours?: number } = {}): Promise<MoodState> {
    const s = await this.load();
    const base = Math.max(0.5, Math.min(48, Number(opts.hours ?? 6)));
    const hours = level === 'strong' ? base : Math.max(0.5, base / 2);
    s.lastHostilityAt = now;
    s.hostilityCount = Number(s.hostilityCount ?? 0) + 1;
    s.grudgeUntil = Math.max(Number(s.grudgeUntil ?? 0), now + hours * H);
    this.pushSelf(s, level === 'strong' ? '他刚才那样说话，我还没缓过来' : '这话有点刺耳，我先冷一会儿', now);
    await this.save(s);
    return s;
  }

  /** 是否在堵着（堵着期间不主动发）；连发两条没人接会一直堵到对方接话 */
  async isSulking(now = Date.now()): Promise<boolean> {
    const s = await this.load();
    return s.blockedUntilReply === true || s.sulkUntil > now || (s.reliefAt > 0 && now < s.reliefAt);
  }

  /** 情绪长尾是否还在（不阻塞行为，只影响语气/延迟） */
  async grudge(now = Date.now()): Promise<{ active: boolean; until: number; since: number }> {
    const s = await this.load();
    return { active: Number(s.grudgeUntil ?? 0) > now, until: Number(s.grudgeUntil ?? 0), since: Number(s.lastHostilityAt ?? 0) };
  }

  /**
   * 注入片段：按时间衰减（12h 内原话 / 12–48h 统计 / >48h 不注入）。
   * 只有真的还有"活的情绪"时才注入——48h 之后连气话都不再翻。
   */
  async injection(now = Date.now()): Promise<string | null> {
    const s = await this.load();
    const grudgeActive = Number(s.grudgeUntil ?? 0) > now;
    const withinCarry = (t: number): boolean => now - t <= CARRY_H * H;
    const recentSaid = s.said.filter((x) => withinCarry(x.at));
    const liveSulk = s.blockedUntilReply === true || now < Number(s.sulkUntil ?? 0);

    let line: string | null = null;
    if (liveSulk && recentSaid.length) {
      const victim = [...recentSaid].reverse().find((x) => !x.replied) ?? recentSaid[recentSaid.length - 1];
      line = `[心里话] 你已经主动说过两次了，${victim ? `上次那句「${victim.text.slice(0, 18)}」` : '之前那几句'}都没人接，先别贴上去，等对方开口。`;
    } else if (grudgeActive) {
      line = '[心里话] 刚才那几句话你还没完全消气，别装没事，也别吵架；回得短一点、冷一点。';
    } else {
      // 还"挂着没人回"的：未回 + 未结算 + 12 小时内（settleIgnored 只写 settledAt，不再污染 replied）
      const fresh = s.said.filter((x) => !x.replied && !Number(x.settledAt ?? 0) && now - x.at <= 12 * H);
      if (fresh.length) {
        line = `[心里话] 你刚主动说过：「${fresh[fresh.length - 1].text.slice(0, 24)}」，对方还没回。`;
      } else {
        const recent = s.said.filter((x) => withinCarry(x.at) && x.replied);
        if (recent.length >= 2) line = `[心里话] 最近你主动说了 ${recent.length} 次。`;
      }
    }
    if (!line) return null;
    // 把自我叙述接上（原来 self[] 只写不读，等于她的日记从没人翻过）
    const selfNote = [...s.self].reverse().find((x) => now - x.at <= 24 * H);
    if (selfNote && now - selfNote.at <= 24 * H) line += `\n[我自己的记录] ${String(selfNote.note).slice(0, 60)}`;
    return line;
  }
}

/* ---------------- 按会话者取用的门面（推荐新代码用这些） ---------------- */

const BOOKS = new Map<string, MoodBook>();

/** 取（并缓存）某个会话者的情绪簿。同一进程内复用，避免每次构造都同步读 creator-address.json。 */
export function moodBookFor(memoryRoot: string, uid = 'owner'): MoodBook {
  const who = normalizeMoodUid(uid);
  const key = `${memoryRoot}::${who}`;
  let book = BOOKS.get(key);
  if (!book) {
    book = new MoodBook(memoryRoot, who);
    BOOKS.set(key, book);
  }
  return book;
}

/** 读某个会话者的情绪状态（uid 缺省 = 创建者 owner，与旧全局单例语义一致） */
export async function getMood(memoryRoot: string, uid = 'owner'): Promise<MoodState> {
  return moodBookFor(memoryRoot, uid).load();
}

/** 写某个会话者的情绪状态 */
export async function saveMood(memoryRoot: string, uid: string, s: MoodState): Promise<void> {
  await moodBookFor(memoryRoot, uid).save(s);
}

/** 清掉门面缓存（测试/切数据根时用） */
export function clearMoodCache(): void {
  BOOKS.clear();
}

/** 主动聊天带表情的概率：40–50%，上一条带了则下一条降低 */
export function stickerRoll(prevHadSticker: boolean, rand = Math.random): number {
  const base = 0.45;
  return prevHadSticker ? base - 0.2 : base + (rand() < 0.5 ? 0.05 : -0.05);
}
