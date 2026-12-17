/**
 * 3.2 / 3.3 / 3.4 / 3.14 / 3.15 的执行点（补第一阶段报告缺失项）。
 * 全部纯函数 + 少量存储读写，便于自验。
 */

import type { MemoryItem } from './store.ts';

/* ---------------- 3.2 时间规范化 ---------------- */

const DAY = 86_400_000;

/** 中文数字 ≤ 九十 */
export function cnNum(s: string): number {
  const map: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.startsWith('十')) return 10 + (map[s[1]] ?? 0);
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    return (map[a] ?? 1) * 10 + (map[b] ?? 0);
  }
  return map[s] ?? 0;
}

/** 相对时间解析：返回绝对区间（左闭右开），解析不到返回 null */
export function parseRelativeTime(text: string, now = Date.now()): { start: number; end: number; matched: string } | null {
  const t = text;
  const day0 = new Date(now);
  day0.setHours(0, 0, 0, 0);
  const today = day0.getTime();
  const rules: Array<[RegExp, (m: RegExpMatchArray) => [number, number] | null]> = [
    [/今天|今日/, () => [today, today + DAY]],
    [/昨天|昨日/, () => [today - DAY, today]],
    [/前天/, () => [today - 2 * DAY, today - DAY]],
    [/(\d+|[一二三四五六七八九十])\s*天前/, (m) => {
      const n = cnNum(m[1]);
      const s = today - n * DAY;
      return [s, s + DAY];
    }],
    [/(\d+|[一二三四五六七八九十])\s*(周|星期)前/, (m) => {
      const n = cnNum(m[1]) * 7;
      const s = today - n * DAY;
      return [s, s + DAY];
    }],
    [/(\d+|[一二三四五六七八九十])\s*个?月前/, (m) => {
      const n = cnNum(m[1]);
      const s = today - n * 30 * DAY;
      return [s, s + 30 * DAY];
    }],
    [/上周|上个?星期/, () => {
      const dow = (new Date(today).getDay() + 6) % 7; // 周一=0
      const thisMonday = today - dow * DAY;
      return [thisMonday - 7 * DAY, thisMonday];
    }],
    [/这周|本周/, () => {
      const dow = (new Date(today).getDay() + 6) % 7;
      return [today - dow * DAY, today - dow * DAY + 7 * DAY];
    }],
    [/去年/, () => {
      const y = new Date(now).getFullYear() - 1;
      return [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()];
    }],
    [/今年/, () => {
      const y = new Date(now).getFullYear();
      return [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()];
    }],
    [/(\d{4})[年\-\/](\d{1,2})[月\-\/](\d{1,2})/, (m) => {
      const s = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      return [s, s + DAY];
    }],
  ];
  for (const [re, fn] of rules) {
    const m = t.match(re);
    if (m) {
      const r = fn(m);
      if (r) return { start: r[0], end: r[1], matched: m[0] };
    }
  }
  return null;
}

/** 跨轮时间锚：从历史消息里找最近一次不同时间表达，把本轮的“那次/那天”锚过去 */
export function resolveAnchor(history: Array<{ text: string; at: number }>, query: string): { start: number; end: number } | null {
  if (!/那次|那天|那时|那会儿|之前那次/.test(query)) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const r = parseRelativeTime(history[i].text, history[i].at);
    if (r) return { start: r.start, end: r.end };
  }
  return null;
}

/* ---------------- 3.3 白盒溯源 ---------------- */

export interface ProvenanceCheck {
  ok: boolean;
  broken: boolean;
  refs: string[];
}

/** L2/L3 的 source_refs 必须能点到 L0（形如 a#12 / archive:12）；断裂则标 broken */
export function checkProvenance(item: Pick<MemoryItem, 'source_refs' | 'derived'>, archiveSeqs: Set<number>): ProvenanceCheck {
  const refs = item.source_refs ?? [];
  if (!refs.length) return { ok: !item.derived, broken: false, refs };
  const ok = refs.some((r) => {
    const m = /#(\d+)$/.exec(r);
    if (m) return archiveSeqs.has(Number(m[1]));
    return false;
  });
  return { ok, broken: !ok, refs };
}

/* ---------------- 3.4 权重补漏 ---------------- */

/** 惊讶度：与已有信念冲突（否定/相反事实）→ 提高权重 */
export function surpriseBoost(text: string, existing: MemoryItem[]): number {
  const neg = /不是|并非|其实不|改主意|不再/.test(text);
  const overlap = existing.filter((e) => {
    const a = new Set(e.text.split(/[\s，。,.!！?？]/).filter((x) => x.length >= 2));
    const b = text.split(/[\s，。,.!！?？]/).filter((x) => x.length >= 2);
    return b.some((w) => a.has(w));
  });
  if (neg && overlap.length) return 1.6;
  if (neg) return 1.2;
  return 1;
}

/** 高唤醒 + 承重 → Flash 区（短期保权，冷启动后仍进首轮检索） */
export function isFlash(item: Pick<MemoryItem, 'emotion' | 'load_bearing' | 'mention_time'>): boolean {
  const arousal = item.emotion?.arousal ?? 0;
  const strong = arousal >= 0.75 && (item.load_bearing ?? 0) >= 1.2;
  const fresh = Date.now() - item.mention_time <= 3 * DAY;
  return strong && fresh;
}

/** 反刍抑制：同一节点在窗口内被频繁召回 → 降权 */
export function ruminationFactor(recallCount: number, windowMinutes = 30): number {
  if (recallCount <= 1) return 1;
  const base = Math.min(0.75, 0.15 * (windowMinutes / 30));
  return Math.max(0.35, 1 - base * (recallCount - 1));
}

/** 共激活边：同一轮被一起召回的条目建边，联合召回时互相加权 */
export function coActivationDelta(pairs: Array<[string, string]>, seen: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [a, b] of pairs) {
    const k = a < b ? `${a}|${b}` : `${b}|${a}`;
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    out.set(k, 1 + Math.min(0.5, 0.1 * n));
  }
  return out;
}

/* ---------------- 3.15 双轨 Token ---------------- */

export type Track = 'local' | 'online';

/**
 * 本地轨道：不压缩，原样注入（本地显存/上下文可控，压缩反而丢细节）。
 * 在线轨道：稳定前缀在前（利于命中 provider 缓存）、波动内容后置、动态工具注入。
 */
export function buildPromptByTrack(input: {
  track: Track;
  system: string;
  memory: string;
  recent: string;
  tools: string[];
}): { text: string; strategy: string } {
  if (input.track === 'local') {
    return {
      text: [input.system, input.memory, input.recent, input.tools.join('\n')].filter(Boolean).join('\n\n'),
      strategy: 'local-raw',
    };
  }
  const stable = [input.system].filter(Boolean).join('\n');
  const volatile = [input.memory, input.recent].filter(Boolean).join('\n\n');
  const tools = input.tools.length ? '\n\n[可用工具]\n' + input.tools.join('\n') : '';
  return { text: stable + '\n\n' + volatile + tools, strategy: 'online-cache-aware' };
}

/** 在线轨道压缩：超预算时按“压缩波动段、保留稳定段”处理 */
export function compactForOnline(text: string, budgetTokens: number, est: (t: string) => number): string {
  if (est(text) <= budgetTokens) return text;
  const paras = text.split('\n\n');
  const keep = paras.slice(0, 2).join('\n\n');
  const rest = paras.slice(2).join('\n\n');
  const room = Math.max(200, budgetTokens - est(keep) - 50);
  const cut = Math.max(0, Math.floor(rest.length * Math.min(1, room / Math.max(1, est(rest)))));
  return keep + '\n\n' + rest.slice(0, cut) + '\n…（在线轨道已压缩）';
}
