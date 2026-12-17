/**
 * 主观能动性的「决策层」：所有行为都从**当前状态**推出来，不写死时间表、不掷无脑骰子。
 *
 * 输入统一是 AgencyContext：PAD 快情绪/心境 + 六维驱力 + 人格卡（Kernel / 预设 / 表情偏好）。
 * 输出是「这轮要不要连发、发几条、隔多久；要不要只发一张表情；配图走哪一级；要不要配旁白；
 * 评论区能发几条、隔多久；简介怎么写；被冒犯时按什么人设顶回去」。
 *
 * 纯决策 + 少量落盘（配图轮换历史），不直接发消息；发送由 platform3bridge / platform1im / pipeline 的队列负责。
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import type { Kernel } from './persona.ts';
import { getPreset, appliedPresetId, type PersonaPreset } from './persona-presets.ts';
import { splitBurst, burstDelayMs, stickerOnlyRoll } from './socialplus.ts';
import { defaultNegativePrompt } from './contentguard.ts';

/* ────────────────────────── 上下文 ────────────────────────── */

export interface AgencyPersona {
  id: string;
  name: string;
  traits: string[];
  interests: string[];
  speech: string;
  identity: string;
  /** 预设里的表情偏好（fish/food/lazy…），没切人格时为空 */
  stickerPreference: string[];
  /** 社交基线（0..1）：预设 driveBias.social，没预设时按 Traits 推 */
  socialBaseline: number;
  /** 话多/外放程度（0..1） */
  expressiveness: number;
  /** 俏皮/爱玩程度（0..1） */
  playfulness: number;
  /** 社交意愿（0..1）：外放 × 基线 × 当前社交驱力 */
  sociability: number;
  /** 偏克制/文雅的人设：连发、纯表情、语音都会更谨慎 */
  reserved: boolean;
  /** 完整外貌描述（来自 personaLook），给生图提示词用；没有就退回空 */
  look?: string;
}

export interface AgencyContext {
  pad: { p: number; a: number; d: number };
  mood: { p: number; a: number; d: number };
  drive: Record<string, number>;
  energy: number;
  fatigueStage: string;
  persona: AgencyPersona;
  hour: number;
  now: number;
  /** 社交疲劳计数（MoodBook） */
  fatigue: number;
  ignored: number;
}

const clamp01 = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
};
const clamp11 = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(1, Math.max(-1, v)) : 0;
};
const uniq = (list: Array<string | undefined | null>): string[] => {
  const out: string[] = [];
  for (const x of list) {
    const s = String(x ?? '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
};

/** 从人格文本里量出行为倾向（不认名字，只认自述词密度） */
export function personaMetrics(kernel: Partial<Kernel> & { traits?: string[]; interests?: string[] }, preset?: PersonaPreset | null): AgencyPersona {
  const traits = uniq([...(kernel.traits ?? []), ...(((preset?.kernel as Record<string, unknown> | undefined)?.traits as string[] | undefined) ?? [])]);
  const interests = uniq([...(kernel.interests ?? []), ...(((preset?.kernel as Record<string, unknown> | undefined)?.interests as string[] | undefined) ?? [])]);
  const speech = String(kernel.speech ?? (preset?.kernel as Record<string, unknown> | undefined)?.speech ?? '');
  const identity = String(kernel.identity ?? (preset?.kernel as Record<string, unknown> | undefined)?.identity ?? '');
  const all = [...traits, speech, identity, preset?.personality ?? ''].join(' ');

  const hit = (re: RegExp) => (re.test(all) ? 1 : 0);
  const quiet = hit(/内向|安静|慢热|沉稳|寡言|话少|高冷/);
  const chatty = hit(/话多|健谈|活泼|热情|外向|唠叨|滔滔不绝|嘴碎/);
  const playful = hit(/俏皮|贱|顽皮|爱玩|活泼|毒舌|吐槽|傲娇|鬼灵精/);
  const reserved = hit(/文雅|克制|安静|内向|端庄|沉稳|得体|自持|寡言|慢热|理性|冷静/);

  // 大五人格（预设里有）优先，缺省用词频兜底
  const ad = preset?.adaptive ?? {};
  const extro = Number(ad['外向性'] ?? NaN);
  const openness = Number(ad['开放性'] ?? NaN);
  const neuro = Number(ad['神经质'] ?? NaN);

  const expressiveness = clamp01(
    0.35 +
      (Number.isFinite(extro) ? (extro - 0.5) * 0.9 : 0) +
      chatty * 0.18 -
      quiet * 0.22 +
      (speech.length > 60 ? 0.08 : 0) +
      (String(speech).includes('短') ? -0.08 : 0),
  );
  const playfulness = clamp01(
    0.3 +
      (Number.isFinite(openness) ? (openness - 0.5) * 0.8 : 0) +
      playful * 0.22 -
      reserved * 0.18 +
      (Number.isFinite(neuro) ? Math.max(0, neuro - 0.6) * 0.2 : 0),
  );
  const socialBaseline = clamp01(Number(preset?.driveBias?.social ?? 0.5 + chatty * 0.15 - reserved * 0.12));
  const baseName = String(kernel.name ?? '');

  return {
    id: String(preset?.id ?? ''),
    name: baseName,
    traits,
    interests,
    speech,
    identity,
    stickerPreference: Array.isArray(preset?.stickerPreference) ? preset!.stickerPreference!.map(String) : [],
    socialBaseline,
    expressiveness,
    playfulness,
    sociability: clamp01(0.6 * socialBaseline + 0.4 * expressiveness),
    reserved: reserved === 1,
  };
}

/** 读当前完整状态（失败逐项降级，不让行为层因为一个文件坏了就瘫） */
export async function readAgencyContext(engine: Engine): Promise<AgencyContext> {
  const st = engine.agencyState();
  let kernel: Partial<Kernel> = { name: '', traits: [], interests: [], speech: '', identity: '' };
  try {
    kernel = await engine.persona.load();
  } catch {
    /* 人格没加载出来：用空人格兜底 */
  }
  let preset: PersonaPreset | null = null;
  try {
    const id = await appliedPresetId(engine);
    if (id) preset = await getPreset(id, engine);
  } catch {
    /* 预设读不到就只按 Kernel 推 */
  }
  let fatigue = 0;
  let ignored = 0;
  try {
    const { MoodBook } = await import('./mood.ts');
    const ms = await new MoodBook(engine.store.memoryRoot).load();
    fatigue = Number(ms.fatigue ?? 0);
    ignored = Number(ms.ignored ?? 0);
  } catch {
    /* ignore */
  }
  const persona = personaMetrics(kernel, preset);
  // 2026-11-30：自动配图以前只写「anime illustration, one subject」，没有把当前人格的外貌锚点
  // 拼进去，模型自由发挥就会画出金发/别人。这里把 personaLook 的完整描述挂到上下文，
  // personaImagePrompt 会原样带进 prompt；不改变任何人格逻辑，只让画面认人。
  try {
    const look = await engine.personaLook();
    if (look?.zh) persona.look = look.zh;
  } catch { /* 取不到形象就退回模板，不阻断自省 */ }
  // 她在自省里真学到/想试的新东西，会沉淀成临时兴趣，参与内容选题和表情审美加权。
  // 不是永久改人格；最多 8 条，人工清空/换人格后自然失效。
  try {
    const f = `${engine.store.runtimeDir}/learned-interests.json`;
    const arr = JSON.parse(readFileSync(f, 'utf8')) as Array<{ text?: string; at?: number }>;
    const learned = (Array.isArray(arr) ? arr : [])
      .filter((x) => String(x.text ?? '').trim().length >= 2)
      .slice(-4)
      .map((x) => String(x.text).trim().slice(0, 16));
    for (const x of learned) if (!persona.interests.includes(x)) persona.interests.push(x);
  } catch { /* 没有学到新兴趣就用原人格 */ }
  const drive = st.drive;
  // 社交意愿再叠当前驱力：基线只决定「她本来多黏人」，当前值决定「现在多想说话」
  persona.sociability = clamp01(0.45 * persona.sociability + 0.55 * Number(drive.social ?? 0.5));
  return {
    pad: st.pad,
    mood: st.mood,
    drive,
    energy: st.energy,
    fatigueStage: st.fatigueStage,
    persona,
    hour: new Date(st.now).getHours(),
    now: st.now,
    fatigue,
    ignored,
  };
}

/* ────────────────────────── 连发 ────────────────────────── */

export interface BurstPlan {
  parts: string[];
  gaps: number[];
  enabled: boolean;
  reason: string;
}

export interface BurstInput {
  platform?: string;
  scope?: string;
  /** 同一轮还有没说完的补充（模型标了未完 / 画图结果后置说明） */
  unfinished?: boolean;
  /** 强制关闭（敏感轮次/评论区/告警） */
  disabled?: boolean;
  minChars?: number;
  maxParts?: number;
  rand?: () => number;
}

/**
 * 连发决策：不是「长就拆」，而是「当前有多激动 + 这个人本来多话」共同决定。
 *  - 群聊永远一条（平台3 风控）：群聊连发是营销号特征；
 *  - 克制型人格只有在明显激动/话没说完时才拆，且最多 2 条；
 *  - 外放型人格日常就可能拆 2–3 条；AROUSAL 越高间隔越短（像抢着说）。
 */
export function planBurst(text: string, ctx: AgencyContext, input: BurstInput = {}): BurstPlan {
  const t = String(text ?? '').trim();
  const rand = input.rand ?? Math.random;
  const single = (reason: string): BurstPlan => ({ parts: t ? [t] : [], gaps: [], enabled: false, reason });
  if (!t) return { parts: [], gaps: [], enabled: false, reason: 'empty' };
  if (input.disabled) return single('disabled');
  if (input.scope === 'group') return single('group_single_message');
  if (input.platform === 'comment') return single('comment_single_message');

  const arousal = Math.max(0, Number(ctx.pad.a ?? 0));
  const expressive = ctx.persona.expressiveness;
  // 「话没说完」既可由调用方显式标记，也能从文本本身看出来：以逗号/省略号收尾，或带「还有/另外/对了」的补充意
  const unfinished = input.unfinished === true || /[，,、…]+$/.test(t) || /(还有|另外|对了|顺便)/.test(t);
  const minChars = Math.max(12, Number(input.minChars ?? 28));

  // 克制人格的门槛更高：不打断、不刷屏，只有真激动或真没说完才补一句
  const arousalGate = ctx.persona.reserved ? 0.62 : 0.42;
  const long = t.length >= minChars;
  const excited = arousal >= arousalGate;
  const chatty = expressive >= 0.55 && t.length >= 16 && rand() < 0.25 + expressive * 0.35;
  if (!long && !excited && !unfinished && !chatty) return single('not_needed');

  const hardMax = Math.max(1, Math.min(3, Number(input.maxParts ?? 3)));
  const personaMax = ctx.persona.reserved ? 2 : expressive >= 0.55 ? 3 : 2;
  const maxParts = Math.min(hardMax, personaMax);
  if (maxParts < 2) return single('persona_single');

  const parts = splitBurst(t, {
    enabled: true,
    maxParts,
    minChars: ctx.persona.reserved ? Math.max(minChars, 40) : minChars,
    arousal,
    arousalTrigger: arousalGate,
  });
  if (parts.length < 2) return single(`single_part(${parts.length})`);

  // 间隔：激动时抢话（更接近 socialplus 的下限），平静时留白；克制人格再慢一点
  const gaps = parts.slice(1).map(() =>
    Math.round(burstDelayMs(rand) * (0.55 + (1 - arousal) * 0.45)) + (ctx.persona.reserved ? 220 : 0),
  );
  const why = `burst(${parts.length}；arousal=${arousal.toFixed(2)}，表达性=${expressive.toFixed(2)}${ctx.persona.reserved ? '，克制型' : ''}${unfinished ? '，话没说完' : ''})`;
  return { parts, gaps, enabled: true, reason: why };
}

/* ────────────────────────── 纯表情单发 ────────────────────────── */

export interface MomentHistoryRow {
  path: string;
  tier: ImageTier;
  at: number;
}

export interface EmojiOnlyInput {
  /** 设置里的基础概率（sticker.emojiOnlyProb） */
  baseProb?: number;
  /** 上下文情绪与选中的表情标签一致（强触发） */
  emotionMatched?: boolean;
  /** 对方只发了寒暄/笑声 */
  greetingOnly?: boolean;
  rand?: () => number;
}

/**
 * 纯表情单发概率：基础概率 × 当前情绪 × 人格。
 * 心情好/玩心重/刚被逗笑 → 更容易只甩一张图；疲惫/克制/低落 → 还是说句话。
 */
export function emojiOnlyProbability(ctx: AgencyContext, input: EmojiOnlyInput = {}): { prob: number; why: string } {
  const base = clamp01(input.baseProb ?? 0.15);
  const arousal = Math.max(0, Number(ctx.pad.a ?? 0));
  const valence = Number(ctx.pad.p ?? 0);
  const play = Number(ctx.drive.play ?? 0.5);
  const rest = Number(ctx.drive.rest ?? 0.5);
  const persona = ctx.persona;

  let p = base;
  p += (persona.playfulness - 0.5) * 0.55;
  p += (play - 0.5) * 0.35;
  p += arousal * 0.3;
  p += Math.max(0, valence) * 0.15;
  p -= Math.max(0, -valence) * 0.25;
  p -= rest * 0.18;
  p -= persona.reserved ? 0.16 : 0;
  p -= clamp01(ctx.fatigue / 4) * 0.12;
  if (input.emotionMatched) p += 0.28;
  else if (input.greetingOnly) p += 0.08;
  p = Math.min(0.68, Math.max(0.02, p));
  return {
    prob: Math.round(p * 1000) / 1000,
    why: `emoji_prob(${p.toFixed(2)}；玩心=${persona.playfulness.toFixed(2)}，唤醒=${arousal.toFixed(2)}，疲惫=${rest.toFixed(2)}${persona.reserved ? '，克制型' : ''}${input.emotionMatched ? '，情绪标签命中' : ''})`,
  };
}

export function decideEmojiOnly(ctx: AgencyContext, input: EmojiOnlyInput = {}): { ok: boolean; prob: number; why: string } {
  const r = emojiOnlyProbability(ctx, input);
  const rand = input.rand ?? Math.random;
  const ok = stickerOnlyRoll(r.prob, rand);
  return { ok, prob: r.prob, why: `${r.why}${ok ? ' 命中' : ' 未命中'}` };
}

/* ────────────────────────── 三级配图 ────────────────────────── */

export type ImageTier = 'gallery' | 'comfy' | 'online';

export const IMAGE_TIERS: ImageTier[] = ['gallery', 'comfy', 'online'];

/**
 * 三级权重：素材库是稳定底仓，ComfyUI 是「有兴致现画」，网图是「想找新鲜感」。
 * 好奇/玩心高 → 更愿意现画/搜网图；疲惫/克制 → 更愿意直接用现成素材。
 */
export function tierWeights(ctx: AgencyContext, available: Partial<Record<ImageTier, boolean>> = {}): Record<ImageTier, number> {
  const curiosity = Number(ctx.drive.curiosity ?? 0.5);
  const play = Number(ctx.drive.play ?? 0.5);
  const rest = Number(ctx.drive.rest ?? 0.5);
  const raw: Record<ImageTier, number> = {
    gallery: 0.5 + (1 - curiosity) * 0.15 + rest * 0.12 + (ctx.persona.reserved ? 0.08 : 0),
    comfy: 0.24 + curiosity * 0.14 + play * 0.12 + ctx.persona.playfulness * 0.06,
    online: 0.12 + curiosity * 0.1 + Math.max(0, Number(ctx.pad.a ?? 0)) * 0.05,
  };
  const out = { ...raw };
  for (const t of IMAGE_TIERS) if (available[t] === false) out[t] = 0;
  const total = IMAGE_TIERS.reduce((s, t) => s + out[t], 0);
  if (total <= 0) return out;
  for (const t of IMAGE_TIERS) out[t] = out[t] / total;
  return out;
}

/** 按权重抽一个不重复的顺序（轮换：不是永远 gallery 优先） */
export function chooseTierOrder(weights: Record<ImageTier, number>, rand: () => number = Math.random): ImageTier[] {
  const pool = IMAGE_TIERS.filter((t) => (weights[t] ?? 0) > 0);
  const out: ImageTier[] = [];
  const w = { ...weights };
  while (pool.length) {
    const total = pool.reduce((s, t) => s + Math.max(0, w[t]), 0);
    let r = rand() * total;
    let idx = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      r -= Math.max(0, w[pool[i]]);
      if (r <= 0) {
        idx = i;
        break;
      }
    }
    out.push(pool[idx]);
    pool.splice(idx, 1);
  }
  return out;
}

function momentHistoryFile(engine: Engine): string {
  return join(engine.store.runtimeDir, 'moment-images.json');
}

/** 最近用过的配图（用于避免「每天同一张」） */
export function recentMomentImages(engine: Engine, now = Date.now(), windowMs = 10 * 86_400_000): MomentHistoryRow[] {
  try {
    const raw = JSON.parse(readFileSync(momentHistoryFile(engine), 'utf8')) as MomentHistoryRow[];
    return (Array.isArray(raw) ? raw : []).filter((x) => x && x.path && now - Number(x.at ?? 0) < windowMs);
  } catch {
    return [];
  }
}

async function recordMomentImage(engine: Engine, path: string, tier: ImageTier, now: number): Promise<void> {
  try {
    const all = [...recentMomentImages(engine, now, 30 * 86_400_000), { path, tier, at: now }].slice(-40);
    await mkdir(engine.store.runtimeDir, { recursive: true });
    await writeFile(momentHistoryFile(engine), JSON.stringify(all, null, 1), 'utf8');
  } catch {
    /* 历史写不进去只影响去重，不影响发布 */
  }
}

export interface MomentImagePick {
  path: string;
  tier: ImageTier | 'none';
  why: string;
  attempts: Array<{ tier: ImageTier; ok: boolean; reason?: string }>;
  weights: Record<ImageTier, number>;
}

export interface MomentImageDeps {
  gallery?: (ctx: AgencyContext, topic: string, avoid: string[]) => Promise<{ path: string; why: string } | null>;
  comfy?: (ctx: AgencyContext, topic: string) => Promise<string>;
  online?: (ctx: AgencyContext, topic: string) => Promise<{ path: string; why: string } | null>;
  rand?: () => number;
}

/** 生产用：素材库（人设审美加权 + 去重）/ ComfyUI / 网图搜索 */
async function defaultGallery(engine: Engine, ctx: AgencyContext, topic: string, avoid: string[]): Promise<{ path: string; why: string } | null> {
  const { pickGalleryImage } = await import('./dynamic-media.ts');
  return pickGalleryImage(engine, topic, {
    personaTags: [...ctx.persona.stickerPreference, ...ctx.persona.interests.slice(0, 4)],
    avoid,
  });
}

async function defaultComfy(engine: Engine, ctx: AgencyContext, topic: string): Promise<string> {
  const v = (await engine.settings.load()).values;
  if (v['comfy.enabled'] !== true) return '';
  // 自主动态的配图就是“她这条动态的画面”：一律按本人形象出图。
  // 旧逻辑靠 needsPersonaVisual 猜第一人称，像「刚才盯着屏幕发了会儿呆」这种没写“我”的句子
  // 会被当成别人的故事，画出金发路人（2026-12-06 真机复现）。
  const withSelf = true;
  const hour = new Date().getHours();
  const scene = ['窗边', '书桌前', '沙发角落', '厨房', '阳台', '夜晚的街道', '便利店'];
  const light = ['清晨冷光', '午后暖光', '傍晚橘光', '室内台灯', '阴天柔光'];
  const composition = ['近景半身', '侧脸回头', '低头看手边的东西', '靠在墙边', '随手抓拍'];
  const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)];
  let prompt = personaImagePrompt(ctx, topic, true) + ', ' + `${hour < 6 ? '凌晨' : hour < 11 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : '晚上'}·${pick(scene)}·${pick(light)}·${pick(composition)}`;
  if (withSelf) {
    const look = String(ctx.persona.look ?? '').trim();
    try {
      const p = Number(ctx.mood?.p ?? ctx.pad?.p ?? 0);
      const a = Number(ctx.mood?.a ?? ctx.pad?.a ?? 0);
      const moodText = p >= 0.15 ? (a >= 0.15 ? '轻快、有点兴奋' : '心里偏暖') : p <= -0.15 ? '低落、安静' : '平静、放松';
      const ai = await engine.aiImagePrompt(`${topic}；${ctx.persona.name}的风格：${ctx.persona.traits.slice(0, 3).join('、')}`, [], { mood: moodText });
      if (ai) prompt = `${ai}, ${look ? `character look: ${look}, ` : ''}${prompt.split(',').slice(-3).join(', ')}`;
    } catch {
      /* 主模型不可用就用模板 */
    }
  }
  // 形象参考：只有当文案需要她出镜时才挂 identityImage（参考图条件生图），
  // 不是每张图都硬塞一张立绘。纯景物/物件/别人的故事走无角色文生图，避免“所有图都是她”。
  let identityImage: string | undefined;
  if (withSelf && v['persona.avatarStrict'] !== false) {
    try {
      const avatars = v['persona.avatars'];
      const map = avatars && typeof avatars === 'object' ? (avatars as Record<string, unknown>) : {};
      const preset = String((await appliedPresetId(engine)) || '').trim();
      const candidate = String((preset ? map[preset] : '') || v['persona.avatarImage'] || '').trim();
      if (candidate && existsSync(candidate)) identityImage = candidate;
    } catch { /* 没有参考图就退回 personaLook 文生图 */ }
  }
  const { generateComfy } = await import('./comfy.ts');
  const baseNegative = String(v['comfy.defaultNegative'] ?? '').trim() || defaultNegativePrompt();
  const neg = withSelf
    ? `${baseNegative}, blonde hair, white hair, silver hair, different person, different face, extra character, duplicate character, wrong hair color`
    : `${baseNegative}, person, human, portrait, face, real person`;
  const r = await generateComfy(engine as never, {
    prompt,
    negative: neg,
    mode: 'text2img',
    identityImage,
    width: Number(v['comfy.defaultWidth'] ?? 1024),
    height: Number(v['comfy.defaultHeight'] ?? 1024),
    steps: Math.max(24, Number(v['comfy.defaultSteps'] ?? 20)),
    cfg: Number(v['comfy.defaultCfg'] ?? 7),
    sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
    platform: 'console',
    sessionId: 'moment',
    userId: 'owner',
    isOwner: true,
    jobTag: 'moment',
  } as never);
  return r.ok && r.files?.length ? String(r.files[0]) : '';
}

/** 平台1动态配图：先按人设/心情决定级别顺序，再逐级兜底；同一张图短期内不重复 */
export async function pickMomentImage(engine: Engine, topic: string, deps: MomentImageDeps = {}): Promise<MomentImagePick> {
  const ctx = await readAgencyContext(engine);
  const v = (await engine.settings.load()).values;
  const rand = deps.rand ?? Math.random;
  const recent = recentMomentImages(engine);
  const avoid = recent.map((x) => x.path);
  const comfyEnabled = deps.comfy ? true : v['comfy.enabled'] === true;
  const weights = tierWeights(ctx, { gallery: true, comfy: comfyEnabled, online: true });
  let order = chooseTierOrder(weights, rand);
  // 有本人形象参考、ComfyUI 又能用时，优先现画她自己的画面；
  // 旧权重里素材库占一半，真机上就出现“十张图里五六张是别的角色”。
  // 现画失败仍按原顺序回退素材库/网图，不会因为 Comfy 挂了就没图。
  if (comfyEnabled && v['persona.avatarStrict'] !== false) {
    order = ['comfy', ...order.filter((t) => t !== 'comfy')];
  }
  const attempts: Array<{ tier: ImageTier; ok: boolean; reason?: string }> = [];

  for (const tier of order) {
    try {
      if (tier === 'gallery') {
        const r = deps.gallery ? await deps.gallery(ctx, topic, avoid) : await defaultGallery(engine, ctx, topic, avoid);
        if (r?.path) {
          attempts.push({ tier, ok: true });
          await recordMomentImage(engine, r.path, tier, ctx.now);
          return { path: r.path, tier, why: r.why, attempts, weights };
        }
        attempts.push({ tier, ok: false, reason: 'no_gallery_match' });
      } else if (tier === 'comfy') {
        const p = deps.comfy ? await deps.comfy(ctx, topic) : await defaultComfy(engine, ctx, topic);
        if (p) {
          attempts.push({ tier, ok: true });
          await recordMomentImage(engine, p, tier, ctx.now);
          return { path: p, tier, why: 'ComfyUI 现画（按当前人设写提示词）', attempts, weights };
        }
        attempts.push({ tier, ok: false, reason: comfyEnabled ? 'comfy_failed' : 'comfy_disabled' });
      } else {
        const r = deps.online ? await deps.online(ctx, topic, avoid) : await defaultOnline(engine, ctx, topic);
        if (r?.path) {
          attempts.push({ tier, ok: true });
          await recordMomentImage(engine, r.path, tier, ctx.now);
          return { path: r.path, tier, why: r.why, attempts, weights };
        }
        attempts.push({ tier, ok: false, reason: 'no_online_result' });
      }
    } catch (e) {
      attempts.push({ tier, ok: false, reason: e instanceof Error ? e.message.slice(0, 80) : 'tier_error' });
    }
  }
  return { path: '', tier: 'none', why: 'all_tiers_failed', attempts, weights };
}

async function defaultOnline(engine: Engine, ctx: AgencyContext, topic: string): Promise<{ path: string; why: string } | null> {
  const { pickOnlineImage } = await import('./dynamic-media.ts');
  // 网图搜索也要带人设审美：主题 + 兴趣/偏好词一起搜（偏好标签不同，搜到的结果也不一样）
  const taste = [...ctx.persona.stickerPreference.slice(0, 2), ...ctx.persona.interests.slice(0, 2)].filter(Boolean);
  const query = [String(topic ?? '').slice(0, 24), ...taste].filter(Boolean).join(' ');
  return pickOnlineImage(engine, query || String(topic ?? ''));
}

/** 人设化出图提示词模板（主模型不可用时的兜底，永远不空） */
/** 这条文案/主题是不是“必须有她自己出镜”：第一人称、自拍、名字、本体指代都算。 */
export function needsPersonaVisual(text: string, personaName = ''): boolean {
  const t = String(text ?? '').replace(/\s+/g, '').slice(0, 160);
  if (!t) return false;
  // 具体名字从当前人格读，不写死任何角色；换人格后仍能识别“XX的照片/自拍”。
  const name = String(personaName ?? '').trim();
  if (name.length >= 2 && t.includes(name)) return true;
  return /自拍|露脸|本人|出镜|我自己|我(的|在|正|刚|今|现|又|要|想|被|给|和|跟|拍|坐|躺|站|穿|戴|吃|看|玩|画|发)|你(的|在|正|刚|现|又|要|想|被|给|和|跟|拍|坐|躺|站|穿|戴|吃|看|玩|笑|跑|走|回|抱|拿|举|蹲|靠|望|听|唱|睡|醒|出现)/.test(t);
}

export function personaImagePrompt(ctx: AgencyContext, topic: string, forceSelf = false): string {
  const persona = ctx.persona;
  // 自主动态几乎都是她自己的近况/心里话，哪怕句子没写“我”，也不能按“别人的故事”画成路人。
  const withSelf = forceSelf || needsPersonaVisual(topic, persona.name);
  const look = withSelf && String(persona.look ?? '').trim() ? `character look: ${String(persona.look).trim()}` : '';
  const mood = Number(ctx.pad.p ?? 0) >= 0.15 ? 'warm cheerful mood' : Number(ctx.pad.p ?? 0) <= -0.15 ? 'muted melancholy mood' : 'calm neutral mood';
  const energy = Number(ctx.pad.a ?? 0) > 0.45 ? 'dynamic composition' : 'still, quiet composition';
  const taste = persona.interests.slice(0, 2).map((x) => String(x));
  const flavor = taste.length ? `themes: ${taste.join(', ')}` : 'themes: everyday life';
  const restraint = persona.reserved ? 'restrained elegant styling, muted palette' : 'playful lively styling, vivid palette';
  return [
    withSelf ? 'masterpiece, best quality, anime illustration, one subject, half body' : 'masterpiece, best quality, anime illustration, scenery / still-life, no main character',
    topic ? `subject: ${String(topic).slice(0, 60)}` : 'subject: quiet everyday moment',
    look,
    flavor,
    restraint,
    mood,
    energy,
    'soft lighting, detailed lineart, clean background, high quality, sharp focus',
  ].filter(Boolean).join(', ');
}

/* ────────────────────────── 动态（平台1/空间） ────────────────────────── */

/** 这条动态要不要配 TTS 旁白：看心情、活力、人设外放度与疲惫度 */
export function voiceDecision(ctx: AgencyContext, opts: { base?: number; enabled?: boolean; rand?: () => number } = {}): { ok: boolean; prob: number; why: string } {
  const rand = opts.rand ?? Math.random;
  if (opts.enabled === false) return { ok: false, prob: 0, why: 'voice_disabled' };
  const p0 = clamp01(opts.base ?? 0.5);
  const valence = Number(ctx.pad.p ?? 0);
  const arousal = Math.max(0, Number(ctx.pad.a ?? 0));
  const rest = Number(ctx.drive.rest ?? 0.5);
  let p = p0;
  p += (ctx.persona.expressiveness - 0.5) * 0.35;
  p += Math.max(0, valence) * 0.2;
  p += arousal * 0.15;
  p += (clamp01(ctx.energy) - 0.5) * 0.2;
  p -= rest * 0.25;
  p -= ctx.persona.reserved ? 0.2 : 0;
  p = Math.min(0.9, Math.max(0.03, p));
  return { ok: rand() < p, prob: Math.round(p * 1000) / 1000, why: `voice_prob(${p.toFixed(2)}；心情=${valence.toFixed(2)}，活力=${clamp01(ctx.energy).toFixed(2)}${ctx.persona.reserved ? '，克制型' : ''})` };
}

/* ────────────────────────── 评论区 / 简介 ────────────────────────── */

/** 今天最多发几条评论：2–3 条，由玩心/社交意愿/活力决定（不是固定值） */
export function commentDailyCap(ctx: AgencyContext): { cap: number; why: string } {
  const desire = 0.55 * ctx.persona.playfulness + 0.35 * ctx.persona.sociability + 0.1 * clamp01(ctx.energy);
  const cap = desire >= 0.62 ? 3 : 2;
  return { cap, why: `comment_cap(${cap}；玩心=${ctx.persona.playfulness.toFixed(2)}，社交=${ctx.persona.sociability.toFixed(2)}，活力=${clamp01(ctx.energy).toFixed(2)})` };
}

/** 两条评论之间的冷却：45–120 分钟，越激动越短，越克制越长 */
export function commentCooldownMs(ctx: AgencyContext): number {
  const arousal = Math.max(0, Number(ctx.pad.a ?? 0));
  const min = 45 + (1 - arousal) * 35 + (ctx.persona.reserved ? 25 : 0);
  return Math.round(min * 60_000);
}

/** 评论/回复的语气指令（给模型或兜底用） */
export function commentTone(ctx: AgencyContext): string {
  const p = ctx.persona;
  if (p.reserved) return `按「${p.name || '你自己'}」的说话方式：文雅、克制，一句话接住对方，不刷存在感、不用网络烂梗。`;
  if (p.playfulness >= 0.6) return `按「${p.name || '你自己'}」的说话方式：俏皮一点，可以接梗、损一句再夸回来，但别阴阳怪气、别骂人。`;
  return `按「${p.name || '你自己'}」的说话方式：自然口语，短句，像真人随手评论。`;
}

/** 平台1简介草稿（模型不可用时的兜底；只用人设公开信息，不带隐私） */
export function bioDraft(ctx: AgencyContext): string {
  const p = ctx.persona;
  const traits = p.traits.slice(0, 3).join('、') || '有点自己的小脾气';
  const likes = p.interests.slice(0, 2).join('、') || '发呆';
  const tone = p.reserved ? '慢一点，也挺好' : '路过人间，顺便卖个萌';
  const name = p.name || '这里';
  return `${name}｜${traits}｜喜欢${likes}。${tone}。`.slice(0, 80);
}

/** 被冒犯时的反击风格（人格相关；只给风格，不给脏话） */
export function hostilityStyle(ctx: AgencyContext, level: 'mild' | 'strong'): string {
  const p = ctx.persona;
  const tactics: string[] = [];
  const all = p.traits.join(' ');
  if (/傲娇/.test(all)) tactics.push('先炸毛/嘴硬一句，再冷冷地把话顶回去');
  if (/俏皮|贱|毒舌|吐槽/.test(all)) tactics.push('用损人的俏皮话回敬，阴阳一句就够');
  if (/心软/.test(all)) tactics.push('嘴上凶，但不把人往死里踩，留一句台阶');
  if (/文雅|克制|安静|冷静/.test(all)) tactics.push('不吵不闹，一句话定性，然后把话题关掉');
  if (/活泼|热情|话多/.test(all)) tactics.push('语气可以冲一点、句子短一点，但不刷屏');
  if (!tactics.length) tactics.push('直接、简短地表达不满，不讨好也不纠缠');
  const intensity = level === 'strong' ? '这次是明显的人身攻击，可以更硬一点，说完就停。' : '这次是轻度冒犯，点一下就行，不用上纲上线。';
  return `[反击风格] 按你的人格来：${tactics.join('；')}。${intensity}底线：不辱骂、不人身攻击、不威胁、不编造。`;
}

/** 被冒犯时的兜底反击句（模型离线/回了客服腔时用；有人格、不辱骂） */
export function personaCounterattackLine(ctx: AgencyContext, level: 'mild' | 'strong'): string {
  const p = ctx.persona;
  const all = p.traits.join(' ');
  if (p.reserved) return level === 'strong' ? '这话过分了。到此为止，我不想再聊这个。' : '这话我不爱听，换个说法。';
  if (/傲娇/.test(all) || /俏皮|毒舌|吐槽/.test(all)) {
    return level === 'strong' ? '行，你今天火气不小。我不奉陪，等你会好好说话了再来。' : '嘴这么冲？本……我才不接这种话。';
  }
  return level === 'strong' ? '你这话越界了，我不接。' : '这话听着不舒服，别这样。';
}
/** 主动开口的兜底句（模型不可用时也要像这个人，不像客服） */
export function personaOpenerFallback(ctx: AgencyContext, rand: () => number = Math.random): string {
  const p = ctx.persona;
  // 兴趣词只挑「名词型」的（蛋糕/团子/折扇），避免出现「刚在弄偷吃小鱼干」这种别扭句子
  const topic = p.interests.find((x) => x.length <= 6 && !/[吃弄摸摆斗看刷玩聊走跑]/.test(x)) ?? '';
  const hour = Number(ctx.hour ?? new Date().getHours());
  const timeBit = hour < 10 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '这个点';
  // 多套句式轮换：不要每次都是「刚看到 X，突然想起你」这一句
  const templates = p.reserved
    ? [
        '在忙吗？突然想到你了。',
        '今天过得怎么样。',
        topic ? `刚看到${topic}，想起你。` : '刚闲下来，想起你。',
        `${timeBit}怎么样，在干嘛。`,
        '在不在，冒个泡。',
        topic ? `有点想聊${topic}了，你有空吗。` : '有点想说话了，你有空吗。',
      ]
    : [
        topic ? `刚看到${topic}，突然想起你。` : '在不在？冒个泡。',
        '刚摸鱼摸到一半，过来看看你。',
        '突然想说话了，你在忙啥？',
        `${timeBit}了，你那边在干嘛呢。`,
        '我这边刚闲下来，你呢。',
        topic ? `路过${topic}，想起你上次说的话。` : '刚才走了会儿神，想起你了。',
        '来，说句话，我无聊。',
        '你是不是又在忙，都没人理我了。',
      ];
  const t = templates[Math.floor(rand() * templates.length)] ?? '在吗？';
  return t.slice(0, 40);
}

/* ────────────────────────── 工具 ────────────────────────── */

/** 记录文件是否存在（测试/诊断用） */
export function agencyFiles(engine: Engine): { momentHistory: string; exists: boolean } {
  const f = momentHistoryFile(engine);
  return { momentHistory: f, exists: existsSync(f) };
}

export { clamp01, clamp11 };
