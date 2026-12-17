/**
 * 长任务守卫（第四支柱 4.1）：画图 / 视频 / 整理 / 语音这类「好几秒到几十秒」的任务在跑时，
 * 用一句**不依赖主模型**的固定话术先接住用户，避免：
 *   1) 主模型被占着（或 ComfyUI 正在卸/装模型）时聊天卡死；
 *   2) 用户在等待期间追问，触发第二次画图/重复任务。
 *
 * 设计约束：
 *  - 纯同步、纯规则；**不联网、不调模型、不读设置**（忙时语必须先于一切慢操作可用）；
 *  - 进程内单例 Map；Node 单线程，读改都在同一个 tick 内完成，无需锁；
 *  - 不吞并发：同一会话可以有多个任务，只有全部结束才算「不忙」。
 *
 * 用法：
 *   const id = startLongTask('draw', { sessionId });
 *   try { ...真实出图... } finally { endLongTask(id); }
 *   const line = busyReply(sessionId); // 忙时拿到话术，不忙拿 null
 */

export type LongTaskKind = 'draw' | 'video' | 'song' | 'consolidate' | 'tts';

export interface LongTask {
  id: string;
  kind: LongTaskKind;
  /** 绑定的会话（不填 = 全局任务，所有会话都算忙） */
  sessionId?: string;
  startedAt: number;
}

/** 单例：taskId → 任务 */
const tasks = new Map<string, LongTask>();
let seq = 0;

/** 每种任务的默认耗时估（秒），只用于"大概还要多久"的话术 */
const TYPICAL_SEC: Record<LongTaskKind, number> = {
  draw: 40,
  video: 180,
  song: 120,
  consolidate: 20,
  tts: 15,
};

function normalizeKind(kind: unknown): LongTaskKind {
  const k = String(kind ?? '').trim().toLowerCase();
  if (k === 'draw' || k === 'drawing' || k === 'image') return 'draw';
  if (k === 'video' || k === 'movie') return 'video';
  if (k === 'song' || k === 'sing' || k === 'singing') return 'song';
  if (k === 'consolidate' || k === 'organize' || k === 'memory') return 'consolidate';
  if (k === 'tts' || k === 'voice' || k === 'speak') return 'tts';
  return 'draw';
}

/** 标记一个长任务开始，返回 taskId（务必在 finally 里 endLongTask） */
export function startLongTask(
  kind: LongTaskKind,
  meta?: { sessionId?: string; startedAt?: number },
): string {
  seq += 1;
  const k = normalizeKind(kind);
  const id = `lt-${seq}-${k}`;
  const sessionId = meta?.sessionId ? String(meta.sessionId) : undefined;
  const startedAt = typeof meta?.startedAt === 'number' && Number.isFinite(meta.startedAt) ? meta.startedAt : Date.now();
  tasks.set(id, { id, kind: k, sessionId, startedAt });
  return id;
}

/** 标记任务结束（幂等：未知 id 静默忽略，绝不抛） */
export function endLongTask(taskId: string): void {
  if (!taskId) return;
  tasks.delete(String(taskId));
}

/** 是否有长任务在跑（不传 kind = 任意任务） */
export function isBusy(kind?: string): boolean {
  if (kind === undefined || kind === null || kind === '') return tasks.size > 0;
  const k = normalizeKind(kind);
  for (const t of tasks.values()) if (t.kind === k) return true;
  return false;
}

/** 挑出对当前视角最有代表性的任务：优先全球/本会话，取最早开始的 */
function pickTask(sessionId?: string): LongTask | undefined {
  const want = sessionId === undefined || sessionId === null ? undefined : String(sessionId);
  let pick: LongTask | undefined;
  for (const t of tasks.values()) {
    // 别的会话绑定的任务不算；未绑定会话的任务（全局任务）对所有会话都算
    if (want !== undefined && t.sessionId !== undefined && t.sessionId !== want) continue;
    // 同一会话可能同时有多个任务：取最早开始的那个（对外解释最稳定）
    if (!pick || t.startedAt < pick.startedAt) pick = t;
  }
  return pick;
}

/**
 * 某会话的忙碌情况。
 * 命中条件：任务绑定了这个会话，**或**任务是全局的（没绑会话）。
 * 别的会话的任务不算 —— 那是别人的事，不该拿来糊住当前会话。
 */
export function busyFor(sessionId?: string): { busy: boolean; kind?: LongTaskKind; elapsedMs?: number } {
  const pick = pickTask(sessionId);
  if (!pick) return { busy: false };
  return { busy: true, kind: pick.kind, elapsedMs: Math.max(0, Date.now() - pick.startedAt) };
}

/**
 * 忙时语（纯规则，同步返回）。
 *
 * - draw        →「我在画画，等下找你」
 * - video       →「我在剪视频，等一下」
 * - consolidate →「我在整理脑子，稍等」
 * - tts         → null（说话本来就快，不值得为它糊一句）
 * 不忙 → null
 *
 * @param opts.now        注入"当前时间"（测试用），默认 Date.now()
 * @param opts.typicalSec 这类任务大概要多久（秒），默认按 kind 给（draw 40）
 */
export function busyReply(
  sessionId?: string,
  opts?: { now?: number; typicalSec?: number },
): string | null {
  const pick = pickTask(sessionId);
  if (!pick) return null;
  const kind = pick.kind;
  if (kind === 'tts') return null;

  const now = typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const typical =
    typeof opts?.typicalSec === 'number' && Number.isFinite(opts.typicalSec) && opts.typicalSec > 0
      ? opts.typicalSec
      : TYPICAL_SEC[kind];
  const elapsedSec = Math.max(1, Math.floor(Math.max(0, now - pick.startedAt) / 1000));
  const remainingSec = Math.max(1, Math.round(typical - elapsedSec));

  const pickLine = (arr: string[]): string => arr[Math.floor(Math.random() * arr.length)] ?? arr[0];
  if (kind === 'draw') return pickLine(['手里正画着，别催，等我一会儿', '画画呢，笔还没放下，等下找你', '在给我自己画点东西，马上']);
  if (kind === 'video') return pickLine(['在剪视频，等一下下', '视频还没导出，等我一会儿', '手上这条片子快好了，稍等']);
  if (kind === 'song') return pickLine(['正唱着，嗓子还没落，等我一下', '歌还在生成，唱完就发你', '在录这一小段，稍等']);
  if (kind === 'consolidate') return pickLine(['我在整理脑子，稍等', '让我把刚才的事捋一捋，马上', '有点乱，先让我想想']);
  void elapsedSec;
  void remainingSec;
  return null;
}

/** 当前所有任务的快照（UI/大屏/测试用；返回副本，改它不影响内部状态） */
export function activeTasks(): LongTask[] {
  return [...tasks.values()].map((t) => ({ ...t })).sort((a, b) => a.startedAt - b.startedAt);
}

/** 清空所有任务（只给测试/重启用；正常运行不该调） */
export function resetLongTasks(): void {
  tasks.clear();
  seq = 0;
}
