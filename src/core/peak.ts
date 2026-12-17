/**
 * 高峰时段限制（"上班时间别理闲人"）：全项目唯一的高峰时段解析与判定口。
 *
 * 与静默时段（quiet.ts）的区别：
 *  - quiet 管的是**夜里别主动打扰人**，白天照常回消息；
 *  - peak 管的是**白天某个时段整体降噪**：除创建者外，不回复、不主动、不发动态/视频、不自主画图。
 *
 * 配置（settings，默认关闭，不影响现有行为）：
 *  - `peak.enabled`       boolean，默认 false
 *  - `peak.weekday`       周一到周五的时段，默认 `'09:00-18:00'`；支持 `'09:00-12:00,13:30-18:00'` 多段或 JSON 数组
 *  - `peak.weekend`       周六周日的时段，默认 `''`（不限制）
 *  - `peak.replyNonOwner` true = 高峰时段给非创建者回一条固定提示；默认 false（完全不回）
 *  - `peak.replyText`     上面那条提示文案
 *
 * 规则：
 *  - 跨天（22:00-02:00）按「今天 22:00 到明天 02:00」判定；
 *  - `start === end` 视为关闭该段；空串/空数组 = 该天不限制；
 *  - 非法格式**不抛异常**，中文原因放进 `errors`（控制台做红字），且**不判定为高峰**（宁可放开也不莫名锁死）；
 *  - 纯函数、不读盘、不依赖 Engine，便于单测与控制台复用。
 */

import { isQuietAt, parseQuietRanges, type QuietRange } from './quiet.ts';

export interface PeakState {
  enabled: boolean;
  active: boolean;
  /** 今天按哪一套时段判定（周六周日算 weekend） */
  day: 'weekday' | 'weekend';
  ranges: QuietRange[];
  errors: string[];
  /** active 时的结束时间戳（用于"预计 xx 恢复"）；非 active 为 now */
  until: number;
  /** 人话：`工作日 09:00-18:00` */
  label: string;
  /** 当前主模型端点是不是本机（本地模型 = 不花钱，不受高峰限制） */
  local: boolean;
  /** 当前端点（排障用，脱敏只留 host:port） */
  endpoint: string;
  /** 明明开了总开关却被跳过时的原因；null = 没跳过 */
  skipped: 'local_model' | null;
}

const LOCAL_HOST_RE = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1)(?::(\d+))?(?:[/?#]|$)/i;

/** baseUrl 是否指向本机（LM Studio/Ollama/DSH 网关都在本机，按"免费"处理） */
export function isLocalEndpoint(baseUrl: string): boolean {
  return LOCAL_HOST_RE.test(String(baseUrl ?? '').trim());
}

/** 只留 host:port，避免把带 token 的 URL 打进日志/界面 */
function safeEndpoint(baseUrl: string): string {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
    return `${u.protocol}//${u.host}`;
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/([?&](?:key|token|api_key)=)[^&]*/gi, '$1***').slice(0, 80);
  }
}

/**
 * 当前主模型端点：`providers.active` 指向的那条优先，没有就回落到 `provider.baseUrl`。
 * `providers.list` 是 json 类型设置，可能是数组也可能是字符串，两种都认。
 */
export function currentModelEndpoint(values: Record<string, unknown> | null | undefined): string {
  const v = values ?? {};
  const fallback = String(v['provider.baseUrl'] ?? 'http://127.0.0.1:1234/v1');
  const active = String(v['providers.active'] ?? '').trim();
  if (!active) return fallback;
  let list: unknown = v['providers.list'];
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return fallback;
    }
  }
  if (!Array.isArray(list)) return fallback;
  const hit = list.find((x): x is { id?: unknown; baseUrl?: unknown } => Boolean(x) && typeof x === 'object' && String((x as { id?: unknown }).id ?? '') === active);
  const baseUrl = String(hit?.baseUrl ?? '').trim();
  return baseUrl || fallback;
}

/**
 * 高峰时段到底该不该管：总开关 + "仅在线 API 生效"。
 * 本机端点（127.0.0.1/localhost/::1）一律跳过——本地模型不烧钱也不限流，
 * 用户说得很明确："本地模型记得不受影响，除非用在线 api 才会这样"。
 */
export function peakApplies(values: Record<string, unknown> | null | undefined): { applies: boolean; local: boolean; endpoint: string } {
  const v = values ?? {};
  const endpoint = currentModelEndpoint(v);
  const local = isLocalEndpoint(endpoint);
  const onlineOnly = v['peak.onlineOnly'] !== false; // 默认 true
  const applies = v['peak.enabled'] === true && !(onlineOnly && local);
  return { applies, local, endpoint: safeEndpoint(endpoint) };
}


function toMinutesOf(hhmmText: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmmText ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi) || h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** 当前命中段里最早的结束时刻（跨天自动算到明天；算不出就返回 now） */
function nextEndIn(ranges: QuietRange[], now: number): number {
  if (!isQuietAt(ranges, now)) return now;
  const cur = new Date(now).getHours() * 60 + new Date(now).getMinutes();
  const base = new Date(now);
  base.setSeconds(0, 0);
  let best = 0;
  for (const r of ranges) {
    const s = toMinutesOf(r?.start ?? '');
    const e = toMinutesOf(r?.end ?? '');
    if (s === null || e === null || s === e) continue;
    const active = s < e ? cur >= s && cur < e : cur >= s || cur < e;
    if (!active) continue;
    const end = new Date(base);
    end.setHours(Math.floor(e / 60), e % 60, 0, 0);
    if (s > e && cur >= s) end.setDate(end.getDate() + 1);
    const ts = end.getTime();
    if (ts > now && (best === 0 || ts < best)) best = ts;
  }
  return best > now ? best : now;
}

function labelOf(ranges: QuietRange[]): string {
  if (!ranges.length) return '未设置';
  return ranges
    .map((r) => {
      const s = toMinutesOf(r.start);
      const e = toMinutesOf(r.end);
      const cross = s !== null && e !== null && s > e ? '（跨天）' : '';
      return `${r.start}-${r.end}${cross}`;
    })
    .join(' + ');
}

/**
 * 解析并判定当前是否处于高峰时段。
 * `now` 用本地时区，与用户填的钟点一致（不做 UTC 换算，避免"我填 9 点它按 1 点"）。
 */
export function peakState(values: Record<string, unknown> | null | undefined, now = Date.now()): PeakState {
  const v = values ?? {};
  const enabled = v['peak.enabled'] === true;
  const applies = peakApplies(v);
  const skipped: 'local_model' | null = enabled && !applies.applies ? 'local_model' : null;
  const d = new Date(now);
  const dow = d.getDay(); // 0 周日 … 6 周六
  const day: 'weekday' | 'weekend' = dow === 0 || dow === 6 ? 'weekend' : 'weekday';
  const raw = day === 'weekend' ? (v['peak.weekend'] ?? '') : (v['peak.weekday'] ?? '09:00-18:00');
  const parsed = parseQuietRanges(raw);
  const ranges = parsed.ranges;
  const label = `${day === 'weekend' ? '周末' : '工作日'} ${labelOf(ranges)}${skipped ? '（本地模型，不受限）' : ''}`;
  const base = { enabled, day, ranges, errors: parsed.errors, label, local: applies.local, endpoint: applies.endpoint, skipped };
  if (!enabled || !ranges.length || skipped) {
    return { ...base, active: false, until: now };
  }
  const active = isQuietAt(ranges, now);
  return { ...base, active, until: active ? nextEndIn(ranges, now) : now };
}

export function isPeakNow(values: Record<string, unknown> | null | undefined, now = Date.now()): boolean {
  return peakState(values, now).active;
}

/**
 * 入站消息该不该被压住：
 *  - 非高峰 → 不压；
 *  - 高峰 + 创建者 → 不压（"除了创建者"）；
 *  - 高峰 + 其他人 → 压（默认不回；是否回一条固定提示由 `peak.replyNonOwner` 决定，那是调用方的事）。
 */
export function shouldPauseInbound(
  values: Record<string, unknown> | null | undefined,
  now: number,
  opts: { isCreator: boolean },
): { pause: boolean; until: number; label: string } {
  const st = peakState(values, now);
  if (!st.active) return { pause: false, until: now, label: st.label };
  if (opts.isCreator) return { pause: false, until: st.until, label: st.label };
  return { pause: true, until: st.until, label: st.label };
}

/** 人话描述（控制台/日志用）：`高峰时段：工作日 09:00-18:00（周末不限制）` */
export function describePeak(values: Record<string, unknown> | null | undefined): string {
  const v = values ?? {};
  if (v['peak.enabled'] !== true) return '高峰时段：未开启';
  const wk = parseQuietRanges(v['peak.weekday'] ?? '09:00-18:00');
  const we = parseQuietRanges(v['peak.weekend'] ?? '');
  const bad = [...wk.errors, ...we.errors];
  const applies = peakApplies(v);
  const localNote = applies.applies ? '' : `；当前是本机模型（${applies.endpoint}），本地不受限`;
  return `高峰时段：工作日 ${labelOf(wk.ranges)}；周末 ${we.ranges.length ? labelOf(we.ranges) : '不限制'}${bad.length ? `（有 ${bad.length} 段格式非法，已忽略）` : ''}${localNote}`;
}

/** 给状态栏用：`至 18:00`（跨天时带上"明天"） */
export function untilText(until: number, now = Date.now()): string {
  if (!until || until <= now) return '';
  const d1 = new Date(now);
  const d2 = new Date(until);
  const sameDay = d1.toDateString() === d2.toDateString();
  const tomorrow = new Date(now + 86_400_000).toDateString() === d2.toDateString();
  const clock = `${String(d2.getHours()).padStart(2, '0')}:${String(d2.getMinutes()).padStart(2, '0')}`;
  return sameDay ? `至 ${clock}` : tomorrow ? `至明天 ${clock}` : `至 ${clock}`;
}
