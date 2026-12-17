/**
 * 回复门（时间性第二根柱子）：决定「现在这条消息，她是以什么状态接的」。
 *
 * 修复的核心问题：原来的回复链路 24 小时恒等——不看钟点、不看疲劳、不看有没有在生气，
 * 300–1500ms 随机抖动就当作「人味」。这里把内部状态变成**有代价的在场**：
 *  - 睡着 → 先愣一会儿再回，话很短，语气是被吵醒的；
 *  - 很困 / 节律低谷 → 明显变短、变慢；
 *  - 赌气 / 刚被冒犯 → 冷一点、短一点、慢一点；
 *  - 清醒 → 正常。
 *
 * 只做决策与等待，不发消息；prompt 侧由 pipeline 消费 tone/maxChars，
 * 通道侧由 platform3bot/ingest/platform1im 消费 delayMs。
 */

import type { Engine } from './pipeline.ts';
import { MoodBook } from './mood.ts';
import { circadianAt, sleepWindowFrom, shouldSleep, circadianLine, type Circadian } from './circadian.ts';

export type PresenceMode = 'awake' | 'drowsy' | 'sleeping' | 'sulking';

export interface Presence {
  mode: PresenceMode;
  /** 为什么是这个状态（诊断/审计用，也写进 prompt 给模型参考） */
  reason: string;
  /** 这条回复之前该等多久（毫秒） */
  delayMs: number;
  /** 回复长度上限（0 = 不限） */
  maxChars: number;
  /** 注入 system 的一行状态描述 */
  tone: string;
  at: number;
  circadian: { phase: string; alertness: number; isNight: boolean; label: string };
}

export interface PresenceInput {
  now?: number;
  scopeType?: string;
  isOwner?: boolean;
  platform?: string;
}

export interface PresenceValues {
  enabled: boolean;
  wakeDelaySec: number;
  sulkDelaySec: number;
  drowsyDelaySec: number;
  sleepReplyMaxChars: number;
  sulkReplyMaxChars: number;
  drowsyReplyMaxChars: number;
  sleepRest: number;
  deepSleepRest: number;
  grudgeHours: number;
}

export function presenceValues(values: Record<string, unknown>): PresenceValues {
  const num = (k: string, d: number) => {
    const n = Number(values[k] ?? d);
    return Number.isFinite(n) ? n : d;
  };
  const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
  return {
    enabled: values['presence.enabled'] !== false,
    wakeDelaySec: clamp(num('presence.wakeDelaySec', 40), 0, 600),
    sulkDelaySec: clamp(num('presence.sulkDelaySec', 12), 0, 600),
    drowsyDelaySec: clamp(num('presence.drowsyDelaySec', 4), 0, 120),
    sleepReplyMaxChars: clamp(num('presence.sleepReplyMaxChars', 40), 8, 400),
    sulkReplyMaxChars: clamp(num('presence.sulkReplyMaxChars', 60), 8, 400),
    drowsyReplyMaxChars: clamp(num('presence.drowsyReplyMaxChars', 90), 8, 400),
    sleepRest: clamp(num('circadian.sleepRest', 0.4), 0, 1),
    deepSleepRest: clamp(num('circadian.deepSleepRest', 0.32), 0, 1),
    grudgeHours: clamp(num('mood.grudgeHours', 6), 0.5, 48),
  };
}

export function isGrudgeActive(mood: { grudgeUntil?: number }, now = Date.now()): boolean {
  return Number(mood?.grudgeUntil ?? 0) > now;
}

/**
 * 计算这一刻的回复姿态。失败一律降级为 awake（回复链路不能因为状态读不出来就断）。
 */
export async function replyPresence(engine: Engine, input: PresenceInput = {}): Promise<Presence> {
  const now = Number(input.now ?? Date.now());
  const awake: Presence = {
    mode: 'awake',
    reason: '清醒',
    delayMs: 0,
    maxChars: 0,
    tone: '',
    at: now,
    circadian: { phase: 'day', alertness: 1, isNight: false, label: '' },
  };
  let pv: PresenceValues;
  try {
    pv = presenceValues((await engine.settings.load()).values);
  } catch {
    return awake;
  }
  if (!pv.enabled) return awake;

  const st = engine.agencyState();
  const rest = Number(st.drive.rest ?? 0.5);
  const circ: Circadian = circadianAt(now, sleepWindowFrom((await engine.settings.load().catch(() => null))?.values ?? {}));
  awake.circadian = { phase: circ.phase, alertness: circ.alertness, isNight: circ.isNight, label: circ.label };

  let mood: { blockedUntilReply?: boolean; sulkUntil?: number; grudgeUntil?: number } = {};
  try {
    mood = await new MoodBook(engine.store.memoryRoot).load();
  } catch {
    mood = {};
  }

  const sleeping = shouldSleep(rest, circ, { sleepRest: pv.sleepRest, deepSleepRest: pv.deepSleepRest });
  const grudge = isGrudgeActive(mood, now);
  const sulking = grudge || mood.blockedUntilReply === true || Number(mood.sulkUntil ?? 0) > now;
  const drowsy = !sleeping && (rest >= 0.62 || circ.alertness < 0.3);

  // 睡眠时被叫醒：反应慢、还迷糊；群聊里收得更快点（别让整个群等）
  const group = input.scopeType === 'group';
  const jitter = (baseSec: number, spreadSec: number) => Math.round((baseSec + Math.random() * spreadSec) * 1000);

  if (sleeping) {
    const delayMs = group ? Math.min(jitter(pv.wakeDelaySec / 3, 4), 15_000) : jitter(pv.wakeDelaySec, 15);
    return {
      mode: 'sleeping',
      reason: `睡着了（${circ.label}，休息驱力 ${rest.toFixed(2)}）被叫醒`,
      delayMs,
      maxChars: pv.sleepReplyMaxChars,
      tone:
        `[你现在的状态] 你刚被消息吵醒（${circ.label}），还迷糊、有点不耐烦，也不太想多聊。` +
        `只回很短的一两句（不超过 ${pv.sleepReplyMaxChars} 字），别长篇大论、别热情、不要客服腔。` +
        `如果对方没有急事，可以直说你在睡，明天再说。`,
      at: now,
      circadian: awake.circadian,
    };
  }

  if (sulking) {
    return {
      mode: 'sulking',
      reason: grudge ? '还在为刚才那句话不舒服' : '主动了没人接，正端着',
      delayMs: jitter(pv.sulkDelaySec, 8),
      maxChars: pv.sulkReplyMaxChars,
      tone:
        `[你现在的状态] 你心里还有点不舒服（${grudge ? '刚才对方的语气让你不快' : '主动找过对方却没被接住'}），` +
        `所以这次回得慢、话也短一点。可以冷淡、可以只回半句、可以点一句你不高兴，` +
        `但不要装没事，也不要吵架——不超过 ${pv.sulkReplyMaxChars} 字。`,
      at: now,
      circadian: awake.circadian,
    };
  }

  if (drowsy) {
    return {
      mode: 'drowsy',
      reason: rest >= 0.62 ? `很困（休息 ${rest.toFixed(2)}）` : `节律低谷（${circ.label}）`,
      delayMs: jitter(pv.drowsyDelaySec, 4),
      maxChars: pv.drowsyReplyMaxChars,
      tone: `[你现在的状态] 你有点困/有点乏（${circadianLine(circ, rest)}）。回答可以短一些、慢一点，别硬撑着长篇输出。`,
      at: now,
      circadian: awake.circadian,
    };
  }

  return { ...awake, circadian: awake.circadian };
}

/**
 * 通道侧等待：把「她还睡着」变成真实的延迟。
 * 上限保护（默认 90s）避免平台等待超时；测试可用 PERSONA_NO_PRESENCE_DELAY=1 关闭。
 */
export async function waitPresence(delayMs: number, opts: { capMs?: number } = {}): Promise<number> {
  const ms = Math.max(0, Math.min(Number(opts.capMs ?? 90_000), Number(delayMs) || 0));
  if (ms < 500) return 0;
  if (process.env.PERSONA_NO_PRESENCE_DELAY === '1') return 0;
  await new Promise<void>((r) => {
    const t = setTimeout(r, ms) as unknown as { unref?: () => void };
    t.unref?.();
  });
  return ms;
}

/** 内部空闲循环用：现在是不是「该睡觉/别主动找人」的时段 */
export function nightQuietForSocial(c: Circadian, rest: number, pv?: { sleepRest?: number; deepSleepRest?: number }): boolean {
  return shouldSleep(rest, c, pv ?? {});
}
