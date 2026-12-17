/**
 * 性格演化（缓慢、可回溯、有上限）
 *
 * 与 evolve.ts 的分工：
 *  - evolve.ts 调的是**系统参数**（检索条数、预算），跑沙盒基准分；
 *  - 这里调的是**她自己**：从最近几天真实经历过的片段里，提炼「这段时间反复表现出的倾向」，
 *    写进 runtime/evolved-traits.json，再进对话/主动消息的人格块。
 *
 * 硬约束（防跑偏，也防把它变成又一个会无限膨胀的档案）：
 *  - 最多 6 条，每条 ≤14 字；
 *  - 必须有跨天、多次出现的证据；只出现一次的不要；
 *  - 只写「倾向」，不写计划/目标（那是 goals.json 的事）、不写空泛夸奖；
 *  - 她自己说出口的话（subject_id==='self'）不参与提炼，避免自我强化回声；
 *  - 没再出现的旧条目 hits-1，掉到 0 就淡出，不会越积越多；
 *  - 每天最多提炼 1 次（traits-evolve.json 日闸）。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface EvolvedTrait {
  text: string;
  firstAt: number;
  lastSeenAt: number;
  /** 证据强度：被模型连续保留下来的次数 */
  hits: number;
}

interface TraitsFile {
  updatedAt?: number;
  day?: string;
  traits?: EvolvedTrait[];
}

export const MAX_TRAITS = 6;
const FILE = 'evolved-traits.json';

const norm = (s: string): string => String(s ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').toLowerCase();

function similar(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 5 && y.length >= 5 && (x.includes(y) || y.includes(x))) return true;
  // 字符重合度：处理「跟人聊天会记很久」/「被人晾着会记很久」这类改写
  const set = new Set(x.split(''));
  const hit = y.split('').filter((c) => set.has(c)).length;
  return hit / Math.max(x.length, y.length) >= 0.7;
}

export async function readEvolvedTraits(runtimeDir: string): Promise<EvolvedTrait[]> {
  try {
    const j = JSON.parse(await readFile(join(runtimeDir, FILE), 'utf8')) as TraitsFile;
    const list = Array.isArray(j?.traits) ? j.traits : [];
    return list
      .filter((t) => t && String(t.text ?? '').trim() && Number(t.hits ?? 0) > 0)
      .sort((a, b) => Number(b.hits ?? 0) - Number(a.hits ?? 0) || Number(b.lastSeenAt ?? 0) - Number(a.lastSeenAt ?? 0))
      .slice(0, MAX_TRAITS);
  } catch {
    return [];
  }
}

/** 进 prompt 的一行：只给 3 条，避免人格块越来越长 */
export function evolvedTraitsLine(traits: EvolvedTrait[]): string {
  const list = (Array.isArray(traits) ? traits : [])
    .filter((t) => Number(t.hits ?? 0) > 0)
    .slice(0, 3)
    .map((t) => String(t.text ?? '').trim())
    .filter(Boolean);
  if (!list.length) return '';
  return `[你这段时间长出来的性格] ${list.join('；')}（真实经历塑造的，会影响你怎么说话；不用解释，也不要一次全说出来）`;
}

/**
 * 模型给出的整张表 → 与旧表合并。
 * 留下的 hits+1；新出现的 hits=1；没再被提到的 hits-1（掉到 0 淡出）。
 */
export function mergeTraitTable(oldList: EvolvedTrait[], incoming: string[], now: number): EvolvedTrait[] {
  const clean = (Array.isArray(incoming) ? incoming : [])
    .map((x) => String(x ?? '').replace(/[\s"'“”「」]/g, '').trim())
    .filter((x) => x.length >= 2 && x.length <= 18)
    .filter((x) => !/(想装|想试|想学|想做|计划|目标|明天|下次)/.test(x))
    // 空泛夸奖不是性格（「对可爱的东西没抵抗力」这种带具体对象的保留）
    .filter((x) => !/^(很|挺|超)?(善良|聪明|可爱|温柔|漂亮|优秀|完美|有趣|活泼|开朗)$/.test(x))
    .slice(0, MAX_TRAITS);
  const next: EvolvedTrait[] = [];
  for (const text of clean) {
    const prev = oldList.find((t) => similar(t.text, text));
    if (next.some((t) => similar(t.text, text))) continue;
    next.push({
      text,
      firstAt: Number(prev?.firstAt ?? now),
      lastSeenAt: now,
      hits: Math.max(1, Number(prev?.hits ?? 0) + 1),
    });
  }
  if (!next.length) return oldList;
  // 模型没再提、但证据还硬的旧条目：先减一格，别因为一次模型抽风就丢
  for (const t of oldList) {
    if (next.some((x) => similar(x.text, t.text))) continue;
    const hits = Number(t.hits ?? 0) - 1;
    if (hits > 0) next.push({ ...t, hits });
  }
  return next
    .sort((a, b) => Number(b.hits ?? 0) - Number(a.hits ?? 0) || Number(b.lastSeenAt ?? 0) - Number(a.lastSeenAt ?? 0))
    .slice(0, MAX_TRAITS);
}

export async function writeEvolvedTraits(runtimeDir: string, day: string, traits: EvolvedTrait[], now = Date.now()): Promise<void> {
  const payload: TraitsFile = { updatedAt: now, day, traits: traits.slice(0, MAX_TRAITS) };
  await writeFile(join(runtimeDir, FILE), JSON.stringify(payload, null, 2), 'utf8');
}

/** 提炼用的提示词：素材是真实经历，不是目标池 */
export function traitPrompt(name: string, memories: string, current: EvolvedTrait[]): Array<{ role: 'system' | 'user'; content: string }> {
  const old = current.length ? current.map((t) => `- ${t.text}（已被验证 ${t.hits} 次）`).join('\n') : '（还没有）';
  return [
    {
      role: 'system',
      content: [
        `你是「${name || '她'}」。现在是夜里独处，不是聊天，也不是列计划。`,
        '你在回看这几天自己真实经历过的片段，判断：这段时间我反复表现出哪些稳定的脾气/偏好/反应方式？',
        '只输出一个 JSON 对象：{"traits":["...","..."]}，不要解释、不要 markdown。',
        '规则：',
        '1. 最多 6 条，每条 ≤14 字，写成「你这段时间的样子」，例如「被人晾着会记很久」「对甜食没抵抗力」「越来越爱研究剪辑节奏」。',
        '2. 每条至少要有 2 条不同记忆、跨天支撑；只出现一次的不要写。',
        '3. 已经成立、这轮仍然成立的旧条目要保留（可以改写得更准）；已经不成立的删掉。',
        '4. 不要写「想装/想试/想学/想做」这类计划或目标（那是目标池的事）；不要写「善良/聪明/可爱」这类空泛夸奖；不要编造素材里没有的事。',
        '5. 如果这几天的素材还看不出稳定倾向，就输出 {"traits":[]}，宁缺毋滥。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `已有的性格（验证次数）：\n${old}\n\n最近几天的真实片段：\n${memories || '（无）'}`,
    },
  ];
}
