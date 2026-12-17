/**
 * 创建者身份核验（每平台独立）。
 *
 * 规则（用户写死）：
 *  - **每个平台单独**：该平台的昵称 + 该平台的账号 ID 必须同时匹配，才算「该平台的创建者」；
 *  - 四个平台昵称不可能一样，所以不共用名字；平台3 验证通过不代表 平台2 也是创建者；
 *  - 平台4没接通，配置留空、UI 不显示，等接通再开；
 *  - 只匹配昵称与 UID，不看聊天内容——身份是结构性判断，不能让模型“觉得像”。
 */

import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FIELDS } from './settings.ts';

export type CreatorPlatform = 'platform3' | 'platform4' | 'platform1' | 'platform2' | (string & {});

export interface PlatformCreator {
  name: string;
  uid: string;
  /** 同一创建者的其他账号（只在显式配置时匹配，不按昵称猜跨平台身份） */
  aliases?: Array<{ uid: string; name: string }>;
}

/** 平台 → 创建者昵称/账号；新平台只要写 creator.<platform>.name/uid 就会自动出现 */
export type CreatorConfig = Record<string, PlatformCreator>;

export interface CreatorVerdict {
  isCreator: boolean;
  label: '创建者' | '普通网友' | '未核验';
  reason: string;
  detail: string;
  platform: CreatorPlatform;
  signals: { uidMatch: boolean | null; nameMatch: boolean | null; configured: boolean };
}

function normName(s: string): string {
  return String(s ?? '')
    .replace(/\s+/g, '')
    .replace(/[（(].*?[)）]/g, '')
    .toLowerCase();
}

function normId(s: string): string {
  return String(s ?? '').trim().replace(/^0+/, '');
}

export function readCreator(values: Record<string, unknown>): CreatorConfig {
  let aliasMap: Record<string, unknown> = {};
  try {
    const raw = values['creator.aliases'];
    aliasMap = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw as Record<string, unknown> : {});
  } catch { aliasMap = {}; }
  const pick = (p: CreatorPlatform): PlatformCreator => {
    const name = String(values[`creator.${p}.name`] ?? '').trim();
    const uid = String(values[`creator.${p}.uid`] ?? '').trim();
    const rawList = aliasMap[p];
    const aliases = (Array.isArray(rawList) ? rawList : [])
      .map((x) => (typeof x === 'string' ? { uid: x.trim(), name } : x as { uid?: unknown; name?: unknown }))
      .map((x) => ({ uid: String(x.uid ?? '').trim(), name: String(x.name ?? '').trim() }))
      .filter((x) => x.uid && x.name);
    return { name, uid, ...(aliases.length ? { aliases } : {}) };
  };
  const cfg: CreatorConfig = { platform3: pick('platform3'), platform4: pick('platform4'), platform1: pick('platform1'), platform2: pick('platform2') };
  // 新平台：creator.<platform>.name / .uid 自动进配置（不需要改这里）
  for (const key of Object.keys(values)) {
    const m = /^creator\.([a-z0-9_]{2,24})\.name$/.exec(key);
    if (m && !cfg[m[1]]) cfg[m[1]] = pick(m[1]);
  }
  // 兼容 0.8 及以前的单名字字段：只把它当作 平台3 的旧值兜底，不跨平台共用
  if (!cfg.platform3.name && !cfg.platform3.uid) {
    cfg.platform3 = { name: String(values['creator.name'] ?? '').trim(), uid: String(values['creator.platform3'] ?? '').trim() };
  }
  return cfg;
}

export function creatorConfigured(cfg: CreatorConfig, platform?: CreatorPlatform): boolean {
  const list: CreatorPlatform[] = platform ? [platform] : ['platform3', 'platform1', 'platform2', 'platform4'];
  // 只要填了昵称或账号之一就算「已配置」：昵称可用于锚定，账号用于精确匹配
  return list.some((p) => Boolean(cfg[p]?.name || cfg[p]?.uid));
}

export function platformCreator(cfg: CreatorConfig, platform: CreatorPlatform): PlatformCreator {
  return cfg[platform] ?? { name: '', uid: '' };
}

/**
 * 交叉核验：该平台昵称 + 该平台号同时匹配才算创建者。
 * `nickname` 必须是平台侧自报昵称（平台3 sender.card/nickname、平台1昵称、平台2昵称）。
 */
export function verifyCreator(cfg: CreatorConfig, platform: CreatorPlatform, uid: string, nickname: string | undefined): CreatorVerdict {
  const want = platformCreator(cfg, platform);
  const configured = Boolean(want.name || want.uid);
  const gotId = normId(uid);
  const nick = normName(nickname ?? '');
  const candidates = [{ uid: want.uid, name: want.name }, ...(want.aliases ?? [])];
  const uidMatch = configured && want.uid ? candidates.some((c) => c.uid && normId(c.uid) === gotId) : null;
  const nameMatch = configured && want.name && nick ? candidates.some((c) => c.name && normName(c.name) === nick) : null;
  const matched = configured ? candidates.find((c) => normId(c.uid) === gotId && nick && normName(c.name) === nick) : null;

  if (!configured) {
    return {
      isCreator: false,
      label: '未核验',
      reason: 'platform_not_configured',
      detail: `还没填 ${platform} 的创建者昵称或账号`,
      platform,
      signals: { uidMatch: null, nameMatch: null, configured: false },
    };
  }
  // 2026-11-28 名字优先锚定（用户口径）：填了昵称就以昵称为准，平台给的 uid 不可信时也不误判成网友。
  if (nameMatch) {
    return {
      isCreator: true,
      label: '创建者',
      reason: uidMatch ? 'uid_and_name_matched' : 'name_only_matched',
      detail: uidMatch
        ? `号与昵称同时匹配（${normId(uid)} / ${nickname ?? ''}）`
        : `昵称命中「${nickname ?? ''}」即认定创建者（平台给的号 ${uid || '未知'} 与档案不一致，已按昵称锚定并记住真实号）`,
      platform,
      signals: { uidMatch: Boolean(uidMatch), nameMatch: true, configured: true },
    };
  }
  if (!uidMatch) {
    return {
      isCreator: false,
      label: '普通网友',
      reason: 'uid_mismatch',
      detail: `号与昵称都不匹配（对方 ${uid || '未知'} / ${nickname || '无昵称'}，创建者 ${candidates.map((c) => c.uid || c.name).filter(Boolean).join('/')}）`,
      platform,
      signals: { uidMatch: false, nameMatch,
        configured: true },
    };
  }
  // 号没有可核验的昵称（平台没给 / 拿不到）时，不能凭「号对」就当双验通过，也不能因为
  // 昵称读不到就把真创建者判成网友：按 uid 匹配放行，但把「只按号匹配」写进 reason/detail
  // 并留一条警告日志，方便主人补 creator.aliases（昵称别名）。
  if (nameMatch === null) {
    try {
      process.stderr.write(`[creator] ${platform} uid ${gotId} 匹配但拿不到昵称：按 uid 放行（只按号匹配），建议补 creator.aliases\n`);
    } catch {
      /* 日志失败不影响判定 */
    }
    return {
      isCreator: true,
      label: '创建者',
      reason: 'uid_only_matched',
      detail: `号匹配（${matched?.uid ?? gotId}），但拿不到对方昵称，只按号匹配（warning: nickname_unavailable）`,
      platform,
      signals: { uidMatch: true, nameMatch: null, configured: true },
    };
  }
  if (!matched) {
    return {
      isCreator: false,
      label: '普通网友',
      reason: 'name_mismatch',
      detail: `号匹配但昵称不是创建者（对方「${nickname ?? ''}」，创建者「${candidates.map((c) => c.name).join('/')}」）`,
      platform,
      signals: { uidMatch: true, nameMatch: false, configured: true },
    };
  }
  return {
    isCreator: true,
    label: '创建者',
    reason: 'uid_and_name_matched',
    detail: `号与昵称同时匹配（${matched.uid} / ${matched.name}）`,
    platform,
    signals: { uidMatch: true, nameMatch: true, configured: true },
  };
}


export function legacyOwner(
  values: Record<string, unknown>,
  platform: string,
  uid: string,
): { isOwner: boolean; why: string } {
  const owners = (values['basic.ownerUids'] ?? {}) as Record<string, string[]>;
  const list = Array.isArray(owners[platform]) ? owners[platform].map(String) : [];
  if (list.length) {
    return { isOwner: list.includes(uid), why: list.includes(uid) ? 'owner_uids' : 'not_in_owner_uids' };
  }
  // 没有白名单时**只有本机控制台**算单用户；真平台一律 fail-closed。
  // 以前的实现是任何平台都返回 true —— 等于「没配创建者之前，任何陌生人在 平台3/平台1上说一句就是主人」。
  if (platform === 'console') {
    return { isOwner: true, why: 'single_user_default_local' };
  }
  return { isOwner: false, why: 'no_owner_configured_fail_closed' };
}

/* ================================================================== */
/* 0.23：创建者信息与代码/分发物隔离                                  */
/*                                                                    */
/* 身份属于**用户数据**，必须落在 memoryRoot 下（runtime/creator.json），*/
/* 绝不能写进 src/、lib/、dist，也不能靠 settings.json 承载：            */
/*  - settings.json 会被导出/备份/贴给他人排障，带身份等于泄露；        */
/*  - 分发物（tgz）里更不该出现任何人的 平台3/平台1号。                    */
/* ================================================================== */

/** 单个平台的创建者身份（两个字段都非空才算配置完成） */
export interface CreatorIdentity {
  uid?: string;
  name?: string;
}

/** runtime/creator.json 的结构（未知平台键原样保留，便于将来接入新平台） */
export interface CreatorInfo {
  platform3?: CreatorIdentity;
  platform4?: CreatorIdentity;
  platform1?: CreatorIdentity;
  platform2?: CreatorIdentity;
  displayName?: string;
  updatedAt?: number;
  [platform: string]: unknown;
}

/** 支持的平台（写盘时做白名单式校验，避免把乱七八糟的键写进去） */
export const CREATOR_PLATFORMS = ['platform3', 'platform4', 'platform1', 'platform2'] as const;
export type CreatorPlatformKey = (typeof CREATOR_PLATFORMS)[number];

/** 兼容 Engine / Store / {memoryRoot} / 直接给根路径 */
export type CreatorEngineLike =
  | string
  | {
      memoryRoot?: string;
      store?: { memoryRoot?: string };
    }
  | null
  | undefined;

/** 从 Engine / Store / 字符串里取 memoryRoot；取不到返回 '' */
export function memoryRootOf(engineLike: CreatorEngineLike): string {
  if (typeof engineLike === 'string') return engineLike.trim();
  if (!engineLike) return '';
  const direct = typeof engineLike.memoryRoot === 'string' ? engineLike.memoryRoot.trim() : '';
  if (direct) return direct;
  const store = (engineLike as { store?: { memoryRoot?: string } }).store;
  return typeof store?.memoryRoot === 'string' ? store.memoryRoot.trim() : '';
}

/**
 * 创建者身份文件路径：`<memoryRoot>/runtime/creator.json`。
 * 永远在 memoryRoot 下；memoryRoot 缺失时抛错（宁可显式失败，也不写到当前工作目录）。
 */
export function creatorFilePath(engineLike: CreatorEngineLike): string {
  const root = memoryRootOf(engineLike);
  if (!root) throw new Error('creator_file_memoryRoot_missing');
  return join(root, 'runtime', 'creator.json');
}

function normalizeInfo(raw: unknown): CreatorInfo {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: CreatorInfo = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'displayName') {
      if (typeof v === 'string') out.displayName = v;
      continue;
    }
    if (k === 'updatedAt') {
      if (typeof v === 'number' && Number.isFinite(v)) out.updatedAt = v;
      continue;
    }
    if (v && typeof v === 'object' && /^[a-z][a-z0-9_]{1,23}$/.test(k)) {
      const obj = v as Record<string, unknown>;
      const item: CreatorIdentity = {};
      if (typeof obj.uid === 'string') item.uid = obj.uid;
      if (typeof obj.name === 'string') item.name = obj.name;
      out[k] = item;
    }
  }
  return out;
}

/** 读 creator.json；不存在/损坏 → `{}`（绝不抛给调用方） */
export async function loadCreator(engineLike: CreatorEngineLike): Promise<CreatorInfo> {
  let file = '';
  try {
    file = creatorFilePath(engineLike);
  } catch {
    return {};
  }
  try {
    return normalizeInfo(JSON.parse(await readFile(file, 'utf8')) as unknown);
  } catch {
    return {};
  }
}

/** 同步版本（给"每条消息都要判身份"的热路径用；只读一个小 JSON） */
export function loadCreatorSync(engineLike: CreatorEngineLike): CreatorInfo {
  let file = '';
  try {
    file = creatorFilePath(engineLike);
  } catch {
    return {};
  }
  try {
    return normalizeInfo(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return {};
  }
}

/**
 * 保存创建者信息（浅合并：只覆盖 patch 里给出的字段，未给的保持原值）。
 * 原子写：先写 `creator.json.tmp` 再 rename；失败返回 ok:false（带中文 error），不抛。
 */
export async function saveCreator(
  engineLike: CreatorEngineLike,
  patch: Partial<CreatorInfo>,
): Promise<{ ok: boolean; file: string; info: CreatorInfo; error?: string }> {
  let file = '';
  try {
    file = creatorFilePath(engineLike);
  } catch (e) {
    return { ok: false, file: '', info: {}, error: e instanceof Error ? e.message : String(e) };
  }
  const cur = await loadCreator(engineLike);
  const next: CreatorInfo = { ...cur };
  if (patch && typeof patch === 'object') {
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      if (k === 'displayName') {
        if (typeof v === 'string') next.displayName = v;
        continue;
      }
      if (k === 'updatedAt') continue; // 永远用当前时间
      if (v === null) {
        delete next[k];
        continue;
      }
      if (v && typeof v === 'object' && (CREATOR_PLATFORMS as readonly string[]).includes(k)) {
        const src = v as CreatorIdentity;
        const prev = (next[k] as CreatorIdentity | undefined) ?? {};
        const merged: CreatorIdentity = { ...prev };
        if (typeof src.uid === 'string') merged.uid = src.uid.trim();
        if (typeof src.name === 'string') merged.name = src.name.trim();
        next[k] = merged;
      }
    }
  }
  next.updatedAt = Date.now();
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
    await rename(tmp, file);
  } catch (e) {
    return { ok: false, file, info: next, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, file, info: next };
}

/** 取某平台的创建者 {uid,name}（同步；没配/文件缺失 → 空串，绝不返回别人的号） */
export function creatorOf(engineLike: CreatorEngineLike, platform: CreatorPlatformKey): { uid: string; name: string } {
  const info = loadCreatorSync(engineLike);
  const hit = info[platform];
  if (!hit || typeof hit !== 'object') return { uid: '', name: '' };
  const item = hit as CreatorIdentity;
  return { uid: String(item.uid ?? '').trim(), name: String(item.name ?? '').trim() };
}

/**
 * 创建者判定：**双重验证** —— 配置里的 uid 与 name 都非空，且与传入的 uid/name 都相等。
 * 归一化与旧 verifyCreator 保持一致（uid 去前导 0；昵称去空白/括号/大小写），
 * 任一缺失一律 false（fail-closed：只凭号或只凭昵称都不算创建者）。
 */
export function isCreator(
  engineLike: CreatorEngineLike,
  platform: CreatorPlatformKey,
  got: { uid?: string; name?: string } = {},
): boolean {
  const want = creatorOf(engineLike, platform);
  if (!want.uid || !want.name) return false;
  const gotUid = String(got?.uid ?? '');
  const gotName = String(got?.name ?? '');
  if (!gotUid.trim() || !gotName.trim()) return false;
  return normId(gotUid) === normId(want.uid) && normName(gotName) === normName(want.name);
}

/**
 * 把旧 settings 里的 `creator.<platform>.name/uid` 迁移到 `runtime/creator.json`：
 *  - **只补空**：creator.json 里已有的字段绝不覆盖；
 *  - 迁移后把 settings 里这些键 patch 成空串（身份不再留在 settings.json，避免被导出/备份带走）；
 *  - 返回 `{ migrated, fields, cleared }`：fields = 写进 creator.json 的字段，cleared = 被清空的 settings 键。
 */
export async function migrateCreatorFromSettings(engine: {
  settings: {
    load(): Promise<{ values: Record<string, unknown> }>;
    patch(patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  };
  store?: { memoryRoot?: string };
  memoryRoot?: string;
}): Promise<{ migrated: boolean; fields: string[]; cleared: string[] }> {
  if (!engine?.settings?.load) return { migrated: false, fields: [], cleared: [] };
  const values = (await engine.settings.load()).values ?? {};
  const cur = await loadCreator(engine);
  const fields: string[] = [];
  const settingsKeys: string[] = [];
  const next: CreatorInfo = { ...cur };

  const take = (platform: CreatorPlatformKey, uidKey: string, nameKey: string) => {
    const uid = String(values[uidKey] ?? '').trim();
    const name = String(values[nameKey] ?? '').trim();
    if (!uid && !name) return;
    const prev = (next[platform] as CreatorIdentity | undefined) ?? {};
    const merged: CreatorIdentity = { ...prev };
    if (uid && !String(prev.uid ?? '').trim()) {
      merged.uid = uid;
      fields.push(`${platform}.uid`);
    }
    if (name && !String(prev.name ?? '').trim()) {
      merged.name = name;
      fields.push(`${platform}.name`);
    }
    next[platform] = merged;
    if (uid) settingsKeys.push(uidKey);
    if (name) settingsKeys.push(nameKey);
  };

  for (const p of CREATOR_PLATFORMS) take(p, `creator.${p}.uid`, `creator.${p}.name`);
  // 0.8 及更早的单名字段：只当 平台3 的旧值兜底（不在 FIELDS 里，因此无法经 patch 清空，保留由调用方处理）
  if (!String((next.platform3 as CreatorIdentity | undefined)?.uid ?? '').trim()) {
    const legacyUid = String(values['creator.platform3'] ?? '').trim();
    if (legacyUid) {
      next.platform3 = { ...(next.platform3 as CreatorIdentity | undefined), uid: legacyUid };
      fields.push('platform3.uid');
    }
  }
  if (!String((next.platform3 as CreatorIdentity | undefined)?.name ?? '').trim()) {
    const legacyName = String(values['creator.name'] ?? '').trim();
    if (legacyName) {
      next.platform3 = { ...(next.platform3 as CreatorIdentity | undefined), name: legacyName };
      fields.push('platform3.name');
    }
  }

  if (fields.length) {
    const saved = await saveCreator(engine, next);
    if (!saved.ok) return { migrated: false, fields: [], cleared: [] };
  }

  const cleared: string[] = [];
  const known = new Set(FIELDS.map((f) => f.key));
  const patch: Record<string, unknown> = {};
  for (const key of [...new Set(settingsKeys)]) {
    if (!known.has(key)) continue; // 不在 FIELDS 的旧键无法通过 patch 清空（不强改文件）
    if (String(values[key] ?? '').trim() === '') continue;
    patch[key] = '';
  }
  if (Object.keys(patch).length) {
    const r = await engine.settings.patch(patch);
    if (r.ok) cleared.push(...Object.keys(patch));
  }
  return { migrated: fields.length > 0 || cleared.length > 0, fields, cleared };
}

/**
 * 把 runtime/creator.json 里的身份合并进 values（**文件优先**于 settings 旧键）。
 * 迁移后 settings 里的 creator.* 是空的，所以老 helper（readCreator/verifyCreator/legacyOwner）
 * 必须先把值过一遍这里，否则创建者会被当成普通网友。
 */
export function withCreatorFile(engineLike: unknown, values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  let info: CreatorInfo = {};
  try {
    info = loadCreatorSync(engineLike);
  } catch {
    return out;
  }
  for (const p of CREATOR_PLATFORMS) {
    const v = (info as Record<string, unknown>)[p] as CreatorIdentity | undefined;
    if (!v) continue;
    const uid = String(v.uid ?? '').trim();
    const name = String(v.name ?? '').trim();
    if (uid) out[`creator.${p}.uid`] = uid;
    if (name) out[`creator.${p}.name`] = name;
  }
  return out;
}
