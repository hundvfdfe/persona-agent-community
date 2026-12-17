/**
 * 密钥护栏（2026-11-21）：把「API Key 被打进日志/审计/回复/发文」这件事从"靠自觉"改成"靠代码拦"。
 *
 * 为什么需要（用户口径）：
 *  - 这软件是给人用的，用户会填在线 API 的 key；一旦 key 出现在她回复的话里、发出去的动态里、
 *    或者被别人翻日志看到，就是实打实的泄露；
 *  - 模型本身是"嘴"，你没法靠提示词保证它不漏（上下文里一旦有 key，它随时可能复述出来）；
 *   所以真正的防线是**出站扫描**：任何要落盘/发出去/给人看的文本，先过一遍密钥检测。
 *
 * 两层拦截：
 *  ① 已知密钥精确替换 —— 从 settings.json 的 secrets、环境变量里收集真实值，整段替换成掩码；
 *  ② 形态匹配 —— 没登记过的 key（用户临时粘进对话、模型自己编一个像样的、日志里别人的 key）
 *     也能按前缀特征（sk- / sk-ant- / gsk_ / AIza / hf_ / ark- …）识别并遮蔽。
 *
 * 刻意不做的事：不把密钥写进任何返回值、不返回命中内容（只返回命中的字段名与次数）。
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 短于这个长度的值不当密钥（避免把 "true"、短口令误伤成大面积掩码） */
const MIN_SECRET_LEN = 12;
/** 超过这个体积的文本不做逐值替换（只做形态扫描），避免拖慢大响应 */
const MAX_REDACT_BYTES = 512 * 1024;

/** 常见在线服务的 key 环境变量名（这台机器上可能一个都没有，别人的机器上很常见） */
const ENV_NAMES = [
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'ARK_API_KEY',
  'DASHSCOPE_API_KEY',
  'ANTHROPIC_API_KEY',
  'SILICONFLOW_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPUAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACE_TOKEN',
  'REPLICATE_API_TOKEN',
  'STABILITY_API_KEY',
  'FAL_KEY',
];

/** 已知 key 的形态（第 ② 层兜底，覆盖"没登记过的 key"） */
const KEY_SHAPES: Array<{ re: RegExp; tag: string; keep: number }> = [
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, tag: 'anthropic', keep: 7 },
  { re: /\bsk-[A-Za-z0-9_-]{20,}/g, tag: 'openai-style', keep: 3 },
  { re: /\bgsk_[A-Za-z0-9]{20,}/g, tag: 'groq', keep: 4 },
  { re: /\bAIza[0-9A-Za-z_-]{30,}/g, tag: 'google', keep: 4 },
  { re: /\bhf_[A-Za-z0-9]{20,}/g, tag: 'huggingface', keep: 3 },
  { re: /\bark-[A-Za-z0-9_-]{20,}/g, tag: 'ark', keep: 4 },
  { re: /\br8_[A-Za-z0-9]{20,}/g, tag: 'replicate', keep: 4 },
];

interface Cache {
  at: number;
  file: string;
  mtimeMs: number;
  /** 已排好序（长的在前），替换时先长后短，避免短 key 是长 key 子串时替换残留 */
  values: string[];
  /** 每个值的来源（字段名，便于审计只说"哪一类"而不说值） */
  kinds: string[];
}

let cache: Cache = { at: 0, file: '', mtimeMs: 0, values: [], kinds: [] };
/** 运行期动态登记的密钥（比如某次对话里用户临时给的 key） */
const extra: string[] = [];

function maskValue(v: string): string {
  if (v.length <= 6) return '******';
  return v.slice(0, 3) + '*'.repeat(Math.max(4, v.length - 6)) + v.slice(-3);
}

function looksLikeSecret(v: string): boolean {
  if (v.length < MIN_SECRET_LEN) return false;
  if (/\s/.test(v)) return false;
  // 纯中文/纯路径/纯 URL 不当密钥
  if (/[^\x20-\x7e]/.test(v)) return false;
  return true;
}

function pushPair(out: string[], kinds: string[], kind: string, v: unknown): void {
  const s = String(v ?? '').trim();
  if (!looksLikeSecret(s)) return;
  if (out.includes(s)) return;
  out.push(s);
  kinds.push(kind);
}

/** 从 secrets 对象里抽值（providers.keys 是 JSON 表，要拆开） */
function collectFromSecrets(secrets: Record<string, unknown> | undefined, out: string[], kinds: string[], prefix = 'secrets'): void {
  if (!secrets || typeof secrets !== 'object') return;
  for (const [k, v] of Object.entries(secrets)) {
    if (typeof v !== 'string') continue;
    if (k === 'providers.keys') {
      try {
        const map = JSON.parse(v) as Record<string, unknown>;
        for (const [pid, pv] of Object.entries(map)) pushPair(out, kinds, `${prefix}.providers.keys.${pid}`, pv);
      } catch {
        /* 不是 JSON 就按普通值处理 */
        pushPair(out, kinds, `${prefix}.${k}`, v);
      }
      continue;
    }
    pushPair(out, kinds, `${prefix}.${k}`, v);
  }
}

/** 从 values 里抽"看起来是密钥"的值（有些实现会把 key 写进普通键） */
function collectFromValues(values: Record<string, unknown> | undefined, out: string[], kinds: string[], prefix = 'values'): void {
  if (!values || typeof values !== 'object') return;
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== 'string') continue;
    if (!/(apikey|api_key|token|secret|password|cookie|authorization)/i.test(k)) continue;
    if (/(url|path|dir|file)$/i.test(k)) continue;
    pushPair(out, kinds, `${prefix}.${k}`, v);
  }
}

function refresh(memoryRoot: string, force = false): void {
  const file = join(memoryRoot, 'settings.json');
  const now = Date.now();
  if (!force && cache.file === file && now - cache.at < 60_000) return;
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  // 文件没动过就不重读（force 只用来跳过 60 秒节流，不跳过 mtime 检查——否则每个请求都要读一遍 settings.json）
  if (cache.file === file && mtimeMs === cache.mtimeMs && cache.values.length) {
    cache.at = now;
    return;
  }
  const values: string[] = [];
  const kinds: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { values?: Record<string, unknown>; secrets?: Record<string, unknown> };
    collectFromSecrets(raw?.secrets, values, kinds);
    collectFromValues(raw?.values, values, kinds);
  } catch {
    /* 读不到就算了：至少还有 env 与形态匹配这层 */
  }
  for (const name of ENV_NAMES) {
    const v = process.env[name];
    if (v) pushPair(values, kinds, `env.${name}`, v);
  }
  for (const v of extra) pushPair(values, kinds, 'runtime', v);
  // 长的先替换（短 key 可能是长 key 的子串）
  const idx = values.map((_, i) => i).sort((a, b) => values[b].length - values[a].length);
  cache = {
    at: now,
    file,
    mtimeMs,
    values: idx.map((i) => values[i]),
    kinds: idx.map((i) => kinds[i]),
  };
}

/** 运行期登记一个密钥（比如某次会话临时拿到的），立刻生效并参与后续脱敏 */
export function registerSecretValue(v: string | undefined | null, kind = 'runtime'): void {
  const s = String(v ?? '').trim();
  if (!looksLikeSecret(s) || extra.includes(s)) return;
  extra.push(s);
  cache.at = 0; // 下次 ensure 时重建
  void kind;
}

/** 强制刷新缓存（设置里改了密钥之后调用） */
export function refreshSecrets(memoryRoot: string): void {
  refresh(memoryRoot, true);
}

function ensure(memoryRoot?: string): void {
  if (memoryRoot) {
    refresh(memoryRoot);
    return;
  }
  if (!cache.values.length && cache.file) refresh(cache.file.replace(/[\\/]settings\.json$/i, ''), true);
}

/** 形态匹配：把"像 key 的东西"遮掉（不依赖是否登记过） */
function maskShapes(text: string): string {
  let out = text;
  for (const s of KEY_SHAPES) {
    out = out.replace(s.re, (m) => `${m.slice(0, s.keep)}${'*'.repeat(Math.max(4, m.length - s.keep - 3))}${m.slice(-3)}`);
  }
  return out;
}

/**
 * 出站脱敏：任何要写盘/发出去/给人看的文本都过一遍。
 * @param memoryRoot 数据根（给了就顺手刷新密钥表）
 */
export function redactText(text: string, memoryRoot?: string): string {
  const s = String(text ?? '');
  if (!s) return s;
  ensure(memoryRoot);
  let out = s;
  // ① 已知值精确替换（体积过大时跳过，避免一次大响应拖住事件循环）
  if (s.length <= MAX_REDACT_BYTES) {
    for (const v of cache.values) {
      if (out.includes(v)) out = out.split(v).join(maskValue(v));
      // URL 编码形态（key 出现在 query/日志里的常见写法）
      const enc = encodeURIComponent(v);
      if (enc !== v && out.includes(enc)) out = out.split(enc).join(maskValue(v));
    }
  }
  // ② 形态兜底
  out = maskShapes(out);
  return out;
}

/** 只检测不替换：返回命中次数与命中的密钥类别（字段名，不含值） */
export function scanSecrets(text: string, memoryRoot?: string): { count: number; kinds: string[] } {
  const s = String(text ?? '');
  if (!s) return { count: 0, kinds: [] };
  ensure(memoryRoot);
  const kinds: string[] = [];
  let count = 0;
  // 已知值先算，并把它们从文本里"抹掉"，否则同一段 key 会被后面的形态正则再算一次（重复计数）
  let work = s;
  for (let i = 0; i < cache.values.length; i++) {
    const v = cache.values[i];
    if (!work.includes(v)) continue;
    count++;
    const k = cache.kinds[i] ?? 'secret';
    if (!kinds.includes(k)) kinds.push(k);
    work = work.split(v).join('·'.repeat(v.length));
  }
  for (const sh of KEY_SHAPES) {
    const m = work.match(sh.re);
    if (m && m.length) {
      count += m.length;
      if (!kinds.includes(sh.tag)) kinds.push(sh.tag);
      // 遮掉已命中的这一段，避免被后面的更宽正则重复计数（sk-ant-… 也会命中 sk-…）
      work = work.replace(sh.re, (x) => '·'.repeat(x.length));
    }
  }
  return { count, kinds };
}

/** 递归脱敏任意结构（审计 detail / 诊断包这类"整块落盘"的场景用） */
export function redactAny(v: unknown, memoryRoot?: string, depth = 0): unknown {
  if (depth > 8 || v === null || v === undefined) return v;
  if (typeof v === 'string') return redactText(v, memoryRoot);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map((x) => redactAny(x, memoryRoot, depth + 1));
  if (typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = redactAny(val, memoryRoot, depth + 1);
    return o;
  }
  return v;
}

/** 拦截计数（只统计，不含任何值；给自检接口与日志用） */
const blockStats = { total: 0, lastAt: 0, lastWhere: '', byKind: {} as Record<string, number> };

export function noteBlocked(kinds: string[], where: string): void {
  blockStats.total++;
  blockStats.lastAt = Date.now();
  blockStats.lastWhere = where;
  for (const k of kinds) blockStats.byKind[k] = (blockStats.byKind[k] ?? 0) + 1;
}

export function guardStats(): { total: number; lastAt: number; lastWhere: string; byKind: Record<string, number> } {
  return { ...blockStats, byKind: { ...blockStats.byKind } };
}

/**
 * 出站守卫（模型输出的统一闸门）：命中密钥就替换 + 记一笔，然后在控制台日志里说一句
 * 「哪一类、在哪被拦」，不打印值。
 * @param where 场景标记（chat / publish / draw-prompt …），只进日志与计数
 */
export function guardOutbound(text: string, where = 'outbound', memoryRoot?: string): string {
  const s = String(text ?? '');
  if (!s) return s;
  const hit = scanSecrets(s, memoryRoot);
  if (!hit.count) return s;
  noteBlocked(hit.kinds, where);
  try {
    console.warn(`[secret-guard] 拦下 ${hit.count} 处疑似密钥（${hit.kinds.join(',') || 'unknown'}）@ ${where}，已替换为掩码`);
  } catch {
    /* 日志失败不影响主流程 */
  }
  return redactText(s, memoryRoot);
}

/** 护栏自述（给 /api/security/secret-guard 与自检用，不暴露任何值） */
export function secretGuardState(memoryRoot?: string): { watched: number; envNames: string[]; shapes: string[]; kinds: string[] } {
  ensure(memoryRoot);
  return {
    watched: cache.values.length,
    envNames: ENV_NAMES.slice(),
    shapes: KEY_SHAPES.map((s) => s.tag),
    kinds: Array.from(new Set(cache.kinds)),
  };
}
