/**
 * 全局串行队列（第四支柱 4.2）+ 创建者 P0 插队（4.3）
 *
 * 为什么要有它：
 *   消息回复、画图、后台演化、偷图入库……这些都吃同一份算力/同一条上行通道，
 *   并发跑会互相踩（LLM 限流、画图抢显存、平台风控）。所以全局只允许**同一时刻
 *   一个任务在跑**，其余排队，按优先级决定谁先上。
 *
 * 调度规则（全部在 `#insert` / `#pump` 里体现）：
 *   1. **严格串行**：任何时刻最多一个 run 在执行；
 *   2. **优先级升序**，同优先级 **FIFO**（数字越小越先：创建者=0、普通=10、后台=20）；
 *   3. **创建者 P0 插队**：priority 0 的任务按「第一个优先级 > 0 的位置」插入 = 队首，
 *      但**不打断正在执行的任务**（不做真打断：画图/上传半途崩掉的代价远大于多等几秒，
 *      所以 P0 只保证「下一个就是它」）；
 *   4. 队列满（`maxPending`）→ 丢「最低优先级且最老」的那条，回调 `dropped(max_pending)`；
 *   5. 任务抛错或超时（`Promise.race` + `setTimeout`）→ 回调 `done(ok:false)`，**继续下一个**，
 *      绝不阻塞队列。
 *
 * 事件 `preempted` / `requeued` 目前**保留在类型里但不会发出**：按规则 3 不做真打断，
 * 因此没有被抢占/回插的来源。将来若做「运行中让位」再补发。
 *
 * 纯逻辑：不读文件、不碰网络；`now` / `events` 都可注入，测试可完全确定化。
 */

/* ────────────────────────── 类型 ────────────────────────── */

export type QueueTaskKind = 'message' | 'draw' | 'other';

export interface QueueTask<T = unknown> {
  /** 调用方给的任务 id（日志/事件/统计都用它对齐） */
  id: string;
  kind: QueueTaskKind;
  /** 平台标识：platform3 / platform4 / platform1 / platform2 / local ... */
  platform: string;
  /** 数字越小越先：创建者=0、普通=10、后台=20 */
  priority: number;
  /** 入队时刻（由队列用 now() 写入，调用方不传） */
  enqueuedAt: number;
  /** 本任务单独超时（秒）；画图/视频这类长任务必须单独放宽，不传则用队列默认 */
  timeoutSec?: number;
  payload: T;
}

export type QueueEvent =
  | { type: 'enqueued'; id: string; priority: number; size: number }
  | { type: 'started'; id: string; waitedMs: number }
  | { type: 'done'; id: string; ms: number; ok: boolean }
  | { type: 'dropped'; id: string; reason: string }
  | { type: 'preempted'; id: string }
  | { type: 'requeued'; id: string };

export interface QueueOptions {
  /** 队列总闸（settings `queue.enabled`）：false 时不排队、直接执行（仍记事件与统计） */
  enabled?: boolean;
  /** 最大排队数，默认 200；超出丢「最低优先级且最老」 */
  maxPending?: number;
  /** 单任务超时（秒，可小数），默认 300 */
  taskTimeoutSec?: number;
  /** 事件回调（同步调用，内部异常会被吞掉，不影响调度） */
  events?: (e: QueueEvent) => void;
  /** 时钟注入（默认 Date.now；测试可虚拟化） */
  now?: () => number;
}

export interface QueueResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  /** 从入队到真正开始执行的等待时长 */
  waitedMs: number;
}

export interface QueueStats {
  size: number;
  current: string | null;
  done: number;
  failed: number;
  dropped: number;
  maxWaitMs: number;
  avgWaitMs: number;
}

/** 优先级档位（数字越小越先） */
export const QUEUE_PRIORITY = {
  creator: 0,
  normal: 10,
  background: 20,
} as const;

/** 设置键（宿主侧 settings 用字符串键；本模块只按字符串读） */
export const QUEUE_SETTING_KEYS = {
  enabled: 'queue.enabled',
  maxPending: 'queue.maxPending',
  taskTimeoutSec: 'queue.taskTimeoutSec',
} as const;

export const MSGQUEUE_DEFAULTS = {
  enabled: true,
  /** 多人同时涌入时留足座位；聊天正文每条很小，1500 条也只是几 MB 内存。 */
  maxPending: 1500,
  taskTimeoutSec: 300,
} as const;

/* ────────────────────────── 内部结构 ────────────────────────── */

interface Entry {
  task: QueueTask;
  run: (task: QueueTask) => Promise<unknown>;
  resolve: (r: QueueResult) => void;
}

const ERR_MAX_PENDING = 'max_pending';
const ERR_TIMEOUT = 'timeout';

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name || 'error';
  return String(e ?? 'error');
}

/** 读一个可能来自 settings 的布尔（值可能是 true / 'true' / '1' / 'on'，空 → 默认） */
export function asQueueBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return fallback;
}

/** 读一个正数（字符串 / 数字都行；非法或 ≤0 → 默认） */
export function asQueueNumber(value: unknown, fallback: number): number {
  const n = Number(String(value ?? '').trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 从「按字符串读设置」的函数构造 QueueOptions —— 宿主接队列时一步到位：
 *   new GlobalQueue(queueOptionsFromSettings((k) => settings.get(k), onEvent))
 * 三个键都缺省时回落到 MSGQUEUE_DEFAULTS。
 */
export function queueOptionsFromSettings(
  read: (key: string) => unknown,
  events?: (e: QueueEvent) => void,
  now?: () => number,
): QueueOptions {
  return {
    enabled: asQueueBool(read(QUEUE_SETTING_KEYS.enabled), MSGQUEUE_DEFAULTS.enabled),
    maxPending: Math.floor(asQueueNumber(read(QUEUE_SETTING_KEYS.maxPending), MSGQUEUE_DEFAULTS.maxPending)),
    taskTimeoutSec: asQueueNumber(read(QUEUE_SETTING_KEYS.taskTimeoutSec), MSGQUEUE_DEFAULTS.taskTimeoutSec),
    ...(events ? { events } : {}),
    ...(now ? { now } : {}),
  };
}

/* ────────────────────────── 队列 ────────────────────────── */

export class GlobalQueue {
  #pending: Entry[] = [];
  #running: string | null = null;
  /** 正在执行的任务数（总闸关闭时也计数，供 drain 使用） */
  #active = 0;
  #drainers: Array<() => void> = [];
  #done = 0;
  #failed = 0;
  #dropped = 0;
  #waitSum = 0;
  #waitCount = 0;
  #maxWaitMs = 0;
  #enabled: boolean;
  #max: number;
  #timeoutMs: number;
  #events: ((e: QueueEvent) => void) | null;
  #now: () => number;

  constructor(opts: QueueOptions = {}) {
    this.#enabled = opts.enabled ?? MSGQUEUE_DEFAULTS.enabled;
    const max = Number(opts.maxPending ?? MSGQUEUE_DEFAULTS.maxPending);
    this.#max = Number.isFinite(max) && max > 0 ? Math.floor(max) : MSGQUEUE_DEFAULTS.maxPending;
    const sec = Number(opts.taskTimeoutSec ?? MSGQUEUE_DEFAULTS.taskTimeoutSec);
    const secOk = Number.isFinite(sec) && sec > 0 ? sec : MSGQUEUE_DEFAULTS.taskTimeoutSec;
    this.#timeoutMs = Math.max(1, Math.round(secOk * 1000));
    this.#events = opts.events ?? null;
    this.#now = opts.now ?? Date.now;
  }

  /* ---------- 对外只读视图 ---------- */

  /** 等待中的任务数（**不含**正在执行的那一个） */
  size(): number {
    return this.#pending.length;
  }

  /** 正在执行的任务 id；空闲 → null */
  current(): string | null {
    return this.#running;
  }

  stats(): QueueStats {
    return {
      size: this.#pending.length,
      current: this.#running,
      done: this.#done,
      failed: this.#failed,
      dropped: this.#dropped,
      maxWaitMs: this.#maxWaitMs,
      avgWaitMs: this.#waitCount > 0 ? Math.round(this.#waitSum / this.#waitCount) : 0,
    };
  }

  /** 等队列彻底清空（当前任务 + 排队都结束）；测试/关机前用 */
  async drain(): Promise<void> {
    if (this.#active === 0 && this.#pending.length === 0) return;
    await new Promise<void>((resolve) => {
      this.#drainers.push(resolve);
    });
  }

  /* ---------- 入队 ---------- */

  enqueue<T>(
    task: Omit<QueueTask<T>, 'enqueuedAt'>,
    run: (task: QueueTask<T>) => Promise<unknown>,
  ): Promise<QueueResult> {
    const full: QueueTask<T> = {
      ...task,
      priority: Number.isFinite(task.priority) ? task.priority : QUEUE_PRIORITY.background,
      enqueuedAt: this.#now(),
    };
    const entry: Entry = {
      task: full as unknown as QueueTask,
      run: run as unknown as (task: QueueTask) => Promise<unknown>,
      resolve: () => {
        /* 由下方 Promise 覆盖 */
      },
    };

    return new Promise<QueueResult>((resolve) => {
      entry.resolve = resolve;

      // 总闸关闭：不排队，直接跑（仍发事件、仍计数，行为可观测）
      if (!this.#enabled) {
        this.#emit({ type: 'enqueued', id: full.id, priority: full.priority, size: 0 });
        void this.#exec(entry);
        return;
      }

      // 容量：满了先丢「最低优先级且最老」（README 与文件头承诺的策略）。
      // 2026-11-20 修复：此前这里被改成「满队列不再丢弃、全部排队」，与文档和
      // test/msgqueue-check.mjs ⑤⑧⑪ 的断言不一致，突发流量下也不降载。
      // 现在的规则：
      //   · 新任务比受害者还不重要 → 丢新任务（回 max_pending，提示"稍后再发"）
      //   · 否则 → 丢那条最不重要且最老的，腾位置给新任务
      //   · 同优先级 → 新任务顶掉最老的那条（FIFO 里最该先被牺牲的）
      if (this.#max > 0 && this.#pending.length >= this.#max) {
        const victimIdx = this.#victimIndex();
        const victim = victimIdx >= 0 ? this.#pending[victimIdx] : null;
        if (!victim || victim.task.priority < full.priority) {
          this.#dropped += 1;
          this.#emit({ type: 'dropped', id: full.id, priority: full.priority, reason: 'max_pending' });
          resolve({ ok: false, error: 'max_pending' });
          return;
        }
        this.#pending.splice(victimIdx, 1);
        this.#dropped += 1;
        this.#emit({ type: 'dropped', id: victim.task.id, priority: victim.task.priority, reason: 'max_pending' });
        victim.resolve({ ok: false, error: 'max_pending' });
      }
      this.#insert(entry);
      this.#emit({ type: 'enqueued', id: full.id, priority: full.priority, size: this.#pending.length });
      this.#pump();
    });
  }

  /* ---------- 调度内部 ---------- */

  /**
   * 按 priority 升序 + 同优先级 FIFO 插入；
   * priority 0 找不到「优先级更小的」，自然落到队首 —— 这就是 P0 插队。
   */
  #insert(entry: Entry): void {
    const p = entry.task.priority;
    let i = 0;
    while (i < this.#pending.length && this.#pending[i].task.priority <= p) i += 1;
    this.#pending.splice(i, 0, entry);
  }

  /** 「最低优先级且最老」的下标（优先级数字最大、同优先级 enqueuedAt 最小） */
  #victimIndex(): number {
    let best = -1;
    for (let i = 0; i < this.#pending.length; i += 1) {
      if (best < 0) {
        best = i;
        continue;
      }
      const a = this.#pending[i].task;
      const b = this.#pending[best].task;
      if (a.priority > b.priority) best = i;
      else if (a.priority === b.priority && a.enqueuedAt < b.enqueuedAt) best = i;
    }
    return best;
  }

  #pump(): void {
    if (this.#running !== null) return;
    const entry = this.#pending.shift();
    if (!entry) {
      this.#maybeDrain();
      return;
    }
    this.#running = entry.task.id;
    void this.#exec(entry);
  }

  async #exec(entry: Entry): Promise<void> {
    this.#active += 1;
    const startedAt = this.#now();
    const waitedMs = Math.max(0, startedAt - entry.task.enqueuedAt);
    this.#waitSum += waitedMs;
    this.#waitCount += 1;
    if (waitedMs > this.#maxWaitMs) this.#maxWaitMs = waitedMs;
    this.#emit({ type: 'started', id: entry.task.id, waitedMs });

    let ok = false;
    let result: unknown;
    let error: string | undefined;
    try {
      result = await this.#withTimeout(entry);
      ok = true;
    } catch (e) {
      error = errorText(e);
    }
    const ms = Math.max(0, this.#now() - startedAt);

    if (ok) this.#done += 1;
    else this.#failed += 1;
    this.#emit({ type: 'done', id: entry.task.id, ms, ok });

    this.#running = null;
    this.#active -= 1;
    entry.resolve({
      ok,
      ...(ok ? { result } : {}),
      ...(error === undefined ? {} : { error }),
      waitedMs,
    });

    // 继续下一个（抛错/超时也走这里，绝不阻塞）
    this.#pump();
    this.#maybeDrain();
  }

  /** run + 超时竞速；超时后**不打断**底层 Promise（无真中断），但立即放行后续任务 */
  async #withTimeout(entry: Entry): Promise<unknown> {
    const running = Promise.resolve().then(() => entry.run(entry.task));
    // 超时后底层 run 仍可能在跑，它的迟到 rejection 必须被吞掉，否则 unhandledRejection
    running.catch(() => undefined);

    let timer: ReturnType<typeof setTimeout> | undefined;
    // timeoutSec=0 表示这个任务不设队列超时：画图/视频必须等它自己成功或失败，
    // 不能在半路被判 timeout 后又被补回队列，造成重复生成。
    if (entry.task.timeoutSec !== undefined && Number(entry.task.timeoutSec) === 0) return running;
    const timeoutMs = Number.isFinite(Number(entry.task.timeoutSec)) && Number(entry.task.timeoutSec) > 0
      ? Math.max(1, Math.round(Number(entry.task.timeoutSec) * 1000))
      : this.#timeoutMs;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(ERR_TIMEOUT)), timeoutMs);
    });
    try {
      return await Promise.race([running, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #emit(e: QueueEvent): void {
    const fn = this.#events;
    if (!fn) return;
    try {
      fn(e);
    } catch {
      /* 事件回调异常不影响调度 */
    }
  }

  #maybeDrain(): void {
    if (this.#active > 0 || this.#pending.length > 0) return;
    const list = this.#drainers;
    this.#drainers = [];
    for (const r of list) r();
  }
}

/* ────────────────────────── 创建者判定（P0 唯一判据） ────────────────────────── */

export interface QueueSender {
  name?: unknown;
  uid?: unknown;
}

export interface CreatorInfo {
  name?: unknown;
  uid?: unknown;
}

/** 非空字符串化：只接受 string / 有限 number；其余（null/undefined/对象/空串）→ '' */
function identOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/**
 * 创建者消息判定 —— P0 的**唯一**判据，双重验证：
 *   `sender.name` 与 `sender.uid` 都必须非空，且分别**严格相等**于 creatorInfo 的对应字段。
 * 任一侧为空、或任一字段不等 → false（**不许只看 uid**）。
 * 比较不做 trim、不折叠大小写：`' Creator '` ≠ `'creator'`、`'10001'` ≠ `'10001a'`。
 * 唯一的宽松点：数字 uid 会先字符串化（10001 与 '10001' 视为同一身份），
 * 避免宿主一处存 number、一处存 string 导致创建者被误判成普通用户。
 */
export function isCreatorMessage(sender: QueueSender | null | undefined, creatorInfo: CreatorInfo | null | undefined): boolean {
  const senderName = identOf(sender?.name);
  const senderUid = identOf(sender?.uid);
  const creatorName = identOf(creatorInfo?.name);
  const creatorUid = identOf(creatorInfo?.uid);

  // 双重严格验证：name 与 uid 都必须非空，且各自严格相等
  // 2026-11-20 修复：此前只比 uid，与上面的注释、README 和 ⑨ 组断言都不符。
  if (!senderUid || !creatorUid) return false;
  if (!senderName || !creatorName) return false;
  return senderName === creatorName && senderUid === creatorUid;
}
