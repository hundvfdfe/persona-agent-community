/**
 * 在线搜表情 —— 服务端模块（搜索 / 下载 / 隐私闸 / 复用图库入库 / 本地优先挑选）。
 *
 * 定位：
 *  - **搜索源可配置、不写死**：设置项 `sticker.search.*` 决定 enabled / provider / url / apiKey / 预算。
 *    支持的 provider：custom（自建代理，三种响应形状都吃）、bing（默认，免 key）、tenor / giphy（官方 API，需 key）。
 *  - **链式回退**：`provider='auto'` 时 custom（配了 url 才用）→ bing → tenor/giphy（有 key 才进链）。
 *    显式指定 provider 就只跑它，不偷偷换别的（没 key 直接 `provider_needs_key`，不假装成功）。
 *  - **绝不编造 url**：搜不到 / 全被拦 / 网络失败 一律 `ok:false` 且 reason 说人话
 *    （`no_results` / `all_blocked` / `http_<code>` / `ENOTFOUND` / `timeout` / `provider_needs_key` / `daily_cap`）。
 *  - **落库复用 gallery**：图片下载到临时目录 → 隐私闸 → `gallery.ingestLocalImage()`
 *    （sha256 去重 / magic 嗅探 / 标签派生全在里面，本模块不另写一套落库逻辑）。
 *  - 本模块**不含** UI / 路由 / 设置字段定义：设置项由控制台侧维护，这里只按 key 读字符串。
 *
 * 落盘约定：
 *  - 每日额度：`<memoryRoot>/runtime/sticker-search-quota.json`（`{ day, used }`，day 为本地日期）；
 *  - 临时下载目录：`<memoryRoot>/runtime/sticker-in/`（save=false 时留下给调用方预览；
 *    save=true 入库成功后删掉临时文件，避免同一份字节存两处）。
 */

import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Engine } from './pipeline.ts';
import type { Sticker } from './store.ts';
import type { EmotionTag, SemanticSticker, StickerWithExtra } from './stickers.ts';
import {
  EMOTION_TAGS,
  emotionFromText,
  extractTagsFromText,
  findStickersByEmotion,
  pickStickerByEmotion,
  semanticPickSticker,
  stickerEmotionTags,
} from './stickers.ts';
import { listAllStickersForPick } from './stickerpack.ts';
import { GALLERY_MAX_BYTES, ingestLocalImage, sniffImageExt } from './gallery.ts';
import { inspect } from './privacy.ts';

/* ---------------- 常量 ---------------- */

/** 支持的搜索源（'auto' = 按链回退） */
export type StickerSearchProvider = 'auto' | 'bing' | 'tenor' | 'giphy' | 'custom';

/** 单次搜索默认条数 */
export const DEFAULT_SEARCH_LIMIT = 5;

/** 默认每日上限（0 = 不限） */
export const DEFAULT_MAX_PER_DAY = 50;

/** 默认网络超时 */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** 单张图片大小上限（与图库入库同口径） */
export const MAX_IMAGE_BYTES = GALLERY_MAX_BYTES;

/** 每日额度文件（相对 runtime 目录） */
export const QUOTA_FILE = 'sticker-search-quota.json';

/** 临时下载目录（相对 runtime 目录） */
export const TEMP_DIR = 'sticker-in';

/** 抓网页时的 UA（部分站点对无 UA 请求直接 403） */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/* ---------------- 数据模型 ---------------- */

export interface SearchStickerItem {
  /** 原始图片直链（唯一，绝不编造） */
  url: string;
  thumbUrl?: string;
  title: string;
  /** 来源：bing / custom / tenor / giphy */
  source: string;
  /** 入库成功时 = 记录 id；save=false 时为空 */
  id?: string;
  /** save=true → 记录里的 local_path（相对 memoryRoot）；save=false → 临时绝对路径 */
  localPath?: string;
  license?: string;
}

export interface SearchResult {
  ok: boolean;
  reason?: string;
  provider?: string;
  query: string;
  items: SearchStickerItem[];
  saved?: number;
  warnings?: string[];
}

export interface SearchOptions {
  limit?: number;
  /** 只允许这些 provider 进链（空/缺省 = 按配置） */
  allowProviders?: string[];
  timeoutMs?: number;
  /** 缺省 true：下载后入库；false：只落临时目录 */
  save?: boolean;
}

export interface PickStickerOptions {
  /** 直接指定情绪（如「来个无语的表情」传 无语）；不传则从文本判定 */
  emotion?: string;
  limit?: number;
  save?: boolean;
  timeoutMs?: number;
  /** 上一条刚发过的图（本地挑选时硬排除） */
  lastId?: string;
  /** 人设偏好（本地挑选加权） */
  personaPrefs?: string[];
  /** 额外上下文标签（场景/话题词），参与本地语义重合打分 */
  contextTags?: string[];
  /** 额外/指定的语义包路径（目录或 index.json；缺省按设置与环境变量） */
  packPath?: string;
  /** 在线搜索的 query 覆盖（缺省用文本/情绪拼） */
  query?: string;
  /** 当前平台：platform1 时优先用主人收藏、且语义对得上的平台1原生表情 */
  preferPlatform?: string;
}

export interface PickStickerResult {
  from: 'local' | 'online' | 'none';
  sticker?: {
    id: string;
    ref: string;
    tags: string[];
    platform: string;
    url?: string;
    localPath?: string;
    emotion?: string;
    /** 梗图的意思（内置包/外部包有，用于回复文案） */
    title?: string;
  };
  result?: SearchResult;
  reason?: string;
  emotion?: EmotionTag;
  query?: string;
  /** 本地语义匹配的得分（0–1，排障用） */
  score?: number;
  /** 本地阶段没选中的人话原因（`no_semantic_match(...)` 等） */
  localWhy?: string;
  /** 候选池装载时的警告（缺标签的包条目、包缺失等） */
  warnings?: string[];
}

/** 生效中的搜索配置（设置项 → 运行时值） */
export interface SearchConfig {
  /** 有效开关（未配置 = true，直接调用 searchStickerOnline 仍可用；pick 走严格口径） */
  enabled: boolean;
  /** 设置里**显式写成 true** 才算开（pickStickerForText 的门槛） */
  enabledStrict: boolean;
  provider: StickerSearchProvider;
  url: string;
  apiKey: string;
  maxPerDay: number;
  timeoutMs: number;
}

/* ---------------- 小工具 ---------------- */

const asRec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const bool = (v: unknown): boolean => v === true || v === 'true' || v === 1 || v === '1';

/** 取嵌套字段（`['images','original','url']`） */
function deep(obj: unknown, keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    const r = asRec(cur);
    if (!(k in r)) return undefined;
    cur = r[k];
  }
  return cur;
}

/** 本地日期（额度按天重置） */
export function searchQuotaDay(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function runtimeDirOf(engine: Engine): string {
  const e = engine as unknown as { store?: { runtimeDir?: string; memoryRoot?: string } };
  const rt = str(e?.store?.runtimeDir);
  if (rt) return rt;
  const root = str(e?.store?.memoryRoot);
  return root ? join(root, 'runtime') : '';
}

/** 网络异常 → 说人话的 reason（ENOTFOUND / ECONNREFUSED / timeout …） */
function errReason(e: unknown): string {
  const err = e as { name?: string; message?: string; code?: string; cause?: { code?: string; name?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  const cause = err?.cause;
  if (cause?.code) return String(cause.code);
  if (cause?.name === 'TimeoutError') return 'timeout';
  if (err?.code) return String(err.code);
  const msg = String(err?.message ?? '');
  if (/aborted|timeout/i.test(msg)) return 'timeout';
  if (/getaddrinfo|ENOTFOUND/i.test(msg)) return 'ENOTFOUND';
  return msg ? `network_error(${msg.slice(0, 80)})` : 'network_error';
}

type FetchLike = (input: string, init?: Record<string, unknown>) => Promise<any>;

/** 每次调用时取全局 fetch（测试可替换 globalThis.fetch） */
function fetchImpl(): FetchLike | null {
  const f = (globalThis as unknown as { fetch?: FetchLike }).fetch;
  return typeof f === 'function' ? f : null;
}

interface HttpText {
  ok: boolean;
  status?: number;
  text?: string;
  reason?: string;
}

async function httpText(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<HttpText> {
  const f = fetchImpl();
  if (!f) return { ok: false, reason: 'fetch_unavailable' };
  try {
    const res = await f(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, ...headers },
      redirect: 'follow',
    });
    const status = Number(res?.status ?? 0);
    if (!res || res.ok === false) return { ok: false, status, reason: `http_${status || 'error'}` };
    const text = String(await res.text()).slice(0, 2_000_000);
    return { ok: true, status, text };
  } catch (e) {
    return { ok: false, reason: errReason(e) };
  }
}

interface HttpBytes {
  ok: boolean;
  status?: number;
  bytes?: Uint8Array;
  reason?: string;
}

async function httpBytes(url: string, timeoutMs: number): Promise<HttpBytes> {
  const f = fetchImpl();
  if (!f) return { ok: false, reason: 'fetch_unavailable' };
  try {
    const res = await f(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: 'image/*,*/*' },
      redirect: 'follow',
    });
    const status = Number(res?.status ?? 0);
    if (!res || res.ok === false) return { ok: false, status, reason: `http_${status || 'error'}` };
    const buf = new Uint8Array(await res.arrayBuffer());
    return { ok: true, status, bytes: buf };
  } catch (e) {
    return { ok: false, reason: errReason(e) };
  }
}

/* ---------------- 设置 ---------------- */

/**
 * 读 `sticker.search.*`（只按 key 读，不定义字段；设置项由控制台侧维护）。
 * apiKey 优先读 secrets（secret 类型落在 settings.secrets.json），再回退 values。
 */
export async function loadSearchConfig(engine: Engine): Promise<SearchConfig> {
  let values: Record<string, unknown> = {};
  let secrets: Record<string, unknown> = {};
  try {
    const cfg = await engine.settings.load();
    values = asRec(cfg?.values);
    secrets = asRec((cfg as unknown as { secrets?: unknown })?.secrets);
  } catch {
    /* 设置读不到 → 全用默认（bing 免 key 仍可用） */
  }
  const rawProvider = str(values['sticker.search.provider']).toLowerCase();
  const provider: StickerSearchProvider =
    rawProvider === 'custom' || rawProvider === 'bing' || rawProvider === 'tenor' || rawProvider === 'giphy' ? rawProvider : 'auto';
  const apiKey = str(secrets['sticker.search.apiKey']) || str(values['sticker.search.apiKey']);
  const enabledRaw = values['sticker.search.enabled'];
  return {
    enabled: enabledRaw === undefined ? true : bool(enabledRaw),
    enabledStrict: enabledRaw === true,
    provider,
    url: str(values['sticker.search.url']),
    apiKey,
    maxPerDay: num(values['sticker.search.maxPerDay'], DEFAULT_MAX_PER_DAY, 0, 1000),
    timeoutMs: num(values['sticker.search.timeoutMs'], DEFAULT_TIMEOUT_MS, 1000, 120_000),
  };
}

/* ---------------- 每日额度 ---------------- */

interface QuotaState {
  day: string;
  used: number;
}

async function readQuota(engine: Engine, now: number): Promise<QuotaState> {
  const day = searchQuotaDay(now);
  const dir = runtimeDirOf(engine);
  if (!dir) return { day, used: 0 };
  try {
    const raw = JSON.parse(await readFile(join(dir, QUOTA_FILE), 'utf8')) as { day?: unknown; used?: unknown };
    const used = Number(raw?.used);
    return { day: str(raw?.day) || day, used: Number.isFinite(used) && used > 0 ? Math.floor(used) : 0 };
  } catch {
    return { day, used: 0 };
  }
}

/**
 * 额度检查 + 计数（每次搜索算一次，失败的也计——防止反复重试刷屏）。
 * 没有 memoryRoot 时不计数也不阻断（避免测试/脱壳环境全被卡死）。
 */
async function consumeQuota(engine: Engine, maxPerDay: number, now: number): Promise<{ ok: boolean; used: number; max: number }> {
  const dir = runtimeDirOf(engine);
  if (!dir) return { ok: true, used: 0, max: maxPerDay };
  const cur = await readQuota(engine, now);
  const day = searchQuotaDay(now);
  const used = cur.day === day ? cur.used : 0;
  if (maxPerDay > 0 && used >= maxPerDay) return { ok: false, used, max: maxPerDay };
  const next: QuotaState = { day, used: used + 1 };
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, QUOTA_FILE), JSON.stringify(next), 'utf8');
  } catch {
    /* 额度写不进去不阻断搜索（记不了账而已） */
  }
  return { ok: true, used: next.used, max: maxPerDay };
}

/** 只读额度（排障/控制台用；不改计数） */
export async function readSearchQuota(engine: Engine, now = Date.now()): Promise<{ day: string; used: number; maxPerDay: number }> {
  const cfg = await loadSearchConfig(engine);
  const q = await readQuota(engine, now);
  const day = searchQuotaDay(now);
  return { day, used: q.day === day ? q.used : 0, maxPerDay: cfg.maxPerDay };
}

/* ---------------- 响应解析 ---------------- */

/** 从各种包装里取出候选数组 */
function payloadArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const rec = asRec(payload);
  for (const key of ['data', 'results', 'items', 'result', 'gifs']) {
    const v = rec[key];
    if (Array.isArray(v)) return v;
  }
  // 再下一层：{ data: { results: [...] } } 之类
  for (const key of ['data', 'results', 'response']) {
    const inner = asRec(rec[key]);
    for (const k2 of ['results', 'items', 'data', 'gifs']) {
      if (Array.isArray(inner[k2])) return inner[k2] as unknown[];
    }
  }
  return [];
}

/** 单条候选 → 统一形状（三种响应形状都从这里出） */
function itemFromUnknown(raw: unknown, source: string): SearchStickerItem | null {
  if (typeof raw === 'string') {
    const url = raw.trim();
    return /^https?:\/\//i.test(url) ? { url, title: '', source } : null;
  }
  const rec = asRec(raw);
  if (!Object.keys(rec).length) return null;
  const url =
    str(deep(rec, ['media_formats', 'gif', 'url'])) ||
    str(deep(rec, ['media_formats', 'mediumgif', 'url'])) ||
    str(deep(rec, ['images', 'original', 'url'])) ||
    str(deep(rec, ['images', 'downsized_large', 'url'])) ||
    str(rec.url) ||
    str(deep(rec, ['gif', 'url'])) ||
    str(rec.gif_url) ||
    str(rec.image_url);
  if (!/^https?:\/\//i.test(url)) return null;
  const thumbUrl =
    str(rec.thumbUrl) ||
    str(rec.thumb_url) ||
    str(rec.preview_url) ||
    str(deep(rec, ['images', 'fixed_height_small', 'url'])) ||
    str(deep(rec, ['images', 'fixed_height', 'url'])) ||
    str(deep(rec, ['media_formats', 'tinygif', 'url'])) ||
    str(deep(rec, ['media_formats', 'gifpreview', 'url']));
  const title = str(rec.title) || str(rec.content_description) || str(rec.description) || str(rec.alt) || str(rec.name);
  const license = str(rec.license) || str(rec.licence) || str(rec.attribution) || str(rec.source_attribution);
  const item: SearchStickerItem = { url, title, source };
  if (thumbUrl && /^https?:\/\//i.test(thumbUrl)) item.thumbUrl = thumbUrl;
  if (license) item.license = license;
  return item;
}

/**
 * custom / tenor / giphy 的响应解析（三种形状都吃）：
 *  1) `{data:[{url,title}]}`
 *  2) `{results:[{media_formats:{gif:{url}},content_description}]}`（Tenor 风格）
 *  3) `{data:[{images:{original:{url}}}]}`（Giphy 风格）
 * 也容忍裸数组、`{items:[...]}`、再包一层的结果。按 url 去重。
 */
export function parseCustomPayload(payload: unknown, source = 'custom', limit = 50): SearchStickerItem[] {
  const out: SearchStickerItem[] = [];
  const seen = new Set<string>();
  for (const raw of payloadArray(payload)) {
    if (out.length >= limit) break;
    const item = itemFromUnknown(raw, source);
    if (!item) continue;
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

/** HTML 里被转义过的 url 还原成可用直链 */
function decodeBingUrl(raw: string): string {
  let url = String(raw ?? '');
  url = url.replace(/&quot;/g, '').replace(/&#34;/g, '').replace(/&amp;/g, '&').replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
  url = url.replace(/[\\"']+$/g, '').replace(/[),.;]+$/g, '');
  return url.trim();
}

const IMAGE_EXT_RE = /\.(gif|png|jpe?g|webp)(?:$|[?#])/i;

/**
 * 从 bing 图片搜索 HTML 里切出图片直链：
 *  - 转义 JSON：`murl&quot;:&quot;https://...&quot;`
 *  - 普通 JSON：`"murl":"https://..."`
 * 只留 .gif/.png/.jpg/.jpeg/.webp，按 url 去重，取前 limit 个。
 */
export function parseBingHtml(html: string, query: string, limit = 5): SearchStickerItem[] {
  const text = String(html ?? '');
  const out: SearchStickerItem[] = [];
  const seen = new Set<string>();
  const title = `${String(query ?? '').trim()} 表情`.trim();
  const push = (raw: string) => {
    if (out.length >= limit) return;
    const url = decodeBingUrl(raw);
    if (!/^https?:\/\//i.test(url)) return;
    if (!IMAGE_EXT_RE.test(url)) return;
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ url, title, source: 'bing' });
  };
  // 1) HTML 里转义过的 JSON 片段（bing 现有输出）
  for (const m of text.matchAll(/murl&quot;:&quot;(https?:\/\/.+?)&quot;/g)) push(m[1]);
  if (out.length >= limit) return out;
  // 2) 未转义的 JSON（有时是内联脚本里的原文）
  for (const m of text.matchAll(/murl"\s*:\s*"(https?:\/\/[^"]+?)"/g)) {
    if (out.length >= limit) break;
    push(m[1]);
  }
  return out;
}

/* ---------------- provider ---------------- */

interface ProviderCtx {
  query: string;
  cfg: SearchConfig;
  limit: number;
  timeoutMs: number;
}

interface ProviderOutcome {
  ok: boolean;
  items: SearchStickerItem[];
  reason?: string;
}

function appendQuery(url: string, key: string, value: string): string {
  if (!value) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}${key}=${encodeURIComponent(value)}`;
}

/** custom：用户配的 url 模板（可含 `{q}` / `{key}`） */
async function runCustom(ctx: ProviderCtx): Promise<ProviderOutcome> {
  const tpl = ctx.cfg.url;
  if (!tpl) return { ok: false, items: [], reason: 'not_configured' };
  // 先把模板占位符换掉，再补常见 query 参数（有 key 才带）
  let url = tpl;
  if (ctx.cfg.apiKey && tpl.includes('{key}')) url = url.split('{key}').join(encodeURIComponent(ctx.cfg.apiKey));
  if (tpl.includes('{q}')) url = url.split('{q}').join(encodeURIComponent(ctx.query));
  if (!tpl.includes('{q}')) url = appendQuery(url, 'q', ctx.query);
  if (ctx.cfg.apiKey && !tpl.includes('{key}')) url = appendQuery(url, 'key', ctx.cfg.apiKey);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (ctx.cfg.apiKey) headers.authorization = `Bearer ${ctx.cfg.apiKey}`;
  const got = await httpText(url, ctx.timeoutMs, headers);
  if (!got.ok) return { ok: false, items: [], reason: got.reason };
  let payload: unknown;
  try {
    payload = JSON.parse(String(got.text ?? ''));
  } catch {
    return { ok: false, items: [], reason: 'bad_payload' };
  }
  const items = parseCustomPayload(payload, 'custom', ctx.limit);
  if (!items.length) return { ok: false, items: [], reason: 'no_results' };
  return { ok: true, items };
}

/**
 * bing 图片搜索（默认源，免 key）。
 * 查询用 `<query> 表情包`：实测裸查询（`<query> 表情 gif`）首屏 murl 大多是生字笔顺/字帖 PNG，
 * 加 `qft=+filterui:photo-animatedgif` 收窄到动图/表情包后才是能用的梗图。
 */
async function runBing(ctx: ProviderCtx): Promise<ProviderOutcome> {
  const q = `${ctx.query} 表情包`.trim();
  const url = `https://www.bing.com/images/search?q=${encodeURIComponent(q)}&qft=${encodeURIComponent('+filterui:photo-animatedgif')}&first=1`;
  const got = await httpText(url, ctx.timeoutMs, { accept: 'text/html,application/xhtml+xml' });
  if (!got.ok) return { ok: false, items: [], reason: got.reason };
  const items = parseBingHtml(String(got.text ?? ''), ctx.query, ctx.limit);
  if (!items.length) return { ok: false, items: [], reason: 'no_results' };
  return { ok: true, items };
}

/** tenor 官方 API（需 key；没 key 直接报 provider_needs_key） */
async function runTenor(ctx: ProviderCtx): Promise<ProviderOutcome> {
  if (!ctx.cfg.apiKey) return { ok: false, items: [], reason: 'provider_needs_key' };
  const url =
    `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(ctx.query)}` +
    `&key=${encodeURIComponent(ctx.cfg.apiKey)}&limit=${ctx.limit}&media_filter=gif`;
  const got = await httpText(url, ctx.timeoutMs, { accept: 'application/json' });
  if (!got.ok) return { ok: false, items: [], reason: got.reason };
  let payload: unknown;
  try {
    payload = JSON.parse(String(got.text ?? ''));
  } catch {
    return { ok: false, items: [], reason: 'bad_payload' };
  }
  const items = parseCustomPayload(payload, 'tenor', ctx.limit);
  if (!items.length) return { ok: false, items: [], reason: 'no_results' };
  return { ok: true, items };
}

/** giphy 官方 API（需 key） */
async function runGiphy(ctx: ProviderCtx): Promise<ProviderOutcome> {
  if (!ctx.cfg.apiKey) return { ok: false, items: [], reason: 'provider_needs_key' };
  const url =
    `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(ctx.cfg.apiKey)}` +
    `&q=${encodeURIComponent(ctx.query)}&limit=${ctx.limit}&rating=pg`;
  const got = await httpText(url, ctx.timeoutMs, { accept: 'application/json' });
  if (!got.ok) return { ok: false, items: [], reason: got.reason };
  let payload: unknown;
  try {
    payload = JSON.parse(String(got.text ?? ''));
  } catch {
    return { ok: false, items: [], reason: 'bad_payload' };
  }
  const items = parseCustomPayload(payload, 'giphy', ctx.limit);
  if (!items.length) return { ok: false, items: [], reason: 'no_results' };
  return { ok: true, items };
}

const PROVIDERS: Record<string, (ctx: ProviderCtx) => Promise<ProviderOutcome>> = {
  custom: runCustom,
  bing: runBing,
  tenor: runTenor,
  giphy: runGiphy,
};

interface ChainResult {
  chain: StickerSearchProvider[];
  reason?: string;
}

/**
 * provider 链：
 *  - 显式 provider → 只跑它（tenor/giphy 没 key → provider_needs_key；custom 没 url → not_configured）；
 *  - 'auto' → custom（配了 url）→ bing → tenor/giphy（有 key 才进链）；
 *  - allowProviders 非空 → 只保留其中的（保留为空 = provider_not_allowed）。
 */
export function buildProviderChain(cfg: SearchConfig, allowProviders?: string[]): ChainResult {
  const allow = (Array.isArray(allowProviders) ? allowProviders : [])
    .map((p) => String(p ?? '').trim().toLowerCase())
    .filter((p) => p && p !== 'auto');
  let chain: StickerSearchProvider[] = [];
  let reason: string | undefined;
  if (cfg.provider !== 'auto') {
    const needKey = cfg.provider === 'tenor' || cfg.provider === 'giphy';
    if (needKey && !cfg.apiKey) reason = 'provider_needs_key';
    else if (cfg.provider === 'custom' && !cfg.url) reason = 'not_configured';
    chain = reason ? [] : [cfg.provider];
  } else {
    if (cfg.url) chain.push('custom');
    chain.push('bing');
    if (cfg.apiKey) chain.push('tenor', 'giphy');
  }
  if (allow.length) {
    const filtered = chain.filter((p) => allow.includes(p));
    // 显式指定但被白名单挡掉 → 说清楚，不静默跑别的
    if (cfg.provider !== 'auto' && !filtered.length) return { chain: [], reason: 'provider_not_allowed' };
    if (!filtered.length && !reason) reason = 'provider_not_allowed';
    chain = filtered;
  }
  return { chain, reason };
}

/* ---------------- 主流程 ---------------- */

/** 抓候选 → 下载 → 隐私闸 → 落临时文件 → （默认）走 gallery 入库 */
export async function searchStickerOnline(engine: Engine, query: string, opts: SearchOptions = {}): Promise<SearchResult> {
  const rawQuery = String(query ?? '').trim();
  const limit = num(opts.limit, DEFAULT_SEARCH_LIMIT, 1, 20);
  const save = opts.save !== false;
  const warnings: string[] = [];
  const base: SearchResult = { ok: false, query: rawQuery, items: [], warnings };

  if (!rawQuery) return { ...base, reason: 'empty_query' };

  const cfg = await loadSearchConfig(engine);
  if (!cfg.enabled) return { ...base, reason: 'disabled' };
  const timeoutMs = num(opts.timeoutMs, cfg.timeoutMs, 100, 120_000);
  const { chain, reason: chainReason } = buildProviderChain(cfg, opts.allowProviders);
  if (!chain.length) return { ...base, reason: chainReason ?? 'no_provider' };

  const now = Date.now();
  const quota = await consumeQuota(engine, cfg.maxPerDay, now);
  if (!quota.ok) {
    return { ...base, reason: 'daily_cap', warnings: [...warnings, `daily_cap(${quota.used}/${quota.max})`] };
  }

  // 1) 搜索：按链回退，第一个拿到候选的 provider 胜出
  const ctx: ProviderCtx = { query: rawQuery, cfg, limit, timeoutMs };
  let candidates: SearchStickerItem[] = [];
  let usedProvider = '';
  let lastReason = 'no_results';
  for (const name of chain) {
    const fn = PROVIDERS[name];
    if (!fn) continue;
    const out = await fn(ctx);
    if (out.ok && out.items.length) {
      candidates = out.items;
      usedProvider = name;
      break;
    }
    lastReason = out.reason ?? 'no_results';
    warnings.push(`${name}:${lastReason}`);
  }
  if (!candidates.length) {
    await auditSearch(engine, { action: 'search', query: rawQuery, provider: chain.join('>'), ok: false, reason: lastReason, limit, save });
    return { ...base, reason: lastReason, items: [], warnings };
  }

  // 2) 下载 + 闸 + 入库
  const outItems: SearchStickerItem[] = [];
  const seenUrl = new Set<string>();
  const seenSha = new Set<string>();
  let saved = 0;
  let blocked = 0;
  let downloadReason = '';
  const tmpDir = join(runtimeDirOf(engine) || '.', TEMP_DIR);
  const pool = candidates.slice(0, Math.max(limit * 3, limit));

  for (const cand of pool) {
    if (outItems.length >= limit) break;
    const url = str(cand.url);
    if (!/^https?:\/\//i.test(url)) {
      warnings.push(`bad_url(${url.slice(0, 40)})`);
      continue;
    }
    // 同一次搜索内：相同 url 只留一条
    if (seenUrl.has(url)) continue;
    seenUrl.add(url);

    const title = str(cand.title) || `${rawQuery} 表情`;
    const got = await httpBytes(url, timeoutMs);
    if (!got.ok || !got.bytes) {
      downloadReason = got.reason ?? 'download_failed';
      warnings.push(`download_failed(${downloadReason})`);
      continue;
    }
    const bytes = got.bytes;
    if (!bytes.length) {
      downloadReason = 'empty_body';
      warnings.push('download_failed(empty_body)');
      continue;
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      downloadReason = 'too_large';
      warnings.push(`too_large(${bytes.length})`);
      continue;
    }
    // 相同 sha256 只留一条（同一张图换 url 回来不算新图）
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (seenSha.has(sha)) continue;
    seenSha.add(sha);

    const ext = sniffImageExt(bytes);
    if (!ext) {
      warnings.push(`unsupported_type(${url.slice(0, 60)})`);
      continue;
    }
    // 隐私闸：URL + 标题一起打分；命中 A/B/C/F/G/H → 直接丢（不落盘、不入库）
    const gate = inspect(`${url} ${title}`, 'sticker-search');
    if (gate.storage === 'block') {
      blocked += 1;
      warnings.push(`privacy_blocked(${title.slice(0, 40) || url.slice(0, 40)})`);
      continue;
    }

    const tmpPath = join(tmpDir, `${sha.slice(0, 16)}-${now.toString(36)}-${outItems.length}.${ext}`);
    try {
      await mkdir(tmpDir, { recursive: true });
      await writeFile(tmpPath, bytes);
    } catch {
      warnings.push(`temp_write_failed(${sha.slice(0, 8)})`);
      continue;
    }

    const item: SearchStickerItem = { url, title, source: str(cand.source) || usedProvider };
    if (cand.thumbUrl) item.thumbUrl = cand.thumbUrl;
    if (cand.license) item.license = cand.license;

    if (!save) {
      // 只落临时目录：给调用方预览/自己决定要不要入库
      item.localPath = tmpPath;
      outItems.push(item);
      continue;
    }

    // 入库复用 gallery：sha256 去重、magic 嗅探、标签派生都在里面
    const ing = await ingestLocalImage(engine, {
      filePath: tmpPath,
      platform: 'websearch',
      ref: url,
      visionText: title,
      source: 'public',
      maxBytes: MAX_IMAGE_BYTES,
    });
    if (ing.ok && ing.id) {
      item.id = ing.id;
      const rec = asRec(ing.record);
      item.localPath = str(rec.local_path) || tmpPath;
      if (!ing.duplicate) saved += 1;
      // 已经复制进图库目录，临时文件删掉（避免同一份字节存两处）
      try {
        await unlink(tmpPath);
      } catch {
        /* 删不掉不影响结果 */
      }
    } else {
      item.localPath = tmpPath;
      warnings.push(`save_failed(${ing.reason ?? 'unknown'})`);
    }
    outItems.push(item);
  }

  if (!outItems.length) {
    // 说人话：全被闸拦 → all_blocked；纯网络失败 → 原样透出 http_xxx/ENOTFOUND/timeout
    const reason = blocked > 0 ? 'all_blocked' : downloadReason || 'no_results';
    await auditSearch(engine, { action: 'search', query: rawQuery, provider: usedProvider, ok: false, reason, candidates: candidates.length, blocked, limit, save });
    return { ...base, provider: usedProvider, reason, items: [], warnings };
  }

  await auditSearch(engine, {
    action: 'search',
    query: rawQuery,
    provider: usedProvider,
    ok: true,
    items: outItems.length,
    saved,
    blocked,
    save,
  });
  return { ok: true, provider: usedProvider, query: rawQuery, items: outItems, saved, warnings };
}

async function auditSearch(engine: Engine, detail: Record<string, unknown>): Promise<void> {
  try {
    await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'sticker-search', detail });
  } catch {
    /* audit 失败不影响搜索 */
  }
}

/* ---------------- 本地优先挑选 ---------------- */

function normalizeEmotion(raw: string | undefined, fallback: EmotionTag): EmotionTag {
  const t = str(raw);
  if (!t) return fallback;
  if ((EMOTION_TAGS as readonly string[]).includes(t)) return t as EmotionTag;
  const sig = emotionFromText(t);
  return sig.tag;
}

/** 在线 query = 情绪关键词 + 文本里的关键词（关键词里已经含情绪词的不重复堆） */
function buildQuery(emotion: EmotionTag, text: string): string {
  const kws = extractTagsFromText(text).filter((k) => !k.includes(emotion)).slice(0, 2);
  const parts = emotion === '普通' ? [] : [emotion];
  const q = [...parts, ...kws].filter(Boolean).join(' ').trim();
  return q || '表情';
}

/**
 * 一轮回复要表情时用这个：**先本地库，本地没有才联网**（且 `sticker.search.enabled === true` 才联网）。
 *  - 本地命中 → from:'local'（联网关着也照样能用本地图）；
 *  - 本地空 + 在线命中 → from:'online'（附带 result，里面是入库后的 id/localPath）；
 *  - 都不行 → from:'none' + reason（不编造图、不硬凑）。
 *
 * 注意：这是**旧入口**（本地阶段只查图库记录、按情绪排名，不看语义包）。产品选择链请用
 * `pickStickerForRequest`（第五支柱 5.2：语义匹配 + 内置/外部语义包 + 防复读）。
 */
export async function pickStickerForText(engine: Engine, text: string, opts: PickStickerOptions = {}): Promise<PickStickerResult> {
  const t = String(text ?? '');
  const emotional = normalizeEmotion(opts.emotion, emotionFromText(t).tag);
  const now = Date.now();

  // 1) 本地库：明确打了该情绪标签的记录（外加老记录里 emotion 字段等于该情绪的）
  let list: Sticker[] = [];
  try {
    list = (await engine.store.loadStickers()) as Sticker[];
  } catch {
    list = [];
  }
  const tagged = findStickersByEmotion(list, emotional);
  const byField = list.filter((s) => str((s as unknown as { emotion?: unknown }).emotion) === emotional);
  const pool: Sticker[] = [];
  for (const s of [...tagged, ...byField]) if (s && !pool.some((p) => p.id === s.id)) pool.push(s);
  if (pool.length) {
    const hit = pickStickerByEmotion(pool, {
      emotion: emotional,
      now,
      lastId: opts.lastId,
      personaPrefs: opts.personaPrefs,
    }) as StickerWithExtra | null;
    if (hit) {
      const url = str((hit as unknown as { url?: unknown }).url);
      const sticker: PickStickerResult['sticker'] = {
        id: String(hit.id ?? ''),
        ref: String(hit.ref ?? ''),
        tags: Array.isArray(hit.tags) ? hit.tags.map((x) => String(x)) : [],
        platform: String(hit.platform ?? ''),
        emotion: emotional,
      };
      if (url) sticker.url = url;
      const lp = str((hit as unknown as { local_path?: unknown }).local_path);
      if (lp) sticker.localPath = lp;
      return { from: 'local', emotion: emotional, sticker };
    }
  }

  // 1.5) 平台1原生收藏表情兜底：只在「情绪标签命中」或「文字里的关键词命中标签」时用，
  // 不再无脑挑最久没发的那张（那是纯随机，且会把同一张图反复发出去）。
  try {
    const textTags = extractTagsFromText(t);
    const natives = list.filter((s) => Boolean((s as unknown as { platform1Sticker?: { id?: unknown } }).platform1Sticker?.id));
    const topical = natives.filter((s) => {
      const tags = Array.isArray((s as unknown as { tags?: unknown }).tags) ? ((s as unknown as { tags: unknown[] }).tags).map((x) => String(x)) : [];
      if (stickerEmotionTags(tags).includes(emotional)) return true;
      return tags.some((tag) => tag.length >= 2 && textTags.includes(tag));
    });
    if (topical.length) {
      const least = topical
        .slice()
        .sort((a, b) => Number((a as unknown as { sent_count?: number }).sent_count ?? 0) - Number((b as unknown as { sent_count?: number }).sent_count ?? 0))[0];
      const ref = str((least as unknown as { ref?: unknown }).ref);
      if (ref) {
        const url = str((least as unknown as { url?: unknown }).url);
        return {
          from: 'local',
          emotion: emotional,
          sticker: {
            id: String(least.id ?? ''),
            ref,
            ...(url ? { url } : {}),
            tags: Array.isArray((least as unknown as { tags?: unknown }).tags) ? ((least as unknown as { tags: unknown[] }).tags).map((x) => String(x)) : [],
            platform: 'platform1',
            emotion: emotional,
          },
          reason: 'platform1_native_emotion_or_keyword_match',
        } as PickStickerResult;
      }
    }
    // 2026-11-28：主人自己在平台1收藏的表情（同步进来后 tag 只有「平台1收藏/表情」，永远命不中情绪词）
    // → 之前等于从来没被用过。没有精确命中时，从「收藏表情」里挑最少发过的一张兜底。
    if (!topical.length && natives.length) {
      const fallback = natives
        .slice()
        .sort((a, b) => Number((a as unknown as { sent_count?: number }).sent_count ?? 0) - Number((b as unknown as { sent_count?: number }).sent_count ?? 0))[0];
      const ref = str((fallback as unknown as { ref?: unknown }).ref);
      if (ref) {
        const url = str((fallback as unknown as { url?: unknown }).url);
        return {
          from: 'local',
          emotion: emotional,
          sticker: {
            id: String(fallback.id ?? ''),
            ref,
            ...(url ? { url } : {}),
            tags: Array.isArray((fallback as unknown as { tags?: unknown }).tags) ? ((fallback as unknown as { tags: unknown[] }).tags).map((x) => String(x)) : [],
            platform: 'platform1',
            emotion: emotional,
          },
          reason: 'platform1_native_favorites_fallback',
        } as PickStickerResult;
      }
    }
  } catch {
    /* 原生表情读取失败不影响其它路径 */
  }

  // 2) 本地没有 → 只有显式开启才联网
  const cfg = await loadSearchConfig(engine);
  if (!cfg.enabledStrict) {
    return { from: 'none', emotion: emotional, reason: 'local_miss_and_online_disabled' };
  }
  const query = buildQuery(emotional, t);
  const result = await searchStickerOnline(engine, query, {
    limit: opts.limit ?? 3,
    save: opts.save,
    timeoutMs: opts.timeoutMs,
  });
  const first = result.items.find((it) => str(it.url));
  if (result.ok && first) {
    const sticker: PickStickerResult['sticker'] = {
      id: str(first.id),
      ref: first.url,
      tags: [emotional, ...extractTagsFromText(first.title)].slice(0, 6),
      platform: 'websearch',
      url: first.url,
      emotion: emotional,
    };
    if (first.localPath) sticker.localPath = first.localPath;
    return { from: 'online', emotion: emotional, query, result, sticker };
  }
  return { from: 'none', emotion: emotional, query, result, reason: result.reason ?? 'no_results' };
}

/**
 * 本地语义挑选（图库记录 ∪ 内置包 ∪ 外部语义包），**不联网**。
 *  - 明确情绪 → `semanticPickSticker` 硬约束（情绪不匹配/无情绪标签的直接排除，杜绝「难过发开心」）；
 *  - 没识别出情绪 → 只有标签重合的候选才有资格（`no_semantic_match(no_tag_overlap)`，不随机）；
 *  - `lastId`：调用方没传时用本进程记住的「上一次真选中的 id」（同一 engine 实例内防连续复读）。
 */
export interface LocalSemanticPick {
  result: ReturnType<typeof semanticPickSticker>;
  /** 候选池大小 */
  poolSize: number;
  /** 候选池来源（store / builtin:x / external:y） */
  sources: string[];
  warnings: string[];
  /** 命中的候选转成对外结果形状（没命中 → undefined） */
  sticker?: NonNullable<PickStickerResult['sticker']>;
}

/** 同一 engine 实例内「上一次真选中的表情 id」（调用方没传 lastId 时用它防复读） */
const lastPickedByEngine = new WeakMap<object, string>();

function toPickSticker(s: SemanticSticker): NonNullable<PickStickerResult['sticker']> {
  const url = str((s as unknown as { url?: unknown }).url);
  const lp = str((s as unknown as { local_path?: unknown }).local_path);
  const title = str((s as unknown as { title?: unknown }).title);
  const emo = str((s as unknown as { emotion?: unknown }).emotion);
  const out: NonNullable<PickStickerResult['sticker']> = {
    id: String(s.id ?? ''),
    ref: String(s.ref ?? ''),
    tags: Array.isArray(s.tags) ? s.tags.map((x) => String(x)) : [],
    platform: String(s.platform ?? ''),
  };
  if (url) out.url = url;
  if (lp) out.localPath = lp;
  if (title) out.title = title;
  if (emo) out.emotion = emo;
  return out;
}

export async function pickLocalStickerSemantic(
  engine: Engine,
  text: string,
  opts: PickStickerOptions = {},
): Promise<LocalSemanticPick> {
  const t = String(text ?? '');
  const pool = await listAllStickersForPick(engine, { packPath: opts.packPath });
  const remembered = (engine && typeof engine === 'object' ? lastPickedByEngine.get(engine) : '') || '';
  const lastId = str(opts.lastId) || remembered;
  // 平台1私聊：先看主人收藏的平台1原生表情。只选标签/情绪真的对得上的，
  // 不从收藏里随机抽；没有对得上的再走通用本地语义挑选。
  if (String(opts.preferPlatform ?? '') === 'platform1') {
    const requested = str(opts.emotion) || emotionFromText(t).tag;
    const textTags = extractTagsFromText(t);
    const natives = (pool.items as unknown as Array<StickerWithExtra & { platform1Sticker?: { id?: unknown }; sent_count?: number }>).filter(
      (s) => Boolean(s.platform1Sticker?.id) && s.id !== lastId,
    );
    const topical = natives.filter((s) => {
      const tags = Array.isArray(s.tags) ? s.tags.map((x) => String(x)) : [];
      if (requested && stickerEmotionTags(tags).includes(requested)) return true;
      return tags.some((tag) => tag.length >= 2 && textTags.includes(tag));
    });
    if (topical.length) {
      const chosen = topical.slice().sort((a, b) => Number(a.sent_count ?? 0) - Number(b.sent_count ?? 0))[0] as unknown as Sticker;
      const out: LocalSemanticPick = {
        result: { sticker: chosen, score: 100, why: 'platform1_favorite_semantic_match' } as never,
        poolSize: pool.items.length,
        sources: pool.sources,
        warnings: pool.warnings,
        sticker: toPickSticker(chosen),
      };
      if (engine && typeof engine === 'object' && chosen.id) lastPickedByEngine.set(engine, String(chosen.id));
      return out;
    }
  }
  const result = semanticPickSticker(pool.items as unknown as Sticker[], {
    text: t,
    emotion: opts.emotion,
    contextTags: opts.contextTags,
    lastId,
    personaPrefs: opts.personaPrefs,
    now: Date.now(),
  });
  const out: LocalSemanticPick = { result, poolSize: pool.items.length, sources: pool.sources, warnings: pool.warnings };
  let hitSticker = result.sticker;
  if (!hitSticker) {
    // 语义没命中时的原生收藏表情兜底：只允许「情绪/关键词真的对上」的素材，
    // 不再按 sent_count 最小随便挑一张（那是随机，且会反复发同一张）。
    const requested = str(opts.emotion) || emotionFromText(t).tag;
    const textTags = extractTagsFromText(t);
    const natives = (pool.items as unknown as Array<StickerWithExtra & { platform1Sticker?: { id?: unknown }; sent_count?: number }>).filter((s) => Boolean(s.platform1Sticker?.id));
    const topical = natives.filter((s) => {
      const tags = Array.isArray(s.tags) ? s.tags.map((x) => String(x)) : [];
      if (requested && stickerEmotionTags(tags).includes(requested)) return true;
      return tags.some((tag) => tag.length >= 2 && textTags.includes(tag));
    });
    if (topical.length) {
      hitSticker = topical.slice().sort((a, b) => Number(a.sent_count ?? 0) - Number(b.sent_count ?? 0))[0] as unknown as Sticker;
    }
  }
  if (hitSticker) {
    out.sticker = toPickSticker(hitSticker);
    if (engine && typeof engine === 'object' && hitSticker.id) lastPickedByEngine.set(engine, String(hitSticker.id));
  }
  return out;
}

/**
 * 「用户要表情/要图」的推荐入口（第五支柱 5.2 起走**语义匹配**）：
 *  - 本地阶段：`pickLocalStickerSemantic`（情绪硬约束 + 标签重合 + 防复读；本地没有就是没有，不随机）；
 *  - 本地没命中 → 在线搜索（受 `sticker.search.enabled` 控制，逻辑不变）；
 *  - 在线也搜不到 → from:'none' + reason（不编造、不硬凑）。
 * 用 opts.emotion 可强制指定情绪（例如「来个无语的表情」传 无语）。
 */
export async function pickStickerForRequest(
  engine: Engine,
  text: string,
  opts: PickStickerOptions = {},
): Promise<PickStickerResult> {
  const t = String(text ?? '').trim();
  const spec = str(opts.emotion);
  const auto = t ? emotionFromText(t).tag : '普通';
  const detected: EmotionTag = spec ? normalizeEmotion(spec, '普通') : auto;
  // 1) 本地语义匹配：明确情绪用硬约束；普通/没识别出情绪则靠标签重合（不随机）
  const local = await pickLocalStickerSemantic(engine, t, {
    ...opts,
    emotion: detected && detected !== '普通' ? detected : undefined,
  });
  if (local.sticker) {
    return {
      from: 'local',
      emotion: detected || '普通',
      sticker: local.sticker,
      score: local.result.score,
      localWhy: local.result.why,
      warnings: local.warnings,
    };
  }
  // 2) 本地没有 → 在线搜（原逻辑不变）
  const cfg = await loadSearchConfig(engine);
  if (!cfg.enabledStrict) {
    return {
      from: 'none',
      emotion: detected || '普通',
      reason: 'local_miss_and_online_disabled',
      localWhy: local.result.why,
      warnings: local.warnings,
    };
  }
  const query = str(opts.query) || t || detected || '表情';
  const result = await searchStickerOnline(engine, query, {
    limit: opts.limit ?? 3,
    save: opts.save,
    timeoutMs: opts.timeoutMs,
  });
  const first = result.items.find((it) => str(it.url));
  if (result.ok && first) {
    const sticker: PickStickerResult['sticker'] = {
      id: str(first.id),
      ref: first.url,
      tags: [detected || '普通', ...extractTagsFromText(first.title)].slice(0, 6),
      platform: 'websearch',
      url: first.url,
      emotion: detected || '普通',
    };
    if (first.localPath) sticker.localPath = first.localPath;
    return { from: 'online', emotion: detected || '普通', query, result, sticker };
  }
  return { from: 'none', emotion: detected || '普通', query, result, reason: result.reason ?? 'no_results' };
}
