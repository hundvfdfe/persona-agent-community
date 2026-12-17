/**
 * 配置导出 / 导入 / 审计 / 默认值补齐：控制台设置页的四个原子操作，逻辑集中在这里。
 *
 * 约定：
 *  - **导出脱敏**：secret 类字段（FIELDS.type==='secret'）与 key 里带 apiKey/token/secret/cookie… 的一律不导出，
 *    只留一份 `redacted` 名单，方便用户知道"有些东西没带走"；
 *  - **导入只认已知 key**：不在 `FIELDS` 里的 key 进 `skipped`（不报错，避免旧备份整份失败）；
 *    已知但只读派生的 key（write==='readonly'）进 `errors`；
 *  - **类型/范围校验在这层做**：`settings.patch()` 只校验 number 的 min/max 与 select 选项，不校验 boolean/string，
 *    所以这里先全量校验；**有任何错误就整份不写**（不做部分导入，避免"导一半"）；
 *  - `dryRun` 只算差异、绝不落盘；
 *  - 成功写入后自动写审计（type='config', scope='settings', source='settings:import'），调用方无需再写。
 *
 * 不修改 `settings.ts`：只 import 它的 `FIELDS` 与 SettingsStore 的公开方法（load/patch/file）。
 */

import { readFile } from 'node:fs/promises';
import { FIELDS, type Field } from './settings.ts';
import { parseQuietRanges } from './quiet.ts';
import type { Engine } from './pipeline.ts';

/** 导出格式版本（结构变了就 +1；与 app 版本无关） */
export const CFG_EXPORT_VERSION = 1;

/** 兜底脱敏：即使某个字段没标 secret，key 里带这些词也不导出 */
const SENSITIVE_KEY = /(apikey|api_key|accesskey|access_token|token|secret|password|passwd|cookie|credential|privatekey)/i;

const FIELD_BY_KEY = new Map<string, Field>(FIELDS.map((f) => [f.key, f]));

function fieldOf(key: string): Field | undefined {
  return FIELD_BY_KEY.get(key);
}

/** 是否为敏感 key（导出时要脱敏） */
export function isSensitiveKey(key: string): boolean {
  const f = fieldOf(key);
  if (f?.type === 'secret') return true;
  return SENSITIVE_KEY.test(String(key ?? ''));
}

/** 值摘要：审计/差异里用，避免把超长 JSON 整段写进日志 */
function preview(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…（共 ${value.length} 字）` : value;
  try {
    const s = JSON.stringify(value);
    return s && s.length > 300 ? `${s.slice(0, 300)}…（共 ${s.length} 字）` : value;
  } catch {
    return String(value).slice(0, 120);
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

/**
 * 导出当前配置（脱敏）：返回 `{json, count}`。
 * `json` 结构：`{version, app, exportedAt, values, redacted}`。
 *  - `count` = 实际导出的键数（不含脱敏掉的）；
 *  - `redacted` = 被脱敏的 key 名单（只有名字，没有值）。
 */
export function exportSettings(values: Record<string, unknown>): { json: string; count: number } {
  const out: Record<string, unknown> = {};
  const redacted: string[] = [];
  const src = values ?? {};
  for (const key of Object.keys(src)) {
    const val = src[key];
    if (val === undefined) continue;
    if (isSensitiveKey(key)) {
      redacted.push(key);
      continue;
    }
    out[key] = val;
  }
  const payload = {
    version: CFG_EXPORT_VERSION,
    app: 'persona-agent',
    exportedAt: new Date().toISOString(),
    values: out,
    redacted,
  };
  return { json: JSON.stringify(payload, null, 2), count: Object.keys(out).length };
}

/* ------------------------------------------------------------------ */
/* 导入                                                                */
/* ------------------------------------------------------------------ */

export interface CfgChange {
  key: string;
  old: unknown;
  new: unknown;
}

export interface ImportResult {
  ok: boolean;
  /** 真正会写入（dryRun 时=会写入）的差异 */
  changed: CfgChange[];
  /** 不在 FIELDS 里的键（跳过，不算错） */
  skipped: string[];
  /** 阻断性错误（类型/范围/只读/JSON 解析…）；非空时整份不写 */
  errors: string[];
}

/** 解析导入文本：接受 `{version,exportedAt,values}` 信封，也接受扁平 `{key:value}` */
function parseImportPayload(raw: string): { values?: Record<string, unknown>; errors: string[] } {
  const text = String(raw ?? '').trim();
  if (!text) return { errors: ['导入内容为空'] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { errors: [`不是合法 JSON：${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { errors: ['导入内容必须是 JSON 对象（{"version":1,"values":{...}} 或扁平 {"key":value}）'] };
  }
  const obj = parsed as Record<string, unknown>;
  const inner = obj.values;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return { values: inner as Record<string, unknown>, errors: [] };
  }
  return { values: obj, errors: [] };
}

/** 单值类型/范围校验；返回中文错误（合法返回空串） */
function validateValue(f: Field, value: unknown): string {
  const shown = JSON.stringify(value);
  switch (f.type) {
    case 'boolean':
      return typeof value === 'boolean' ? '' : `值类型应为 boolean（收到 ${shown}）`;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `值类型应为 number（收到 ${shown}）`;
      if (f.min !== undefined && value < f.min) return `不能小于 ${f.min}（收到 ${value}）`;
      if (f.max !== undefined && value > f.max) return `不能大于 ${f.max}（收到 ${value}）`;
      return '';
    }
    case 'string':
    case 'secret':
      return typeof value === 'string' ? '' : `值类型应为 string（收到 ${shown}）`;
    case 'select': {
      if (typeof value !== 'string') return `值类型应为 string（收到 ${shown}）`;
      const opts = (f.options ?? []).map((o) => (typeof o === 'string' ? o : o.value));
      if (opts.length && !opts.includes(value)) return `只能是 ${opts.join(' / ')} 之一（收到 "${value}"）`;
      return '';
    }
    case 'json': {
      // json 字段允许对象/数组，也允许一段能解析的 JSON 字符串
      if (value && typeof value === 'object') return '';
      if (typeof value === 'string') {
        try {
          JSON.parse(value);
          return '';
        } catch {
          return '值类型应为 JSON 对象/数组（字符串无法解析）';
        }
      }
      return `值类型应为 JSON 对象/数组（收到 ${shown}）`;
    }
    default:
      return '';
  }
}

/**
 * 导入配置。
 * - 只认 `FIELDS` 里的 key，未知 key 进 `skipped`；
 * - 类型/范围不对进 `errors`，此时**整份不写**并返回 `ok:false`；
 * - `dryRun:true` 只返回差异，不落盘、不写审计；
 * - 真正写入用 `settings.patch()`（它负责写文件 + revision），成功后再写审计。
 */
export async function importSettings(
  engine: Engine,
  raw: string,
  opts: { dryRun?: boolean } = {},
): Promise<ImportResult> {
  const parsed = parseImportPayload(raw);
  const changed: CfgChange[] = [];
  const skipped: string[] = [];
  const errors: string[] = [...parsed.errors];
  if (!parsed.values) return { ok: false, changed, skipped, errors };

  const before = (await engine.settings.load()).values;
  const toWrite: Record<string, unknown> = {};
  const secretChanged: string[] = [];

  for (const [key, value] of Object.entries(parsed.values)) {
    const f = fieldOf(key);
    if (!f) {
      skipped.push(key);
      continue;
    }
    if (f.write === 'readonly') {
      // 只读派生项：导出文件里会带着（方便人看），导入时直接跳过，**不算错误**——
      // 否则「导出→原样导入」永远整份失败，配置迁移就废了。
      skipped.push(key);
      continue;
    }
    const bad = validateValue(f, value);
    if (bad) {
      errors.push(`${key}：${bad}`);
      continue;
    }
    // 静默时段是"字符串但内容有结构"的字段：导入时也按 quiet.ts 的解析器验一遍，
    // 否则一份坏备份会把 quiet.hours 写成语法错误的值（运行时会回退旧键，但用户看不出来）。
    if (key === 'quiet.hours' || key === 'proactive.quietHours') {
      const q = parseQuietRanges(value);
      if (q.errors.length) {
        errors.push(`${key}：${q.errors.join('；')}`);
        continue;
      }
    }
    if (f.type === 'secret') {
      // secret 导出时被脱敏，这里只能按"用户手工填了值"处理：无法比对旧值，统一记为变化
      if (typeof value === 'string' && value !== '') {
        toWrite[key] = value;
        secretChanged.push(key);
        changed.push({ key, old: '<hidden>', new: '<hidden>' });
      }
      continue;
    }
    const oldVal = before[key];
    if (sameValue(oldVal, value)) continue;
    toWrite[key] = value;
    changed.push({ key, old: oldVal ?? null, new: value });
  }

  if (errors.length) {
    // 全有或全无：有错误就一份都不写，避免"导了一半"
    return { ok: false, changed: [], skipped, errors };
  }
  if (opts.dryRun) return { ok: true, changed, skipped, errors: [] };
  if (!changed.length) return { ok: true, changed: [], skipped, errors: [] };

  const r = await engine.settings.patch(toWrite);
  if (!r.ok) {
    return { ok: false, changed: [], skipped, errors: [`写入失败：${r.error ?? 'unknown'}`] };
  }
  // 成功写入后自动审计（调用方不用再写一遍）
  const after = (await engine.settings.load()).values;
  await auditConfigChanges(engine, before, after, 'settings:import');
  return { ok: true, changed, skipped, errors: [] };
}

/* ------------------------------------------------------------------ */
/* 审计                                                                */
/* ------------------------------------------------------------------ */

/**
 * 把 before→after 的差异逐条写审计：`type:'config'`, `scope:'settings'`。
 * detail：`{ source, key, old, new }`（长值截断；secret 只记 `<hidden>`）。
 * 返回写入条数（= 实际变更的 key 数）。
 */
export async function auditConfigChanges(
  engine: Engine,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  source: string,
): Promise<number> {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const at = Date.now();
  let n = 0;
  for (const key of keys) {
    const a = (before ?? {})[key];
    const b = (after ?? {})[key];
    if (sameValue(a, b)) continue;
    const sensitive = isSensitiveKey(key);
    const detail = {
      source: String(source || 'settings'),
      key,
      old: sensitive ? '<hidden>' : preview(a),
      new: sensitive ? '<hidden>' : preview(b),
    };
    await engine.store.audit({ at, type: 'config', scope: 'settings', detail });
    n++;
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* 默认值补齐                                                          */
/* ------------------------------------------------------------------ */

/**
 * 首次启动写默认、之后只补缺失：读**原始** settings.json（不合并默认值），
 * 把 FIELDS 里存在但文件里没有的 key（跳过 secret/readonly）补上默认值。
 * **绝不覆盖用户已改的值**；返回补写条数与补写的 key。
 */
export async function ensureDefaults(engine: Engine): Promise<{ wrote: number; added: string[] }> {
  // 先 load()：文件不存在时它会按默认值初始化（这一步本身就算"首次写入"）
  await engine.settings.load();
  let rawValues: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(engine.settings.file, 'utf8')) as { values?: Record<string, unknown> };
    rawValues = parsed?.values && typeof parsed.values === 'object' ? parsed.values : {};
  } catch {
    // 文件读不出来就当作"全缺"（patch 会重新写一份完整值）
    rawValues = {};
  }

  const missing: Record<string, unknown> = {};
  const added: string[] = [];
  for (const f of FIELDS) {
    if (f.type === 'secret' || f.write === 'readonly') continue;
    if (Object.prototype.hasOwnProperty.call(rawValues, f.key)) continue;
    missing[f.key] = f.default;
    added.push(f.key);
  }
  if (!added.length) return { wrote: 0, added: [] };
  const r = await engine.settings.patch(missing);
  if (!r.ok) return { wrote: 0, added: [] };
  return { wrote: added.length, added };
}
