/**
 * 日程 / 日常计划（独立记忆子系统）
 *
 * 为什么要单独一个模块：
 * 现在的记忆是一个「会遗忘」的池子——fold 折叠、consolidate 巩固、按天休眠清理，
 * 都会让旧条目慢慢衰减。但「明天早上五点叫我起床」「下周三要去面试」这种承诺
 * 恰恰是**最不能淡忘**的东西：它有时间点、到点必须动作、过了就毫无价值。
 * 所以这里单独落一个 JSON 文件（memoryRoot/agenda.json），不进 memory/ 目录，
 * 不被 fold / consolidate / 遗忘曲线扫到，过期即硬删除，不留档。
 *
 * 纯逻辑，不依赖 Engine，便于 tmp/ 下的单测脚本直接 import。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 条目上限：日程不是日记，只留最近的几十件，超出按 due 由远到近淘汰（可用 settings 的 agenda.max 覆盖） */
export const AGENDA_MAX = 20;
/** 提醒到点后的宽限（防止 60 秒轮询抖动刚好错过一秒就丢提醒） */
export const REMINDER_GRACE_MS = 15 * MINUTE;
/** 天生没有时刻的事件，默认在当天 09:00 提一次 */
export const EVENT_DEFAULT_HOUR = 9;

export type AgendaKind = 'reminder' | 'event';

export interface AgendaItem {
  /** 唯一 id（时间戳 + 随机后缀） */
  id: string;
  /** reminder = 带具体时刻的提醒；event = 只到日的事件 */
  kind: AgendaKind;
  /** 事情本身，如「叫我起床」「我要去面试」 */
  title: string;
  /** 触发时刻（提醒就发在这一刻；event 是当天 09:00） */
  due: number;
  /** 目标日 0 点 */
  day: number;
  /** 硬删除时刻（过了这个点直接删掉，不留档） */
  expireAt: number;
  /** 本地日期键 YYYY-MM-DD */
  dayKey: string;
  /** 是否带具体时刻 */
  hasTime: boolean;
  createdAt: number;
  /** 到点提醒已发出的时间（reminder 发完即删；event 保留到当天结束） */
  notifiedAt?: number;
  /** 最近一次被注入 prompt（即「已经跟她提过」）的时间 */
  lastAskedAt?: number;
  /** 累计提过几次（控制台显示；不参与淘汰） */
  askedCount?: number;
  source: 'chat' | 'console' | 'tool';
  /** 原话片段，便于控制台上看懂是怎么记下来的 */
  raw?: string;
}

/* ------------------------------------------------------------------ *
 * 时间小工具
 * ------------------------------------------------------------------ */

/** 本地当天 0 点 */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 本地日期键 YYYY-MM-DD */
export function dayKeyOf(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** HH:mm */
export function hhmmOf(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 中文数字 → 数字（0..99 够用：点位、分钟、天数） */
const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

export function cnToInt(raw: string): number | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  const two = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(s);
  if (two) {
    const hi = two[1] ? CN_DIGIT[two[1]] : 1;
    const lo = two[2] ? CN_DIGIT[two[2]] : 0;
    return hi * 10 + lo;
  }
  const one = CN_DIGIT[s];
  return one === undefined ? null : one;
}

/* ------------------------------------------------------------------ *
 * 中文时间解析
 * ------------------------------------------------------------------ */

export interface ParsedTime {
  /** 目标时刻 */
  at: number;
  /** 目标日 0 点 */
  day: number;
  /** 是否解析出具体时刻 */
  hasTime: boolean;
  /** 命中的原文片段（用来从句子里抠掉） */
  matched: string;
  /** 是否已经过去（调用方决定：过去的一律不记） */
  past: boolean;
}

/** 时段词 → 小时偏移策略 */
const SEG_MORNING = /(早上|早晨|清晨|一大早|一早|上午)/;
const SEG_NOON = /(中午|正午|晌午)/;
const SEG_AFTERNOON = /(下午|午后|傍午)/;
const SEG_EVENING = /(傍晚|晚上|夜里|晚间|入夜|今晚|明晚|后晚)/;
const SEG_NIGHT = /(凌晨|半夜|深夜|午夜|大半夜)/;
const SEG_ANY = /(凌晨|半夜|深夜|午夜|大半夜|早上|早晨|清晨|一大早|一早|上午|中午|正午|晌午|下午|午后|傍午|傍晚|晚上|夜里|晚间|入夜|今早|今晚|明早|明晚|后早)/;
/** 「晚 8 点」「早 7 点」这种省略说法：只有紧挨着点数时才算时段词 */
const SEG_LOOSE = /(早|晚|午)(?=\s*(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点时])/;

function isSeg(raw: string | null): 'night' | 'morning' | 'noon' | 'afternoon' | 'evening' | null {
  if (!raw) return null;
  if (SEG_NIGHT.test(raw)) return 'night';
  if (SEG_MORNING.test(raw)) return 'morning';
  if (SEG_NOON.test(raw)) return 'noon';
  if (SEG_AFTERNOON.test(raw)) return 'afternoon';
  if (SEG_EVENING.test(raw)) return 'evening';
  if (raw === '早') return 'morning';
  if (raw === '晚') return 'evening';
  if (raw === '午') return 'noon';
  return null;
}

/** 时段词命中（先找完整的，再找省略的） */
function matchSeg(raw: string): string | null {
  const a = SEG_ANY.exec(raw);
  if (a) return a[0];
  const b = SEG_LOOSE.exec(raw);
  if (b) return b[0];
  return null;
}

/** 把「时段 + 裸小时」还原成 0..23 */
function resolveHour(seg: ReturnType<typeof isSeg>, h: number): number {
  if (h < 0 || h > 24) return h;
  if (seg === 'afternoon' || seg === 'evening') return h < 12 ? h + 12 : h;
  if (seg === 'noon') return h <= 1 ? 12 + h : h;
  if (seg === 'night') return h === 12 ? 0 : h > 12 ? h - 12 : h;
  // morning：12 点按上午是 12 点（少见），保持原样
  return h;
}

const WEEKDAY_CN: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
};

/** 把 JS getDay()（0=周日）折成 1..7（周一=1，周日=7） */
function isoDow(ts: number): number {
  const d = new Date(ts).getDay();
  return d === 0 ? 7 : d;
}

/** 找某周的那一天：weekOffset=0 本周，1 下周，2 下下周 */
function weekdayOf(baseDay: number, iso: number, weekOffset: number): number {
  const curIso = isoDow(baseDay);
  const monday = baseDay - (curIso - 1) * DAY;
  return monday + weekOffset * 7 * DAY + (iso - 1) * DAY;
}

/**
 * 解析中文时间表达。解析不出来返回 null（宁可不记，也不乱记）。
 * 支持：今天/明天/后天/大后天、本周X/下周X/周X、N 天后/N 周后、
 * 凌晨/早上/上午/中午/下午/晚上 + X 点 / X 点半 / X 点 X 分 / X:XX、
 * M 月 D 日（号）、YYYY-MM-DD HH:mm、半小时后 / N 小时后 / N 分钟后。
 */
export function parseAgendaTime(text: string, now = Date.now()): ParsedTime | null {
  const raw = String(text ?? '');
  if (!raw) return null;
  // 明显在说过去的事（昨天/前天/上周/去年…）：日程本只装将来，直接不解析
  if (/(昨天|昨日|昨晚|前天|前日|前晚|大前天|去年|上个月|上个星期|上周|上礼拜)/.test(raw)) return null;
  const today0 = startOfDay(now);

  let day: number | null = null;
  let hasDay = false;
  let hour: number | null = null;
  let minute = 0;
  let hasMinute = false;
  const hits: string[] = [];

  /* --- 1. 绝对日期 --- */
  const iso = /(20\d{2})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*[日号]?/.exec(raw);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const ts = new Date(y, m - 1, d).getTime();
      if (!Number.isNaN(ts) && new Date(ts).getDate() === d) day = ts;
      hits.push(iso[0]);
      hasDay = day !== null;
    }
  }
  if (day === null) {
    const md = /(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[三四五六七八九十]{1,3}?|[一二三四五六七八九十]{1,3})\s*[日号]/.exec(raw);
    if (md) {
      const m = cnToInt(md[1]);
      const d = cnToInt(md[2]);
      if (m !== null && d !== null && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        let y = new Date(now).getFullYear();
        let ts = new Date(y, m - 1, d).getTime();
        // 日子已经过了 → 指的是明年
        if (ts + DAY <= today0) {
          y += 1;
          ts = new Date(y, m - 1, d).getTime();
        }
        if (!Number.isNaN(ts)) {
          day = startOfDay(ts);
          hasDay = true;
          hits.push(md[0]);
        }
      }
    }
  }

  /* --- 2. 相对偏移（半小时后 / N 小时后 / N 分钟后）--- */
  if (day === null && hour === null) {
    const half = /(半)\s*个?\s*(小时|钟头)\s*(之后|以后|后)/.exec(raw);
    if (half) {
      const at = now + 30 * MINUTE;
      return { at, day: startOfDay(at), hasTime: true, matched: half[0], past: false };
    }
    const off = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*个?\s*(小时|钟头|分钟|分)\s*(之后|以后|后)/.exec(raw);
    if (off) {
      const n = cnToInt(off[1]);
      if (n !== null && n > 0) {
        const unit = off[2] === '分钟' || off[2] === '分' ? MINUTE : HOUR;
        const at = now + n * unit;
        return { at, day: startOfDay(at), hasTime: true, matched: off[0], past: false };
      }
    }
  }

  /* --- 3. 相对日（今天/明天/后天/大后天/N 天后）--- */
  if (!hasDay) {
    const rel = /(大后天|后天|明天|明日|明儿|今天|今日|今儿|今早|今晚|今夜|明早|明晚|明夜)/.exec(raw);
    if (rel) {
      const w = rel[1];
      const off = w.startsWith('大后') ? 3 : w.startsWith('后') ? 2 : w.startsWith('明') ? 1 : 0;
      day = today0 + off * DAY;
      hasDay = true;
      hits.push(w);
    }
  }
  if (!hasDay) {
    const nd = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(天|日)\s*(之后|以后|后)/.exec(raw);
    if (nd) {
      const n = cnToInt(nd[1]);
      if (n !== null && n >= 0) {
        day = today0 + n * DAY;
        hasDay = true;
        hits.push(nd[0]);
      }
    }
  }
  // 「过两天/过三天」= N 天后；「过几天」这种模糊说法按 3 天后记，宁可保守也别漏。
  if (!hasDay) {
    const guoN = /过\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*天/.exec(raw);
    if (guoN) {
      const n = cnToInt(guoN[1]);
      if (n !== null && n > 0) {
        day = today0 + n * DAY;
        hasDay = true;
        hits.push(guoN[0]);
      }
    }
  }
  if (!hasDay) {
    const guoJi = /过\s*几\s*天/.exec(raw);
    if (guoJi) {
      day = today0 + 3 * DAY;
      hasDay = true;
      hits.push(guoJi[0]);
    }
  }
  // 「这几天/这两天/这阵子」= 从今天开始的模糊窗口，按今天记（当天会问一句）。
  if (!hasDay) {
    const near = /(这几天|这两天|这阵子|最近几天)/.exec(raw);
    if (near) {
      day = today0;
      hasDay = true;
      hits.push(near[0]);
    }
  }
  if (!hasDay) {
    const nw = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(周|个?星期|个?礼拜)\s*(之后|以后|后)/.exec(raw);
    if (nw) {
      const n = cnToInt(nw[1]);
      if (n !== null && n >= 0) {
        day = today0 + n * 7 * DAY;
        hasDay = true;
        hits.push(nw[0]);
      }
    }
  }

  /* --- 4. 周几（本周X / 下周X / 下下周X / 周X）--- */
  if (!hasDay) {
    const wd = /(下下|下|本|这|上)?\s*个?\s*(周|星期|礼拜)\s*([一二三四五六日天1-7])/.exec(raw);
    if (wd) {
      const prefix = wd[1] ?? '';
      const iso = WEEKDAY_CN[wd[3]] ?? Number(wd[3]);
      if (iso >= 1 && iso <= 7) {
        if (prefix === '上') {
          // 上周已经被说出口了：不记（过去的事不该进日程本）
          day = null;
        } else {
          const weekOffset = prefix === '下下' ? 2 : prefix === '下' ? 1 : 0;
          if (weekOffset === 0) {
            // 只说「周X」：取最近的将来那一天（今天就是周X 则算今天）
            const target = weekdayOf(today0, iso, 0);
            day = target;
          } else {
            day = weekdayOf(today0, iso, weekOffset);
          }
          hasDay = true;
          hits.push(wd[0]);
        }
      }
    }
  }

  /* --- 5. 具体时刻 --- */
  const seg = matchSeg(raw);
  const segKind = isSeg(seg);

  const colon = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(raw);
  if (colon) {
    const h = Number(colon[1]);
    const mi = Number(colon[2]);
    if (h >= 0 && h <= 24 && mi >= 0 && mi <= 59) {
      hour = resolveHour(segKind, h);
      minute = mi;
      hasMinute = true;
      if (seg) hits.push(seg);
      hits.push(colon[0]);
    }
  }
  if (hour === null) {
    // 「6点20」「6点 20 分」「六点半」「5点多」都要认；纯数字紧随其后时按分钟处理，
    // 但要排除「3点2个人」「5点3天」这种后面跟量词的（那是别的意思，不是 3:02）。
    const cn = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点时](?:\s*(半|一刻|三刻|整|多)|(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*分|(\d{1,2})(?!\s*[个人员天号次条元块斤米岁]))?/.exec(raw);
    if (cn) {
      const h = cnToInt(cn[1]);
      if (h !== null && h >= 0 && h <= 24) {
        hour = resolveHour(segKind, h);
        if (cn[2] === '半') minute = 30;
        else if (cn[2] === '一刻') minute = 15;
        else if (cn[2] === '三刻') minute = 45;
        else if (cn[3]) {
          const mi = cnToInt(cn[3]);
          if (mi !== null && mi >= 0 && mi <= 59) minute = mi;
        } else if (cn[4]) {
          // 「6点20」这种不带「分」的写法：数字紧跟在后，按分钟算
          const mi = Number(cn[4]);
          if (mi >= 0 && mi <= 59) minute = mi;
        }
        if (seg) hits.push(seg);
        hits.push(cn[0]);
      }
    }
  }

  if (day === null && hour === null) return null;
  if (day === null && hour !== null && !hasDay) {
    // 只说了点数、没说哪天：先算今天，凌晨的（0-6 点）若已过就算明天
    if (hour <= 6) {
      const pastToday = today0 + hour * HOUR + minute * MINUTE <= now;
      day = pastToday ? today0 + DAY : today0;
    } else {
      day = today0;
    }
  }
  if (day === null) return null;

  const hasTime = hour !== null;
  let at: number;
  if (hasTime) {
    let hh = hour as number;
    let mm = minute;
    if (hh === 24) {
      hh = 0;
      at = day + DAY + hh * HOUR + mm * MINUTE;
    } else {
      at = day + hh * HOUR + mm * MINUTE;
    }
  } else {
    at = day + EVENT_DEFAULT_HOUR * HOUR;
  }

  // 没指明哪天的「下午/晚上」型说法若在今天算出来已过去，顺延到明天
  if (hasDay && hasTime && at <= now) {
    // 明确说了「今天/本周X」而时间已过 → 记为过去，调用方拒绝
  }
  const matched = Array.from(new Set(hits)).filter(Boolean).join(' ');
  return { at, day, hasTime, matched: matched || String(seg ?? ''), past: at <= now };
}

/* ------------------------------------------------------------------ *
 * 条目构造 / 存储
 * ------------------------------------------------------------------ */

export function newAgendaId(now = Date.now()): string {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function agendaFile(memoryRoot: string): string {
  return join(memoryRoot, 'agenda.json');
}

function cleanTitle(text: string, matched: string): string {
  let s = String(text ?? '');
  for (const piece of String(matched ?? '').split(/\s+/)) {
    if (piece) s = s.split(piece).join(' ');
  }
  s = s.replace(/[，,。；;！!？?、\n\r]/g, '|');
  const first = s.split('|').map((x) => x.trim()).find(Boolean) ?? '';
  return first
    .replace(/(帮我|给我|麻烦|拜托|请你|请|能不能|可以|记住|记得|别忘了|别忘记|别忘|提醒我|提醒一下|提醒|叫我|叫醒我|喊我|一下|一声|吧|啊|呀|哦|呢|了的|可能|大概|应该|估计|或许|也许|说不定|搞不好|准备|打算|想着|想着要)/g, '')
    .replace(/\s+/g, '')
    .trim()
    .slice(0, 40);
}

/** 用解析结果造一条日程；解析失败/已过去/没内容 → null */
export function buildAgendaItem(
  text: string,
  parsed: ParsedTime,
  opts: { now?: number; kind?: AgendaKind; title?: string; source?: AgendaItem['source'] } = {},
): AgendaItem | null {
  const now = opts.now ?? Date.now();
  if (!parsed) return null;
  if (parsed.at <= now && (parsed.hasTime || parsed.day + DAY <= now)) return null;
  const title = (opts.title ?? cleanTitle(text, parsed.matched)).trim();
  if (!title) return null;
  const kind: AgendaKind = opts.kind ?? (parsed.hasTime ? 'reminder' : 'event');
  const day = parsed.day;
  let due = parsed.at;
  if (!parsed.hasTime) {
    // 事件只有日期：到当天 09:00 提一次；若 09:00 已过（比如下午才说），一分钟后就提
    due = Math.max(day + EVENT_DEFAULT_HOUR * HOUR, now + MINUTE);
  }
  const expireAt = parsed.hasTime
    ? due + REMINDER_GRACE_MS
    : day + DAY; // 事件保留到当天结束
  return {
    id: newAgendaId(now),
    kind,
    title,
    due,
    day,
    expireAt,
    dayKey: dayKeyOf(day),
    hasTime: parsed.hasTime,
    createdAt: now,
    source: opts.source ?? 'chat',
    raw: String(text ?? '').slice(0, 120),
  };
}

/** 关键词门：宁可漏记，也不要乱记 */
const AGENDA_TRIGGER = /(提醒我|提醒一下|叫我|叫醒我|喊我|记得|别忘了|别忘记|别忘|要去做|要去|得去|约了|预约|定在|安排|待办|开会|面试|考试|体检|出差|报名|截止|交作业|交材料|吃药|复诊|上课|值班)/;
/** 事件门：有明确未来时间 + 出门/办事类动作，也记（「后天出去露营」「过两天要去交礼物」） */
const AGENDA_EVENT =
  /(明天|明日|明早|明晚|后天|大后天|下周|下个?星期|下个?礼拜|周[一二三四五六日天]|过[两二三四五六七八九十几]天|这几天|这两天|这阵子|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{1,2}\s*天后)[\s\S]*?(去|出发|出门|露营|健身|聚会|聚餐|见面|见|面试|交|上|参加|办理|办|看医生|看病|复查|搬|修|买|寄|还|取|约|跑步|爬山|旅行|出差)/;
const AGENDA_QUESTION = /[?？]\s*$|\?\s*(吗|呢|么)$/;

/**
 * 从一句用户消息里识别日程。保守：必须同时有「承诺/安排类动词」+ 可解析的时间，
 * 疑问句不进、过去的时刻不进、抠不出事情本身也不进。
 */
export function detectAgenda(
  text: string,
  now = Date.now(),
): { item: AgendaItem; parsed: ParsedTime } | null {
  const raw = String(text ?? '').trim();
  if (raw.length < 3 || raw.length > 200) return null;
  if (!AGENDA_TRIGGER.test(raw) && !AGENDA_EVENT.test(raw)) return null;
  if (AGENDA_QUESTION.test(raw)) return null;
  // 「记得吃药了吗」这种是追问，不是新安排
  if (/(了没|了吗|没有|是不是|还记得)/.test(raw)) return null;
  const parsed = parseAgendaTime(raw, now);
  if (!parsed) return null;
  if (parsed.past) return null;
  const item = buildAgendaItem(raw, parsed, { now, source: 'chat' });
  if (!item) return null;
  // 提醒类要求至少提前 1 分钟，避免「现在马上」这种噪声
  if (item.due - now < MINUTE) return null;
  return { item, parsed };
}

/* ------------------------------------------------------------------ *
 * 清理 / 上限 / 增删
 * ------------------------------------------------------------------ */

function normalizeItem(x: unknown): AgendaItem | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const due = Number(o.due);
  const day = Number(o.day);
  const createdAt = Number(o.createdAt);
  const kind = o.kind === 'event' ? 'event' : o.kind === 'reminder' ? 'reminder' : null;
  if (!kind || !Number.isFinite(due) || !Number.isFinite(day)) return null;
  const title = String(o.title ?? '').trim().slice(0, 60);
  if (!title) return null;
  const hasTime = o.hasTime !== false;
  const expireAt = Number.isFinite(Number(o.expireAt))
    ? Number(o.expireAt)
    : hasTime
      ? due + REMINDER_GRACE_MS
      : day + DAY;
  return {
    id: String(o.id ?? newAgendaId(createdAt || Date.now())),
    kind,
    title,
    due,
    day,
    expireAt,
    dayKey: String(o.dayKey ?? dayKeyOf(day)),
    hasTime,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    ...(Number.isFinite(Number(o.notifiedAt)) ? { notifiedAt: Number(o.notifiedAt) } : {}),
    ...(Number.isFinite(Number(o.lastAskedAt)) ? { lastAskedAt: Number(o.lastAskedAt) } : {}),
    ...(Number.isFinite(Number(o.askedCount)) ? { askedCount: Number(o.askedCount) } : {}),
    source: o.source === 'console' ? 'console' : o.source === 'tool' ? 'tool' : 'chat',
    ...(o.raw ? { raw: String(o.raw).slice(0, 120) } : {}),
  };
}

/** 读盘（坏文件当空表，绝不抛） */
export function loadAgendaItems(memoryRoot: string): AgendaItem[] {
  try {
    const parsed = JSON.parse(readFileSync(agendaFile(memoryRoot), 'utf8'));
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    const items: AgendaItem[] = [];
    for (const x of arr) {
      const it = normalizeItem(x);
      if (it) items.push(it);
    }
    return items;
  } catch {
    return [];
  }
}

/** 原子写（临时文件 + rename，断电不会留半截 JSON） */
export function saveAgendaItems(memoryRoot: string, items: AgendaItem[]): void {
  mkdirSync(memoryRoot, { recursive: true });
  const f = agendaFile(memoryRoot);
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), items }, null, 1), 'utf8');
  renameSync(tmp, f);
}

/**
 * 清理：过期即硬删（不留档）；已提醒过的 reminder 也直接删；
 * 超上限按 due 由近到远保留（淘汰最远的，「明天」永远比「下个月」重要）。
 */
export function pruneAgenda(items: AgendaItem[], now = Date.now(), max = AGENDA_MAX): AgendaItem[] {
  const alive = items.filter((it) => {
    if (!Number.isFinite(it.due)) return false;
    if (now >= it.expireAt) return false; // 时间过了 → 彻底删除
    if (it.kind === 'reminder' && it.notifiedAt) return false; // 提醒发过了 → 也删
    return true;
  });
  // 同一件事同一时刻只留一条（重复说两遍不该记两条）
  const seen = new Set<string>();
  const dedup: AgendaItem[] = [];
  for (const it of alive) {
    const key = `${it.kind}|${it.title}|${Math.round(it.due / (5 * MINUTE))}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push(it);
  }
  dedup.sort((a, b) => a.due - b.due || a.createdAt - b.createdAt);
  return dedup.slice(0, Math.max(1, max));
}

/** 加一条（顺手清理 + 上限淘汰），返回新表 */
export function addAgendaItem(
  items: AgendaItem[],
  item: AgendaItem,
  now = Date.now(),
  max = AGENDA_MAX,
): { items: AgendaItem[]; added: boolean; reason?: string } {
  const kept = pruneAgenda(items, now, max);
  if (item.due - now < MINUTE) return { items: kept, added: false, reason: 'past' };
  if (kept.some((it) => it.kind === item.kind && it.title === item.title && Math.abs(it.due - item.due) < 5 * MINUTE)) {
    return { items: kept, added: false, reason: 'duplicate' };
  }
  const next = pruneAgenda([...kept, item], now, max);
  return { items: next, added: next.some((it) => it.id === item.id) };
}

export function removeAgendaItem(items: AgendaItem[], id: string): AgendaItem[] {
  return items.filter((it) => it.id !== id);
}

/* ------------------------------------------------------------------ *
 * 视图（给 prompt / 控制台 / 到点提醒用）
 * ------------------------------------------------------------------ */

/** 到点还没提醒的 */
export function agendaDueNow(items: AgendaItem[], now = Date.now()): AgendaItem[] {
  return items.filter((it) => !it.notifiedAt && it.due <= now && now < it.expireAt).sort((a, b) => a.due - b.due);
}

/** 今天的（含已到点） */
export function agendaToday(items: AgendaItem[], now = Date.now()): AgendaItem[] {
  const key = dayKeyOf(now);
  return items.filter((it) => it.dayKey === key && now < it.expireAt).sort((a, b) => a.due - b.due);
}

/** 临近的（默认 48 小时内、还没到点、不含今天已列出的） */
export function agendaSoon(items: AgendaItem[], now = Date.now(), hours = 48): AgendaItem[] {
  const end = now + hours * HOUR;
  return items
    .filter((it) => it.due > now && it.due <= end && now < it.expireAt)
    .sort((a, b) => a.due - b.due);
}

/** 控制台排序：到点 → 今天 → 将来 → 已提醒过的事件 */
export function agendaAllSorted(items: AgendaItem[], now = Date.now()): AgendaItem[] {
  return [...items].sort((a, b) => {
    const ra = a.due <= now ? 0 : dayKeyOf(a.due) === dayKeyOf(now) ? 1 : 2;
    const rb = b.due <= now ? 0 : dayKeyOf(b.due) === dayKeyOf(now) ? 1 : 2;
    return ra - rb || a.due - b.due;
  });
}

/**
 * 标记「这几条已经注入给她看过了」——同一条一天只记一次。
 * 用途：控制台显示「是否已问过」，以及注入文本里标「今天已提过」，避免一整天反复念叨同一件事。
 * 返回新数组（不改入参）；调用方用「有没有变」来决定要不要落盘。
 */
export function touchAgendaAsked(items: AgendaItem[], ids: string[], now = Date.now()): AgendaItem[] {
  if (!ids.length) return items;
  const set = new Set(ids);
  const todayKey = dayKeyOf(now);
  return items.map((it) => {
    if (!set.has(it.id)) return it;
    if (it.lastAskedAt && dayKeyOf(it.lastAskedAt) === todayKey) return it;
    return { ...it, lastAskedAt: now, askedCount: Number(it.askedCount ?? 0) + 1 };
  });
}

/** 单条人类可读，如「明天 14:00 面试」 */export function formatAgendaItem(it: AgendaItem, now = Date.now()): string {
  const today0 = startOfDay(now);
  const diffDays = Math.round((it.day - today0) / DAY);
  const dayLabel =
    diffDays === 0 ? '今天' : diffDays === 1 ? '明天' : diffDays === 2 ? '后天' : diffDays < 0 ? '已过期' : `${dayKeyOf(it.day).slice(5)}`;
  const time = it.hasTime ? hhmmOf(it.due) : '整天';
  return `${dayLabel} ${time} ${it.title}`;
}

/**
 * 渲染成注入 system prompt 的文本。
 * 只给创建者看（这是「你答应我的事」，不能泄漏给陌生人）。
 */
export function renderAgendaBlock(
  items: AgendaItem[],
  now = Date.now(),
  opts: { leadHours?: number; limit?: number; collect?: string[] } = {},
): string {
  const leadHours = opts.leadHours ?? 48;
  const limit = opts.limit ?? 8;
  const todayKey = dayKeyOf(now);
  const due = agendaDueNow(items, now);
  const today = agendaToday(items, now);
  const soon = agendaSoon(items, now, leadHours).filter((it) => !today.some((t) => t.id === it.id));
  const rows: string[] = [];
  const push = (it: AgendaItem, tag: string) => {
    const t = it.hasTime ? hhmmOf(it.due) : '整天';
    const rel = it.dayKey === todayKey ? '今天' : it.dayKey === dayKeyOf(now + DAY) ? '明天' : it.dayKey.slice(5);
    const raw = it.raw ? `（原话：${it.raw}）` : '';
    // 今天已经跟她提过一次的标出来：避免一整天反复念叨同一件事
    const asked =
      it.lastAskedAt && dayKeyOf(it.lastAskedAt) === todayKey
        ? `（今天已提过${Number(it.askedCount ?? 1) > 1 ? Number(it.askedCount ?? 1) + ' 次' : '一次'}）`
        : '';
    rows.push(`- ${rel} ${t} · ${it.title}${raw}${asked} —— ${tag}`);
    if (opts.collect && !opts.collect.includes(it.id)) opts.collect.push(it.id);
  };
  for (const it of due.slice(0, limit)) push(it, '已经到点了，先说这件事');
  for (const it of today) {
    if (rows.length >= limit) break;
    if (it.due <= now) continue;
    push(it, '今天，聊天里可以自然带一句');
  }
  for (const it of soon) {
    if (rows.length >= limit) break;
    push(it, it.kind === 'event' ? '那天的事，别装不知道' : '快到了，心里有数');
  }
  if (!rows.length) return '';
  return [
    '[你的日程本·必须记牢]',
    ...rows,
    '[规则] 这些是对方亲口让你记下的时间约定，不属于会被淡忘的普通记忆。' +
      '已经到点的，这一轮先把它说出来（例如“到点了，该起床啦”）；今天/临近的可以在对话里自然提一句（例如“你今天不是要去面试吗”），不要像念清单、不要编号、不要一次全倒出来。' +
      '没提到就别硬塞。',
  ].join('\n');
}

/** 到点提醒要发出去的那句话（模板化，避免为了一个闹钟再跑一次大模型） */
export function reminderText(it: AgendaItem, now = Date.now()): string {
  const t = it.hasTime ? hhmmOf(it.due) : '';
  const late = now - it.due;
  const lateNote = late > 30 * MINUTE ? '（我这边晚了点才想起来）' : '';
  if (it.kind === 'event') {
    return `对了，今天${t ? ' ' + t : ''}你有件事：${it.title}。别忘了。`;
  }
  return `到点啦${t ? '，' + t : ''}——${it.title}。${lateNote}`.replace(/。\s*$/, '。');
}

/** 稳定的字符串哈希（用于「当天什么时候问、问不问」的确定性随机，避免每分钟抖动）。 */
function seedHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 1000003;
}

/**
 * 「到了那天主动问一句」的时刻：当天 09:00–21:00 之间，按 id+日期确定性随机。
 * 到点提醒（reminder）走 reminderText；这里专门给「只到日」的事件用（例如「过两天要去交礼物」）。
 */
export function agendaDayAskAt(it: AgendaItem): number {
  const span = 12 * 60 * 60_000;
  return startOfDay(it.day) + 9 * 60 * 60_000 + (seedHash(`${it.id}|${it.dayKey}`) % span);
}

/**
 * 当天是否该主动问一句（一次/天，确定性概率）：
 * 创建者单独交代的事问的概率高（默认 0.85），其他人随口说的概率低（默认 0.05）。
 * 只考虑「今天」且还没到过期的事件；今天已经问过（lastAskedAt 是今天）就返回 null。
 */
export function agendaDayAskDue(
  items: AgendaItem[],
  now = Date.now(),
  opts: { creatorLikelihood?: number; otherLikelihood?: number } = {},
): AgendaItem | null {
  const creatorP = opts.creatorLikelihood ?? 0.85;
  const otherP = opts.otherLikelihood ?? 0.05;
  const todayKey = dayKeyOf(now);
  for (const it of items) {
    if (it.dayKey !== todayKey) continue;
    if (now >= it.expireAt) continue;
    if (it.lastAskedAt && dayKeyOf(it.lastAskedAt) === todayKey) continue;
    if (it.notifiedAt && dayKeyOf(it.notifiedAt) === todayKey) continue;
    if (now < agendaDayAskAt(it)) continue;
    const creator = it.source === 'chat' || it.source === 'console' || it.source === 'tool';
    const p = creator ? creatorP : otherP;
    // 概率也用同一个确定性哈希，避免 60 秒轮询把概率放大到 100%
    if (seedHash(`${it.id}|${todayKey}|ask`) / 1000003 >= p) continue;
    return it;
  }
  return null;
}

/** 当天主动问一句时的文案（比闹钟口语化，像人想起来） */
export function dayAskText(it: AgendaItem): string {
  // 用户口径 2026-11-11：提醒要像人一样开口关心，不是把事项复述一遍（那不叫提醒，叫闹钟）。
  const pick = (arr: string[]) => arr[Math.abs(seedHash(it.id + '|asktxt|' + new Date(it.due).toDateString())) % arr.length];
  const title = it.title;
  const openers = [
    `对了，前几天你说过「${title}」——今天怎么样，顺利吗？`,
    `今天忙完了没？${title}那事我记着呢，顺不顺利跟我说说。`,
    `想起你之前提过的「${title}」，今天有去弄吗？别硬扛，弄不动就跟我说。`,
  ];
  const tail = pick(['要是不急就慢慢来，我记着这事呢。', '我怕你忘，就顺嘴问一句。', '不催你，就是想起来了。']);
  return openers[Math.abs(seedHash(it.id + '|askopen')) % openers.length] + ' ' + tail;
}

/** 打日志用的一行（runtime/agenda-log.jsonl） */export function agendaLogLine(event: string, it: AgendaItem, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ at: Date.now(), event, id: it.id, kind: it.kind, title: it.title, due: it.due, ...extra });
}
