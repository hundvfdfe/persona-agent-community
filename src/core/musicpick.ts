import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 选曲的「别老放同一首」小工具（2026-11-28 主人反馈：连着好几条作品用的都是同一首音乐）。
 *
 * 根因有两个：
 *   1) 本地 BGM（dynamic.musicDir）是纯 `Math.random()`，歌少时连续撞同一首很正常；
 *   2) 平台1发布页的曲库是「从第 0 行往下试」，而第 0 行几乎总是同一首热歌 —— 图文配乐于是天天同一首。
 *
 * 这里把「最近用过的」记在 runtime/music-recent.json（只记名字，不记路径，最多 RECENT_MAX 条），
 * 选曲时先排除它们；全被排除光时（歌太少）退回全量，至少不会永远锁死在一首上。
 */

const RECENT_MAX = 6;

interface Recent {
  songs: string[];
  files: string[];
  urls: string[];
}

/**
 * 页面/曲库行里抓到的文本经常不是歌名：
 * 「0/20」「推荐#速涂练习#国家队#」「平台1精选App抽象俱乐部」「已选音乐：xxx」。
 * 这些残字一旦记进 music-recent，排除逻辑就永远匹配不到真正的歌，表现就是“每次都同一首”。
 */
export function sanitizeSongName(raw: unknown): string {
  const rawText = String(raw ?? '')
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 这几个不是歌名，是曲库推荐位/App 推广位的整行文本；整条丢掉，不能只删前缀。
  if (/平台1精选App/i.test(rawText)) return '';
  if (/^(推荐|热门)\s*#/.test(rawText)) return '';
  if ((rawText.match(/#/g) ?? []).length >= 2) return '';
  let s = rawText;
  s = s
    .replace(/^已选音乐\s*[:：]?\s*/i, '')
    .replace(/^音乐\s*[:：]?\s*/i, '')
    .replace(/^使用\s*/, '')
    .replace(/平台1精选App/gi, '')
    .replace(/推荐/g, '')
    .replace(/原声/g, '')
    .replace(/^\d+\s*\/\s*\d+$/, '')
    .replace(/^#+\s*/, '')
    .trim();
  // 行文本常把“歌名 + 作者 + 使用”粘在一起，只取最前面一段可读文本。
  const first = s.split(/[|·•\n]/).map((x) => x.trim()).filter(Boolean)[0] ?? '';
  s = first.replace(/^[-–—]+|[-–—]+$/g, '').trim();
  if (s.length > 24) s = s.slice(0, 24);
  if (!s) return '';
  if (!/[\p{L}\p{N}]/u.test(s)) return '';
  if (/^(推荐|热门|使用|原声|音乐|播放|暂停|\d+\s*\/\s*\d+)$/i.test(s)) return '';
  // 纯数字/纯符号/UI 计数不算歌名
  if (/^[\d\s./#-]+$/.test(s)) return '';
  return s;
}

function pathOf(root: string): string {
  return join(root, 'runtime', 'music-recent.json');
}

export function readRecent(root: string): Recent {
  try {
    const o = JSON.parse(readFileSync(pathOf(root), 'utf8')) as Partial<Recent>;
    const songs = Array.isArray(o.songs)
      ? o.songs.map((s) => sanitizeSongName(s)).filter(Boolean)
      : [];
    return {
      songs: Array.from(new Set(songs)).slice(0, RECENT_MAX),
      files: Array.isArray(o.files) ? o.files.map((s) => String(s ?? '').trim()).filter(Boolean) : [],
      urls: Array.isArray(o.urls) ? o.urls.map((s) => String(s ?? '').trim()).filter(Boolean) : [],
    };
  } catch {
    return { songs: [], files: [], urls: [] };
  }
}

function save(root: string, r: Recent): void {
  try {
    writeFileSync(pathOf(root), JSON.stringify(r, null, 2), 'utf8');
  } catch {
    /* 记录失败不影响选曲 */
  }
}

function push(list: string[], name: string): string[] {
  const clean = String(name ?? '').trim();
  if (!clean) return list;
  return [clean, ...list.filter((x) => x !== clean)].slice(0, RECENT_MAX);
}

export function rememberSong(root: string, name: string): void {
  const clean = sanitizeSongName(name);
  if (!clean) return;
  const r = readRecent(root);
  save(root, { ...r, songs: push(r.songs, clean) });
}

export function rememberMusicFile(root: string, file: string): void {
  const clean = String(file ?? '').trim();
  if (!clean) return;
  const r = readRecent(root);
  save(root, { ...r, files: push(r.files, clean) });
}

/** 在线 BGM URL 也单独记最近，避免歌少时一直同一首。 */
export function rememberMusicUrl(root: string, url: string): void {
  const clean = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(clean)) return;
  const r = readRecent(root);
  save(root, { ...r, urls: push(r.urls, clean) });
}

/** 某个歌名是不是「刚用过」（用于跳过曲库里最上面那首重复热歌）。 */
export function isRecentSong(root: string, name: string): boolean {
  const r = readRecent(root);
  const n = sanitizeSongName(name);
  if (!n) return false;
  return r.songs.some((s) => s && (n.includes(s) || s.includes(n)));
}

/**
 * 从本地音乐目录里挑一首：优先没在最近用过的，其次全量随机。
 * 返回绝对路径与文件名；目录为空/不可读返回空串。
 */
export function pickLocalMusic(root: string, musicDir: string): { path: string; file: string } | null {
  const dir = String(musicDir ?? '').trim();
  if (!dir) return null;
  let all: string[] = [];
  try {
    if (!existsSync(dir)) return null;
    all = readdirSync(dir).filter((f) => /\.(mp3|m4a|wav|flac|aac|ogg)$/i.test(f));
  } catch {
    return null;
  }
  if (!all.length) return null;
  const recent = readRecent(root).files;
  const last = recent[0] ?? '';
  let pool = all.filter((f) => !recent.includes(f));
  // 歌少时「全在最近列表」也不能直接全量随机：至少避开上一次那一首，
  // 否则两三个文件时会出现 A、A、A 的连续重复。
  if (!pool.length) pool = all.length > 1 ? all.filter((f) => f !== last) : all;
  const file = pool[Math.floor(Math.random() * pool.length)];
  rememberMusicFile(root, file);
  return { path: join(dir, file), file };
}

/** 从在线 BGM 直链里挑一条：优先没在最近用过的，其次避开上一条，最后才全量。 */
export function pickMusicUrl(root: string, urls: string[]): string | null {
  const all = (Array.isArray(urls) ? urls : []).map((x) => String(x ?? '').trim()).filter((x) => /^https?:\/\//i.test(x));
  if (!all.length) return null;
  const recent = readRecent(root).urls;
  const last = recent[0] ?? '';
  let pool = all.filter((u) => !recent.includes(u));
  if (!pool.length) pool = all.length > 1 ? all.filter((u) => u !== last) : all;
  const picked = pool[Math.floor(Math.random() * pool.length)];
  rememberMusicUrl(root, picked);
  return picked;
}
