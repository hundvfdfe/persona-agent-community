/**
 * 语义图库接入（第五支柱 5.2）——内置包 + 外部带语义标签的图库 → 统一候选池。
 *
 * 为什么单独一个模块：`stickers.ts` 只管「怎么打分/怎么挑」，这里只管「候选从哪来」。
 * 目录约定与 `gallery.ts` 的 `assets/stickers/index.json` 完全兼容：
 *
 *   {
 *     "items": [
 *       { "file": "xingxi-001.gif", "title": "不服水", "emotion": "生气",
 *         "tags": ["生气", "猫猫", "表情包"], "scene": ["被放鸽子"], "license": "non-commercial-personal-only" }
 *     ]
 *   }
 *
 * 也吃 `{ "data": [...] }` / 裸数组（便于直接喂第三方图库的索引）。
 *
 * 规则：
 *  - **没有语义标签的条目一律跳过**（`warnings: ['missing_semantic_tags:<file>']`），
 *    不给「猜情绪」的机会，否则就是乱发。
 *  - 外部包的 `emotion` 必须是 8 类规范情绪（无语/开心/生气/疲惫/感动/难过/害羞/普通）或含其情绪词；
 *    认不出 → `unknown_emotion:<file>:<值>` 警告，并且不当作「明确情绪」（仍可用 tags 语义匹配）。
 *  - 合并去重按 **file basename**（去掉扩展名与 `stk-` / `pack-` 前缀）：
 *    图库把内置包播种成 `stk-xingxi-001.gif` 这类文件名，靠这条能和老记录合上，不出现两张一样的图。
 *
 * 外部包位置优先级：`opts.packPath` > 环境变量（`PERSONA_STICKER_PACK_PATH` / `STICKER_PACK_PATH` /
 * `PERSONA_STICKER_PACK`）> 设置项 `sticker.packPath`（字符串，控制台填）。
 * 注意 `PERSONA_STICKER_PACK_DIR` 是「内置包目录覆盖」（与 gallery.builtinPackDir 同义），不是外部包。
 */

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Engine } from './pipeline.ts';
import type { Sticker } from './store.ts';
import { dedupeTags, normalizeSemanticEmotion } from './stickers.ts';
import type { SemanticSticker } from './stickers.ts';

/* ---------------- 类型 ---------------- */

export interface SemanticPackItem {
  /** 包内文件名（basename） */
  file: string;
  /** 这张梗图的意思（常直接当标签用） */
  title?: string;
  /** 规范情绪标签（8 类之一） */
  emotion?: string;
  tags: string[];
  scene?: string[];
  license?: string;
  character?: string;
  /** 包目录绝对路径 */
  packDir: string;
  /** 可直接发送的绝对路径（或 http(s) 直链） */
  absPath: string;
  /** builtin / external / env / settings */
  source: string;
}

export interface SemanticPack {
  items: SemanticPackItem[];
  source: string;
  warnings: string[];
  packDir: string;
}

export interface PickPoolResult {
  /** 统一候选（图库记录 + 内置包 + 外部包，按 basename 去重） */
  items: SemanticSticker[];
  /** 参与合并的来源（store / builtin:<dir> / external:<dir>） */
  sources: string[];
  warnings: string[];
}

export interface ListAllOptions {
  /** 额外/指定的外部包路径（目录或 index.json） */
  packPath?: string;
  /** 再追加更多外部包（多包合并） */
  extraPackPaths?: string[];
  /** id 型包（如 stickerpack-01）的媒体前缀（目录或 URL），包 JSON 里没写 mediaBase 时用它 */
  mediaBase?: string;
  /** 是否包含图库记录（默认 true；只测包解析时可关） */
  includeRecords?: boolean;
}

/* ---------------- 小工具 ---------------- */

const asRec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** 外部包可用的环境变量（按顺序取第一个非空） */
export const PACK_ENV_KEYS = ['PERSONA_STICKER_PACK_PATH', 'STICKER_PACK_PATH', 'PERSONA_STICKER_PACK'];

/**
 * 合并去重键：file basename → 去扩展名 → 去 `stk-` / `pack-` 前缀（小写）。
 * `stk-xingxi-001.gif`（图库播种记录） 与 `xingxi-001.gif`（包内条目）落成同一个键。
 */
export function dedupeKeyOf(fileOrPath: string): string {
  const base = basename(String(fileOrPath ?? '').trim()).toLowerCase();
  const stem = base.replace(/\.[a-z0-9]+$/i, '');
  return stem.replace(/^(?:(?:stk|pack)-)+/, '');
}

function envPackPath(): { path: string; key: string } {
  for (const key of PACK_ENV_KEYS) {
    const v = String(process.env[key] ?? '').trim();
    if (v) return { path: v, key };
  }
  return { path: '', key: '' };
}

async function settingsPackPath(engine: Engine | null): Promise<string> {
  const s = engine as unknown as { settings?: { load?: () => Promise<{ values?: Record<string, unknown> }> } };
  if (!s?.settings?.load) return '';
  try {
    const cfg = await s.settings.load();
    return str(asRec(cfg?.values)['sticker.packPath']);
  } catch {
    return '';
  }
}

/**
 * 设置/环境里的包路径可以是一个字符串，也可以是多包（JSON 数组或换行/分号分隔）。
 * 例：`["D:/packs/nekowhale", "D:/packs/mine"]` 或 `/a\n/b`。
 */
export function parsePackPaths(raw: string): string[] {
  const t = String(raw ?? '').trim();
  if (!t) return [];
  if (t.startsWith('[')) {
    try {
      const arr = JSON.parse(t) as unknown;
      if (Array.isArray(arr)) return arr.map((x) => str(x)).filter(Boolean);
    } catch {
      /* 不是合法 JSON：按分隔符切 */
    }
  }
  return t
    .split(/[\n;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * 内置包目录候选（迁移过渡期两个都试）：
 *  1. `PERSONA_STICKER_PACK_DIR`（与 gallery.builtinPackDir 同义的覆盖，测试用）
 *  2. `<repo>/assets/stickers`（现状）
 *  3. `<repo>/src/assets/stickers`（正在迁往的位置）
 */
export function builtinPackDirs(): string[] {
  const override = String(process.env.PERSONA_STICKER_PACK_DIR ?? '').trim();
  if (override) return [resolve(override)];
  const here = String((import.meta as unknown as { dirname?: string }).dirname ?? '.'); // src/core 或 lib/core
  const repo = resolve(here, '..', '..');
  const out: string[] = [];
  for (const d of [join(repo, 'assets', 'stickers'), join(repo, 'src', 'assets', 'stickers')]) {
    if (existsSync(d) && !out.includes(d)) out.push(d);
  }
  return out;
}

/* ---------------- 索引读取 ---------------- */

interface ReadResult {
  dir: string;
  payload: unknown;
}

async function readPackIndex(target: string): Promise<ReadResult | { error: string }> {
  const p = resolve(target);
  let dir = '';
  let file = '';
  try {
    const st = await stat(p);
    if (st.isDirectory()) {
      dir = p;
      file = join(p, 'index.json');
    } else if (/\.json$/i.test(p)) {
      file = p;
      dir = dirname(p);
    } else {
      return { error: 'pack_invalid' };
    }
  } catch {
    // 不存在：当作目录再试一次 index.json（错误码由 readFile 决定）
    dir = p;
    file = join(p, 'index.json');
  }
  try {
    const raw = await readFile(file, 'utf8');
    return { dir, payload: JSON.parse(raw) as unknown };
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { error: 'pack_not_found' };
    return { error: /JSON|Unexpected/i.test(String((e as Error)?.message ?? '')) ? 'pack_invalid_json' : 'pack_unreadable' };
  }
}

function payloadItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const rec = asRec(payload);
  for (const k of ['items', 'data', 'stickers', 'list']) {
    if (Array.isArray(rec[k])) return rec[k] as unknown[];
  }
  return [];
}

/** 外部图库的扩展情绪 → 我们 8 类规范情绪（只补「靠 tags 规则认不出来」的那些，其余交给词表识别） */
export const EXT_EMOTION_ALIASES: Record<string, string> = {
  兴奋: '开心',
  感谢: '感动',
  安慰: '感动',
  撒娇: '害羞',
};

/**
 * 索引 → 规范化条目。两种写法都吃：
 *
 *  1) 本项目约定（与 gallery 兼容）：`{ file, title, emotion, tags, scene }`
 *  2) **stickerpack-01** 的 `meta/nekowhale.json`：
 *     `{ id:"表情包/10N01_猫猫搓手", hash, emotion:"兴奋", tags:["期待","搓手",...], use, desc, text, dir, en }`
 *     —— 它没有 `file` 字段，靠 id 推媒体名：`<code>.gif`（code = id 末段 `_` 前的部分）。
 *     因此这种包必须在 JSON 顶层写 `"mediaBase": "<目录>"`（推荐指向插件**同步出来的本地媒体目录**），
 *     或由调用方传 `mediaBase`；定位到的条目会带 `id_media_derived:<n>` 警告。
 *     **没有 mediaBase 的 id 型条目一律丢弃**并聚合告警 `pack_media_unresolved:<n>`——绝不编造路径。
 *     实测（2026-11）：`https://kiriyuki.com/meme/kit/nekowhale/showcase` 只有少量展示图（如 EX72.gif），
 *     不是通用媒体源，别拿它当 mediaBase。
 *
 * 其余规则：没有 emotion 也没有 tags → `missing_semantic_tags:<file>` 跳过；
 * 情绪词认不出 → `unknown_emotion:<file>:<值>` 告警（原词仍进 tags 参与重合）。
 */
export function normalizePackItems(
  payload: unknown,
  dir: string,
  source = 'external',
  mediaBaseIn = '',
): { items: SemanticPackItem[]; warnings: string[] } {
  const warnings: string[] = [];
  const items: SemanticPackItem[] = [];
  const packRec = asRec(payload);
  const packLicense = str(packRec.license);
  const mediaBase = str(packRec.mediaBase) || str(packRec.baseUrl) || str(packRec.media_base) || str(mediaBaseIn);
  let idDerivedMissing = 0;
  let idDerivedWithBase = 0;
  const usedNames = new Set<string>();

  for (const raw of payloadItems(payload)) {
    const rec = asRec(raw);
    const explicitFile = str(rec.file) || str(rec.path) || str(rec.name) || str(rec.url);
    const idStr = str(rec.id);
    let file = explicitFile;
    let titleFromId = '';
    let idDerived = false;
    if (!file && idStr) {
      // nekowhale 风格：`表情包/10N01_猫猫搓手` → 媒体 `10N01.gif`、标题 `猫猫搓手`
      const tail = idStr.split('/').pop() || idStr;
      const sep = tail.indexOf('_');
      const code = (sep >= 0 ? tail.slice(0, sep) : tail).trim();
      titleFromId = sep >= 0 ? tail.slice(sep + 1).trim() : '';
      if (code) {
        file = `${code}.gif`;
        idDerived = true;
      }
    }
    if (!file) {
      warnings.push('invalid_pack_item(no_file)');
      continue;
    }
    const base = /^https?:\/\//i.test(file) ? basename(String(file).split('?')[0]) || file : basename(file);
    const tagsIn = Array.isArray(rec.tags) ? rec.tags.map((t) => str(t)).filter(Boolean) : [];
    const rawEmotion = str(rec.emotion);
    // 没有 emotion 也没有 tags → 语义不足，跳过（不乱发）
    if (!rawEmotion && !tagsIn.length) {
      warnings.push(`missing_semantic_tags:${base}`);
      continue;
    }
    let emotion = '';
    if (rawEmotion) {
      const direct = normalizeSemanticEmotion(rawEmotion);
      const alias = EXT_EMOTION_ALIASES[rawEmotion] ?? '';
      if (direct) emotion = direct;
      else if (alias) emotion = alias;
      else warnings.push(`unknown_emotion:${base}:${rawEmotion.slice(0, 12)}`);
    }
    // 媒体地址：URL / 绝对路径 / mediaBase / 包目录
    let absPath = '';
    if (/^https?:\/\//i.test(file)) absPath = file;
    else if (isAbsolute(file)) absPath = file;
    else if (mediaBase) {
      absPath = /^https?:\/\//i.test(mediaBase) ? `${mediaBase.replace(/\/+$/, '')}/${base}` : join(resolve(mediaBase), base);
      if (idDerived) idDerivedWithBase += 1;
    } else if (idDerived) {
      idDerivedMissing += 1;
      continue;
    } else absPath = join(dir, base);

    // 同名去重（nekowhale 的「16N04_宣判/宣判-2/宣判-3」会撞同一个 code）：撞名用 hash 区分
    let finalBase = base;
    if (usedNames.has(base.toLowerCase())) {
      const extMatch = base.match(/\.[^.]+$/);
      const ext = extMatch ? extMatch[0] : '.gif';
      const stem = base.replace(/\.[^.]+$/, '');
      const hash = str(rec.hash).slice(0, 6) || String(usedNames.size);
      finalBase = `${stem}-${hash}${ext}`;
    }
    usedNames.add(finalBase.toLowerCase());

    const scene = [
      ...(Array.isArray(rec.scene) ? rec.scene.map((t) => str(t)).filter(Boolean) : []),
      str(rec.dir),
    ].filter(Boolean);
    const item: SemanticPackItem = {
      file: finalBase,
      tags: dedupeTags([emotion, ...tagsIn, rawEmotion]),
      scene,
      packDir: dir,
      absPath,
      source,
    };
    const title = str(rec.title) || titleFromId || str(rec.en);
    if (title) item.title = title;
    if (emotion) item.emotion = emotion;
    const license = str(rec.license) || packLicense;
    if (license) item.license = license;
    const character = str(rec.character) || str(rec.characterName) || str(rec.pack);
    if (character) item.character = character;
    items.push(item);
  }
  if (idDerivedMissing) warnings.push(`pack_media_unresolved:${idDerivedMissing}`);
  if (idDerivedWithBase) warnings.push(`id_media_derived:${idDerivedWithBase}`);
  return { items, warnings };
}

/* ---------------- 单包加载 ---------------- */

/**
 * 加载一个语义包（目录或 index.json）。
 * 未配置任何包 → `{items:[], source:'none', warnings:['pack_not_configured']}`（不抛）。
 */
export async function loadSemanticPack(
  engine: Engine | null,
  opts: { packPath?: string; label?: string; mediaBase?: string } = {},
): Promise<SemanticPack> {
  const explicit = str(opts.packPath);
  const env = envPackPath();
  const fromSettings = explicit || env.path ? '' : await settingsPackPath(engine);
  const target = explicit || env.path || fromSettings;
  const source = str(opts.label) || (explicit ? 'external' : env.path ? `env:${env.key}` : fromSettings ? 'settings' : 'none');
  if (!target) return { items: [], source: 'none', warnings: ['pack_not_configured'], packDir: '' };
  const found = await readPackIndex(target);
  if ('error' in found) return { items: [], source, warnings: [found.error], packDir: resolve(target) };
  const { items, warnings } = normalizePackItems(found.payload, found.dir, source, str(opts.mediaBase));
  if (!items.length) warnings.push('pack_no_valid_items');
  return { items, source, warnings, packDir: found.dir };
}

/* ---------------- 包条目 → 候选 ---------------- */

/**
 * 包条目 → 统一候选（可直接交给 `semanticPickSticker`，也能直接拿去发）：
 *  - `id` 用 `stk-pack-<stem>`（稳定）；`platform` = builtin / external；
 *  - `ref` 是**绝对路径**（平台3 图片段只认绝对路径/URL/base64）；`local_path` 同一值；
 *  - 把 emotion 放进 tags 头部，`stickerEmotionTags` 能直接认出来。
 */
export function packItemToSticker(item: SemanticPackItem): SemanticSticker {
  const stem = basename(String(item?.file ?? '')).replace(/\.[^.]+$/, '') || 'item';
  const tags = dedupeTags([item?.emotion ? String(item.emotion) : '', ...(item?.tags ?? [])]);
  const st = {
    id: `stk-pack-${stem}`,
    platform: item?.source === 'builtin' ? 'builtin' : 'external',
    ref: String(item?.absPath || item?.file || ''),
    tags,
    source: 'public',
    used_count: 0,
    last_used_at: 0,
    created_at: 0,
    emotion: item?.emotion,
    title: item?.title,
    origin: String(item?.source || 'external'),
    local_path: String(item?.absPath || ''),
  };
  return st as unknown as SemanticSticker;
}

/* ---------------- 全量候选池 ---------------- */

/**
 * 语义挑选的候选池：图库记录 ∪ 内置包 ∪ 外部包（外部包还支持多包 `extraPackPaths`）。
 * 去重按 `dedupeKeyOf()`（file basename），**记录优先**：同名的包条目不重复进池，
 * 这样图库播种过的内置图会走记录那条（有 id / local_path / 使用历史）。
 */
export async function listAllStickersForPick(engine: Engine | null, opts: ListAllOptions = {}): Promise<PickPoolResult> {
  const items: SemanticSticker[] = [];
  const sources: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const push = (st: SemanticSticker, key: string): boolean => {
    if (!key || seen.has(key)) return false;
    seen.add(key);
    items.push(st);
    return true;
  };

  // 1) 图库记录（含内置包播种进来的记录）
  if (opts.includeRecords !== false && engine) {
    let records: Sticker[] = [];
    try {
      const store = (engine as unknown as { store?: { loadStickers?: () => Promise<Sticker[]> } }).store;
      records = (await store?.loadStickers?.()) ?? [];
    } catch {
      records = [];
    }
    let added = 0;
    for (const r of records) {
      if (!r || !str(r.ref)) continue;
      const key = dedupeKeyOf(str((r as unknown as { local_path?: string }).local_path) || str(r.ref) || String(r.id ?? ''));
      if (push(r as SemanticSticker, key)) added += 1;
    }
    if (added) sources.push('store');
  }

  // 2) 内置包（assets/stickers，迁移期也试 src/assets/stickers）
  const loadedDirs = new Set<string>();
  for (const dir of builtinPackDirs()) {
    const abs = resolve(dir);
    if (loadedDirs.has(abs)) continue;
    loadedDirs.add(abs);
    const pack = await loadSemanticPack(engine, { packPath: abs, label: 'builtin' });
    if (!pack.items.length) {
      warnings.push(...pack.warnings);
      continue;
    }
    let added = 0;
    for (const it of pack.items) if (push(packItemToSticker(it), dedupeKeyOf(it.absPath || it.file))) added += 1;
    warnings.push(...pack.warnings);
    if (added) sources.push(`builtin:${basename(abs) || abs}`);
  }

  // 3) 外部包：显式 opts.packPath > 环境变量 > 设置 sticker.packPath；再叠加 extraPackPaths
  const env = envPackPath();
  const externalTargets: string[] = [];
  const explicit = str(opts.packPath);
  if (explicit) externalTargets.push(explicit);
  else if (env.path) externalTargets.push(...parsePackPaths(env.path));
  else {
    const fromSettings = await settingsPackPath(engine);
    if (fromSettings) externalTargets.push(...parsePackPaths(fromSettings));
  }
  for (const p of opts.extraPackPaths ?? []) {
    const v = str(p);
    if (v) externalTargets.push(v);
  }
  for (const target of externalTargets) {
    const abs = resolve(target);
    if (loadedDirs.has(abs)) continue;
    loadedDirs.add(abs);
    const pack = await loadSemanticPack(engine, { packPath: abs, label: 'external', mediaBase: str(opts.mediaBase) });
    if (!pack.items.length) {
      warnings.push(...pack.warnings);
      continue;
    }
    let added = 0;
    for (const it of pack.items) if (push(packItemToSticker(it), dedupeKeyOf(it.absPath || it.file))) added += 1;
    warnings.push(...pack.warnings);
    if (added) sources.push(`external:${basename(abs) || abs}`);
  }

  return { items, sources, warnings };
}
