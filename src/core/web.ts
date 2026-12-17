/**
 * 3.13 联网（可选增强）：搜索 + 抓取，结果**先过隐私闸**再进 prompt。
 *
 * 纪律：
 *  - 默认关闭（`net.enabled=false`），开了才会联网；
 *  - 只抓公开网页，不抓需要登录的内容；
 *  - 抓回来的正文先 inspect()，有 PII 就整段丢弃（fail-closed），不做“先注入再遮”；
 *  - 失败不编造：搜不到就明确说「没搜到」，抓不到就说明原因。
 */

import { inspect } from './privacy.ts';

export interface WebResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebAnswer {
  ok: boolean;
  query: string;
  /** 过闸后的实际查询词（被打了码就不会含原文） */
  effectiveQuery?: string;
  results: WebResult[];
  fetched?: { url: string; title: string; text: string };
  blocked?: { where: string; categories: string[] };
  error?: string;
  elapsedMs: number;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface WebSearchOptions {
  limit?: number;
  timeoutMs?: number;
  /** 自托管 SearXNG 基址；给了就走它（零 API Key），否则退回 DuckDuckGo/Bing */
  baseUrl?: string;
  apiKey?: string;
}

/** SearXNG：自托管、零 API Key，需在 settings.yml 里开 json 格式输出 */
export async function searxngSearch(query: string, opts: WebSearchOptions = {}): Promise<{ ok: boolean; results: WebResult[]; error?: string }> {
  const base = String(opts.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) return { ok: false, results: [], error: 'searxng_not_configured' };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 10000);
    const url = base + '/search?q=' + encodeURIComponent(query) + '&format=json&language=zh-CN&safesearch=1';
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json', ...(opts.apiKey ? { authorization: 'Bearer ' + opts.apiKey } : {}) }, signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, results: [], error: `searxng_http_${r.status}` };
    const j = (await r.json().catch(() => null)) as { results?: Array<{ title?: string; url?: string; content?: string }> } | null;
    const results = (j?.results ?? [])
      .filter((x) => x.url && x.title)
      .slice(0, opts.limit ?? 5)
      .map((x) => ({ title: String(x.title).slice(0, 120), url: String(x.url), snippet: String(x.content ?? '').slice(0, 220) }));
    return results.length ? { ok: true, results } : { ok: false, results: [], error: 'searxng_no_result' };
  } catch (e) {
    return { ok: false, results: [], error: `searxng_unreachable:${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 搜索：优先 SearXNG（配置了才走），否则 DuckDuckGo HTML → Bing */
export async function webSearch(query: string, opts: WebSearchOptions = {}): Promise<{ ok: boolean; results: WebResult[]; error?: string }> {
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, results: [], error: 'empty_query' };
  if (opts.baseUrl) {
    const s = await searxngSearch(q, opts);
    if (s.ok) return s;
    // SearXNG 不可用就自动降级到免 Key 的 DDG/Bing，不让联网能力整体失效
  }
  const limit = opts.limit ?? 5;
  const timeoutMs = opts.timeoutMs ?? 12000;
  const attempts: Array<{ name: string; url: string }> = [
    { name: 'ddg', url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q) },
    { name: 'bing', url: 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN' },
  ];
  let lastErr = '';
  for (const a of attempts) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      const r = await fetch(a.url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: ac.signal });
      clearTimeout(timer);
      if (!r.ok) {
        lastErr = `${a.name}_http_${r.status}`;
        continue;
      }
      const html = await r.text();
      const results = a.name === 'ddg' ? parseDdg(html, limit) : parseBing(html, limit);
      if (results.length) return { ok: true, results };
      lastErr = `${a.name}_no_result`;
    } catch (e) {
      lastErr = `${a.name}:${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return { ok: false, results: [], error: lastErr || 'search_failed' };
}

function parseDdg(html: string, limit: number): WebResult[] {
  const out: WebResult[] = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snips = [...html.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => stripTags(m[1]));
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(html)) && out.length < limit) {
    const url = decodeURIComponent(m[1].replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/, '').split('&rut=')[0]);
    if (!/^https?:/.test(url)) continue;
    out.push({ title: stripTags(m[2]).slice(0, 120), url, snippet: (snips[i] ?? '').slice(0, 220) });
    i++;
  }
  return out;
}

function parseBing(html: string, limit: number): WebResult[] {
  const out: WebResult[] = [];
  const blocks = html.split(/<li class="b_algo"/).slice(1, limit + 1);
  for (const b of blocks) {
    const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    const p = /<p[^>]*>([\s\S]*?)<\/p>/.exec(b);
    out.push({ title: stripTags(a[2]).slice(0, 120), url: a[1], snippet: p ? stripTags(p[1]).slice(0, 220) : '' });
  }
  return out;
}

/**
 * 内网/本机地址判定：联网抓取是「抓公开网页」，不能变成打内网的跳板
 * （用户/模型都能填 URL；ComfyUI、控制台、路由器管理页都在 127.x/192.168.x 上）。
 */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 抓正文（公开页），返回纯文本；正文超过 4000 字截断 */
export async function webFetch(url: string, opts: { timeoutMs?: number; maxChars?: number } = {}): Promise<{ ok: boolean; title?: string; text?: string; error?: string }> {
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'bad_url' };
  try {
    const host = new URL(url).hostname;
    if (isPrivateHost(host)) return { ok: false, error: 'private_host_blocked' };
  } catch {
    return { ok: false, error: 'bad_url' };
  }
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 15000);
    const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, error: `http_${r.status}` };
    const ct = r.headers.get('content-type') ?? '';
    if (!/text\/html|text\/plain|application\/json/i.test(ct)) return { ok: false, error: 'unsupported_content:' + ct };
    const raw = await r.text();
    const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] ?? '').trim().slice(0, 120);
    const text = stripTags(raw).slice(0, opts.maxChars ?? 4000);
    return { ok: true, title, text };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 完整流程：搜索 → 过闸（查询与结果都要干净）→ 抓第一条正文 → 再过闸。
 * 任何一步过闸失败都整段丢弃并说明，不把可疑内容送进模型。
 */
export async function webAnswer(query: string, opts: { limit?: number; fetchTop?: boolean; maxChars?: number; baseUrl?: string; apiKey?: string } = {}): Promise<WebAnswer> {
  const t0 = Date.now();
  const qGate = inspect(query, 'web-search');
  if (qGate.storage === 'block') {
    return { ok: false, query, results: [], blocked: { where: 'query', categories: qGate.categories }, error: 'query_blocked', elapsedMs: Date.now() - t0 };
  }
  const s = await webSearch(qGate.redacted || query, { limit: opts.limit ?? 5, baseUrl: opts.baseUrl, apiKey: opts.apiKey });
  if (!s.ok) return { ok: false, query, effectiveQuery: qGate.redacted, results: [], error: s.error, elapsedMs: Date.now() - t0 };

  const clean: WebResult[] = [];
  for (const r of s.results) {
    const g = inspect(`${r.title}\n${r.snippet}`, 'web-result');
    if (g.storage === 'block') continue; // 有 PII 的结果整条丢
    clean.push({ ...r, title: g.redacted ? r.title : r.title, snippet: g.storage === 'redact' ? g.redacted : r.snippet });
  }
  let fetched: WebAnswer['fetched'];
  if (opts.fetchTop !== false && clean[0]) {
    const f = await webFetch(clean[0].url, { maxChars: opts.maxChars ?? 4000 });
    if (f.ok && f.text) {
      const g = inspect(f.text, 'web-page');
      if (g.storage === 'block') {
        return { ok: true, query, effectiveQuery: qGate.redacted, results: clean, blocked: { where: 'page', categories: g.categories }, error: 'page_blocked', elapsedMs: Date.now() - t0 };
      }
      fetched = { url: clean[0].url, title: f.title ?? clean[0].title, text: g.storage === 'redact' ? g.redacted : f.text };
    }
  }
  return { ok: true, query, effectiveQuery: qGate.redacted, results: clean, fetched, elapsedMs: Date.now() - t0 };
}

/** 拼成可注入 prompt 的一段（带来源 URL，模型要能说出来源） */
export function formatWebBlock(a: WebAnswer): string {
  if (!a.ok) return '';
  const lines: string[] = [`[联网检索] ${a.query}`];
  a.results.slice(0, 5).forEach((r, i) => lines.push(`${i + 1}. ${r.title} — ${r.url}\n   ${r.snippet}`));
  if (a.fetched) lines.push(`[正文摘录 ${a.fetched.url}]\n${a.fetched.text.slice(0, 1800)}`);
  lines.push('（引用时请附上来源 URL；没搜到就直说没搜到）');
  return lines.join('\n');
}

/** 这个问句值不值得联网（省流量、省预算） */
export function shouldSearch(text: string): boolean {
  const q = String(text ?? '');
  if (/(搜一下|查一下|搜索|上网查|帮我查|最新|今天新闻|实时|价格|多少钱|谁是|什么时候发布)/.test(q)) return true;
  // 天气/时效事实：必须真查，不能让模型凭旧知识编
  if (/(天气|气温|温度|下雨|空气质量|雾霾|限号|汇率|股价|比分|热搜|新闻|发布会|上映|开售)/.test(q)) return true;
  if (/[?？]$/.test(q.trim()) && /(现在|目前|今天|明天|今年|2025|2026|最新)/.test(q)) return true;
  // 2026-11-19 修复「问她知不知道什么，她不联网」：对未知实体的求证式提问也要查。
  // 只认真正在问东西的句式（并且长度够长），避免「你好吗」「你怎么样」这种寒暄也去搜。
  const t = q.trim();
  if (t.length >= 8 && /(你知道|你认识|你听说过|你了解|是什么|是谁|干啥的|做什么的|哪个国家|哪一年|什么牌子|什么品牌|什么东西|什么公司|为什么)/.test(t)) return true;
  if (t.length >= 12 && /(吗|呢|么)$/.test(t) && /(知道|认识|听说|了解)/.test(t)) return true;
  return false;
}
