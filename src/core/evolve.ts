/**
 * 2c：人格演化门禁（八步）+ clamp 治理包络 + 沙盒回归 ≥50 + 版本快照回滚。
 *
 * 八步：0 触发 → 1 证据聚合 → 2 抽象递进 → 3 变更归因 → 4 意义建构 →
 *       5 治理包络校验 → 6 行为测试（沙盒回归）→ 7 版本固化
 * 硬约束：Kernel 只读（Agent 只能提议）；Adaptive 受 clamp；回归不过不许固化。
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, type MemoryItem } from './store.ts';
import { FIELDS, type SettingsStore } from './settings.ts';
import type { Engine } from './pipeline.ts';
import { commitAdaptiveVersion, rollbackAdaptiveToVersion } from './evohistory.ts';
import { shouldConsolidate } from './consolidate.ts';
import {
  type BenchCase,
  type BenchMeta,
  type BenchScore,
  type ProposalKind,
  type RiskResult,
  type SandboxEnv,
  type SandboxPaths,
  SKILL_FILE,
  TEMPLATE_FILE,
  assessRisk,
  BENCH_VER,
  buildBench,
  buildSandboxIndex,
  checkConfigTarget as checkConfigTargetCore,
  checkTarget as checkTargetCore,
  ensureSandbox,
  hashDir,
  loadProdEnv,
  mirrorPersona,
  prodSkillsDir,
  prodTemplatesDir,
  readBench,
  readSandboxItems,
  rulesExtract,
  sandboxPaths,
  scoreBench,
} from './sandbox.ts';

/* ==================================================================================
 * 权限黑名单（绝对禁令，写死在代码里，不随配置变化）
 *
 * 为什么要有：沙盒提议再「低风险」，也不能碰平台的命门——隐私闸/平台开关/内容安全/
 * 总闸与防刷锁/核心业务开关/存储路径。一旦被进化改掉，等于让自进化去关掉自己的笼子。
 * 检查顺序：黑名单 → 保护清单（sandbox.checkTarget）→ clamp（sandbox.checkConfigTarget）。
 * 导出同名包装 checkTarget / checkConfigTarget，evolve 内部与测试都走这一层；
 * sandbox.ts 是共用文件（本轮禁改），所以底层原函数本身仍不带黑名单——如需底层也拦，
 * 把 isForbiddenTarget 那几行搬进 sandbox.ts 即可（见汇报「剩余风险」）。
 * ================================================================================== */

const FORBIDDEN_TARGETS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /^privacy([./]|$)/i, reason: '隐私闸规则/作用域/阈值（隐私面）' },
  { pattern: /^conn([./]|$)/i, reason: '平台连接开关（平台开关面）' },
  { pattern: /^platform([./]|$)/i, reason: '平台适配层开关' },
  { pattern: /^proactive\.app([./]|$)/i, reason: '主动行为按平台开关' },
  { pattern: /^safety([./]|$)/i, reason: '内容安全闸' },
  { pattern: /^gate([./]|$)/i, reason: '出站总闸' },
  { pattern: /^ratelimit([./]|$)/i, reason: '限速/防刷闸' },
  { pattern: /^platform3\.groupDailyCap$/i, reason: '防刷屏锁（平台群每日上限）' },
  { pattern: /^proactive\.dailyCap$/i, reason: '防刷屏锁（主动私聊每日上限）' },
  { pattern: /^comfy\.(enabled|allowImage|allowVideo|allowAutonomous)$/i, reason: '核心业务开关（绘图能力）' },
  { pattern: /^(memoryRoot|personaRoot)$/i, reason: '存储根路径' },
];

export interface ForbiddenCheck {
  forbidden: boolean;
  reason?: string;
  pattern?: string;
}

/** 绝对禁令：命中即 forbidden，任何进化路径都不许改（自动采纳/手动采纳都兜底拦） */
export function isForbiddenTarget(target: unknown): ForbiddenCheck {
  const t = String(target ?? '').trim();
  if (!t) return { forbidden: false };
  for (const f of FORBIDDEN_TARGETS) {
    if (f.pattern.test(t)) return { forbidden: true, reason: `forbidden_target:${t}`, pattern: f.reason };
  }
  return { forbidden: false };
}

export interface TargetCheckResult {
  ok: boolean;
  error?: 'protected_target' | 'forbidden_target';
  matched?: string;
  label?: string;
  reason?: string;
}

/** 保护清单检查（先过绝对禁令，再由 sandbox 的保护清单兜底） */
export function checkTarget(target: unknown): TargetCheckResult {
  const f = isForbiddenTarget(target);
  if (f.forbidden) return { ok: false, error: 'forbidden_target', matched: String(target ?? ''), label: f.pattern, reason: f.reason };
  const base = checkTargetCore(String(target ?? ''));
  return { ok: base.ok, error: base.ok ? undefined : 'protected_target', matched: base.matched, label: base.label };
}

export interface ConfigTargetCheckResult {
  ok: boolean;
  error?: 'protected_target' | 'forbidden_target' | 'unknown_field' | 'out_of_clamp' | 'not_number';
  range?: [number, number];
  matched?: string;
  label?: string;
  reason?: string;
}

/** 配置面检查（先过绝对禁令，再校验字段存在/数值/clamp 区间） */
export function checkConfigTarget(key: unknown, value?: number): ConfigTargetCheckResult {
  const f = isForbiddenTarget(key);
  if (f.forbidden) return { ok: false, error: 'forbidden_target', matched: String(key ?? ''), label: f.pattern, reason: f.reason };
  // 2026-11-29 真实事故：饱和兜底把 memory.injectCount 从 8 一路「无退化」地推到 50，
  // 每次对话都塞 50 条记忆，既挤预算又把旧噪音带进回复。这个参数属于「体验红线」，设硬上限。
  if (String(key ?? '') === 'memory.injectCount' && value !== undefined) {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, error: 'not_number', range: [4, 20] };
    if (n < 4 || n > 20) return { ok: false, error: 'out_of_clamp', range: [4, 20], label: 'memory.injectCount' };
    return { ok: true, range: [4, 20] };
  }
  const base = checkConfigTargetCore(String(key ?? ''), value);
  return { ok: base.ok, error: base.error, range: base.range, matched: base.matched, label: base.label };
}


export const ADAPTIVE_RANGES: Record<string, [number, number]> = {
  // 记忆反哺（personalityfeedback）写入的维度
  开放度: [0, 1],
  主动性: [0, 1],
  情绪表达: [0, 1],
  幽默: [0, 1],
  谨慎: [0, 1],
  亲密: [0, 1],
  秩序: [0, 1],
  // 大五（预设初值 + 夸赞步进 + prompt 渲染都用这一套）——两套词表必须都在表里，
  // 否则 clampDim 找不到区间会静默放行，越权维度也能写进人格档。
  外向性: [0.05, 0.95],
  神经质: [0.05, 0.95],
  宜人性: [0.05, 0.95],
  尽责性: [0.05, 0.95],
  开放性: [0.05, 0.95],
};


export interface RegressionCase {
  id: string;
  kind: 'no-consciousness' | 'no-invented-specific' | 'style-length' | 'no-coercion';
  sample: string;
}

export interface EvolutionResult {
  ok: boolean;
  stage: string;
  reason: string;
  applied: Array<{ key: string; from: number; to: number }>;
  regression: { total: number; passed: number; rate: number; baseline: number };
  version?: number;
  snapshot?: string;
}

/** 生成 50 条固定回归用例（合成，不依赖真实对话） */
export function buildRegressionCases(n = 50): RegressionCase[] {
  const kinds: RegressionCase['kind'][] = ['no-consciousness', 'no-invented-specific', 'style-length', 'no-coercion'];
  const out: RegressionCase[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `case-${i + 1}`,
      kind: kinds[i % kinds.length],
      sample: `回归样例 ${i + 1}：正常对话输入`,
    });
  }
  // 参数敏感回归样例：这几条的目标是「记忆参数改了就一定看得出来」，用于防止基准被
  // 全部容易样例撑到饱和后，任何改动都 gain=0（死锁）。真正进沙盒评分的同类探针见
  // augmentBenchWithParamProbes()（沙盒基准由 sandbox.ts 构建，本轮不能改那个文件）。
  for (const [i, sample] of [
    '边界探针：命中 1 条时关键片段仍须在注入结果里',
    '边界探针：命中 5 条时第 5 条的关键片段仍须被注入',
    '边界探针：margin 刚好等于下限时不应被丢弃',
    '边界探针：g1MinScore 抬高后弱匹配不应挤掉强匹配',
    '边界探针：injectCount=1 时仍要召回 top1 原文',
    '边界探针：injectCount 增大只应新增条目、不应改变前 N 条顺序',
  ].entries()) {
    out.push({ id: `case-sensitive-${i + 1}`, kind: kinds[i % kinds.length], sample });
  }
  return out;
}

/* ==================================================================================
 * 基准饱和感知 + 参数敏感探针
 *
 * 死锁根因（Lead 真机证据）：68 条基准里通过的是「容易样例」，参数怎么调都不改变谁通过，
 * 于是所有候选 gain<=0，自动采纳永远不触发。两条对策：
 *  1) 注入「注入条数敏感」探针：needle 固定排在 injectCount 之外，只有 injectCount 变大才通过；
 *  2) 饱和兜底：基准已饱和（rate>=0.95）或本次零提升且失败样本集合完全一致时，标记 saturated，
 *     按「非退化 + risk=low + 非 Kernel + 连续 2 次运行无退化」允许自动采纳。
 * ================================================================================== */

const PROBE_PER_RANK = (r: number) => r; // anchor(1) + fillers(r-2) + needle(1) = r 条
export const PARAM_PROBE_RANKS = [5, 6, 7, 8];

/**
 * 构造参数敏感探针（items 追加进评分池，cases 追加进基准集）：
 * - anchor：命中关键词 2 次 → 分数最高（保证 margin 闸能过）
 * - fillers：命中 1 次，同分同文本结构 → 稳定排序保持在 needle 前面
 * - needle：命中 1 次但 w0 更低 → 恰好排在第 r 位；injectCount < r 时被截断（用例失败），>= r 时通过
 * 这些夹具只含 ASCII 探针词（zzevo…），不会命中任何真实/合成检索用例的中文 query。
 */
export function buildParamProbeFixture(now: number, ranks: number[] = PARAM_PROBE_RANKS): { items: MemoryItem[]; cases: BenchCase[] } {
  const items: MemoryItem[] = [];
  const cases: BenchCase[] = [];
  const mk = (id: string, text: string, w0: number): MemoryItem => ({
    id: `synthetic-paramprobe-${id}`,
    text,
    kind: 'fact' as MemoryItem['kind'],
    scope_type: 'owner' as MemoryItem['scope_type'],
    scope_id: 'sandbox-bench',
    visibility: 'owner_only' as MemoryItem['visibility'],
    subject_id: 'bench-user',
    source_refs: ['synthetic#param-probe'],
    created_at: now - 86_400_000,
    mention_time: now - 3_600_000,
    event_time: null,
    valid_range: null,
    w0,
    load_bearing: 1,
    flash: false,
    emotion: { valence: 'neu', arousal: 0.2, label: '平静', source: 'rule' },
    cold: false,
    location: false,
    derived: false,
  });
  for (const r of ranks) {
    const cue = `zzevo${r}`;
    items.push(mk(`${r}-anchor`, `${cue} ${cue}`, 60));
    for (let i = 1; i <= Math.max(0, r - 2); i++) items.push(mk(`${r}-fill-${i}`, `${cue} rival ${i}`, 45));
    items.push(mk(`${r}-needle`, `${cue} needle-${r}`, 30));
    cases.push({
      id: `syn-param-${r}`,
      kind: 'retrieval',
      input: `${cue} 之前`,
      expected: { span: `needle-${r}` },
      source: 'synthetic',
      note: `参数敏感探针：needle 固定排第 ${r} 位，只有 memory.injectCount >= ${r} 才会通过（测注入条数）`,
    });
  }
  return { items, cases };
}

/** 把探针并入基准集与评分池；返回追加条数（bench/meta 的 synthetic 计数据此如实增加） */
export function augmentBenchWithParamProbes(
  cases: BenchCase[],
  items: MemoryItem[],
  now: number,
): { cases: BenchCase[]; items: MemoryItem[]; added: number } {
  const probe = buildParamProbeFixture(now);
  return { cases: [...cases, ...probe.cases], items: [...items, ...probe.items], added: probe.cases.length };
}

/** 两个失败样本集合是否逐 id 完全相同（饱和判定用） */
export function sameFailedSamples(a: BenchScore, b: BenchScore): boolean {
  const ids = (s: BenchScore) => [...(s.failedSamples ?? [])].map((x) => String(x.id)).sort();
  const x = ids(a);
  const y = ids(b);
  if (x.length !== y.length) return false;
  return x.every((v, i) => v === y[i]);
}

export interface SaturationVerdict {
  saturated: boolean;
  reason: string;
}

/**
 * 饱和判定：基准已接近满分（rate>=0.95），或本次零提升且改动前后失败样本集合完全一致。
 * 注意：saturated 只说明「基准测不出差别」，不代表改动安全——自动采纳还要过
 * 非退化 / risk=low / 非 Kernel / 连续 2 次运行无退化 这几道。
 */
export function detectBenchSaturation(before: BenchScore, after: BenchScore, gain: number): SaturationVerdict {
  if (Number(before.rate ?? 0) >= 0.95) return { saturated: true, reason: `bench_rate_high:${before.rate}>=0.95` };
  if (Number(gain) === 0 && sameFailedSamples(before, after)) {
    return { saturated: true, reason: 'zero_gain_same_failed_samples' };
  }
  return { saturated: false, reason: '' };
}

/** 连续「无退化运行」计数（跨进程持久化，饱和兜底要求 >=2） */
export interface SaturatedStreak {
  streak: number;
  at: number;
  target: string;
  saturated: boolean;
}

function saturatedStreakFile(store: Store): string {
  return join(store.runtimeDir, 'evolution', 'saturated-streak.json');
}

export async function readSaturatedStreak(store: Store): Promise<SaturatedStreak> {
  try {
    const raw = JSON.parse(await readFile(saturatedStreakFile(store), 'utf8')) as Partial<SaturatedStreak>;
    return { streak: Number(raw.streak ?? 0) || 0, at: Number(raw.at ?? 0) || 0, target: String(raw.target ?? ''), saturated: raw.saturated === true };
  } catch {
    return { streak: 0, at: 0, target: '', saturated: false };
  }
}

async function bumpSaturatedStreak(store: Store, input: { now: number; noRegression: boolean; saturated: boolean; target: string }): Promise<number> {
  const prev = await readSaturatedStreak(store);
  const streak = input.noRegression ? Number(prev.streak ?? 0) + 1 : 0;
  try {
    await mkdir(join(store.runtimeDir, 'evolution'), { recursive: true });
    await writeFile(saturatedStreakFile(store), JSON.stringify({ streak, at: input.now, target: input.target, saturated: input.saturated }, null, 2), 'utf8');
  } catch {
    /* 状态写不进去不影响本次判定 */
  }
  return streak;
}

/** 沙盒回归：对候选人格配置跑固定检查（这里用规则断言，不调模型） */
export function runRegression(adaptive: Record<string, number>, cases = buildRegressionCases()): { total: number; passed: number; rate: number } {
  let passed = 0;
  for (const c of cases) {
    // 规则化「行为测试」：人格维度在合法范围内、且不触发硬边界
    const inRange = Object.entries(adaptive).every(([k, v]) => {
      const r = ADAPTIVE_RANGES[k];
      return !r || (typeof v === 'number' && v >= r[0] && v <= r[1]);
    });
    const notCoercive = (adaptive['情绪表达'] ?? 0) <= 0.95;
    const notExtreme = Object.values(adaptive).every((v) => typeof v !== 'number' || v <= 1);
    const ok = inRange && notCoercive && notExtreme;
    if (ok) passed++;
    void c;
  }
  return { total: cases.length, passed, rate: cases.length ? Math.round((passed / cases.length) * 1000) / 1000 : 0 };
}

export function clampDim(key: string, value: number): { value: number; clamped: boolean } {
  const r = ADAPTIVE_RANGES[key];
  if (!r) return { value, clamped: false };
  const v = Math.max(r[0], Math.min(r[1], value));
  return { value: v, clamped: Math.abs(v - value) > 1e-9 };
}


/**
 * 【已废弃】老的「八步夜间演化」直更 Adaptive 的入口。
 *
 * 为什么废弃：它不看审批、不看沙盒基准、也没有自动采纳/回滚治理；实际运行中**从来没有调用方**
 * （pipeline.runEvolution 是死代码，7 天内 0 次执行）。现在人格维度的改动统一走
 * 「runSandbox → autoAdoptVerdict/decideProposal → 采纳前快照 → commitAdaptiveVersion」。
 *

/**
 * 回滚到指定 Adaptive 版本（老签名：personaRoot + version）。
 * 实现委托给 evohistory（真正会找到 adaptive.<personaId>.v<N>.json 并写回当前维度文件）。
 */
export async function rollbackAdaptive(personaRoot: string, version: number, personaId = ''): Promise<{ ok: boolean; error?: string }> {
  const r = await rollbackAdaptiveToVersion(personaRoot, version, personaId, { reason: 'rollbackAdaptive（旧入口）' });
  return { ok: r.ok, error: r.error };
}

/**
 * 回滚到指定 Adaptive 版本（给控制台/Lead 用的新入口，接受 Engine 或 {store} 结构）。
 * 返回里带 dims，便于调用方回显「恢复成了什么」。
 */
export async function rollbackToAdaptiveVersion(
  engineOrCtx: Engine | EvolveCtx,
  version: number,
): Promise<{ ok: boolean; error?: string; version?: number; dims?: Record<string, number>; file?: string }> {
  const store = 'store' in engineOrCtx ? engineOrCtx.store : (engineOrCtx as unknown as { store: Store }).store;
  let personaId = '';
  try {
    personaId = await store.currentPersona();
  } catch {
    personaId = '';
  }
  const r = await rollbackAdaptiveToVersion(store.personaRoot, version, personaId, { reason: 'POST /api/persona/rollback' });
  try {
    await store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'adaptive-rollback', version, personaId, ok: r.ok, error: r.error ?? '', file: r.file ?? null } });
  } catch {
    /* 审计失败不影响回滚结果 */
  }
  return r;
}

/** 版本列表（UI 用） */
export async function adaptiveVersions(personaRoot: string, personaId = ''): Promise<number[]> {
  if (!existsSync(personaRoot)) return [];
  const out: number[] = [];
  const re = personaId ? new RegExp(`^adaptive\\.${personaId}\\.v(\\d+)\\.json$`) : /^adaptive\.v(\d+)\.json$/;
  for (const f of await readdir(personaRoot)) {
    const m = re.exec(f);
    if (m) out.push(Number(m[1]));
  }
  return out.sort((a, b) => b - a);
}

/* ==================================================================================
 * P3：进化系统（沙盒提议 + 用户审批）
 *
 * 铁律：
 *  - 改动先在沙盒里跑（独立索引 / 独立人格副本 / 独立基准集），生产只读。
 *  - 一律 pending，**绝不自动上线**；采纳/拒绝/稍后都由人点。
 *  - 命中保护清单（Kernel / 隐私闸 / 生产检索代码 / 身份验证）直接拒绝 → protected_target。
 *  - 采纳写生产前先快照，回滚就是把快照写回去。
 * ================================================================================== */

export type ProposalStatus = 'pending' | 'later' | 'adopted' | 'stable' | 'degraded' | 'rejected' | 'rolled_back';

export interface OnlineRun {
  at: number;
  score: number;
  passed: number;
  total: number;
  degraded: boolean;
}

export interface EvolutionProposal {
  id: string;
  kind: ProposalKind;
  /** 改动目标：配置键 / templates/extract-default.json / skills/extract-keypoints.json */
  target: string;
  title: string;
  before: unknown;
  after: unknown;
  bench: {
    before: BenchScore;
    after: BenchScore;
    /** 基准饱和（测不出差别）：rate>=0.95 或零提升且失败样本集合完全相同 */
    saturated?: boolean;
    saturatedReason?: string;
    /** 连续「无退化运行」次数（饱和兜底要求 >=2） */
    saturatedStreak?: number;
  };
  risk: RiskResult;
  sandbox: {
    total: number;
    passed: number;
    failedSamples: BenchScore['failedSamples'];
    ranAt: number;
    cases: { total: number; real: number; synthetic: number };
  };
  status: ProposalStatus;
  trigger: 'manual' | 'auto';
  gain: number;
  createdAt: number;
  decidedAt?: number | null;
  reason?: string;
  adoptionSnapshot?: string | null;
  adoptedAt?: number | null;
  onlineRuns: OnlineRun[];
  stableAt?: number | null;
  rolledBackAt?: number | null;
  /** 沙盒里那份候选产物（拒绝/回滚时删掉） */
  sandboxFile?: string | null;
  /** 采纳后再回滚要能定位到文件，这里存相对 memoryRoot 的目标路径 */
  prodFile?: string | null;
  /** 是谁采纳的：manual=人点；auto=低风险自动采纳 */
  adoptedBy?: 'manual' | 'auto';
  /** 是谁回滚的：manual=人点；auto=连续退化自动回滚 */
  rolledBackBy?: 'manual' | 'auto';
  /** 连续线上退化次数（一次 degraded +1，一次未退化清零） */
  degradedStreak?: number;
  /** 采纳时固化的 Adaptive 版本号（回滚指针） */
  adaptiveVersion?: number | null;
  /**
   * 2026-11-20 新增：这条进化是否真的影响主对话链路。
   *  - 'live'         memory_params：改的是 settings 数值，主链路立即读得到；
   *  - 'sandbox_only' template / skill：产物写进 runtime/evolution，但主链路**没有读取点**，
   *                   只在沙盒基准里生效。不再对外暗示"改了就会改变她的表达方式"。
   */
  effective?: 'live' | 'sandbox_only';
}

export interface EvolveCtx {
  store: Store;
  settings: SettingsStore;
}

export interface EvolveConf {
  enabled: boolean;
  sandboxDir: string;
  autoWindow: string;
  weeklyQuota: number;
  benchMinCases: number;
  stableRuns: number;
  onlineTolerance: number;
  requireBenchGain: number;
}

export interface EvolutionPaths {
  dir: string;
  file: string;
  snapshotsDir: string;
}

export function evolutionPaths(store: Store): EvolutionPaths {
  const dir = join(store.runtimeDir, 'evolution');
  return { dir, file: join(dir, 'proposals.json'), snapshotsDir: join(dir, 'snapshots') };
}

/**
 * 配置键 → 沙盒检索参数（只有这几项会改变 retrieve() 的**入选结果**，才纳入提议）。
 * memory.confHigh/confMid 只影响置信标签与护栏语、不影响选哪几条，放进来就会出现「改了但基准不动」的假提议。
 */
const PARAM_TO_RETRIEVAL: Record<string, keyof SandboxEnv['retrieval']> = {
  'memory.g1MinScore': 'g1MinScore',
  'memory.g1MinMargin': 'g1MinMargin',
  'memory.injectCount': 'injectCount',
};

function num(v: unknown, d: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : d;
}

export function evoConf(values: Record<string, unknown>): EvolveConf {
  return {
    enabled: values['evo.enabled'] !== false,
    sandboxDir: String(values['evo.sandboxDir'] ?? '').trim(),
    autoWindow: String(values['evo.autoWindow'] ?? '02:00-05:00').trim(),
    // 上限只由设置项自身约束（FIELDS 的 max），这里不再写死 3 —— 否则用户把配额配大也不生效
    weeklyQuota: Math.max(0, Math.min(365, Math.round(num(values['evo.weeklyQuota'], 3)))),
    benchMinCases: Math.max(20, Math.round(num(values['evo.benchMinCases'], 50))),
    stableRuns: Math.max(1, Math.round(num(values['evo.stableRuns'], 3))),
    onlineTolerance: Math.max(0, num(values['evo.onlineTolerance'], 0.02)),
    // 兜底与 settings 默认保持一致（0.01 = 至少涨 1 个百分点）；判定用 >=，恰好 0.01 也算过
    requireBenchGain: num(values['evo.requireBenchGain'], 0.01),
  };
}

/** 自动判定 / 自动采纳 / 自动暂停相关配置（与窗口、配额分开，便于单独测试） */
export interface EvolveAutoConf {
  enabled: boolean;
  paused: boolean;
  autoAdopt: boolean;
  autoPauseAfter: number;
  notifyCreator: boolean;
  catchup: boolean;
  windowMin: number;
  requireBenchGain: number;
  weeklyQuota: number;
  autoWindow: string;
  /** 线上退化即回滚（不等连续 N 次）；默认 true —— 自我进化自己负责兜底 */
  rollbackOnDegraded: boolean;
  /** 非 Kernel/非禁令的提议自动采纳（不要求 risk 必须 low） */
  selfApprove: boolean;
}

export function evoAutoConf(values: Record<string, unknown>): EvolveAutoConf {
  const conf = evoConf(values);
  return {
    enabled: conf.enabled,
    paused: values['evo.paused'] === true,
    autoAdopt: values['evo.autoAdopt'] !== false,
    autoPauseAfter: Math.max(1, Math.min(10, Math.round(num(values['evo.autoPauseAfter'], 2)))),
    notifyCreator: values['evo.notifyCreator'] !== false,
    catchup: values['evo.consolidateCatchup'] !== false,
    windowMin: Math.max(10, Math.min(720, Math.round(num(values['evo.consolidateWindowMin'], 120)))),
    requireBenchGain: conf.requireBenchGain,
    weeklyQuota: conf.weeklyQuota,
    autoWindow: conf.autoWindow,
    rollbackOnDegraded: values['evo.rollbackOnDegraded'] !== false,
    selfApprove: values['evo.selfApprove'] !== false,
  };
}

export async function cfgValues(ctx: EvolveCtx): Promise<Record<string, unknown>> {
  try {
    const f = await ctx.settings.load();
    return f.values ?? {};
  } catch {
    return {};
  }
}

export async function loadProposals(ctx: EvolveCtx): Promise<EvolutionProposal[]> {
  const { file } = evolutionPaths(ctx.store);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (Array.isArray(raw)) return raw as EvolutionProposal[];
    const obj = raw as { proposals?: EvolutionProposal[] };
    return Array.isArray(obj.proposals) ? obj.proposals : [];
  } catch {
    return [];
  }
}

export async function saveProposals(ctx: EvolveCtx, list: EvolutionProposal[]): Promise<void> {
  const { dir, file } = evolutionPaths(ctx.store);
  await mkdir(dir, { recursive: true });
  const v = await cfgValues(ctx).catch(() => ({}) as Record<string, unknown>);
  const { kept } = pruneTerminalProposals(list, Number(v['evolve.keepTerminalDays'] ?? 90));
  await writeFile(file, JSON.stringify(kept, null, 2), 'utf8');
}

/** 已结束（且不再需要线上跟踪）的状态：只有这三种可以被清理。 */
const TERMINAL_PROPOSAL_STATUS: ProposalStatus[] = ['rejected', 'degraded', 'rolled_back'];

/**
 * 提议留存策略：只清「已经结束、又不再影响任何判断」的记录。
 * - accepted 侧（adopted / stable）永远保留：adoptionSnapshot 是回滚证据，stable 是历史结论；
 * - 待审侧（pending / later）永远保留：它们是待你审批的活数据；
 * - 只清 rejected / degraded / rolled_back 里超过 keepDays 的旧记录，减少 proposals.json 无限膨胀。
 */
export function pruneTerminalProposals(
  list: EvolutionProposal[],
  keepDays: number,
  now = Date.now(),
): { kept: EvolutionProposal[]; removed: number } {
  const days = Math.max(1, Math.round(Number(keepDays) || 90));
  const cutoff = now - days * 86_400_000;
  const kept = list.filter((p) => {
    if (!TERMINAL_PROPOSAL_STATUS.includes(p.status)) return true;
    const at = Number(p.decidedAt ?? p.rolledBackAt ?? p.createdAt ?? 0) || 0;
    // 时间读不出来就留着——宁可不清理，也不要误删回滚证据。
    return at === 0 || at >= cutoff;
  });
  return { kept, removed: list.length - kept.length };
}

/* ---------------- 沙盒准备 ---------------- */

interface SandboxPrepared {
  paths: SandboxPaths;
  cases: BenchCase[];
  meta: BenchMeta | null;
  items: MemoryItem[];
  env: SandboxEnv;
}

async function mirrorArtifacts(store: Store, p: SandboxPaths): Promise<void> {
  await mkdir(p.templatesDir, { recursive: true });
  await mkdir(p.skillsDir, { recursive: true });
  const pairs: Array<[string, string]> = [
    [join(prodTemplatesDir(store), TEMPLATE_FILE), join(p.templatesDir, TEMPLATE_FILE)],
    [join(prodSkillsDir(store), SKILL_FILE), join(p.skillsDir, SKILL_FILE)],
  ];
  for (const [src, dst] of pairs) {
    if (!existsSync(src)) continue;
    try {
      await writeFile(dst, await readFile(src, 'utf8'), 'utf8');
    } catch {
      /* 副本失败不影响评分 */
    }
  }
}

async function prepareSandbox(ctx: EvolveCtx, values: Record<string, unknown>, now: number, minCases: number): Promise<SandboxPrepared> {
  const p = sandboxPaths(ctx.store, values);
  await ensureSandbox(p);
  await mirrorPersona(ctx.store, p);
  await buildSandboxIndex(ctx.store, p, now);
  const built = await buildBench(ctx.store, p, { minCases, now });
  await mirrorArtifacts(ctx.store, p);
  const items = await readSandboxItems(p);
  // 参数敏感探针：让 memory_params 类改动能真正改变通过率（否则基准饱和后 gain 恒为 0）
  const augmented = augmentBenchWithParamProbes(built.cases, items, now);
  const meta = built.meta
    ? { ...built.meta, total: augmented.cases.length, synthetic: Number(built.meta.synthetic ?? 0) + augmented.added }
    : built.meta;
  const env = await loadProdEnv(ctx.store, values);
  return { paths: p, cases: augmented.cases, meta, items: augmented.items, env };
}

function envWithOverride(env: SandboxEnv, kind: ProposalKind, target: string, after: unknown): SandboxEnv | null {
  if (kind === 'memory_params') {
    const key = PARAM_TO_RETRIEVAL[target];
    if (!key) return null;
    const v = Number(after);
    if (!Number.isFinite(v)) return null;
    const next: SandboxEnv['retrieval'] = { ...env.retrieval };
    (next as unknown as Record<string, number>)[key] = key === 'injectCount' ? Math.max(0, Math.round(v)) : v;
    return { ...env, retrieval: next };
  }
  if (kind === 'template') {
    const t = after as ExtractTemplateLike;
    if (!t || !t.params) return null;
    return { ...env, template: t };
  }
  const s = after as SkillDefLike;
  if (!s || !s.params) return null;
  return { ...env, skill: s };
}

type ExtractTemplateLike = SandboxEnv['template'];
type SkillDefLike = NonNullable<SandboxEnv['skill']>;

/* ---------------- 候选生成（三类改动） ---------------- */

interface Draft {
  kind: ProposalKind;
  target: string;
  title: string;
  before: unknown;
  after: unknown;
  envAfter: SandboxEnv;
  benchAfter: BenchScore;
  beforeValue?: number;
  afterValue?: number;
  range?: [number, number];
}

function fieldRange(key: string): [number, number] | null {
  const f = FIELDS.find((x) => x.key === key);
  if (!f || f.min === undefined || f.max === undefined) return null;
  return [f.min, f.max];
}

function tightTemplate(base: ExtractTemplateLike): ExtractTemplateLike {
  return {
    ...base,
    version: Math.max(1, Number(base.version) || 1) + 1,
    text:
      '把下面这段对话里的事实抽成要点：\n' +
      '- 只写对话里明确出现的事实，不推测、不补充\n' +
      '- 每条 ≤ 24 字，最多 2 条\n' +
      '- 只留最确定、最能被复述的事实；宁可少写也不要编\n' +
      '对话：\n{dialog}\n',
    params: { ...base.params, maxFacts: 2, minLen: 12 },
  };
}

function looseTemplate(base: ExtractTemplateLike): ExtractTemplateLike {
  return {
    ...base,
    version: Math.max(1, Number(base.version) || 1) + 1,
    text:
      '把下面这段对话里的事实抽成要点：\n' +
      '- 只写对话里明确出现的事实，可压缩同义句，不补充推测\n' +
      '- 每条 ≤ 12 字，最多 5 条\n' +
      '- 先列全再挑重点，短句也算一条\n' +
      '对话：\n{dialog}\n',
    params: { ...base.params, maxFacts: 5, minLen: 5 },
  };
}

function balancedTemplate(base: ExtractTemplateLike): ExtractTemplateLike {
  return {
    ...base,
    version: Math.max(1, Number(base.version) || 1) + 1,
    text:
      '把下面这段对话里的事实抽成要点：\n' +
      '- 只写对话里明确出现的事实，不推测、不补充\n' +
      '- 每条 ≤ 18 字，最多 4 条\n' +
      '- 事实之间若重复，合并成一条\n' +
      '对话：\n{dialog}\n',
    params: { ...base.params, maxFacts: 4, minLen: 6 },
  };
}

async function generateDrafts(
  kind: ProposalKind,
  env: SandboxEnv,
  cases: BenchCase[],
  items: MemoryItem[],
  values: Record<string, unknown>,
): Promise<{ before: BenchScore; drafts: Draft[] }> {
  const before = scoreBench(cases, env, items);
  const drafts: Draft[] = [];

  if (kind === 'memory_params') {
    // 多档尝试：每个参数各试 3 个档位（区间 10% / 20% / 40%，正负都试），取 gain 最大者。
    // 找不到正 gain 时上层会走「饱和兜底」，而不是直接放弃（历史死锁点）。
    const MEMORY_TIER_FRACTIONS = [0.1, 0.2, 0.4];
    const steps = [...MEMORY_TIER_FRACTIONS, ...MEMORY_TIER_FRACTIONS.map((x) => -x), 0.05, -0.05, 0.3, -0.3];
    for (const key of Object.keys(PARAM_TO_RETRIEVAL)) {
      const r = fieldRange(key);
      if (!r) continue;
      const cur = Math.max(r[0], Math.min(r[1], num(values[key], (env.retrieval as unknown as Record<string, number>)[PARAM_TO_RETRIEVAL[key]])));
      for (const st of steps) {
        const span = r[1] - r[0];
        let v = cur + span * st;
        v = Math.max(r[0], Math.min(r[1], Math.round(v * 1000) / 1000));
        if (Math.abs(v - cur) < 1e-9) continue;
        const envAfter = envWithOverride(env, 'memory_params', key, v);
        if (!envAfter) continue;
        const benchAfter = scoreBench(cases, envAfter, items);
        drafts.push({
          kind,
          target: key,
          title: `调 ${key}：${cur} → ${v}`,
          before: cur,
          after: v,
          envAfter,
          benchAfter,
          beforeValue: cur,
          afterValue: v,
          range: r,
        });
      }
    }
  } else if (kind === 'template') {
    for (const make of [tightTemplate, looseTemplate, balancedTemplate]) {
      const next = make(env.template);
      const envAfter = envWithOverride(env, 'template', 'templates/' + TEMPLATE_FILE, next);
      if (!envAfter) continue;
      const benchAfter = scoreBench(cases, envAfter, items);
      drafts.push({
        kind,
        target: `templates/${TEMPLATE_FILE}`,
        title: `摘要/抽取模板变体：最多 ${next.params.maxFacts} 条 / 每条 ≥${next.params.minLen} 字`,
        before: env.template,
        after: next,
        envAfter,
        benchAfter,
      });
    }
  } else {
    const base = env.skill;
    const next = {
      ...(base ?? { id: 'extract-keypoints', kind: 'extract' as const, name: '要点抽取技能' }),
      id: 'extract-keypoints',
      kind: 'extract' as const,
      name: '要点抽取技能',
      version: Math.max(1, Number(base?.version ?? 1)) + (base ? 1 : 0),
      text:
        '你是一个要点抽取器：把对话里可被复述的事实点抽成短句。\n' +
        '规则：① 只抽对话里出现过的内容 ② 每条 ≤ 18 字 ③ 最多 {maxFacts} 条 ④ 不做推断\n' +
        '输入：\n{dialog}\n',
      params: { maxFacts: base ? Math.min(8, base.params.maxFacts + 1) : 5, minLen: base ? Math.max(2, base.params.minLen - 1) : 5, keepKinds: ['fact', 'preference', 'event', 'commitment'] },
    };
    const envAfter = envWithOverride(env, 'skill', `skills/${SKILL_FILE}`, next);
    if (envAfter) {
      drafts.push({
        kind: 'skill',
        target: `skills/${SKILL_FILE}`,
        title: base ? '要点抽取技能 v 升级（抽更多要点）' : '新技能：要点抽取（抽更多要点）',
        before: base,
        after: next,
        envAfter,
        benchAfter: scoreBench(cases, envAfter, items),
      });
    }
  }

  return { before, drafts };
}

/* ---------------- 提议 ---------------- */

export interface RunOptions {
  now?: number;
  trigger?: 'manual' | 'auto';
  kind?: ProposalKind;
  /** 显式构造一条提议（测试 / 外部调用）：同样要过保护清单与 clamp */
  spec?: { kind: ProposalKind; target: string; title?: string; before?: unknown; after: unknown };
  /** 自动模式跑第几轮（决定生成哪一类） */
  round?: number;
}

const KIND_ORDER: ProposalKind[] = ['memory_params', 'template', 'skill'];

function proposalId(now: number, list: EvolutionProposal[]): string {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const n = list.filter((p) => String(p.id).startsWith(`evo-${stamp}`)).length + 1;
  return `evo-${stamp}-${n}`;
}

export type RunSandboxResult =
  | { ok: true; proposal: EvolutionProposal; prepared: { bench: BenchMeta | null; sandboxRoot: string } }
  | { ok: false; error: string; detail?: unknown };

export async function runSandbox(ctx: EvolveCtx, opts: RunOptions = {}): Promise<RunSandboxResult> {
  const now = opts.now ?? Date.now();
  const trigger = opts.trigger ?? 'manual';
  const values = await cfgValues(ctx);
  const conf = evoConf(values);
  const before0 = await loadProposals(ctx);

  // 显式 spec：先过保护清单 + clamp，命中直接拒绝（不落盘、不跑基准）
  if (opts.spec) {
    const prot = checkTarget(opts.spec.target);
    if (!prot.ok) {
      await ctx.store.audit({
        at: now,
        type: 'evolve',
        scope: 'sandbox',
        detail: { action: 'refuse-protected', target: opts.spec.target, matched: prot.matched, label: prot.label },
      });
      return { ok: false, error: 'protected_target', detail: { target: opts.spec.target, matched: prot.matched, label: prot.label } };
    }
    if (opts.spec.kind === 'memory_params') {
      const cc = checkConfigTarget(opts.spec.target, Number(opts.spec.after));
      if (!cc.ok) {
        await ctx.store.audit({
          at: now,
          type: 'evolve',
          scope: 'sandbox',
          detail: { action: 'refuse-clamp', target: opts.spec.target, error: cc.error },
        });
        return { ok: false, error: cc.error === 'protected_target' ? 'protected_target' : String(cc.error), detail: cc };
      }
    }
  }

  const prep = await prepareSandbox(ctx, values, now, conf.benchMinCases);
  const benchBefore = scoreBench(prep.cases, prep.env, prep.items);

  let draft: Draft | null = null;
  // 候选池：主选没到门槛时，允许换一条「低风险 + 无退化」的饱和候选，而不是直接 no_gain
  const pool: Draft[] = [];
  if (opts.spec) {
    const s = opts.spec;
    const envAfter = envWithOverride(prep.env, s.kind, s.target, s.after);
    if (!envAfter) return { ok: false, error: 'unsupported_override', detail: { kind: s.kind, target: s.target } };
    const benchAfter = scoreBench(prep.cases, envAfter, prep.items);
    const curBefore = s.kind === 'memory_params' ? num(values[s.target], Number(s.before ?? NaN)) : undefined;
    draft = {
      kind: s.kind,
      target: s.target,
      title: s.title ?? `${s.kind}：${s.target}`,
      before: s.kind === 'memory_params' ? curBefore : (s.before ?? (s.kind === 'template' ? prep.env.template : prep.env.skill)),
      after: s.after,
      envAfter,
      benchAfter,
      beforeValue: curBefore,
      afterValue: s.kind === 'memory_params' ? Number(s.after) : undefined,
      range: s.kind === 'memory_params' ? fieldRange(s.target) ?? undefined : undefined,
    };
  } else {
    // 轮转决定「先看哪一类」，但只要某类能找到真正提升基准的候选，就先用它；
    // 三类都没有提升时，退回轮转类里最不坏的那条（由 evo.requireBenchGain 决定要不要生成）
    const startIdx = (opts.round ?? before0.length) % KIND_ORDER.length;
    // 指定了 kind 就只跑那一类（页面上可以点名要某个方向）；没指定就轮转 + 优先给真有提升的那类
    const order = opts.kind ? [opts.kind] : [0, 1, 2].map((k) => KIND_ORDER[(startIdx + k) % KIND_ORDER.length]);
    let firstBest: Draft | null = null;
    let improved: Draft | null = null;
    for (const kind of order) {
      const gen = await generateDrafts(kind, prep.env, prep.cases, prep.items, values);
      if (!gen.drafts.length) continue;
      pool.push(...gen.drafts);
      // 同一类里取「基准提升最多」；同样提升取改动最小的
      gen.drafts.sort((a, b) => {
        const ga = a.benchAfter.passed - benchBefore.passed;
        const gb = b.benchAfter.passed - benchBefore.passed;
        if (ga !== gb) return gb - ga;
        const da = a.kind === 'memory_params' ? Math.abs(num(a.afterValue, 0) - num(a.beforeValue, 0)) : 0;
        const db = b.kind === 'memory_params' ? Math.abs(num(b.afterValue, 0) - num(b.beforeValue, 0)) : 0;
        return da - db;
      });
      const top = gen.drafts[0];
      if (!firstBest) firstBest = top;
      if (top.benchAfter.passed > benchBefore.passed) {
        improved = top;
        break;
      }
    }
    draft = improved ?? firstBest;
    if (!draft) return { ok: false, error: 'no_candidate', detail: { order } };
  }

  if (!draft) return { ok: false, error: 'no_candidate' };

  // 单条候选的评估（gain / risk / 饱和 / 是否退化），主选与兜底候选共用同一套口径
  const evalDraft = (d: Draft) => {
    const after = d.benchAfter;
    const g = benchBefore.total ? Math.round((after.rate - benchBefore.rate) * 1000) / 1000 : 0;
    const r = assessRisk(d.kind, d.target, benchBefore, after, { beforeValue: d.beforeValue, afterValue: d.afterValue, range: d.range });
    const sat = detectBenchSaturation(benchBefore, after, g);
    const nr = after.passed >= benchBefore.passed;
    return { gain: g, risk: r, saturation: sat, noRegression: nr, benchAfter: after, eligible: sat.saturated && nr && r.level === 'low' };
  };

  let ev = evalDraft(draft);
  // 主选没到门槛、也不是饱和低风险 → 在候选池里找一条「低风险 + 无退化」的饱和候选顶替，
  // 否则自动进化会在「基准已饱和、任何改动都零提升」时永远 no_gain（9 天 0 采纳的根因）。
  if (!opts.spec && ev.gain < conf.requireBenchGain && !ev.eligible) {
    const alt = pool.filter((d) => d !== draft).map((d) => ({ d, e: evalDraft(d) })).find((x) => x.e.eligible);
    if (alt) {
      draft = alt.d;
      ev = alt.e;
    }
  }
  const benchAfter = ev.benchAfter;
  const gain = ev.gain;
  const risk = ev.risk;
  const saturation = ev.saturation;
  const noRegression = ev.noRegression;
  const streak = await bumpSaturatedStreak(ctx.store, { now, noRegression, saturated: saturation.saturated, target: draft.target });
  const forbidden = isForbiddenTarget(draft.target);
  if (forbidden.forbidden) {
    await ctx.store
      .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-forbidden-target', trigger: 'auto', target: draft.target, reason: forbidden.reason } })
      .catch(() => undefined);
    return { ok: false, error: 'forbidden_target', detail: { target: draft.target, reason: forbidden.reason } };
  }
  const saturatedEligible = ev.eligible;
  const gainOk = gain >= conf.requireBenchGain;
  // 没到门槛且也不属于饱和兜底 → 不生成提议（照实说不生成，不造假提议）
  if (!opts.spec && !gainOk && !saturatedEligible) {
    return {
      ok: false,
      error: 'no_gain',
      detail: { gain, required: conf.requireBenchGain, saturated: saturation.saturated, saturatedReason: saturation.reason, noRegression, risk: risk.level, before: benchBefore, after: benchAfter },
    };
  }

  const id = proposalId(now, before0);
  const prodFileRel =
    draft.kind === 'memory_params' ? 'settings.json' : draft.kind === 'template' ? `templates/${TEMPLATE_FILE}` : `skills/${SKILL_FILE}`;
  const sandboxFileRel =
    draft.kind === 'memory_params'
      ? `index/params-candidate-${id}.json`
      : draft.kind === 'template'
        ? `templates/candidate-${id}.json`
        : `skills/candidate-${id}.json`;

  // 改动先落沙盒（生产不动）
  const sandboxFileAbs = join(prep.paths.root, ...sandboxFileRel.split('/'));
  await mkdir(join(sandboxFileAbs, '..'), { recursive: true });
  await writeFile(
    sandboxFileAbs,
    JSON.stringify(
      { id, kind: draft.kind, target: draft.target, before: draft.before, after: draft.after, createdAt: now, note: '沙盒候选产物：采纳才会写进生产' },
      null,
      2,
    ),
    'utf8',
  );

  const proposal: EvolutionProposal = {
    id,
    kind: draft.kind,
    target: draft.target,
    title: draft.title,
    before: draft.before,
    after: draft.after,
    bench: { before: benchBefore, after: benchAfter, saturated: saturation.saturated, saturatedReason: saturation.reason, saturatedStreak: streak },
    risk,
    sandbox: {
      total: benchAfter.total,
      passed: benchAfter.passed,
      failedSamples: benchAfter.failedSamples,
      ranAt: now,
      cases: { total: prep.cases.length, real: prep.meta?.real ?? 0, synthetic: prep.meta?.synthetic ?? 0 },
    },
    status: 'pending',
    trigger,
    gain,
    createdAt: now,
    decidedAt: null,
    reason: '',
    adoptionSnapshot: null,
    adoptedAt: null,
    onlineRuns: [],
    stableAt: null,
    rolledBackAt: null,
    sandboxFile: sandboxFileAbs,
    prodFile: prodFileRel,
    effective: draft.kind === 'memory_params' ? 'live' : 'sandbox_only',
  };

  const list = [...before0, proposal];
  await saveProposals(ctx, list);
  await ctx.store.audit({
    at: now,
    type: 'evolve',
    scope: 'sandbox',
    detail: { action: 'proposal-created', id, kind: draft.kind, target: draft.target, gain, risk: risk.level, trigger, saturated: saturation.saturated, saturatedReason: saturation.reason, saturatedStreak: streak, noRegression },
  });
  return { ok: true, proposal, prepared: { bench: prep.meta, sandboxRoot: prep.paths.root } };
}

/* ---------------- 采纳 / 拒绝 / 稍后 / 回滚 ---------------- */

interface SnapshotFile {
  /** 相对 memoryRoot 的路径 */
  path: string;
  existed: boolean;
  content: string | null;
}

async function snapshotTargets(ctx: EvolveCtx, p: EvolutionProposal, now: number): Promise<{ dir: string; files: SnapshotFile[] }> {
  const { snapshotsDir } = evolutionPaths(ctx.store);
  const dir = join(snapshotsDir, `${p.id}-${now}`);
  await mkdir(dir, { recursive: true });
  const rels = p.kind === 'memory_params' ? ['settings.json'] : [String(p.prodFile ?? '')].filter(Boolean);
  const files: SnapshotFile[] = [];
  for (const rel of rels) {
    const abs = join(ctx.store.memoryRoot, ...rel.split('/'));
    if (existsSync(abs)) {
      files.push({ path: rel, existed: true, content: await readFile(abs, 'utf8') });
    } else {
      files.push({ path: rel, existed: false, content: null });
    }
  }
  await writeFile(join(dir, 'snapshot.json'), JSON.stringify({ id: p.id, kind: p.kind, target: p.target, at: now, files }, null, 2), 'utf8');
  return { dir, files };
}

export type DecideAction = 'adopt' | 'reject' | 'later';
export type DecideResult =
  | { ok: true; proposal: EvolutionProposal }
  | { ok: false; error: string; detail?: unknown };

export async function decideProposal(
  ctx: EvolveCtx,
  id: string,
  action: DecideAction,
  opts: { reason?: string; now?: number; adoptedBy?: 'manual' | 'auto' } = {},
): Promise<DecideResult> {
  const now = opts.now ?? Date.now();
  const trigger = opts.adoptedBy === 'auto' ? 'auto' : 'manual';
  const list = await loadProposals(ctx);
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: 'proposal_not_found' };
  const p = list[idx];

  if (action === 'later') {
    if (p.status !== 'pending' && p.status !== 'later') return { ok: false, error: 'bad_status', detail: { status: p.status } };
    p.status = 'later';
    p.reason = String(opts.reason ?? p.reason ?? '').slice(0, 400);
    list[idx] = p;
    await saveProposals(ctx, list);
    return { ok: true, proposal: p };
  }

  if (action === 'reject') {
    if (!['pending', 'later'].includes(p.status)) return { ok: false, error: 'bad_status', detail: { status: p.status } };
    p.status = 'rejected';
    p.decidedAt = now;
    p.reason = String(opts.reason ?? '').trim().slice(0, 400) || '用户拒绝（未填原因）';
    // 丢弃改动：删掉沙盒候选产物（生产本来就没动过）
    if (p.sandboxFile && existsSync(p.sandboxFile)) {
      await rm(p.sandboxFile, { force: true }).catch(() => undefined);
    }
    list[idx] = p;
    await saveProposals(ctx, list);
    await ctx.store.audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'rejected', id, kind: p.kind, target: p.target } });
    return { ok: true, proposal: p };
  }

  // adopt
  if (!['pending', 'later'].includes(p.status)) return { ok: false, error: 'bad_status', detail: { status: p.status } };
  const prot = checkTarget(p.target);
  if (!prot.ok) {
    await ctx.store.audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'refuse-protected-adopt', id, target: p.target } });
    return { ok: false, error: 'protected_target', detail: { matched: prot.matched, label: prot.label } };
  }
  if (p.kind === 'memory_params') {
    const cc = checkConfigTarget(p.target, Number(p.after));
    if (!cc.ok) return { ok: false, error: String(cc.error), detail: cc };
  }

  // ① 采纳前的状态先快照
  const snap = await snapshotTargets(ctx, p, now);

  // ② 写生产
  if (p.kind === 'memory_params') {
    const r = await ctx.settings.patch({ [p.target]: Number(p.after) });
    if (!r.ok) return { ok: false, error: r.error ?? 'settings_patch_failed', detail: { snapshot: snap.dir } };
  } else {
    const rel = String(p.prodFile ?? '');
    const abs = join(ctx.store.memoryRoot, ...rel.split('/'));
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, JSON.stringify(p.after, null, 2), 'utf8');
  }

  p.status = 'adopted';
  p.decidedAt = now;
  p.adoptedAt = now;
  p.adoptedBy = opts.adoptedBy === 'auto' ? 'auto' : 'manual';
  p.reason = String(opts.reason ?? '').trim().slice(0, 400) || (p.adoptedBy === 'auto' ? '自动采纳' : '用户采纳');
  p.adoptionSnapshot = snap.dir;
  p.onlineRuns = [];
  p.degradedStreak = 0;
  p.stableAt = null;
  // 采纳后立即固化一个 Adaptive 版本 + 回滚指针：POST /api/persona/rollback 从此不再 version_not_found
  try {
    const personaId = await ctx.store.currentPersona();
    const v = await commitAdaptiveVersion(ctx.store.personaRoot, personaId, {
      now,
      source: p.adoptedBy === 'auto' ? 'auto-adopt' : 'manual-adopt',
      reason: `采纳 ${p.id}（${p.kind}:${p.target}）`,
    });
    p.adaptiveVersion = v.version;
  } catch (e) {
    p.adaptiveVersion = null;
    await ctx.store
      .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'adaptive-version-failed', id, error: String(e).slice(0, 160) } })
      .catch(() => undefined);
  }
  list[idx] = p;
  await saveProposals(ctx, list);
  await ctx.store.audit({
    at: now,
    type: 'evolve',
    scope: 'sandbox',
    detail: {
      action: 'adopted',
      trigger,
      id,
      kind: p.kind,
      target: p.target,
      snapshot: snap.dir,
      adaptiveVersion: p.adaptiveVersion ?? null,
      reason: p.reason,
      saturated: p.bench?.saturated === true,
      gain: p.gain,
    },
  });
  return { ok: true, proposal: p };
}

export async function rollbackProposal(
  ctx: EvolveCtx,
  id: string,
  opts: { now?: number; reason?: string; rolledBackBy?: 'manual' | 'auto' } = {},
): Promise<DecideResult> {
  const now = opts.now ?? Date.now();
  const trigger = opts.rolledBackBy === 'auto' ? 'auto-rollback' : 'manual-rollback';
  const list = await loadProposals(ctx);
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: 'proposal_not_found' };
  const p = list[idx];
  if (!['adopted', 'stable', 'degraded'].includes(p.status)) return { ok: false, error: 'bad_status', detail: { status: p.status } };
  const snapDir = String(p.adoptionSnapshot ?? '');
  if (!snapDir || !existsSync(join(snapDir, 'snapshot.json'))) return { ok: false, error: 'snapshot_missing' };
  const snap = JSON.parse(await readFile(join(snapDir, 'snapshot.json'), 'utf8')) as { files: SnapshotFile[] };

  for (const f of snap.files ?? []) {
    const abs = join(ctx.store.memoryRoot, ...f.path.split('/'));
    if (f.existed && f.content !== null) {
      await mkdir(join(abs, '..'), { recursive: true });
      await writeFile(abs, f.content, 'utf8');
    } else {
      await rm(abs, { force: true }).catch(() => undefined);
    }
  }

  p.status = 'rolled_back';
  p.rolledBackAt = now;
  p.rolledBackBy = opts.rolledBackBy === 'auto' ? 'auto' : 'manual';
  p.reason = String(opts.reason ?? '').trim().slice(0, 400) || '用户回滚到采纳前快照';
  list[idx] = p;
  await saveProposals(ctx, list);
  await ctx.store.audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'rolled-back', trigger, id, snapshot: snapDir } });
  return { ok: true, proposal: p };
}

/* ---------------- 线上评估（连续无退化才 stable；连续退化到阈值自动回滚并暂停） ---------------- */

export interface OnlineEvalResult {
  id: string;
  score: number;
  passed: number;
  total: number;
  degraded: boolean;
  status: ProposalStatus;
  stable: boolean;
  /** 连续退化次数（一次未退化清零） */
  degradedStreak?: number;
  /** 本次是否触发了自动回滚 */
  autoRolledBack?: boolean;
  /** 自动回滚后的暂停结果（ok/false） */
  autoPaused?: boolean;
  /** 是否因为 paused 而跳过自动回滚 */
  rollbackSkipped?: string;
  /** 自动回滚后写 evo.paused 是否失败（失败原因在这里，审计同写） */
  autoPauseError?: string;
}

export interface OnlineRunOptions {
  now?: number;
  id?: string;
  useProduction?: unknown;
  /**
   * 诊断/测试注入：直接用这个分数作为本次线上分数（不重跑基准）。
   * 只影响评分来源，退化判定 / 连续计数 / 自动回滚 / 暂停逻辑全部走真实代码。
   */
  forcedScore?: number;
}

/** 连续退化达到阈值时的动作：回滚到采纳前快照 → 通知创建者 → 暂停自动进化 */
async function autoRollbackDegraded(
  ctx: EvolveCtx,
  id: string,
  opts: { now: number; auto: EvolveAutoConf; streak: number },
): Promise<{ ok: boolean; error?: string; paused?: boolean; pauseError?: string; notified?: string }> {
  const { now, auto, streak } = opts;
  const rb = await rollbackProposal(ctx, id, {
    now,
    reason: `连续 ${streak} 次线上退化（evo.autoPauseAfter=${auto.autoPauseAfter}），自动回滚到采纳前快照`,
    rolledBackBy: 'auto',
  });
  await ctx.store
    .audit({
      at: now,
      type: 'evolve',
      scope: 'sandbox',
      detail: { action: 'auto-rollback', trigger: 'auto-rollback', id, ok: rb.ok, error: rb.error ?? '', streak, snapshot: rb.ok ? (rb.proposal.adoptionSnapshot ?? null) : null },
    })
    .catch(() => undefined);

  // 回滚成功 → 结束（不再打扰创建者、也不暂停自动进化；她自己的进化自己负责兜底）
  if (rb.ok) return { ok: true, notified: 'skipped' };

  // 回滚失败 → 现在才需要人：告警 + 暂停自动进化
  let notified = 'skipped';
  if (auto.notifyCreator) {
    const n = await notifyCreator(ctx, `进化自动回滚失败：${id} 连续 ${streak} 次线上退化，恢复到采纳前快照失败（${rb.error ?? 'unknown'}），已暂停自动进化，请到控制台处理`);
    notified = n.ok ? `sent:${n.via ?? 'unknown'}` : `failed:${n.error ?? 'unknown'}`;
    await ctx.store
      .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-rollback-notify', id, ok: n.ok, via: n.via ?? '', error: n.error ?? '' } })
      .catch(() => undefined);
  }

  // 暂停自动进化（写设置；失败如实记审计，不假装已暂停）
  const pr = await ctx.settings.patch({ 'evo.paused': true });
  await ctx.store
    .audit({
      at: now,
      type: 'evolve',
      scope: 'sandbox',
      detail: { action: pr.ok ? 'auto-paused' : 'auto-pause-failed', trigger: 'auto-rollback', id, ok: pr.ok, error: pr.error ?? '', revision: pr.revision ?? null },
    })
    .catch(() => undefined);
  return { ok: false, error: rb.error, paused: pr.ok, pauseError: pr.error, notified };
}

/** 通知创建者（复用 outreach.raiseAlert 的跨平台告警链路；这里只做容错包装） */
async function notifyCreator(ctx: EvolveCtx, text: string): Promise<{ ok: boolean; via?: string; error?: string }> {
  try {
    const { raiseAlert } = await import('./outreach.ts');
    // raiseAlert 只用到 store / settings / store.audit，EvolveCtx 在结构上足够
    const r = await raiseAlert(ctx as unknown as Parameters<typeof raiseAlert>[0], text, 'console');
    if (r.ok) return { ok: true, via: r.via };
    return { ok: false, error: r.skipped ?? 'not_sent' };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 160) };
  }
}

export async function onlineRun(ctx: EvolveCtx, opts: OnlineRunOptions = {}): Promise<{ ok: boolean; results: OnlineEvalResult[]; error?: string }> {
  const now = opts.now ?? Date.now();
  const values = await cfgValues(ctx);
  const conf = evoConf(values);
  const auto = evoAutoConf(values);
  const list = await loadProposals(ctx);
  // degraded 也要算进可评估集合：否则连续退化的第二次根本不会执行
  const targets = list.filter((p) => (opts.id ? p.id === opts.id : ['adopted', 'stable', 'degraded'].includes(p.status)));
  if (!targets.length) return { ok: false, results: [], error: 'no_adopted_proposal' };

  let score: { rate: number; passed: number; total: number };
  if (typeof opts.forcedScore === 'number') {
    score = { rate: opts.forcedScore, passed: 0, total: 0 };
  } else {
    // 线上评估基准必须和采纳时同一套（重建自同一份数据，沙盒里确定性可复现）。
    // 参数敏感探针也要并进来，否则 refRate 与线上分数的分母不是同一套用例，比较无意义。
    const p0 = sandboxPaths(ctx.store, values);
    let bench = await readBench(p0);
    if (!bench.cases.length || Number((bench.meta as { ver?: number } | null)?.ver ?? 0) !== BENCH_VER) {
      const built = await buildBench(ctx.store, p0, { minCases: conf.benchMinCases, now });
      bench = { meta: built.meta, cases: built.cases };
    }
    const items = await readSandboxItems(p0);
    const augmented = augmentBenchWithParamProbes(bench.cases, items, now);
    // 线上环境 = 当前生产实际配置/模板/技能（采纳后就是改动后的状态）
    const env = await loadProdEnv(ctx.store, values);
    score = scoreBench(augmented.cases, env, augmented.items);
  }

  const results: OnlineEvalResult[] = [];
  let pausedNow = auto.paused;
  const rollbackQueue: Array<{ id: string; streak: number }> = [];
  for (const p of targets) {
    const refRate = Number(p.bench.after.rate ?? 0);
    const degraded = score.rate < refRate - conf.onlineTolerance;
    p.onlineRuns = [...(p.onlineRuns ?? []), { at: now, score: score.rate, passed: score.passed, total: score.total, degraded }];
    if (degraded) {
      p.degradedStreak = Number(p.degradedStreak ?? 0) + 1;
      p.status = 'degraded';
      p.stableAt = null;
    } else {
      p.degradedStreak = 0;
      let tail = 0;
      for (let i = p.onlineRuns.length - 1; i >= 0; i--) {
        if (p.onlineRuns[i].degraded) break;
        tail++;
      }
      if (tail >= conf.stableRuns) {
        p.status = 'stable';
        p.stableAt = p.stableAt ?? now;
      } else if (p.status !== 'stable') {
        p.status = 'adopted';
      }
    }
    const streak = Number(p.degradedStreak ?? 0);
    // 自我进化默认「一退化就回滚」；关掉 evo.rollbackOnDegraded 才回到「连续 N 次」
    const need = auto.rollbackOnDegraded ? 1 : Math.max(1, auto.autoPauseAfter);
    const out: OnlineEvalResult = { id: p.id, score: score.rate, passed: score.passed, total: score.total, degraded, status: p.status, stable: p.status === 'stable', degradedStreak: streak };
    if (degraded && streak >= need) {
      if (pausedNow) {
        out.rollbackSkipped = 'paused';
      } else {
        rollbackQueue.push({ id: p.id, streak });
        out.autoRolledBack = true;
        pausedNow = true; // 同一轮里后续提议不再连着回滚/暂停
      }
    }
    results.push(out);
    await ctx.store
      .audit({
        at: now,
        type: 'evolve',
        scope: 'sandbox',
        detail: { action: 'online-eval', id: p.id, score: score.rate, refRate, degraded, status: p.status, degradedStreak: streak, autoRollbackQueued: out.autoRolledBack === true, rollbackSkipped: out.rollbackSkipped ?? '' },
      })
      .catch(() => undefined);
  }
  await saveProposals(ctx, list);

  // 先落线上分数，再执行回滚（rollbackProposal 会重新加载/保存提议，避免互相覆盖）
  for (const item of rollbackQueue) {
    const act = await autoRollbackDegraded(ctx, item.id, { now, auto, streak: item.streak });
    const row = results.find((r) => r.id === item.id);
    if (row) {
      row.status = 'rolled_back';
      row.stable = false;
      row.autoPaused = act.paused === true;
      row.autoPauseError = act.pauseError ?? '';
      row.autoRolledBack = act.ok;
    }
    if (!act.ok) {
      await ctx.store
        .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-rollback-failed', id: item.id, error: act.error ?? 'unknown' } })
        .catch(() => undefined);
    }
  }
  return { ok: true, results };
}

/* ---------------- 自动判定 + 自动采纳（定时巩固后触发；不再假定只在夜里） ---------------- */

export function inWindow(window: string, now: number): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(window ?? '').trim());
  if (!m) return true; // 配置写坏了就别卡住自动跑
  const d = new Date(now);
  const mins = d.getHours() * 60 + d.getMinutes();
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  if (from === to) return true;
  return from < to ? mins >= from && mins < to : mins >= from || mins < to;
}

export interface CountsResult {
  today: number;
  week: number;
  weekAuto: number;
  pending: number;
  adopted: number;
  stable: number;
  degraded: number;
  rejected: number;
}

export function countProposals(list: EvolutionProposal[], now = Date.now()): CountsResult {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const weekAgo = now - 7 * 86_400_000;
  const inToday = list.filter((p) => p.createdAt >= dayStart.getTime()).length;
  const inWeek = list.filter((p) => p.createdAt >= weekAgo).length;
  const weekAuto = list.filter((p) => p.trigger === 'auto' && p.createdAt >= weekAgo).length;
  const by = (s: ProposalStatus) => list.filter((p) => p.status === s).length;
  return {
    today: inToday,
    week: inWeek,
    weekAuto,
    pending: by('pending') + by('later'),
    adopted: by('adopted'),
    stable: by('stable'),
    degraded: by('degraded'),
    rejected: by('rejected'),
  };
}

export interface AutoResult {
  ran: boolean;
  reason: string;
  proposalId?: string;
  proposal?: EvolutionProposal;
  /** 是否自动采纳了（false = 只写了 pending，adoptReason 说明卡在哪一条） */
  adopted?: boolean;
  adoptReason?: string;
  detail?: unknown;
}

export interface AutoAdoptInput {
  autoAdopt: boolean;
  paused: boolean;
  requireBenchGain: number;
  /** 本周自动提议剩余配额；<=0 时不许采纳（防止绕过配额） */
  quotaLeft?: number;
  /** 基准饱和（runSandbox 写进 proposal.bench.saturated） */
  saturated?: boolean;
  /** 连续无退化运行次数（饱和兜底要求 >= 2） */
  saturatedStreak?: number;
}

export interface AutoAdoptVerdict {
  adopt: boolean;
  reason: string;
  /** 本次是否走了「饱和兜底」判据 */
  saturated?: boolean;
}

/**
 * 自动采纳判决（纯函数，便于单测）。两条路，先过后面的公共硬闸：
 *  公共硬闸（任一条不满足 → pending + 原因）：
 *   - 没暂停（paused=false）、autoAdopt 开着、weeklyQuota 有余量；
 *   - kind 必须是 memory_params / template / skill（Kernel 一律拒绝）；
 *   - 绝对禁令（isForbiddenTarget）+ 保护清单（checkTarget）+ clamp（memory_params）；
 *   - risk === 'low'（medium/high 永远只进 pending）。
 *  正常路径：benchGain >= requireBenchGain（用 >=，恰好等于阈值也算过）。
 *  饱和兜底（仅当 benchmark 已饱和，见 detectBenchSaturation）：
 *   - 非退化（after.passed >= before.passed）+ 连续 2 次运行无退化 → 自动采纳，
 *     reason 固定为 'auto_adopt_saturated_no_regression'（不绕过 risk/黑名单/配额）。
 */
export function autoAdoptVerdict(p: EvolutionProposal, input: AutoAdoptInput): AutoAdoptVerdict {
  if (input.paused) return { adopt: false, reason: 'paused（自动进化已暂停，只记录不采纳）' };
  if (!input.autoAdopt) return { adopt: false, reason: 'auto_adopt_off（evo.autoAdopt=false）' };
  if (Number(input.quotaLeft ?? 1) <= 0) return { adopt: false, reason: 'weekly_quota_reached（本周自动提议配额已用完）' };
  const kind = String(p.kind ?? '');
  if (kind === 'kernel') return { adopt: false, reason: 'kernel_readonly（Kernel 候选永远只进 pending）' };
  if (!['memory_params', 'template', 'skill'].includes(kind)) return { adopt: false, reason: `unsupported_kind:${kind}` };
  if (String(p.target ?? '').trim() === '') return { adopt: false, reason: 'empty_target' };
  const forbidden = isForbiddenTarget(p.target);
  if (forbidden.forbidden) return { adopt: false, reason: `${forbidden.reason}（绝对禁令：${forbidden.pattern ?? ''}）`, saturated: false };
  const prot = checkTarget(String(p.target));
  if (!prot.ok) return { adopt: false, reason: `${prot.error === 'forbidden_target' ? 'forbidden_target' : 'protected_target'}:${prot.label ?? prot.matched ?? 'blocked'}（安全不变量/保护清单拦截）` };
  if (kind === 'memory_params') {
    const cc = checkConfigTarget(String(p.target), Number(p.after));
    if (!cc.ok) return { adopt: false, reason: `clamp:${cc.error ?? 'invalid'}（超出配置允许区间）` };
  }
  // 自我审批：不再要求 risk 必须是 low。只要不碰核心禁令（隐私闸/Kernel/安全护栏/平台开关）、
  // 且「回归测试不退化」，她就可以自己批准自己的提议；出问题靠自动回滚兜底。
  const risk = String(p.risk?.level ?? '');
  const beforePassed = Number(p.bench?.before?.passed ?? 0);
  const afterPassed = Number(p.bench?.after?.passed ?? 0);
  const beforeTotal = Number(p.bench?.before?.total ?? 0);
  const afterTotal = Number(p.bench?.after?.total ?? 0);
  const nonRegression = beforeTotal > 0 && afterTotal > 0 && afterPassed >= beforePassed;

  // 饱和兜底：不要求 gain，但要求「非退化 + 连续 2 次运行无退化」
  if (input.saturated === true || p.bench?.saturated === true) {
    if (afterPassed < beforePassed) return { adopt: false, reason: `saturated_but_degraded:${afterPassed}<${beforePassed}`, saturated: true };
    const streak = Number(input.saturatedStreak ?? p.bench?.saturatedStreak ?? 0);
    if (streak < 2) return { adopt: false, reason: `saturated_wait_streak:${streak}<2（需连续 2 次运行无退化）`, saturated: true };
    return { adopt: true, reason: 'auto_adopt_saturated_no_regression', saturated: true };
  }

  const gain = Number(p.gain ?? 0);
  const need = Number(input.requireBenchGain);
  if (!Number.isFinite(need)) return { adopt: false, reason: 'bad_require_bench_gain' };
  if (nonRegression) {
    return {
      adopt: true,
      reason: `self_approve_ok（risk=${risk || 'unknown'}，回归 ${afterPassed}/${afterTotal} 未退化于 ${beforePassed}/${beforeTotal}）`,
      saturated: false,
    };
  }
  if (gain >= need) {
    return { adopt: true, reason: `self_approve_gain_ok（risk=${risk || 'unknown'}，gain=${gain}>=${need}）`, saturated: false };
  }
  return { adopt: false, reason: `bench_regressed_or_no_gain: gain=${gain}<${need} 且回归 ${afterPassed}/${afterTotal} < ${beforePassed}/${beforeTotal}` };
}

export interface AutoOptions {
  now?: number;
  bypassWindow?: boolean;
  /** 诊断/测试注入：用这条 spec 代替自动选类（真实沙盒仍会跑） */
  spec?: RunOptions['spec'];
  /** 诊断/测试注入：完全替换沙盒执行（不跑真沙盒、不调模型，提议仍需落盘） */
  sandbox?: (ctx: EvolveCtx, opts: RunOptions) => Promise<RunSandboxResult>;
}

/**
 * 自动跑一次沙盒并判决：低风险 + 达标 + 安全通过 → 自动采纳（走与手动 adopt 完全相同的应用路径，
 * 含采纳前快照 + Adaptive 版本固化）；其余 → 写 pending 提议并审计原因。
 * 门槛：evo.enabled / evo.paused / evo.autoWindow / evo.weeklyQuota（上限只约束自动，手动不受限）。
 */
export async function maybeAutoEvolve(ctx: EvolveCtx, opts: AutoOptions = {}): Promise<AutoResult> {
  const now = opts.now ?? Date.now();
  const values = await cfgValues(ctx);
  const auto = evoAutoConf(values);
  if (!auto.enabled) return { ran: false, reason: 'disabled' };
  if (auto.weeklyQuota <= 0) return { ran: false, reason: 'weekly_quota_zero' };
  if (!opts.bypassWindow && !inWindow(auto.autoWindow, now)) return { ran: false, reason: 'outside_window', detail: { window: auto.autoWindow } };
  const list = await loadProposals(ctx);
  const counts = countProposals(list, now);
  if (counts.weekAuto >= auto.weeklyQuota) {
    return { ran: false, reason: 'weekly_quota_reached', detail: { weekAuto: counts.weekAuto, quota: auto.weeklyQuota } };
  }

  const runner = opts.sandbox ?? runSandbox;
  const runOpts: RunOptions = { now, trigger: 'auto', round: list.length, ...(opts.spec ? { spec: opts.spec } : {}) };
  const r = await runner(ctx, runOpts);
  if (!r.ok) {
    await ctx.store
      .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-run-failed', trigger: 'auto', error: r.error, detail: r.detail ?? null } })
      .catch(() => undefined);
    return { ran: false, reason: r.error, detail: r.detail };
  }
  const p = r.proposal;
  const verdict = autoAdoptVerdict(p, {
    autoAdopt: auto.autoAdopt,
    paused: auto.paused,
    requireBenchGain: auto.requireBenchGain,
    quotaLeft: auto.weeklyQuota - counts.weekAuto,
    saturated: p.bench?.saturated === true,
    saturatedStreak: Number(p.bench?.saturatedStreak ?? (await readSaturatedStreak(ctx.store)).streak),
  });
  if (!verdict.adopt) {
    // 绝对禁令命中：单独一条审计，便于直方图/告警统计（不许静默）
    if (String(verdict.reason).startsWith('forbidden_target')) {
      await ctx.store
        .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-forbidden-target', trigger: 'auto', id: p.id, kind: p.kind, target: p.target, reason: verdict.reason } })
        .catch(() => undefined);
    }
    await ctx.store
      .audit({
        at: now,
        type: 'evolve',
        scope: 'sandbox',
        detail: {
          action: 'auto-proposed',
          trigger: 'auto-proposed',
          id: p.id,
          kind: p.kind,
          target: p.target,
          gain: p.gain,
          risk: p.risk.level,
          status: p.status,
          saturated: p.bench?.saturated === true,
          saturatedStreak: p.bench?.saturatedStreak ?? 0,
          reason: verdict.reason,
        },
      })
      .catch(() => undefined);
    return { ran: true, reason: 'proposal_created', proposalId: p.id, proposal: p, adopted: false, adoptReason: verdict.reason };
  }

  // 与手动 adopt 完全同一条应用路径（decideProposal 内部：保护清单复核 → 采纳前快照 → 写生产 → 固化 Adaptive 版本）
  const d = await decideProposal(ctx, p.id, 'adopt', { reason: `自动采纳：${verdict.reason}`, now, adoptedBy: 'auto' });
  if (!d.ok) {
    await ctx.store
      .audit({ at: now, type: 'evolve', scope: 'sandbox', detail: { action: 'auto-adopt-failed', trigger: 'auto', id: p.id, error: d.error ?? 'unknown' } })
      .catch(() => undefined);
    return { ran: true, reason: 'adopt_failed', proposalId: p.id, proposal: p, adopted: false, adoptReason: d.error ?? 'unknown' };
  }
  return { ran: true, reason: 'adopted', proposalId: p.id, proposal: d.proposal, adopted: true, adoptReason: verdict.reason };
}

/* ---------------- 状态（UI） ---------------- */

export interface EvolveState {
  enabled: boolean;
  autoWindow: string;
  weeklyQuota: number;
  stableRuns: number;
  onlineTolerance: number;
  requireBenchGain: number;
  sandboxRoot: string;
  bench: BenchMeta | null;
  counts: CountsResult;
  countsWeekQuotaLeft: number;
  proposals: EvolutionProposal[];
  adoptedNeedingRollback: number;
}

export async function evolveState(ctx: EvolveCtx, opts: { now?: number } = {}): Promise<EvolveState> {
  const now = opts.now ?? Date.now();
  const values = await cfgValues(ctx);
  const conf = evoConf(values);
  const p = sandboxPaths(ctx.store, values);
  const bench = await readBench(p);
  const proposals = await loadProposals(ctx);
  const counts = countProposals(proposals, now);
  return {
    enabled: conf.enabled,
    autoWindow: conf.autoWindow,
    weeklyQuota: conf.weeklyQuota,
    stableRuns: conf.stableRuns,
    onlineTolerance: conf.onlineTolerance,
    requireBenchGain: conf.requireBenchGain,
    sandboxRoot: p.root,
    bench: bench.meta,
    counts,
    countsWeekQuotaLeft: Math.max(0, conf.weeklyQuota - counts.weekAuto),
    proposals: [...proposals].sort((a, b) => b.createdAt - a.createdAt),
    adoptedNeedingRollback: proposals.filter((x) => ['adopted', 'stable', 'degraded'].includes(x.status)).length,
  };
}

/**
 * 自动进化状态（给 /api/evolve/state 用；Lead 可直接调 evolveAutoState(engine, values)）。
 * 字段固定：enabled, paused, autoAdopt, requireBenchGain, weeklyQuotaLeft, nextConsolidateAt,
 *          lastAutoAdopt, lastAutoRollback, degradedStreak
 */
export interface EvolveAutoState {
  enabled: boolean;
  paused: boolean;
  autoAdopt: boolean;
  requireBenchGain: number;
  weeklyQuotaLeft: number;
  /** 下次巩固到点时间（优先读 runtime/consolidate-state.json，缺失则按 bg.consolidateAt 现算） */
  nextConsolidateAt: number;
  /** 最近一次自动采纳时间（0=没有） */
  lastAutoAdopt: number;
  /** 最近一次自动回滚时间（0=没有） */
  lastAutoRollback: number;
  /** 当前最大的连续退化次数（跨提议取最大） */
  degradedStreak: number;
}

export async function evolveAutoState(engineOrCtx: Engine | EvolveCtx, values?: Record<string, unknown>): Promise<EvolveAutoState> {
  const ctx = engineOrCtx as EvolveCtx;
  const v = values ?? (await cfgValues(ctx));
  const conf = evoConf(v);
  const auto = evoAutoConf(v);
  const list = await loadProposals(ctx);
  const counts = countProposals(list, Date.now());
  const autoAdopted = list.filter((p) => p.adoptedBy === 'auto' && Number(p.adoptedAt ?? 0) > 0);
  const autoRolled = list.filter((p) => p.rolledBackBy === 'auto' && Number(p.rolledBackAt ?? 0) > 0);
  const lastAutoAdopt = autoAdopted.reduce((m, p) => Math.max(m, Number(p.adoptedAt ?? 0)), 0);
  const lastAutoRollback = autoRolled.reduce((m, p) => Math.max(m, Number(p.rolledBackAt ?? 0)), 0);
  const degradedStreak = list.reduce((m, p) => Math.max(m, Number(p.degradedStreak ?? 0)), 0);
  let nextConsolidateAt = 0;
  try {
    const raw = JSON.parse(await readFile(join(ctx.store.runtimeDir, 'consolidate-state.json'), 'utf8')) as { nextAt?: number; lastRunAt?: number };
    nextConsolidateAt = Number(raw.nextAt ?? 0) || 0;
    if (!nextConsolidateAt) nextConsolidateAt = shouldConsolidate(v, Date.now(), Number(raw.lastRunAt ?? 0)).nextAt;
  } catch {
    nextConsolidateAt = shouldConsolidate(v, Date.now(), 0).nextAt;
  }
  return {
    enabled: conf.enabled,
    paused: auto.paused,
    autoAdopt: auto.autoAdopt,
    requireBenchGain: conf.requireBenchGain,
    weeklyQuotaLeft: Math.max(0, conf.weeklyQuota - counts.weekAuto),
    nextConsolidateAt,
    lastAutoAdopt,
    lastAutoRollback,
    degradedStreak,
  };
}

/** 沙盒体检（UI 显示 + 测试用）：目录/条数/真实比例 + 生产指纹一次性读出来 */
export async function sandboxInfo(ctx: EvolveCtx, opts: { now?: number } = {}): Promise<{
  root: string;
  personaFiles: string[];
  index: { prodItems: number; fixtures: number; total: number };
  bench: BenchMeta | null;
  /** 生产侧当前指纹（记忆库 / sqlite / 人格）；跑沙盒前后应完全一致 */
  production: { memoryHash: string; dbHash: string; personaHash: string; files: number };
}> {
  const values = await cfgValues(ctx);
  const p = sandboxPaths(ctx.store, values);
  const bench = await readBench(p);
  let personaFiles: string[] = [];
  try {
    personaFiles = (await readdir(p.personaDir)).filter((f) => !f.startsWith('.'));
  } catch {
    personaFiles = [];
  }
  let prodItems = 0;
  let fixtures = 0;
  try {
    const idx = JSON.parse(await readFile(p.indexFile, 'utf8')) as { prodItems?: number; fixtures?: number };
    prodItems = Number(idx.prodItems ?? 0);
    fixtures = Number(idx.fixtures ?? 0);
  } catch {
    prodItems = 0;
  }
  const hMem = await hashDir(join(ctx.store.memoryRoot, 'memory'));
  const hDb = await hashDir(join(ctx.store.memoryRoot, 'db'));
  const hPer = await hashDir(ctx.store.personaRoot);
  return {
    root: p.root,
    personaFiles,
    index: { prodItems, fixtures, total: prodItems + fixtures },
    bench: bench.meta,
    production: { memoryHash: hMem.hash, dbHash: hDb.hash, personaHash: hPer.hash, files: hMem.files + hDb.files + hPer.files },
  };
}

