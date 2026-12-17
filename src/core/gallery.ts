/**
 * 本地资产库（图库 / 表情包）——服务端数据层。
 *
 * 定位：
 *  - 存储仍沿用 `media_library/stickers.json`（`Store.loadStickers()/saveStickers()`），
 *    不新建一套库，老记录（只有平台引用、没有本地文件）继续可读可删。
 *  - 本模块负责「真文件」那一半：内置包播种、本地偷图入库、列表/读取/物理删除、
 *    统计与去重。**不含 UI、不含路由、不碰设置**。
 *
 * 落盘约定：
 *  - 图片文件统一放 `<memoryRoot>/media_library/stickers/<id>.<ext>`；
 *  - 记录里的 `local_path` 一律是**相对 memoryRoot** 的 posix 路径（换根/搬家不失效）；
 *  - 任何读写路径都必须落在 memoryRoot（读文件还要落在 sticker 目录）内，防路径穿越。
 *
 * 向后兼容（老记录）：
 *  - 没有 `local_path` → `has_file:false` / `orphan:false`，只展示、可只删记录；
 *  - 删除/去重时文件缺失不算错误，只删记录。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { readFile, writeFile, unlink, stat, readdir } from 'node:fs/promises';
import { join, resolve, sep, extname, basename, relative, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Sticker } from './store.ts';
import type { Engine } from './pipeline.ts';
import { deriveStickerTags, stickerEmotionTags } from './stickers.ts';
import { phashFromBytes, hammingDistance } from './phash.ts';

/* ---------------- 常量 ---------------- */

/** 贴纸目录（相对 memoryRoot，posix 风格常量） */
export const STICKER_DIR_NAME = 'media_library/stickers';

/** 图库软上限（条数；与 ingestSticker 的 500 口径一致，只有 ingest 会裁剪） */
export const GALLERY_CAP = 150;

/** 偷图默认大小上限：8MB */
export const GALLERY_MAX_BYTES = 8 * 1024 * 1024;

/** 只接受的图片类型（扩展名 → mime） */
export const GALLERY_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** 内置包缺失/损坏的错误码 */
export type GalleryError = 'pack_not_found' | 'pack_invalid' | 'not_found' | 'missing_file' | 'too_large' | 'unsupported_type' | 'privacy_blocked' | 'read_failed' | 'empty_input';

/** 记录来源（内置包 + 老库里出现过的旧值，如 'meme-api'；保留字符串以便旧数据通行） */
export type GallerySource = 'received' | 'owner_manual' | 'public' | 'builtin' | (string & {});

/* ---------------- 数据模型 ---------------- */

/**
 * 图库记录 = store.ts 的 Sticker（source 放宽到 'builtin' 与生产库里已有的旧值）+ 本地文件/语义字段。
 * 这些附加字段直接写进 stickers.json，老版本代码读回来只会当成多余字段忽略。
 *
 * 注意两处生产库现实：`source` 还有 'meme-api' 这种旧值、`last_used_at` 可能是 null——
 * 所以 source 用宽松字符串，last_used_at 允许 null（读取一律按 0 处理）。
 */
export interface GalleryRecord extends Omit<Sticker, 'source' | 'last_used_at'> {
  source: GallerySource;
  /** 生产库里有 null（meme-api 那批），读的时候一律按 0 处理 */
  last_used_at?: number | null;
  /** 老记录里存的平台侧直链（平台3 / 平台2）：展示与发送仍可用，列表里另以 source_url 透出 */
  url?: string;
  /** 相对 memoryRoot 的 posix 路径（老记录没有 → 只有引用） */
  local_path?: string;
  /** 内容指纹（去重/幂等的主键） */
  sha256?: string;
  /** 感知哈希（16 hex；目前只有 PNG 能算出来，其它格式无此字段） */
  phash?: string;
  /** 人工钉住的记录：净化永不淘汰 */
  pinned?: boolean;
  /** 文件字节数 */
  bytes?: number;
  width?: number;
  height?: number;
  /** 规范情绪标签（stickers.ts 的 EMOTION_TAGS 之一） */
  emotion?: string;
  /** 角色 slug（如 bigfish） */
  character?: string;
  /** 角色显示名（如「小咸」） */
  characterName?: string;
  /** 适用场景（如 群聊 / 私聊） */
  scene?: string[];
  /** 人工可读标题（前端卡片标题） */
  title?: string;
  /** 来源标记：内置包记录写 `builtin:<file>`（幂等键之一） */
  origin?: string;
  /** 视觉打标描述（老字段，保留） */
  desc?: string;
  tag_source?: 'vision' | 'rule' | 'manual';
  tagged_at?: number;
}

/** 列表项：记录 + 运行时计算出来的文件状态与 URL */
export interface GalleryItem extends GalleryRecord {
  /** 本地文件是否真的在（老记录恒 false） */
  has_file: boolean;
  /** 记录声称有本地文件、但文件不在了（坏记录） */
  orphan: boolean;
  /** 前端取图地址（不含 token，前端自己带）；没有本地文件时给空串 */
  url: string;
  /** 记录里原有的平台直链（老记录才有） */
  source_url?: string;
}

/** 折叠进 orphans 桶的坏记录（文件丢了，只剩记录） */
export interface GalleryOrphanItem {
  id: string;
  title?: string;
  local_path?: string;
  created_at?: number;
}

export interface GalleryListResult {
  items: GalleryItem[];
  /** 可见条数（默认已把 orphan 折叠掉；foldOrphans=false 时含 orphan） */
  total: number;
  /** 过滤后带真实本地文件的条数 */
  withLocalFile: number;
  /** 容量上限 */
  cap: number;
  /**
   * 坏记录桶：`local_path` 非空但文件不在了。
   * 默认不出现在 items 里（折叠）；没有 local_path 的老记录不算 orphan，仍在 items。
   */
  orphans: { count: number; items: GalleryOrphanItem[] };
}

export interface GalleryStats {
  total: number;
  byCharacter: Record<string, number>;
  byEmotion: Record<string, number>;
  localFiles: number;
  bytes: number;
  /** 文件丢了的坏记录数（= orphaned，保留旧字段名向后兼容） */
  orphans: number;
  /** 同 orphans（新名字，语义更明确） */
  orphaned: number;
  /** 正常可见条数 = total - orphaned */
  visible: number;
  builtinSeeded: boolean;
}

/* ---------------- 路径 ---------------- */

/** memoryRoot（Engine.store 的根；不依赖 Engine 其它成员） */
function rootOf(engine: Engine): string {
  const root = String((engine as unknown as { store?: { memoryRoot?: string } })?.store?.memoryRoot ?? '');
  return root ? resolve(root) : '';
}

/**
 * 贴纸目录绝对路径（自动 mkdir）。
 * memoryRoot 不可用时返回 ''（调用方据此报错，不写奇怪的位置）。
 */
export function stickerDir(engine: Engine): string {
  const dir = stickerDirRaw(engine);
  if (!dir) return '';
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* 目录已存在/权限不足：交给后续读写报错 */
  }
  return dir;
}

/** 贴纸目录路径（纯计算，不建目录：列表/读文件这类高频路径用它） */
function stickerDirRaw(engine: Engine): string {
  const root = rootOf(engine);
  return root ? join(root, STICKER_DIR_NAME) : '';
}

/**
 * 仓库内置素材包目录：`<repo>/assets/stickers`（src/core 与 lib/core 都是向上两级）。
 * 可用 PERSONA_STICKER_PACK_DIR 覆盖（测试用）。不存在 → ''。
 */
export function builtinPackDir(): string {
  const override = String(process.env.PERSONA_STICKER_PACK_DIR ?? '').trim();
  const dir = override
    ? resolve(override)
    : resolve(String(import.meta.dirname ?? '.'), '..', '..', 'src', 'assets', 'stickers');
  return existsSync(dir) ? dir : '';
}

/** 绝对路径 → 相对 memoryRoot 的 posix 路径；越界返回 '' */
export function toRelPath(engine: Engine, abs: string): string {
  const root = rootOf(engine);
  const p = String(abs ?? '').trim();
  if (!root || !p) return '';
  const full = resolve(root, p);
  if (!insideOf(full, root)) return '';
  return relative(root, full).split(sep).join('/');
}

/** 相对路径 → 绝对路径；越界返回 '' */
export function toAbsPath(engine: Engine, rel: string): string {
  const root = rootOf(engine);
  const p = String(rel ?? '').trim();
  if (!root || !p) return '';
  const full = resolve(root, p);
  return insideOf(full, root) ? full : '';
}

/** p 是否等于 dir 或位于 dir 之下（含 dir 本身） */
function insideOf(p: string, dir: string): boolean {
  const d = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  return p === d || p.startsWith(d + sep);
}

/** 记录里的 local_path 是否安全且落在 sticker 目录内（读文件用） */
function filePathFor(engine: Engine, rec: GalleryRecord): string {
  const rel = String(rec.local_path ?? '').trim();
  if (!rel) return '';
  const dir = stickerDirRaw(engine);
  if (!dir) return '';
  const abs = toAbsPath(engine, rel);
  if (!abs) return '';
  // 只允许贴纸目录下的文件（不是整个 memoryRoot）
  if (!insideOf(abs, dir) || abs === dir) return '';
  return abs;
}

/* ---------------- 文件工具 ---------------- */

export function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 从扩展名判断 mime */
export function mimeOf(pathOrExt: string): string {
  const ext = extname(String(pathOrExt ?? '')).toLowerCase().replace(/^\./, '') || String(pathOrExt ?? '').toLowerCase();
  return GALLERY_MIME[ext] ?? '';
}

/** 文件头嗅探：返回规范扩展名（png/jpg/webp/gif），不认识 → '' */
export function sniffImageExt(buf: Uint8Array): string {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
  return '';
}

/**
 * 从字节里解析图片宽高（PNG / JPEG / GIF / WebP，纯解析不依赖图像库）。
 * 解析不出来 → { width: 0, height: 0 }（不抛）。
 */
export function imageSize(buf: Uint8Array): { width: number; height: number } {
  const none = { width: 0, height: 0 };
  try {
    const b = buf;
    const ext = sniffImageExt(b);
    if (ext === 'png' && b.length >= 24) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (ext === 'gif' && b.length >= 10) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
    }
    if (ext === 'webp' && b.length >= 30) {
      const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      if (tag === 'VP8X' && b.length >= 30) {
        const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
        const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
        return { width: w, height: h };
      }
      if (tag === 'VP8 ' && b.length >= 30) {
        return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
      }
      if (tag === 'VP8L' && b.length >= 25) {
        const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return none;
    }
    if (ext === 'jpg') {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = b[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        const len = (b[i + 2] << 8) | b[i + 3];
        if (len < 2) break;
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
          const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
          return { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) };
        }
        i += 2 + len;
      }
      return none;
    }
    return none;
  } catch {
    return none;
  }
}

/* ---------------- 读写记录 ---------------- */

async function loadRecords(engine: Engine): Promise<GalleryRecord[]> {
  const list = (await engine.store.loadStickers()) as unknown as GalleryRecord[];
  return Array.isArray(list) ? list : [];
}

async function saveRecords(engine: Engine, list: GalleryRecord[]): Promise<void> {
  await engine.store.saveStickers(list as unknown as Sticker[]);
}

/**
 * 把现有图库记录裁到 GALLERY_CAP（默认 150）条：只丢索引记录，不动磁盘文件。
 * 返回被裁掉的条数，供控制台/巡检展示。上限改小时用它立即生效，不用等下一次入库。
 */
export async function trimGallery(engine: Engine, capIn?: number): Promise<{ ok: boolean; before: number; after: number; removed: number }> {
  const cap = Math.max(20, Number(capIn ?? ((await engine.settings.load()).values)['limits.galleryCap'] ?? GALLERY_CAP));
  const list = await loadRecords(engine);
  const before = list.length;
  if (before <= cap) return { ok: true, before, after: before, removed: 0 };
  await saveRecords(engine, list.slice(-cap));
  return { ok: true, before, after: cap, removed: before - cap };
}

async function audit(engine: Engine, detail: Record<string, unknown>, at = Date.now()): Promise<void> {
  try {
    await engine.store.audit({ at, type: 'evolve', scope: 'gallery', detail });
  } catch {
    /* audit 失败不影响主流程 */
  }
}

/* ---------------- 内置包播种 ---------------- */

export interface SeedResult {
  ok: boolean;
  added: number;
  skipped: number;
  total: number;
  packDir: string;
  error?: string;
}

/** 从文件名推导稳定 id：`bigfish-001.png` → `stk-bigfish-001`；非 ASCII 也保留 */
export function builtinId(file: string): string {
  const base = basename(String(file ?? '').trim());
  const stem = base.replace(/\.[^.]+$/, '');
  return `stk-${stem || 'item'}`;
}

interface PackItem {
  file?: string;
  character?: string;
  characterName?: string;
  title?: string;
  emotion?: string;
  scene?: string[];
  tags?: string[];
  width?: number;
  height?: number;
}

/**
 * 把仓库内置素材包（`assets/stickers/index.json` + PNG）播种进本地库。
 *
 * 幂等：按 sha256 或 `origin=builtin:<file>` 去重，重复跑不重复入库。
 * 目录/索引缺失 → `{ ok:false, error:'pack_not_found' }`，不抛。
 */
export async function seedBuiltinPack(engine: Engine): Promise<SeedResult> {
  const packDir = builtinPackDir();
  if (!packDir) return { ok: false, added: 0, skipped: 0, total: 0, packDir: '', error: 'pack_not_found' };
  const indexFile = join(packDir, 'index.json');
  if (!existsSync(indexFile)) return { ok: false, added: 0, skipped: 0, total: 0, packDir, error: 'pack_not_found' };

  let items: PackItem[] = [];
  try {
    const raw = JSON.parse(await readFile(indexFile, 'utf8')) as { items?: PackItem[] } | PackItem[];
    const arr = Array.isArray(raw) ? raw : raw.items;
    items = Array.isArray(arr) ? arr : [];
  } catch {
    return { ok: false, added: 0, skipped: 0, total: 0, packDir, error: 'pack_invalid' };
  }

  const dir = stickerDir(engine);
  if (!dir) return { ok: false, added: 0, skipped: 0, total: items.length, packDir, error: 'pack_not_found' };

  const list = await loadRecords(engine);
  const knownSha = new Set(list.map((r) => String(r.sha256 ?? '')).filter(Boolean));
  const knownOrigin = new Set(list.map((r) => String(r.origin ?? '')).filter(Boolean));
  const knownId = new Set(list.map((r) => String(r.id ?? '')).filter(Boolean));

  let added = 0;
  let skipped = 0;
  const now = Date.now();
  for (const it of items) {
    const file = basename(String(it?.file ?? '').trim());
    if (!file) {
      skipped += 1;
      continue;
    }
    const src = join(packDir, file);
    if (!existsSync(src)) {
      skipped += 1;
      continue;
    }
    const id = builtinId(file);
    const origin = `builtin:${file}`;
    let buf: Buffer;
    try {
      buf = await readFile(src);
    } catch {
      skipped += 1;
      continue;
    }
    const sha = sha256Hex(buf);
    if (knownSha.has(sha) || knownOrigin.has(origin) || knownId.has(id)) {
      skipped += 1;
      continue;
    }
    const ext = sniffImageExt(buf) || (extname(file).replace(/^\./, '').toLowerCase() || 'png');
    const destName = `${id}.${ext}`;
    const destAbs = join(dir, destName);
    try {
      await writeFile(destAbs, buf);
    } catch {
      skipped += 1;
      continue;
    }
    const localPath = toRelPath(engine, destAbs);
    const size = imageSize(buf);
    const width = Number(it.width) > 0 ? Number(it.width) : size.width;
    const height = Number(it.height) > 0 ? Number(it.height) : size.height;
    const tags = Array.isArray(it.tags) ? it.tags.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
    const scene = Array.isArray(it.scene) ? it.scene.map((s) => String(s ?? '').trim()).filter(Boolean) : [];
    const emotion = String(it.emotion ?? '').trim();
    const rec: GalleryRecord = {
      id,
      platform: 'builtin',
      ref: localPath,
      tags,
      source: 'builtin',
      used_count: 0,
      last_used_at: 0,
      created_at: now + added,
      local_path: localPath,
      sha256: sha,
      bytes: buf.length,
      width,
      height,
      origin,
      ...(emotion ? { emotion } : {}),
      ...(it.character ? { character: String(it.character) } : {}),
      ...(it.characterName ? { characterName: String(it.characterName) } : {}),
      ...(it.title ? { title: String(it.title) } : {}),
      ...(scene.length ? { scene } : {}),
      tag_source: 'manual' as const,
      tagged_at: now,
    };
    list.push(rec);
    knownSha.add(sha);
    knownOrigin.add(origin);
    knownId.add(id);
    added += 1;
  }

  if (added > 0) await saveRecords(engine, list);
  await audit(engine, { action: 'seed-builtin', added, skipped, total: items.length, packDir: basename(packDir) });
  return { ok: true, added, skipped, total: items.length, packDir };
}

/* ---------------- 列表 ---------------- */

/** 前端取图地址（**不带 token**，前端自己带） */
export function galleryFileUrl(id: string): string {
  return `/api/gallery/file?id=${encodeURIComponent(String(id ?? ''))}`;
}

function filePresence(engine: Engine, rec: GalleryRecord): { has: boolean; orphan: boolean } {
  const abs = filePathFor(engine, rec);
  if (!abs) {
    // 没有任何 local_path → 老记录：不是坏的，只是没文件
    const claims = Boolean(String(rec.local_path ?? '').trim());
    return { has: false, orphan: claims };
  }
  const has = existsSync(abs);
  return { has, orphan: !has };
}

function haystackOf(engine: Engine, rec: GalleryRecord): string {
  const parts = [
    rec.id,
    rec.title,
    rec.character,
    rec.characterName,
    rec.emotion,
    rec.platform,
    rec.ref,
    rec.desc,
    ...(rec.tags ?? []),
    ...(rec.scene ?? []),
    rec.local_path ? basename(String(rec.local_path)).replace(/\.[^.]+$/, '') : '',
  ];
  return parts.map((p) => String(p ?? '').toLowerCase()).join(' ');
}

/**
 * 图库列表：按平台/来源/关键词过滤，并把文件状态算好给前端。
 * 排序：新记录在前（created_at 降序，稳定）。
 *
 * orphan 折叠（默认开）：
 *  - 判据 = `local_path` 非空但文件不在了（被手动删过/搬家丢过）；
 *  - 这类记录不混在 items 里，统一放进 `orphans:{count,items}`，前端可以「一键清理」；
 *  - **没有 local_path 的老记录不算 orphan**（从来就没文件，例如 meme-api 老数据），仍在 items 里（has_file:false）；
 *  - `foldOrphans:false` 时退回老行为（orphan 留在 items 里，orphans 桶仍照实汇报）。
 */
export async function listGallery(
  engine: Engine,
  opts: { platform?: string; source?: string; q?: string; withFileOnly?: boolean; foldOrphans?: boolean } = {},
): Promise<GalleryListResult> {
  const list = await loadRecords(engine);
  const platform = String(opts.platform ?? '').trim();
  const source = String(opts.source ?? '').trim();
  const q = String(opts.q ?? '').trim().toLowerCase();
  const fold = opts.foldOrphans !== false;
  const items: GalleryItem[] = [];
  const orphanItems: GalleryOrphanItem[] = [];
  for (const rec of list) {
    if (!rec || !rec.id) continue;
    if (platform && String(rec.platform ?? '') !== platform) continue;
    if (source && String(rec.source ?? '') !== source) continue;
    if (q && !haystackOf(engine, rec).includes(q)) continue;
    const { has, orphan } = filePresence(engine, rec);
    if (opts.withFileOnly && !has) continue;
    if (orphan) {
      orphanItems.push({
        id: String(rec.id),
        ...(rec.title ? { title: String(rec.title) } : {}),
        local_path: String(rec.local_path ?? ''),
        ...(rec.created_at ? { created_at: Number(rec.created_at) } : {}),
      });
      if (!fold) {
        const sourceUrl = String(rec.url ?? '').trim();
        items.push({ ...rec, has_file: false, orphan: true, url: '', ...(sourceUrl ? { source_url: sourceUrl } : {}) });
      }
      continue;
    }
    const sourceUrl = String(rec.url ?? '').trim();
    items.push({
      ...rec,
      has_file: has,
      orphan: false,
      url: has ? galleryFileUrl(rec.id) : '',
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    });
  }
  // 新的在前（同 created_at 保持原顺序：先记下原下标，稳定排序）
  const order = new Map<GalleryItem, number>();
  items.forEach((it, i) => order.set(it, i));
  items.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0) || (order.get(a) ?? 0) - (order.get(b) ?? 0));
  orphanItems.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  const withLocalFile = items.filter((it) => it.has_file).length;
  return { items, total: items.length, withLocalFile, cap: GALLERY_CAP, orphans: { count: orphanItems.length, items: orphanItems } };
}

/* ---------------- 读文件 ---------------- */

/**
 * 按记录 id 读本地图片字节。
 * 只允许读 `media_library/stickers/` 下的文件；越界/不存在 → `missing_file`。
 */
export async function readGalleryFile(
  engine: Engine,
  id: string,
): Promise<{ ok: boolean; path?: string; mime?: string; bytes?: number; error?: string }> {
  const want = String(id ?? '').trim();
  if (!want) return { ok: false, error: 'not_found' };
  const list = await loadRecords(engine);
  const rec = list.find((r) => String(r?.id ?? '') === want);
  if (!rec) return { ok: false, error: 'not_found' };
  const abs = filePathFor(engine, rec);
  if (!abs) return { ok: false, error: 'missing_file' };
  try {
    const st = await stat(abs);
    if (!st.isFile()) return { ok: false, error: 'missing_file' };
    const buf = await readFile(abs);
    return { ok: true, path: abs, mime: mimeOf(abs) || 'application/octet-stream', bytes: buf.length };
  } catch {
    return { ok: false, error: 'missing_file' };
  }
}

/* ---------------- 物理删除 ---------------- */

export interface DeleteResult {
  ok: boolean;
  deleted: number;
  removedFiles: number;
  missing: string[];
  errors: string[];
}

/**
 * 物理删除：删记录 + 删本地文件。
 *  - 老记录没有本地文件 → 只删记录，不算错；
 *  - 文件已被别的记录引用 → 保留文件（只删记录），避免误删共享文件；
 *  - 越界路径一律不碰（记一条 error）。
 */
export async function deleteGallery(engine: Engine, ids: string[]): Promise<DeleteResult> {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
  const list = await loadRecords(engine);
  const errors: string[] = [];
  if (!wanted.length) return { ok: true, deleted: 0, removedFiles: 0, missing: [], errors };

  const byId = new Map(list.map((r) => [String(r.id ?? ''), r]));
  const missing: string[] = [];
  const removed: GalleryRecord[] = [];
  for (const id of wanted) {
    const rec = byId.get(id);
    if (!rec) missing.push(id);
    else removed.push(rec);
  }
  const gone = new Set(removed.map((r) => String(r.id ?? '')));
  const remain = list.filter((r) => !gone.has(String(r.id ?? '')));

  // 仍被保留记录引用的 local_path 集合（共享文件不能删）
  const keepPaths = new Set(remain.map((r) => String(r.local_path ?? '')).filter(Boolean));
  let removedFiles = 0;
  for (const rec of removed) {
    const abs = filePathFor(engine, rec);
    if (!abs) continue;
    const rel = toRelPath(engine, abs);
    if (!rel || keepPaths.has(rel)) continue;
    try {
      await unlink(abs);
      removedFiles += 1;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ENOENT') errors.push(`unlink_failed:${rec.id}`);
    }
  }

  await saveRecords(engine, remain);
  await audit(engine, { action: 'delete', deleted: removed.length, removedFiles, missing: missing.length });
  return { ok: true, deleted: removed.length, removedFiles, missing, errors };
}

/* ---------------- 本地偷图入库 ---------------- */

export interface IngestLocalInput {
  filePath: string;
  platform: string;
  ref?: string;
  fromUserId?: string;
  fromUserName?: string;
  visionText?: string;
  tags?: string[];
  source?: 'received' | 'owner_manual' | 'public';
  maxBytes?: number;
}

export interface IngestLocalResult {
  ok: boolean;
  reason?: string;
  id?: string;
  duplicate?: boolean;
  record?: unknown;
}

/**
 * 低层「直接落库」（不过概率/日上限/静默闸，只做硬性安全校验）：
 *   读字节 → 大小/类型校验 → 隐私闸 → sha256/ref 去重 → 复制 → 派生标签 → 记录。
 *
 * 用途：人工上传、内置素材、批量导入、以及 `ingestInboundImage` 通过策略闸之后的真正写入。
 * 入站图片（平台1/平台2/平台3 收到就偷）请走 `ingestInboundImage`，那条才带概率/上限/静默策略。
 *
 * 去重命中（含「记录里有同一 ref 但没文件」的老数据）→ `{ ok:true, duplicate:true, id:<既有 id> }`，
 * 不重复存文件。
 */
export async function ingestLocalImage(engine: Engine, input: IngestLocalInput): Promise<IngestLocalResult> {
  const filePath = String(input?.filePath ?? '').trim();
  if (!filePath) return { ok: false, reason: 'empty_input' };
  const prepR = await prepareImage(input);
  if (!prepR.ok) return { ok: false, reason: prepR.reason };
  const prep = prepR.prep;
  const ref0 = String(input?.ref ?? '').trim();
  const platform = String(input?.platform ?? '').trim() || 'local';
  const policy = readIngestPolicy(await settingValues(engine));
  const list = await loadRecords(engine);
  const dup = findDuplicate(list, prep, ref0, platform, policy.phashThreshold);
  if (dup) {
    return dup.near
      ? { ok: true, duplicate: true, reason: 'near_duplicate', id: String(dup.rec.id), record: dup.rec }
      : { ok: true, duplicate: true, id: String(dup.rec.id), record: dup.rec };
  }
  const saved = await persistPrepared(engine, input, prep, Date.now(), false);
  if (!saved.ok) return { ok: false, reason: saved.reason };
  return { ok: true, id: saved.id, duplicate: false, record: saved.record };
}

/* ---------------- 入站图片统一策略（概率 / 日上限 / 静默） ---------------- */

/** 设置键缺省值（设置页由 Lead 维护；这里按字符串/布尔都读） */
export const INGEST_DEFAULTS = {
  enabled: true,
  probability: 0.3,
  silentSave: true,
  dailyCap: 50,
  dedupeThreshold: 0.95,
  applyQuietToIngestSave: false,
};

/** 当日入库计数文件（相对 memoryRoot） */
export const INGEST_QUOTA_REL = 'runtime/ingest-quota.json';

export interface IngestPolicy {
  enabled: boolean;
  /** 概率入库（0 = 永不入库，1 = 必入库） */
  probability: number;
  /** 静默期也允许入库（兼容旧语义） */
  silentSave: boolean;
  /** 单日入库上限（<=0 表示不限） */
  dailyCap: number;
  /** 旧的「近似去重阈值」：已被 gallery.phashThreshold 取代，只保留读出来给 warning 用 */
  dedupeThreshold: number;
  /** 近似去重阈值（pHash 汉明距离 <= 该值视为近似重复；0 = 关闭，只按 sha256） */
  phashThreshold: number;
  /** 静默期禁止入库（优先级高于 silentSave，两者冲突时禁入库胜出） */
  applyQuietToIngestSave: boolean;
}

function asBool(v: unknown, dflt: boolean): boolean {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
  return dflt;
}

function asNum(v: unknown, dflt: number): number {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** 读设置三件套里的 values（engine.settings 不可用时按缺省值跑，不抛） */
async function settingValues(engine: Engine): Promise<Record<string, unknown>> {
  try {
    const cfg = await (engine as unknown as { settings?: { load?: () => Promise<{ values?: Record<string, unknown> }> } })?.settings?.load?.();
    return (cfg?.values ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** values → 策略（纯函数，便于测试与日志） */
export function readIngestPolicy(values: Record<string, unknown>): IngestPolicy {
  const prob = Math.max(0, Math.min(1, asNum(values?.['ingest.probability'], INGEST_DEFAULTS.probability)));
  return {
    enabled: asBool(values?.['ingest.enabled'], INGEST_DEFAULTS.enabled),
    probability: prob,
    silentSave: asBool(values?.['ingest.silentSave'], INGEST_DEFAULTS.silentSave),
    dailyCap: Math.max(0, asNum(values?.['ingest.dailyCap'], INGEST_DEFAULTS.dailyCap)),
    dedupeThreshold: Math.max(0, Math.min(1, asNum(values?.['ingest.dedupeThreshold'], INGEST_DEFAULTS.dedupeThreshold))),
    phashThreshold: Math.max(0, Math.floor(asNum(values?.['gallery.phashThreshold'], GALLERY_DEFAULTS.phashThreshold))),
    applyQuietToIngestSave: asBool(values?.['quiet.applyToIngestSave'], INGEST_DEFAULTS.applyQuietToIngestSave),
  };
}

/* ---------------- 当日配额（runtime/ingest-quota.json） ---------------- */

function localDay(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function quotaFile(engine: Engine): string {
  const root = rootOf(engine);
  return root ? join(root, INGEST_QUOTA_REL) : '';
}

/** 今天已入库多少张（跨天自动归零；文件坏了也按 0） */
export async function readIngestQuota(engine: Engine, now = Date.now()): Promise<{ day: string; used: number }> {
  const day = localDay(now);
  const f = quotaFile(engine);
  if (!f) return { day, used: 0 };
  try {
    const raw = JSON.parse(await readFile(f, 'utf8')) as { day?: unknown; used?: unknown };
    if (String(raw?.day ?? '') !== day) return { day, used: 0 };
    return { day, used: Math.max(0, Math.floor(asNum(raw?.used, 0))) };
  } catch {
    return { day, used: 0 };
  }
}

/** 成功入库 +1（失败不记）；返回累加后的 used */
async function bumpIngestQuota(engine: Engine, now: number): Promise<number> {
  const f = quotaFile(engine);
  const cur = await readIngestQuota(engine, now);
  const used = cur.used + 1;
  if (!f) return used;
  try {
    mkdirSync(dirname(f), { recursive: true });
    await writeFile(f, JSON.stringify({ day: cur.day, used }), 'utf8');
  } catch {
    /* 计数写不了不影响入库 */
  }
  return used;
}

/* ---------------- 静默期（quiet.ts 提供，未落地时兜底 false） ---------------- */

type QuietProbe = (values: Record<string, unknown>, now: number, scene: string) => boolean;
let quietProbe: QuietProbe | null = null;

/**
 * 测试/宿主注入静默判定（传 null 恢复默认：动态 import `./quiet.ts` 的 isQuietNow）。
 * 生产不需要调用它；quiet.ts 没落地时 ingest 永远视为「非静默」（兜底 false，不自己造一套规则）。
 */
export function setQuietProbe(fn: QuietProbe | null): void {
  quietProbe = fn;
}

export async function ingestQuietNow(
  engine: Engine,
  values: Record<string, unknown>,
  now: number,
  scene = 'ingest',
): Promise<{ quiet: boolean; source: string }> {
  if (quietProbe) return { quiet: Boolean(quietProbe(values, now, scene)), source: 'injected' };
  try {
    const mod = (await import('./quiet.ts')) as { isQuietNow?: QuietProbe };
    const fn = mod?.isQuietNow;
    if (typeof fn === 'function') return { quiet: Boolean(fn(values, now, scene)), source: 'quiet.ts' };
    return { quiet: false, source: 'quiet.ts(no isQuietNow)' };
  } catch {
    // quiet.ts 还没落地：不阻断入库（按 spec：兜底 false，不自造静默规则）
    return { quiet: false, source: 'quiet.ts(absent)' };
  }
}

/* ---------------- 入站图片统一入口 ---------------- */

export interface IngestInboundInput extends IngestLocalInput {
  /** 平台侧直链（平台3 的 平台3桥 url）：入库后写进记录 url，本地文件丢了还能用 */
  refUrl?: string;
  /** 覆盖当前时间（测试用） */
  now?: number;
  /** 覆盖随机数（测试用，缺省 Math.random） */
  rand?: () => number;
}

export interface IngestInboundResult {
  /** 链路本身成功（含「被策略跳过」：这类 saved=false 但 ok=true） */
  ok: boolean;
  /** 真的写进图库了 */
  saved: boolean;
  /**
   * 非 ok 或跳过的原因：
   * ingest_disabled / probability_skip / quiet_skip / daily_cap /
   * privacy_blocked / too_large / unsupported_type / read_failed / empty_input / duplicate(用 duplicate 字段)
   */
  reason?: string;
  id?: string;
  duplicate?: boolean;
  /** 打标结果（跳过时也返回，便于「只打标不入库」） */
  tags?: string[];
  emotion?: string | null;
  sha256?: string;
  warnings?: string[];
  record?: unknown;
}

interface PreparedImage {
  buf: Buffer;
  ext: string;
  sha: string;
  width: number;
  height: number;
  /** 感知哈希（只有 PNG 能算出来；其它格式为 undefined） */
  phash?: string;
  /** pHash 算不出来的原因（unsupported_format / low_variance / ...） */
  phashReason?: string;
}

type PrepResult = { ok: true; prep: PreparedImage } | { ok: false; reason: string };

/** 硬性校验：大小 / 类型（magic） / 隐私闸。入站与直存共用同一条。 */
async function prepareImage(input: IngestLocalInput): Promise<PrepResult> {
  const filePath = String(input?.filePath ?? '').trim();
  if (!filePath) return { ok: false, reason: 'empty_input' };
  const maxBytes = Number(input?.maxBytes) > 0 ? Number(input.maxBytes) : GALLERY_MAX_BYTES;

  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(filePath);
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
  if (!st.isFile()) return { ok: false, reason: 'read_failed' };
  if (st.size <= 0 || st.size > maxBytes) return { ok: false, reason: 'too_large' };

  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
  if (buf.length > maxBytes) return { ok: false, reason: 'too_large' };

  // 只接受 png/jpg/jpeg/webp/gif：扩展名 + 文件头双校验（扩展名可以骗人）
  const extByPath = extname(filePath).replace(/^\./, '').toLowerCase();
  const extByMagic = sniffImageExt(buf);
  const ext = extByMagic === 'jpg' && (extByPath === 'jpeg' || extByPath === 'jpg') ? extByPath : extByMagic;
  if (!ext || !GALLERY_MIME[ext]) return { ok: false, reason: 'unsupported_type' };

  // 隐私闸：路径 + 文本一起打分（命中 A/B/C/F/G/H → 拒收，不落任何东西、不留临时文件）
  const visionText = String(input?.visionText ?? '');
  try {
    const { inspect } = await import('./privacy.ts');
    const onPath = inspect(filePath, 'gallery');
    if (onPath.storage === 'block') return { ok: false, reason: 'privacy_blocked' };
    if (visionText.trim()) {
      const onText = inspect(visionText, 'gallery');
      if (onText.storage === 'block') return { ok: false, reason: 'privacy_blocked' };
    }
  } catch {
    /* 闸不可用时不阻断（与 ingestSticker 同口径） */
  }

  const size = imageSize(buf);
  // 感知哈希：只有 PNG 能算（见 phash.ts）；算不出来不算错，调用方退回 sha256 并在 warnings 里说明
  const ph = phashFromBytes(buf);
  return {
    ok: true,
    prep: {
      buf,
      ext,
      sha: sha256Hex(buf),
      width: size.width,
      height: size.height,
      ...(ph.ok ? { phash: ph.hash } : {}),
      ...(ph.ok ? {} : { phashReason: String(ph.reason ?? 'unknown') }),
    },
  };
}

/** 去重结果：near=true 表示 pHash 命中（近似重复），否则是 sha256/ref 命中 */
interface DuplicateHit {
  rec: GalleryRecord;
  near: boolean;
}

/**
 * 去重顺序：
 *  1. sha256（字节完全相同）—— 永远最先命中；
 *  2. platform+ref（老记录只有引用时也算命中）；
 *  3. pHash（`phashThreshold > 0` 且两边都能算出 phash）—— 汉明距离 <= 阈值视为近似重复。
 * 近似去重目前只对 PNG 生效（其它格式没有 phash 字段，自然落到 1/2）。
 */
function findDuplicate(list: GalleryRecord[], prep: { sha: string; phash?: string }, ref: string, platform: string, phashThreshold: number): DuplicateHit | null {
  const sameSha = list.find((r) => String(r.sha256 ?? '') === prep.sha);
  if (sameSha) return { rec: sameSha, near: false };
  if (ref) {
    const sameRef = list.find((r) => String(r.ref ?? '') === ref && String(r.platform ?? '') === platform);
    if (sameRef) return { rec: sameRef, near: false };
  }
  if (phashThreshold > 0 && prep.phash) {
    for (const r of list) {
      const other = String(r.phash ?? '').trim();
      if (!other) continue;
      if (hammingDistance(prep.phash, other) <= phashThreshold) return { rec: r, near: true };
    }
  }
  return null;
}

/** 派生标签：视觉描述 + 已有标签；都空时给中性标签，避免进来却永远选不中 */
function deriveIngestTags(input: IngestLocalInput): { tags: string[]; emotion: string } {
  const derived = deriveStickerTags({ rawTags: input?.tags, visionText: input?.visionText });
  return {
    tags: derived.tags.length ? derived.tags : ['表情包', '图片', '收到的图'],
    emotion: derived.emotion ?? '普通',
  };
}

/** 真正写盘：复制字节 → 记录 → 容量裁剪 → 计数 +1 → 审计 */
async function persistPrepared(
  engine: Engine,
  input: IngestLocalInput & { refUrl?: string },
  prep: PreparedImage,
  now: number,
  /** 是否计入「单日入库上限」（只有入站偷图计；人工上传/生图/搜图不占额度） */
  countQuota: boolean,
): Promise<{ ok: true; id: string; record: GalleryRecord } | { ok: false; reason: string }> {
  const dir = stickerDir(engine);
  if (!dir) return { ok: false, reason: 'read_failed' };
  const id = `stk-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const destAbs = join(dir, `${id}.${prep.ext}`);
  try {
    await writeFile(destAbs, prep.buf);
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
  const localPath = toRelPath(engine, destAbs);
  if (!localPath) {
    try {
      await unlink(destAbs);
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'read_failed' };
  }
  const { tags, emotion } = deriveIngestTags(input);
  const ref0 = String(input?.ref ?? '').trim();
  const refUrl = String(input?.refUrl ?? '').trim();
  const rec: GalleryRecord = {
    id,
    platform: String(input?.platform ?? '').trim() || 'local',
    ref: ref0 || localPath,
    tags,
    source: input?.source ?? 'received',
    used_count: 0,
    last_used_at: 0,
    created_at: now,
    local_path: localPath,
    sha256: prep.sha,
    ...(prep.phash ? { phash: prep.phash } : {}),
    bytes: prep.buf.length,
    width: prep.width,
    height: prep.height,
    emotion,
    ...(input?.visionText ? { desc: String(input.visionText).slice(0, 300) } : {}),
    ...(refUrl ? { url: refUrl } : {}),
    tag_source: input?.visionText ? 'vision' : 'rule',
    tagged_at: now,
  } as GalleryRecord;
  // from_* 只在有值时写（老字段类型是 string）
  if (input?.fromUserId) rec.from_user = String(input.fromUserId);
  const list = await loadRecords(engine);
  list.push(rec);
  // 容量：只留最近 GALLERY_CAP 条（被挤掉的记录不动文件——文件由 delete/dedupe 负责，避免悄悄丢文件）
  try {
    const cap = Math.max(20, Number(((await engine.settings.load()).values)['limits.galleryCap'] ?? GALLERY_CAP));
    await saveRecords(engine, list.slice(-cap));
  } catch {
    // 记录写失败：把刚复制的文件清掉，避免留下孤儿文件
    try {
      await unlink(destAbs);
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'read_failed' };
  }
  const used = countQuota ? await bumpIngestQuota(engine, now) : (await readIngestQuota(engine, now)).used;
  await audit(engine, { action: 'ingest-local', id, platform: rec.platform, bytes: prep.buf.length, ext: prep.ext, dayUsed: used });
  return { ok: true, id, record: rec };
}

/**
 * 入站图片统一入口（平台1/平台2/平台3/任何新平台都走这条）：
 *
 *   大小/类型 → 隐私闸 → sha256/ref 去重 → 静默闸 → 单日上限 → 概率 → 落库
 *
 * 顺序与语义（都很关键，别调换）：
 *  1. `ingest.enabled=false` → 直接跳过（不读图、不打标、不落盘）
 *  2. 隐私闸 block → 丢弃（不落盘、不复制；调用方的临时文件由调用方删）
 *  3. **重复图永远不重复入库**：sha256 命中（或 platform+ref 命中）→ `duplicate:true`，与概率无关
 *  4. 静默期：`quiet.applyToIngestSave===true`（静默期禁止入库）或 `ingest.silentSave===false`（旧语义：静默期不入库），
 *     且 `isQuietNow(values, now, 'ingest')` 为真 → `quiet_skip`；
 *     **以 applyToIngestSave 为准**，silentSave 只是兼容：两者冲突时「禁入库」胜出。
 *  5. `ingest.dailyCap` 用尽 → `daily_cap`（计数文件 runtime/ingest-quota.json）
 *  6. `Math.random() >= ingest.probability` → **只打标不入库**（`saved:false, reason:'probability_skip'`），不复制文件
 *
 * 近似去重：sha256 命中直接算重复；否则只要 `gallery.phashThreshold > 0` 且两边都能算出 pHash，
 * 汉明距离 <= 阈值就判 `near_duplicate`（不落库）。**pHash 目前只支持 PNG**（见 phash.ts）；
 * JPEG/WebP/GIF 没有指纹，退回 sha256，并在 warnings 里如实说明（不假装支持）。
 */
export async function ingestInboundImage(engine: Engine, input: IngestInboundInput): Promise<IngestInboundResult> {
  const now = Number(input?.now ?? Date.now());
  const values = await settingValues(engine);
  const policy = readIngestPolicy(values);
  const warnings: string[] = [];
  if (policy.dedupeThreshold < 1) warnings.push('deprecated:ingest.dedupeThreshold(use gallery.phashThreshold)');
  const rand = typeof input?.rand === 'function' ? input.rand : Math.random;
  const fail = (reason: string, extra: Partial<IngestInboundResult> = {}): IngestInboundResult => ({
    ok: false,
    saved: false,
    reason,
    warnings,
    ...extra,
  });

  if (!policy.enabled) return fail('ingest_disabled');
  if (!String(input?.filePath ?? '').trim()) return fail('empty_input');

  const prepR = await prepareImage(input);
  if (!prepR.ok) return fail(prepR.reason);
  const prep = prepR.prep;
  const { tags, emotion } = deriveIngestTags(input);
  const marked = { tags, emotion, sha256: prep.sha };

  // 近似去重能力如实上报：关掉 / 格式不支持时都退回 sha256
  if (policy.phashThreshold <= 0) warnings.push('near_dup_disabled:sha256_only');
  else if (!prep.phash) warnings.push(`phash_unsupported:${prep.phashReason ?? 'unknown'}:sha256_only`);

  // 3) 重复图永远不重复入库（与概率/上限/静默无关）
  const ref0 = String(input?.ref ?? '').trim();
  const platform = String(input?.platform ?? '').trim() || 'local';
  const dup = findDuplicate(await loadRecords(engine), prep, ref0, platform, policy.phashThreshold);
  if (dup) {
    return {
      ok: true,
      saved: false,
      duplicate: true,
      id: String(dup.rec.id),
      warnings,
      record: dup.rec,
      ...(dup.near ? { reason: 'near_duplicate' } : {}),
      ...marked,
    };
  }

  // 4) 静默期
  if (policy.applyQuietToIngestSave || !policy.silentSave) {
    const q = await ingestQuietNow(engine, values, now, 'ingest');
    if (q.quiet) return { ok: true, saved: false, reason: 'quiet_skip', warnings, ...marked };
  }

  // 5) 单日上限
  const quota = await readIngestQuota(engine, now);
  if (policy.dailyCap > 0 && quota.used >= policy.dailyCap) return fail('daily_cap', marked);

  // 6) 概率入库（0 = 永不入库，1 = 必入库）
  if (!(rand() < policy.probability)) return { ok: true, saved: false, reason: 'probability_skip', warnings, ...marked };

  const saved = await persistPrepared(engine, input, prep, now, true);
  if (!saved.ok) return fail(saved.reason);
  return { ok: true, saved: true, id: saved.id, duplicate: false, warnings, record: saved.record, ...marked };
}

/* ---------------- 容量净化 + pHash 近似去重 ---------------- */

/** gallery.* 设置键缺省值（净化 + 近似去重） */
export const GALLERY_DEFAULTS = {
  cap: 500,
  purgeEnabled: true,
  /** 净化目标：降到 floor(cap * purgeTarget) */
  purgeTarget: 0.9,
  /** 太新的记录不淘汰（小时） */
  purgeMinAgeHours: 24,
  /** pHash 汉明距离 <= 该值视为近似重复（0 = 关闭，只按 sha256） */
  phashThreshold: 8,
  /** 内置包记录永不淘汰 */
  protectBuiltin: true,
};

export interface GalleryPolicy {
  cap: number;
  purgeEnabled: boolean;
  purgeTarget: number;
  purgeMinAgeHours: number;
  phashThreshold: number;
  protectBuiltin: boolean;
}

/** values → 图库策略（纯函数） */
export function readGalleryPolicy(values: Record<string, unknown>): GalleryPolicy {
  return {
    cap: Math.max(0, Math.floor(asNum(values?.['gallery.cap'], GALLERY_DEFAULTS.cap))),
    purgeEnabled: asBool(values?.['gallery.purgeEnabled'], GALLERY_DEFAULTS.purgeEnabled),
    purgeTarget: Math.max(0, Math.min(1, asNum(values?.['gallery.purgeTarget'], GALLERY_DEFAULTS.purgeTarget))),
    purgeMinAgeHours: Math.max(0, asNum(values?.['gallery.purgeMinAgeHours'], GALLERY_DEFAULTS.purgeMinAgeHours)),
    phashThreshold: Math.max(0, Math.floor(asNum(values?.['gallery.phashThreshold'], GALLERY_DEFAULTS.phashThreshold))),
    protectBuiltin: asBool(values?.['gallery.protectBuiltin'], GALLERY_DEFAULTS.protectBuiltin),
  };
}

/**
 * 贴纸情绪（贴纸库词汇）与内在情绪标签（state.ts 的 PAD lastLabel：喜/怒/哀/惧/厌/惊/亲近/平静）的对应关系。
 * 只用来算「这张图和当下的我像不像」，不是严格的心理学映射。
 */
const LABEL_TO_STICKER_EMOTION: Record<string, string> = {
  喜: '开心',
  亲近: '感动',
  怒: '生气',
  厌: '生气',
  哀: '难过',
  惧: '难过',
  惊: '无语',
  平静: '普通',
};

/** 同一「情绪家族」：命中时给中间分（0.7），既不是完全贴合也不是完全不搭 */
const EMOTION_FAMILY: Record<string, string[]> = {
  开心: ['开心', '感动', '害羞'],
  感动: ['感动', '开心', '害羞'],
  害羞: ['害羞', '感动', '开心'],
  生气: ['生气', '无语'],
  无语: ['无语', '生气'],
  难过: ['难过', '疲惫'],
  疲惫: ['疲惫', '难过'],
  普通: ['普通'],
};

export interface ScoreContext {
  now: number;
  /** 当下情绪（贴纸库词汇，如「开心」）；拿不到就是空串 → 中性 0.5 */
  currentEmotion?: string;
  /** 人格偏置（0..1，缺省 0.5 中性） */
  personaBias?: number;
}

export interface RecordScore {
  /** 0.5*usage + 0.5*affinity */
  score: number;
  usage: number;
  affinity: number;
}

/**
 * 单条素材的「该不该留」评分（0..1，**分低者先淘汰**）。
 *
 *   score = 0.5 * usageScore + 0.5 * affinityScore
 *
 * usageScore（用得越少、越久没用 → 越低）：
 *   freq    = used_count / (1 + used_count)          // 旧记录没有 used_count 一律按 0
 *   recency = last_used_at ? 1/(1+ageDays/30) : 0    // 30 天为尺度的衰减
 *   usage   = 0.7 * freq + 0.3 * recency
 *
 * affinityScore（和「现在的我」有多搭）：
 *   与当前情绪 **相同** → 1；**同家族** → 0.7；不搭 → 0.25；
 *   当前情绪不可得 → personaBias（缺省 0.5 中性，绝不凭空造偏好）。
 */
export function galleryRecordScore(rec: GalleryRecord, ctx: ScoreContext): RecordScore {
  const now = Number(ctx.now ?? Date.now());
  const used = Math.max(0, Number(rec?.used_count ?? 0) || 0);
  const freq = used / (1 + used);
  const last = Number(rec?.last_used_at ?? 0) || 0;
  const ageDays = last > 0 ? Math.max(0, now - last) / 86_400_000 : Infinity;
  const recency = last > 0 ? 1 / (1 + ageDays / 30) : 0;
  const usage = clamp01(0.7 * freq + 0.3 * recency);

  const recEmotion = String(rec?.emotion ?? '').trim() || stickerEmotionTags(rec?.tags ?? [])[0] || '';
  const current = String(ctx.currentEmotion ?? '').trim();
  let affinity: number;
  if (!current) affinity = clamp01(Number(ctx.personaBias ?? 0.5));
  else if (!recEmotion) affinity = 0.5;
  else if (recEmotion === current) affinity = 1;
  else if ((EMOTION_FAMILY[current] ?? []).includes(recEmotion)) affinity = 0.7;
  else affinity = 0.25;

  return { score: clamp01(0.5 * usage + 0.5 * affinity), usage, affinity };
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/** 当前情绪标签（读 runtime/state.json 的 emotion.lastLabel；读不到 → ''） */
async function currentEmotionLabel(engine: Engine): Promise<string> {
  try {
    const state = (await (engine as unknown as { store?: { loadState?: () => Promise<unknown> } })?.store?.loadState?.()) as
      | { emotion?: { lastLabel?: unknown } }
      | null;
    const label = String(state?.emotion?.lastLabel ?? '').trim();
    return LABEL_TO_STICKER_EMOTION[label] ?? '';
  } catch {
    return '';
  }
}

/**
 * 人格偏置：优先在 adaptive*.json 里找与情绪相关的键（如 `emotion.开心` / `情绪.开心`），
 * 找不到就用中性 0.5（绝不编造「人格喜欢什么图」）。
 */
async function personaBiasFor(engine: Engine, emotion: string): Promise<number> {
  try {
    const store = (engine as unknown as {
      store?: {
        currentPersona?: () => Promise<string>;
        loadAdaptive?: (id?: string) => Promise<Record<string, number>>;
      };
    })?.store;
    if (!store?.loadAdaptive) return 0.5;
    let personaId = '';
    try {
      personaId = String((await store.currentPersona?.()) ?? '');
    } catch {
      personaId = '';
    }
    const data = await store.loadAdaptive(personaId);
    if (!data || typeof data !== 'object') return 0.5;
    const want = String(emotion ?? '').trim();
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (!want) continue;
      if (k.includes(want) && /emotion|情绪|情感/i.test(k)) return clamp01(v);
    }
    return 0.5;
  } catch {
    return 0.5;
  }
}

async function buildScoreContext(engine: Engine, now: number): Promise<ScoreContext> {
  const currentEmotion = await currentEmotionLabel(engine);
  const personaBias = await personaBiasFor(engine, currentEmotion);
  return { now, currentEmotion, personaBias };
}

export interface PurgeRemoval {
  id: string;
  /** 淘汰依据：model（模型点的） / score（分数补足） / score_no_model（模型不可用时纯分数） */
  reason: string;
  score: number;
}

export interface PurgeResult {
  ok: boolean;
  /** 净化前条数 */
  before: number;
  /** 净化后条数（预览时 = 预计剩余） */
  after: number;
  removed: PurgeRemoval[];
  /** 这次真的问了模型并成功采纳（false 时不要假装模型参与了） */
  modelUsed: boolean;
  warnings: string[];
  cap?: number;
  target?: number;
  /** 候选数（eligible） */
  candidates?: number;
}

export interface PurgeOptions {
  now?: number;
  cap?: number;
  purgeEnabled?: boolean;
  purgeTarget?: number;
  purgeMinAgeHours?: number;
  protectBuiltin?: boolean;
  /** 预览模式：只算不删（不写记录、不删文件、不写审计） */
  dryRun?: boolean;
  /** 是否让主模型参与挑选（预览默认 false，供 UI 便宜预览；真净化默认 true） */
  useModel?: boolean;
  /** 注入 chat（测试/宿主）：缺省用 provider.ts 的 chat */
  chat?: (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, cfg: ProviderConfig) => Promise<{ text: string; offline?: boolean; error?: string }>;
  /** 注入 provider 配置（测试用；缺省从设置里取当前 provider） */
  providerCfg?: ProviderConfig;
}

interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  maxTokens: number;
}

/** 从设置里取当前 provider（baseUrl/model/key；与 ingest.ts 的取法一致） */
async function loadProviderCfg(engine: Engine): Promise<ProviderConfig> {
  const empty: ProviderConfig = { baseUrl: '', model: '', apiKey: '', timeoutMs: 20000, maxTokens: 512 };
  try {
    const cfg = (await (engine as unknown as { settings?: { load?: () => Promise<{ values?: Record<string, unknown>; secrets?: Record<string, string> }> } })
      ?.settings?.load?.()) ?? { values: {}, secrets: {} };
    const values = (cfg.values ?? {}) as Record<string, unknown>;
    const secrets = (cfg.secrets ?? {}) as Record<string, string>;
    const { activeProvider } = await import('./settings.ts');
    const act = activeProvider(values);
    let apiKey = secrets['provider.apiKey'] ?? '';
    try {
      const map = JSON.parse(secrets['providers.keys'] ?? '{}') as Record<string, string>;
      apiKey = map[act.id] || apiKey;
    } catch {
      /* 用默认 key */
    }
    return {
      baseUrl: String(act.baseUrl ?? ''),
      model: String(act.model ?? ''),
      apiKey,
      timeoutMs: Math.max(3000, Number(values['provider.timeoutMs'] ?? 20000) || 20000),
      maxTokens: 512,
    };
  } catch {
    return empty;
  }
}

const PURGE_SYSTEM_PROMPT =
  '你是素材库管理员。用户要清理本地表情包/图库，只能从候选里淘汰，不能新增。' +
  '淘汰原则：用得少（used_count 低）、很久没用（last_used_at 久远）、分数低、与当前情绪无关的先删；' +
  '经常用、情绪契合、有标题/角色的尽量留。' +
  '只输出 JSON：{"remove":["id1","id2"]}，不要解释、不要代码块。';

function buildPurgePrompt(candidates: Array<{ id: string; title?: string; tags?: string[]; score: number; used: number; emotion?: string }>, need: number, cap: number, target: number): string {
  return [
    `当前上限 ${cap} 条，需要淘汰 ${need} 条，净化后目标 ${target} 条。`,
    `候选（只允许从这些 id 里选，score 越低越该删）：${JSON.stringify(candidates)}`,
    `只返回 {"remove":[...]}，最多 ${need} 个 id。`,
  ].join('\n');
}

/** 从模型输出里抠 {"remove":[...]}（容忍 ```json 包裹/前后废话） */
function parseRemoveList(text: string, allowed: Set<string>): string[] | null {
  const t = String(text ?? '');
  if (!t.trim()) return null;
  const m = /\{[\s\S]*\}/.exec(t);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const arr = (obj as { remove?: unknown })?.remove;
  if (!Array.isArray(arr)) return null;
  const ids: string[] = [];
  for (const x of arr) {
    const id = String(x ?? '').trim();
    if (id && allowed.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

interface PurgePlan {
  policy: GalleryPolicy;
  cap: number;
  target: number;
  before: number;
  need: number;
  candidates: Array<{ rec: GalleryRecord; score: RecordScore }>;
  chosen: PurgeRemoval[];
  modelUsed: boolean;
  warnings: string[];
}

/** 算出「该淘汰谁」（不落盘）。真净化与预览共用同一条逻辑。 */
async function planPurge(engine: Engine, opts: PurgeOptions): Promise<{ plan: PurgePlan; list: GalleryRecord[] }> {
  const now = Number(opts.now ?? Date.now());
  const values = await settingValues(engine);
  const base = readGalleryPolicy(values);
  const policy: GalleryPolicy = {
    cap: Math.max(0, Math.floor(Number(opts.cap ?? base.cap))),
    purgeEnabled: opts.purgeEnabled ?? base.purgeEnabled,
    purgeTarget: clamp01(Number(opts.purgeTarget ?? base.purgeTarget)),
    purgeMinAgeHours: Math.max(0, Number(opts.purgeMinAgeHours ?? base.purgeMinAgeHours)),
    phashThreshold: Math.max(0, Math.floor(Number(base.phashThreshold ?? GALLERY_DEFAULTS.phashThreshold))),
    protectBuiltin: opts.protectBuiltin ?? base.protectBuiltin,
  };
  const warnings: string[] = [];
  const list = await loadRecords(engine);
  const before = list.length;
  const target = Math.max(0, Math.floor(policy.cap * policy.purgeTarget));
  const need = Math.max(0, before - target);

  const empty = { policy, cap: policy.cap, target, before, need, candidates: [], chosen: [], modelUsed: false, warnings };
  if (!policy.purgeEnabled) {
    warnings.push('purge_disabled');
    return { plan: empty, list };
  }
  if (before <= policy.cap || need <= 0) return { plan: empty, list };

  const ctx = await buildScoreContext(engine, now);
  const minAgeMs = policy.purgeMinAgeHours * 3_600_000;
  const candidates: Array<{ rec: GalleryRecord; score: RecordScore }> = [];
  let protectedBuiltin = 0;
  let tooNew = 0;
  let pinned = 0;
  for (const rec of list) {
    if (!rec?.id) continue;
    if (policy.protectBuiltin && String(rec.source ?? '') === 'builtin') {
      protectedBuiltin += 1;
      continue;
    }
    if (rec.pinned === true) {
      pinned += 1;
      continue;
    }
    const createdAt = Number(rec.created_at ?? 0) || 0;
    if (minAgeMs > 0 && now - createdAt < minAgeMs) {
      tooNew += 1;
      continue;
    }
    candidates.push({ rec, score: galleryRecordScore(rec, ctx) });
  }
  candidates.sort((a, b) => a.score.score - b.score.score || Number(a.rec.created_at ?? 0) - Number(b.rec.created_at ?? 0));

  if (!candidates.length) {
    warnings.push(`no_eligible_candidates(protectedBuiltin=${protectedBuiltin},tooNew=${tooNew},pinned=${pinned})`);
    return { plan: { ...empty, candidates }, list };
  }

  const take = Math.min(need, candidates.length);
  if (candidates.length < need) warnings.push(`target_unreachable(candidates=${candidates.length},need=${need})`);
  const byScore = candidates.slice(0, take).map((c) => ({ id: String(c.rec.id), reason: 'score', score: round3(c.score.score) }));

  // 让主模型挑：不可用/解析失败就纯分数（并如实说明）
  const useModel = opts.useModel !== false;
  let modelUsed = false;
  const chosenIds = new Map<string, PurgeRemoval>();
  if (useModel) {
    const cfg = opts.providerCfg ?? (await loadProviderCfg(engine));
    const chatFn =
      opts.chat ??
      (engine as unknown as { provider?: { chat?: PurgeOptions['chat'] } })?.provider?.chat ??
      null;
    if (!cfg.baseUrl || !cfg.model) {
      warnings.push('model_unavailable:provider_not_configured');
    } else {
      const pool = candidates.slice(0, Math.min(candidates.length, Math.max(take * 3, 6), 40));
      const prompt = buildPurgePrompt(
        pool.map((c) => ({
          id: String(c.rec.id),
          ...(c.rec.title ? { title: String(c.rec.title).slice(0, 24) } : {}),
          ...(Array.isArray(c.rec.tags) && c.rec.tags.length ? { tags: c.rec.tags.slice(0, 4) } : {}),
          score: round3(c.score.score),
          used: Math.max(0, Number(c.rec.used_count ?? 0) || 0),
          ...(c.rec.emotion ? { emotion: String(c.rec.emotion) } : {}),
        })),
        take,
        policy.cap,
        target,
      );
      try {
        let text = '';
        let err = '';
        if (chatFn) {
          const r = await chatFn(
            [
              { role: 'system', content: PURGE_SYSTEM_PROMPT },
              { role: 'user', content: prompt },
            ],
            cfg,
          );
          text = String(r?.text ?? '');
          if (r?.offline) err = String(r?.error ?? 'offline');
          if (!r?.offline && r?.error) err = String(r.error);
        } else {
          const mod = (await import('./provider.ts')) as { chat?: PurgeOptions['chat'] };
          if (typeof mod?.chat !== 'function') err = 'provider_chat_unavailable';
          else {
            const r = await mod.chat(
              [
                { role: 'system', content: PURGE_SYSTEM_PROMPT },
                { role: 'user', content: prompt },
              ],
              cfg,
            );
            text = String(r?.text ?? '');
            if (r?.offline) err = String(r?.error ?? 'offline');
          }
        }
        const allowed = new Set(pool.map((c) => String(c.rec.id)));
        const ids = err ? null : parseRemoveList(text, allowed);
        if (err) warnings.push(`model_unavailable:${err}`);
        else if (!ids) warnings.push('model_parse_failed');
        else {
          modelUsed = true;
          for (const id of ids.slice(0, take)) {
            const hit = candidates.find((c) => String(c.rec.id) === id);
            if (hit) chosenIds.set(id, { id, reason: 'model', score: round3(hit.score.score) });
          }
        }
      } catch (e) {
        warnings.push(`model_unavailable:${e instanceof Error ? e.message.slice(0, 80) : 'error'}`);
      }
    }
  } else {
    warnings.push('model_skipped');
  }

  // 模型选了就按模型；不够 need 就用分数补足（绝不夸大模型的作用）
  const finalRemoved: PurgeRemoval[] = [...chosenIds.values()];
  for (const item of byScore) {
    if (finalRemoved.length >= take) break;
    if (!finalRemoved.some((r) => r.id === item.id)) finalRemoved.push({ ...item, reason: modelUsed ? 'score' : 'score_no_model' });
  }
  if (finalRemoved.length > take) finalRemoved.length = take;
  return { plan: { policy, cap: policy.cap, target, before, need, candidates, chosen: finalRemoved, modelUsed, warnings }, list };
}

function round3(n: number): number {
  return Math.round(Number(n) * 1000) / 1000;
}

/**
 * 容量净化：条数超过 `gallery.cap` 时，把库降到 `floor(cap * purgeTarget)`。
 *
 *  候选 = 全部记录 − 内置包（protectBuiltin） − 太新（purgeMinAgeHours） − pinned
 *  排序 = score 升序（低分先淘汰），同分先淘汰更老的
 *  模型 = 可用时把候选打包发给主模型要 {"remove":[...]}（最多 need 个）；不可用/解析失败 → 纯分数
 *
 * 物理淘汰只删「记录里写的 local_path」，且必须落在 media_library 下（越界路径拒删）；
 * 审计只记 id 与原因，**不记任何图片内容**。
 */
export async function enforceGalleryCap(engine: Engine, opts: PurgeOptions = {}): Promise<PurgeResult> {
  const dryRun = opts.dryRun === true;
  const now = Number(opts.now ?? Date.now());
  const { plan, list } = await planPurge(engine, opts);
  const base = {
    ok: true,
    before: plan.before,
    after: plan.before,
    removed: [] as PurgeRemoval[],
    modelUsed: plan.modelUsed,
    warnings: plan.warnings,
    cap: plan.cap,
    target: plan.target,
    candidates: plan.candidates.length,
  };
  if (!plan.chosen.length) return base;

  const removed = plan.chosen;
  if (dryRun) return { ...base, after: Math.max(0, plan.before - removed.length), removed };

  const removeIds = new Set(removed.map((r) => r.id));
  const remain = list.filter((r) => !removeIds.has(String(r?.id ?? '')));
  const keepPaths = new Set(remain.map((r) => String(r.local_path ?? '')).filter(Boolean));
  const root = rootOf(engine);
  // 只允许删 memory_library 目录下的文件；越界路径一律拒删（记 error，不静默跳过）
  const mediaDir = root ? join(root, 'media_library') : '';
  let removedFiles = 0;
  const errors: string[] = [];
  for (const rec of list) {
    const id = String(rec?.id ?? '');
    if (!removeIds.has(id)) continue;
    const rel = String(rec.local_path ?? '').trim();
    if (!rel || !mediaDir) continue;
    const abs = toAbsPath(engine, rel);
    if (!abs || !insideOf(abs, mediaDir) || abs === mediaDir) {
      errors.push(`refuse_outside_media_library:${id}`);
      continue;
    }
    if (keepPaths.has(rel)) continue; // 还有别的记录指向同一文件，不删
    try {
      await unlink(abs);
      removedFiles += 1;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ENOENT') errors.push(`unlink_failed:${id}`);
    }
  }
  await saveRecords(engine, remain);
  try {
    await engine.store.audit({
      at: now,
      // store.ts 的 AuditEvent.type 联合里没有 'gallery'：这里按语义写入（构建只剥类型，运行期无害）
      type: 'gallery' as unknown as Parameters<typeof engine.store.audit>[0]['type'],
      scope: 'purge',
      detail: {
        before: plan.before,
        after: remain.length,
        cap: plan.cap,
        target: plan.target,
        removedFiles,
        modelUsed: plan.modelUsed,
        // 只记 id + 原因 + 分数，不记标题/标签/图片内容
        removed: removed.map((r) => ({ id: r.id, reason: r.reason, score: r.score })),
        ...(errors.length ? { errors: errors.slice(0, 10) } : {}),
      },
    });
  } catch {
    /* 审计失败不影响净化结果 */
  }
  return {
    ...base,
    after: remain.length,
    removed,
    warnings: errors.length ? [...plan.warnings, ...errors.slice(0, 10)] : plan.warnings,
  };
}

/**
 * 净化预览（只算不删，UI 用）：返回「将要淘汰」的 id / score / 原因。
 * 默认**不调模型**（快、免费、可复现）；`{ useModel: true }` 时与真净化完全一致。
 */
export async function purgePreview(engine: Engine, opts: PurgeOptions = {}): Promise<PurgeResult> {
  return enforceGalleryCap(engine, { ...opts, dryRun: true, useModel: opts.useModel === true });
}



/* ---------------- 字节入口（人工上传 / 生图结果并入图库） ---------------- */

export interface IngestBytesInput {
  /** 原始字节（dataURL 解出来的 buffer） */
  bytes: Uint8Array;
  /** 建议文件名（只用来定扩展名，不参与路径拼接） */
  name?: string;
  platform?: string;
  ref?: string;
  visionText?: string;
  tags?: string[];
  source?: 'received' | 'owner_manual' | 'public';
  maxBytes?: number;
}

/**
 * 内存字节 → 图库（人工上传的最短路径：不用调用方自己落临时文件）。
 * 走低层 `ingestLocalImage`：人工上传不该被入库概率/日上限挡住，但隐私闸/类型/去重照旧。
 */
export async function ingestFromBytes(engine: Engine, input: IngestBytesInput): Promise<IngestLocalResult> {
  const buf = Buffer.from(input?.bytes ?? []);
  if (!buf.length) return { ok: false, reason: 'empty_input' };
  const maxBytes = Number(input?.maxBytes) > 0 ? Number(input.maxBytes) : GALLERY_MAX_BYTES;
  if (buf.length > maxBytes) return { ok: false, reason: 'too_large' };
  const ext = sniffImageExt(buf) || (extname(String(input?.name ?? '')).replace(/^\./, '').toLowerCase() || 'bin');
  const dir = join(tmpdir(), 'persona-upload');
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`);
  try {
    await writeFile(tmp, buf);
    return await ingestLocalImage(engine, {
      filePath: tmp,
      platform: String(input?.platform ?? '').trim() || 'platform3',
      ref: input?.ref,
      visionText: input?.visionText,
      tags: input?.tags,
      source: input?.source ?? 'owner_manual',
      maxBytes,
    });
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/* ---------------- 平台3 兼容层（把 platform3bot 的一行替换成本模块） ---------------- */

export interface 平台3IngestInput {
  /** 平台稳定引用（平台3桥 的 file_id / file / url 三选一，原样存进记录的 ref） */
  ref: string;
  fromScope?: string;
  fromUser?: string;
  /** 消息段类型（缺省 image；sticker/mface 之类也走同一条） */
  kind?: string;
  /** 可下载地址（平台3桥 的 data.url / data.file）：ref 是 file_id 时靠它取图 */
  url?: string;
  /** 调用方已经取到的本地文件（file:/// 或绝对路径），有就优先用 */
  filePath?: string;
  visionText?: string;
  tags?: string[];
  /** 测试注入 */
  fetchImpl?: typeof fetch;
  now?: number;
  rand?: () => number;
}

export interface 平台3IngestResult extends IngestInboundResult {
  ref: string;
}

function fileUrlToPathSafe(u: string): string {
  try {
    return fileURLToPath(u);
  } catch {
    return '';
  }
}

/** 下载到系统临时目录（平台3 图 URL 会过期，取到就落本地再进图库） */
async function downloadToTemp(
  url: string,
  fetchImpl: typeof fetch | undefined,
  tag: string,
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const f = fetchImpl ?? (globalThis.fetch as typeof fetch | undefined);
  if (typeof f !== 'function') return { ok: false, reason: 'fetch_unavailable' };
  try {
    const r = await f(url, { signal: AbortSignal.timeout(30_000) });
    if (!r?.ok) return { ok: false, reason: `http_${r?.status ?? 0}` };
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) return { ok: false, reason: 'empty_body' };
    if (buf.length > GALLERY_MAX_BYTES) return { ok: false, reason: 'too_large' };
    const dir = join(tmpdir(), 'persona-inbound-platform3');
    mkdirSync(dir, { recursive: true });
    const safe = String(tag ?? 'platform3').replace(/[^\w.-]+/g, '_').slice(0, 24) || 'platform3';
    const path = join(dir, `platform3-${Date.now().toString(36)}-${safe}.${sniffImageExt(buf) || 'bin'}`);
    await writeFile(path, buf);
    return { ok: true, path };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? `fetch_failed:${e.message}` : 'fetch_failed' };
  }
}

/**
 * 平台3 入站兼容层：`platform3bot.ts` 里只需把 `ingestSticker(...)` 换成一次调用即可接入统一链路。
 *
 * 取图优先级：`input.filePath` → `input.url`（http 下载到临时文件）→ `input.ref`（http / file:// / 盘符路径）。
 * 三者都不是可取图引用（例如只有 平台3桥 file_id 且没有 url）时返回 `no_downloadable_url`，
 * 调用方可以继续用老的 `ingestSticker`（只存引用）兜底。
 *
 * 自己下载的临时文件**总是删掉**（最后 finally 清理）；调用方传进来的本地路径不动。
 */
export async function ingestFrom平台3(engine: Engine, input: 平台3IngestInput): Promise<平台3IngestResult> {
  const ref = String(input?.ref ?? '').trim();
  const base = (r: IngestInboundResult): 平台3IngestResult => ({ ref, ...r });
  if (!ref) return { ref, ok: false, saved: false, reason: 'empty_input', warnings: [] };
  // 关掉入库时不必白下载一张图（策略在 ingestInboundImage 里也会再判一次）
  const policy = readIngestPolicy(await settingValues(engine));
  if (!policy.enabled) return base({ ok: false, saved: false, reason: 'ingest_disabled', warnings: [] });

  let local = String(input?.filePath ?? '').trim();
  let tempPath = '';
  try {
    if (!local) {
      const candidates = [input?.url, ref].map((s) => String(s ?? '').trim()).filter(Boolean);
      const cand = candidates.find((s) => /^https?:\/\//i.test(s) || /^file:\/\//i.test(s) || /^[A-Za-z]:[\\/]/.test(s));
      if (!cand) return base({ ok: false, saved: false, reason: 'no_downloadable_url', warnings: [] });
      if (/^https?:\/\//i.test(cand)) {
        const got = await downloadToTemp(cand, input?.fetchImpl, ref);
        if (!got.ok) return base({ ok: false, saved: false, reason: got.reason, warnings: [] });
        local = got.path;
        tempPath = got.path;
      } else if (/^file:\/\//i.test(cand)) {
        local = fileUrlToPathSafe(cand);
        if (!local) return base({ ok: false, saved: false, reason: 'bad_file_url', warnings: [] });
      } else {
        local = cand;
      }
    }
    const httpUrl = String(input?.url ?? '').trim();
    const r = await ingestInboundImage(engine, {
      filePath: local,
      platform: 'platform3',
      ref,
      refUrl: /^https?:\/\//i.test(httpUrl) ? httpUrl : undefined,
      fromUserId: input?.fromUser,
      visionText: input?.visionText,
      tags: input?.tags,
      source: 'received',
      now: input?.now,
      rand: input?.rand,
    });
    return base(r);
  } finally {
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        /* 临时文件删不掉不影响结果 */
      }
    }
  }
}



/* ---------------- 统计 ---------------- */

/** 图库统计：条数/角色分布/情绪分布/本地文件体积/孤儿数/内置包是否播过 */
export async function galleryStats(engine: Engine): Promise<GalleryStats> {
  const list = await loadRecords(engine);
  const byCharacter: Record<string, number> = {};
  const byEmotion: Record<string, number> = {};
  let localFiles = 0;
  let bytes = 0;
  let orphans = 0;
  let builtinSeeded = false;
  for (const rec of list) {
    const character = String(rec.character ?? rec.characterName ?? '').trim() || '未标注';
    byCharacter[character] = (byCharacter[character] ?? 0) + 1;
    const emo = String(rec.emotion ?? '').trim() || stickerEmotionTags(rec.tags)[0] || '普通';
    byEmotion[emo] = (byEmotion[emo] ?? 0) + 1;
    if (String(rec.source ?? '') === 'builtin' || String(rec.origin ?? '').startsWith('builtin:')) builtinSeeded = true;
    const abs = filePathFor(engine, rec);
    if (!abs) {
      if (String(rec.local_path ?? '').trim()) orphans += 1;
      continue;
    }
    try {
      const st = await stat(abs);
      if (st.isFile()) {
        localFiles += 1;
        bytes += Number(st.size) || 0;
      } else {
        orphans += 1;
      }
    } catch {
      orphans += 1;
    }
  }
  return {
    total: list.length,
    byCharacter,
    byEmotion,
    localFiles,
    bytes,
    orphans,
    orphaned: orphans,
    visible: Math.max(0, list.length - orphans),
    builtinSeeded,
  };
}

/* ---------------- 去重 ---------------- */

export interface DedupeResult {
  ok: boolean;
  /** 命中的重复组数 */
  groups: number;
  removedRecords: number;
  removedFiles: number;
  keptIds: string[];
  errors: string[];
}

/**
 * 按 sha256 合并重复记录：保留最早一条（created_at 最小，同值取数组靠前的），
 * 其余的删文件 + 删记录。仍被保留记录引用的文件不删。
 */
export async function dedupeGallery(engine: Engine): Promise<DedupeResult> {
  const list = await loadRecords(engine);
  const groups = new Map<string, GalleryRecord[]>();
  for (const rec of list) {
    const sha = String(rec?.sha256 ?? '').trim();
    if (!sha) continue; // 没有指纹的记录谈不上重复
    const arr = groups.get(sha) ?? [];
    arr.push(rec);
    groups.set(sha, arr);
  }

  const drop = new Set<string>();
  const keptIds: string[] = [];
  const errors: string[] = [];
  let dupGroups = 0;
  for (const [, arr] of groups) {
    if (arr.length < 2) continue;
    dupGroups += 1;
    // 保留最早的一条（稳定）
    let keepIdx = 0;
    for (let i = 1; i < arr.length; i++) {
      if (Number(arr[i].created_at ?? 0) < Number(arr[keepIdx].created_at ?? 0)) keepIdx = i;
    }
    keptIds.push(String(arr[keepIdx].id ?? ''));
    for (let i = 0; i < arr.length; i++) {
      if (i === keepIdx) continue;
      const id = String(arr[i].id ?? '').trim();
      if (id) drop.add(id);
    }
  }
  if (!drop.size) return { ok: true, groups: dupGroups, removedRecords: 0, removedFiles: 0, keptIds, errors };

  const remain = list.filter((r) => !drop.has(String(r?.id ?? '')));
  const keepPaths = new Set(remain.map((r) => String(r.local_path ?? '')).filter(Boolean));
  let removedFiles = 0;
  for (const rec of list) {
    if (!drop.has(String(rec?.id ?? ''))) continue;
    const abs = filePathFor(engine, rec);
    if (!abs) continue;
    const rel = toRelPath(engine, abs);
    if (!rel || keepPaths.has(rel)) continue;
    try {
      await unlink(abs);
      removedFiles += 1;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'ENOENT') errors.push(`unlink_failed:${rec.id}`);
    }
  }
  await saveRecords(engine, remain);
  await audit(engine, { action: 'dedupe', groups: dupGroups, removedRecords: drop.size, removedFiles });
  return { ok: true, groups: dupGroups, removedRecords: drop.size, removedFiles, keptIds, errors };
}

/** 目录里实际存在的图片文件（排障/对账用；不参与正常流程） */
export async function listStickerFilesOnDisk(engine: Engine): Promise<Array<{ name: string; bytes: number }>> {
  const dir = stickerDir(engine);
  if (!dir || !existsSync(dir)) return [];
  const out: Array<{ name: string; bytes: number }> = [];
  for (const name of await readdir(dir)) {
    if (!GALLERY_MIME[extname(name).replace(/^\./, '').toLowerCase()]) continue;
    try {
      const st = await stat(join(dir, name));
      if (st.isFile()) out.push({ name, bytes: st.size });
    } catch {
      /* ignore */
    }
  }
  return out;
}
