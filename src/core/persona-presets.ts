/**
 * 内置拟人形象预设：4 个完整角色（身份/性格/说话方式/兴趣/边界/关系 + Adaptive/PAD/驱力初值）。
 *
 * 关键纪律：人设只包裹语气与风格，不改变事实、代码、技术答案的正确性。
 * 预设存成独立 JSON（src/presets/*.json，构建时拷到 lib/presets/）。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { validateKernel } from './persona.ts';

export interface PersonaPreset {
  id: string;
  name: string;
  source: string;
  oneLiner: string;
  personality: string;
  kernel: Record<string, unknown>;
  adaptive: Record<string, number>;
  clampRange: [number, number];
  padBaseline: { p: number; a: number; d: number };
  driveBias: Record<string, number>;
  /**
   * 表情包人设偏好（标签词，例如 ["fish","food","lazy"]）。
   * 挑选素材时命中这些标签的图会加权；缺省 = 不偏好。切换人格后立刻生效（读 runtime 里记的预设 id）。
   */
  stickerPreference?: string[];
  /** 该人格绑定的 Provider id（空/缺省 = 用全局默认） */
  providerId?: string;
  /** 记忆库是否与该人格深度绑定（默认 false：事实共享，只绑关系/情绪） */
  memoryBind?: boolean;
  exampleDialogues: Array<{ user: string; assistant: string }>;
  /** 对该人格创建者的专属称呼（≤20 字）；applyPreset 会落到 runtime/creator-address.json */
  creatorAddress?: string;
  /** 是否用户自建（<memoryRoot>/persona-presets 下的条目为 true） */
  userCreated?: boolean;
}

/** 内置预设目录（只读；build 会拷到 lib/presets） */
function presetDir(): string {
  return join(import.meta.dirname, '..', 'presets');
}

/** 用户自建人格的落盘目录（可写；绝不能写 src/presets 或 lib/presets） */
function userPresetDir(engine: Engine): string {
  return join(engine.store.memoryRoot, 'persona-presets');
}

/** id 白名单：防目录穿越，只允许字母数字下划线中划线 */
function safePresetId(id: string): string {
  const s = String(id ?? '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : '';
}

function readBuiltinPresets(): PersonaPreset[] {
  const dir = presetDir();
  if (!existsSync(dir)) return [];
  const out: PersonaPreset[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const raw = readFileSync(join(dir, f), 'utf8');
      out.push({ ...(JSON.parse(raw) as PersonaPreset), userCreated: false });
    } catch {
      /* 坏文件跳过 */
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function readUserPresets(engine: Engine): PersonaPreset[] {
  const dir = userPresetDir(engine);
  if (!existsSync(dir)) return [];
  const out: PersonaPreset[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const p = JSON.parse(readFileSync(join(dir, f), 'utf8')) as PersonaPreset;
      if (!p || !safePresetId(p.id)) continue;
      out.push({ ...p, userCreated: true, source: p.source || '自定义' });
    } catch {
      /* 坏文件跳过 */
    }
  }
  // custom-<base36 时间戳> 按 id 排序即时间序
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 合并内置 + 用户自建。
 * 不传 engine = 仅内置（保持 pipeline.ts 等旧调用方行为不变）。
 */
export function listPresets(engine?: Engine): PersonaPreset[] {
  const builtin = readBuiltinPresets();
  if (!engine) return builtin;
  const user = readUserPresets(engine);
  if (!user.length) return builtin;
  const userIds = new Set(user.map((p) => p.id));
  return [...builtin.filter((p) => !userIds.has(p.id)), ...user];
}

/**
 * 单个预设：**先用户目录，再内置**。
 * 用户在 UI 里编辑过内置人格后，会在 `<memoryRoot>/persona-presets/<id>.json` 留下覆盖文件，
 * 这里优先读覆盖文件，内置 JSON 永远不动。
 */
export async function getPreset(id: string, engine?: Engine): Promise<PersonaPreset | null> {
  const key = safePresetId(id);
  if (!key) return null;
  if (engine) {
    const user = join(userPresetDir(engine), `${key}.json`);
    if (existsSync(user)) {
      try {
        const parsed = JSON.parse(await readFile(user, 'utf8')) as PersonaPreset;
        return { ...parsed, userCreated: true };
      } catch {
        /* 覆盖文件坏了就回落内置 */
      }
    }
  }
  const builtin = join(presetDir(), `${key}.json`);
  if (existsSync(builtin)) {
    try {
      return JSON.parse(await readFile(builtin, 'utf8')) as PersonaPreset;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 当前生效的人格预设 id：applyPreset 会把它写进 runtime/creator-address.json。
 * 没切过人格 / 文件缺失 → 空串（= 没有偏好，挑选时不加人设权重）。
 */
export async function appliedPresetId(engine: Engine): Promise<string> {
  try {
    const raw = await readFile(join(engine.store.runtimeDir, 'creator-address.json'), 'utf8');
    const j = JSON.parse(raw) as { preset?: string };
    return String(j.preset ?? '');
  } catch {
    return '';
  }
}

/** 当前人格的表情包偏好（切人格后立刻生效）：预设里的 stickerPreference 数组 */
export async function appliedStickerPreference(engine: Engine): Promise<{ preset: string; stickerPreference: string[] }> {
  const preset = await appliedPresetId(engine);
  if (!preset) return { preset: '', stickerPreference: [] };
  const p = await getPreset(preset, engine);
  const prefs = Array.isArray(p?.stickerPreference) ? (p?.stickerPreference ?? []).map(String).filter(Boolean) : [];
  return { preset, stickerPreference: prefs };
}

/** 应用预设：快照旧 Kernel → 写新 Kernel → 写 Adaptive / PAD 基线 / 驱力倾向（记忆不动） */
export async function applyPreset(
  engine: Engine,
  id: string,
): Promise<{ ok: boolean; version?: number; error?: string; preset?: string }> {
  const p = await getPreset(id, engine);
  if (!p) return { ok: false, error: 'preset_not_found' };
  const prev = await engine.persona.load();
  const k = p.kernel as Record<string, unknown>;
  // 人格绑定 Provider：设置里的 persona.bindings 优先，预设 JSON 的 providerId 兜底
  let boundProvider = String(p.providerId ?? '');
  try {
    const v = (await engine.settings.load()).values;
    const raw = v['persona.bindings'];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const b = (raw as Record<string, { providerId?: string }>)[p.id];
      if (b && b.providerId !== undefined) boundProvider = String(b.providerId ?? '');
    }
  } catch {
    /* 绑定读不到就用预设里的 */
  }
  const vr = validateKernel(
    {
      name: k.name,
      ageFeel: k.ageFeel,
      identity: k.identity,
      relation: k.relation,
      speech: k.speech,
      background: k.background,
      traits: k.traits,
      interests: k.interests,
      boundaries: k.boundaries,
      providerId: boundProvider,
      oneLiner: p.oneLiner,
      personality: p.personality,
      coreRelation: k.coreRelation,
      exampleDialogues: p.exampleDialogues,
    },
    prev.version,
  );
  if (!vr.ok) return { ok: false, error: 'invalid_kernel:' + vr.errors.join(';') };
  await engine.persona.save(vr.clean); // save() 会把旧 Kernel 写进 snapshots/
  try {
    // Adaptive 独立存档：该人格以前演化过就接着用，绝不重置；第一次才用预设初值
    const file = engine.store.adaptiveFileFor(p.id);
    const saved = existsSync(file)
      ? (JSON.parse(await readFile(file, 'utf8')) as Record<string, number>)
      : p.adaptive;
    await engine.store.saveAdaptive(saved, p.id);
    await engine.store.saveAdaptive(saved, ''); // 兼容旧读取路径（当前人格缓存）
  } catch {
    /* Adaptive 写失败不算致命 */
  }
  try {
    await engine.settings.patch({
      'emotion.baseline.p': p.padBaseline.p,
      'emotion.baseline.a': p.padBaseline.a,
      'emotion.baseline.d': p.padBaseline.d,
    });
  } catch {
    /* 配置写失败不算致命 */
  }
  try {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(engine.store.runtimeDir, { recursive: true });
    await writeFile(
      join(engine.store.runtimeDir, 'creator-address.json'),
      JSON.stringify({ preset: p.id, address: (p as unknown as { creatorAddress?: string }).creatorAddress ?? '你', at: Date.now() }),
      'utf8',
    );
    await writeFile(
      join(engine.store.runtimeDir, 'drive-bias.json'),
      JSON.stringify({ preset: p.id, at: Date.now(), bias: p.driveBias }),
      'utf8',
    );
    engine.applyDriveBias(p.driveBias);
  } catch {
    /* ignore */
  }
  await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'apply-preset', preset: p.id, version: vr.clean.version } });
  return { ok: true, version: vr.clean.version, preset: p.id };
}

/* ---------------- 用户自建人格 ---------------- */

export interface CreateUserPresetInput {
  name?: string;
  identity?: string;
  personality?: string;
  traits?: unknown;
  speech?: string;
  creatorAddress?: string;
  interests?: unknown;
  boundaries?: unknown;
  providerId?: string;
  voiceId?: string;
  sourceText?: string;
}

export interface CreateUserPresetResult {
  ok: boolean;
  id?: string;
  preset?: PersonaPreset;
  applied?: boolean;
  error?: string;
  message?: string;
}

/** 安全默认边界（用户没填时不编造事实、不越界） */
const DEFAULT_BOUNDARIES = ['不编造事实', '不伤害或操控用户', '不泄露隐私'];

/** adaptive 初值：全部落在 0.4–0.6 的「中等」区间 */
const INITIAL_ADAPTIVE: Record<string, number> = {
  外向性: 0.5,
  神经质: 0.45,
  宜人性: 0.55,
  尽责性: 0.5,
  开放性: 0.5,
};

/** 中立驱力倾向（六维各 0.5，不预设性格倾向） */
const DEFAULT_DRIVE_BIAS: Record<string, number> = {
  social: 0.5,
  curiosity: 0.5,
  play: 0.5,
  rest: 0.5,
  recognition: 0.5,
  achievement: 0.5,
};

function asObj(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return { ...(v as Record<string, unknown>) };
  if (typeof v === 'string') {
    try {
      const j = JSON.parse(v) as unknown;
      return j && typeof j === 'object' && !Array.isArray(j) ? { ...(j as Record<string, unknown>) } : {};
    } catch {
      return {};
    }
  }
  return {};
}

function strListOf(v: unknown, maxItems: number, maxLen: number): string[] {
  const arr = Array.isArray(v) ? v : [];
  return arr
    .filter((x): x is string => typeof x === 'string')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((s) => s.slice(0, maxLen));
}

/**
 * 创建用户自建人格：落盘到 <memoryRoot>/persona-presets/<id>.json（不在只读的 src/presets 里），
 * 写独立 Adaptive 初值 + 音色/Provider 绑定，然后立刻 applyPreset 生效。
 */
export async function createUserPreset(engine: Engine, input: CreateUserPresetInput): Promise<CreateUserPresetResult> {
  const name = String(input?.name ?? '').trim();
  const identity = String(input?.identity ?? '').trim();
  if (!name || name.length > 24) return { ok: false, error: 'bad_name', message: '人格名称需要 1–24 个字' };
  if (!identity || identity.length > 300) return { ok: false, error: 'bad_identity', message: '身份介绍需要 1–300 个字' };
  const personality = String(input?.personality ?? '').trim();
  if (personality.length > 200) return { ok: false, error: 'bad_personality', message: '性格特点最多 200 字' };
  const speech = String(input?.speech ?? '').trim();
  if (speech.length > 300) return { ok: false, error: 'bad_speech', message: '说话方式最多 300 字' };
  const creatorAddress = String(input?.creatorAddress ?? '').trim();
  if (creatorAddress.length > 20) return { ok: false, error: 'bad_creatorAddress', message: '专属称呼最多 20 字' };

  // traits 未传 → 按 personality 切分（、，,;；/），≤8 条、每条 ≤16 字
  const provided = Array.isArray(input?.traits) ? strListOf(input?.traits, 8, 16) : [];
  const traits = provided.length
    ? provided
    : String(personality)
        .split(/[、，,;；/]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map((s) => s.slice(0, 16));
  const interests = strListOf(input?.interests, 8, 16);
  const boundariesGiven = strListOf(input?.boundaries, 6, 60);
  const boundaries = boundariesGiven.length ? boundariesGiven : DEFAULT_BOUNDARIES;
  const providerId = String(input?.providerId ?? '').trim().slice(0, 80);
  const voiceId = String(input?.voiceId ?? '').trim();
  const sourceText = String(input?.sourceText ?? '').trim().slice(0, 4000);

  const id = 'custom-' + Date.now().toString(36);
  const coreRelation = '用户亲手创建的专属人格，对创建者保持亲近与尊重';
  const kernel: Record<string, unknown> = {
    name,
    ageFeel: '',
    identity,
    relation: coreRelation,
    speech: speech || `${name} 说话自然随和，围绕用户此刻的语境展开。`,
    background: sourceText,
    traits,
    interests,
    boundaries,
    providerId,
    // 预设立的核心设定直接进 Kernel，compilePrompt 才能真的用上
    oneLiner: identity.slice(0, 60),
    personality: personality.slice(0, 1200),
    coreRelation,
  };
  // 先按 Kernel 规则预校验：不合法就不落盘，避免留下坏预设
  const prev = await engine.persona.load();
  const vr = validateKernel(kernel, prev.version);
  if (!vr.ok) return { ok: false, error: 'invalid_kernel', message: '人格内容不合法：' + vr.errors.join(';') };

  const preset: PersonaPreset = {
    id,
    name,
    source: '自定义',
    oneLiner: identity.slice(0, 60),
    personality,
    kernel,
    adaptive: { ...INITIAL_ADAPTIVE },
    clampRange: [0.15, 0.9],
    padBaseline: { p: 0.1, a: 0, d: 0 },
    driveBias: { ...DEFAULT_DRIVE_BIAS },
    stickerPreference: [],
    providerId,
    memoryBind: false,
    exampleDialogues: [],
    creatorAddress: creatorAddress || undefined,
    userCreated: true,
  };

  // 1) 落盘（可写目录，绝不动 src/presets / lib/presets）
  const dir = userPresetDir(engine);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.json`), JSON.stringify(preset, null, 2), 'utf8');
  // 2) 独立 Adaptive 初值（applyPreset 见文件已存在就不会重置）
  try {
    await engine.store.saveAdaptive(preset.adaptive, id);
  } catch {
    /* Adaptive 写失败不算致命 */
  }
  // 3) 绑定：音色（persona.voiceBindings）+ Provider（persona.bindings，记忆不绑定）
  try {
    const v = (await engine.settings.load()).values;
    const bindings = asObj(v['persona.bindings']);
    bindings[id] = { providerId, memoryBind: false };
    const patch: Record<string, unknown> = { 'persona.bindings': bindings };
    if (voiceId) {
      const voiceBindings = asObj(v['persona.voiceBindings']);
      voiceBindings[id] = voiceId;
      patch['persona.voiceBindings'] = voiceBindings;
    }
    await engine.settings.patch(patch);
  } catch {
    /* 绑定写不进不影响人格本身 */
  }
  // 4) 保存即生效
  const applied = await applyPreset(engine, id);
  await engine.store.audit({
    at: Date.now(),
    type: 'evolve',
    scope: 'persona',
    detail: { action: 'create-user-preset', preset: id, applied: applied.ok === true, providerId, voiceId: voiceId || null },
  });
  if (!applied.ok) {
    return { ok: false, id, preset, applied: false, error: 'apply_failed', message: '人格已创建但启用失败：' + String(applied.error ?? '') };
  }
  return { ok: true, id, preset, applied: true };
}

/**
 * 编辑既有预设（内置人格也可以改）：改动写成用户目录里的**同名覆盖文件**，
 * 内置 `src/presets/*.json` 保持原样；列表与生效都以覆盖文件为准。
 * 与创建的区别：id 不变、Adaptive/PAD/驱力/表情偏好等演化数据全部保留。
 */
export async function updatePreset(
  engine: Engine,
  id: string,
  input: CreateUserPresetInput,
): Promise<CreateUserPresetResult> {
  const key = safePresetId(id);
  if (!key) return { ok: false, error: 'bad_id', message: '人格 id 不合法' };
  const base = await getPreset(key, engine);
  if (!base) return { ok: false, error: 'not_found', message: '找不到这个人格' };

  const name = String(input?.name ?? base.name ?? '').trim();
  const identity = String(input?.identity ?? '').trim();
  if (!name || name.length > 24) return { ok: false, error: 'bad_name', message: '人格名称需要 1–24 个字' };
  if (!identity || identity.length > 300) return { ok: false, error: 'bad_identity', message: '身份介绍需要 1–300 个字' };
  const personality = String(input?.personality ?? base.personality ?? '').trim();
  if (personality.length > 200) return { ok: false, error: 'bad_personality', message: '性格特点最多 200 字' };
  const speech = String(input?.speech ?? String(base.kernel?.speech ?? '')).trim();
  if (speech.length > 300) return { ok: false, error: 'bad_speech', message: '说话方式最多 300 字' };
  const creatorAddress = String(input?.creatorAddress ?? base.creatorAddress ?? '').trim();
  if (creatorAddress.length > 20) return { ok: false, error: 'bad_creatorAddress', message: '专属称呼最多 20 字' };

  const providedTraits = Array.isArray(input?.traits) ? strListOf(input?.traits, 8, 16) : [];
  const traits = providedTraits.length
    ? providedTraits
    : personality
        .split(/[、，,;；/]/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map((x) => x.slice(0, 16));
  const interests = Array.isArray(input?.interests)
    ? strListOf(input?.interests, 8, 16)
    : strListOf(base.kernel?.interests, 8, 16);
  const boundariesGiven = Array.isArray(input?.boundaries) ? strListOf(input?.boundaries, 6, 60) : [];
  const boundaries = boundariesGiven.length ? boundariesGiven : strListOf(base.kernel?.boundaries, 6, 60);
  const providerId = String(input?.providerId ?? base.providerId ?? '').trim().slice(0, 80);
  const voiceId = String(input?.voiceId ?? '').trim();
  const identityChanged = identity !== String(base.kernel?.identity ?? '').trim();

  const kernel: Record<string, unknown> = {
    ...(base.kernel || {}),
    name,
    identity,
    speech: speech || base.kernel?.speech,
    traits,
    interests,
    boundaries: boundaries.length ? boundaries : DEFAULT_BOUNDARIES,
    providerId,
    oneLiner: identityChanged ? identity.slice(0, 60) : String(base.kernel?.oneLiner ?? identity.slice(0, 60)),
    personality: personality.slice(0, 1200),
    coreRelation: String(base.kernel?.coreRelation ?? base.kernel?.relation ?? ''),
  };
  const prev = await engine.persona.load();
  const vr = validateKernel(kernel, prev.version);
  if (!vr.ok) return { ok: false, error: 'invalid_kernel', message: '人格内容不合法：' + vr.errors.join(';') };

  const preset: PersonaPreset = {
    ...base,
    id: key,
    name,
    // 编辑内置人格只是写用户覆盖文件，不把来源也改成「自定义」；保留原来源。
    source: base.source || '自定义',
    oneLiner: identityChanged ? identity.slice(0, 60) : (base.oneLiner || identity.slice(0, 60)),
    personality,
    kernel,
    providerId,
    creatorAddress: creatorAddress || undefined,
    userCreated: true,
  };

  const dir = userPresetDir(engine);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${key}.json`), JSON.stringify(preset, null, 2), 'utf8');

  try {
    const v = (await engine.settings.load()).values;
    const bindings = asObj(v['persona.bindings']);
    const oldBind = asObj(bindings[key]);
    bindings[key] = { providerId, memoryBind: oldBind.memoryBind === true || base.memoryBind === true };
    const patch: Record<string, unknown> = { 'persona.bindings': bindings };
    if (voiceId) {
      const voiceBindings = asObj(v['persona.voiceBindings']);
      voiceBindings[key] = voiceId;
      patch['persona.voiceBindings'] = voiceBindings;
    }
    await engine.settings.patch(patch);
  } catch {
    /* 绑定写不进不影响人格本身 */
  }

  const appliedId = await appliedPresetId(engine);
  const applied = appliedId === key ? await applyPreset(engine, key) : { ok: true as const };
  await engine.store.audit({
    at: Date.now(),
    type: 'evolve',
    scope: 'persona',
    detail: { action: 'update-preset', preset: key, hadBuiltin: !base.userCreated, applied: applied.ok === true },
  });
  return { ok: true, id: key, preset, applied: applied.ok === true };
}
