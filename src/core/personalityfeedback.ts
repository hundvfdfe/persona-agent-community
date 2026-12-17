/**
 * 记忆反哺人格（第二支柱 → 第三支柱的闭环）：从近期记忆里**用规则**提炼认知信号，
 * 折算成人格维度的微调，写回 adaptive 档并按版本落盘（可回滚）。
 *
 * 为什么必须规则化、不调模型：
 *  - 夜间巩固在本地模型没起来（或超时）时也必须能跑，这是「记忆卫生」不是「模型推理」；
 *  - 反哺是**会改人格档**的操作，规则化才能被审计复核（谁在什么时候、凭哪几条记忆、加了多少）。
 *
 * 安全约束（与进化沙盒同一套治理）：
 *  - 只写 Adaptive 维度（受 ADAPTIVE_RANGES clamp），绝不碰 Kernel；
 *  - 每个维度每天累计最多 ±0.03（防止一天之内被同一类记忆叠加带跑）；
 *  - 同一天重复调用是幂等的（state 文件记 dayKey，当天只写一次）；
 *  - 每次写入都固化一个 Adaptive 版本（source='feedback'），可被 /api/persona/rollback 回滚。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './store.ts';
import { ADAPTIVE_RANGES } from './evolve.ts';
import { commitAdaptiveVersion, adaptiveDimsFile, readAdaptiveDims, readAdaptiveIndex } from './evohistory.ts';

/** 认知维度（Big Five 风格的中间表示；写回时映射到本项目实际使用的 Adaptive 维度） */
export type CognitionDim = 'neuroticism' | 'agreeableness' | 'conscientiousness' | 'extraversion' | 'openness';

/** 认知维度 → Adaptive 维度（本项目实际存的是中文维度名） */
export const FEEDBACK_DIM_TO_ADAPTIVE: Record<CognitionDim, string> = {
  neuroticism: '谨慎',
  agreeableness: '亲密',
  conscientiousness: '秩序',
  extraversion: '主动性',
  openness: '开放度',
};

/** 认知维度 → 中文标签（写日志/审计用；与 Lead 口径一致） */
export const FEEDBACK_DIM_LABEL: Record<CognitionDim, string> = {
  neuroticism: '神经质',
  agreeableness: '亲和',
  conscientiousness: '尽责',
  extraversion: '外向',
  openness: '开放',
};

export interface FeedbackRule {
  dim: CognitionDim;
  pattern: RegExp;
  /** 单次反哺的幅度（按天封顶 ±0.03，见 MAX_DAILY_DELTA） */
  delta: number;
  /** 人可读的触发说明（进审计/日志） */
  reason: string;
}

/**
 * 规则表（写死、可人工复核）：只做「词面信号 → 维度微调」，不做语义理解。
 * 命中 >= minEvidence 条记忆才生效，避免一条孤例就把人格带偏。
 */
export const FEEDBACK_RULES: FeedbackRule[] = [
  // 2026-11-29 拆分职责：情绪归情绪系统（emotion/desire 独立衰减），不再拿「累/开心」这类
  // 一时情绪词去改人格。人格只吸收**可持续的行为/关注模式**，且必须跨天出现。
  { dim: 'conscientiousness', pattern: /(在办|计划|安排|整理|截止|复盘|项目|进度)/, delta: 0.01, reason: '最近事情多、更需要条理' },
  { dim: 'extraversion', pattern: /(一起|陪我|聊天|说说话|来找我|见面|抱抱)/, delta: 0.01, reason: '最近陪伴/互动信号偏多' },
  { dim: 'openness', pattern: /(想试|试试|学|看书|看剧|旅行|出去玩|新鲜|好奇)/, delta: 0.01, reason: '最近好奇/探索信号偏多' },
];

/** 单维度每天最多调多少（正负同向绝对值） */
export const MAX_DAILY_DELTA = 0.03;

export interface Cognition {
  dim: CognitionDim;
  /** 建议调整量（同维度多条规则会先相加再按 MAX_DAILY_DELTA 封顶） */
  delta: number;
  reason: string;
  evidenceIds: string[];
  /** 便于调用方展示 */
  adaptiveDim: string;
  label: string;
  count: number;
}

export interface DeriveResult {
  cognitions: Cognition[];
  summary: string;
  /** 扫描到的近期记忆条数（诊断用） */
  scanned: number;
}

export interface DeriveOptions {
  now?: number;
  /** 看最近多少天（默认 7） */
  days?: number;
  /** 每条规则至少命中几条记忆才生效（默认 2） */
  minEvidence?: number;
  /** 一次最多扫多少条记忆（默认 400，防止长库拖慢夜间巩固） */
  maxItems?: number;
}

function dayKey(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 从近期记忆提炼认知（纯规则、不调模型、无网络）。
 * 只读 store.loadMemory()，不写任何文件。
 */
export async function deriveCognition(engine: { store: Store }, opts: DeriveOptions = {}): Promise<DeriveResult> {
  const now = opts.now ?? Date.now();
  const days = Math.max(1, Math.min(90, Math.round(Number(opts.days ?? 7))));
  const minEvidence = Math.max(1, Math.round(Number(opts.minEvidence ?? 2)));
  const maxItems = Math.max(20, Math.min(5000, Math.round(Number(opts.maxItems ?? 400))));
  const since = now - days * 86_400_000;

  let mem: Array<{ id: string; text: string; mention_time: number; superseded_by?: string | null; cold?: boolean }> = [];
  try {
    mem = engine.store.memorySince(since, maxItems) as never;
  } catch {
    mem = [];
  }
  const recent = mem
    .filter((m) => m && String(m.text ?? '').trim())
    .filter((m) => !m.superseded_by && !m.cold)
    // 她自己说出口的话不再当作「人格证据」：回复会被写回记忆，若再拿去改人格就是自我强化回声。
    .filter((m) => String((m as { subject_id?: string }).subject_id ?? '') !== 'self')
    .filter((m) => Number(m.mention_time ?? 0) >= since)
    .sort((a, b) => Number(b.mention_time ?? 0) - Number(a.mention_time ?? 0))
    .slice(0, maxItems);

  const byDim = new Map<CognitionDim, { delta: number; reasons: string[]; ids: string[]; count: number; label: string; adaptiveDim: string }>();
  for (const rule of FEEDBACK_RULES) {
    const hits = recent.filter((m) => rule.pattern.test(String(m.text ?? '')));
    if (hits.length < minEvidence) continue;
    // 同一类信号必须跨天出现（至少 2 个自然日），当天刷屏的同义记忆不算「稳定倾向」。
    const dayKeys = new Set(hits.map((m) => dayKey(Number(m.mention_time ?? 0))));
    if (dayKeys.size < 2) continue;
    const prev = byDim.get(rule.dim) ?? { delta: 0, reasons: [], ids: [], count: 0, label: FEEDBACK_DIM_LABEL[rule.dim], adaptiveDim: FEEDBACK_DIM_TO_ADAPTIVE[rule.dim] };
    // 同一维度多条规则：幅度相加，但整体稍后按天封顶
    prev.delta = Math.round((prev.delta + rule.delta) * 1000) / 1000;
    if (!prev.reasons.includes(rule.reason)) prev.reasons.push(rule.reason);
    prev.count += hits.length;
    for (const m of hits.slice(0, 5)) if (!prev.ids.includes(String(m.id))) prev.ids.push(String(m.id));
    byDim.set(rule.dim, prev);
  }

  const cognitions: Cognition[] = [];
  for (const [dim, v] of byDim.entries()) {
    const delta = Math.max(-MAX_DAILY_DELTA, Math.min(MAX_DAILY_DELTA, Math.round(v.delta * 1000) / 1000));
    if (!Number.isFinite(delta) || delta === 0) continue;
    cognitions.push({
      dim,
      delta,
      reason: v.reasons.join('；'),
      evidenceIds: v.ids.slice(0, 8),
      adaptiveDim: v.adaptiveDim,
      label: v.label,
      count: v.count,
    });
  }
  // 幅度大的在前，便于日志阅读
  cognitions.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.dim.localeCompare(b.dim));
  const summary = cognitions.length
    ? `最近 ${days} 天：` + cognitions.map((c) => `${c.reason} → ${c.label} ${c.delta >= 0 ? '+' : ''}${c.delta.toFixed(2)}`).join('；')
    : '';
  return { cognitions, summary, scanned: recent.length };
}

/* ---------------- 应用（写回 adaptive + 落版本 + 写日志） ---------------- */

export interface AppliedFeedback {
  /** 认知维度（neuroticism 等） */
  dim: CognitionDim;
  /** 实际写回的 Adaptive 维度（谨慎/亲密/...） */
  adaptiveDim: string;
  from: number;
  to: number;
  /** 实际生效的增量（已按天封顶与 clamp） */
  delta: number;
  reason: string;
  evidenceIds: string[];
}

export interface ApplyFeedbackResult {
  ok: boolean;
  applied: AppliedFeedback[];
  written: boolean;
  version?: number;
  summary?: string;
  skipped?: string;
  error?: string;
}

interface FeedbackState {
  day: string;
  at: number;
  personaId: string;
  appliedDims: Record<string, number>;
  version: number;
  summary: string;
}

function feedbackStateFile(store: Store): string {
  return join(store.runtimeDir, 'personality-feedback.json');
}

async function readFeedbackState(store: Store): Promise<FeedbackState | null> {
  try {
    const raw = JSON.parse(await readFile(feedbackStateFile(store), 'utf8')) as Partial<FeedbackState>;
    if (!raw || typeof raw !== 'object') return null;
    return {
      day: String(raw.day ?? ''),
      at: Number(raw.at ?? 0) || 0,
      personaId: String(raw.personaId ?? ''),
      appliedDims: (raw.appliedDims ?? {}) as Record<string, number>,
      version: Number(raw.version ?? 0) || 0,
      summary: String(raw.summary ?? ''),
    };
  } catch {
    return null;
  }
}

function clampDimValue(dim: string, value: number): number {
  const r = ADAPTIVE_RANGES[dim];
  const v = Math.round(value * 1000) / 1000;
  if (!r) return v;
  return Math.max(r[0], Math.min(r[1], v));
}

/**
 * 把认知折算成人格档微调并写回（幂等：同一天只写一次）。
 * @param opts.apply=false 只算不写（dryRun，便于 UI 预览/测试）
 */
export async function applyPersonalityFeedback(
  engine: { store: Store },
  opts: { now?: number; apply?: boolean; days?: number; minEvidence?: number } = {},
): Promise<ApplyFeedbackResult> {
  const now = opts.now ?? Date.now();
  const store = engine.store;
  const apply = opts.apply !== false;
  const today = dayKey(now);
  let personaId = '';
  try {
    personaId = await store.currentPersona();
  } catch {
    personaId = '';
  }

  const state = await readFeedbackState(store);
  if (state && state.day === today && apply) {
    return { ok: true, applied: [], written: false, version: state.version || undefined, summary: state.summary, skipped: 'already_applied_today' };
  }

  const derived = await deriveCognition(engine, { now, days: opts.days, minEvidence: opts.minEvidence });
  if (!derived.cognitions.length) {
    return { ok: true, applied: [], written: false, summary: '', skipped: 'no_cognition' };
  }

  const current = await readAdaptiveDims(store.personaRoot, personaId);
  // 按 Adaptive 维度归并（多条认知可能落到同一维度），整体再按天封顶
  const perDim = new Map<string, { delta: number; dims: Cognition[] }>();
  for (const c of derived.cognitions) {
    const prev = perDim.get(c.adaptiveDim) ?? { delta: 0, dims: [] };
    prev.delta = Math.round((prev.delta + c.delta) * 1000) / 1000;
    prev.dims.push(c);
    perDim.set(c.adaptiveDim, prev);
  }

  const applied: AppliedFeedback[] = [];
  const next = { ...current };
  // 7 天同向漂移上限：防止「每天 +0.01」把维度一路顶到 1.0（这是棘轮，不是成长）。
  let trend: Record<string, { delta: number; at: number }> = {};
  try {
    trend = JSON.parse(await readFile(join(store.runtimeDir, 'adaptive-trend.json'), 'utf8')) as Record<string, { delta: number; at: number }>;
  } catch { trend = {}; }
  const MAX_7D_DRIFT = 0.05;
  for (const [adaptiveDim, v] of perDim.entries()) {
    const capped = Math.max(-MAX_DAILY_DELTA, Math.min(MAX_DAILY_DELTA, v.delta));
    const from = Number.isFinite(Number(current[adaptiveDim])) ? Number(current[adaptiveDim]) : 0.5;
    const to = clampDimValue(adaptiveDim, from + capped);
    const actual = Math.round((to - from) * 1000) / 1000;
    if (actual === 0) continue;
    const prev = trend[adaptiveDim];
    const sameDir = prev && now - Number(prev.at ?? 0) < 7 * 86_400_000 && Math.sign(Number(prev.delta)) === Math.sign(actual);
    if (sameDir && Math.abs(Number(prev.delta)) >= MAX_7D_DRIFT) continue;
    next[adaptiveDim] = to;
    applied.push({
      dim: v.dims[0].dim,
      adaptiveDim,
      from,
      to,
      delta: actual,
      reason: v.dims.map((d) => d.reason).join('；'),
      evidenceIds: v.dims.flatMap((d) => d.evidenceIds).slice(0, 8),
    });
  }

  if (!applied.length) {
    return { ok: true, applied: [], written: false, summary: derived.summary, skipped: 'clamped_no_change' };
  }
  if (!apply) {
    return { ok: true, applied, written: false, summary: derived.summary, skipped: 'dry_run' };
  }

  // 1) 写回人格档（只动 Adaptive，不碰 Kernel）
  await store.saveAdaptive(next, personaId);
  // 2) 固化版本（可回滚；source='feedback'）
  let version: number | undefined;
  try {
    const committed = await commitAdaptiveVersion(store.personaRoot, personaId, {
      now,
      source: 'feedback',
      reason: derived.summary,
    });
    version = committed.version;
  } catch {
    // 版本失败不回滚已写入的人格档（下一轮还能再固化），但要如实反映在返回里
    version = undefined;
  }
  // 2.5) 趋势落盘：把这次变化的方向记进 runtime/adaptive-trend.json。
  // 为什么需要它：分档描述（<0.25/<0.45/<0.6/<0.8）很粗，单次 ±0.03 常常跨不过一档，
  // 于是"她变了"在 prompt 里看不出来。趋势行让"正在变得更亲近/更谨慎"直接可见，
  // 而不用为了可见性去伪造大幅改动。
  try {
    const tf = join(store.runtimeDir, 'adaptive-trend.json');
    let trend: Record<string, { delta: number; at: number }> = {};
    try {
      trend = JSON.parse(await readFile(tf, 'utf8')) as Record<string, { delta: number; at: number }>;
    } catch {
      trend = {};
    }
    for (const a of applied) {
      const prev = trend[a.adaptiveDim];
      // 7 天内同向累加（让"持续在变"比"变了一下"更明显），反向则覆盖
      const sameDir = prev && now - Number(prev.at ?? 0) < 7 * 86_400_000 && Math.sign(prev.delta) === Math.sign(a.delta);
      trend[a.adaptiveDim] = { delta: Math.round(((sameDir ? Number(prev.delta) : 0) + a.delta) * 1000) / 1000, at: now };
    }
    await mkdir(store.runtimeDir, { recursive: true });
    await writeFile(tf, JSON.stringify(trend, null, 1), 'utf8');
  } catch {
    /* 趋势只是可读性增强，写不进去不影响人格档 */
  }

  // 3) 记一条演化日志（人类可读）：{at, persona, text:'夜间认知：…'}
  try {
    await mkdir(store.runtimeDir, { recursive: true });
    await appendFile(
      join(store.runtimeDir, 'evolution-log.jsonl'),
      JSON.stringify({ at: now, persona: personaId || 'base', text: `夜间认知：${applied.map((a) => `${a.reason} → ${FEEDBACK_DIM_LABEL[a.dim]} ${a.delta >= 0 ? '+' : ''}${a.delta.toFixed(2)}`).join('；')}` }) + '\n',
      'utf8',
    );
  } catch {
    /* 日志失败不影响人格写回 */
  }
  // 4) 幂等标记（同一天不再重复叠加）
  const st: FeedbackState = {
    day: today,
    at: now,
    personaId,
    appliedDims: Object.fromEntries(applied.map((a) => [a.adaptiveDim, a.delta])),
    version: Number(version ?? 0),
    summary: derived.summary,
  };
  try {
    await mkdir(store.runtimeDir, { recursive: true });
    await writeFile(feedbackStateFile(store), JSON.stringify(st, null, 2), 'utf8');
  } catch {
    /* 幂等文件写不进去最多导致下轮重复，不静默破坏一致性 */
  }
  // 5) 审计
  try {
    await store.audit({
      at: now,
      type: 'evolve',
      scope: 'persona',
      detail: {
        action: 'personality-feedback',
        personaId,
        version: version ?? null,
        applied: applied.map((a) => ({ dim: a.adaptiveDim, from: a.from, to: a.to, delta: a.delta })),
        cognitions: derived.cognitions.map((c) => ({ dim: c.dim, delta: c.delta, count: c.count })),
        summary: derived.summary,
      },
    });
  } catch {
    /* 审计失败不影响结果 */
  }
  return { ok: true, applied, written: true, version, summary: derived.summary };
}

/** 只读：最近一次反哺的状态（UI/诊断用） */
export async function lastPersonalityFeedback(store: Store): Promise<FeedbackState | null> {
  const st = await readFeedbackState(store);
  if (!st) return null;
  return st;
}

/** 诊断：当前 adaptive 档 + 版本指针（排查「反哺到底写没写」） */
export async function personalityFeedbackSnapshot(engine: { store: Store }): Promise<{
  personaId: string;
  adaptiveFile: string;
  dims: Record<string, number>;
  index: { current: number; history: number };
  state: FeedbackState | null;
}> {
  const store = engine.store;
  let personaId = '';
  try {
    personaId = await store.currentPersona();
  } catch {
    personaId = '';
  }
  const dims = await readAdaptiveDims(store.personaRoot, personaId);
  const idx = await readAdaptiveIndex(store.personaRoot);
  return {
    personaId,
    adaptiveFile: adaptiveDimsFile(store.personaRoot, personaId),
    dims,
    index: { current: Number(idx.current ?? 0), history: Array.isArray(idx.history) ? idx.history.length : 0 },
    state: existsSync(feedbackStateFile(store)) ? await readFeedbackState(store) : null,
  };
}
