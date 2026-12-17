/**
 * Adaptive 人格维度的版本落盘与回滚指针（进化采纳 / 回滚共用，一处定义）。
 *
 * 目的：修掉 `POST /api/persona/rollback` 的 `version_not_found` —— 老代码只在死掉的
 * `evolve()` 里写版本文件，实际运行中从来没人写，所以永远找不到可回滚的版本。
 *
 * 落盘约定（全部在 store.personaRoot，即 <memoryRoot>/persona/）：
 *  - 当前生效维度：`adaptive.<personaId>.json`（未切人格时是 `adaptive.json`，与 Store.loadAdaptive 一致）
 *  - 历史版本：   `adaptive.<personaId>.v<N>.json`（未切人格时 `adaptive.v<N>.json`）
 *  - 回滚指针：   `adaptive.version.json` —— { current, personaId, history:[{version,at,source,reason?,personaId}], updatedAt }
 *  - 兼容指针：   `adaptive.<personaId>.version.json` —— { version, at }（老的 rollbackAdaptive 会写这个形状）
 *
 * 设计约束：
 *  - 只读/写 personaRoot 下的这些文件名，不碰 Kernel（Kernel 只能用户写）；
 *  - 版本号单调递增，来源（source）写清是 manual-adopt / auto-adopt / rollback，便于审计追溯；
 *  - history 只保留最近 50 条，避免无限增长。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface AdaptiveVersionEntry {
  version: number;
  at: number;
  /** manual-adopt / auto-adopt / rollback / baseline */
  source: string;
  reason?: string;
  /** 多个人格预设共用一份指针，条目里记清是谁 */
  personaId?: string;
}

export interface AdaptiveVersionIndex {
  current: number;
  personaId: string;
  history: AdaptiveVersionEntry[];
  updatedAt: number;
}

const INDEX_FILE = 'adaptive.version.json';
const HISTORY_CAP = 50;

/** 版本名单上限：只影响指针文件体积，不影响磁盘上的版本文件 */
export function adaptiveDimsFile(personaRoot: string, personaId: string): string {
  return join(personaRoot, personaId ? `adaptive.${personaId}.json` : 'adaptive.json');
}

export function adaptiveVersionFile(personaRoot: string, personaId: string, version: number): string {
  return join(personaRoot, personaId ? `adaptive.${personaId}.v${version}.json` : `adaptive.v${version}.json`);
}

/** 兼容老代码读写的 `adaptive[.<pid>].version.json`；personaId 为空时它就是 INDEX_FILE */
function compatPointerFile(personaRoot: string, personaId: string): string {
  return join(personaRoot, personaId ? `adaptive.${personaId}.version.json` : INDEX_FILE);
}

export async function readAdaptiveIndex(personaRoot: string): Promise<AdaptiveVersionIndex> {
  const empty: AdaptiveVersionIndex = { current: 0, personaId: '', history: [], updatedAt: 0 };
  try {
    const raw = JSON.parse(await readFile(join(personaRoot, INDEX_FILE), 'utf8')) as Partial<AdaptiveVersionIndex>;
    return {
      current: Number(raw.current ?? 0) || 0,
      personaId: String(raw.personaId ?? ''),
      history: Array.isArray(raw.history) ? raw.history : [],
      updatedAt: Number(raw.updatedAt ?? 0) || 0,
    };
  } catch {
    return empty;
  }
}

/** 当前生效的 Adaptive 维度（与 Store.loadAdaptive 的取法一致：优先人格专属文件） */
export async function readAdaptiveDims(personaRoot: string, personaId: string): Promise<Record<string, number>> {
  const own = adaptiveDimsFile(personaRoot, personaId);
  const base = adaptiveDimsFile(personaRoot, '');
  const file = existsSync(own) ? own : existsSync(base) ? base : '';
  if (!file) return {};
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw ?? {})) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

/** 磁盘上已有的版本号（用于避免版本号被回滚后覆盖） */
async function versionNumbers(personaRoot: string, personaId: string): Promise<number[]> {
  if (!existsSync(personaRoot)) return [];
  const re = personaId ? new RegExp(`^adaptive\\.${personaId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.v(\\d+)\\.json$`) : /^adaptive\.v(\d+)\.json$/;
  const out: number[] = [];
  try {
    for (const f of await readdir(personaRoot)) {
      const m = re.exec(f);
      if (m) out.push(Number(m[1]));
    }
  } catch {
    /* 目录读不出来就当没有历史版本 */
  }
  return out;
}

/**
 * 把「当前 Adaptive 维度」固化成新版本（采纳前/后都可调，但语义是「给当前状态打一个可回滚的点」）。
 * 返回新版本号与文件路径；任何人（手动/自动采纳）都不应该绕过它直接写版本文件。
 */
export async function commitAdaptiveVersion(
  personaRoot: string,
  personaId: string,
  opts: { now: number; source: string; reason?: string },
): Promise<{ ok: boolean; version: number; file: string; indexFile: string }> {
  await mkdir(personaRoot, { recursive: true });
  const dims = await readAdaptiveDims(personaRoot, personaId);
  const idx = await readAdaptiveIndex(personaRoot);
  const nums = await versionNumbers(personaRoot, personaId);
  const next = Math.max(Number(idx.current) || 0, nums.length ? Math.max(...nums) : 0) + 1;
  const file = adaptiveVersionFile(personaRoot, personaId, next);
  await writeFile(file, JSON.stringify(dims, null, 2), 'utf8');
  const entry: AdaptiveVersionEntry = { version: next, at: opts.now, source: opts.source, reason: opts.reason, personaId };
  const history = [...(Array.isArray(idx.history) ? idx.history : []), entry].slice(-HISTORY_CAP);
  const indexFile = join(personaRoot, INDEX_FILE);
  await writeFile(indexFile, JSON.stringify({ current: next, personaId, history, updatedAt: opts.now }, null, 2), 'utf8');
  if (personaId) await writeFile(compatPointerFile(personaRoot, personaId), JSON.stringify({ version: next, at: opts.now }, null, 2), 'utf8');
  return { ok: true, version: next, file, indexFile };
}

/**
 * 回滚到指定 Adaptive 版本：把该版本文件写回当前维度文件，并把指针指向它。
 * 找不到版本文件时返回 version_not_found（不再静默成功）。
 */
export async function rollbackAdaptiveToVersion(
  personaRoot: string,
  version: number,
  personaId: string,
  opts: { now?: number; reason?: string } = {},
): Promise<{ ok: boolean; error?: string; version?: number; dims?: Record<string, number>; file?: string }> {
  const now = opts.now ?? Date.now();
  const v = Math.round(Number(version));
  if (!Number.isFinite(v) || v <= 0) return { ok: false, error: 'bad_version' };
  const candidates = [adaptiveVersionFile(personaRoot, personaId, v)];
  if (personaId) candidates.push(adaptiveVersionFile(personaRoot, '', v));
  const file = candidates.find((f) => existsSync(f)) ?? '';
  if (!file) return { ok: false, error: 'version_not_found' };
  let dims: Record<string, number> = {};
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    for (const [k, val] of Object.entries(raw ?? {})) {
      const n = Number(val);
      if (Number.isFinite(n)) dims[k] = n;
    }
  } catch (e) {
    return { ok: false, error: `bad_version_file:${e instanceof Error ? e.message : String(e)}`.slice(0, 160) };
  }
  await mkdir(personaRoot, { recursive: true });
  await writeFile(adaptiveDimsFile(personaRoot, personaId), JSON.stringify(dims, null, 2), 'utf8');
  const idx = await readAdaptiveIndex(personaRoot);
  const entry: AdaptiveVersionEntry = { version: v, at: now, source: 'rollback', reason: opts.reason, personaId };
  const history = [...(Array.isArray(idx.history) ? idx.history : []), entry].slice(-HISTORY_CAP);
  await writeFile(join(personaRoot, INDEX_FILE), JSON.stringify({ current: v, personaId, history, updatedAt: now }, null, 2), 'utf8');
  if (personaId) await writeFile(compatPointerFile(personaRoot, personaId), JSON.stringify({ version: v, at: now }, null, 2), 'utf8');
  return { ok: true, version: v, dims, file };
}

export { INDEX_FILE as ADAPTIVE_VERSION_INDEX_FILE };
