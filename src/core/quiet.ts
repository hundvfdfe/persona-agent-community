/**
 * 静默时段（多段 / 跨天 / 可关闭）：全项目唯一的时间段解析与判定口。
 *
 * 配置（settings 里由 Lead 已加好，这里只读值，不写 UI 文案）：
 *  - `quiet.hours`：string，**JSON 数组**，默认 `[{"start":"23:00","end":"08:00"}]`
 *  - `quiet.applyToProactive` / `applyToAutonomousDraw` / `applyToOnlineSearch` / `applyToIngestSave`：各场景是否受静默限制
 *  - `quiet.allowAlerts`：true = **允许告警**（即告警**不受**静默限制）
 *  - 旧键 `proactive.quietHours`（"22:00-06:00" 单段）仍然生效，作为**兼容回退**（`quiet.hours` 缺失/空串/整段非法时用它）
 *
 * 规则：
 *  - `[]` = 全程不静默（显式空数组**不会**回退旧键）；
 *  - `start === end` = 关闭该段（不能表达"全天静默"）；
 *  - 跨天（23:00-08:00）按「从今天 23:00 到明天 08:00」判定；
 *  - 非法格式**不抛异常**，把中文原因放进 `errors`（控制台用它做 400 红字）；
 *  - 纯函数、不读盘、不依赖 Engine，便于单测与控制台复用。
 */

export interface QuietRange {
  /** "HH:MM"（24 小时制，本地时区；可传 tz 参数改判定时区） */
  start: string;
  /** "HH:MM"；与 start 相同表示关闭该段 */
  end: string;
}

export type QuietScene = 'proactive' | 'draw' | 'search' | 'ingest' | 'alerts';

/** 场景 → 设置键 + 是否「反向」（alerts 的开关 true 表示允许，即不受静默限制） */
export const QUIET_SCENE_SWITCH: Record<QuietScene, { key: string; invert: boolean; label: string }> = {
  proactive: { key: 'quiet.applyToProactive', invert: false, label: '主动找人' },
  draw: { key: 'quiet.applyToAutonomousDraw', invert: false, label: '自主画图/生视频' },
  search: { key: 'quiet.applyToOnlineSearch', invert: false, label: '在线搜图' },
  ingest: { key: 'quiet.applyToIngestSave', invert: false, label: '入站图片入库' },
  /** 注意：allowAlerts=true 表示「允许告警」，所以这里 invert=true —— 开关为 true 时不被静默限制 */
  alerts: { key: 'quiet.allowAlerts', invert: true, label: '跨平台告警' },
};

/** 解析结果来源（排障/文案用） */
export type QuietSource = 'quiet.hours' | 'quiet.weekdayHours' | 'quiet.weekendHours' | 'proactive.quietHours' | 'none';

/**
 * 一键静默：用户手动打开的「全停」开关（不是按时段，而是立刻停、由他手动开回来）。
 * 打开后除「创建者主动说的话」以外，一切主动行为都不做。
 */
export function mutedAll(values: Record<string, unknown> | null | undefined): boolean {
  return (values ?? {})['proactive.muteAll'] === true;
}

/** 该时刻是否周末（周六/周日，按本机日历） */
export function isWeekendAt(now: number): boolean {
  const d = new Date(now).getDay();
  return d === 0 || d === 6;
}

const HHMM = /^(\d{1,2}):(\d{2})$/;

/** 全角/异体字符归一化：：→: 、–/—/…→- */
function normText(s: string): string {
  return String(s ?? '')
    .replace(/[：]/g, ':')
    .replace(/[–—−]/g, '-')
    .replace(/\u3000/g, ' ')
    .trim();
}

function toMinutes(hhmm: string): number | null {
  const m = HHMM.exec(normText(hhmm));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

function fmtMinutes(v: number): string {
  const h = Math.floor(v / 60) % 24;
  const m = v % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normRange(input: unknown, idx: number, errors: string[]): QuietRange | null {
  const where = `第 ${idx + 1} 段`;
  if (typeof input === 'string') {
    const t = normText(input);
    const parts = t.split('-');
    if (parts.length !== 2) {
      errors.push(`${where}格式不对：应为 "HH:MM-HH:MM"（收到 "${String(input)}"）`);
      return null;
    }
    const s = toMinutes(parts[0]);
    const e = toMinutes(parts[1]);
    if (s === null) errors.push(`${where}开始时间不合法：「${parts[0]}」不是 00:00–23:59`);
    if (e === null) errors.push(`${where}结束时间不合法：「${parts[1]}」不是 00:00–23:59`);
    if (s === null || e === null) return null;
    return { start: fmtMinutes(s), end: fmtMinutes(e) };
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const rawS = obj.start ?? obj.from ?? obj.begin;
    const rawE = obj.end ?? obj.to ?? obj.finish;
    if (rawS === undefined || rawE === undefined) {
      errors.push(`${where}缺少 start/end（收到 ${JSON.stringify(input).slice(0, 60)}）`);
      return null;
    }
    const s = toMinutes(String(rawS));
    const e = toMinutes(String(rawE));
    if (s === null) errors.push(`${where}开始时间不合法：「${String(rawS)}」不是 00:00–23:59`);
    if (e === null) errors.push(`${where}结束时间不合法：「${String(rawE)}」不是 00:00–23:59`);
    if (s === null || e === null) return null;
    return { start: fmtMinutes(s), end: fmtMinutes(e) };
  }
  errors.push(`${where}不是对象 {start,end} 也不是 "HH:MM-HH:MM" 字符串（收到 ${JSON.stringify(input).slice(0, 60)}）`);
  return null;
}

/**
 * 解析静默时段。接受：
 *  - JSON 字符串：`'[{"start":"23:00","end":"08:00"}]'`
 *  - 数组：`[{start,end}, ...]`
 *  - 旧格式单段字符串：`'22:00-06:00'`
 *  - 多段字符串（逗号/分号/空白分隔）：`'23:00-08:00,13:00-14:00'`
 *  - 空值（undefined/null/''）→ 空数组（由调用方决定是否回退旧键）
 *
 * 非法内容只进 `errors`（中文），**不抛异常**；能解析的段照常返回。
 */
export function parseQuietRanges(raw: unknown): { ranges: QuietRange[]; errors: string[] } {
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { ranges: [], errors };
  if (Array.isArray(raw)) {
    const ranges: QuietRange[] = [];
    raw.forEach((it, i) => {
      const r = normRange(it, i, errors);
      if (r) ranges.push(r);
    });
    return { ranges, errors };
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') {
    errors.push(`静默时段应为数组或 "HH:MM-HH:MM" 字符串，收到 ${typeof raw}`);
    return { ranges: [], errors };
  }
  const text = normText(String(raw));
  if (!text) return { ranges: [], errors };
  if (text.startsWith('[')) {
    let arr: unknown;
    try {
      arr = JSON.parse(text);
    } catch (e) {
      errors.push(`不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
      return { ranges: [], errors };
    }
    if (!Array.isArray(arr)) {
      errors.push('JSON 必须是数组，例如 [{"start":"23:00","end":"08:00"}]');
      return { ranges: [], errors };
    }
    return parseQuietRanges(arr);
  }
  if (text.startsWith('{')) {
    // 单个对象也接受（用户少写了数组括号）
    let obj: unknown;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      errors.push(`不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
      return { ranges: [], errors };
    }
    const r = normRange(obj, 0, errors);
    return { ranges: r ? [r] : [], errors };
  }
  // 旧格式 / 多段字符串：先整体认一遍格式，认不出就给一条清晰的中文错误
  // （避免把"这不是 JSON"这种输入拆成 "这不是" / "JSON" 两段，报出误导性的错）
  const RANGE_LIST = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}(\s*[,;，；\s]\s*\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2})*$/;
  if (!RANGE_LIST.test(text)) {
    errors.push(
      `静默时段格式无法识别：「${text.slice(0, 40)}」应为 JSON 数组（[{"start":"23:00","end":"08:00"}]）或 "HH:MM-HH:MM"`,
    );
    return { ranges: [], errors };
  }
  const pieces = text
    .split(/[,;，；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const ranges: QuietRange[] = [];
  pieces.forEach((p, i) => {
    const r = normRange(p, i, errors);
    if (r) ranges.push(r);
  });
  return { ranges, errors };
}

/** 取某一时刻在指定时区（缺省本地）的「当天第几分钟」 */
function minutesOfDay(now: number, tz?: string): number {
  if (tz) {
    try {
      const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      const parts = fmt.formatToParts(new Date(now));
      const h = Number(parts.find((p) => p.type === 'hour')?.value);
      const m = Number(parts.find((p) => p.type === 'minute')?.value);
      if (Number.isFinite(h) && Number.isFinite(m)) return (h % 24) * 60 + m;
    } catch {
      /* 非法时区 → 退回本地时间，不抛 */
    }
  }
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * 该时刻是否落在任一静默段内。
 * - 支持多段、跨天（23:00-08:00 在 00:30 判 true、10:00 判 false）；
 * - `start === end` 视为关闭该段；
 * - 空数组 = 不静默；
 * - `tz` 可给 IANA 时区（如 "Asia/Shanghai"），非法时区退回本地时间。
 */
export function isQuietAt(ranges: QuietRange[], now: number, tz?: string): boolean {
  if (!Array.isArray(ranges) || !ranges.length) return false;
  const cur = minutesOfDay(now, tz);
  for (const r of ranges) {
    const s = toMinutes(r?.start ?? '');
    const e = toMinutes(r?.end ?? '');
    if (s === null || e === null || s === e) continue; // 非法/关闭段直接跳过
    if (s < e) {
      if (cur >= s && cur < e) return true;
    } else if (cur >= s || cur < e) {
      // 跨天：今天 s 点之后，或明天 e 点之前
      return true;
    }
  }
  return false;
}

/**
 * 解析「当前生效」的静默段，并说明来源：
 *  - `quiet.hours` 有内容（含显式 `[]`）→ 用它；
 *  - 缺失 / 空串 / 整段非法 → 回退旧键 `proactive.quietHours`；
 *  - 两者都没有 → `none`（不静默）。
 */
export function effectiveQuietRanges(
  values: Record<string, unknown> | null | undefined,
  now: number = Date.now(),
): {
  ranges: QuietRange[];
  source: QuietSource;
  errors: string[];
} {
  const v = values ?? {};
  // 2026-11-24：工作日/周末分开的时段优先。今天周六日就用 weekendHours，否则 weekdayHours；
  // 对应那份没填（或整段非法）→ 落回通用的 quiet.hours / 旧键，不让"填错了"把静默直接关掉。
  const dayKey: QuietSource = isWeekendAt(now) ? 'quiet.weekendHours' : 'quiet.weekdayHours';
  const rawDay = v[dayKey];
  const hasDay = !(rawDay === undefined || rawDay === null || (typeof rawDay === 'string' && rawDay.trim() === ''));
  if (hasDay) {
    const parsedDay = parseQuietRanges(rawDay);
    if (parsedDay.ranges.length || parsedDay.errors.length === 0) {
      return { ranges: parsedDay.ranges, source: dayKey, errors: parsedDay.errors };
    }
    // 日型配置非法：继续往下用通用配置，同时把错误带出去（上层能提示"你填的那份没生效"）
    const fallThrough = effectiveGeneric(v);
    return { ...fallThrough, errors: [...parsedDay.errors, ...fallThrough.errors] };
  }
  return effectiveGeneric(v);
}

/** 通用静默：quiet.hours（含显式空数组）→ 旧键 proactive.quietHours */
function effectiveGeneric(v: Record<string, unknown>): { ranges: QuietRange[]; source: QuietSource; errors: string[] } {
  const rawNew = v['quiet.hours'];
  const hasNew = !(rawNew === undefined || rawNew === null || (typeof rawNew === 'string' && rawNew.trim() === ''));
  if (hasNew) {
    const parsed = parseQuietRanges(rawNew);
    if (parsed.ranges.length || parsed.errors.length === 0) {
      return { ranges: parsed.ranges, source: 'quiet.hours', errors: parsed.errors };
    }
    // 整段非法：回退旧键（并保留 errors 让上层能提示「你配的新格式没生效」）
    const legacyErr = parsed.errors;
    const legacy = effectiveLegacy(v);
    if (legacy.ranges.length) return { ranges: legacy.ranges, source: 'proactive.quietHours', errors: legacyErr };
    return { ranges: [], source: 'none', errors: legacyErr };
  }
  return effectiveLegacy(v);
}

function effectiveLegacy(v: Record<string, unknown>): { ranges: QuietRange[]; source: QuietSource; errors: string[] } {
  const raw = v['proactive.quietHours'];
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ranges: [], source: 'none', errors: [] };
  }
  const parsed = parseQuietRanges(raw);
  if (!parsed.ranges.length) return { ranges: [], source: 'none', errors: parsed.errors };
  return { ranges: parsed.ranges, source: 'proactive.quietHours', errors: parsed.errors };
}

/**
 * 该场景此刻是否「应被静默限制」。
 *  - 开关关掉 → 一律 false（该场景不受静默影响）；
 *  - alerts 用 `quiet.allowAlerts`：true（默认）= 允许告警 = 返回 false；false = 告警也被静默限制。
 */
export function isQuietNow(
  values: Record<string, unknown>,
  now: number,
  scene: QuietScene,
): boolean {
  // 一键静默 = 所有场景都当静默处理（等于"全天静默"，但不等价于改了他的时段配置）
  if (mutedAll(values)) return true;
  const sw = QUIET_SCENE_SWITCH[scene];
  if (!sw) return false;
  const raw = (values ?? {})[sw.key];
  // invert=false：开关 true 才受限；invert=true：开关 false 才受限（allowAlerts）
  const restricted = sw.invert ? raw === false : raw !== false;
  if (!restricted) return false;
  const { ranges } = effectiveQuietRanges(values, now);
  return isQuietAt(ranges, now);
}

/**
 * 下一次「静默结束」的时间戳（给"改期重排"用）：
 *  - 当前不静默 → 返回 now；
 *  - 当前静默 → 返回所有命中段里**最早**的结束时刻（跨天自动算到明天）；
 *  - 命中段算不出结束（理论上不会）→ 返回 now，绝不返回过去的时间。
 */
export function nextQuietEnd(values: Record<string, unknown>, now: number): number {
  const { ranges } = effectiveQuietRanges(values, now);
  if (!isQuietAt(ranges, now)) return now;
  const cur = minutesOfDay(now);
  const base = new Date(now);
  base.setSeconds(0, 0);
  let best = 0;
  for (const r of ranges) {
    const s = toMinutes(r?.start ?? '');
    const e = toMinutes(r?.end ?? '');
    if (s === null || e === null || s === e) continue;
    const active = s < e ? cur >= s && cur < e : cur >= s || cur < e;
    if (!active) continue;
    const end = new Date(base);
    end.setHours(Math.floor(e / 60), e % 60, 0, 0);
    if (s > e && cur >= s) {
      // 跨天且现在在"今天这一头"：结束在明天
      end.setDate(end.getDate() + 1);
    }
    const ts = end.getTime();
    if (ts > now && (best === 0 || ts < best)) best = ts;
  }
  return best > now ? best : now;
}

/**
 * 人话描述（控制台/日志用）：
 *   `静默 23:00-08:00（跨天）+13:00-14:00`
 *   `静默 22:00-06:00（跨天，来自旧键 proactive.quietHours）`
 *   `静默时段：未开启（全天可发）`
 */
export function describeQuiet(values: Record<string, unknown> | null | undefined, now: number = Date.now()): string {
  const v = values ?? {};
  if (mutedAll(v)) return '一键静默已开启：除你本人说的话以外，她的所有主动行为都停了';
  const { ranges, source, errors } = effectiveQuietRanges(v, now);
  if (!ranges.length) {
    const tail = errors.length ? `（有 ${errors.length} 段格式非法，已忽略）` : '';
    return `静默时段：未开启（全天可发）${tail}`;
  }
  const body = ranges
    .map((r) => {
      const s = toMinutes(r.start);
      const e = toMinutes(r.end);
      const cross = s !== null && e !== null && s > e ? '（跨天）' : '';
      return `${r.start}-${r.end}${cross}`;
    })
    .join('+');
  const which =
    source === 'quiet.weekendHours' ? '，周末时段' : source === 'quiet.weekdayHours' ? '，工作日时段' : '';
  const legacy = source === 'proactive.quietHours' ? '，来自旧键 proactive.quietHours' : '';
  const bad = errors.length ? `（有 ${errors.length} 段格式非法，已忽略）` : '';
  return `静默 ${body}${which}${legacy}${bad}`;
}
