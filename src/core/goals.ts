/**
 * 目标池（她想做什么）：让「主动」从「挑一个动作」升级成「心里有件还没做完的事」。
 *
 * 设计原则（2026-11-23）：
 *  - 纯逻辑，不依赖 Engine/模型：模型输出怎么来、怎么落盘由 pipeline 决定，这里只做校验与合并。
 *  - 只接受结构化 JSON：本地小模型最容易在这里胡说，schema 不过就整条丢弃，不猜、不补。
 *  - 硬配额：新增目标每天 ≤2、未完成目标 ≤6，防止目标池变成许愿池。
 *  - 每条目标必须能指出来源（哪条驱力 / 哪段记忆），凭空写的「我想成为宇宙之王」直接拒。
 *  - 只读展示给对话用（goalsBrief），不直接触发任何外部动作：行动权仍在 pipeline / 主人。
 */

export type GoalKind = 'want' | 'learn' | 'fix' | 'social' | 'question';

export interface Goal {
  id: string;
  /** 想做什么（一句话，≤60 字） */
  text: string;
  kind: GoalKind;
  /** 驱动来源：驱力名 + 数值，或记忆条 id；没有来源 = 丢弃 */
  from: string;
  /** 下一步（具体、可执行的一小步，≤40 字） */
  next: string;
  status: 'open' | 'doing' | 'done' | 'dropped';
  /** 创建时间、最后推进时间 */
  at: number;
  touchedAt: number;
  /** 到期自动放弃（天） */
  ttlDays: number;
  /** 完成/放弃原因 */
  note?: string;
}

export interface GoalPatch {
  /* 模型一次自省的输出：新增 / 推进 / 放弃 */
  add?: unknown;
  advance?: unknown;
  drop?: unknown;
}

export interface MergeResult {
  goals: Goal[];
  added: number;
  advanced: number;
  dropped: number;
  rejected: Array<{ text: string; why: string }>;
}

const KINDS: GoalKind[] = ['want', 'learn', 'fix', 'social', 'question'];
const MAX_OPEN = 6;
const MAX_ADD_PER_DAY = 4;

function oneLine(x: unknown, max: number): string {
  return String(x ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** 从可能是「JSON / 带围栏的 JSON / 前后有废话的 JSON」里抠出对象 */
export function extractJson(text: string): unknown {
  const raw = String(text ?? '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** 校验单条新增目标：来源必须给、文本必须短、kind 必须在白名单 */
export function validateGoal(raw: unknown, now: number): { ok: true; goal: Goal } | { ok: false; why: string; text: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, why: 'not_object', text: '' };
  const o = raw as Record<string, unknown>;
  const text = oneLine(o.text ?? o.goal ?? o.want, 60);
  if (!text) return { ok: false, why: 'empty_text', text: '' };
  if (isMetaGoalText(text)) return { ok: false, why: 'meta_text', text };
  const from = oneLine(o.from ?? o.drive ?? o.why ?? o.source, 60);
  // 没有来源的愿望不许进池：这是「她想」和「胡说」的分界线
  if (!from) return { ok: false, why: 'no_source', text };
  const kindRaw = oneLine(o.kind, 10);
  const kind = (KINDS as string[]).includes(kindRaw) ? (kindRaw as GoalKind) : 'want';
  const next = oneLine(o.next ?? o.step, 40) || '先想清楚第一步要做什么';
  const ttl = Math.max(3, Math.min(30, Math.round(Number(o.ttlDays ?? 14) || 14)));
  return {
    ok: true,
    goal: {
      id: `g-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      text,
      kind,
      from,
      next,
      status: 'open',
      at: now,
      touchedAt: now,
      ttlDays: ttl,
    },
  };
}

function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 6 && y.length >= 6 && (x.includes(y) || y.includes(x)));
}

/**
 * 模型偶尔会把「材料中未提及」这类元话术原样写成目标（12-02 就出现过），
 * 这不是她想要的事，直接拦掉，别让它进目标池、再被主动消息念出来。
 */
export function isMetaGoalText(t: string): boolean {
  return /材料中未提及|未提及|没有提到|（无）|^无$|^无[，。\s]|^暂无|^没有$/.test(String(t ?? '').trim());
}

/** 目标去重：除了完全包含，也要拦住「同一个梗换个说法」（梅姨脑洞 11-30 / 12-04 复现） */
function similarText(a: string, b: string): boolean {
  if (sameText(a, b)) return true;
  const norm = (s: string) => s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (x.length < 6 || y.length < 6) return false;
  const grams = (s: string): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(x);
  const B = grams(y);
  if (!A.size || !B.size) return false;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size) >= 0.6;
}

/**
 * 给主动消息挑一个「最近心里挂着的事」当由头（纯函数，便于单测）。
 * open/doing 里按 kind 优先级轮换：想装/想试(fix) > 想去做(want) > 好奇(question) > 想社交(social)。
 * 7 天内当过一次由头的先让位，避免每天念同一件事。
 */
export function pickGoalForOpener(
  goals: Array<{ id?: string; text?: string; next?: string; kind?: string; status?: string; at?: number }>,
  said: Record<string, number>,
  now: number,
): { id: string; text: string; next?: string; kind?: string } | null {
  const weekAgo = now - 7 * 86_400_000;
  const rank = (k?: string): number => (k === 'fix' ? 0 : k === 'want' ? 1 : k === 'question' ? 2 : k === 'social' ? 3 : 4);
  const cand = (Array.isArray(goals) ? goals : [])
    .filter((g) => g && String(g.text ?? '').trim().length >= 4)
    .filter((g) => g.status === 'open' || g.status === 'doing')
    .filter((g) => !isMetaGoalText(String(g.text ?? '')))
    .filter((g) => !(Number(said[String(g.id ?? '')] ?? 0) > weekAgo))
    .sort((a, b) => rank(a.kind) - rank(b.kind) || Number(b.at ?? 0) - Number(a.at ?? 0));
  const pick = cand[0];
  if (!pick?.id || !pick.text) return null;
  return { id: String(pick.id), text: String(pick.text).slice(0, 40), next: String(pick.next ?? '').slice(0, 40), kind: pick.kind };
}

/** 合并一次自省结果：新增受配额与去重限制，推进只改已有目标，放弃要带理由 */export function mergeGoals(existing: Goal[], patch: GoalPatch | null, now: number): MergeResult {
  const rejected: Array<{ text: string; why: string }> = [];
  const goals = (Array.isArray(existing) ? existing : []).slice();
  let added = 0;
  let advanced = 0;
  let dropped = 0;

  const open = () => goals.filter((g) => g.status === 'open' || g.status === 'doing');
  // 每日配额只算「还在办的新目标」：已经完成/放弃的不该继续占额度
  const addedToday = goals.filter((g) => g.at >= now - 86_400_000 && (g.status === 'open' || g.status === 'doing')).length;

  const adds = Array.isArray(patch?.add) ? (patch as { add: unknown[] }).add : [];
  for (const item of adds.slice(0, 4)) {
    if (addedToday + added >= MAX_ADD_PER_DAY) {
      rejected.push({ text: oneLine((item as Record<string, unknown>)?.text, 40), why: 'daily_quota' });
      continue;
    }
    if (open().length + added >= MAX_OPEN) {
      rejected.push({ text: oneLine((item as Record<string, unknown>)?.text, 40), why: 'open_cap' });
      continue;
    }
    const v = validateGoal(item, now);
    if (!v.ok) {
      rejected.push({ text: v.text, why: v.why });
      continue;
    }
    if (goals.some((g) => similarText(g.text, v.goal.text) && (g.status === 'open' || g.status === 'doing'))) {
      rejected.push({ text: v.goal.text, why: 'duplicate' });
      continue;
    }
    goals.push(v.goal);
    added++;
  }

  const adv = Array.isArray(patch?.advance) ? (patch as { advance: unknown[] }).advance : [];
  for (const item of adv.slice(0, 6)) {
    const o = (item ?? {}) as Record<string, unknown>;
    const byId = oneLine(o.id, 40);
    const byText = oneLine(o.text ?? o.goal, 60);
    const g = byId ? goals.find((x) => x.id === byId) : byText ? goals.find((x) => sameText(x.text, byText)) : undefined;
    if (!g || g.status === 'done' || g.status === 'dropped') continue;
    const next = oneLine(o.next ?? o.step, 40);
    if (next) g.next = next;
    g.status = 'doing';
    g.touchedAt = now;
    advanced++;
  }

  const drops = Array.isArray(patch?.drop) ? (patch as { drop: unknown[] }).drop : [];
  for (const item of drops.slice(0, 6)) {
    const o = (item ?? {}) as Record<string, unknown>;
    const byId = oneLine(o.id, 40);
    const byText = oneLine(o.text ?? o.goal, 60);
    const g = byId ? goals.find((x) => x.id === byId) : byText ? goals.find((x) => sameText(x.text, byText)) : undefined;
    if (!g || g.status === 'done' || g.status === 'dropped') continue;
    const why = oneLine(o.why ?? o.note, 60);
    if (!why) {
      rejected.push({ text: g.text, why: 'drop_without_reason' });
      continue;
    }
    g.status = 'dropped';
    g.note = why;
    g.touchedAt = now;
    dropped++;
  }

  // 过期清理：超过 ttlDays 没推进就自己淡出（不是失败，是「这事她不惦记了」）
  for (const g of goals) {
    if (g.status === 'done' || g.status === 'dropped') continue;
    if (now - g.touchedAt > g.ttlDays * 86_400_000) {
      g.status = 'dropped';
      g.note = '太久没推进，自己淡了';
    }
  }

  return { goals, added, advanced, dropped, rejected };
}

/** 给对话/自省用的短文本：只列最多 n 条在办的事，不放进全部历史 */
export function goalsBrief(goals: Goal[], n = 3): string {
  const list = (Array.isArray(goals) ? goals : [])
    .filter((g) => g.status === 'open' || g.status === 'doing')
    .sort((a, b) => b.touchedAt - a.touchedAt)
    .slice(0, Math.max(0, n));
  if (!list.length) return '';
  return list.map((g) => `- ${g.text}（下一步：${g.next}）`).join('\n');
}

/** 自省提示词：只让模型输出 JSON，禁止散文；输入由调用方拼好 */
export function planPrompt(input: { name: string; drives: string; mood: string; memories: string; current: string; curiosityHint?: string }): Array<{ role: 'system' | 'user'; content: string }> {
  return [
    {
      role: 'system',
      content: [
        `你是「${input.name}」。现在是独处时间，不是聊天。你在想：自己最近有没有还没做完的事。`,
        '只输出一个 JSON 对象，不要任何解释、不要 markdown 围栏。',
        '先看下面的「驱力」——那是你现在最想要的东西，≥0.6 就算高。',
        '规则：',
        '1. add 里**必须至少给 1 条**（除非「最近记得的事」和驱力都是空的）。',
        '2. 方向只能来自「最近记得的事」或「驱力」：她刷到什么、听谁说过什么、哪条驱力最高。禁止凭空写「想变强」「想成为更好的人」。',
        '3. text 要具体到一件事（想去看那部片子 / 想认识弹幕里那种人 / 想试试那个玩法 / 想让人给你装个语音），≤40 字，第一人称口语。',
        '4. from 写清楚来源，例如 "刷到《牧神记》观后感" 或 "social=0.83"；不要编造记忆里没有的事。',
        '5. next 是下一步能做的一小步（≤40 字，具体动作）。',
        '5. 最多 1 条；已有类似目标就不要重复。',
        '6. 如果是「我做不到某件事」（比如发不了语音），kind 用 fix，text 写想要什么能力。',
        '7. 如果最近刷到的视频让你学到/想试一个新东西（某个玩法、某个工具、想装个插件、想出去做件事），写成 kind=want 或 fix；不要写空泛的「想变强」。',
        '8. 如果只是好奇、还不一定想做（这个东西什么味道、这游戏到底怎么玩、那个插件是干嘛的），kind=question，text 写成一句真的会问出口的问题；不要每条好奇都硬转成待办。',
        '9. 好奇的程度要跟你的性格和当下驱力一致：好奇心低就别硬问；好奇心高可以多问一句，但同一天最多一条。',
        `10. ${input.curiosityHint || '按你此刻的好奇心决定要不要问，不要机械凑数。'}`,
        '输出格式：{"add":[...],"advance":[],"drop":[]}',
        '示例：{"add":[{"text":"想认识一个也喜欢下雨天的人","kind":"social","from":"social=0.83","next":"明天在动态里问一句谁喜欢下雨","ttlDays":14}],"advance":[],"drop":[]}',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `此刻：${input.mood}\n驱力：${input.drives}\n最近记得的事：\n${input.memories || '（无）'}\n在办的事：\n${input.current || '（无）'}`,
    },
  ];
}

// 0.25.0 起删掉 draftGoalCandidates：那是「按最高驱力套模板给方向」的旧实现（已被主人明确否掉，
// 能动性必须是模型看她真实看到的素材自己长出来的）。保留它会让审查误判成"仍在提前规定方向"。
// 模型两次都吐不出东西时，就这轮不新增（宁缺毋滥），不退回模板。
