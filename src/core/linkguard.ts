/**
 * 连接守护（模块十）：给所有外部依赖做心跳 + 断线指数退避重连 + 状态快照。
 *
 * 覆盖：本地 LM Studio / 平台3 桥（平台3桥）/ 平台1（内容登录或 IM）/ 平台2。
 * - 每个链路独立探测，断了就按 2^n 退避重连，永不放弃（上限 60s 间隔）；
 * - 状态快照给控制台顶部红绿灯用（up/down/latency/lastError）；
 * - 断线/恢复各写一条审计（不重复刷屏：状态变化才写）。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { rotateJsonl } from './retention.ts';

export type LinkId = 'lmstudio' | 'platform3' | 'platform1' | 'platform2';

export interface LinkSnapshot {
  id: LinkId;
  label: string;
  up: boolean;
  /** 连续失败次数 */
  fails: number;
  lastOkAt: number;
  lastCheckAt: number;
  latencyMs: number | null;
  lastError: string;
  /** 下一次重试时间（退避） */
  nextRetryAt: number;
  /** 最近一次「尝试拉起」的时间与结果（没有 reconnect 的链路一直是 0） */
  lastReconnectAt: number;
  lastReconnectOk: boolean;
  lastReconnectDetail: string;
  reconnects: number;
}

interface LinkGuardOptions {
  id: LinkId;
  label: string;
  probe: () => Promise<{ ok: boolean; detail?: string }>;
  /**
   * 真正把链路拉起来的动作（重启协议端 / 唤醒本地模型）。
   * 注意：文档里一直写着"断线退避重连"，但老实现只有 probe，没有这个回调 —— 于是"重连"从未发生过。
   */
  reconnect?: () => Promise<{ ok: boolean; detail?: string }>;
  /** 心跳落盘目录（给了才写 runtime/link-heartbeat.jsonl） */
  runtimeDir?: string;
  intervalMs?: number;
  maxBackoffMs?: number;
  audit?: (detail: Record<string, unknown>) => void;
}

export class LinkGuard {
  readonly id: LinkId;
  readonly label: string;
  private probe: LinkGuardOptions['probe'];
  private reconnect?: LinkGuardOptions['reconnect'];
  private runtimeDir: string;
  private intervalMs: number;
  private maxBackoffMs: number;
  private audit?: LinkGuardOptions['audit'];
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticks = 0;
  private snap: LinkSnapshot;

  constructor(opts: LinkGuardOptions) {
    this.id = opts.id;
    this.label = opts.label;
    this.probe = opts.probe;
    this.reconnect = opts.reconnect;
    this.runtimeDir = String(opts.runtimeDir ?? '');
    this.intervalMs = Math.max(5000, Number(opts.intervalMs ?? 20_000));
    this.maxBackoffMs = Math.max(this.intervalMs, Number(opts.maxBackoffMs ?? 60_000));
    this.audit = opts.audit;
    this.snap = {
      id: opts.id,
      label: opts.label,
      up: false,
      fails: 0,
      lastOkAt: 0,
      lastCheckAt: 0,
      latencyMs: null,
      lastError: '',
      nextRetryAt: 0,
      lastReconnectAt: 0,
      lastReconnectOk: false,
      lastReconnectDetail: '',
      reconnects: 0,
    };
  }

  snapshot(): LinkSnapshot {
    return { ...this.snap };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 单次探测（公开给测试/手动刷新） */
  async tick(firstRun = false): Promise<LinkSnapshot> {
    void firstRun;
    const t0 = Date.now();
    let ok = false;
    let detail = '';
    try {
      const r = await this.probe();
      ok = Boolean(r.ok);
      detail = String(r.detail ?? '');
    } catch (e) {
      ok = false;
      detail = e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120);
    }

    // 掉了而且到了退避时间：**真的去拉**（老实现只探活，所谓"重连"从未发生）
    if (!ok && this.reconnect && Date.now() >= Number(this.snap.nextRetryAt || 0)) {
      let rcOk = false;
      let rcDetail = '';
      try {
        const rc = await this.reconnect();
        rcOk = Boolean(rc?.ok);
        rcDetail = String(rc?.detail ?? '');
      } catch (e) {
        rcOk = false;
        rcDetail = e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120);
      }
      this.snap = {
        ...this.snap,
        lastReconnectAt: Date.now(),
        lastReconnectOk: rcOk,
        lastReconnectDetail: rcDetail,
        reconnects: this.snap.reconnects + 1,
      };
      this.audit?.({ action: 'link-reconnect', id: this.id, ok: rcOk, detail: rcDetail });
      if (rcOk) {
        // 拉起来了就立刻复检一次，别等到下一个周期才承认恢复
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const again = await this.probe();
          ok = Boolean(again.ok);
          detail = String(again.detail ?? '');
        } catch {
          /* 复检失败就保持 down，下一轮再说 */
        }
      }
    }

    const was = this.snap.up;
    const now = Date.now();
    this.snap = {
      ...this.snap,
      up: ok,
      fails: ok ? 0 : this.snap.fails + 1,
      lastOkAt: ok ? now : this.snap.lastOkAt,
      lastCheckAt: now,
      latencyMs: now - t0,
      lastError: ok ? '' : detail || 'probe_failed',
      nextRetryAt: ok
        ? now + this.intervalMs
        : now + Math.min(this.maxBackoffMs, this.intervalMs * 2 ** Math.min(this.snap.fails, 4)),
    };
    if (was !== ok) {
      try {
        this.audit?.({ action: ok ? 'link-up' : 'link-down', id: this.id, error: ok ? '' : this.snap.lastError, fails: this.snap.fails });
      } catch {
        /* 审计失败不影响守护 */
      }
    }
    // 心跳落盘：每 10 次探测写一行（或状态变化时），供"到底是挂了还是没说话"排障
    this.ticks++;
    if (this.runtimeDir && (this.ticks % 10 === 0 || was !== ok)) {
      appendHeartbeat(this.runtimeDir, {
        id: this.id,
        up: ok,
        fails: this.snap.fails,
        latencyMs: this.snap.latencyMs,
        error: this.snap.lastError,
        reconnects: this.snap.reconnects,
      });
    }
    if (this.running) {
      const delay = ok ? this.intervalMs : Math.min(this.maxBackoffMs, this.intervalMs * 2 ** Math.min(this.snap.fails, 4));
      this.timer = setTimeout(() => void this.tick(), delay);
      this.timer.unref?.();
    }
    return this.snapshot();
  }
}

const guards = new Map<LinkId, LinkGuard>();

export function getGuard(id: LinkId): LinkGuard | undefined {
  return guards.get(id);
}

export function guardsSnapshot(): LinkSnapshot[] {
  return [...guards.values()].map((g) => g.snapshot());
}

export function stopAllLinks(): void {
  for (const g of guards.values()) g.stop();
  guards.clear();
}

/**
 * 启动四条链路的心跳。
 * probe 由调用方注入（channels 里拿得到 engine 与各通道单例），这里不 import 具体通道，避免循环依赖。
 */
export function startAllLinks(
  probes: Partial<Record<LinkId, () => Promise<{ ok: boolean; detail?: string }>>>,
  opts: {
    intervalMs?: number;
    audit?: (d: Record<string, unknown>) => void;
    runtimeDir?: string;
    /** 每条链路自己的"拉起"动作（没有就只能等外部修复） */
    reconnect?: Partial<Record<LinkId, () => Promise<{ ok: boolean; detail?: string }>>>;
  } = {},
): void {
  stopAllLinks();
  const labels: Record<LinkId, string> = { lmstudio: '本地模型', platform3: '平台3 桥', platform1: '平台1', platform2: '平台2' };
  for (const id of Object.keys(labels) as LinkId[]) {
    const probe = probes[id];
    if (!probe) continue;
    const g = new LinkGuard({
      id,
      label: labels[id],
      probe,
      reconnect: opts.reconnect?.[id],
      runtimeDir: opts.runtimeDir,
      intervalMs: opts.intervalMs,
      audit: opts.audit,
    });
    guards.set(id, g);
    g.start();
  }
}

/** 按链路记录心跳（供排障：runtime/link-heartbeat.jsonl，超过 2MB 就滚动，只留最近 800 行） */
export function appendHeartbeat(runtimeDir: string, row: Record<string, unknown>): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const file = join(runtimeDir, 'link-heartbeat.jsonl');
    appendFileSync(file, JSON.stringify({ at: Date.now(), ...row }) + '\n', 'utf8');
    rotateJsonl(file, 2 * 1024 * 1024, 800);
  } catch {
    /* ignore */
  }
}
