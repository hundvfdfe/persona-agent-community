/**
 * 昼夜节律（时间性第一根柱子）：把「钟点」变成行为层真正会消费的状态。
 *
 * 存在的理由：人不是 24 小时等功率的机器。凌晨三点被叫醒和一个下午三点被叫，
 * 回复的意愿、长度、语气、以及「要不要主动找人」都不同。这个模块只负责把
 * 时间折算成两个 0..1 的量（清醒度 alertness / 睡眠压力 sleepPressure），
 * 由 presence.ts（回不回、怎么回）与 idle/proactive（要不要找人）消费。
 *
 * 纯函数、不读盘、不依赖 Engine，便于单测。
 */

export interface Circadian {
  /** 当天 0 点起的分钟数 */
  minutes: number;
  hour: number;
  phase: 'deep-night' | 'dawn' | 'morning' | 'day' | 'evening' | 'night';
  /** 是否在「作息睡眠窗」内（默认 00:30–07:30，可配） */
  isNight: boolean;
  /** 是否处于深夜（00:00–05:00） */
  isDeepNight: boolean;
  /** 清醒度 0..1（越高越精神） */
  alertness: number;
  /** 睡眠压力 0..1（越高越困） */
  sleepPressure: number;
  /** 中文标签（给 prompt / 控制台用） */
  label: string;
}

export interface SleepWindow {
  enabled: boolean;
  startMin: number;
  endMin: number;
}

const DAY = 24 * 60;

export function minutesOfDay(now: number): number {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

/** 解析 "HH:MM" → 当天分钟数；非法返回 fallback */
export function parseHHMM(raw: unknown, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return fallback;
  return h * 60 + mi;
}

/** 分钟窗口判定：支持跨天（start > end） */
export function inMinuteWindow(cur: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 从设置里读作息睡眠窗（circadian.*）；缺省 00:30–07:30，circadian.enabled=false 时关闭 */
export function sleepWindowFrom(values: Record<string, unknown>): SleepWindow {
  return {
    enabled: values['circadian.enabled'] !== false,
    startMin: parseHHMM(values['circadian.sleepStart'], 0 * 60 + 30),
    endMin: parseHHMM(values['circadian.sleepEnd'], 7 * 60 + 30),
  };
}

/* 控制点：分钟 → 值，线性插值（比三角函数更可控，也更好审） */
const ALERTNESS_POINTS: Array<[number, number]> = [
  [0, 0.12],
  [5 * 60, 0.15],
  [7 * 60, 0.55],
  [9 * 60, 0.85],
  [12 * 60, 0.92],
  [14 * 60, 0.78],
  [16 * 60, 0.84],
  [19 * 60, 0.88],
  [21 * 60, 0.70],
  [23 * 60, 0.40],
  [DAY, 0.12],
];

const PRESSURE_POINTS: Array<[number, number]> = [
  [0, 0.95],
  [5 * 60, 1.0],
  [7 * 60, 0.45],
  [9 * 60, 0.12],
  [12 * 60, 0.05],
  [16 * 60, 0.10],
  [21 * 60, 0.08],
  [23 * 60, 0.55],
  [DAY, 0.95],
];

function interp(points: Array<[number, number]>, minutes: number): number {
  const x = Math.max(0, Math.min(DAY, minutes));
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i];
    if (x <= x1) {
      const [x0, y0] = points[i - 1];
      const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
      return Math.round((y0 + (y1 - y0) * t) * 1000) / 1000;
    }
  }
  return points[points.length - 1][1];
}

function phaseOf(minutes: number): Circadian['phase'] {
  if (minutes < 5 * 60) return 'deep-night';
  if (minutes < 7 * 60) return 'dawn';
  if (minutes < 11 * 60) return 'morning';
  if (minutes < 17 * 60) return 'day';
  if (minutes < 22 * 60) return 'evening';
  return 'night';
}

const PHASE_LABEL: Record<Circadian['phase'], string> = {
  'deep-night': '深夜',
  dawn: '清早',
  morning: '上午',
  day: '白天',
  evening: '傍晚',
  night: '夜里',
};

/** 计算这一时刻的节律状态 */
export function circadianAt(now: number, win?: SleepWindow): Circadian {
  const minutes = minutesOfDay(now);
  const phase = phaseOf(minutes);
  const w = win ?? { enabled: true, startMin: 30, endMin: 7 * 60 + 30 };
  const isNight = w.enabled && inMinuteWindow(minutes, w.startMin, w.endMin);
  return {
    minutes,
    hour: Math.floor(minutes / 60),
    phase,
    isNight,
    isDeepNight: minutes < 5 * 60,
    alertness: interp(ALERTNESS_POINTS, minutes),
    sleepPressure: interp(PRESSURE_POINTS, minutes),
    label: PHASE_LABEL[phase],
  };
}

/**
 * 该不该睡：以「钟点」为主，体力耗尽只作白天兜底。
 * rest 是驱力里的休息值（0..1），现在已经跟随昼夜节律，不再随在线时长无限累积。
 */
export function shouldSleep(rest: number, c: Circadian, opts: { sleepRest?: number; deepSleepRest?: number } = {}): boolean {
  const nightGate = Number(opts.sleepRest ?? 0.4);
  const deepGate = Number(opts.deepSleepRest ?? 0.32);
  // 白天只有真的撑不住（接近 1）才睡；否则按作息窗走，避免傍晚 19 点就「困到睡过去」。
  if (rest >= 0.97) return true;
  if (!c.isNight) return false;
  if (c.isDeepNight && rest >= deepGate) return true;
  return rest >= nightGate;
}

/** 给人看的节律摘要（prompt / 控制台） */
export function circadianLine(c: Circadian, rest: number): string {
  const sleep = rest >= 0.85 ? '已经困到撑不住了' : rest >= 0.65 ? '很困' : rest >= 0.4 ? '有点乏' : '精神还行';
  return `[身体] ${c.label}（清醒度 ${c.alertness.toFixed(2)}，睡眠压力 ${c.sleepPressure.toFixed(2)}）· ${sleep}`;
}
