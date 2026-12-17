/**
 * 夜间巩固（里程碑 B，两阶段）
 *
 * 依据覆盖表：原三阶段 → **两阶段**：① 巩固（浅+深合并） ② 清理与检测。
 *
 * 约束：
 *  - 触发不是“过了 7 天”，而是“同类未巩固 ≥3 条且跨时间分布”；
 *  - 只用派生层（记忆库），L0 只读；
 *  - 可中断、可重入、幂等（已处理的条目记在 run 记录里，不重复生成）；
 *  - 失败不影响次日对话；结果写审计（不含正文）。
 */

import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Store, writeJsonAtomic, type MemoryItem, type PersonProfile } from './store.ts';
import { updatePerceptionCards } from './perception.ts';
import { effectiveHalfLife, tokenize, visibleWeight } from './retrieval.ts';

/** 本地 Jaccard：只用于“是不是同一类事”的粗判，避免跨模块循环依赖 */
/** 把旧原文压成“片段记忆”：保留开头/结尾和关键句，细节去掉；不是直接删除。 */
function compactMemoryText(raw: string, level = 1, opts: { gist?: boolean } = {}): string {
  // 先剥掉旧的 [浓缩] 前缀，避免反复压缩变成 “[浓缩] [浓缩] [浓缩] …”。
  const t = String(raw ?? '')
    .replace(/^(\s*\[浓缩\]\s*)+/, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 刷视频类走「要点化」：中度/重度只留标题——就像人第二天只记得刷过什么视频，
  // 简介、评论、谁说的都忘了；提取不到标题就退回普通片段压缩。
  if (opts.gist) {
    const title = (/(?:《|「)([^》」]{2,40})(?:》|」)/.exec(t)?.[1] ?? '').trim();
    if (title) {
      if (level >= 2) return `[浓缩] 刷到《${title.slice(0, 22)}》，具体内容记不清了`;
      if (level >= 1) return `[浓缩] 刷到《${title.slice(0, 22)}》，只记得一点零碎印象`;
    }
  }
  // level 0 = 轻度（刚过压缩线）、1 = 中度、2 = 重度（权重掉得很低）
  // 审计 §3.4 #22：原来 level2 只剩 60 字（head 44 + tail 12），一条「说好周六下午三点在
  // 星巴克碰面」压完就只剩「[浓缩] 说好周六下午三点……」——时间和地点都没了，等于丢记忆。
  // 重度档保留 110 字（够放一句完整事实），轻度/中度也各上调，宁可长一点也不压成噪声。
  const keep = level >= 2 ? 110 : level >= 1 ? 150 : 200;
  const headLen = level >= 2 ? 78 : level >= 1 ? 100 : 120;
  const tailLen = level >= 2 ? 24 : level >= 1 ? 40 : 55;
  if (t.length <= keep) {
    return level >= 2 ? `[浓缩] ${t.slice(0, keep - 4)}` : t;
  }
  const sentences = t.split(/(?<=[。！？!?；;])/).map((x) => x.trim()).filter(Boolean);
  const head = sentences.slice(0, 2).join('').slice(0, headLen);
  const tail = sentences.slice(-1)[0]?.slice(0, tailLen) ?? '';
  return `[浓缩] ${head}${tail && !head.includes(tail) ? '……' + tail : ''}`.slice(0, keep);
}

/** 压缩前把原文追加到只增不改的冷备份（按月一个文件，体积极小）。
 *  DB 里只保留压缩后的短文本，所以记忆库不会越压越大；原文永远能从这份备份找回。
 *  和 L0 对话归档不是一回事：L0 存的是对话流，这里存的是「记忆条目原文」。 */
async function archiveOriginal(store: Store, m: MemoryItem): Promise<void> {
  const meta = m as unknown as Record<string, unknown>;
  if (meta.orig_archived === true) return;
  // 只留“原文”：已经被压过的条目不再往冷备里写压缩版，避免备份里混进二次压缩的残句。
  if (/^\s*\[浓缩\]/.test(String(m.text ?? ''))) return;
  const dir = join(store.archiveDir, 'memory-original');
  const month = new Date(Number(m.mention_time ?? Date.now())).toISOString().slice(0, 7);
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(
      join(dir, `${month}.jsonl`),
      JSON.stringify({
        id: m.id,
        at: Number(m.mention_time ?? Date.now()),
        created_at: Number(m.created_at ?? m.mention_time ?? Date.now()),
        kind: m.kind,
        text: m.text,
        // 标签随原文一起留：以后从冷备还原，性别、来源、情绪、承重都还在，不用重新猜。
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        emotion: m.emotion ?? null,
        subject_id: m.subject_id ?? null,
        subject_name: meta.subject_name ?? null,
        scope_type: m.scope_type,
        scope_id: m.scope_id,
        visibility: m.visibility,
        load_bearing: Number(m.load_bearing ?? 1),
        w0: Number(m.w0 ?? 0),
        half_life_days: Number(meta.half_life_days ?? 0) || null,
        decay_class: meta.decay_class ?? null,
        persona_id: m.persona_id ?? null,
        source_refs: Array.isArray(m.source_refs) ? m.source_refs : [],
      }) + '\n',
      'utf8',
    );
    meta.orig_archived = true;
    meta.orig_archived_at = Date.now();
  } catch {
    /* 备份失败就不标记，下次压缩前再试 */
  }
}

function jaccard(a: string, b: string): number {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 摘要类文本（复盘/浓缩）专用：按「字集合」算相似度。
 *  中文改写会换词序、加虚词，分词 jaccard 往往只有 0.6，看着两句话几乎一样却永远并不掉。 */
function charJaccard(a: string, b: string): number {
  const norm = (s: string) => s.replace(/[\s\p{P}]/gu, '').replace(/\[(?:浓缩|复盘)\]/g, '');
  const A = new Set(norm(a).split(''));
  const B = new Set(norm(b).split(''));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const isSummaryText = (s: string) => /\[(?:浓缩|复盘)\]|^近期|^\[近况\]/.test(String(s ?? ''));

export interface ConsolidationResult {
  runId: string;
  at: number;
  durationMs: number;
  /** manual（按钮/CLI） | scheduled（定时器到点） */
  trigger?: 'manual' | 'scheduled';
  /** true = 启动/重启后的补跑（错过了当天窗口） */
  catchup?: boolean;
  phaseA: { clusters: number; createdL2: number; skippedProcessed: number };
  phaseB: { coldDuplicates: number; mergedDuplicates?: number; purgedComments: number; prunedMedia: number; familiarityDecayed: number; driftWarning: string | null; perceptionCards: number; forgottenCold: number; forgottenPurged: number };
  /** 第三阶段：人格漂移检测 + 隐私复核 + 断裂溯源修复 */
  phaseC: PhaseCResult;
  /**
   * L3 归纳结果（:622 一直在写，但类型里从来没有这个字段 —— 审计 §3.4 #9，
   * tsc 严格模式下必红的「多余属性」）。
   */
  phaseL3?: { createdL3: number; ids: string[] };
  /**
   * 进化沙盒（配置开关 evo.enabled + 时间窗 + 每周上限），由巩固末尾自动触发。
   * 低风险 + 达标 + 安全校验通过才自动采纳；其余一律 pending（不静默丢弃，审计写 reason）。
   * 任何失败都不影响巩固本身（记在 reason 里）。
   */
  evolution?: {
    autoRan: boolean;
    reason: string;
    proposalId?: string;
    /** 自动采纳成功时的提议 id */
    adopted?: boolean;
    adoptReason?: string;
    online?: Array<{ id: string; score: number; degraded: boolean; status: string }>;
    autoRollback?: string[];
    /** 记忆反哺人格（记忆卫生：evo.enabled=false 也照跑） */
    feedback?: {
      ok: boolean;
      written: boolean;
      applied?: Array<{ dim: string; from: number; to: number; delta: number }>;
      version?: number | null;
      skipped?: string;
      summary?: string;
      error?: string;
    };
  };
  errors: string[];
}

/* ---------------- 巩固调度（定时器与 UI 共用的纯函数，不读盘） ---------------- */

/** 巩固窗口计划：bg.consolidateAt 起算 evo.consolidateWindowMin 分钟 */
export interface ConsolidatePlan {
  /** 形如 03:00（配置原值，回显用） */
  at: string;
  windowMin: number;
  /** 今天窗口开始（毫秒）；now 早于今天窗口时仍是「今天」的时间戳 */
  todayStart: number;
  /** 明天窗口开始 */
  tomorrowStart: number;
  windowEnd: number;
  /** now 落在今天的窗口内 */
  inWindow: boolean;
  /** now 已过今天窗口结束 */
  windowPassed: boolean;
  /** 最后一次巩固是否已经覆盖了今天的窗口 */
  coveredToday: boolean;
}

export interface ConsolidateDecision {
  run: boolean;
  /** true = 启动补偿（今天的窗口已经过去但没跑过） */
  catchup: boolean;
  reason: string;
  nextAt: number;
  plan: ConsolidatePlan;
}

function hhmmToMinutes(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return 3 * 60;
  const hh = Math.max(0, Math.min(23, Number(m[1])));
  const mm = Math.max(0, Math.min(59, Number(m[2])));
  return hh * 60 + mm;
}

export function consolidatePlan(values: Record<string, unknown>, now: number, lastRunAt = 0): ConsolidatePlan {
  const at = String(values['bg.consolidateAt'] ?? '03:00').trim() || '03:00';
  const mins = hhmmToMinutes(at);
  const windowMin = Math.max(10, Math.min(720, Math.round(Number(values['evo.consolidateWindowMin'] ?? 120) || 120)));
  const d = new Date(now);
  d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
  const todayStart = d.getTime();
  const tomorrowStart = todayStart + 86_400_000;
  const windowEnd = todayStart + windowMin * 60_000;
  const inWindow = now >= todayStart && now < windowEnd;
  const windowPassed = now >= windowEnd;
  const coveredToday = Number(lastRunAt) >= todayStart;
  return { at, windowMin, todayStart, tomorrowStart, windowEnd, inWindow, windowPassed, coveredToday };
}

/**
 * 要不要跑巩固（纯函数，便于单测与启动补偿判定）：
 *  - 窗口内且今天还没跑 → 跑（scheduled）
 *  - 今天的窗口已经过去、今天还没跑、且 evo.consolidateCatchup=true → 补跑一次（catchup）
 *  - 其余 → 不跑，nextAt 指向下一个窗口开始
 */
export function shouldConsolidate(values: Record<string, unknown>, now: number, lastRunAt = 0): ConsolidateDecision {
  const plan = consolidatePlan(values, now, lastRunAt);
  const catchupOn = values['evo.consolidateCatchup'] !== false;
  if (plan.inWindow) {
    if (plan.coveredToday) {
      return { run: false, catchup: false, reason: 'already_ran', nextAt: plan.tomorrowStart, plan };
    }
    return { run: true, catchup: false, reason: 'in_window', nextAt: now, plan };
  }
  if (plan.windowPassed) {
    if (catchupOn && !plan.coveredToday) {
      return { run: true, catchup: true, reason: 'catchup_missed_window', nextAt: now, plan };
    }
    return { run: false, catchup: false, reason: 'window_passed', nextAt: plan.tomorrowStart, plan };
  }
  return { run: false, catchup: false, reason: 'before_window', nextAt: plan.todayStart, plan };
}

interface RunRecord {
  runId: string;
  at: number;
  processedL1: string[];
  createdL2: string[];
  summary: string;
}

const DAY = 86_400_000;

function runIdOf(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

export interface PhaseCResult {
  drift: { dim: string; persona: number; behavior: number; delta: number } | null;
  privacyRechecked: number;
  provenanceRepaired: number;
  /** 本次撤销的误标条数 */
  provenanceCleared?: number;
}

/** 3.14 第三阶段：人格漂移检测 + 隐私复核 + 断裂溯源修复 */
export async function phaseC(store: Store, personaRoot: string, opts: { privacy?: boolean } = {}): Promise<PhaseCResult> {
  const out: PhaseCResult = { drift: null, privacyRechecked: 0, provenanceRepaired: 0, provenanceCleared: 0 };
  // 漂移：Adaptive 与近期行为（消息长度/情绪词）粗比
  try {
    const adaptive = await store.loadAdaptive(await store.currentPersona());
    const items = store.recentMemory(400);
    const recent = items.filter((m) => Date.now() - m.mention_time < 7 * 86_400_000);
    if (recent.length >= 5 && typeof adaptive['开放度'] === 'number') {
      const pos = recent.filter((m) => m.emotion?.valence === 'pos').length;
      const behavior = Math.round((pos / recent.length) * 1000) / 1000;
      const delta = Math.abs(behavior - adaptive['开放度']);
      if (delta > 0.35) out.drift = { dim: '开放度', persona: adaptive['开放度'], behavior, delta };
    }
  } catch { /* 没有 adaptive 跳过 */ }
  // 隐私复核：重扫归档里最近 200 条（只翻最近的日分片）
  if (opts.privacy !== false) {
    try {
      const recs = await store.readArchiveRecent(200);
      const hits = recs.filter((r) => /\b1[3-9]\d{9}\b|\d{17}[\dXx]/.test(r.text));
      out.privacyRechecked = hits.length;
    } catch {
      /* ignore */
    }
  }
  // 断裂溯源检查：能补到 L0 的补，补不到的标 broken（软信号，检索只降权不一票否决）。
  // 2026-11-18 修三处误判：
  //   ① 没有 refs 不等于断裂——自我叙事/承诺/复盘摘要本来就没有 L0 指针，旧逻辑一律判死；
  //   ② #seq 必须对照全量归档，旧实现只看最近 2000 行，13 天以前必然误判；
  //   ③ broken 可撤销：指针恢复后要改回 false（旧实现只写 true，误标永不解除）。
  try {
    const items = await store.scanAllMemory();
    const refs = await store.archiveRefIndex();
    // 库里出现过的 id（含冷存/压缩）都算有效指针：外链记忆、合并记忆都靠它
    const idSet = new Set(items.map((i) => String(i.id)));
    const refAlive = (r: string): boolean => {
      const s = String(r ?? '');
      if (!s) return false;
      // 非归档来源的标记（合成/导入/服务端）：不做归档校验，视为有效
      if (/^synthetic#/.test(s) || s === 'evening-summary' || /^file:\/\//.test(s)) return true;
      // 外链（平台2/平台1/网页）是内容来源，不是归档行号，永远不该判断裂
      if (/^https?:\/\//i.test(s)) return true;
      const withSeq = /^(.*\.jsonl)#(\d+)$/.exec(s);
      if (withSeq) {
        const name = String(withSeq[1]).replace(/^.*[\\/]/, '');
        const f = refs.get(String(withSeq[1])) ?? refs.get(name);
        const n = Number(withSeq[2]);
        return !!f && n >= 1 && n <= f.maxSeq;
      }
      const withOffset = /^(.*\.jsonl)#off=(\d+),len=(\d+)$/.exec(s);
      if (withOffset) {
        const name = String(withOffset[1]).replace(/^.*[\\/]/, '');
        const f = refs.get(String(withOffset[1])) ?? refs.get(name);
        return !!f && Number(withOffset[2]) + Number(withOffset[3]) <= f.bytes;
      }
      const bareSeq = /^#(\d+)$/.exec(s);
      if (bareSeq) {
        const n = Number(bareSeq[1]);
        for (const f of refs.values()) if (n <= f.maxSeq) return true;
        return false;
      }
      if (idSet.has(s)) return true;
      try {
        return Boolean(store.getMemory(s));
      } catch {
        return false;
      }
    };
    let cleared = 0;
    for (const m of items) {
      if (!m.derived) continue;
      const list = m.source_refs ?? [];
      // 没有指针：不算断裂（只记录，避免自我叙事被整层拉黑）
      if (!list.length) {
        if (m.provenance_broken) {
          store.patchMemory(m.id, { provenance_broken: false, provenance_note: 'no_refs_not_broken' });
          cleared++;
        }
        continue;
      }
      const alive = list.some((ref) => refAlive(ref));
      if (alive) {
        if (m.provenance_broken) {
          store.patchMemory(m.id, { provenance_broken: false });
          cleared++;
        }
      } else if (!m.provenance_broken) {
        store.patchMemory(m.id, { provenance_broken: true });
        out.provenanceRepaired++;
      }
    }
    out.provenanceCleared = cleared;
  } catch {
    /* ignore */
  }
  return out;
}

export async function runConsolidation(
  store: Store,
  opts: {
    now?: number;
    trigger?: 'manual' | 'scheduled';
    catchup?: boolean;
    /** 真实场景归纳（主模型）；不传或返回空串时降级为规则摘要 */
    summarize?: (texts: string[]) => Promise<string>;
    /** 真实认知提炼（L2 场景 → L3 认知）；不传则跳过 L3 */
    cognize?: (scenes: Array<{ text: string; pointers: string[] }>) => Promise<Array<{ text: string; pointers: string[] }>>;
  } = {},
): Promise<ConsolidationResult> {
  const t0 = Date.now();
  const now = opts.now ?? Date.now();
  const trigger = opts.trigger ?? 'manual';
  const catchup = opts.catchup === true;
  const errors: string[] = [];
  const runId = runIdOf(now);

  const dir = join(store.runtimeDir, 'consolidation');
  await mkdir(dir, { recursive: true });

  // 读取历史 run，做幂等
  const processed = new Set<string>();
  const history: RunRecord[] = [];
  if (existsSync(dir)) {
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.json'))) {
      // last.json 是最近一次运行的摘要（供接口展示），不是 RunRecord：读成 history 会因缺 processedL1 报 bad_run_record
      if (f === 'last.json') continue;
      try {
        const r = JSON.parse(await readFile(join(dir, f), 'utf8')) as RunRecord;
        if (!Array.isArray(r.processedL1)) throw new Error('missing processedL1');
        history.push(r);
        for (const id of r.processedL1) processed.add(id);
      } catch {
        errors.push(`bad_run_record:${f}`);
      }
    }
  }

  // 只取近 180 天、最多 1200 条**最新的**参与巩固（DESC，否则永远看不到新记忆）
  const mem = store.memorySince(now - 180 * DAY, 1200, 'desc');
  const live = mem.filter((m) => !m.cold && !m.superseded_by && !m.derived);

  /* ---------------- 阶段一：巩固（浅+深合并） ---------------- */

  let clusters = 0;
  let createdL2 = 0;
  let modelL2 = 0;
  let skippedProcessed = 0;
  const newlyProcessed: string[] = [];
  const createdIds: string[] = [];

  // 按 作用域 + 类型 分组；同组内要求 ≥3 条、跨天、且已处理过的不再算
  const groups = new Map<string, MemoryItem[]>();
  for (const m of live) {
    if (processed.has(m.id)) continue;
    const key = `${m.scope_type}:${m.scope_id}|${m.kind}`;
    const arr = groups.get(key) ?? [];
    arr.push(m);
    groups.set(key, arr);
  }

  for (const [key, items] of groups) {
    if (items.length < 3) continue;
    const groupDays = new Set(items.map((i) => new Date(i.mention_time).toISOString().slice(0, 10)));
    if (groupDays.size < 2) continue; // 必须跨时间分布
    // 2026-11-18：每簇 6 条 → 30 条，每组每夜最多 2 簇。
    // 旧参数下产能只有 6 条/夜，而新增约 36 条/夜，巩固永远追不上增量（713 条要 119 天）。
    const batchSize = Math.max(6, Math.min(60, Number(process.env.PERSONA_L2_BATCH ?? 30) || 30));
    const perGroup = Math.max(1, Math.min(4, Number(process.env.PERSONA_L2_GROUPS ?? 2) || 2));
    let pool = [...items].sort((a, b) => a.mention_time - b.mention_time);
    for (let round = 0; round < perGroup && pool.length >= 3; round++) {
      const accepted = pool.slice(0, batchSize);
      clusters++;
      // scope_id 本身可能带冒号（group:platform3:12345），只切第一个冒号，不能 split(':') 全拆
      const keyHead = key.split('|')[0];
      const keySep = keyHead.indexOf(':');
      const scopeType = keyHead.slice(0, keySep > 0 ? keySep : keyHead.length);
      const scopeId = keySep > 0 ? keyHead.slice(keySep + 1) : '';
      // 真实提炼：主模型把多条原话归纳成一段场景摘要；不可用时**不入库也不记账**
      let summary = '';
      if (opts.summarize) {
        try {
          summary = await opts.summarize(accepted.map((i) => i.text));
        } catch {
          summary = '';
        }
      }
      const modelUsed = summary.length >= 8;
      // 场景摘要本身也要过污染闸：模型可能把测试问句、自检提示、CQ 码或嵌套摘要写进来。
      const polluted =
        /自检消息|\[我说\]|\[CQ:|今天北京天气怎么样|你还记得我叫什么名字/.test(summary) ||
        /【场景记忆】|【记忆归纳】/.test(summary) ||
        summary.trim().length < 12;
      if (!modelUsed || polluted) {
        // 2026-11-18 修复：摘要失败/被污染只记账，**不写 processed**，下一夜同一批继续重试。
        // 旧实现把失败批次也塞进 processed，等于把这批记忆永久扔出巩固窗口。
        skippedProcessed += accepted.length;
        break;
      }
      const l2 = await store.addMemory({
        text: `【记忆归纳】${summary}`,
        kind: 'event',
        // L3 归纳只认 layer==='L2'；不写这一层，L3 永远不会执行
        layer: 'L2',
        scope_type: scopeType as MemoryItem['scope_type'],
        scope_id: scopeId,
        // 私聊/群聊的场景摘要要让当事人自己也能召回；只有 owner 库才是 owner_only。
        visibility: (scopeType === 'owner' ? 'owner_only' : 'scope') as MemoryItem['visibility'],
        // 第一条可能没有 subject，取组里第一个有主体的，避免把别人的场景塞给 owner。
        subject_id: (accepted.find((i) => i.subject_id)?.subject_id ?? null) as MemoryItem['subject_id'],
        source_refs: accepted.map((i) => i.id), // 指回 L1，白盒追溯
        mention_time: now,
        event_time: null,
        valid_range: null,
        w0: Math.max(...accepted.map((i) => i.w0)) * 0.9,
        load_bearing: Math.max(...accepted.map((i) => i.load_bearing)),
        flash: accepted.some((i) => i.flash),
        emotion: accepted[0].emotion,
        location: false,
        derived: true,
        model_used: modelUsed,
      });
      if (modelUsed) modelL2++;
      createdL2++;
      createdIds.push(l2.id);
      for (const i of accepted) newlyProcessed.push(i.id);
      pool = pool.slice(accepted.length);
    }
  }

  /* ---------------- 阶段一½：L3 认知提炼（多条 L2 场景 → 一条长期认知） ---------------- */
  let createdL3 = 0;
  const createdL3Ids: string[] = [];
  if (opts.cognize) {
    const scenes = store
      .memorySince(now - 90 * DAY, 400, 'desc')
      .filter((m) => m.derived && (m as unknown as { layer?: string }).layer === 'L2')
      .sort((a, b) => b.mention_time - a.mention_time)
      .slice(0, 24);
    if (scenes.length >= 3) {
      try {
        const out = await opts.cognize(scenes.map((m) => ({ text: m.text, pointers: m.source_refs ?? [] })));
        for (const c of out.slice(0, 3)) {
          const text = String(c.text ?? '').trim();
          if (text.length < 6 || text.length > 120) continue;
          const l3 = await store.addMemory({
            text: `[认知] ${text}`,
            kind: 'cognition' as MemoryItem['kind'],
            layer: 'L3',
            scope_type: 'owner',
            scope_id: 'main',
            visibility: 'owner_only',
            subject_id: 'owner',
            source_refs: c.pointers.slice(0, 6),
            mention_time: now,
            event_time: null,
            valid_range: null,
            w0: 2,
            load_bearing: 0.9,
            flash: false,
            emotion: { valence: 'neu', arousal: 0.3, label: '平静', source: 'rule' },
            location: false,
            derived: true,
            evidence_count: 2,
            recall_count: 0,
          });
          createdL3++;
          createdL3Ids.push(l3.id);
        }
      } catch (e) {
        errors.push('cognize_failed:' + (e instanceof Error ? e.message.slice(0, 60) : 'error'));
      }
    }
  }

  /* ---------------- 阶段二：清理与检测 ---------------- */

  // 2a 合并近重复：同 subject + 同 kind + 文本相似度 ≥0.85 → 合成一条，旧的 superseded（不物理删）
  let mergedDuplicates = 0;
  {
    // 只对近 60 天做去重（有界）；老数据由 L0 兜底，不参与每夜扫描。
    // 2026-11-29 修「假净化」：原实现把 derived（复盘/场景摘要）整个排除在去重之外，
    // 而库里 819 条 derived 才是重复大户（同一天同一件事被复盘多次），导致净化只截断不去重。
    const all = store.memorySince(now - 60 * DAY, 3000, 'desc');
    const live = all.filter((m) => !m.cold && !m.superseded_by);
    const byKey = new Map<string, MemoryItem[]>();
    for (const m of live) {
      // 审计 §3.4 #16：旧 key 只有 `subject|kind`，于是「群里别人说的同一件事」会和
      // 「主人私聊里说的同一件事」被合并成一条（文本一合、source_refs 一拼，作用域就被抹平了）。
      // 去重必须在同作用域 + 同可见性内做。
      const k = `${m.scope_type ?? ''}:${m.scope_id ?? ''}|${m.visibility ?? ''}|${m.subject_id ?? ''}|${m.kind}`;
      const arr = byKey.get(k) ?? [];
      arr.push(m);
      byKey.set(k, arr);
    }
    for (const arr of byKey.values()) {
      for (let i = 0; i < arr.length; i++) {
        const a = arr[i];
        if (a.superseded_by) continue;
        for (let j = i + 1; j < arr.length; j++) {
          const b = arr[j];
          if (b.superseded_by) continue;
          // 摘要类文本信息密度低、措辞漂移大：用字集合相似度 + 0.88 门槛，
          // 避免把两件不同的小事并掉，又能吃掉「同一段复盘换个说法」的重复。
          const summaryPair = isSummaryText(a.text) && isSummaryText(b.text);
          const sim = summaryPair ? charJaccard(a.text, b.text) : jaccard(a.text, b.text);
          const threshold = summaryPair ? 0.88 : a.derived && b.derived ? 0.9 : 0.85;
          if (sim < threshold) continue;
          const keep = Number(a.evidence_count ?? 1) >= Number(b.evidence_count ?? 1) ? a : b;
          const drop = keep === a ? b : a;
          keep.evidence_count = Math.max(1, Number(keep.evidence_count ?? 1)) + Math.max(1, Number(drop.evidence_count ?? 1));
          keep.merged_from = [...(keep.merged_from ?? []), drop.id, ...(drop.merged_from ?? [])];
          keep.source_refs = [...new Set([...keep.source_refs, ...drop.source_refs])];
          keep.w0 = Math.max(keep.w0, drop.w0);
          keep.recall_count = Math.max(0, Number(keep.recall_count ?? 0)) + Math.max(0, Number(drop.recall_count ?? 0));
          keep.last_seen_at = Date.now();
          drop.superseded_by = keep.id;
          store.putMemory(drop);
          store.putMemory(keep);
          mergedDuplicates++;
        }
      }
    }
  }

  // 2a-2 第二遍：跨 kind 的「同一句话」也算重复（同作用域+同主体）。
  // 原实现把 kind 拼进 key，于是同一条复盘被写成 event/commitment 两份就永远并不掉。
  {
    const all = store.memorySince(now - 60 * DAY, 3000, 'desc');
    const live = all.filter((m) => !m.cold && !m.superseded_by);
    const byScope = new Map<string, MemoryItem[]>();
    for (const m of live) {
      const k = `${m.scope_type ?? ''}:${m.scope_id ?? ''}|${m.visibility ?? ''}|${m.subject_id ?? ''}`;
      const arr = byScope.get(k) ?? [];
      arr.push(m);
      byScope.set(k, arr);
    }
    const norm = (s: string) => s.replace(/^\[(?:浓缩|复盘|刷视频|刷平台2|刷平台1)\]/g, '').replace(/[\s\p{P}]/gu, '');
    for (const arr of byScope.values()) {
      for (let i = 0; i < arr.length; i++) {
        const a = arr[i];
        if (a.superseded_by) continue;
        for (let j = i + 1; j < arr.length; j++) {
          const b = arr[j];
          if (b.superseded_by) continue;
          const same =
            norm(a.text) === norm(b.text) ||
            (isSummaryText(a.text) && isSummaryText(b.text) ? charJaccard(a.text, b.text) >= 0.93 : jaccard(a.text, b.text) >= 0.95);
          if (!same) continue;
          const keep = Number(a.evidence_count ?? 1) >= Number(b.evidence_count ?? 1) ? a : b;
          const drop = keep === a ? b : a;
          keep.evidence_count = Math.max(1, Number(keep.evidence_count ?? 1)) + Math.max(1, Number(drop.evidence_count ?? 1));
          keep.merged_from = [...(keep.merged_from ?? []), drop.id, ...(drop.merged_from ?? [])];
          keep.source_refs = [...new Set([...keep.source_refs, ...drop.source_refs])];
          keep.last_seen_at = Date.now();
          drop.superseded_by = keep.id;
          store.putMemory(drop);
          store.putMemory(keep);
          mergedDuplicates++;
        }
      }
    }
  }

  let coldDuplicates = 0;
  {
    const all = store.memorySince(now - 60 * DAY, 800, 'desc');
    const seen: MemoryItem[] = [];
    for (const m of all) {
      if (m.cold || m.derived) continue;
      const dup = seen.find((s) => jaccard(s.text, m.text) > 0.95 && s.scope_id === m.scope_id);
      if (dup) {
        m.cold = true;
        m.w0 = 0;
        coldDuplicates++;
        store.putMemory(m);
      } else {
        seen.push(m);
      }
    }
  }

  let forgottenCold = 0;
  let forgottenPurged = 0;
  try {
    let vv: Record<string, unknown> = {};
    try {
      const j = JSON.parse(await readFile(join(store.memoryRoot, 'settings.json'), 'utf8')) as { values?: Record<string, unknown> };
      vv = j.values ?? (j as Record<string, unknown>);
    } catch { /* 没设置就用默认 */ }
    if (vv['memory.forgetEnabled'] !== false) {
      const r = await forgetSweep(store, vv, now);
      forgottenCold = r.compressed;
      forgottenPurged = r.purged;
    }
  } catch { /* 遗忘失败不阻断巩固 */ }

  let purgedComments = 0;
  try {
    purgedComments = await store.purgeExpiredCommentTemp(48);
  } catch (e) {
    errors.push(`purge_comment_temp:${String(e)}`);
  }

  let prunedMedia = 0;
  try {
    const media = await store.loadMediaEntries();
    const keep = media.filter((m) => (m.summary ?? '').trim().length >= 8);
    prunedMedia = media.length - keep.length;
    if (prunedMedia) await store.saveMediaFiles(keep);
  } catch (e) {
    errors.push(`prune_media:${String(e)}`);
  }

  let perceptionCards = 0;
  let personBook: import('./persons.ts').PersonBook | null = null;
  try {
    perceptionCards = await updatePerceptionCards(store);
    // 3.9 五维感知卡：只在夜间汇总（白天只写条目）
    const { PersonBook } = await import('./persons.ts');
    personBook = new PersonBook(store.memoryRoot);
    const agg = await personBook.aggregateCards();
    perceptionCards = Math.max(perceptionCards, agg.updated);
    // 人物卡也进入衰减：低互动卡保留席位、压缩细节；不物理删卡。
    await personBook.decayCards({ maxCards: 3000 });
    // 群聊卡同样衰减，但只按群维度；不写侧写、不并入人物卡。
    const { GroupBook } = await import('./groups.ts');
    await new GroupBook(store.memoryRoot).decayCards();
  } catch (e) {
    errors.push(`perception:${String(e)}`);
  }

  let familiarityDecayed = 0;
  try {
    const persons = await store.loadPersons();
    for (const [id, p] of Object.entries(persons)) {
      const before = p.familiarity;
      const days = Math.max(0, (now - p.last_seen) / DAY);
      // 缓慢回落、设下限 0.15：老熟人隔很久回来仍比陌生人亲
      p.familiarity = Math.max(0.15, before * Math.pow(0.998, days));
      if (p.familiarity !== before) familiarityDecayed++;
      persons[id] = p;
    }
    if (familiarityDecayed) await store.savePersons(persons);
    // 人物卡留存分回写记忆档案：卡与记忆使用同一份 familiarity，不再各算各的。
    if (personBook) await personBook.syncToPersons(store);
  } catch (e) {
    errors.push(`familiarity:${String(e)}`);
  }

  // 人格漂移检测：仅告警，不自动回滚
  let driftWarning: string | null = null;
  try {
    const kernel = await store.loadKernel();
    const updatedAt = Number((kernel as { updatedAt?: number }).updatedAt ?? 0);
    if (updatedAt && now - updatedAt > 30 * DAY) {
      driftWarning = `Kernel 已 ${Math.round((now - updatedAt) / DAY)} 天未变，建议检查漂移`;
    }
  } catch (e) {
    errors.push(`drift:${String(e)}`);
  }

  // 第三阶段：人格漂移检测 + 隐私复核 + 断裂溯源修复（3.14）
  let phaseCResult: PhaseCResult = { drift: null, privacyRechecked: 0, provenanceRepaired: 0 };
  try {
    const kernel = await store.loadKernel();
    const personaRoot = (kernel as { root?: string }).root ?? store.personaRoot;
    let privacyOn = true;
    try {
      const { readFile: rf } = await import('node:fs/promises');
      const raw = await rf(join(store.memoryRoot, 'settings.json'), 'utf8');
      const cfg = JSON.parse(raw) as { values?: Record<string, unknown> };
      privacyOn = cfg.values?.['privacy.nightReview'] !== false;
    } catch {
      privacyOn = true;
    }
    phaseCResult = await phaseC(store, personaRoot, { privacy: privacyOn });
    if (phaseCResult.drift) {
      driftWarning = `人格漂移：${phaseCResult.drift.dim} 人格值 ${phaseCResult.drift.persona} vs 近期行为 ${phaseCResult.drift.behavior}（差 ${phaseCResult.drift.delta}），建议复核`;
    }
  } catch (e) {
    errors.push(`phaseC:${String(e)}`);
  }

  const result: ConsolidationResult = {
    runId,
    at: now,
    durationMs: Date.now() - t0,
    trigger,
    catchup,
    phaseA: { clusters, createdL2, skippedProcessed },
    phaseL3: { createdL3, ids: createdL3Ids },
    phaseB: { coldDuplicates, mergedDuplicates, purgedComments, prunedMedia, familiarityDecayed, driftWarning, perceptionCards, forgottenCold, forgottenPurged },
    phaseC: phaseCResult,
    errors,
  };

  // 进化沙盒自动跑一次（开关 + 时间窗 + 每周上限；低风险达标才自动采纳，其余 pending）
  try {
    const { maybeAutoEvolve, onlineRun } = await import('./evolve.ts');
    const { SettingsStore } = await import('./settings.ts');
    const ectx = { store, settings: new SettingsStore(store.memoryRoot) };
    const auto = await maybeAutoEvolve(ectx, { now });
    result.evolution = { autoRan: auto.ran, reason: auto.reason, proposalId: auto.proposalId, adopted: auto.adopted === true, adoptReason: auto.adoptReason };
    // 已采纳的提议：每次巩固记一条线上分数（连续无退化才 stable；连续退化到阈值会自动回滚并暂停）
    try {
      const on = await onlineRun(ectx, { now });
      if (on.ok) {
        result.evolution.online = on.results.map((r) => ({ id: r.id, score: r.score, degraded: r.degraded, status: r.status }));
        result.evolution.autoRollback = on.results.filter((r) => r.autoRolledBack).map((r) => r.id);
      }
    } catch (e) {
      result.evolution.reason = `${result.evolution.reason};online:${String(e).slice(0, 120)}`;
    }
  } catch (e) {
    result.evolution = { autoRan: false, reason: `error:${String(e).slice(0, 160)}` };
  }

  // 记忆反哺人格（记忆卫生：不受 evo.enabled / evo.paused 影响，巩固成功就照跑一次）
  try {
    const { applyPersonalityFeedback } = await import('./personalityfeedback.ts');
    const fb = await applyPersonalityFeedback({ store }, { now });
    const info = {
      ok: fb.ok,
      written: fb.written,
      applied: (fb.applied ?? []).map((a) => ({ dim: a.adaptiveDim, from: a.from, to: a.to, delta: a.delta })),
      version: fb.version ?? null,
      skipped: fb.skipped ?? '',
      summary: fb.summary ?? '',
    };
    if (result.evolution) result.evolution.feedback = info;
    else result.evolution = { autoRan: false, reason: 'skipped', feedback: info };
  } catch (e) {
    const info = { ok: false, written: false, error: String(e).slice(0, 160) };
    if (result.evolution) result.evolution.feedback = info;
    else result.evolution = { autoRan: false, reason: 'error', feedback: info };
  }

  // run 记录（幂等基础 + 可观测）
  const rec: RunRecord = {
    runId,
    at: now,
    processedL1: [...new Set([...newlyProcessed, ...(history.at(-1)?.processedL1 ?? [])])],
    createdL2: createdIds,
    summary: `cluster=${clusters} l2=${createdL2} l2_model=${modelL2} dup=${coldDuplicates} media=${prunedMedia}`,
  };
  await writeJsonAtomic(join(dir, `${runId}.json`), rec, { pretty: true });
  await writeJsonAtomic(join(dir, 'last.json'), result, { pretty: true });

  await store.audit({
    at: now,
    type: 'evolve',
    scope: 'consolidation',
    detail: { ...result, phaseB: { ...result.phaseB }, trigger, catchup },
  });

  return result;
}

/** 最近一次巩固摘要（UI 状态栏用） */
export async function lastConsolidation(store: Store): Promise<ConsolidationResult | null> {
  const p = join(store.runtimeDir, 'consolidation', 'last.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(await readFile(p, 'utf8')) as ConsolidationResult;
  } catch {
    return null;
  }
}

export type { PersonProfile };

/**
 * 遗忘清扫（2026-11-11 新增）：不再只等「90 天」那一个硬阈值。
 *
 * 判据 = 时间 + 可见权重（visibleWeight 里已经含指数衰减、flash、强化、热度）：
 *   - 陌生人：超过 min(compressAfterDays, 7) 天就压缩；
 *   - 熟人 / 创建者：超过 compressAfterDays（默认 21 天）或热度低于 compressBelowWeight（默认 0.5）就压缩；
 *   - 压缩 = 只留开头/结尾/关键句，细节丢弃（原文还在 L0 归档里，索引层不再回原文）；
 *   - 已压缩的陌生人片段，超过 purgeAfterDays 且仍是陌生人 → 从索引彻底删除。
 * 常驻调用：consolidate 夜间会跑一次；channels 的 idleLoop 另外每 2 小时跑一次，避免「记忆只增不减」。
 */
export async function forgetSweep(
  store: Store,
  values: Record<string, unknown> = {},
  now = Date.now(),
): Promise<{ compressed: number; purged: number; hibernated: number }> {
  const DAY_MS = 86_400_000;
  const coldDays = Math.max(7, Number(values['memory.coldAfterDays'] ?? 90));
  const purgeDays = Math.max(coldDays, Number(values['memory.purgeAfterDays'] ?? 365));
  // 用户口径 2026-11-11：最短压缩日 7 天；压缩强度随权重下降逐级加深（权重越低剩得越少）。
  const afterDays = Math.max(7, Math.min(coldDays, Number(values['memory.compressAfterDays'] ?? 7)));
  const belowWeight = Math.max(0.05, Math.min(2, Number(values['memory.compressBelowWeight'] ?? 0.35)));
  let compressed = 0;
  let purged = 0;
  let hibernated = 0;
  const persons = await store.loadPersons().catch(() => ({} as Record<string, PersonProfile>));
  // scanAllMemory 是 async：原来这里漏了 await，整个遗忘段每夜都在 try/catch 里静默失败（compressed 恒 0 的根因）
  const all = await store.scanAllMemory();
  // 单次清扫的压缩上限：刷视频类历史记忆在第一次按真实半衰期计算时会「集中到期」，
  // 一次压几百条既不像人（人是一点点忘），也难回滚。分多次慢慢淡出更接近真实遗忘。
  const MAX_COMPRESS_PER_SWEEP = Math.max(20, Number(values['memory.compressPerSweep'] ?? 150));
  // 每轮最多彻底忘掉多少条：一次删太多不像人（人是一点点忘），也避免 SQLite 大事务抖动
  const MAX_FORGET_PER_SWEEP = Math.max(20, Number(values['memory.forgetPerSweep'] ?? 200));
  for (const m of all) {
    if (compressed >= MAX_COMPRESS_PER_SWEEP) break;
    // derived（场景摘要/复盘）也应当随时间变淡，否则高层摘要一旦写坏就永久霸榜；
    // 但它们代表已巩固的知识，给 3 倍宽限期，且不参与永远删除。
    const derived = Boolean(m.derived);
    if (m.flash || Number(m.load_bearing ?? 1) >= 2 || Number(m.recall_count ?? 0) >= 3) continue;
    const emo = m.emotion as unknown as { arousal?: number } | undefined;
    // 高唤醒/强情绪的记忆按“深刻片段”保留完整，不参与压缩
    if (Number(emo?.arousal ?? 0) >= 0.7) continue;
    // 情绪把半衰期拉得很长（≈90 天以上）的也算「刻骨铭心」，先不压；细节留给它自己慢慢淡
    if (effectiveHalfLife(m) >= 90) continue;
    const person = persons[String(m.subject_id ?? '')];
    const familiarity = Number(person?.familiarity ?? 1);
    const stranger = Boolean(m.subject_id) && familiarity < 0.3;
    // 用户口径 2026-11-11：刷视频/刷平台1这类被动信息「第二天基本记不得」，
    // 衰减与压缩都要比正常对话快得多——按来源给年龄乘一个倍率，倍率高=更快变淡/更快压到很短。
    // 2026-12-05 修：原正则只认「刷视频」，而她写的是「[刷平台1]…观后感」，等于从没命中过，
    // 设置页写着「6 倍速」，实际刷过的视频和普通记忆一样慢；现在按前缀/观后感/来源标记都认。
    const watchText = String(m.text ?? '').replace(/^\s*(\[浓缩\]\s*)+/, '');
    const isWatchSource =
      /^\s*\[?刷(?:平台1|平台2|视频)/.test(watchText) ||
      /观后感/.test(watchText) ||
      /watch|刷视频|platform1_watch|video_watch/i.test(String((m as unknown as Record<string, unknown>).kind ?? ''));
    // 真实半衰期：刷到的视频 ~1.5 天、陌生人闲聊 ~10 天、自己做的 ~30 天、关系/承诺更长；
    // 情绪越强越黏。用 45/半衰期 当作「年龄倍率」，比写死 6 倍更贴近每类记忆的真实寿命。
    const baseWatchFactor = Math.max(1, Number(values['memory.watchDecayFactor'] ?? 6));
    const half = Math.max(0.2, effectiveHalfLife(m));
    const watchFactor = isWatchSource ? Math.max(baseWatchFactor, Math.min(40, 45 / half)) : 1;
    const last = Number(m.last_seen_at ?? m.mention_time ?? m.created_at ?? 0);
    const realAgeDays = (now - last) / DAY_MS;
    const ageDays = realAgeDays * watchFactor;
    // derived 摘要：至少 3 倍压缩宽限期才动，避免刚生成的场景记忆立刻被截断。
    if (derived && ageDays < afterDays * 3) continue;
    // 记忆休眠（此前只有配置、没有实现）：群聊/私聊的普通记忆超过休眠天数后
    // 退出检索层（cold），但保留索引行与 L0 归档，需要时仍可恢复；核心/派生不参与。
    const hibernateDays =
      m.scope_type === 'group'
        ? Math.max(1, Number(values['memory.hibernateGroupDays'] ?? 30))
        : m.scope_type === 'private'
          ? // 陌生人：聊过就淡，最多留 21 天就退出检索层（好友/主人仍按设置的天数）
            stranger
            ? Math.min(21, Math.max(1, Number(values['memory.hibernatePrivateDays'] ?? 60)))
            : Math.max(1, Number(values['memory.hibernatePrivateDays'] ?? 60))
          : 0;
    if (hibernateDays > 0 && !derived && ageDays >= hibernateDays && !m.cold) {
      m.cold = true;
      store.putMemory(m);
      await store
        .audit({ at: now, type: 'hibernate', scope: `${m.scope_type}:${m.scope_id}`, detail: { id: m.id, ageDays: Math.round(ageDays), hibernateDays } })
        .catch(() => undefined);
      hibernated++;
      continue;
    }
    const meta = m as unknown as Record<string, unknown>;
    // 退出检索（cold）后再过一段「忘干净期」，索引行彻底删除；原文在 memory-original 冷备里。
    // 不删：主人作用域、关系/人物/承诺/约束、核心承重、闪光记忆、派生摘要。
    const protectedKind = ['relationship', 'person', 'commitment', 'constraint'].includes(String(m.kind ?? ''));
    const coreish =
      protectedKind ||
      m.scope_type === 'owner' ||
      Number(m.load_bearing ?? 1) >= 2 ||
      Boolean(m.flash);
    // 0 = 退出检索的下一轮清扫就彻底忘掉（默认）；想留一点缓冲可调大。
    const forgetAfterDays = Math.max(0, Number(values['memory.forgetAfterDays'] ?? 0));
    if (!coreish && !derived && m.cold === true && realAgeDays >= hibernateDays + forgetAfterDays && purged < MAX_FORGET_PER_SWEEP) {
      await archiveOriginal(store, m);
      await store
        .audit({ at: now, type: 'delete', scope: `${m.scope_type}:${m.scope_id}`, detail: { mode: 'forget', id: m.id, ageDays: Math.round(realAgeDays), coldDays: Math.round(realAgeDays - hibernateDays), forgetAfterDays } })
        .catch(() => undefined);
      if (store.deleteMemory(m.id)) { purged++; continue; }
    }
    // 温度：越低越该被压缩。核心记忆在上面的 guard 里已经排除了，这里不设托底。
    const heat = visibleWeight(m, now);
    /** 压缩等级：权重高→轻度；权重低→重度；年龄越久也加深（但不额外删条目） */
    let tier = heat >= 0.5 ? 0 : heat >= 0.25 ? 1 : 2;
    if (ageDays >= afterDays * 3) tier = Math.max(tier, 2);
    else if (ageDays >= afterDays * 2) tier = Math.max(tier, 1);
    const prevTier = Number(meta.compressed_tier ?? -1);
    if (meta.compressed === true) {
      // 已经压过：只有权重掉到更低一档时才再压一层（渐进变淡，不是一次砍没）。
      // 刷视频例外：到了重度档就一次性收成「只记得刷过《标题》」，哪怕之前已经被压成长片段。
      const alreadyGist = /^\[浓缩\] 刷到《.*具体内容记不清了/.test(m.text);
      if (prevTier >= tier && !(isWatchSource && tier >= 2 && !alreadyGist)) continue;
      await archiveOriginal(store, m);
      m.text = compactMemoryText(m.text, tier, { gist: isWatchSource });
      meta.compressed_tier = tier;
      meta.compressed_at = now;
      meta.compressed_heat = Math.round(heat * 1000) / 1000;
      store.putMemory(m);
      compressed++;
      continue;
    }
    // 刷视频类：至少留满 1 天再压（「第二天基本记不得」），而不是两小时就压；
    // 其余类型：没到 compressAfterDays（默认 7 天）一律不压——哪怕 w0 很低、权重算出来已经很小。
    // 2026-12-05 修：原来 heat < belowWeight 没有年龄下限，w0=0 的条目一入库就被压成 [浓缩]。
    const minAgeDays = isWatchSource ? 1 : afterDays;
    if (realAgeDays < minAgeDays) continue;
    const shouldCompress = ageDays >= afterDays || heat < belowWeight;
    if (!shouldCompress) continue;
    await archiveOriginal(store, m);
    m.text = compactMemoryText(m.text, tier, { gist: isWatchSource });
    m.w0 = Math.min(Number(m.w0 ?? 1), 2);
    meta.compressed = true;
    meta.compressed_tier = tier;
    meta.compressed_at = now;
    meta.compressed_heat = Math.round(heat * 1000) / 1000;
    store.putMemory(m);
    compressed++;
  }
  if (compressed + purged > 0) {
    try { store.vacuumMemoryDb(); } catch { /* 回收失败不影响后续 */ }
  }
  return { compressed, purged, hibernated };
}
