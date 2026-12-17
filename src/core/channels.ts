/**
 * 通道总控（社区版）：后台循环（主动 / 空闲 / 定时巩固 / 语音休眠 / 本地模型链路心跳）+ 平台能力查询。
 *
 * 本版**不内置任何平台适配器**：
 *  - 平台左侧（私信收发 / 发布 / 内容发现）一律通过 connectors/ 里的通用连接器完成；
 *  - 这里的 listChannels() 只回答「有没有连接器声明接管这个平台」（capabilities().platforms 里写了 platform1/2/3/4）；
 *  - 连接器的 receive 入站由 server.ts 的 startConnectorBridges() 负责；出站由 ingest.ts 的 send()/sendMedia() 交给连接器。
 */

import type { Engine } from './pipeline.ts';
import type { PlatformIngest } from './ingest.ts';
import { platformOn, offReason } from './platgate.ts';
import { runConsolidation, shouldConsolidate, lastConsolidation } from './consolidate.ts';
import { startAllLinks, stopAllLinks, guardsSnapshot, type LinkSnapshot } from './linkguard.ts';
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dueRelays } from './relay.ts';

/** 进程是否还活着（Windows / POSIX 都可用：signal 0 只是探测，不真发信号） */
function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let lastSwapStaleLogAt = 0;

/** 「ComfyUI 让出主模型」锁是否还生效：出图/唱歌期间别把主模型拉回来，含陈旧锁自动清理。 */
export async function swapLockActive(engine: Engine): Promise<{ active: boolean; stale?: boolean; note?: string }> {
  const file = join(engine.store.runtimeDir, 'comfy-swap.lock');
  if (!existsSync(file)) return { active: false };
  let at = 0;
  let pid = 0;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { at?: number; pid?: number };
    at = Number(j.at ?? 0);
    pid = Number(j.pid ?? 0);
  } catch {
    /* 半截写入/坏 JSON → 按陈旧处理 */
  }
  let maxMin = 30;
  try {
    maxMin = Math.max(5, Number((await engine.settings.load()).values['comfy.swapLockMaxMin'] ?? 30));
  } catch {
    /* 设置读不到就用默认 */
  }
  const ageMs = at ? Date.now() - at : Number.POSITIVE_INFINITY;
  const reason = !at ? '锁文件没有时间戳' : !pid ? '锁文件没有 pid' : !pidAlive(pid) ? `持有进程 ${pid} 已退出` : ageMs > maxMin * 60_000 ? `锁已 ${Math.round(ageMs / 60_000)} 分钟未释放` : '';
  if (reason) {
    try {
      unlinkSync(file);
    } catch {
      /* 删不动就算了，下次再判 */
    }
    if (Date.now() - lastSwapStaleLogAt > 10 * 60_000) {
      lastSwapStaleLogAt = Date.now();
      try {
        appendFileSync(join(engine.store.runtimeDir, 'proactive-run.jsonl'), JSON.stringify({ at: Date.now(), decision: 'stale_swap_lock_cleared', pid, ageMin: at ? Math.round(ageMs / 60_000) : null, why: reason }) + '\n', 'utf8');
      } catch {
        /* 日志写不了不影响主流程 */
      }
    }
    return { active: false, stale: true, note: reason };
  }
  return { active: true, note: `出图中（${Math.round(ageMs / 60_000)} 分钟）` };
}

/** 通道适配器加载失败记录（社区版没有内置适配器，恒为空） */
export function channelLoadErrors(): Record<string, string> {
  return {};
}

// ── 统一能力注册/查询（只反映「连接器有没有声明接管该平台」）──────────────────

export type ChannelId = 'platform3' | 'platform4' | 'platform2' | 'platform1';

export interface ChannelCapability {
  id: ChannelId;
  label: string;
  /** 用户有没有在设置里打开（conn.<id>.enabled） */
  enabled: boolean;
  /** 有没有连接器声明接管该平台（capabilities().platforms 里包含它） */
  available: boolean;
  /** 机器可读原因：ok / connector_missing / disabled */
  reason: string;
  detail?: string;
  connected?: boolean;
  offReason?: string;
}

const CHANNEL_LABEL: Record<ChannelId, string> = { platform3: '平台3', platform4: '平台4', platform2: '平台2', platform1: '平台1' };
const CHANNEL_IDS: ChannelId[] = ['platform3', 'platform4', 'platform2', 'platform1'];

/** 连接器声明的平台接管表：platform -> 连接器 id 列表 */
export async function connectorPlatforms(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  try {
    const { describeConnectors } = await import('./connectors/registry.ts');
    for (const c of await describeConnectors()) {
      const plats = Array.isArray(c.capabilities?.platforms) ? c.capabilities.platforms : [];
      for (const p of plats) {
        const k = String(p);
        if (!out[k]) out[k] = [];
        out[k].push(String(c.id));
      }
    }
  } catch {
    /* 连接器目录读不到 = 没有任何平台被接管 */
  }
  return out;
}

/**
 * 每个平台的能力快照：`{id, enabled, available, reason}`。
 * available=true 表示有连接器声明接管它（连接器自己的健康度看 /connector/doctor）。
 */
export async function listChannels(engine: Engine): Promise<ChannelCapability[]> {
  const v = (await engine.settings.load()).values;
  const claimed = await connectorPlatforms();
  const out: ChannelCapability[] = [];
  for (const id of CHANNEL_IDS) {
    const enabled = platformOn(v, id);
    const owners = claimed[id] ?? [];
    const cap: ChannelCapability = {
      id,
      label: CHANNEL_LABEL[id],
      enabled,
      available: owners.length > 0,
      reason: owners.length > 0 ? 'ok' : 'connector_missing',
      connected: owners.length > 0,
      detail: owners.length > 0 ? `由连接器接管：${owners.join(', ')}` : '未安装接管该平台的连接器（见 docs/CONNECTORS.md）',
    };
    if (!enabled) cap.offReason = offReason(v, id);
    out.push(cap);
  }
  return out;
}

/** 该平台现在能不能自动跑（有连接器接管 + 用户启用）。 */
export async function channelUsable(engine: Engine, id: ChannelId): Promise<{ usable: boolean; reason: string }> {
  const cap = (await listChannels(engine)).find((c) => c.id === id);
  if (!cap) return { usable: false, reason: 'unknown_platform' };
  if (!cap.enabled) return { usable: false, reason: 'disabled' };
  if (!cap.available) return { usable: false, reason: cap.reason };
  return { usable: true, reason: cap.reason };
}

/** 本版没有通道级出站实现：出站统一走 ingest.ts（连接器 send → 通用 webhook 桥）。 */
export async function sendTextViaChannel(_platform: string, _engine: Engine, _chatId: string, _text: string): Promise<{ ok: boolean; messageId?: string; error?: string } | null> {
  return null;
}

export async function sendMediaViaChannel(
  _platform: string,
  _engine: Engine,
  _chatId: string,
  _media: { kind: string; path: string },
): Promise<{ ok: boolean; messageId?: string; error?: string } | null> {
  return null;
}

let ingest: PlatformIngest | null = null;
let activeEngine: Engine | null = null;
let proactiveTimer: NodeJS.Timeout | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let voiceTimer: NodeJS.Timeout | null = null;
let lastForgetSweepAt = 0;
let lastImpressionAt = 0;
let lastStickerTagAt = 0;

/** 兼容旧接口：本版没有内置协议端轮询（连接器 receive 由 server.ts 的 startConnectorBridges 负责） */
export function startPlatform4Tx(_engine: Engine): void {
  void _engine;
}
export function stopPlatform4Tx(): void {}

/** 掉线风险状态（纯函数 + 持久化；供控制台/测试复用） */
export interface Platform3RiskAlertState {
  active: boolean;
  hint: string;
  since: number;
  alerted: boolean;
  alertedAt: number;
  lastReason: string;
}

const EMPTY_RISK_STATE: Platform3RiskAlertState = { active: false, hint: '', since: 0, alerted: false, alertedAt: 0, lastReason: '' };
let platform3RiskState: Platform3RiskAlertState = { ...EMPTY_RISK_STATE };
let nextCheckAt = 0;
let idleNextAt = 0;

export function loadPlatform3RiskState(engine: Engine): Platform3RiskAlertState {
  try {
    const j = JSON.parse(readFileSync(join(engine.store.runtimeDir, 'platform3-risk-alert.json'), 'utf8')) as Partial<Platform3RiskAlertState>;
    return {
      active: j?.active === true,
      hint: String(j?.hint ?? ''),
      since: Number(j?.since ?? 0) || 0,
      alerted: j?.alerted === true,
      alertedAt: Number(j?.alertedAt ?? 0) || 0,
      lastReason: String(j?.lastReason ?? ''),
    };
  } catch {
    return { ...EMPTY_RISK_STATE };
  }
}

export function savePlatform3RiskState(engine: Engine, s: Platform3RiskAlertState): void {
  try {
    mkdirSync(engine.store.runtimeDir, { recursive: true });
    writeFileSync(join(engine.store.runtimeDir, 'platform3-risk-alert.json'), JSON.stringify(s, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

/** 掉线原因分类（纯函数）：网络断了 / 被风控踢下线 / 其他 */
export function classifyPlatform3Risk(reason: string): 'network' | 'kicked' | 'offline' {
  const s = String(reason ?? '');
  if (/1006514|网络/.test(s)) return 'network';
  if (/风控|下线|踢/.test(s)) return 'kicked';
  return 'offline';
}

export function platform3AlertTitle(reason: string): string {
  const kind = classifyPlatform3Risk(reason);
  return kind === 'network' ? '平台3 网络断开' : kind === 'kicked' ? '平台3 账号被风控踢下线' : '平台3 掉线';
}

export function platform3RiskReduce(prev: Platform3RiskAlertState, now: number, probe: { ok: boolean; hint?: string }): { shouldAlert: boolean; title: string; next: Platform3RiskAlertState } {
  const hint = String(probe?.hint ?? '');
  if (probe?.ok) {
    return { shouldAlert: false, title: '', next: { active: false, hint: '', since: 0, alerted: false, alertedAt: prev.alertedAt, lastReason: prev.lastReason } };
  }
  const shouldAlert = prev.alerted !== true;
  return {
    shouldAlert,
    title: platform3AlertTitle(hint),
    next: { active: true, hint, since: prev.active && prev.since > 0 ? prev.since : now, alerted: true, alertedAt: shouldAlert ? now : prev.alertedAt, lastReason: hint },
  };
}

export function platform3RiskStatus(): { active: boolean; hint: string; since: number; alerted: boolean; alertedAt: number; lastReason: string } {
  return { active: platform3RiskState.active, hint: platform3RiskState.hint, since: platform3RiskState.since, alerted: platform3RiskState.alerted, alertedAt: platform3RiskState.alertedAt, lastReason: platform3RiskState.lastReason };
}

/* ---------------- 主动循环 ---------------- */

let currentIntervalMs = 0;

export function proactiveStatus(): { running: boolean; nextCheckAt: number; intervalMin: number } {
  return { running: !!proactiveTimer, nextCheckAt, intervalMin: Math.round((currentIntervalMs || 0) / 60_000) };
}

async function proactiveLoop(engine: Engine): Promise<void> {
  if (proactiveTimer) return;
  const tick = async () => {
    try {
      await engine.maintainProactiveQueue().catch(() => undefined);
      if ((await swapLockActive(engine)).active) {
        nextCheckAt = Date.now() + Math.max(60_000, currentIntervalMs || 20 * 60_000);
        return;
      }
      const v = (await engine.settings.load()).values;
      const intervalMin = Math.max(1, Number(v['proactive.intervalMin'] ?? 30));
      currentIntervalMs = intervalMin * 60_000;
      const dueRelay = dueRelays(engine.store.runtimeDir, Date.now()).length > 0;
      if (dueRelay || Date.now() >= nextCheckAt) {
        nextCheckAt = Date.now() + currentIntervalMs;
        if (v['proactive.auto'] === true) await engine.proactiveTick();
      }
    } catch (e) {
      try {
        appendFileSync(join(engine.store.runtimeDir, 'proactive-run.jsonl'), JSON.stringify({ at: Date.now(), decision: 'tick_error', error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }) + '\n', 'utf8');
      } catch {
        /* 日志写不了也不能让循环停 */
      }
    }
  };
  proactiveTimer = setInterval(() => void tick(), 30_000);
  void tick();
}

/* ---------------- 存储上限巡检 ---------------- */

function capDirs(values: Record<string, unknown>): Array<{ rel: string; keep: number; maxBytes: number }> {
  const num = (k: string, d: number) => Math.max(1, Number(values[k] ?? d) || d);
  return [
    { rel: 'media_library/comfy', keep: num('limits.comfyKeep', 12), maxBytes: 600 * 1024 * 1024 },
    { rel: 'media_library/voice', keep: num('limits.voiceKeep', 150), maxBytes: 120 * 1024 * 1024 },
    { rel: 'runtime/dynamic', keep: num('limits.dynamicKeep', 2), maxBytes: 400 * 1024 * 1024 },
    { rel: 'runtime/textcard', keep: num('limits.textcardKeep', 30), maxBytes: 40 * 1024 * 1024 },
  ];
}

/** 生成类图片/视频/临时媒体必须有上限，超了自动删最旧的。只清理本地目录，不含任何平台数据。 */
export async function enforceCaps(engine: Engine): Promise<void> {
  const { pruneDirBudget } = await import('./retention.ts');
  const root = engine.store.memoryRoot;
  const rt = engine.store.runtimeDir;
  const values = (await engine.settings.load()).values;
  for (const c of capDirs(values)) {
    try {
      pruneDirBudget(join(root, c.rel), { keep: c.keep, maxBytes: c.maxBytes });
    } catch {
      /* 单个目录失败不影响其它目录 */
    }
  }
  try {
    const { tmpdir } = await import('node:os');
    pruneDirBudget(join(tmpdir(), 'persona-inbound-img'), { keep: 16, maxBytes: 64 * 1024 * 1024 });
    pruneDirBudget(join(tmpdir(), 'persona-out'), { keep: 8, maxBytes: 64 * 1024 * 1024 });
  } catch {
    /* ignore */
  }
  // ComfyUI 自己的输出目录不在 memoryRoot 下：limits.comfyOutputDir 手填优先，其次 comfy.dir 推导
  try {
    const { comfyOutputDirs } = await import('./services.ts');
    const keep = Math.max(5, Number(values['limits.comfyUiKeep'] ?? 120) || 120);
    const maxBytes = Math.max(0, Number(values['limits.comfyUiMB'] ?? 1200) || 0) * 1024 * 1024;
    const videoKeep = Math.max(1, Number(values['limits.comfyUiVideoKeep'] ?? 20) || 20);
    for (const dir of comfyOutputDirs(String(values['limits.comfyOutputDir'] ?? ''), String(values['comfy.dir'] ?? ''))) {
      pruneDirBudget(dir, { keep, maxBytes });
      pruneDirBudget(join(dir, 'video'), { keep: videoKeep, maxBytes });
    }
  } catch {
    /* Comfy 没装或目录不存在就跳过 */
  }
  void rt;
}

/* ---------------- 空闲循环（记忆/情绪/日程/本地模型节电；全部本地逻辑） ---------------- */

async function idleLoop(engine: Engine): Promise<void> {
  {
    const nowF = Date.now();
    if (nowF - lastForgetSweepAt > 2 * 60 * 60 * 1000) {
      lastForgetSweepAt = nowF;
      void (async () => {
        if ((await swapLockActive(engine)).active) return;
        try {
          const { forgetSweep } = await import('./consolidate.ts');
          const vf = (await engine.settings.load()).values as unknown as Record<string, unknown>;
          const r = await forgetSweep(engine.store, vf, Date.now());
          if (r.compressed || r.purged) {
            await engine.store.audit({ at: Date.now(), type: 'config', scope: 'memory', detail: { action: 'forget_sweep', compressed: r.compressed, purged: r.purged } }).catch(() => undefined);
          }
        } catch {
          /* 清扫失败不影响对话 */
        }
      })();
    }
  }
  {
    const nowS = Date.now();
    if (nowS - lastStickerTagAt > 3 * 60 * 60 * 1000) {
      lastStickerTagAt = nowS;
      void (async () => {
        if ((await swapLockActive(engine)).active) return;
        try {
          const { retagStickers } = await import('./stickers.ts');
          await retagStickers(engine, { limit: 5, useVision: true });
        } catch {
          /* 补标失败不影响对话 */
        }
      })();
    }
  }
  {
    const nowI = Date.now();
    if (nowI - lastImpressionAt > 20 * 60 * 1000) {
      lastImpressionAt = nowI;
      void (async () => {
        if ((await swapLockActive(engine)).active) return;
        try {
          const { refreshImpressions } = await import('./persona-impressions.ts');
          await refreshImpressions(engine, { limit: 1 });
        } catch {
          /* 写印象失败不影响对话 */
        }
      })();
    }
  }
  if (idleTimer) return;
  let lastShotSweep = 0;
  let lastLonelyCheck = 0;
  let lastCapsAt = 0;
  let lastModelIdleCheckAt = 0;
  const tick = async () => {
    try {
      if ((await swapLockActive(engine)).active) {
        idleNextAt = Date.now() + 60_000;
        return;
      }
      const st = engine.idleStatus();
      idleNextAt = st.nextAt;
      if (Date.now() >= idleNextAt) {
        const r = await engine.idleTick();
        idleNextAt = Number((r as { nextAt?: number }).nextAt ?? Date.now() + 10 * 60_000);
      }
      try {
        const d = await engine.drainBusyPending();
        if (d.replayed > 0) idleNextAt = Math.min(idleNextAt, Date.now() + 30_000);
      } catch {
        /* 补回失败不影响空闲循环 */
      }
      try {
        await engine.agendaTick();
      } catch {
        /* 日程轮询失败不影响空闲循环 */
      }
      try {
        const vv = (await engine.settings.load()).values;
        const hour = Number(vv['summary.hour'] ?? 20);
        if (new Date().getHours() >= hour) await engine.eveningSummary();
      } catch {
        /* 晚间总结失败不影响其它循环 */
      }
      try {
        const vv = (await engine.settings.load()).values;
        const hour = Number(vv['summary.hour'] ?? 20);
        if (new Date().getHours() >= hour && typeof (engine as { eveningShareOnce?: unknown }).eveningShareOnce === 'function') await engine.eveningShareOnce();
      } catch {
        /* 分享失败不影响其它循环 */
      }
      try {
        const vv = (await engine.settings.load()).values;
        if (vv['agency.selfPlanEnabled'] !== false && new Date().getHours() >= 21) {
          const gatePath = join(engine.store.runtimeDir, 'goals-plan.json');
          let day = '';
          let count = 0;
          try {
            const g = JSON.parse(readFileSync(gatePath, 'utf8')) as { day?: string; count?: number };
            day = String(g.day ?? '');
            count = Number(g.count ?? 0);
          } catch {
            /* 没文件=今天没跑过 */
          }
          const today = new Date().toLocaleDateString('sv-SE');
          if (day !== today || count === 0) {
            await engine.selfPlan({ drives: {}, mood: '夜里安静，自己想点事', name: '', now: Date.now() });
          }
        }
      } catch {
        /* 自省失败不影响其它循环 */
      }
      if (Date.now() - lastLonelyCheck > 30 * 60_000) {
        lastLonelyCheck = Date.now();
        try {
          await engine.lonelinessTick();
        } catch {
          /* 情绪结算失败不影响空闲循环 */
        }
      }
      if (Date.now() - lastShotSweep > 3_600_000) {
        lastShotSweep = Date.now();
        try {
          const { sweepScreenshotDirs } = await import('./retention.ts');
          const root = engine.store.memoryRoot;
          const r = sweepScreenshotDirs([root, join(root, 'runtime')], { maxAgeMs: 24 * 3_600_000, keepPerDir: 1 });
          if (r.removed > 0) {
            await engine.store.audit({ at: Date.now(), type: 'config', scope: 'retention', detail: { action: 'sweep_shots', removed: r.removed, mb: Number((r.bytes / 1048576).toFixed(2)) } }).catch(() => undefined);
          }
        } catch {
          /* 清扫失败不影响空循环 */
        }
      }
      if (Date.now() - lastCapsAt > 30 * 60_000) {
        lastCapsAt = Date.now();
        try {
          await enforceCaps(engine);
        } catch {
          /* 巡检失败不影响其它循环 */
        }
      }
      if (Date.now() - lastModelIdleCheckAt > 2 * 60_000) {
        lastModelIdleCheckAt = Date.now();
        try {
          const vm = (await engine.settings.load()).values;
          const { activeProvider } = await import('./settings.ts');
          const mainModel = String(activeProvider(vm).model || vm['provider.model'] || '').trim();
          if (vm['provider.idleUnload'] !== false && mainModel) {
            const { modelIdleTick } = await import('./provider.ts');
            const r = await modelIdleTick({ model: mainModel, idleMin: Number(vm['timing.modelIdleMin'] ?? vm['provider.idleUnloadMin'] ?? 5), baseUrl: activeProvider(vm).baseUrl });
            if (r.unloaded) {
              await engine.store.audit({ at: Date.now(), type: 'config', scope: 'provider', detail: { action: 'idle_unload', model: mainModel, detail: r.detail } }).catch(() => undefined);
            }
          }
          const { stopComfyIfIdle } = await import('./services.ts');
          const c = await stopComfyIfIdle({ idleMin: Number(vm['comfy.idleKillMin'] ?? 10), enabled: vm['comfy.autoStart'] !== false }).catch(() => ({ ok: false, skipped: 'error', killed: false, detail: '' }));
          if (c.killed) {
            await engine.store.audit({ at: Date.now(), type: 'config', scope: 'comfy', detail: { action: 'idle_kill', detail: c.detail } }).catch(() => undefined);
          }
        } catch {
          /* 卸载失败不影响其它循环 */
        }
      }
    } catch {
      /* ignore */
    }
  };
  idleTimer = setInterval(() => void tick(), 60_000);
  void tick();
}

export function idleStatus(): { running: boolean; nextAt: number } {
  return { running: !!idleTimer, nextAt: idleNextAt };
}

/* ---------------- 定时巩固（bg.consolidateAt 窗口；60 秒问一次） ---------------- */

let consolidateTimer: NodeJS.Timeout | null = null;
let consolidateRunning = false;
let consolidateNextAt = 0;

export interface ConsolidateState {
  lastRunAt: number;
  lastRunId: string;
  lastTrigger: string;
  nextAt: number;
  catchup?: boolean;
  error?: string;
}

export interface ConsolidateStatus {
  lastRunAt: number;
  lastTrigger: string;
  nextAt: number;
  running: boolean;
}

function consolidateStateFile(engine: Engine): string {
  return join(engine.store.runtimeDir, 'consolidate-state.json');
}

function readConsolidateState(engine: Engine): ConsolidateState {
  try {
    const raw = JSON.parse(readFileSync(consolidateStateFile(engine), 'utf8')) as Partial<ConsolidateState>;
    return {
      lastRunAt: Number(raw.lastRunAt ?? 0) || 0,
      lastRunId: String(raw.lastRunId ?? ''),
      lastTrigger: String(raw.lastTrigger ?? ''),
      nextAt: Number(raw.nextAt ?? 0) || 0,
      catchup: raw.catchup === true,
      error: raw.error ? String(raw.error) : undefined,
    };
  } catch {
    return { lastRunAt: 0, lastRunId: '', lastTrigger: '', nextAt: 0 };
  }
}

function writeConsolidateState(engine: Engine, st: ConsolidateState): void {
  try {
    mkdirSync(engine.store.runtimeDir, { recursive: true });
    writeFileSync(consolidateStateFile(engine), JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2), 'utf8');
  } catch {
    /* 状态文件写不了不影响巩固本身 */
  }
}

async function lastConsolidateAt(engine: Engine, st: ConsolidateState): Promise<number> {
  let last = Number(st.lastRunAt) > 0 ? Number(st.lastRunAt) : 0;
  try {
    const prev = await lastConsolidation(engine.store);
    last = Math.max(last, Number(prev?.at ?? 0) || 0);
  } catch {
    /* 读不到历史就只信状态文件 */
  }
  return last;
}

async function consolidationLoop(engine: Engine): Promise<void> {
  if (consolidateTimer) return;
  const tick = async () => {
    if (consolidateRunning) return;
    try {
      const v = (await engine.settings.load()).values;
      const st = readConsolidateState(engine);
      const lastRunAt = await lastConsolidateAt(engine, st);
      const decision = shouldConsolidate(v, Date.now(), lastRunAt);
      consolidateNextAt = decision.nextAt;
      if (!decision.run) {
        if (st.nextAt !== decision.nextAt) writeConsolidateState(engine, { ...st, nextAt: decision.nextAt });
        return;
      }
      consolidateRunning = true;
      const startedAt = Date.now();
      let r: Awaited<ReturnType<typeof runConsolidation>> | null = null;
      let error = '';
      try {
        try {
          const rot = await engine.store.rotateArchive(Number(v?.['archive.hotDays'] ?? 90));
          if (rot.moved > 0) await engine.store.audit({ at: Date.now(), type: 'config', scope: 'archive', detail: { action: 'rotate', moved: rot.moved, cutoff: rot.cutoff } });
        } catch {
          /* 轮转失败不影响巩固 */
        }
        r = await engine.consolidate({ trigger: 'scheduled', catchup: decision.catchup });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const doneAt = Date.now();
      if (error) {
        try {
          await engine.store.audit({ at: doneAt, type: 'evolve', scope: 'consolidation', detail: { trigger: 'scheduled', catchup: decision.catchup, ok: false, error: error.slice(0, 200), startedAt, elapsedMs: doneAt - startedAt } });
        } catch {
          /* 审计失败不影响下一轮 */
        }
      }
      const after = shouldConsolidate(v, doneAt, Number(r?.at ?? doneAt));
      consolidateNextAt = after.nextAt;
      writeConsolidateState(engine, {
        lastRunAt: Number(r?.at ?? doneAt),
        lastRunId: String(r?.runId ?? ''),
        lastTrigger: decision.catchup ? 'scheduled-catchup' : 'scheduled',
        nextAt: after.nextAt,
        catchup: decision.catchup,
        error: error || undefined,
      });
    } catch {
      /* 单次失败不影响下一轮 */
    } finally {
      consolidateRunning = false;
    }
  };
  consolidateTimer = setInterval(() => void tick(), 60_000);
  void tick();
}

export function consolidateStatus(engine: Engine, values: Record<string, unknown>): ConsolidateStatus {
  const st = readConsolidateState(engine);
  let nextAt = Number(st.nextAt ?? 0) || consolidateNextAt || 0;
  if (!nextAt) {
    try {
      nextAt = shouldConsolidate(values, Date.now(), Number(st.lastRunAt ?? 0)).nextAt;
    } catch {
      nextAt = 0;
    }
  }
  return { lastRunAt: Number(st.lastRunAt ?? 0) || 0, lastTrigger: String(st.lastTrigger ?? ''), nextAt, running: consolidateRunning };
}

/** 语音休眠检查：只释放 TTS，不碰主模型 */
async function voiceLoop(engine: Engine): Promise<void> {
  if (voiceTimer) return;
  const tick = async () => {
    try {
      const { voiceIdleTick } = await import('./voice.ts');
      await voiceIdleTick(engine);
    } catch {
      /* ignore */
    }
  };
  voiceTimer = setInterval(() => void tick(), 60_000);
}

/* ---------------- 启动 / 停止 ---------------- */

export async function startChannels(engine: Engine): Promise<{ platform3: { ok: boolean; error?: string } }> {
  activeEngine = engine;
  void import('./dedupe.ts')
    .then(async (m) => {
      const r = await m.dedupeManagedServices().catch(() => null);
      if (r && r.killed.length) {
        await engine.store.audit({ at: Date.now(), type: 'config', scope: 'dedupe', detail: { action: 'killed_duplicates', killed: r.killed } }).catch(() => undefined);
      }
    })
    .catch(() => undefined);
  void import('./voice.ts')
    .then(async (m) => {
      await m.warmVoiceServer(engine).catch(() => undefined);
    })
    .catch(() => undefined);
  // 创建者身份：settings 旧键 → runtime/creator.json（只补空不覆盖，迁完清空旧键）
  try {
    const { migrateCreatorFromSettings } = await import('./creator.ts');
    await migrateCreatorFromSettings(engine);
  } catch {
    /* 迁移失败不阻塞启动 */
  }
  if (!ingest) {
    try {
      const mod = await import('./ingest.ts');
      ingest = new mod.PlatformIngest(engine);
      ingest.startPolling(15000);
    } catch {
      /* ingest 加载失败不影响其它循环 */
    }
  }
  if (!proactiveTimer) void proactiveLoop(engine);
  if (!idleTimer) void idleLoop(engine);
  if (!voiceTimer) void voiceLoop(engine);
  if (!consolidateTimer) void consolidationLoop(engine);

  // 本地模型链路心跳（唯一的链路守护：平台侧由连接器自己负责健康检查 /connector/doctor）
  try {
    const { activeProvider } = await import('./settings.ts');
    const vals = (await engine.settings.load()).values;
    const active = activeProvider(vals);
    const baseUrl = String(active?.baseUrl ?? vals['provider.baseUrl'] ?? '').replace(/\/+$/, '');
    startAllLinks(
      {
        lmstudio: async () => {
          if (!baseUrl) return { ok: false, detail: 'provider_baseUrl_empty' };
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 3000);
          try {
            const res = await fetch(baseUrl + '/models', { signal: ac.signal });
            return { ok: res.ok, detail: res.ok ? '' : 'http_' + res.status };
          } finally {
            clearTimeout(timer);
          }
        },
      },
      {
        intervalMs: 20_000,
        runtimeDir: engine.store.runtimeDir,
        audit: (d) => {
          void engine.store.audit({ at: Date.now(), type: 'config', scope: 'link', detail: d }).catch(() => undefined);
        },
      },
    );
  } catch {
    /* 守护启动失败不影响主流程 */
  }

  return { platform3: { ok: false, error: 'not_built_in' } };
}

/** 社区版不内置任何平台协议端 */
export function get平台3Bot(): Record<string, any> | null {
  return null;
}

/** 进程内单例引擎：插件走统一写入接口（runTurn）时用它 */
export function getEngine(): Engine | null {
  return activeEngine;
}

export function getIngest(): PlatformIngest | null {
  return ingest;
}

export async function stopChannels(): Promise<void> {
  if (proactiveTimer) clearInterval(proactiveTimer);
  proactiveTimer = null;
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = null;
  if (voiceTimer) clearInterval(voiceTimer);
  voiceTimer = null;
  if (consolidateTimer) clearInterval(consolidateTimer);
  consolidateTimer = null;
  consolidateRunning = false;
  stopPlatform4Tx();
  stopAllLinks();
  if (ingest) ingest.stopPolling();
  ingest = null;
  activeEngine = null;
}

export function channelStatus(): { platform3: null; ingest: ReturnType<PlatformIngest['status']> | null } {
  return { platform3: null, ingest: ingest ? ingest.status() : null };
}

export function linksStatus(): LinkSnapshot[] {
  return guardsSnapshot();
}