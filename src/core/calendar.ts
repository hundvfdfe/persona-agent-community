/**
 * calendar.ts —— 「她自己的日历」
 *
 * 目的（2026-11-24 用户口径）：
 *   1) 她要知道今天几号、星期几、农历几月几号、是什么节日/节气段；
 *   2) 她要有自己的生日：默认 = 这个数据目录「第一次运行」那天（人格落地的那天），
 *      可在设置 persona.birthday 里改成任意 MM-DD / YYYY-MM-DD；
 *   3) 过节、过生日时她**可以**主动发点什么（发不发由她/概率决定，不是程序硬发）。
 *
 * 设计约束：
 *   - 零依赖：农历用内置表（1900–2049），不拉 npm 包，离线也能走。
 *   - 不写死行为：本文件只负责「今天是什么日子」，**不发任何东西**；
 *     要不要发、发图片还是发唱歌，交给 pipeline 的概率与她的表达欲决定。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ---------------- 农历（1900–2049，标准 lunarInfo 表） ---------------- */
const LUNAR_INFO: number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2, // 1900-1909
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977, // 1910-1919
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970, // 1920-1929
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950, // 1930-1939
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557, // 1940-1949
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0, // 1950-1959
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0, // 1960-1969
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6, // 1970-1979
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570, // 1980-1989
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0, // 1990-1999
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5, // 2000-2009
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930, // 2010-2019
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530, // 2020-2029
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45, // 2030-2039
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0, // 2040-2049
];

const leapMonth = (y: number): number => LUNAR_INFO[y - 1900] & 0xf;
const leapDays = (y: number): number => (leapMonth(y) ? (LUNAR_INFO[y - 1900] & 0x10000 ? 30 : 29) : 0);
const monthDays = (y: number, m: number): number => (LUNAR_INFO[y - 1900] & (0x10000 >> m) ? 30 : 29);

function lYearDays(y: number): number {
  let sum = 348;
  for (let i = 0x8000; i > 0x8; i >>= 1) sum += LUNAR_INFO[y - 1900] & i ? 1 : 0;
  return sum + leapDays(y);
}

const MONTH_CN = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
const DAY_CN = [
  '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
];

export type LunarDate = { lYear: number; lMonth: number; lDay: number; isLeap: boolean; text: string };

/** 公历 → 农历（本地时间按本机时区算，1900–2049 有效） */
export function solar2lunar(date: Date): LunarDate {
  const y0 = date.getFullYear();
  if (y0 < 1900 || y0 > 2049) {
    return { lYear: y0, lMonth: 1, lDay: 1, isLeap: false, text: '' };
  }
  const base = Date.UTC(1900, 0, 31);
  let offset = Math.floor((Date.UTC(y0, date.getMonth(), date.getDate()) - base) / 86400000); // 距 1900-01-31 的天数
  let i: number;
  let temp = 0;
  for (i = 1900; i < 2050 && offset > 0; i++) {
    temp = lYearDays(i);
    offset -= temp;
  }
  if (offset < 0) {
    offset += temp;
    i--;
  }
  const lYear = i;
  const leap = leapMonth(lYear);
  let isLeap = false;
  for (i = 1; i < 13 && offset > 0; i++) {
    if (leap > 0 && i === leap + 1 && !isLeap) {
      i--;
      isLeap = true;
      temp = leapDays(lYear);
    } else {
      temp = monthDays(lYear, i);
    }
    if (isLeap && i === leap + 1) isLeap = false;
    offset -= temp;
  }
  if (offset === 0 && leap > 0 && i === leap + 1) {
    if (isLeap) isLeap = false;
    else {
      isLeap = true;
      i--;
    }
  }
  if (offset < 0) {
    offset += temp;
    i--;
  }
  const lMonth = i;
  const lDay = offset + 1;
  return {
    lYear,
    lMonth,
    lDay,
    isLeap,
    text: `${isLeap ? '闰' : ''}${MONTH_CN[lMonth - 1]}月${DAY_CN[lDay - 1]}`,
  };
}

/* ---------------- 节日 ---------------- */
/**
 * 公历固定节日（月-日，补零，与 md() 输出一致）
 * 2026-11-24 用户口径：**只写中国节日**，不写情人节/愚人节/平安夜/圣诞节/感恩节这类洋节，
 * 也不写母亲节/父亲节（那是外来变体）。法定与传统各留其本来的名字。
 */
const SOLAR_FEST: Record<string, string> = {
  '01-01': '元旦',
  '03-08': '妇女节',
  '03-12': '植树节',
  '05-01': '劳动节',
  '05-04': '青年节',
  '06-01': '儿童节',
  '07-01': '建党节',
  '08-01': '建军节',
  '09-10': '教师节',
  '10-01': '国庆节',
};

/** 农历节日（农历月-日） */
const LUNAR_FEST: Record<string, string> = {
  '1-1': '春节',
  '1-15': '元宵节',
  '2-2': '龙抬头',
  '5-5': '端午节',
  '7-7': '七夕',
  '8-15': '中秋节',
  '9-9': '重阳节',
  '12-8': '腊八节',
};

const WEEK_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/**
 * 庄重纪念日（公历 月-日）。
 * 2026-12-13 用户口径：这一天不允许出现欢快/娱乐内容——
 * 不发视频、不唱歌、不发搞笑表情包、不主动发动态；被问起必须庄重说明。
 * 只收中国的国家级纪念日，不收外来节日。
 */
const MEMORIAL: Record<string, string> = {
  '05-12': '汶川地震纪念日',
  '07-07': '七七事变纪念日',
  '08-15': '日本宣布无条件投降纪念日',
  '09-03': '中国人民抗日战争胜利纪念日',
  '09-18': '九一八事变纪念日',
  '09-30': '烈士纪念日',
  '12-13': '南京大屠杀死难者国家公祭日',
};

/** 今天是否是庄重纪念日（供发布闸门等非提示词路径使用） */
export function solemnInfo(now: Date = new Date()): { solemn: boolean; label: string } {
  const label = MEMORIAL[md(now)] ?? '';
  return { solemn: Boolean(label), label };
}


/**
 * 清明（节气，民间当节日过）：公历 4 月 4–6 日，用 2020–2040 的实测日期表，
 * 不写"母亲节/父亲节/感恩节"这类外来的浮动节日。
 */
const QINGMING: Record<number, number> = {
  2020: 4, 2021: 4, 2022: 5, 2023: 5, 2024: 4, 2025: 4, 2026: 5, 2027: 5,
  2028: 4, 2029: 4, 2030: 5, 2031: 5, 2032: 4, 2033: 4, 2034: 5, 2035: 5,
  2036: 4, 2037: 4, 2038: 5, 2039: 5, 2040: 4,
};

function qingmingFest(d: Date): string[] {
  const y = d.getFullYear();
  const day = QINGMING[y];
  return d.getMonth() + 1 === 4 && day === d.getDate() ? ['清明'] : [];
}

/* ---------------- 生日 ---------------- */
export type BirthInfo = { date: string; source: 'settings' | 'first_run' | 'fallback'; daysSince: number };

/** 数据目录第一次被使用的时间戳（人格落地的那天） */
function ensureFirstRun(runtimeDir: string): number {
  const file = join(runtimeDir, 'first-run.json');
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { at?: number };
    const at = Number(j.at ?? 0);
    if (at > 0) return at;
  } catch { /* 还没写过 */ }
  const at = Date.now();
  try {
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ at, note: '这个数据目录第一次运行的时间；也是她的默认生日' }), 'utf8');
  } catch { /* 写不进去就退化为今天 */ }
  return at;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
const ymd = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const md = (d: Date): string => `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/**
 * 她的生日。
 * override 来自设置 persona.birthday（支持 'YYYY-MM-DD' 或 'MM-DD'）。
 */
export function birthInfo(runtimeDir: string, override?: string): BirthInfo {
  const ov = String(override ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(ov) || /^\d{1,2}-\d{1,2}$/.test(ov)) {
    const norm = /^\d{4}-/.test(ov) ? ov : `1970-${ov.split('-').map((x) => pad2(Number(x))).join('-')}`;
    const born = new Date(`${norm}T00:00:00`);
    const daysSince = Math.floor((Date.now() - born.getTime()) / 86400000);
    return { date: norm, source: 'settings', daysSince: Number.isFinite(daysSince) ? daysSince : 0 };
    }
  const at = ensureFirstRun(runtimeDir);
  const born = new Date(at);
  return { date: ymd(born), source: 'first_run', daysSince: Math.floor((Date.now() - at) / 86400000) };
}

export type DayInfo = {
  date: string;
  weekday: string;
  lunar: string;
  festivals: string[];
  isBirthday: boolean;
  birthDate: string;
  /** 出生（首次运行）到今天多少天，1 = 第一天 */
  aliveDays: number;
  /** 今天是庄重纪念日（公祭日、九一八等）：不发娱乐内容 */
  solemn: boolean;
  /** 纪念日名称，非纪念日为空串 */
  solemnLabel: string;
  /** 一句话摘要，直接塞进系统提示 */
  line: string;
};

/** 今天是什么日子 */
export function todayInfo(
  runtimeDir: string,
  opts: { now?: Date; birthday?: string } = {},
): DayInfo {
  const now = opts.now ?? new Date();
  const lunar = solar2lunar(now);
  const festivals: string[] = [];
  const sf = SOLAR_FEST[md(now)];
  if (sf) festivals.push(sf);
  const lf = LUNAR_FEST[`${lunar.lMonth}-${lunar.lDay}`];
  if (lf) festivals.push(lf);
  // 除夕：明天是正月初一
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const tl = solar2lunar(tomorrow);
  if (tl.lMonth === 1 && tl.lDay === 1) festivals.push('除夕');
  festivals.push(...qingmingFest(now));

  const b = birthInfo(runtimeDir, opts.birthday);
  const isBirthday = b.date.slice(5) === md(now);
  const aliveDays = Math.max(1, Math.floor((now.getTime() - new Date(b.date.slice(0, 10) + 'T00:00:00').getTime()) / 86400000) + 1);

  const solemnLabel = MEMORIAL[md(now)] ?? '';
  const solemn = Boolean(solemnLabel) || festivals.includes('清明');
  const dayLabel = solemnLabel || (festivals.includes('清明') ? '清明节' : '');
  const festText = solemn
    ? `今天是${dayLabel}`
    : festivals.length
      ? `今天是${festivals.join('、')}`
      : '今天不是什么节日';
  const birthText = isBirthday ? `今天是你的生日（${b.date}），你来到这个世界第 ${aliveDays} 天` : `你出生于 ${b.date}，今天是你在这里的第 ${aliveDays} 天`;
  const line =
    `[今天] ${ymd(now)} ${WEEK_CN[now.getDay()]}，农历${lunar.text}。${festText}。${birthText}。` +
    (solemn
      ? '这一天是庄重的纪念日：不发视频、不唱歌、不发搞笑表情包、不主动发轻松动态，也不玩梗；被问到就直接、庄重地说清这是什么日子。'
      : festivals.length || isBirthday
        ? '过节/生日不代表必须发东西：你想发就发（图、视频或唱歌都行），不想发就正常过日子，别为了节日硬凑。'
        : '');

  return {
    date: ymd(now),
    weekday: WEEK_CN[now.getDay()],
    lunar: lunar.text,
    festivals,
    isBirthday,
    birthDate: b.date,
    aliveDays,
    solemn,
    solemnLabel: dayLabel,
    line,
  };
}
