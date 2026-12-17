/**
 * 一轮对话的编排（里程碑 A）。
 *
 * 顺序（与设计一致，全部前置、失败即降级）：
 *   隐私闸 → 归档（完整流）→ 时间/指代规则规范化 → 状态推进 → 检索三闸 →
 *   人格三层编译 → 出站闸 → token 预算裁剪 → 模型调用（或离线规则）→
 *   回答后处理（结构性拒绝/置信档）→ 记忆写入（派生层）→ 归档回复 → 审计
 *
 * 关键约束：
 *  - 被隐私闸拦下的内容**不进归档、不进检索库、不进日志**（只记类别计数）。
 *  - 归档层（完整对话流）永不参与检索；检索只用派生层。
 *  - 前端每轮 token 硬上限（默认 12288），超了就裁记忆条数、再裁近期轮次，不允许突破。
 */

import { Store, sessionOf, isJunkMemoryText, type MemoryItem, type ScopeType, type EmotionTag, type SessionMeta, type Sticker } from './store.ts';
import { buildImagePromptMessages, buildVideoPromptMessages, videoPromptCore, type VisualContext } from './visual-prompt.ts';
import { isRepetitive as isRepetitiveText, hasEventAnchor, ANCHOR_FIX_RULE } from './contentvoice.ts';
import { rotateJsonl } from './retention.ts';
import { deliveryKey, loadDeliveryReceipts } from './delivery-ledger.ts';
import type { ReplyPlan, StickerWithExtra } from './stickers.ts';
import { BackupManager } from './backup.ts';
import { inspect, assertOutbound, auditRecord, type GateResult } from './privacy.ts';
import { retrieve, tokenize, visibleWeight, itemAllowedForScope, type QueryCtx } from './retrieval.ts';
import { estTokens, compilePrompt, describeAdaptiveTrend, type Kernel } from './persona.ts';
import { PersonaStore } from './persona.ts';
import { SettingsStore, activeProvider, activeProviderFor, organizerConfig, providerById, trackFor, watermarkFor } from './settings.ts';
import { foldSession, foldContext, recoverFolds } from './fold.ts';
import { detectHostility, hostilityPadDelta, hostilityGuardLine, shouldSkipDerivedMemory } from './emotionguard.ts';
import { parseRelativeTime, checkProvenance, surpriseBoost, isFlash, ruminationFactor, resolveAnchor, coActivationDelta, compactForOnline, buildPromptByTrack, type Track } from './memory3.ts';
import { circadianAt, sleepWindowFrom, shouldSleep, circadianLine, type Circadian } from './circadian.ts';
import { replyPresence, presenceValues, waitPresence, type Presence } from './presence.ts';
import { recordSelfMemories, recentSelfMemories, selfNarrativeLine } from './selfnarrative.ts';
import { crossTurnAnchor } from './timeanchor.ts';
import { canonKey, fallbackCanon, sameCanon, normalizeValue } from './canon.ts';
import { PersonBook, type CardPlatform, type PersonCard } from './persons.ts';
import { addRelay, detectRelayIntent, dueRelays, replyAgrees, replyRefuses, updateRelay } from './relay.ts';
import { recallAndRerank } from './rerank.ts';
import { extractJson, mergeGoals, goalsBrief, planPrompt } from './goals.ts';
import { probeCapabilities, gapsFromGoals, capabilityBrief, capabilityInventory, closeSatisfiedGoals, resolveSatisfiedRequests } from './capabilities.ts';
import { shouldSearch, webAnswer, formatWebBlock } from './web.ts';
import { runPiiModel, redactWhole } from './pii.ts';
import { runConsolidation, lastConsolidation, type ConsolidationResult } from './consolidate.ts';
import { verifyIdentity, type IdentityInput, type IdentityResult, classifyUid } from './identity.ts';
import { scoreProactive, decide, type ProactiveInput, type ProactiveScore } from './scoring.ts';
import { updatePerceptionCards, cardSummary, cardNarrative } from './perception.ts';
import { rollbackAdaptive, adaptiveVersions, buildRegressionCases, runRegression, clampDim, ADAPTIVE_RANGES, type EvolutionResult } from './evolve.ts';
import { phaseC } from './consolidate.ts';
import { ProactiveQueue, configFrom, inQuietHours, type Proposal } from './proactive.ts';
// 平台总开关的唯一判定口（停用 = 彻底静默）：动态发布等出站动作统一走它，不各写一份
import { denyOutbound } from './platgate.ts';
import { localDayKey } from './socialplus.ts';
// 日程本：独立于「会遗忘」的记忆池，到点主动提醒、过了就硬删除（不进 fold/consolidate）
import {
  AGENDA_MAX,
  addAgendaItem,
  agendaDueNow,
  agendaLogLine,
  agendaSoon,
  agendaToday,
  buildAgendaItem,
  detectAgenda,
  formatAgendaItem,
  loadAgendaItems,
  parseAgendaTime,
  pruneAgenda,
  reminderText,
  removeAgendaItem,
  renderAgendaBlock,
  saveAgendaItems,
  touchAgendaAsked,
  agendaDayAskDue,
  dayAskText,
  type AgendaItem,
} from './agenda.ts';
import { existsSync as fsExists, readFileSync as fsRead, writeFileSync as fsWrite, appendFileSync, statSync as fsStatSync, readdirSync as fsReaddirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { storageInfo, switchStorage, type StorageInfo, type SwitchOptions, type SwitchProgress, type SwitchResult } from './storage.ts';
import { homedir, freemem } from 'node:os';
import { join as pathJoin } from 'node:path';
import {
  classifyEmotion,
  clamp,
  emotionLine,
  fatigueStage,
  fatigueText,
  guardFatigueSpeech,
  initDrive,
  initEmotion,
  moodWords,
  pushEmotion,
  tick,
  type DriveState,
  type EmotionState,
  type Pad,
} from './state.ts';
import { chat, type ProviderConfig } from './provider.ts';
import { parseEmotionSegments, emotionDirective, speechStyleDirective, labelFromState, type SpeechSegment } from './voice-emotion.ts';
import {
  readAgencyContext,
  planBurst,
  decideEmojiOnly,
  pickMomentImage,
  voiceDecision,
  personaOpenerFallback,
  personaCounterattackLine,
  hostilityStyle,
  needsPersonaVisual,
} from './agency.ts';

/** AI 一键提取的人格草稿字段（全部经过长度校验） */
export interface PersonaDraftFields {
  name: string;
  identity: string;
  personality: string;
  traits: string[];
  speech: string;
  creatorAddress: string;
  interests: string[];
  boundaries: string[];
}

/** 从人设描述里兜底猜角色名（模型只给「新人格」时用）：我叫X / 人称X / 猫娘 这类称呼 */
function guessPersonaName(text: string): string {
  const t = String(text ?? '').slice(0, 500);
  const explicit = /(?:我叫|我的名字是|名字叫|大家都叫我|叫我|人称)([\u4e00-\u9fa5A-Za-z0-9]{1,12})/.exec(t);
  if (explicit) return explicit[1].replace(/[，。,.!！?？、；;：:].*$/, '').trim().slice(0, 24);
  const species = /([\u4e00-\u9fa5]{1,5}(?:娘|酱|君))/.exec(t);
  if (species) {
    const v = species[1];
    const picked = v.includes('的') ? v.slice(v.lastIndexOf('的') + 1) : v;
    return picked.trim().slice(0, 24);
  }
  return '';
}

export interface TurnInput {
  text: string;
  scope_type?: ScopeType;
  scope_id?: string;
  requester?: string;
  isOwner?: boolean;
  platform?: string;
  /** 记忆主体（平台稳定 UID）；缺省按 isOwner 推断 */
  subject_id?: string;
  /** 会话 id；缺省 `${scope_type}:${scope_id}` */
  session_id?: string;
  /** 平台侧昵称（创建者交叉核验的“名字”信号，也用于 prompt 里的称呼） */
  requester_name?: string;
  /** 身份核验结果（创建者 / 普通网友 / 未核验）——由适配层判定，模型无权改 */
  identity?: { label: string; detail: string };
  /** 这条消息是否 @ 了本 AI（群聊策略用） */
  mentions_bot?: boolean;
  /** 群名（群聊唱歌/发媒体时按群名或会话 ID 回群，不能落到创建者私信） */
  group_name?: string;
  /** 平台会话地址：群聊/私聊回复媒体时优先用它定位，避免按昵称猜 */
  conversation_id?: string;
  conversation_short_id?: string;
  /** 平台消息 id：通道层 L0 预归档与 runTurn 归档靠它判重，避免同一条消息进会话流两次 */
  msg_id?: string;
  /** 一次性场景（评论区/临时会话）：只生成回复，不归档、不写长期记忆（48h 临时库另存） */
  ephemeral?: boolean;
  /** 入站图片的本地副本（图生图用）；没有就是纯文生图 */
  media_path?: string;
  /** 流式输出回调（控制台逐字显示）；平台入站不传，仍是整条发送 */
  onDelta?: (t: string) => void;
}

export interface TurnResult {
  reply: string;
  offline: boolean;
  /** 这一轮刻意不发（例如同一故障窗口内不重复发状态话术） */
  suppressed?: boolean;
  suppressReason?: string;
  gate: {
    storage: GateResult['storage'];
    turn: GateResult['turn'];
    categories: GateResult['categories'];
    notice: string | null;
    elapsedMs: number;
  };
  retrieval: { gate: string; confidence: string; picked: number; trace: Record<string, unknown>; refused: boolean };
  memory: { written: number; merged?: number; skippedDuplicates: number; items: string[]; mergedInto?: string[]; self?: string[] };
  /** 这一轮她是以什么状态接的（清醒/困/被吵醒/赌气）：通道层据此应用延迟 */
  presence?: { mode: string; reason: string; delayMs: number; maxChars: number; at: number };
  prompt: { estTokens: number; budget: number; trimmed: boolean; stable: string; context: string; volatile: string; track?: string; sections?: Record<string, number> };
  fold: { folded: boolean; foldedMessages: number; keptMessages: number } | null;
  state: { emotion: EmotionState; drive: DriveState; fatigue: string };
  /**
   * 逐句情感：主模型在回复里为每句话标注情绪标签，正文已剥标签（reply 是干净文本）。
   * 语音出口按 segments 逐句合成；enabled=false 时 segments 为空。
   */
  voice?: { enabled: boolean; segments: SpeechSegment[] };
  /**
   * 表情决策（P4）：回复文本先判情绪，再从素材库挑同情绪的图；人设偏好加权；纯表情时正文为空。
   * 只在真人平台（platform3/platform2/platform1）、非 owner 场景计算；stickerId 为空 = 没有匹配，正文照常。
   */
  sticker?: {
    emotion: string;
    emojiOnly: boolean;
    stickerId: string;
    ref: string;
    tags: string[];
    score: number;
    breakdown: Record<string, number> | null;
    why: string;
    delivered?: { ok: boolean; via?: string; error?: string; supported?: boolean } | null;
  } | null;
  errors: string[];
  latencyMs: number;
  /** 本轮 assistant 回复在 L0 里的位置；通道层发送后按 seq 记 delivery 回执（不改 L0 正文）。 */
  archive?: { seq?: number; at: number; file?: string };
}

/** 隐私闸 fail-closed：闸自身异常时按“阻断写入”处理，绝不放行 */
function safeInspect(text: string, scope: string): GateResult {
  try {
    return inspect(text, scope);
  } catch (e) {
    return {
      storage: 'block',
      turn: 'allow_with_notice',
      hits: [],
      redacted: '',
      categories: [],
      notice: `隐私闸异常（${e instanceof Error ? e.message : String(e)}），这一轮不写记忆。`,
      ruleVersion: 'gate-error',
      elapsedMs: 0,
    };
  }
}

/** 出站闸 fail-closed：异常按阻断处理 */
function safeOutbound(payload: string): { ok: boolean; result: GateResult } {
  try {
    return assertOutbound(payload);
  } catch (e) {
    return {
      ok: false,
      result: {
        storage: 'block',
        turn: 'block',
        hits: [],
        redacted: '',
        categories: [],
        notice: `出站闸异常（${e instanceof Error ? e.message : String(e)}）`,
        ruleVersion: 'gate-error',
        elapsedMs: 0,
      },
    };
  }
}

/** 已真机验证「能把引用当图片发出去」的平台；别的平台只做表情决策、不投递（不假装发得出去） */
const AUTO_SEND_IMAGE_PLATFORMS = new Set(['platform3']);
/** 图片由平台适配器发送（platform1-im 支持 segment.image；引擎不跨通道调客户端） */
const ADAPTER_IMAGE_PLATFORMS = new Set(['platform1']);

/**
 * 空闲动作的物理冷却（分钟）。设计意图是「不想固定打卡」，但成功率必须能被纠正：
 *  - 成功 → 较长冷却（同类动作别刷屏：刷视频/发动态本身不该密集）；
 *  - 失败 → 8–15 分钟起步，连续失败指数退避（1.8^n，上限 120），临时故障能快速补上、
 *    持续故障也不会把日志和本地接口刷爆。
 * 期望频次（24h 模拟实测，见 tmp/idle-sim.ts；不是硬上限）：
 *   watch 约 16 次/24h（成功路径）、express 约 16 次/24h（默认驱力下；真实驱力偏低时约 2–4 次）。
 */
const IDLE_COOLDOWN_OK_MIN: Record<string, [number, number]> = {
  watch: [22, 75],
  express: [30, 90],
  organize: [30, 100],
  talk: [20, 80],
  comment: [40, 120],
  idle: [10, 35],
};
/** 失败后的冷却区间（分钟）：留出空间让别的事先发生，也保证自己很快能重试（不是每分钟硬重试） */
const IDLE_COOLDOWN_FAIL_MIN: [number, number] = [8, 15];
/** 失败后下一次自检的封顶间隔：8–30min 的常规间隔不该被一次失败拖成一整段空白 */
const IDLE_FAIL_NEXT_MAX_MS = 7 * 60_000;

/**
 * 观后感规则兜底：模型返空 / 超时 / offline 时，用视频材料里**已经存在**的词拼一句第一人称感受。
 * 硬约束：只引用标题 / UP主 / 分区 / 评论 / 弹幕 / 字幕里的原词，素材里没有的一律不写（不编造视频内容）。
 */
function fallbackReflection(
  m: { title?: string; owner?: string; tname?: string; comments?: string[]; danmaku?: string[]; subtitle?: { text?: string } | null },
  platform: 'platform2' | 'platform1',
): string {
  const title = String(m.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
  const who = String(m.owner ?? '').replace(/\s+/g, ' ').trim().slice(0, 12);
  const zone = String(m.tname ?? '').replace(/\s+/g, ' ').trim().slice(0, 10);
  const pick = (arr: string[] | undefined, n: number): string[] =>
    (arr ?? [])
      // 平台2评论/弹幕里有 [喜极而泣] 这类表情占位，去掉再引用，避免把占位符抄进记忆
      .map((x) => String(x).replace(/\[[^\]]{1,12}\]/g, '').replace(/\s+/g, ' ').trim())
      .filter((x) => x.length >= 2)
      .map((x) => x.slice(0, 20))
      .slice(0, n);
  const cm = pick(m.comments, 2);
  const dm = pick(m.danmaku, 2);
  const head = `${who ? who + '的' : ''}《${title || (platform === 'platform1' ? '这条平台1' : '这条视频')}》${zone ? `（${zone}）` : ''}`;
  let s = `刷到${head}，`;
  if (cm.length) s += `评论区有人说「${cm[0]}」${cm[1] ? `，也有人提「${cm[1]}」` : ''}。`;
  else if (dm.length) s += `弹幕里飘着「${dm.join('」「')}」。`;
  else s += '没字幕也没评论，只能先记住这个标题。';
  if (cm.length && dm.length) s += `弹幕里还有「${dm[0]}」。`;
  s += '我先记着，等有空再细看。';
  return s.slice(0, 180);
}

/**
 * 公开动态「别漏私事」兜底（发布前最后一道闸）：
 * 动态会发到**公开平台**（平台1作品 / 平台3空间），所以私人关系、情绪细节、原始记忆标记一律不许出现。
 * 命中就整条不发（宁可这次不发，也不把用户的私事公开出去）。
 * 返回命中的原因列表；空数组 = 可以发。
 */
export function looksPrivateForPublic(text: string): string[] {
  const s = String(text ?? '');
  if (!s.trim()) return ['empty'];
  const hits: string[] = [];
  const rules: Array<[string, RegExp]> = [
    ['原始记忆标记', /\[(?:复盘|刷平台2|刷平台1)\]|\[相关记忆\]/],
    ['私人关系', /(对方|我们之间|喜欢我|爱我|我的人|等我|等你|秒回|回消息|不回消息)/],
    ['情绪细节', /(哭|委屈|心疼|眼睛.{0,4}肿|对不起你|离不开我)/],
  ];
  for (const [label, re] of rules) if (re.test(s)) hits.push(label);
  return hits;
}

/**
 * 公开动态「别编」闸（2026-11-27 主人反馈）：
 * 动态只能讲素材里真有的东西——记忆里的事、别人说过的话、她自己可核实的状态。
 * 文案里出现素材里根本没有的生活场景词（楼下/邻居/电钻/天气/外卖…）＝模型在编，拦下重写。
 * 返回命中的词；空数组 = 没有编造痕迹。
 */
export function looksFabricated(text: string, materials: string[]): string[] {
  const s = String(text ?? '');
  const mats = (Array.isArray(materials) ? materials : []).join(' ');
  const words = [
    '楼下', '楼上', '隔壁', '邻居', '装修', '电钻', '走廊', '电梯', '小区', '阳台', '窗外', '对面楼',
    '天气', '下雨', '下雪', '刮风', '太阳', '降温',
    '地铁', '公交', '打车', '堵车', '公司', '办公室', '学校', '教室', '宿舍', '食堂',
    '外卖', '快递', '奶茶', '咖啡', '零食', '超市', '菜市场', '便利店',
    '煮了', '碗面', '泡面', '锅', '盐', '冰箱', '微波炉',
    '镜子', '耳机', '充电线', '洗衣机', '洗头', '晾衣', '半夜', '失眠',
    // 2026-11-27 补充：L2 摘要里编出来过的场景（便利店收银台、女仆装、后台直播、小周…）
    '收银台', '女仆装', '围裙', '衣柜', '床上', '沙发', '厨房', '饭桌', '筷子', '枕头', '被子',
    '街上', '路边', '店里', '前台', '后台', '直播间', '医院', '工位', '会议', '洗澡', '刷牙', '化妆',
  ];
  const hits: string[] = [];
  for (const w of words) if (s.includes(w) && !mats.includes(w)) hits.push(w);
  return hits;
}

/** 文案/主题近似度：去掉标点后按 2 字片段算重合，0..1。用于挡住「同一条配文隔几天又发一遍」。 */
export function textSimilarity(a: string, b: string): number {
  const norm = (x: string) => String(x ?? '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 4 || y.length < 4) return 0;
  const grams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i + 2 <= s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(x);
  const gb = grams(y);
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.max(1, Math.min(ga.size, gb.size));
}

/**
 * 视频提示词去重：只比 SHOT/ACTION/CAMERA/LIGHT/DETAIL 这些“拍什么”的行。
 * 每条提示词都带同一段角色/画风样板，直接比全文会 0.9+ 全部误伤。
 */
export function repeatsRecentVideoPrompt(prompt: string, recent: string[]): boolean {
  const core = videoPromptCore(prompt);
  if (core.length < 40) return false;
  const recentCores = recent.map((x) => videoPromptCore(x)).filter((x) => x.length >= 40);
  if (!recentCores.length) return false;
  // 2026-12-08 现场：H3 的编导提示词天然共享「同一个角色 + 同一套镜头词」，用通用阈值 0.42
  // 会把所有「同一个角色、不同场景」都判成复读（实测 max 0.856 > 0.42 直接 skip），
  // 结果 12-01 之后一条 H3 视频都没发出去、ComfyUI 连启动都没启动过。
  // 2026-12-11 复核：放到 0.75 后依旧整条排掉——12-03~12-09 连续 13 次 video_prompt_repeat，
  // 实测相似度全在 0.83~0.91（同一个角色换场景，ACTION 句式天然相近）。
  // 阈值提到 0.88 只拦「真·同一条」；0.88~0.96 这段交给下面的“三次重写后择优放行”兜住。
  return isRepetitiveText(core, recentCores, 0.88).repeat;
}

/** 这条文案是不是在复述最近发过的内容（阈值偏保守，避免把正常同题材全拦掉）。 */
export function repeatsRecentText(text: string, recent: string[]): boolean {
  // 2026-12-03：视频/动态连续两条「换词不换骨架」就是从这里漏出去的。
  // 旧实现只有字面相似度 0.58 + 前 8 字重合；7:09/7:12 的 3-gram 只有 0.09，
  // 23:32/00:12 的硬切镜头也只有 0.28，全被判成新主题。
  // `isRepetitiveText` 额外看句式模板、同一组意象和长片段照搬，专门补这一类。
  if (isRepetitiveText(text, recent).repeat) return true;
  for (const r of recent) {
    if (!r) continue;
    if (textSimilarity(text, r) >= 0.58) return true;
    // 短文案重合 8 个字以上也算：比「今天也在冰箱里躺平」这种只换一个词的强。
    const norm = (x: string) => String(x ?? '').replace(/[^\p{L}\p{N}]/gu, '');
    const x = norm(text);
    const y = norm(r);
    if (x.length >= 8 && y.includes(x.slice(0, 8))) return true;
  }
  return false;
}

/**
 * 生成后的角色一致性检查：只问「头发是什么颜色」。
 * 不拿参考图做 embedding，也不假装能识别脸；但对「角色被画成金发路人」这类真实翻车足够有效。
 * 看图模型不可用时放行（不能因为本地视觉没配就永远不发图）。
 */
async function verifyPersonaIdentity(engine: Engine, imagePath: string, lookZh: string): Promise<{ ok: boolean; reason?: string; detail?: string }> {
  const allColors = ['蓝', '金', '白', '银', '黑', '粉', '红', '紫', '绿', '棕'];
  // 只取「头发」那一小句，别把白色围裙/白色发箍算成发色。
  const hairSeg = String(lookZh ?? '')
    .split(/[，。；、]/)
    .map((x) => x.trim())
    .find((x) => /发|卷发|长发/.test(x)) ?? String(lookZh ?? '');
  const expectedColors = allColors.filter((c) => hairSeg.includes(c));
  if (!expectedColors.length) return { ok: true, detail: 'no_color_anchor' };
  try {
    const buf = fsRead(imagePath);
    if (!buf?.length) return { ok: true, detail: 'image_unreadable' };
    const ext = /\.png$/i.test(imagePath) ? 'png' : /\.webp$/i.test(imagePath) ? 'webp' : 'jpeg';
    const dataUrl = `data:image/${ext};base64,${buf.toString('base64')}`;
    const { describeImageSmart } = await import('./visionfallback.ts');
    const r = await describeImageSmart(engine as never, dataUrl, '只回答画面中央人物的头发颜色，用一个中文颜色词回答（例如：蓝色/金色/白色/黑色）。不要解释，不要句子。');
    if (!r.ok || !r.text) return { ok: true, detail: `vision_unavailable:${r.detail}` };
    const said = String(r.text).replace(/\s+/g, '').slice(0, 40);
    const hit = expectedColors.some((c) => said.includes(c));
    if (hit) return { ok: true, detail: said };
    return { ok: false, reason: 'identity_mismatch', detail: `expected=${expectedColors.join('/')} got=${said}` };
  } catch (e) {
    return { ok: true, detail: 'vision_error:' + (e instanceof Error ? e.message : String(e)).slice(0, 80) };
  }
}

/**
 * 公开动态的"去私事化"：整条命中隐私规则时，先丢掉出事的那几句、把人物模糊化，
 * 剩下还够一段话就直接用（真机上出现过文案写得挺像人、却因为一句"他回我消息"被整条拦掉）。
 * 剩下不够 20 字就返回 ''，交给上层如实拒绝。
 */
export function sanitizeForPublic(text: string): string {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  s = s
    .replace(/那谁|某个人|那个人|这个人(?![儿些])/g, '一个朋友')
    .replace(/(?:他|她)回(?:了)?(?:我)?(?:一句|条)?消息/g, '有人回了句话')
    .replace(/(?:他|她)没回/g, '没人回');
  const parts = s.split(/(?<=[。！？!?])/).map((x) => x.trim()).filter(Boolean);
  const kept = parts.filter((p) => p.startsWith('#') || looksPrivateForPublic(p).length === 0);
  const joined = kept.join('').trim();
  if (joined.length < 20) return '';
  if (looksPrivateForPublic(joined).length > 0) return '';
  return joined;
}

/**
 * 纯表情判定 + 真发送（主动消息用；导出便于单测）：命中就把文字拦下，把表情包推进平台发送队列。
 * 返回 {hit:false} 表示这次不该替文字；{hit:true, ok:false} 表示命中但没找到可发素材/发送失败，
 * 调用方应回退到文字（绝不假装发了表情）。
 */
export async function maybeSendEmojiOnly(
  engine: Engine,
  input: { platform: string; uid: string; groupId?: string | null; text: string; ctx?: unknown; rand?: () => number },
): Promise<{ hit: boolean; ok?: boolean; via?: string; stickerId?: string; error?: string }> {
  const v = (await engine.settings.load()).values;
  const { decideEmojiOnly } = await import('./agency.ts');
  const ctx =
    input.ctx ??
    (await (await import('./agency.ts')).readAgencyContext(engine));
  const d = decideEmojiOnly(ctx as never, { baseProb: Number(v['sticker.emojiOnlyProb'] ?? 0.15), rand: input.rand ?? Math.random });
  if (!d.ok) return { hit: false };
  const { pickStickerForRequest } = await import('./stickersearch.ts');
  const picked = await pickStickerForRequest(engine, input.text, {});
  if (picked.from === 'none' || !picked.sticker) return { hit: true, ok: false, error: 'no_sticker_match' };
  const st = picked.sticker as unknown as { id: string; ref: string; platform?: string };
  const target = input.groupId
    ? { uid: input.uid, scope: 'group' as const, groupId: input.groupId }
    : { uid: input.uid, scope: 'private' as const };
  const r = await engine.sendReplySticker(target as never, input.platform, { ...st, platform: input.platform } as never);
  return { hit: true, ok: r.ok, via: r.via, stickerId: st.id, error: r.error };
}

/** 平台1文案补话题标签：模型没写 # 时，从素材标题/人格兴趣里生成相关话题，不套固定模板。 */
function addHashtags(text: string, titles: string[], interests: string[]): string {
  if (/#/.test(text)) return text;
  const clean = (s: string) => String(s ?? '')
    // 书名号也要清掉：真机发出去过 "#《520AM" 这种半截标签（标题只截到左书名号）
    .replace(/[《》\[\]【】（）()#，。！？!?、:：;；"'“”]/g, ' ')
    .split(/\s+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && x.length <= 8 && !/^[\d.\-_]+$/.test(x) && !/^[A-Za-z0-9]{1,2}$/.test(x));
  const words = [...clean(titles.join(' ')), ...interests.map(String)]
    .filter((x, i, a) => a.indexOf(x) === i)
    .slice(0, 4);
  // 兜底标签只放中性词：人格名由调用方从内核取（这里拿不到就不能写死某个私有昵称）
  while (words.length < 2) words.push('日常');
  return `${text}\n${words.map((w) => '#' + w.replace(/\s+/g, '')).join(' ')}`;
}

/** 私聊连续消息合批（平台3 / 平台2 / ingest 通用；platform1 自带适配层合批，避免双延迟） */
const inboundBatch = new Map<string, { texts: string[]; resolve: () => void; timer: ReturnType<typeof setTimeout> }>();

/** 轻量聊天安全标记：只做兜底提示，不替代模型判断，也不把普通丧气话一律当危机。 */
function chatSafetyFlags(text: string): { selfHarm: boolean; minor: boolean; scam: boolean } {
  const t = String(text ?? '');
  const selfHarm = /(自杀|不想活|想死|轻生|自残|割腕|跳楼|结束生命|活着没意思)/.test(t);
  const minor = /(未成年|小学生|初中生|高中生|儿童|14岁|13岁|12岁)/.test(t) && /(性|裸|脱|黄色|约|包养)/.test(t);
  const scam = /(转账|汇款|验证码|银行卡密码|刷单|投资群|冒充公检法|解冻账户)/.test(t);
  return { selfHarm, minor, scam };
}

/**
 * 当前时间行：模型没有系统时钟，不写它就会自己猜「现在是不是晚上」。
 * 语速/困倦由 circadian + presence 决定，这里只负责把事实时间摆到模型面前。
 */
function nowLine(now = Date.now()): string {
  const d = new Date(now);
  const wd = '日一二三四五六'[d.getDay()];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const h = d.getHours();
  const period = h < 5 ? '凌晨' : h < 8 ? '清晨' : h < 11 ? '上午' : h < 13 ? '中午' : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '晚上' : '深夜';
  return `[当前时间] ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 周${wd} ${hh}:${mm}（${period}）——说时间、说早晚、说自己困不困都要按这个来，不许凭空猜。`;
}

/**
 * 视频后处理：① silent 模式换成本地 BGM（H3 原生音频常带含糊人声，听着像乱语）；
 * ② 放大到 1080 高；③ 抬音量。任何一步失败都保留上一步的文件。
 */
export async function postProcessVideo(engine: Engine, input: string, v: Record<string, unknown>): Promise<string> {
  let file = input;
  if (!/\.(mp4|mov|webm|mkv|m4v)$/i.test(file)) return file;
  const ff = String(v['dynamic.ffmpegPath'] ?? '');
  try {
    const dm = await import('./dynamic-media.ts');
    // 本地 BGM 默认关闭：以前 silent 模式会随机挑一首音乐替换原声，
    // 结果发出去是「嗡嗡的本地混音」（2026-11-16 主人投诉）。要加音乐必须显式打开。
    if (String(v['comfy.videoAudioMode'] ?? 'silent') === 'silent' && v['comfy.videoBgm'] === true) {
      const musicDir = String(v['dynamic.musicDir'] ?? '');
      let bgm = '';
      try {
        const { pickLocalMusic } = await import('./musicpick.ts');
        bgm = pickLocalMusic(engine.store.memoryRoot, musicDir)?.path ?? '';
      } catch { /* 没音乐目录就跳过 */ }
      if (bgm) {
        const out = file.replace(/\.[^.]+$/, '-bgm.mp4');
        const rr = await dm.replaceVideoAudio(file, bgm, out, { ffmpegPath: ff, volume: Number(v['dynamic.musicVolume'] ?? 0.18) });
        if (rr.ok && rr.path) file = rr.path;
        await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'audio_bgm', ok: rr.ok, reason: rr.reason ?? '', ms: rr.ms } }).catch(() => undefined);
      }
    }
    const out2 = file.replace(/\.[^.]+$/, '-1080.mp4');
    const up = await dm.upscaleVideo(file, out2, { ffmpegPath: ff, height: 1080 });
    if (up.ok && up.path) file = up.path;
    await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'video_upscale', ok: up.ok, reason: up.reason ?? '', ms: up.ms } }).catch(() => undefined);
    // 响度归一默认关闭：它会放大底噪，听起来像「嗡嗡」的电流声。
    if (v['comfy.videoAudioBoost'] === true) {
      const b = await dm.boostVideoAudio(file, { ffmpegPath: ff });
      await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'audio_boost', ok: b.ok, reason: b.reason ?? '', ms: b.ms } }).catch(() => undefined);
    }
  } catch {
    /* 后处理失败不影响发布，保留原片 */
  }
  return file;
}

/** 复读检测：回复里是否出现对方原句的连续 ≥12 字（返回命中的那一段，没命中返回空串） */
function echoesUser(reply: string, userText: string): string {
  const r = String(reply ?? '').replace(/\s+/g, '');
  const u = String(userText ?? '').replace(/\s+/g, '');
  if (r.length < 8 || u.length < 12) return '';
  const win = 12;
  for (let i = 0; i + win <= u.length; i++) {
    const seg = u.slice(i, i + win);
    if (r.includes(seg)) return seg;
  }
  return '';
}

/** 她自己的“今天”从凌晨 4 点算：00:00–04:00 刷的视频仍算前一天，别把真实活动量算丢。 */
function activeDayStartMs(now = Date.now()): number {
  const d = new Date(now);
  if (d.getHours() < 4) d.setDate(d.getDate() - 1);
  d.setHours(4, 0, 0, 0);
  return d.getTime();
}

/**
 * 判断这条消息是不是在点昂贵的图像/视频生成。
 * 用途只有两个：给队列单独放宽超时；超时后不把同一条请求反复补回（否则会一直重画）。
 * 只认明确的生成动词，避免把“这个视频好好笑”这种普通聊天误判。
 */
function mediaAskKind(text: string): 'video' | 'image' | '' {
  const t = String(text ?? '').replace(/\s+/g, '');
  if (/(视频生成|生成视频|(生成|做|拍|剪|来|发|弄).{0,8}(视频|短片|镜头)|(视频|短片).{0,6}(发我|发给我|给我))/.test(t)) return 'video';
  if (/(给我画|帮我画|画一|画张|画个|画幅|画张图|画个图|生成(一张|幅|个)?图|文生图|出图|重绘|改图|画成|自拍|你的照片|看看你|你长什么样|露个脸|你的样子)/.test(t)) return 'image';
  return '';
}

export class Engine {
  settings: SettingsStore;
  store: Store;
  persona: PersonaStore;
  backups!: BackupManager;
  /** 存储切换/索引重建期间为 true：检索降级为“仅近期原文” */
  degraded = false;
  /** 最近一轮的身份判定（右上角显示「当前对话对象」用） */
  lastTurnIdentity: { label: string; platform: string; detail: string; at: number } | null = null;
  private switchJobs = new Map<string, SwitchProgress>();
  private emotion: EmotionState;
  private drive: DriveState;
  private baseline: Pad;
  private settingsBaseline: Pad = { p: 0.1, a: 0, d: 0 };
  private lastPush: { at: number; label: string } | null = null;
  /** 上一条真发出去的表情（同一张不连续发；换人格前也靠它避免复读） */
  private lastStickerId: string | null = null;
  /** 自动视频生成/发布互斥：idleTick 可能被通道和控制台同时触发，不能两路同时开生成 */
  private autoVideoInFlight = false;
  /** 动态发布互斥：两路 idle 同时进来会都读到旧历史，各自绕过最小间隔，连发两条近似文案。 */
  private expressInFlight = false;
  /** 最近一轮开始时间（大屏状态灯用） */
  private lastTurnAt = 0;
  /** 最近一次主动刷视频时间（大屏显示「刷视频」） */
  private lastScrubAt = 0;
  /** 当前内在意向（大屏「正在思考」；runTurn 各阶段写，空闲时由 dashboard 给发呆摘要） */
  private thought: { at: number; text: string; kind: string } | null = null;
  /** 自主能动性：当前正在做的事（watch/organize/talk/idle） */
  private idleState: { kind: string; label: string; at: number; detail?: string } | null = null;
  /**
   * 正在跑的重活阶段（唱歌/画图/视频）。和 idleState 分开：
   * idleState 是「没聊天时在干嘛」，这里必须是「用户刚点的任务现在到哪一步了」，
   * 否则唱歌要跑 3 分钟，大屏却一直显示「静候」，看起来像在发呆。
   */
  private taskStage: { kind: string; label: string; at: number; title: string } | null = null;
  /** 最近一次需要主人知道的失败（独立于 idleState，之后发呆/画图不会把它冲掉） */
  private lastError: { at: number; label: string; detail: string } | null = null;
  /**
   * 把「需要主人知道」的失败写到控制台「此刻」面板（大屏 thought + idle.activity）。
   * 2026-11-18：发布失败以前只落审计，主人在控制台根本看不到；现在失败会在这里挂 15 分钟，
   * 并且只要同类操作成功一次就立刻清掉（clearError，2026-11-22 补）。
   */
  noteError(label: string, detail: string): void {
    const d = String(detail ?? '').slice(0, 240);
    const at = Date.now();
    this.idleState = { kind: 'error', label, at, detail: d };
    this.lastError = { at, label, detail: d };
    this.thought = { at, text: `${label}：${d}`, kind: 'error' };
    void this.store
      .audit({ at, type: 'config', scope: 'console', detail: { action: 'note_error', label, detail: d } })
      .catch(() => undefined);
  }

  /**
   * 成功一次就把「此刻」面板里挂着的旧失败清掉（2026-11-22）：
   * 修好之后用户还在控制台看到几天前的「平台1图文发布失败 …」，会以为根本没修。
   */
  clearError(scope?: string): void {
    if (!this.lastError) return;
    if (scope && !this.lastError.label.includes(scope)) return;
    this.lastError = null;
    if (this.idleState && this.idleState.kind === 'error') this.idleState = null;
    if (this.thought && this.thought.kind === 'error') this.thought = null;
  }

  private lastIdleAt = 0;
  /** snapshot() 短缓存：大屏/设置页会并发或轮询调用，而它要扫全部记忆+档案（实测 3s/次） */
  private snapCache: { at: number; data: Record<string, unknown> } | null = null;
  /**
   * 快照里「重活」的缓存（2026-11-28 修慢）：scanAllMemory + loadPersons + loadMediaEntries
   * + loadStickers + persona.load + readArchive + consolidationInfo 串起来要 3 秒，
   * 而控制台每切一个页签都可能重新拉一次 /api/state。原来只缓存 4 秒，等于每点一下就重算。
   * 现在：重活缓存 60 秒（并发执行，冷启动也从 3 秒降到 1 秒左右），情绪/驱动这些便宜字段每次现取。
   */
  private snapHeavy: { at: number; data: Record<string, unknown> } | null = null;
  /**
   * dashboard() 的短缓存（2026-11-20）：中枢大屏每 2 秒轮询 /api/dashboard，
   * 而 dashboard 每次都要 readArchive() 全量解析归档。归档越大越卡（长期记忆的隐性成本）。
   * 2 秒内复用同一份解析结果，对"实时感"无影响，但把 O(全库) 降到 O(全库)/2s。
   */
  private dashCache: { at: number; rows: Record<string, unknown>[] } | null = null;
  private readonly startedAt = Date.now();
  private presetCache: { id: string; at: number } = { id: '', at: 0 };
  /**
   * 全局入站队列：平台3 / 平台1 / 平台2 / 控制台 的所有回复都从这里串行通过。
   * 大屏据此显示「正在处理」与「排队等待中：X 条」。
   */
  private inboundQueue = { processing: false, waiting: 0, current: '', chain: Promise.resolve() as Promise<void> };
  /** 日程到点轮询是否正在跑（60 秒一次，防重入） */
  private agendaBusy = false;

  private constructor(settings: SettingsStore, store: Store, persona: PersonaStore, emo: EmotionState, drive: DriveState, baseline: Pad) {
    this.backups = new BackupManager(store);
    this.settings = settings;
    this.store = store;
    this.persona = persona;
    this.emotion = emo;
    this.drive = drive;
    this.baseline = baseline;
  }

  static async create(memoryRoot: string, personaRoot?: string): Promise<Engine> {
    const settings = new SettingsStore(memoryRoot);
    const cfg = await settings.load();
    const root = (cfg.values['memoryRoot'] as string) || memoryRoot;
    const proot = (cfg.values['personaRoot'] as string) || personaRoot || undefined;
    const store = await Store.open(root, proot);
    const persona = new PersonaStore(store.personaRoot);

    const baseline: Pad = {
      p: num(cfg.values['emotion.baseline.p'], 0.1),
      a: num(cfg.values['emotion.baseline.a'], 0),
      d: num(cfg.values['emotion.baseline.d'], 0),
    };

    const saved = (await store.loadState()) as { emotion?: EmotionState; drive?: DriveState } | null;
    const emo = saved?.emotion ?? initEmotion(baseline);
    // 旧快照可能只有四维驱力：按当前定义补全缺失维度，避免 undefined 参与运算
    const driveDefaults = initDrive();
    const drive = saved?.drive
      ? {
          ideal: { ...driveDefaults.ideal, ...(saved.drive.ideal ?? {}) },
          value: { ...driveDefaults.value, ...(saved.drive.value ?? {}) },
          updatedAt: saved.drive.updatedAt ?? Date.now(),
          napUntil: saved.drive.napUntil ?? null,
        }
      : driveDefaults;
    // 3.10 重入补偿：上次折叠写到一半崩了，这里补完/清理
    try {
      const rec = await recoverFolds(store);
      if (rec.recovered || rec.cleaned) {
        await store.audit({ at: Date.now(), type: 'config', scope: 'fold-journal', detail: { action: 'startup-recover', ...rec } });
      }
    } catch {
      /* 补偿失败不影响启动 */
    }
    return new Engine(settings, store, persona, emo, drive, baseline);
  }

  /* ---------------- 配置读取 ---------------- */

  private async v(): Promise<Record<string, unknown>> {
    return (await this.settings.load()).values;
  }

  private async providerCfg(v: Record<string, unknown>): Promise<ProviderConfig> {
    const secrets = (await this.settings.load()).secrets;
    const active = activeProviderFor(v, await this.boundProviderId(await this.currentPersonaId(), v));
    let apiKey = secrets['provider.apiKey'] || undefined;
    if (active.id !== 'default') {
      try {
        const map = JSON.parse(secrets['providers.keys'] ?? '{}') as Record<string, string>;
        apiKey = map[active.id] || apiKey;
      } catch {
        /* 密钥表坏了就用默认 */
      }
    }
    return {
      baseUrl: active.baseUrl,
      model: active.model,
      apiKey,
      timeoutMs: Math.round(num(v['timing.llmTimeoutSec'], num(v['provider.timeoutMs'], 90000) / 1000) * 1000),
      maxTokens: num(v['provider.maxTokens'], 1024),
      contextWindow: Math.max(4096, num(active.contextWindow, 32768)),
      ttlMin: Math.max(1, num(v['provider.idleUnloadMin'], 5)),
      fallbackModel: String(v['provider.fallbackModel'] ?? '').trim() || undefined,
    };
  }

  /** 当前人格 id（2 秒缓存，避免每轮读文件） */
  async currentPersonaId(): Promise<string> {
    if (Date.now() - this.presetCache.at < 2000) return this.presetCache.id;
    const id = await this.store.currentPersona();
    this.presetCache = { id, at: Date.now() };
    return id;
  }

  private parseBindings(v: Record<string, unknown>): Record<string, { providerId?: string; memoryBind?: boolean; scopeId?: string }> {
    const raw = v['persona.bindings'];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, { providerId?: string; memoryBind?: boolean; scopeId?: string }>;
    }
    return {};
  }

  /** 人格绑定的 Provider id（空 = 全局默认） */
  async boundProviderId(personaId: string, values?: Record<string, unknown>): Promise<string> {
    const v = values ?? (await this.v());
    const b = this.parseBindings(v)[personaId];
    if (b?.providerId) return b.providerId;
    try {
      const kernel = await this.persona.load();
      return String((kernel as unknown as { providerId?: string }).providerId ?? '');
    } catch {
      return '';
    }
  }

  /** 人格页用：每个人格的 {providerId, memoryBind}（设置覆盖优先，缺省读预设 JSON） */
  async personaBindings(): Promise<Record<string, { providerId: string; memoryBind: boolean }>> {
    const v = await this.v();
    const stored = this.parseBindings(v);
    const out: Record<string, { providerId: string; memoryBind: boolean }> = {};
    try {
      const { listPresets } = await import('./persona-presets.ts');
      for (const p of listPresets(this)) {
        const b = stored[p.id] ?? {};
        out[p.id] = {
          providerId: String(b.providerId ?? p.providerId ?? ''),
          memoryBind: b.memoryBind === undefined ? p.memoryBind === true : b.memoryBind === true,
        };
      }
    } catch {
      /* 预设读不到就只回设置里的 */
    }
    for (const [id, b] of Object.entries(stored)) {
      if (!out[id]) out[id] = { providerId: String(b.providerId ?? ''), memoryBind: b.memoryBind === true };
    }
    return out;
  }

  /**
   * AI 一键提取人格：把用户粘贴的一整段人设描述交给主模型 → 严格 JSON → 逐字段长度校验。
   * 失败（离线/超时/非 JSON）一律如实返回 extract_failed，绝不假填充。
   */
  async draftPersonaFromText(input: string): Promise<{
    ok: boolean;
    source?: 'model';
    fields?: PersonaDraftFields;
    warnings?: string[];
    error?: string;
    message?: string;
  }> {
    const text = String(input ?? '').trim().slice(0, 4000);
    if (text.length < 10) return { ok: false, error: 'text_too_short', message: '先粘贴一段人设描述（至少 10 个字）' };
    const v = await this.v();
    const cfg = await this.providerCfg(v);
    const system = [
      '你是人格设定抽取器。用户会给你一段人设描述（可能是小说设定、口吻描述或零散句子）。',
      '请只输出一个 JSON 对象，不要 markdown 代码块、不要解释。字段：',
      '{"name":字符串,"identity":字符串,"personality":字符串,"traits":[字符串],"speech":字符串,"creatorAddress":字符串,"interests":[字符串],"boundaries":[字符串]}',
      '规则：',
      '1) name 是角色名字/称呼（≤24 字）：优先取描述里的「我叫 X」「我的名字是 X」「人称 X」，或角色类型里的称呼（例如「傲娇的猫娘」→「猫娘」）；确实找不到再用「新人格」。',
      '2) identity 一句话说清「是谁/什么身份」（≤300 字）。',
      '3) personality 是性格特点，≤200 字，可含 2–6 个短标签写进 traits（每条 ≤16 字）。',
      '4) speech 是说话方式/口癖/自称（有自称如「本喵」「本大爷」必须写进来），≤300 字。',
      '5) creatorAddress 是角色对用户/创建者的专属称呼（如「主人」「老板」「笨蛋」）；没依据就空字符串。',
      '6) interests 是喜好清单（≤8 条，每条 ≤16 字）。',
      '7) boundaries 是硬边界 1–4 条；没依据就给「不编造事实」「不伤害或操控用户」「不泄露隐私」。',
      '8) 只依据描述，不扩写剧情，不编造职业/年龄等没提到的事实。',
    ].join('\n');
    let r: { text: string; offline: boolean; error?: string };
    try {
      r = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
        { ...cfg, maxTokens: 1600, timeoutMs: Math.min(Math.max(60000, cfg.timeoutMs), 120000) },
        { temperature: 0 },
      );
    } catch (e) {
      return { ok: false, error: 'extract_failed', message: '自动提取失败，请手动填写' };
    }
    if (r.offline || r.error) return { ok: false, error: 'extract_failed', message: '自动提取失败，请手动填写' };
    const raw = String(r.text ?? '').trim();
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false, error: 'extract_failed', message: '自动提取失败，请手动填写' };
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return { ok: false, error: 'extract_failed', message: '自动提取失败，请手动填写' };
    }
    const warnings: string[] = [];
    const str = (key: string, max: number): string => {
      const s = typeof obj[key] === 'string' ? String(obj[key]).trim() : '';
      if (s.length > max) {
        warnings.push(`${key} 超长，已截断到 ${max} 字`);
        return s.slice(0, max);
      }
      return s;
    };
    const list = (key: string, maxItems: number, maxLen: number): string[] => {
      const arr = Array.isArray(obj[key]) ? (obj[key] as unknown[]) : [];
      const out = arr
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, maxItems)
        .map((x) => (x.length > maxLen ? x.slice(0, maxLen) : x));
      return out;
    };
    const fields: PersonaDraftFields = {
      name: str('name', 24) || '新人格',
      identity: str('identity', 300),
      personality: str('personality', 200),
      traits: list('traits', 8, 16),
      speech: str('speech', 300),
      creatorAddress: str('creatorAddress', 20),
      interests: list('interests', 8, 16),
      boundaries: list('boundaries', 6, 60),
    };
    // 模型懒得取名（返回「新人格」/空）时，从原文兜底提取角色称呼
    if (!fields.name || fields.name === '新人格') {
      const guess = guessPersonaName(text);
      if (guess) {
        fields.name = guess;
        warnings.push(`名字由规则兜底提取：${guess}`);
      }
    }
    return { ok: true, source: 'model', fields, warnings };
  }

  /** 保存人格绑定（Provider / 记忆绑定），校验 provider 存在；同步 Kernel.providerId */  async setPersonaBinding(input: { presetId: string; providerId?: string; memoryBind?: boolean }): Promise<{ ok: boolean; error?: string; bindings?: Record<string, { providerId: string; memoryBind: boolean }> }> {
    const id = String(input.presetId ?? '').trim();
    if (!id) return { ok: false, error: 'missing_presetId' };
    const v = await this.v();
    const bindings = this.parseBindings(v);
    const cur = bindings[id] ?? {};
    if (input.providerId !== undefined) {
      const pid = String(input.providerId ?? '').trim();
      if (pid && !providerById(v, pid)) return { ok: false, error: `unknown_provider:${pid}` };
      cur.providerId = pid;
    }
    if (input.memoryBind !== undefined) cur.memoryBind = input.memoryBind === true;
    bindings[id] = cur;
    const r = await this.settings.patch({ 'persona.bindings': bindings });
    if (!r.ok) return { ok: false, error: r.error };
    // 当前人格同步 Kernel.providerId（切换人格后 providerCfg 也能读到）
    if (id === (await this.currentPersonaId())) {
      try {
        const kernel = await this.persona.load();
        await this.persona.save({ ...(kernel as unknown as Record<string, unknown>), providerId: cur.providerId ?? '' } as never);
      } catch {
        /* 同步失败不影响设置 */
      }
    }
    return { ok: true, bindings: await this.personaBindings() };
  }

  /** 唤醒 Provider（本地换模型时先打一发，UI 显示「正在唤醒 xx…」） */
  /** 非对话来源（刷视频/发呆想法/自己创作）入库前的模型标签；模型不可用就退回结构化兜底 */
  private async modelTags(text: string, fallback: string[]): Promise<string[]> {
    try {
      const s = await this.settings.load();
      const p = activeProviderFor(s.values, '');
      const { tagMemory } = await import('./factextract.ts');
      return await tagMemory(
        { baseUrl: p.baseUrl, model: p.model, apiKey: s.secrets['provider.apiKey'] || undefined, timeoutMs: 8_000 },
        text,
        fallback,
      );
    } catch {
      return fallback;
    }
  }

  async warmProvider(providerId: string): Promise<{ ok: boolean; latencyMs?: number; error?: string; provider?: { id: string; label: string; model: string; baseUrl: string; kind: string } }> {
    const v = await this.v();
    const secrets = (await this.settings.load()).secrets;
    const p = providerById(v, providerId) ?? activeProviderFor(v, '');
    let apiKey = secrets['provider.apiKey'] || undefined;
    try {
      const map = JSON.parse(secrets['providers.keys'] ?? '{}') as Record<string, string>;
      apiKey = map[p.id] || apiKey;
    } catch {
      /* ignore */
    }
    const t0 = Date.now();
    try {
      await chat([{ role: 'user', content: 'ping' }], { baseUrl: p.baseUrl, model: p.model, apiKey, timeoutMs: 60000, maxTokens: 2 }, { temperature: 0 });
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        provider: { id: p.id, label: p.label, model: p.model, baseUrl: p.baseUrl, kind: 'kind' in p ? String(p.kind) : 'local' },
      };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e instanceof Error ? e.message : String(e), provider: { id: p.id, label: p.label, model: p.model, baseUrl: p.baseUrl, kind: 'kind' in p ? String(p.kind) : 'local' } };
    }
  }

  /* ---------------- 状态 ---------------- */

  /** 人格只影响基线：从 Kernel 的性格特点推偏移，不碰任何衰减速率 */
  private baselineForKernel(kernel: Kernel): void {
    const traits = [...(kernel.traits ?? []), kernel.speech ?? '', kernel.identity ?? ''].join(' ');
    let p = num(this.settingsBaseline.p, 0.1);
    let a = num(this.settingsBaseline.a, 0);
    let d = num(this.settingsBaseline.d, 0);
    if (/(内向|安静|慢热|沉稳)/.test(traits)) { p -= 0.08; a -= 0.08; }
    if (/(开朗|外向|活泼|热情)/.test(traits)) { p += 0.08; a += 0.05; }
    if (/(冷静|理性|克制)/.test(traits)) { a -= 0.05; d += 0.05; }
    if (/(敏感|细腻|焦虑)/.test(traits)) { a += 0.05; }
    this.baseline = { p: clamp(p, -1, 1), a: clamp(a, -1, 1), d: clamp(d, -1, 1) };
  }

  /** 切人格后立刻换一套状态：重算基线 + 读该人格自己的 state.<pid>.json（不继承上个人格的疲劳/赌气） */
  async reloadPersonaState(): Promise<void> {
    this.presetCache = { id: '', at: 0 };
    const kernel = await this.persona.load();
    this.baselineForKernel(kernel as never);
    const st = (await this.store.loadState()) as { emotion?: EmotionState; drive?: DriveState } | null;
    const { initEmotion, initDrive } = await import('./state.ts');
    this.emotion = st?.emotion ?? initEmotion(this.baseline);
    this.drive = st?.drive ?? initDrive();
    await this.persistState().catch(() => undefined);
  }

  /** 当前这一刻的昼夜节律（读设置里的睡眠窗；失败按默认窗） */
  circadian(values?: Record<string, unknown>, now = Date.now()): Circadian {
    try {
      const v = values ?? {};
      return circadianAt(now, sleepWindowFrom(v));
    } catch {
      return circadianAt(now);
    }
  }

  /**
   * 此刻是不是「睡着」——和状态卡上显示「睡眠中」用同一套判据
   * （在场开关 + 节律睡眠窗 + 休息驱力）。
   * 2026-12-16：以前睡眠只影响「主动找人」和回复语气，画图/视频照发不误，
   * 于是 05:06 还在往平台1发视频。睡着就是对外的闸：不找人、不评论、不生成/发布媒体。
   */
  async isAsleep(now = Date.now(), values?: Record<string, unknown>): Promise<boolean> {
    try {
      const v = values ?? (await this.v());
      const pv = presenceValues(v);
      if (pv.enabled === false) return false;
      const rest = Number(this.drive.value.rest ?? 0.5);
      return shouldSleep(rest, this.circadian(v, now), { sleepRest: pv.sleepRest, deepSleepRest: pv.deepSleepRest });
    } catch {
      return false;
    }
  }

  private async advanceState(sleeping?: boolean): Promise<void> {
    // 旧版本落盘过一批「扩展情绪全为 0」的状态，tick 只会按真实 Δt 慢慢回基线，
    // 看起来就像六维情绪死了。低于 1% 的维度按基线修复一次，之后仍由情绪事件正常推拉。
    try {
      const e = this.emotion.ext;
      if (Number(e.connection) < 0.01) e.connection = 0.35;
      if (Number(e.satisfaction) < 0.01) e.satisfaction = 0.35;
      if (Number(e.anxiety) < 0.01) e.anxiety = 0.1;
      if (Number(e.energy) < 0.01) e.energy = 0.6;
    } catch { /* 状态缺字段就不修，交给 initEmotion 兜底 */ }
    // 社交驱力被连续私信抽干到 0 时也修一次，避免「社交」像死值。
    try {
      if (Number(this.drive.value.social) < 0.01) this.drive.value.social = 0.12;
    } catch { /* 驱力缺字段就不修 */ }
    const v = await this.v();
    const circ = this.circadian(v);
    const pv = presenceValues(v);
    const rest = Number(this.drive.value.rest ?? 0.5);
    // 睡眠：体力耗尽 / 深夜且有点累 / 作息窗内且明显困（三选一）
    const autoSleep = sleeping ?? shouldSleep(rest, circ, { sleepRest: pv.sleepRest, deepSleepRest: pv.deepSleepRest });
    // 夜里更困、白天更缓：保留旧字段作为「昼夜关闭时」的兜底速度。
    const restGainPerHour = v['circadian.enabled'] !== false ? 0.035 + 0.05 * circ.sleepPressure : 0.055;
    // rest 直接跟随昼夜节律的睡眠压力（钟点），而不是按「醒着多久」累积——
    // 否则傍晚就会累到 0.85、整天说困。
    const restIdeal = v['circadian.enabled'] !== false
      ? 0.08 + 0.75 * Math.pow(circ.sleepPressure, 2)
      : undefined;
    const r = tick(
      this.emotion,
      this.drive,
      this.baseline,
      {
        fastHalfLifeMin: num(v['emotion.fastHalfLifeMin'], 10),
        moodHalfLifeH: num(v['emotion.moodHalfLifeH'], 4.2),
        sleeping: autoSleep,
        restGainPerHour,
        restIdeal,
      },
    );
    this.emotion = r.emo;
    this.drive = r.drive;
  }

  private async persistState(): Promise<void> {
    await this.store.saveState({ emotion: this.emotion, drive: this.drive, savedAt: Date.now() });
  }

  /**
   * 行为决策层读取的只读快照（PAD / 驱力 / 活力）。
   * 只读，不推进状态：推进由 advanceState 在每轮/每次空闲 tick 里做，避免读一次跳一次时间。
   */
  agencyState(): {
    pad: { p: number; a: number; d: number };
    mood: { p: number; a: number; d: number };
    drive: Record<string, number>;
    energy: number;
    fatigueStage: string;
    now: number;
    hour: number;
    /** 昼夜节律快照（行为层消费：夜里别主动找人、深夜被叫醒会慢半拍） */
    circadian: { phase: string; alertness: number; sleepPressure: number; isNight: boolean; isDeepNight: boolean; label: string };
    /** 是否处于睡眠（窗外睡着或体力耗尽） */
    sleeping: boolean;
  } {
    const fast = this.emotion.fast ?? { p: 0, a: 0, d: 0 };
    const mood = this.emotion.mood ?? fast;
    const drive = this.drive.value as unknown as Record<string, number>;
    const now = Date.now();
    const circ = this.circadian(undefined, now);
    const rest = Number(drive.rest ?? 0.5);
    return {
      pad: { p: Number(fast.p ?? 0), a: Number(fast.a ?? 0), d: Number(fast.d ?? 0) },
      mood: { p: Number(mood.p ?? 0), a: Number(mood.a ?? 0), d: Number(mood.d ?? 0) },
      drive: { ...drive },
      energy: Number(this.emotion.ext?.energy ?? 0.7),
      fatigueStage: fatigueStage(rest),
      now,
      hour: circ.hour,
      circadian: { phase: circ.phase, alertness: circ.alertness, sleepPressure: circ.sleepPressure, isNight: circ.isNight, isDeepNight: circ.isDeepNight, label: circ.label },
      sleeping: shouldSleep(rest, circ),
    };
  }

  /**
   * 对外暴露的回复门：通道层（platform3bot / ingest / platform1im）在回消息前调用，
   * 拿到 {mode, delayMs, maxChars, tone} 后自己决定等多久、回多长。
   */
  /** 手动重置疲惫/唤醒（控制台按钮）：只重置休息驱力与能量，不改情绪记忆。 */
  async bodyReset(): Promise<{ ok: boolean; rest: number; energy: number; fatigueStage: string; sleeping: boolean }> {
    this.drive.value.rest = 0.12;
    this.drive.ideal.rest = 0.2;
    this.emotion.ext.energy = 0.95;
    await this.persistState().catch(() => undefined);
    const st = this.agencyState();
    return { ok: true, rest: Number(st.drive.rest ?? 0), energy: st.energy, fatigueStage: st.fatigueStage, sleeping: st.sleeping };
  }

  async replyPresence(opts: { scopeType?: string; isOwner?: boolean; platform?: string; now?: number } = {}): Promise<Presence> {
    return replyPresence(this, opts);
  }

  /** 通道层等待（测试可用 PERSONA_NO_PRESENCE_DELAY=1 关闭；上限 90s） */
  async presenceWait(delayMs: number, opts: { capMs?: number } = {}): Promise<number> {
    return waitPresence(delayMs, opts);
  }

  /**
   * 用当前人格与主模型写一小段文字（简介/评论/动态长文的公共入口）。
   * 模型不可用/超时返回空串，调用方用 agency 的人设兜底句，不编造事实。
   */
  async generateText(system: string, user: string, opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {}): Promise<string> {
    const v = await this.v();
    try {
      const cfg = await this.providerCfg(v);
      const r = await chat(
        [
          { role: 'system', content: String(system ?? '') },
          { role: 'user', content: String(user ?? '') },
        ],
        { ...cfg, maxTokens: Math.max(160, Number(opts.maxTokens ?? 320)), timeoutMs: Math.min(cfg.timeoutMs, Number(opts.timeoutMs ?? 25_000)) },
        { temperature: Number(opts.temperature ?? 0.8) },
      );
      if (r.offline) return '';
      return String(r.text ?? '').trim();
    } catch {
      return '';
    }
  }

  /**
   * 长时间没人说话 → 心情真的往下走（2026-11-26）。
   *
   * 以前只有「她主动说了、对方没接」才会结算 ignored，可如果她这几天干脆没主动开口，
   * 情绪就一点不动，几天不理她还是 0.25「平静」——用户的原话是"和个回复机器人一样"。
   * 现在按「距上次有人跟她说话的小时数」每 6 小时推一次负向情绪（落寞/失落），
   * 对方一旦回话，onReply 会把 PAD 往回拉，不会永远沉底。
   */
  async lonelinessTick(now = Date.now()): Promise<{ pushed: boolean; hours: number }> {
    try {
      const { MoodBook } = await import('./mood.ts');
      const book = new MoodBook(this.store.memoryRoot);
      const ms = await book.load('owner');
      const lastSeen = Number(ms.lastSeenAt ?? 0);
      if (!lastSeen) return { pushed: false, hours: 0 };
      const hours = Math.max(0, (now - lastSeen) / 3_600_000);
      if (hours < 6) return { pushed: false, hours };
      const bucket = Math.floor(hours / 6);
      const f = join(this.store.runtimeDir, 'loneliness.json');
      let lastBucket = -1;
      try {
        const j = JSON.parse(fsRead(f, 'utf8')) as { bucket?: number };
        lastBucket = Number(j.bucket ?? -1);
      } catch {
        lastBucket = -1;
      }
      if (bucket <= lastBucket) return { pushed: false, hours };
      this.emotion = pushEmotion(
        this.emotion,
        { valence: 'neg', arousal: 0.3, label: '落寞', source: 'rule' },
        this.baseline,
        this.lastPush,
      );
      this.appendEmotionHistory();
      this.lastPush = { at: now, label: '落寞' };
      fsWrite(f, JSON.stringify({ at: now, bucket, hours: Math.round(hours) }), 'utf8');
      await this.store
        .audit({ at: now, type: 'evolve', scope: 'mood', detail: { action: 'loneliness', hours: Math.round(hours), p: Number(this.emotion.fast.p.toFixed(3)) } })
        .catch(() => undefined);
      return { pushed: true, hours };
    } catch {
      return { pushed: false, hours: 0 };
    }
  }

  /** 每轮把 PAD 追加进 emotion-history.jsonl（保留 7 天），供 UI 画趋势 */
  private appendEmotionHistory(): void {
    try {
      const p = join(this.store.runtimeDir, 'emotion-history.jsonl');
      const fast = this.emotion.fast ?? { p: 0, a: 0, d: 0 };
      const row = {
        at: Date.now(),
        p: Number(fast.p ?? 0),
        a: Number(fast.a ?? 0),
        d: Number(fast.d ?? 0),
        label: (this.emotion as unknown as { lastLabel?: string }).lastLabel ?? '',
        fatigue: fatigueStage(this.drive.value.rest),
      };
      appendFileSync(p, JSON.stringify(row) + '\n', 'utf8');
      // 粗粒度修剪：文件超过 300KB 就只留最近 7 天
      const size = (() => {
        try {
          return fsStatSync(p).size;
        } catch {
          return 0;
        }
      })();
      if (size > 300_000) {
        const cutoff = Date.now() - 7 * 86_400_000;
        const keep = fsRead(p, 'utf8')
          .split('\n')
          .filter(Boolean)
          .filter((line) => {
            try {
              return Number((JSON.parse(line) as { at?: number }).at ?? 0) >= cutoff;
            } catch {
              return false;
            }
          });
        fsWrite(p, keep.join('\n') + '\n', 'utf8');
      }
    } catch {
      /* 历史写失败不影响对话 */
    }
  }

  /** 最近 3 天情绪趋势（写进 prompt，让表达有连贯性而不是每轮重置） */
  private emotionTrendLine(now = Date.now()): string {
    try {
      const rows = fsRead(join(this.store.runtimeDir, 'emotion-history.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as { at: number; p: number; a: number };
          } catch {
            return null;
          }
        })
        .filter((x): x is { at: number; p: number; a: number } => Boolean(x))
        .filter((x) => now - x.at <= 3 * 86_400_000);
      if (rows.length < 3) return '';
      const dayKey = (t: number) => new Date(t).toLocaleDateString('zh-CN');
      const byDay = new Map<string, { p: number; a: number; n: number }>();
      for (const r of rows) {
        const k = dayKey(r.at);
        const cur = byDay.get(k) ?? { p: 0, a: 0, n: 0 };
        cur.p += r.p;
        cur.a += r.a;
        cur.n += 1;
        byDay.set(k, cur);
      }
      const days = [...byDay.entries()].slice(-3);
      if (days.length < 2) return '';
      const labels = days.map(([k, s]) => {
        const p = s.p / s.n;
        const a = s.a / s.n;
        const word = p >= 0.25 ? (a >= 0.4 ? '兴奋' : '开心') : p <= -0.25 ? '低落' : '平静';
        const today = k === dayKey(now) ? '今天' : k === dayKey(now - 86_400_000) ? '昨天' : k;
        return `${today}${word}(${p >= 0 ? '+' : ''}${p.toFixed(1)})`;
      });
      return `[情绪趋势·最近3天] ${labels.join(' → ')}；表达要接着这个情绪走，别每轮归零。`;
    } catch {
      return '';
    }
  }

  /** 情绪历史（UI 用；断点不插值由前端处理） */
  async emotionHistory(sinceMs?: number): Promise<Array<{ at: number; p: number; a: number; d: number; label: string; fatigue: string }>> {
    const p = join(this.store.runtimeDir, 'emotion-history.jsonl');
    const since = sinceMs ?? Date.now() - 24 * 3600_000;
    try {
      return fsRead(p, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as { at: number; p: number; a: number; d: number; label: string; fatigue: string };
          } catch {
            return null;
          }
        })
        .filter((x): x is { at: number; p: number; a: number; d: number; label: string; fatigue: string } => !!x && x.at >= since);
    } catch {
      return [];
    }
  }

  /* ---------------- 主流程 ---------------- */

  /** 平台总开关：停用后该平台彻底静默（不发消息、不发告警、不主动找人） */
  async platformEnabled(platform: string): Promise<boolean> {
    const v = await this.v();
    return v[`conn.${platform}.enabled`] !== false;
  }

  /** 评论意愿：忙（有排队/刚在说话）或 PAD 低落时直接无视 @，不生成草稿 */
  async commentAppetite(platform = 'platform2'): Promise<{ reply: boolean; score: number; reason: string }> {
    if (!(await this.platformEnabled(platform))) return { reply: false, score: 0, reason: 'platform_disabled' };
    const q = this.inboundStatus();
    if (q.processing || q.waiting > 0) return { reply: false, score: 0, reason: 'busy_queue' };
    const emo = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
    const drive = this.drive.value as unknown as Record<string, number>;
    const e = await this.evaluateExpressionDesire();
    const p = Number(emo?.p ?? 0);
    const rest = Number(drive.rest ?? 0.5);
    const score = Math.max(0, Math.min(1, e.desire * 0.7 + (1 - rest) * 0.2 + (p > 0 ? 0.1 : 0)));
    if (p < -0.25) return { reply: false, score, reason: 'low_mood' };
    if (rest > 0.78) return { reply: false, score, reason: 'tired' };
    if (e.desire < 0.22) return { reply: false, score, reason: 'low_desire' };
    return { reply: true, score, reason: 'willing' };
  }

  /** 大屏排队状态（不暴露用户文本） */
  inboundStatus(): { processing: boolean; waiting: number; current: string } {
    return { processing: this.inboundQueue.processing, waiting: this.inboundQueue.waiting, current: this.inboundQueue.current };
  }

  /**
   * 全平台入站串行队列：任何平台的消息先排队，一次只处理一条。
   * 返回的 Promise 完成后再轮到下一条；不丢消息、不并发跑模型。
   */
  /** 更新重活阶段。任务内部可多次调用，让「此刻」从写歌词 → 生成伴奏 → 换声 → 封面 → 发送逐段变化。 */
  setTaskStage(kind: string, label: string, title?: string): void {
    const k = String(kind || 'task');
    this.taskStage = {
      kind: k,
      label: String(label || '').slice(0, 120),
      at: Date.now(),
      title: String(title || (k === 'song' ? '正在唱歌' : k === 'video' ? '正在做视频' : k === 'draw' ? '正在画图' : '正在处理')).slice(0, 24),
    };
  }

  /** 清掉某个任务的阶段；不传 kind 时清全部。只清匹配的，避免画图结束时把唱歌状态误清掉。 */
  clearTaskStage(kind?: string): void {
    if (!kind || this.taskStage?.kind === String(kind)) this.taskStage = null;
  }

  /** 长任务标记（画图/视频/唱歌/巩固/合成）：让「忙时分流」知道现在在忙什么 */
  async withLongTask<T>(
    kind: 'draw' | 'video' | 'song' | 'consolidate' | 'tts',
    fn: () => Promise<T>,
    opts?: { label?: string; title?: string; sessionId?: string },
  ): Promise<T> {
    this.setTaskStage(kind, opts?.label ?? (kind === 'song' ? '正在唱歌' : kind === 'video' ? '正在做视频' : kind === 'draw' ? '正在画图' : '正在处理'), opts?.title);
    let id = '';
    try {
      const dg = (await import('./drawguard.ts')) as unknown as { startLongTask: (k: string, meta?: { sessionId?: string }) => string };
      id = dg.startLongTask(kind, opts?.sessionId ? { sessionId: opts.sessionId } : undefined);
    } catch {
      /* drawguard 不可用时不影响主流程 */
    }
    try {
      return await fn();
    } finally {
      this.clearTaskStage(kind);
      if (id) {
        try {
          const dg = (await import('./drawguard.ts')) as unknown as { endLongTask: (i: string) => void };
          dg.endLongTask(id);
        } catch {
          /* ignore */
        }
      }
      // 长任务结束立刻补回忙时积压的留言；不依赖下一次空闲 tick
      void this.drainBusyPending().catch(() => undefined);
    }
  }

  /** 图库满了就净化（满额后按分数/模型选择淘汰，失败不影响主流程） */
  async maybePurgeGallery(): Promise<void> {
    try {
      const v = (await this.settings.load()).values;
      if (v['gallery.purgeEnabled'] === false) return;
      const g = (await import('./gallery.ts')) as unknown as { enforceGalleryCap?: (e: unknown, o: unknown) => Promise<unknown>; galleryStats?: (e: unknown) => Promise<{ total?: number }> };
      if (typeof g.enforceGalleryCap !== 'function') return;
      const st = typeof g.galleryStats === 'function' ? await g.galleryStats(this).catch(() => null) : null;
      const cap = Number(v['gallery.cap'] ?? 500);
      if (st && Number(st.total ?? 0) < cap) return;
      await g.enforceGalleryCap(this, { values: v, now: Date.now() });
    } catch {
      /* 净化失败只记不抛 */
    }
  }

  /** 全局申行队列实例（设置变了自动重建） */
  private queueInst: { enqueue: (t: unknown, run: (t: unknown) => Promise<unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }> } | null = null;
  private queueKey = '';

  private async queueFor(values: Record<string, unknown>) {
    const sig = JSON.stringify({ en: values['queue.enabled'], mp: values['queue.maxPending'], to: values['queue.taskTimeoutSec'] });
    if (this.queueInst && this.queueKey === sig) return this.queueInst;
    const mq = (await import('./msgqueue.ts')) as unknown as Record<string, unknown>;
    const QueueCtor = mq.GlobalQueue as new (opts: unknown) => {
      enqueue: (t: unknown, run: (t: unknown) => Promise<unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
      stats: () => unknown;
    };
    const opts = typeof mq.queueOptionsFromSettings === 'function'
      ? (mq.queueOptionsFromSettings as (read: (k: string) => unknown, events?: (e: unknown) => void) => Record<string, unknown>)(
          (k) => values[k],
          (e) => {
            void this.store.audit({ at: Date.now(), type: 'queue', scope: 'inbound', detail: e as never }).catch(() => undefined);
          },
        )
      : { enabled: true, maxPending: 1500, taskTimeoutSec: 300 };
    this.queueInst = new QueueCtor(opts);
    this.queueKey = sig;
    return this.queueInst;
  }

  /** 给队列/创建者判定用的平台身份（优先 runtime/creator.json，回退设置里的旧键） */
  async creatorForPlatform(platform: string): Promise<{ uid: string; name: string }> {
    const p = String(platform ?? '').toLowerCase();
    try {
      const mod = (await import('./creator.ts')) as unknown as { creatorOf?: (e: unknown, pl: string) => { uid: string; name: string } };
      if (typeof mod.creatorOf === 'function') {
        const r = mod.creatorOf(this, p);
        if (r && (r.uid || r.name)) return r;
      }
    } catch {
      /* creator 模块缺失时回退设置 */
    }
    const v = (await this.settings.load()).values;
    const uidKey = p === 'platform1' ? 'creator.platform1.uid' : p === 'platform2' ? 'creator.platform2.uid' : p === 'platform4' ? 'creator.platform4.uid' : 'creator.platform3.uid';
    const nameKey = uidKey.replace('.uid', '.name');
    return { uid: String(v[uidKey] ?? '').trim(), name: String(v[nameKey] ?? '').trim() };
  }

  /** 忙时/降级用的最小 TurnResult（不调模型、不写记忆） */
  quickTurn(input: TurnInput, reply: string): TurnResult {
    const emo = this.emotion.fast as unknown as EmotionState;
    const drive = this.drive.value as unknown as DriveState;
    return {
      reply,
      offline: false,
      gate: { storage: 'pass', turn: 'pass', categories: [], notice: null, elapsedMs: 0 },
      retrieval: { gate: 'quick', confidence: 'none', picked: 0, trace: { quick: true }, refused: false },
      memory: { written: 0, skippedDuplicates: 0, items: [] },
      prompt: { estTokens: 0, budget: 0, trimmed: false, stable: '', context: '', volatile: '' },
      fold: null,
      state: { emotion: emo, drive, fatigue: '正常' },
      quick: { reason: 'busy_shunt', platform: input.platform ?? '', at: Date.now() } as never,
    } as TurnResult;
  }

  /** 忙时待回队列：忙完自动补回（文件落盘，重启也不丢） */
  private busyPendingPath(): string {
    return join(this.store.runtimeDir, 'busy-pending.json');
  }

  private async parkBusyPending(input: TurnInput): Promise<void> {
    const file = this.busyPendingPath();
    let list: Array<Record<string, unknown>> = [];
    try {
      list = JSON.parse(await readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    } catch {
      list = [];
    }
    const text = String(input.text ?? '');
    // 画图/视频同一条请求被 busy-park 多次时只保留一条，避免忙完一次性重画多遍。
    if (mediaAskKind(text)) {
      const dup = list.find((x) =>
        String(x.platform ?? '') === String(input.platform ?? '') &&
        String(x.requester ?? '') === String(input.requester ?? '') &&
        String(x.text ?? '') === text &&
        Date.now() - Number(x.at ?? 0) < 30 * 60_000,
      );
      if (dup) {
        dup.at = Date.now();
        await writeFile(file, JSON.stringify(list.slice(-500), null, 1), 'utf8').catch(() => undefined);
        return;
      }
    }
    list.push({
      at: Date.now(),
      platform: String(input.platform ?? ''),
      requester: String(input.requester ?? ''),
      name: String(input.requester_name ?? ''),
      text,
      scope_type: input.scope_type,
      scope_id: input.scope_id,
      session_id: input.session_id,
      isOwner: Boolean(input.isOwner),
    });
    await writeFile(file, JSON.stringify(list.slice(-500), null, 1), 'utf8').catch(() => undefined);
  }

  /** 忙完把积压的留言补回：真跑一轮并走平台真实发送；不忙才排空 */
  async drainBusyPending(force = false): Promise<{ replayed: number; skipped?: string }> {
    try {
      const dg = (await import('./drawguard.ts')) as unknown as { isBusy: () => boolean };
      if (!force && dg.isBusy()) return { replayed: 0, skipped: 'busy' };
    } catch {
      /* ignore */
    }
    const file = this.busyPendingPath();
    let list: Array<Record<string, unknown>> = [];
    try {
      list = JSON.parse(await readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    } catch {
      return { replayed: 0 };
    }
    if (!list.length) return { replayed: 0 };
    const now = Date.now();
    const due = list.filter((x) => now - Number(x.at ?? 0) >= 3_000);
    const keep = list.filter((x) => !due.includes(x));
    await writeFile(file, JSON.stringify(keep, null, 1), 'utf8').catch(() => undefined);
    let replayed = 0;
    for (const item of due) {
      try {
        const platform = String(item.platform ?? '');
        const uid = String(item.requester ?? '');
        const res = await this.enqueueInbound({
          text: String(item.text ?? ''),
          scope_type: (item.scope_type as TurnInput['scope_type']) ?? 'private',
          scope_id: String(item.scope_id ?? uid),
          requester: uid,
          requester_name: String(item.name ?? ''),
          isOwner: Boolean(item.isOwner),
          platform,
          session_id: String(item.session_id ?? `${platform}:private:${uid}`),
          identity: { label: '忙后补回', detail: '上一轮忙时被分流，任务结束后自动补回' },
        } as TurnInput);
        const text = String(res.reply ?? '').trim();
        if (!text) continue;
        // 统一走 deliverText：以前只认 platform1/platform3，平台4、平台2 的忙后补回被静默丢掉
        const sent = await this.deliverText({
          platform,
          chatId: uid,
          uid,
          nameHint: String(item.name ?? ''),
          text,
        });
        if (!sent.ok) continue;
        replayed += 1;
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'queue', detail: { action: 'busy-replay', platform, chars: text.length } }).catch(() => undefined);
      } catch (e) {
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'queue', detail: { action: 'busy-replay-failed', error: String(e).slice(0, 160) } }).catch(() => undefined);
      }
    }
    return { replayed };
  }

  async enqueueInbound(input: TurnInput): Promise<TurnResult> {    const v = (await this.settings.load()).values;
    // ⓪-0 高峰时段闸门：非创建者一律压住（不调模型、不写记忆、不回消息）。
    // 创建者（本人昵称/UID 命中）照常聊，不受影响。
    // 默认完全静默；`peak.replyNonOwner=true` 时只回一条固定文案（不经模型、不改写）。
    if (v['peak.enabled'] === true) {
      try {
        const peakMod = (await import('./peak.ts')) as unknown as {
          shouldPauseInbound?: (vv: Record<string, unknown>, n: number, o: { isCreator: boolean }) => { pause: boolean; until: number; label: string };
        };
        if (typeof peakMod.shouldPauseInbound === 'function') {
          let isCreator = input.isOwner === true;
          if (!isCreator) {
            try {
              const mc = await this.creatorForPlatform(String(input.platform ?? ''));
              const uid = String(input.requester ?? '').trim();
              const nm = String(input.requester_name ?? '').trim();
              isCreator = Boolean((mc.uid && uid && mc.uid === uid) || (mc.name && nm && mc.name === nm));
            } catch {
              /* 判定不了就按非创建者处理（高峰期宁可少回） */
            }
          }
          const gate = peakMod.shouldPauseInbound(v, Date.now(), { isCreator });
          if (gate.pause) {
            await this.store
              .audit({
                at: Date.now(),
                type: 'message',
                scope: 'peak',
                detail: {
                  action: 'paused',
                  platform: String(input.platform ?? ''),
                  scopeId: String(input.scope_id ?? ''),
                  until: gate.until,
                  label: gate.label,
                  mode: v['peak.replyNonOwner'] === true ? 'fixed_reply' : 'silent',
                },
              })
              .catch(() => undefined);
            if (v['peak.replyNonOwner'] === true) {
              return this.quickTurn(input, String(v['peak.replyText'] ?? '（她这个点在忙，晚点回你）'));
            }
            return this.quickTurn(input, '');
          }
        }
      } catch {
        /* peak 模块不可用就不拦（宁可放开也不示意"回了假话"） */
      }
    }
    // ⓪ 私聊连续消息合批：2.5 秒内的多条合并成一次输入，只由首条生成一次回复；其他调用静默返回空。
    const batchPlatform = String(input.platform ?? '');
    const batchSec = Number(v['chat.batchWindowSec'] ?? 3);
    if (batchSec > 0 && input.scope_type === 'private' && input.text && batchPlatform && batchPlatform !== 'platform1' && batchPlatform !== 'console' && input.ephemeral !== true) {
      const key = `${batchPlatform}:${String(input.scope_id ?? 'main')}`;
      const windowMs = Math.max(500, Math.min(15_000, batchSec * 1000));
      const existing = inboundBatch.get(key);
      if (existing) {
        existing.texts.push(String(input.text));
        clearTimeout(existing.timer);
        existing.timer = setTimeout(existing.resolve, windowMs);
        await this.store.audit({ at: Date.now(), type: 'message', scope: 'batch', detail: { action: 'merged', platform: batchPlatform, key, count: existing.texts.length, windowMs } }).catch(() => undefined);
        return this.quickTurn(input, '');
      }
      let resolveWait!: () => void;
      const entry = { texts: [String(input.text)], resolve: () => resolveWait(), timer: setTimeout(() => undefined, 0) };
      entry.timer = setTimeout(() => resolveWait(), windowMs);
      inboundBatch.set(key, entry);
      await new Promise<void>((r) => { resolveWait = r; });
      const batch = inboundBatch.get(key);
      inboundBatch.delete(key);
      if (batch && batch.texts.length > 1) input = { ...input, text: batch.texts.join('\n') };
    }
    // ① 忙时分流：正在画图/剪视频/整理记忆时，非创建者先用规则回一句（绝不占主模型）
    try {
      const dg = (await import('./drawguard.ts')) as unknown as { isBusy: () => boolean; busyReply: (sid?: string) => string | null };
      if (dg.isBusy() && v['queue.enabled'] === false && !input.isOwner) {
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'queue', detail: { action: 'busy-park', platform: input.platform ?? '' } }).catch(() => undefined);
        // 忙时只排队，不再发「我在忙/稍后回复」这种机械垫话；忙完由 drainBusyPending 真正回复
        await this.parkBusyPending(input).catch(() => undefined);
        return this.quickTurn(input, '');
      }
    } catch {
      /* drawguard 不可用：不阻断正常链路 */
    }
    // ② 全局串行队列（创建者 昵称+UID 双验 → 队首）
    const mediaKind = mediaAskKind(String(input.text ?? ''));
    if (v['queue.enabled'] !== false) {
      try {
        const q = (await this.queueFor(v)) as unknown as {
          enqueue: (t: unknown, run: (t: unknown) => Promise<unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
        };
        const mq = (await import('./msgqueue.ts')) as unknown as { isCreatorMessage?: (s: { name: string; uid: string }, c: { name: string; uid: string }) => boolean };
        const creator = await this.creatorForPlatform(String(input.platform ?? ''));
        const p0 = typeof mq.isCreatorMessage === 'function' ? mq.isCreatorMessage({ name: String(input.requester_name ?? ''), uid: String(input.requester ?? '') }, creator) : false;
        const priority = p0 ? 0 : input.isOwner ? 1 : 10;
        const res = await q.enqueue(
          {
            id: `${input.platform ?? 'console'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            kind: 'message',
            platform: String(input.platform ?? 'console'),
            priority,
            // 画图/视频不设队列超时：必须等 ComfyUI 自己返回成功或失败。
            // 以前 300 秒判超时后会把同一条请求补回，形成“一直画、一直重画”。
            ...(mediaKind ? { timeoutSec: 0 } : {}),
            payload: input,
          },
          (t) => this.runTurn((t as { payload: TurnInput }).payload),
        );
        if (res && res.ok && res.result) return res.result as TurnResult;
        if (res && res.error === 'max_pending') {
          // 队列满时静默排队，等队列消化后由 drainBusyPending 真正回复；不发机械垫话
          await this.parkBusyPending(input).catch(() => undefined);
          return this.quickTurn(input, '');
        }
        if (res && !res.ok) {
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'queue', detail: { action: 'task-failed-parked', error: res.error, platform: input.platform ?? '' } }).catch(() => undefined);
          // 画图/视频是非幂等的：超时后底层任务可能还在跑，再补回一次就会重复生成。
          // 这里直接把原请求留在原地，不再 park/replay；底层跑完仍会走正常发送。
          if (mediaKind) {
            await this.store.audit({ at: Date.now(), type: 'idle', scope: 'queue', detail: { action: 'media-timeout-no-replay', kind: mediaKind, error: res.error, platform: input.platform ?? '' } }).catch(() => undefined);
            return this.quickTurn(input, mediaKind === 'video' ? '视频还在做，做好我直接发你。' : '图还在画，画好我直接发你。');
          }
          // 任务超时/失败也进入待回复队列，之后补回；不发「我这会有事」这类固定话术
          await this.parkBusyPending(input).catch(() => undefined);
          return this.quickTurn(input, '');
        }
      } catch {
        /* 队列模块不可用 → 退回内置串行链 */
      }
    }
    // ③ 内置串行链（兜底）
    this.inboundQueue.waiting += 1;
    const gate = this.inboundQueue.chain;
    let release!: () => void;
    this.inboundQueue.chain = new Promise<void>((r) => {
      release = r;
    });
    await gate;
    this.inboundQueue.waiting = Math.max(0, this.inboundQueue.waiting - 1);
    this.inboundQueue.processing = true;
    this.inboundQueue.current = `${input.platform ?? 'console'}:${input.scope_id ?? 'main'}`;
    try {
      return await this.runTurn(input);
    } finally {
      this.inboundQueue.processing = false;
      this.inboundQueue.current = '';
      release();
    }
  }

  /** 当前是否真有一轮在跑（包住 runTurnInner，给状态栏用；直接走 chat() 的请求不经过 enqueueInbound）。 */
  private turnActive = 0;

  async runTurn(input: TurnInput): Promise<TurnResult> {
    this.turnActive += 1;
    try {
      return await this.runTurnInner(input);
    } finally {
      this.turnActive = Math.max(0, this.turnActive - 1);
    }
  }

  private async runTurnInner(input: TurnInput): Promise<TurnResult> {
    const t0 = performance.now();
    this.lastTurnAt = Date.now();
    // 长输入预检：100k 字符会把记忆预算挤没；超过 4000 字先截断（保留头尾），并记录
    try {
      const raw = String(input.text ?? '');
      if (raw.length > 4000) {
        input = { ...input, text: raw.slice(0, 2800) + '\n……（中间省略 ' + (raw.length - 3600) + ' 字）……\n' + raw.slice(-800) };
        void this.store.audit({ at: Date.now(), type: 'config', scope: 'turn', detail: { action: 'input_truncated', original: raw.length, kept: 3600 } }).catch(() => undefined);
      }
    } catch {
      /* 截断失败就按原样走 */
    }
    this.thought = { at: Date.now(), text: `正在读 ${input.requester_name || input.requester || '对方'} 的消息`, kind: 'read' };
    const errors: string[] = [];
    let lastUsage: { input?: number; output?: number } | null = null;
    const v = await this.v();
    const personaId = await this.currentPersonaId();
    // 语音开关：关闭时一个 TTS 调用都不发，也不要求模型逐句打情感标签
    const voiceOn = v['voice.enabled'] !== false;
    const bindings = this.parseBindings(v);
    const memoryBind = bindings[personaId]?.memoryBind === true;
    const boundProvider = bindings[personaId]?.providerId || '';
    const boundScope = String(bindings[personaId]?.scopeId ?? '').trim();
    const platform = String(input.platform ?? '').toLowerCase().trim();
    const rawScopeId = String(input.scope_id ?? 'main');
    // 作用域键强制带平台前缀（platform3:123 / platform1:456）：平台3 和平台1的 private:123 不再撞车。
    // 旧数据（没前缀）由检索层按 platform 做兼容匹配，不迁移、不丢历史。
    const scopedId = platform && rawScopeId && !rawScopeId.startsWith(`${platform}:`) ? `${platform}:${rawScopeId}` : rawScopeId;
    const scope: { type: ScopeType; id: string } = {
      type: input.scope_type ?? 'owner',
      id: scopedId,
    };
    const isOwner = input.isOwner ?? scope.type === 'owner';
    const requester = input.requester ?? input.subject_id ?? (isOwner ? 'owner' : 'unknown');
    const subject = input.subject_id ?? (isOwner ? 'owner' : requester);
    const sessionId = input.session_id?.trim() || `${scope.type}:${scope.id}`;
    const ephemeral = input.ephemeral === true;
    // 0. 状态化在场：先决定「她现在醒着/很困/睡着/还在赌气」。
    //    这决定本轮回复的长度上限与语气（presence.tone 会进 prompt），
    //    真实延迟由通道层消费（engine.replyPresence / presenceWait）。
    let presence: Presence;
    try {
      presence = await this.replyPresence({ scopeType: scope.type, isOwner, platform: platform || undefined });
    } catch {
      presence = { mode: 'awake', reason: 'state_unavailable', delayMs: 0, maxChars: 0, tone: '', at: Date.now(), circadian: { phase: 'day', alertness: 1, isNight: false, label: '' } };
    }
    this.thought = { at: Date.now(), text: presence.mode === 'sleeping' ? '被消息吵醒，迷迷糊糊' : `正在读 ${input.requester_name || requester} 的消息`, kind: 'read' };
    // 后台补抽：有兜底待办就顺带 refine 一条（不阻塞本轮）
    void this.drainExtractQueue(1).catch(() => undefined);

    // 1. 隐私闸
    // 模块六：纯图片/表情包（没有可读文本）豁免隐私闸文本扫描——避免正常表情包被误拦
    const PURE_MEDIA_ONLY = /^\s*\[(?:图片|表情|动画表情|image|sticker|视频|语音)\]\s*$/i;
    const rawText = String(input.text ?? '').trim();
    const mediaOnly = (Boolean(input.media_path) || PURE_MEDIA_ONLY.test(rawText)) && (!rawText || PURE_MEDIA_ONLY.test(rawText));
    let gate = mediaOnly
      ? { storage: 'allow', turn: 'allow', categories: [], redacted: rawText, notice: null } as unknown as GateResult
      : safeInspect(input.text, `${scope.type}:${scope.id}`);
    // 可选 PII 模型层（默认关）：高置信阻断 / 中置信打码 / 低置信放行；模型异常按打码处理
    if (gate.storage !== 'block' && Boolean(v['privacy.piiModelEnabled'])) {
      const pii = runPiiModel(input.text, true);
      if (pii.disposition === 'block') {
        gate = {
          ...gate,
          storage: 'block',
          turn: 'allow_with_notice',
          categories: [...new Set([...gate.categories, (pii.category ?? 'H') as typeof gate.categories[number]])],
          notice: gate.notice ?? '这段里有疑似个人信息，我不会把它写进记忆；这轮可以用，说完就丢。',
        };
      } else if (pii.disposition === 'redact') {
        gate = {
          ...gate,
          storage: gate.storage === 'block' ? 'block' : 'redact',
          redacted: gate.storage === 'block' ? gate.redacted : redactWhole(gate.redacted, pii.category ?? 'PII'),
          hits: [...gate.hits, { category: (pii.category ?? 'H') as typeof gate.categories[number], rule: 'pii-model', span: [0, input.text.length], placeholder: '<PII:PII>' }],
        };
      }
    }
    // 会话登记：标题用闸后文本，避免把敏感原文写进 meta
    await this.ensureSession(sessionId, scope.type, scope.id, input.platform, gate.redacted);

    // 身份：记录本轮判定，并按平台建卡（第一次说话就建；创建者验证通过则升级该平台卡）
    const cardPlatform = ['platform3', 'platform1', 'platform2', 'platform4'].includes(String(input.platform ?? '')) ? (String(input.platform) as CardPlatform) : null;
    this.lastTurnIdentity = {
      label: input.identity?.label ?? (isOwner ? '创建者' : '普通网友'),
      platform: String(input.platform ?? 'console'),
      detail: input.identity?.detail ?? '',
      at: Date.now(),
    };
    let personCardId: string | null = null;
    let personCard: { displayAlias?: string } | null = null;
    let familiarity = 0;
    const identityLabel = input.identity?.label ?? (isOwner ? '创建者' : '普通网友');
    const mentionedInGroup = scope.type === 'group' && (input.is_mention_me === true || String(input.is_mention_me) === 'true');
    if (scope.type === 'group') {
      // 群聊走群卡：不 touch 发送者人物卡、不增加私聊轮数/连续聊天天数。
      // 群内被 @ 时，只临时读取「已经存在」的人物卡，供本轮参考；查不到就不现编。
      try {
        const { GroupBook } = await import('./groups.ts');
        await new GroupBook(this.store.memoryRoot).touch(
          cardPlatform ?? 'platform1',
          rawScopeId,
          String(input.group_name ?? ''),
          { replied: input.replied === true, countMessage: false },
        );
      } catch {
        /* 群卡失败不影响对话 */
      }
      if (mentionedInGroup && cardPlatform && requester) {
        try {
          const book = new PersonBook(this.store.memoryRoot);
          const card = (await book.cards()).find((c) => c.platform === cardPlatform && c.uid === requester);
          if (card) {
            personCard = card;
            personCardId = card.personId;
            familiarity = Number(card.interactionCount ?? 0);
          }
        } catch {
          /* 临时互通失败就不注入 */
        }
      }
    } else if (cardPlatform && requester) {
      try {
        const book = new PersonBook(this.store.memoryRoot);
        const card = await book.touch(cardPlatform, requester, input.requester_name ?? '');
        personCard = card;
        personCardId = card.personId;
        familiarity = Number(card.interactionCount ?? 0);
        if (identityLabel === '创建者') {
          await book.markCreator(cardPlatform, requester, input.requester_name ?? '');
        }
      } catch {
        /* 建卡失败不影响对话 */
      }
    }

    // 模块九：情绪边界——被冒犯时产生真实的负面情绪（只影响当下，不进长期记忆）
    const hostility = detectHostility(gate.redacted);
    if (hostility.hostile) {
      const dlt = hostilityPadDelta(hostility.level);
      this.emotion.fast = {
        p: clamp(Number(this.emotion.fast.p ?? 0) + dlt.p, -1, 1),
        a: clamp(Number(this.emotion.fast.a ?? 0) + dlt.a, -1, 1),
        d: clamp(Number(this.emotion.fast.d ?? 0) + dlt.d, -1, 1),
      };
      this.emotion.mood = {
        p: clamp(Number(this.emotion.mood.p ?? 0) + dlt.p * 0.4, -1, 1),
        a: clamp(Number(this.emotion.mood.a ?? 0) + dlt.a * 0.4, -1, 1),
        d: clamp(Number(this.emotion.mood.d ?? 0) + dlt.d * 0.4, -1, 1),
      };
      this.emotion.updatedAt = Date.now();
      try { appendFileSync(join(this.store.runtimeDir, 'hostility-log.jsonl'), JSON.stringify({ at: Date.now(), level: hostility.level }) + '\n', 'utf8'); } catch { /* ignore */ }
      // 情绪长尾：不是只掉一下 PAD 就完事。写进 MoodBook 的 grudge，
      // 接下来几小时她回得更慢、更短、更冷（presence.ts 消费），而不是十分钟后笑嘻嘻。
      try {
        const { MoodBook } = await import('./mood.ts');
        await new MoodBook(this.store.memoryRoot).onHostility(hostility.level as 'mild' | 'strong', Date.now(), {
          hours: Number(v['mood.grudgeHours'] ?? 6),
        });
      } catch {
        /* 长尾写不进去不影响本轮 */
      }
      await this.persistState().catch(() => undefined);
      // 2026-11-29：被冒犯后的出口不是只有「找主人」。按人格分四种：
      //   找创建者说 / 想发内容吐槽 / 自己消化 / 什么都不做。加权随机，不是 100% 找主人。
      // 同时写一条「抽象情绪事件」记忆：不存辱骂原话、不存对方身份，但权重高、留得久。
      try {
        const k = await this.persona.load();
        const tr = (k as { adaptive?: Record<string, number> }).adaptive ?? {};
        const N = Number(tr['神经质'] ?? 0.4);
        const E = Number(tr['外向性'] ?? 0.5);
        const A = Number(tr['宜人性'] ?? 0.5);
        const C = Number(tr['亲密'] ?? 0.5);
        const I = Number(tr['主动性'] ?? 0.5);
        const R = Number(tr['谨慎'] ?? 0.5);
        const seek = clamp(0.05 + (N - 0.25) * 0.5 + (C - 0.55) * 0.25, 0.02, 0.55);
        const vent = clamp((E - 0.4) * 0.45 + (1 - A) * 0.25 + (I - 0.5) * 0.2, 0.02, 0.45);
        const none = clamp((R - 0.6) * 0.2 + (0.45 - N) * 0.2, 0.02, 0.25);
        const withdraw = Math.max(0.2, 1 - seek - vent - none);
        const roll = Math.random();
        const action = roll < seek ? 'seek_creator' : roll < seek + vent ? 'vent' : roll < seek + vent + none ? 'none' : 'withdraw';
        const now = Date.now();
        const until = now + (hostility.level === 'strong' ? 48 : 24) * 3_600_000;
        const reaction = { at: now, until, action, level: hostility.level, intensity: Math.round((seek + vent) * 1000) / 1000 };
        await writeFile(join(this.store.runtimeDir, 'social-reaction.json'), JSON.stringify(reaction), 'utf8');
        if (action === 'seek_creator') {
          await writeFile(join(this.store.runtimeDir, 'comfort.json'), JSON.stringify({ ...reaction, reason: 'hostility' }), 'utf8');
        }
        // 情绪记忆：抽象事件，不含原话。load_bearing=2 保底不完全沉底，flash + 负面情绪让它在检索里更靠前。
        await this.store.addMemory({
          text: '今天有人对我说了很难听的话，心里堵了一阵；这种被冒犯的感觉我会记得更久。',
          kind: 'social_hurt',
          scope_type: scope.type,
          scope_id: scope.id,
          visibility: scope.type === 'owner' ? 'owner_only' : 'scope',
          subject_id: requester ?? null,
          source_refs: [],
          mention_time: now,
          event_time: now,
          w0: 0.9,
          load_bearing: 2,
          flash: true,
          emotion: {
            label: '低落',
            valence: 'neg',
            arousal: 0.75,
            source: 'hostility',
            p: Number(this.emotion.mood.p ?? 0),
            a: Number(this.emotion.mood.a ?? 0),
            d: Number(this.emotion.mood.d ?? 0),
          },
        } as never).catch(() => undefined);
        await this.store.audit({ at: now, type: 'evolve', scope: 'emotion', detail: { action: 'social-reaction', reaction: action, seek, vent, none, withdraw } }).catch(() => undefined);
      } catch {
        /* 写不进去不影响对话 */
      }
      await this.store
        .audit({ at: Date.now(), type: "evolve", scope: "emotion", detail: { action: "hostility", level: hostility.level, categories: hostility.categories } })
        .catch(() => undefined);
    }

    // 日程写入入口 1：对话后识别钩子。
    // 只有创建者本人、私聊/本人作用域才记；正则保守（宁可漏记也不乱记），
    // 解析失败或时间已过一律不记。记下来的一律进 memoryRoot/agenda.json，不进普通记忆池。
    let agendaJustAdded: AgendaItem | null = null;
    if (isOwner && scope.type !== 'group' && gate.storage !== 'block' && !ephemeral) {
      try {
        if (v['agenda.enabled'] !== false) {
          const hit = detectAgenda(gate.redacted, Date.now());
          if (hit) {
            const root = this.store.memoryRoot;
            const res = addAgendaItem(loadAgendaItems(root), hit.item, Date.now(), Number(v['agenda.max'] ?? AGENDA_MAX));
            if (res.added) {
              saveAgendaItems(root, res.items);
              agendaJustAdded = hit.item;
              try {
                appendFileSync(join(this.store.runtimeDir, 'agenda-log.jsonl'), agendaLogLine('added_from_chat', hit.item, { scope: `${scope.type}:${scope.id}` }) + '\n', 'utf8');
              } catch {
                /* 日志失败不影响记账 */
              }
            }
          }
        }
      } catch {
        /* 日程记不上不影响这一轮回话 */
      }
    }

    // 2. 归档（完整对话流）：被拦下的不进
    let sourceRef: string | null = null;
    if (gate.storage !== 'block' && !ephemeral) {
      const rec = await this.store.appendArchive({
        at: Date.now(),
        role: 'user',
        text: gate.redacted,
        gated: gate.storage === 'redact' ? 'redact' : 'allow',
        scope_type: scope.type,
        scope_id: scope.id,
        branchScope: boundScope || undefined,
        subject_id: subject,
        session_id: sessionId,
        ...(input.msg_id ? { msg_id: String(input.msg_id) } : {}),
        emotion: classifyEmotion(input.text),
        ...(hostility.hostile ? { hostility: hostility.level } : {}),
      });
      sourceRef = `${rec.file}#${rec.seq}`;
    }
    const audit = auditRecord(gate, `${scope.type}:${scope.id}`);
    if (audit) await this.store.audit({ at: Date.now(), type: 'gate', scope: `${scope.type}:${scope.id}`, detail: audit });

    // 3. 规范化（规则层：时间表达与自包含查询；模型层留到里程碑 B 的异步补写）
    const normalized = normalizeQuery(gate.redacted);

    // 3.5 折叠：先看这个会话是否已经越过水位线（会话 id 不变，只把早期内容压成摘要+指针）
    let foldInfo: { folded: boolean; foldedMessages: number; keptMessages: number; summary?: string } | null = null;
    if (gate.storage !== 'block' && !ephemeral) {
      try {
        const f = await foldSession(this.store, sessionId, {
          budget: num(v['bg.tokenBudget'], 6144),
          watermark: num(v['memory.foldWatermark'], 0.72),
          keepRecent: num(v['memory.retainTurns'], 12),
          batch: num(v['memory.foldBatchTurns'], 20),
        });
        if (f.folded) foldInfo = { folded: true, foldedMessages: f.foldedMessages, keptMessages: f.keptMessages, summary: f.summary };
      } catch (e) {
        errors.push(`fold:${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 4. 状态推进 + 情绪推挤
    await this.advanceState();
    this.relieveDrive({ social: 0.005, recognition: 0.01, achievement: 0.06 });
    const sig = classifyEmotion(gate.redacted);
    this.emotion = pushEmotion(this.emotion, sig, this.baseline, this.lastPush);
    this.appendEmotionHistory();
    this.lastPush = { at: Date.now(), label: sig.label };

    // 5. 检索（迁移/重建期间降级为“仅近期原文”，不读派生库）
    // 候选池有界：FTS 命中 + 近期 + 当前作用域/主体；不再把整库读进内存
    const items = this.degraded
      ? []
      : this.store.memoryCandidatesForTurn(normalized.query, { scopeType: scope.type, scopeId: scope.id, subject });
    // 2b：FTS5 候选（中文 unigram+bigram），与候选池交集后走原有加权打分
    const ftsIds = this.store.searchMemory(normalized.query, 40);
    // 3.3：断裂溯源改为**软降权**（2026-11-18）。
    // 旧实现直接 filter 掉，一次误标就等于永久失忆——库里 30% 被这样藏起来，包含全部自我叙事。
    const boosted = items.map((i) => ({
      ...i,
      w0: (i.w0 ?? 1) * surpriseBoost(i.text, items) * (isFlash(i) ? 1.5 : 1) * (i.provenance_broken ? 0.72 : 1),
    }));
    // 3.4 反刍抑制：同一条近期被频繁召回 → 降权
    let recallCounts: Record<string, number> = {};
    const rcFile = join(this.store.runtimeDir, 'recall-counts.json');
    try { recallCounts = JSON.parse(fsRead(rcFile, 'utf8')) as Record<string, number>; } catch { recallCounts = {}; }
    for (const i of boosted) i.w0 = i.w0 * ruminationFactor(recallCounts[i.id] ?? 0);
    // 3.2 时间锚（跨轮）：回溯最近 6 轮里用户说过的时间表达，按那句话的时间解析
    const archiveRows = await this.store.readArchiveRecent(12);
    const archiveRecent = archiveRows.slice(-12).map((r) => ({ text: r.text, at: r.at, role: r.role }));
    const anchorHit = crossTurnAnchor(archiveRecent, normalized.query, 6);
    const anchor = anchorHit ? { start: anchorHit.start, end: anchorHit.end } : null;
    let itemsForRetrieval = boosted;
    if (anchor) {
      const inRange = boosted.filter((i) => i.mention_time >= anchor.start && i.mention_time < anchor.end);
      // 锚点窗口里只有 1 条时不要把整个候选池砍掉（会丢掉上下文），至少 2 条才收窄
      if (inRange.length >= 2) itemsForRetrieval = inRange;
    }
    // 3.4 共激活边：上一轮一起召回的条目，本轮同时出现则小幅加权
    try {
      const coFile = join(this.store.runtimeDir, 'co-activation.json');
      const prevFile = join(this.store.runtimeDir, 'co-prev.json');
      const safeReadJson = (p: string): unknown => {
        try {
          return JSON.parse(fsRead(p, 'utf8'));
        } catch {
          return null;
        }
      };
      const coRaw = (safeReadJson(coFile) as Record<string, number> | null) ?? {};
      const seen = new Map<string, number>(Object.entries(coRaw).map(([k, v]) => [k, v]));
      const prevRaw = safeReadJson(prevFile);
      const prev = Array.isArray(prevRaw) ? (prevRaw as string[]) : [];
      const curIds = itemsForRetrieval.map((i) => i.id);
      const pairs: Array<[string, string]> = [];
      for (const a of prev) for (const b of curIds) if (a !== b) pairs.push([a, b]);
      const deltas = coActivationDelta(pairs, seen);
      if (deltas.size) {
        for (const i of itemsForRetrieval) {
          const best = [...deltas.entries()].find(([k]) => k.split('|').includes(i.id));
          if (best) i.w0 = i.w0 * best[1];
        }
        // 共激活表是「见过的 id 对」的累加表：不设上限会一直长（已见 2.1MB）。
        // 超出 12000 条时只留权值最高的那批，低权值的旧边本来也不影响排序。
        let coObj = Object.fromEntries(seen);
        const coN = Object.keys(coObj).length;
        if (coN > 12000) {
          coObj = Object.fromEntries(
            Object.entries(coObj)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12000),
          );
        }
        fsWrite(coFile, JSON.stringify(coObj, null, 1), 'utf8');
      }
      fsWrite(prevFile, JSON.stringify(itemsForRetrieval.slice(0, 5).map((i) => i.id)), 'utf8');
      // 这里**不要**给候选池里每条都 recall+1：反刍抑制读的就是 recall_count，
      // 全池 +1 等于每轮把所有候选都判成"被反复想起"，高频记忆会被永久打到 0.35 下限。
      // 真正的回温在下游：本轮被注入进 prompt 的条目才 +1（见 runTurn 末尾的 recall 记账）。
      fsWrite(rcFile, JSON.stringify(recallCounts, null, 1), 'utf8');
    } catch { /* 统计失败不影响检索 */ }
    // 创建者默认只读「自己 + 当前会话 + global」；只有明确问「所有人/全库/谁说过」，
    // 或显式把 memory.ownerGlobalAccess 打开时，才允许跨 private 读全库。
    // 之前默认 true 会让主人普通聊天也被别人的私聊记忆污染，甚至把别人的事说出来。
    const wantsGlobal = /所有人|全部人|大家|所有记忆|全库|谁说过|每个人/.test(normalized.query);
    const qctx: QueryCtx = {
      scope_type: scope.type,
      scope_id: scope.id,
      branchScope: boundScope || undefined,
      requester,
      isOwner,
      platform: platform || undefined,
      familiarity,
      personaId: personaId || undefined,
      ownerGlobalAccess: Boolean(isOwner) && (v['memory.ownerGlobalAccess'] === true || wantsGlobal),
      // 时间锚：问题里的「上周三 / 昨天」解析成窗口，检索时给对得上的记忆提权
      eventTime: (() => {
        const p = parseRelativeTime(normalized.query);
        return p ? ([p.start, p.end] as [number, number]) : normalized.eventTime ?? null;
      })(),
    };
    const recallAlways = Boolean(isOwner) && v['memory.recallAlways'] !== false;
    // 三种场景不同松紧（2026-11-11 用户要求：群聊 / 陌生人私聊 / 创建者私聊不能一套参数）：
    //  - 创建者：每轮都检索，分数闸压到很低（想让他像人一样记得你）
    //  - 陌生人私聊：按需检索，松紧居中（记得住这个人，但不翻别人的账）
    //  - 群聊：最紧，只捞跟当前话题真的相关的（否则整天翻旧账像复读机）
    const g0Base = num(v['memory.g0MinScore'], 0.35);
    const marginBase = num(v['memory.g1MinMargin'], 0.1);
    const isGroupScope = scope.type === 'group';
    const isPrivateStranger = scope.type === 'private' && !isOwner;
    const scopeScore = recallAlways ? Math.min(0.16, g0Base * 0.45) : isGroupScope ? Math.max(0.38, g0Base * 1.1) : isPrivateStranger ? Math.max(0.26, g0Base * 0.8) : g0Base;
    const scopeMargin = recallAlways ? Math.min(0.02, marginBase * 0.2) : isGroupScope ? Math.max(0.12, marginBase * 1.2) : isPrivateStranger ? Math.max(0.06, marginBase * 0.6) : marginBase;
    const retrieveOpts = {
      g1MinScore: scopeScore,
      g1MinMargin: scopeMargin,
      confHigh: num(v['memory.confHigh'], 0.8),
      confMid: num(v['memory.confMid'], 0.55),
      injectCount: num(v['memory.injectCount'], 0),
      force: recallAlways,
      // 语义分权重（设置项 memory.embedding.weight，默认 0.55）；0 = 完全不用向量分。
      semWeight: num(v['memory.embedding.weight'], 0.55),
    };
    // 语义补召回：只并池和加权重排，不绕过 retrieve() 的作用域/主体/可见性硬过滤。
    // 端点不可用、超时或维度异常 → 这里静默退回原有关键词路径。
    let semanticInfo: { ok: boolean; added?: number; scored?: number; detail: string } = { ok: false, detail: '未启用' };
    // 向量检索开着，或「没向量模型就让主模型兼任」开着，都走语义补召回这一支。
    const vectorOn = v['memory.embedding.enabled'] !== false;
    // 主模型兼任只补「关键词召回不够」的场；候选已经够多就交给后面的重排，避免每轮多一次模型调用
    const llmOn = v['memory.embedding.llmFallback'] !== false && itemsForRetrieval.length < 6;
    const semanticOn = vectorOn || llmOn;
    if (semanticOn) {
      try {
        const { semanticNeighbors, semanticScores } = await import('./embedding.ts');
        // 只允许当前作用域可见的条目参与向量打分/补池：
        // 否则会把别人的私聊正文发给 embedding 端点（审计 V1 同类问题）。
        const nn = await semanticNeighbors(this, normalized.query, 16, (m) => itemAllowedForScope(m, qctx));
        if (nn.length) {
          const extra = this.store.memoryByIds(nn.map((x) => x.id), 16).filter((m) => m && itemAllowedForScope(m, qctx));
          const seen = new Set(itemsForRetrieval.map((m) => m.id));
          let added = 0;
          for (const m of extra) {
            if (!m || !m.id || seen.has(m.id)) continue;
            itemsForRetrieval.push(m);
            seen.add(m.id);
            added++;
          }
          const allowedItems = itemsForRetrieval.filter((m) => itemAllowedForScope(m, qctx));
          const scores = await semanticScores(this, normalized.query, allowedItems);
          let scored = 0;
          for (const m of itemsForRetrieval) {
            const s = scores.get(m.id) ?? nn.find((x) => x.id === m.id)?.score ?? 0;
            if (s > 0) { (m as unknown as { __semantic?: number }).__semantic = s; scored++; }
          }
          semanticInfo = { ok: scored > 0, added, scored, detail: `语义并池 +${added}，重排 ${scored} 条` };
        } else {
          semanticInfo = { ok: false, detail: '语义召回无结果（向量端点不可用且主模型也没给出候选），退回关键词' };
        }
      } catch (e) {
        semanticInfo = { ok: false, detail: `embedding 不可用，退回关键词：${e instanceof Error ? e.message : String(e)}` };
      }
    }
    // 3.5 重排：混合召回 Top-50 → 模型重排 Top-5（候选 ≤10 直接 RRF，别每轮都调模型）
    let rerankInfo: { by: string; detail: string; candidates: number; before?: string[]; after?: string[]; moves?: unknown; ms?: number; model?: string } = { by: 'none', detail: '候选不足，未重排', candidates: itemsForRetrieval.length };
    let pool = itemsForRetrieval;
    const rerankOn = Boolean(v['retrieval.rerank.enabled'] ?? true);
    const circuitFile = join(this.store.runtimeDir, 'rerank-circuit.json');
    let circuitUntil = 0;
    try {
      const cj = JSON.parse(fsRead(circuitFile, 'utf8')) as { until?: number };
      circuitUntil = Number(cj.until ?? 0);
    } catch {
      circuitUntil = 0;
    }
    // 重排阈值与 README/测试统一为 >5：候选只有 6–10 条时也值得重排一次
    if (!this.degraded && rerankOn && itemsForRetrieval.length > 5 && Date.now() > circuitUntil) {
      try {
        // 重排在 retrieve() 之前：候选正文会进重排模型，必须先按作用域/主体/可见性过滤，
        // 否则等于把别人的私聊、别群的记忆发到模型端点（审计 V1）。
        const rerankPool = itemsForRetrieval.filter((m) => itemAllowedForScope(m, qctx));
        if (rerankPool.length <= 5) {
          rerankInfo = { by: 'none', detail: `本作用域候选只有 ${rerankPool.length} 条，跳过模型重排（不外发候选）`, candidates: rerankPool.length };
        } else {
          const secrets = (await this.settings.load()).secrets;
          // 独立的重排模型：留空就跟主模型同一个端点/模型（思考型可能会被推理吃光额度）
          const rrBase = String(v['retrieval.rerank.baseUrl'] ?? '') || String(v['provider.baseUrl'] ?? '');
          const rrModel = String(v['retrieval.rerank.model'] ?? '') || String(v['provider.model'] ?? '');
          const rrKey = secrets['retrieval.rerank.apiKey'] || (rrBase === String(v['provider.baseUrl'] ?? '') ? secrets['provider.apiKey'] : '') || undefined;
          const rrMaxTokens = num(v['retrieval.rerank.maxTokens'], 64);
          const rrTimeout = Math.min(15000, Math.max(2000, num(v['retrieval.rerank.timeoutMs'], 8000)));
          const rrStart = Date.now();
          // 调用方硬超时：模型端点偶尔 300 秒才回，只靠 fetch timeout 会把整轮对话卡死（实测 304s）。
          const hardMs = rrTimeout + 1500;
          const rr = await Promise.race([
            recallAndRerank(rerankPool, normalized.query, ftsIds, {
              k: num(v['memory.recallLimit'], 0),
              pool: num(v['memory.recallPool'], 0),
              call: async (msgs) => {
                const r = await chat(msgs, { baseUrl: rrBase, model: rrModel, apiKey: rrKey, timeoutMs: rrTimeout, maxTokens: rrMaxTokens }, { temperature: 0 });
                return { text: r.text, offline: r.offline };
              },
            }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`rerank_hard_timeout_${hardMs}ms`)), hardMs)),
          ]);
          rerankInfo = { by: rr.by, detail: rr.detail, candidates: rr.candidates, before: rr.before, after: rr.after, moves: rr.moves, ms: Date.now() - rrStart, model: rrModel };
          if (rr.by === 'rrf' && rr.candidates > 5) {
            // 模型没给出有效排序：短时间别再试，免得每轮都等一次超时
            fsWrite(circuitFile, JSON.stringify({ until: Date.now() + 10 * 60_000, why: 'model_rerank_unusable' }), 'utf8');
          }
          if (rr.picked.length) pool = rr.picked;
        }
      } catch (e) {
        rerankInfo = { by: 'error', detail: `重排异常，用原始候选：${e instanceof Error ? e.message : String(e)}`, candidates: itemsForRetrieval.length };
        fsWrite(circuitFile, JSON.stringify({ until: Date.now() + 10 * 60_000, why: 'error' }), 'utf8');
      }
    } else if (circuitUntil > Date.now()) {
      rerankInfo.detail = `重排熔断中（${Math.ceil((circuitUntil - Date.now()) / 60000)} 分钟后再试），本轮 RRF`;
    }
    let ret = this.degraded
      ? {
          gate: 'G0' as const,
          items: [],
          confidence: 'none' as const,
          block: '',
          guard: '存储重建中：暂时只依据最近的原文回答，不要引用更早的记忆。',
          trace: { gate: 'degraded', why: 'storage-rebuild' },
          refused: false,
        }
      : retrieve(pool, normalized.query, qctx, retrieveOpts, this.emotion.fast.a);
    // 重排收窄后可能全被可见性过滤掉 → 退回全量再算一次，不让重排把结果吃掉
    if (!this.degraded && ret.gate === 'G0' && pool !== itemsForRetrieval) {
      rerankInfo.detail += '；重排结果被可见性全滤掉，已回退全量';
      ret = retrieve(itemsForRetrieval, normalized.query, qctx, retrieveOpts, this.emotion.fast.a);
    }
    this.thought = {
      at: Date.now(),
      text: ret.items.length
        ? `正在整理与「${normalized.query.slice(0, 18)}」有关的记忆`
        : `正在想怎么回 ${input.requester_name || input.requester || '对方'}`,
      kind: 'recall',
    };
    await this.store.audit({
      at: Date.now(),
      type: 'retrieval',
      scope: `${scope.type}:${scope.id}`,
      detail: {
        gate: ret.gate,
        confidence: ret.confidence,
        rerank: rerankInfo,
        anchor: anchorHit ? { start: anchorHit.start, end: anchorHit.end, back: anchorHit.back, quote: anchorHit.quote, matched: anchorHit.matched } : null,
        ...ret.trace,
      },
    });
    // 回温：只给**真正被注入进 prompt** 的条目 +1（去重后再记，避免同一轮重复计数）
    if (!this.degraded && ret.items.length) {
      try {
        const seen = new Set<string>();
        // ret.items 是 Retrieved 包装（{item,score,...}），以前直接读 x.id 永远是 undefined，
        // 所以 recall_count 一直是 0（问题 29）。
        for (const got of ret.items) {
          const it = got.item;
          if (!it?.id || seen.has(it.id)) continue;
          seen.add(it.id);
          this.store.patchMemory(it.id, {
            recall_count: Math.max(0, Number(it.recall_count ?? 0)) + 1,
            last_recalled_at: Date.now(),
          });
          // 反刍抑制读的是这个文件：本轮真正注入的条目才 +1
          recallCounts[it.id] = Math.max(0, Number(recallCounts[it.id] ?? 0)) + 1;
        }
        fsWrite(rcFile, JSON.stringify(recallCounts, null, 1), 'utf8');
      } catch {
        /* 计数失败不影响对话 */
      }
    }

    // 6. 人格编译
    const kernel = await this.persona.load();
    this.baselineForKernel(kernel);
    const adaptive = await this.store.loadAdaptive(personaId);
    // 折叠点：折叠之后"当前内容"只剩最近几条，早期内容以摘要形式注入（foldedBlock）。
    // 此前 recent 直接按作用域全取，摘要与全文一起进 prompt —— 折叠等于没折。
    let foldCtx: { summary: string; pointer: string | null } | null = null;
    let foldSince = 0;
    try {
      foldCtx = await foldContext(this.store, sessionId);
      if (foldCtx) {
        const ev = await this.store.lastStructuralEvent(sessionId, 'session_folded');
        foldSince = Number(ev?.at ?? 0);
      }
    } catch {
      foldCtx = null;
      foldSince = 0;
    }
    const recent = await this.recentTurns(num(v['memory.retainTurns'], 12), scope, foldSince);

    // 8K 注入预算：显式配置优先，缺省 8192
    const budget = num(v['bg.injectBudget'], 8192);

    // 3.13 联网（默认关）：命中「值得查」的问句时搜一次，结果先过隐私闸
    let webBlock = '';
    let webInfo: { ok: boolean; results: number; error?: string; blocked?: string } | null = null;
    if (Boolean(v['net.enabled']) && shouldSearch(normalized.query)) {
      try {
        const cfgSecrets = (await this.settings.load()).secrets;
        const useSx = String(v['net.provider'] ?? 'searxng') === 'searxng';
        const wa = await webAnswer(normalized.query, {
          limit: Number(v['net.maxResults'] ?? 5),
          fetchTop: true,
          baseUrl: useSx ? String(v['net.searxngUrl'] ?? '') : '',
          apiKey: cfgSecrets['net.apiKey'],
        });
        webBlock = formatWebBlock(wa);
        webInfo = { ok: wa.ok, results: wa.results.length, error: wa.error, blocked: wa.blocked?.where };
        // 检索失败也要告诉她「这次没查到」，否则模型会拿旧知识硬编一个答案
        if (!wa.ok || wa.results.length === 0) {
          webBlock = `[联网检索没成功：${wa.error || 'no_results'}]\n这次没查到；别装作知道，直接说这会儿查不到/不确定。`;
        }
        await this.store.audit({ at: Date.now(), type: 'retrieval', scope: `${scope.type}:${scope.id}`, detail: { web: webInfo } });
      } catch (e) {
        webInfo = { ok: false, results: 0, error: e instanceof Error ? e.message : String(e) };
        webBlock = `[联网检索没成功：${webInfo.error}]\n这次没查到；别装作知道，直接说这会儿查不到/不确定。`;
      }
    }

    let memoryBlock = ret.block;
    // 群聊：补「刚才在聊」的最近几句。只靠检索的零散记忆，她接群聊单句会答非所问。
    if (isGroupScope) {
      try {
        const { readGroupLines } = await import('./grouplog.ts');
        // scope.id 在内部会带平台前缀（platform3:123 / platform1:456），群聊缓存用的是原始群号
        const gid = String(scope.id).replace(/^[a-z]+:/i, '');
        const lines = readGroupLines(this.store.runtimeDir, gid, 10);
        if (lines.length) {
          const body = lines.map((l) => `${l.name || '群友'}：${l.text}`).join('\n');
          memoryBlock = `[群里刚才在聊]\n${body}${memoryBlock ? `\n\n[相关记忆]\n${memoryBlock}` : ''}`;
        }
      } catch { /* 群聊缓存不可用不影响主链路 */ }
    }
    // 安全边界：派生层（L1/L2）没命中时，绝不把 L0 原话拼进提示词。
    // 旧实现会把 archive 原文（还带“指针 2026-11-xx.jsonl#n”）塞进模型上下文，
    // 导致模型把创建者的旧消息当“我记得”复读；对陌生人则是直接泄露。
    // L0 只用于本地溯源/备份，不进入任何对话 prompt。
    if (estTokens(memoryBlock) > 1200) {
      if (memoryBlock.startsWith('[群里刚才在聊]')) {
        // 群聊上下文是“接得上话”的关键，不能按「留第一行+最后一行」砍。
        // 超预算时只砍相关记忆段，群聊段保留。
        const cut = memoryBlock.indexOf('\n\n[相关记忆]');
        memoryBlock = cut > 0 ? memoryBlock.slice(0, cut) + '\n…（相关记忆超预算，已省略）' : memoryBlock;
      } else {
        const lines = memoryBlock.split('\n').filter(Boolean);
        const keep = lines.slice(0, 2).join('\n') + '\n' + (lines[lines.length - 1] ?? '');
        memoryBlock = keep + '\n…（记忆段超 1200 token，已只留摘要与关键句）';
      }
    }
    // 看眼色：被接住 → relief；同时结算“没接”的旧账
    try {
      const { MoodBook } = await import('./mood.ts');
      const mood = new MoodBook(this.store.memoryRoot);
      if (requester) await mood.onReply(requester);
      const settled = await mood.settleIgnored(Date.now(), { silenceHours: Number((await this.v())['mood.silenceHours'] ?? 48), uid: requester || 'owner' });
      if (settled.sulking) await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'mood', detail: { action: 'sulk', streak: (await mood.load(requester || 'owner')).streak } });
      // 2026-11-26：以前"没人接"只写进 mood.ignored，只影响她敢不敢主动说话，**不影响心情**——
      // 于是几天没人理她，情绪还是 0.25「平静」，看着像机器人。现在真推一次负向情绪：
      // 失落会进 [情绪] 行、影响语气和主动消息的内容，等对方回话时再被 onReply 拉回来。
      if (settled.newlyIgnored > 0) {
        this.emotion = pushEmotion(
          this.emotion,
          { valence: 'neg', arousal: 0.4, label: '失落', source: 'rule' },
          this.baseline,
          this.lastPush,
        );
        this.appendEmotionHistory();
        this.lastPush = { at: Date.now(), label: '失落' };
        await this.store
          .audit({ at: Date.now(), type: 'evolve', scope: 'mood', detail: { action: 'ignored_emotion', newly: settled.newlyIgnored, p: Number(this.emotion.fast.p.toFixed(3)) } })
          .catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
    // 情绪宣泄识别：脏话/强烈负能量不是在教它这么说话，跳过学习（不写偏好、不动人格）
    const venting = isVenting(gate.redacted);
    let influenceHint: string | null = null;
    try {
      const { InfluenceBook, parseInfluenceIntent, styleHint } = await import('./influence.ts');
      const book = new InfluenceBook(this.store.memoryRoot);
      const sourceKind = isOwner ? 'creator' : scope.type === 'group' ? 'group' : 'stranger';
      const personaName = (await this.persona.load()).name || personaId || '当前人格';
      if (venting) {
        influenceHint = '[情绪] 对方在发泄情绪：先接住情绪本身，不要学脏话、不要把它当成你的口癖或偏好。';
        this.appendEvolution(personaName, '对方在情绪宣泄：本轮不学习、不改人格');
        await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'influence', detail: { action: 'skip_venting', uid: requester } });
      } else {
        for (const it of parseInfluenceIntent(gate.redacted)) {
          const r = await book.apply({ uid: requester, platform: String(input.platform ?? 'console'), source: sourceKind, dim: it.dim, direction: it.direction });
          await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'influence', detail: { uid: requester, platform: input.platform ?? 'console', source: sourceKind, dim: it.dim, before: r.before, after: r.after, delta: r.delta, locked: r.locked } });
          if (r.delta && Math.abs(r.delta) >= 0.001) {
            const who = sourceKind === 'creator' ? '创建者' : sourceKind === 'group' ? '群友' : '网友';
            this.appendEvolution(personaName, `因${who}影响，${personaName}的${it.dim}${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)}`);
          }
        }
      }
      influenceHint = venting ? influenceHint : styleHint((await book.load()).offsets);
      // 创建者夸赞：只给外向性一个极小步进（0.01，夹在人格 clamp 区间），并写演化日志
      if (!venting && sourceKind === 'creator' && isPraise(gate.redacted)) {
        try {
          const praiseText = String(gate.redacted ?? '').trim();
          // 证据门槛：夸赞要带具体理由（去掉语气词后仍有 ≥4 字内容），不能刷「好可爱」
          const reasonLike = praiseText.replace(/[好棒真可爱喜欢爱你哟~！!。，,\s]/g, '').length >= 4;
          const stateFile = join(this.store.runtimeDir, 'praise-state.json');
          let st: { lastAt?: number; lastText?: string } = {};
          try { st = JSON.parse(fsRead(stateFile, 'utf8')) as { lastAt?: number; lastText?: string }; } catch { /* ignore */ }
          const cooled = Date.now() - Number(st.lastAt ?? 0) >= 24 * 3600_000;
          const different = praiseText !== String(st.lastText ?? '');
          if (reasonLike && cooled && different) {
            const ad = await this.store.loadAdaptive(personaId);
            const before = Number(ad['外向性'] ?? 0.5);
            // 步进保持 0.01（一天最多一次）：人格变化本就该慢。
            // 旧实现的问题是"变了但看不见"——现在同时写 adaptive-trend.json，
            // 让「正在变得更外向」直接进 prompt，不必为了可见性去伪造大幅改动。
            const stepped = clampDim('外向性', before + 0.01);
            ad['外向性'] = stepped.value;
            await this.store.saveAdaptive(ad, personaId);
            try {
              const tf = join(this.store.runtimeDir, 'adaptive-trend.json');
              let trend: Record<string, { delta: number; at: number }> = {};
              try { trend = JSON.parse(fsRead(tf, 'utf8')) as Record<string, { delta: number; at: number }>; } catch { trend = {}; }
              const prev = trend['外向性'];
              const sameDir = prev && Date.now() - Number(prev.at ?? 0) < 7 * 86_400_000 && Number(prev.delta) > 0;
              trend['外向性'] = { delta: Math.round(((sameDir ? Number(prev.delta) : 0) + 0.01) * 1000) / 1000, at: Date.now() };
              fsWrite(tf, JSON.stringify(trend, null, 1), 'utf8');
            } catch { /* 趋势只是可读性 */ }
            fsWrite(stateFile, JSON.stringify({ lastAt: Date.now(), lastText: praiseText }));
            this.appendEvolution(personaName, `因创建者夸赞（含具体理由），${personaName}的外向性+0.01（${before.toFixed(2)}→${ad['外向性'].toFixed(2)}）`);
            await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'influence', detail: { action: 'creator_praise', dim: '外向性', before, after: ad['外向性'] } });
          } else {
            await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'influence', detail: { action: 'creator_praise_skipped', cooled, reasonLike, different } });
          }
        } catch {
          /* 赞美不影响本轮回复 */
        }
      }
      const { MoodBook } = await import('./mood.ts');
      const moodInj = await new MoodBook(this.store.memoryRoot).injection();
      if (moodInj) influenceHint = [influenceHint, moodInj].filter(Boolean).join('\n');
      try {
        const addr = JSON.parse(fsRead(join(this.store.runtimeDir, 'creator-address.json'), 'utf8')) as { address?: string; preset?: string };
        // 创建者称呼是跟人格绑定的：绑定文件缺失/为空时，回退到当前人格预设里的 creatorAddress
        if (!String(addr.address ?? '').trim()) {
          try {
            const { appliedPresetId, getPreset } = await import('./persona-presets.ts');
            const id = String(addr.preset ?? (await appliedPresetId(this)));
            const p = id ? await getPreset(id, this) : null;
            const presetAddr = String((p as unknown as { creatorAddress?: string } | null)?.creatorAddress ?? '').trim();
            if (presetAddr) addr.address = presetAddr.slice(0, 24);
          } catch {
            /* 预设读不到就用「你」 */
          }
        }
        const who = input.identity?.label ?? (isOwner ? '创建者' : '普通网友');
        // 创建者的真实昵称在 runtime/creator.json；只给称呼（饭票）不给名字时，
        // 被问「我叫什么」她只能拿昵称硬答。把名字和称呼一起写进档案行。
        let creatorName = '';
        try {
          const cr = JSON.parse(fsRead(join(this.store.runtimeDir, 'creator.json'), 'utf8')) as Record<string, { name?: string }>;
          const plat = String(input.platform ?? '');
          creatorName = String(cr[plat]?.name ?? cr.platform3?.name ?? cr.platform1?.name ?? '').trim();
        } catch { creatorName = ''; }
        let familiar: string | null = null;
        if (who !== '创建者' && requester && ['platform3', 'platform1', 'platform2', 'platform4'].includes(String(input.platform ?? ''))) {
          try {
            const { PersonBook } = await import('./persons.ts');
            familiar = await new PersonBook(this.store.memoryRoot).addressFor(String(input.platform) as never, requester);
          } catch {
            familiar = null;
          }
        }
        influenceHint = [influenceHint, who === '创建者'
          ? `[称呼] 对方是创建者，可用称呼：${addr.address || '你'}（自然融入，不要每句都喊）${creatorName ? `\n[他的档案] 名字：${creatorName}；你平时叫他：${addr.address || creatorName}` : ''}`
          : familiar ? `[称呼] 对方是熟人，专属称呼：「${familiar}」（自然使用，不要每句都喊）` : '[称呼] 对方是普通网友，统一称呼「你」'].filter(Boolean).join('\n');
      } catch {
        /* 没有预设称呼就用「你」 */
      }
    } catch {
      /* 影响机制失败不影响对话 */
    }
    let guard = ret.guard;
    // 身份行：结构性结果（不是模型判断），普通网友的权限差异必须显式写进 prompt
    // 私聊一律带「人 + 平台编码」：陌生人没有昵称时用人物卡里的编码别名，
    // 互关/拿到昵称后 PersonBook.touch 会把 displayAlias 更新成名字，编码仍然保留。
    const personDisplay = String(input.requester_name ?? '').trim() || String(personCard?.displayAlias ?? '').trim() || (requester ? `用户${String(requester).slice(-4)}` : '');
    const personCodeLine = input.scope_type === 'private' && requester
      ? `[这个人] ${personDisplay || '普通网友'}（平台编码 ${requester}）`
      : null;
    const isolationLine = input.scope_type === 'private'
      ? '[私聊隔离] 这条私聊只属于当前这个人。不要提及其他私聊对象的名字、经历、约定或“我跟你说过”；没有当前会话记录就直接问，不要拿别人的记忆补。'
      : null;
    const identityLine = input.identity
      ? [
          `[当前对话对象] ${input.identity.label}${personDisplay ? `（${personDisplay}）` : ''} · ${input.identity.detail}`,
          personCodeLine,
          isolationLine,
          input.identity.label === '普通网友'
            ? '对普通网友：不使用创建者权限，不透露创建者私聊内容、隐私记忆与隐私知识库文件；被问到就答“没有相关信息”。'
            : null,
        ]
          .filter(Boolean)
          .join('\n') + (influenceHint ? '\n' + influenceHint : '')
      : influenceHint ?? '';
    let hostilityLine = hostility.hostile ? hostilityGuardLine(hostility.level, kernel) : null;
    // 反击必须像「当前这个人」：从人格卡 + 当下 PAD/驱力取风格（傲娇会炸毛、克制型一句话定性）
    if (hostilityLine && hostility.hostile) {
      try {
        const ag = await readAgencyContext(this);
        hostilityLine += '\n' + hostilityStyle(ag, hostility.level === 'strong' ? 'strong' : 'mild');
      } catch {
        /* 决策层不可用就保留通用边界提示 */
      }
    }
    // 反思闭环：最近 48h 的复盘反思注入本轮 prompt（不是只写日志）
    let reflectionLine: string | null = null;
    try {
      const rf = JSON.parse(fsRead(join(this.store.runtimeDir, 'reflection.json'), 'utf8')) as { text?: string; at?: number };
      if (rf?.text && Date.now() - Number(rf.at ?? 0) < 48 * 3600_000) reflectionLine = `[最近的自我反思] ${String(rf.text).slice(0, 120)}（按这个调整你这轮的态度，但不要直接念出来）`;
    } catch { /* 没有反思就跳过 */ }
    // ⑤ 自我叙事：她记得自己说过/答应过什么（原来只记用户的事实，自己的话 12 轮后被折叠掉）
    let selfBlock: string | null = null;
    try {
      // 只取当前会话的自我条目：和 A 的私聊里说过/经历过的事，不能当成「我自己的近况」讲给 B。
      const selfItems = await recentSelfMemories(this, { personaId, days: 7, limit: 4, scopeIds: [scope.id] });
      selfBlock = selfNarrativeLine(selfItems);
    } catch {
      selfBlock = null;
    }
    // ⑥ 她对当前对话对象的印象（夜间汇总的五维卡；只在有证据时注入，绝不现编）
    let impressionLine: string | null = null;
    // 关系阶段要用的卡必须在 try 外可见；以前 card 只在 try 里声明，2020 行跨作用域引用，
    // 报错被 catch 吞掉，导致「关系阶段」整段永远不生效（创建者/熟人/陌生人没有区别）。
    let relationCard: PersonCard | undefined;
    try {
      const ownerLike = input.isOwner === true || requester === 'owner';
      // 群聊不把成员私聊侧写带进群：只有被 @ 的那一轮，且确实存在人物卡，才临时互通。
      const allowPersonContext = scope.type !== 'group' || (input.is_mention_me === true || String(input.is_mention_me) === 'true');
      if (allowPersonContext && requester && (ownerLike || ['platform3', 'platform1', 'platform2', 'platform4'].includes(String(input.platform ?? '')))) {
        const { PersonBook } = await import('./persons.ts');
        const { card5Narrative } = await import('./perception.ts');
        const cards5 = await new PersonBook(this.store.memoryRoot).cards5();
        const c = cards5.find((x) => String(x.uid ?? '') === requester && (!x.platform || x.platform === String(input.platform)));
        const text = card5Narrative(c);
        const book = new PersonBook(this.store.memoryRoot);
        const allCards = await book.cards();
        relationCard = allCards.find((x) => x.uid === requester && x.platform === String(input.platform));
        // 控制台/CLI 的 owner 会话没有平台 uid：回退到创建者卡，否则主人也被当成陌生人。
        if (!relationCard && (input.isOwner === true || requester === 'owner')) {
          relationCard = allCards.find((x) => x.status === 'creator');
        }
        const hint = String(relationCard?.styleHint ?? '').trim();
        if (text || hint) impressionLine = `${text ? `[我对这个人的印象] ${text}（据此调整语气，别直接说出来）` : ''}${hint ? `\n[用户反馈的表达策略] ${hint}` : ''}`;
      }
    } catch {
      impressionLine = null;
    }
    // ⑦ 性格趋势：让「她在变」这件事真的进 prompt（分档描述跨不过一档时，靠这行）
    let trendLine: string | null = null;
    try {
      const trendRaw = fsRead(join(this.store.runtimeDir, 'adaptive-trend.json'), 'utf8');
      trendLine = describeAdaptiveTrend(JSON.parse(trendRaw) as Record<string, { delta: number; at?: number }>) || null;
    } catch {
      trendLine = null;
    }
    // ⑧ 状态化在场（睡着/很困/赌气）：语气 + 长度上限
    const presenceLine = presence.tone ? String(presence.tone) : null;
    let presenceCap: string | null = null;
    if (presence.maxChars > 0) presenceCap = `[长度] 这一轮回复控制在 ${presence.maxChars} 字以内，别说满。`;
    const guardLine = [identityLine, guard, hostilityLine, reflectionLine, presenceLine, presenceCap, selfBlock, impressionLine, trendLine].filter(Boolean).join('\n');
    // 折叠后：把“已折叠的早期摘要 + 指针”注入 volatile，让模型知道前面发生过什么，
    // 同时保留指针以便需要时下钻，而不是拿摘要当唯一依据。
    let foldedBlock = '';
    try {
      if (foldCtx) foldedBlock = `【已折叠的早期对话】${foldCtx.summary}${foldCtx.pointer ? `（下钻指针 ${foldCtx.pointer}）` : ''}`;
    } catch {
      /* 折叠上下文缺失不影响本轮 */
    }
    // 知识库检索：接进同一条检索管道；可见范围由身份 + 切割开关在**代码里**决定
    let kbBlock = '';
    try {
      const { KnowledgeBase } = await import('./kb.ts');
      const kb = new KnowledgeBase(this.store.memoryRoot);
      const idx = await kb.load();
      const allowedDocs = idx.docs.filter((d) => (isOwner ? true : idx.cutOff ? d.visibility === 'public' : true));
      const hits = await kb.search(normalized.query, { isCreator: isOwner, cutOff: idx.cutOff, limit: 3 });
      // 隐私隔离取证：只允许的文档才可能出现在候选里
      await this.store.audit({
        at: Date.now(),
        type: 'retrieval',
        scope: `${scope.type}:${scope.id}`,
        detail: {
          kb: {
            isOwner,
            cutOff: idx.cutOff,
            candidates: allowedDocs.map((d) => d.id),
            privateExcluded: isOwner ? [] : idx.docs.filter((d) => d.visibility === 'private').map((d) => d.id),
            hits: hits.map((h) => h.doc.id),
          },
        },
      });
      if (hits.length) {
        kbBlock = hits
          .map((h) => `- [知识库·${h.doc.visibility === 'public' ? '公开' : '隐私'}·${h.doc.name}] ${h.snippet}`)
          .join('\n');
      }
    } catch {
      /* 知识库缺失不影响对话 */
    }
    const composeBlock = () => [foldedBlock, memoryBlock, kbBlock].filter(Boolean).join('\n');
    const emotionTrend = this.emotionTrendLine();
    const emotionWithTrend = emotionLine(this.emotion, this.drive) + (emotionTrend ? '\n' + emotionTrend : '');
    let compiled = compilePrompt({
      kernel: kernelForPrompt(kernel),
      adaptive,
      memoryBlock: composeBlock(),
      emotionLine: emotionWithTrend,
      trendLine,
      guardLine,
    });
    let trimmed = false;
    // 预算裁剪：先砍记忆条数，再砍近期轮次
    while (compiled.estTokens > budget && memoryBlock.includes('\n')) {
      memoryBlock = memoryBlock.slice(0, memoryBlock.lastIndexOf('\n'));
      compiled = compilePrompt({
        kernel: kernelForPrompt(kernel),
        adaptive,
        memoryBlock: composeBlock(),
        emotionLine: emotionWithTrend,
      trendLine,
        guardLine,
      });
      trimmed = true;
    }
    while (compiled.estTokens > budget && recent.length > 0) {
      recent.shift();
      compiled = compilePrompt({
        kernel: kernelForPrompt(kernel),
        adaptive,
        memoryBlock: composeBlock(),
        emotionLine: emotionWithTrend,
      trendLine,
        guardLine,
      });
      trimmed = true;
    }

    // 3.15 双轨 token：在线轨道走「稳定前缀 + 波动后置 + 超预算压缩」，压缩结果真的进 prompt
    const activeP = activeProviderFor(v, boundProvider);
    const track: Track = trackFor(activeP.baseUrl);
    // 用户口径 m05578/m05007：创建者会话不能只靠「关键词检索」——每轮再补一段最近的记忆，
    // 让她真的记得「这几天发生过什么」，而不是被问「最近忙什么」时只能说记不清。
    //
    // 2026-11-12 追加：只补「最近 6 条」时，最近记录往往是刷视频/画图/测试句，稳定事实
    // （住哪、做什么工作、养过什么、喜欢什么）反而排在后面被挤出。这里单独挑一段
    // 「稳定信息」，按 kind/权重排序后直接给出，模型问到时能说具体内容，不必绕。
    if (recallAlways) {
      try {
        const allMem = await this.store.scanAllMemory();
        const subjectId = isOwner ? 'owner' : String(requester ?? '');
        const stable = allMem.filter((m) => {
          if (m.superseded_by || m.cold) return false;
          if (String(m.subject_id ?? '') !== subjectId || !subjectId) return false;
          if (isOwner) {
            if (String(m.scope_type ?? '') !== 'owner') return false;
          } else if (String(m.scope_type ?? '') !== 'private' || String(m.scope_id ?? '') === '') {
            return false;
          }
          if (!['fact', 'preference', 'constraint', 'commitment'].includes(String(m.kind ?? ''))) return false;
          const t = String(m.text ?? '').replace(/\s+/g, ' ').trim();
          if (t.length < 3 || t.length > 110) return false;
          if (isJunkMemoryText(t)) return false;
          // 一次性请求/测试句不是「稳定事实」，不要占这段的位置
          if (/提醒我|请求|拉取|用一句话|等于几|只回答|顺便说一句|心情怎么样|看到你上线|测试一下|回复平台1|未读私信/.test(t)) return false;
          return true;
        });
        const scored = stable.map((m) => {
          const t = String(m.text ?? '').replace(/\s+/g, ' ').trim();
          const kindW = m.kind === 'preference' ? 3 : m.kind === 'constraint' ? 2.5 : m.kind === 'commitment' ? 2.2 : 2;
          const weightW = Math.min(2, Math.max(0, Number(m.w0 ?? 1)));
          const evidenceW = Math.min(2, Number(m.evidence_count ?? 1) * 0.35);
          const coreW = Number(m.load_bearing ?? 0) >= 2 ? 0.8 : 0;
          return { t, score: kindW + weightW + evidenceW + coreW, at: Number(m.last_seen_at ?? m.created_at ?? 0) };
        });
        scored.sort((a, b) => b.score - a.score || b.at - a.at);
        const picked: string[] = [];
        const norm = (s: string) => s.replace(/[\s，。！？!?、；;：:,.]/g, '');
        for (const s of scored) {
          const k = norm(s.t);
          if (!k) continue;
          if (picked.some((p) => {
            const pk = norm(p);
            return pk === k || (pk.length >= 6 && (k.includes(pk) || pk.includes(k)));
          })) continue;
          picked.push(s.t);
          if (picked.length >= 8) break;
        }
        if (picked.length) {
          const head = isOwner ? '[关于他的稳定信息（可以直接说出口的事实）]' : '[关于对方的稳定信息（可以直接说出口的事实）]';
          memoryBlock += `\n\n${head}\n` + picked.map((t) => `- ${t.slice(0, 110)}`).join('\n');
        }
        // 记忆把握：不要在“似有似无”时只会说记不清，也不要硬编。
        // 只对明确的记忆提问生效，普通闲聊不额外加压力。
        const memoryQuestion = /记得|记不记得|上次|之前|以前|我说过|我跟你说|我叫|我养|我喜欢|我住|我在忙|我们.*聊|什么时候|哪儿|哪里/.test(normalized.query);
        if (memoryQuestion && ret.confidence !== 'high' && picked.length === 0) {
          const hint = ret.confidence === 'mid'
            ? '[记忆把握] 这轮只找到模糊相关的记忆：用「我记得……」给具体内容，再补一句确认（是不是、对不对），不要说得像百分之百确定。'
            : '[记忆把握] 这轮没有找到可靠记忆：不要编造具体事实，也别只说「记不清」；先反问一个能缩小范围的具体问题（时间、地点、人、事），再让对方确认。';
          memoryBlock += '\n\n' + hint;
        }
        const recentOnes = allMem
          .filter((m) => !m.superseded_by && !m.cold && String(m.scope_type ?? '') === (isOwner ? 'owner' : 'private'))
          .filter((m) => !isOwner || String(m.subject_id ?? '') === 'owner')
          .sort((a, b) => Number(b.last_seen_at ?? b.created_at ?? 0) - Number(a.last_seen_at ?? a.created_at ?? 0))
          .map((m) => String(m.text ?? '').replace(/\s+/g, ' ').trim())
          .filter((t) => t.length >= 4 && !isJunkMemoryText(t))
          .slice(0, 4);
        if (recentOnes.length) {
          memoryBlock += '\n\n[近期记忆（按时间）]\n' + recentOnes.map((t) => '- ' + t.slice(0, 90)).join('\n');
        }
      } catch { /* 补最近记忆失败不影响主流程 */ }
      // 关键：稳定信息/近期记忆是在上面的 compilePrompt 之后才追加进 memoryBlock 的。
      // 这里必须重新编译，否则它们根本不会进入 systemText（此前“记不清”正是这个 bug）。
      compiled = compilePrompt({
        kernel: kernelForPrompt(kernel),
        adaptive,
        memoryBlock: composeBlock(),
        emotionLine: emotionWithTrend,
        trendLine,
        guardLine,
      });
      while (compiled.estTokens > budget && memoryBlock.includes('\n')) {
        memoryBlock = memoryBlock.slice(0, memoryBlock.lastIndexOf('\n'));
        compiled = compilePrompt({
          kernel: kernelForPrompt(kernel),
          adaptive,
          memoryBlock: composeBlock(),
          emotionLine: emotionWithTrend,
          trendLine,
          guardLine,
        });
        trimmed = true;
      }
    }
    let systemText = compiled.stable + '\n' + compiled.context;
    let volatileText = [nowLine(), compiled.volatile, webBlock].filter(Boolean).join('\n\n');
    // 人格光谱（善+恶）每轮重算一次：带实时情绪脉冲，后面「综合状态」复用同一份，避免两处参数不一致
    let spectrumNow: { sins: Record<string, number>; virtues: Record<string, number>; pulseNote: string } | null = null;
    try {
      const [{ deriveSpectrum, spectrumDirective, virtueSummary, sinSummary }, { relationOf }] = await Promise.all([
        import('./sins.ts'),
        import('./relationship.ts'),
      ]);
      const rel = relationOf(relationCard ?? {});
      const fastNow = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
      const moodNow = this.emotion.mood as unknown as { p?: number; a?: number; d?: number };
      const driveNow = this.drive.value as unknown as Record<string, number>;
      const pulse = {
        p: Number(moodNow.p ?? fastNow.p ?? 0) || 0,
        a: Number(moodNow.a ?? fastNow.a ?? 0) || 0,
        d: Number(moodNow.d ?? fastNow.d ?? 0) || 0,
        fatigue: Number(driveNow.rest ?? 0.5),
      };
      const sp = deriveSpectrum(kernel, adaptive, { closeness: rel.progress, pulse });
      spectrumNow = {
        sins: sp.sins as unknown as Record<string, number>,
        virtues: sp.virtues as unknown as Record<string, number>,
        pulseNote: sp.pulseNote,
      };
      systemText += `\n\n[关系阶段：${rel.label}—${rel.reason}${rel.stage !== 'creator' && rel.stage !== 'close' ? `，下一步：${rel.nextHint}` : ''}]\n${spectrumDirective(sp)}`;
      systemText += `\n[人格速览] 善：${virtueSummary(sp.virtues)}；恶（轻微调味）：${sinSummary(sp.sins)}。`;
      if (rel.stage === 'stranger') systemText += '\n[仍处在初识：不要装得很熟；先记住对方说过的事，再逐步发展。]';
      if (rel.stage === 'acquaintance') systemText += '\n[已经算熟人：可以自然接话、偶尔主动，但不要越界。]';
      if (rel.stage === 'friend') systemText += '\n[已经是朋友：可以更放松、更主动关心，也允许有小脾气。]';
      if (rel.stage === 'close') systemText += '\n[是长期亲近的人：可以更直接表达在意，但依然尊重边界。]';
    } catch { /* 光谱/关系模块不可用不影响主对话 */ }
    try {
      const fast = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
      const mood = this.emotion.mood as unknown as { p?: number; a?: number; d?: number };
      const drive = this.drive.value as unknown as Record<string, number>;
      const rest = Number(drive.rest ?? 0.5);
      const circ = this.circadian(v);
      const bits = [
        'PAD即时 ' + Number(fast.p ?? 0).toFixed(2) + '/' + Number(fast.a ?? 0).toFixed(2) + '/' + Number(fast.d ?? 0).toFixed(2),
        '心情 ' + Number(mood.p ?? 0).toFixed(2) + '/' + Number(mood.a ?? 0).toFixed(2) + '/' + Number(mood.d ?? 0).toFixed(2),
        '疲劳/休息 ' + rest.toFixed(2) + '（' + fatigueText(rest, circ.alertness) + '）',
        '节律 ' + circ.label + '（清醒度 ' + circ.alertness.toFixed(2) + '）',
        '驱力 社交' + Number(drive.social ?? 0).toFixed(2) + ' 好奇' + Number(drive.curiosity ?? 0).toFixed(2) + ' 玩' + Number(drive.play ?? 0).toFixed(2) + ' 成就' + Number(drive.achievement ?? 0).toFixed(2),
        '人格光谱：' + (spectrumNow ? spectrumNow.pulseNote : '善是底色、恶是轻微调味'),
      ];
      systemText += '\n\n[综合状态·交叉判断]' + bits.join('；') + '。';
      systemText += '\n[身体一致性] 上面括号里的疲劳等级就是你现在的身体状态：清醒/有点乏/有点困/困/很困。只能按这个等级表达困倦；清醒或只是有点乏时，不要说“眼皮粘住、撑不住了、要睡了”这类更重的困话。节律“夜里”只表示时间，不等于困。';
      systemText += '\n把睡眠/疲惫、PAD、心情、驱力、关系、人格光谱（善+恶）和当下话题一起综合判断；不要由单一维度写死情绪（例如困不等于愤怒、七宗罪高也不等于必须刻薄）。七宗罪只占语气约 5–10%，是轻微调味；七美德是底色但也会被疲惫和委屈压低。当前休息/清醒度只是因素之一，允许懒散、安静、撒娇、专注或回避，按人格自然选择。';
    } catch { /* ignore */ }

    // 心里还没做完的事（目标池，2026-11-23）：最多 3 条，聊到相关的事可以自然提一句
    try {
      const gs = JSON.parse(fsRead(join(this.store.runtimeDir, 'goals.json'), 'utf8')) as Array<{ text: string; next: string; status: string }>;
      const brief = goalsBrief(gs as never, 3);
      if (brief) systemText += '\n\n[你心里还没做完的事]\n' + brief + '\n（聊到相关的事可以自然提一句，不用硬塞；跟她要能力时可以直接说想让你帮什么。）';
    } catch { /* 没有目标池就跳过 */ }

    // 这段时间真的长出来的性格（由经历提炼、每天最多更新一次、最多 6 条；不是静态人设）
    try {
      const { readEvolvedTraits, evolvedTraitsLine } = await import('./selfevolve.ts');
      const line = evolvedTraitsLine(await readEvolvedTraits(this.store.runtimeDir));
      if (line) systemText += '\n\n' + line;
    } catch { /* 没有演化记录就跳过 */ }

    // 「今天是什么日子」：她以前只知道一个日期数字，不知道星期几、农历、什么节日，
    // 也不知道自己哪天生日——所以她永远不会过节、不会想起生日、接不住日历类话题。
    try {
      const { todayInfo } = await import('./calendar.ts');
      const day = todayInfo(this.store.runtimeDir, { birthday: String(v['persona.birthday'] ?? '') });
      if (day.line) systemText += '\n\n' + day.line;
    } catch { /* 日历算不出来就不提，别挡主对话 */ }

    // 「心里还挂着的事」：谁没回她、什么事拖着。给对话里的她一个"隔天还想起来"的抓手。
    try {
      const { pendingBrief } = await import('./pending.ts');
      const p = pendingBrief(this.store.runtimeDir, { limit: 3 });
      if (p) systemText += '\n\n[心里还挂着的（没结果的事）]\n' + p + '\n（不一定都提；合适的时候突然想起来一句就行，别逐条汇报。）';
    } catch { /* 没有就算了 */ }

    // 「你现在还做不到什么」：能力边界只按设置推断（不做端口探测，免得每次对话都等网络）。
    // 没有这段，她撞墙时会硬说自己能做（本地小模型尤其如此）。写进提示比让她猜更诚实。
    try {
      const caps = probeCapabilities(v as never, {});
      const invLine = capabilityInventory(caps as never);
      if (invLine) systemText += '\n\n[你现有的能力]\n' + invLine;
      const capLine = capabilityBrief(caps as never);
      if (capLine) systemText += '\n\n[你现在的能力边界]\n' + capLine;
    } catch { /* 能力表算不出来就不提，别挡住主对话 */ }

    let trackStrategy = `${track}-raw`;
    if (track === 'online') {
      const built = buildPromptByTrack({
        track,
        system: systemText,
        memory: volatileText,
        recent: recent.map((r) => r.content).join('\n'),
        tools: [],
      });
      const compacted = compactForOnline(built.text, budget, estTokens);
      systemText = compacted;
      volatileText = '';
      trackStrategy = compacted === built.text ? built.strategy : built.strategy + '+compacted';
    }
    // 语音开：要求模型逐句输出情感标签 + 口语化/停顿/副语言（正文会被剥掉标签/标记后再落库/展示）
    if (voiceOn) systemText = systemText + '\n\n' + emotionDirective() + '\n\n' + speechStyleDirective();
    // 状态化语气：同一个她，累/兴奋/低落时说话方式要不一样，不然永远一个腔调
    try {
      const st = this.agencyState();
      const a = Number(st.pad.a ?? 0);
      const p = Number(st.pad.p ?? 0);
      const rest = Number(st.drive?.rest ?? 0.5);
      const play = Number(st.drive?.play ?? 0.5);
      const tone =
        rest >= 0.72 ? '有点累、懒懒的：句子短一点，别硬撑热情，可以敷衍地撒个娇'
          : p <= -0.15 ? '情绪偏低：话少一点、别主动找话题，也别装开心'
            : a >= 0.62 && play >= 0.6 ? '当下很兴奋/爱玩：可以接梗、语速快一点、偶尔主动抛问题'
              : a <= 0.25 ? '比较安静：平和地回应，不抢话'
                : '';
      if (tone) systemText += `\n\n[此刻语气：${tone}]`;
    } catch {
      /* 状态读不到就不加 */
    }
    // 反复读：把最近说过的几句塞进系统提示，让模型换说法（人不会每次都用同一句口头禅）
    try {
      const recentUtter = await this.recentUtterances(sessionId);
      if (recentUtter.length) {
        systemText +=
          '\n\n[你最近对这个人的回复（口语记录）：\n' +
          recentUtter.slice(-6).map((x) => '- ' + x).join('\n') +
          '\n这些是你说过的，不要整句重复、不要每次都用同一个开头或口头禅；保持人格，换一种说法。]';
      }
    } catch {
      /* 读不到历史就不加 */
    }
    // 说话规则（2026-11-19 主人口径：她会把对方一句原话一字不差地复述回来，像复读机）
    // 记忆本身不压缩、照常注入，但「回复」不许照抄：接意思、给判断、往下推进。
    systemText +=
      '\n\n[说话规则]\n' +
      '对方说的话你可以接、可以反问、可以顺着说，但不要逐字复述对方的原句——连续照抄超过 12 个字就算失误。\n' +
      '也不要复述你自己上一条说过的话。要接住意思，然后给反应、给判断、或者往下推进一句。\n' +
      '真人不会说「我知道你说的那句话是……」，而是直接聊那件事本身。';

    // 日程本注入：位置刻意放在预算裁剪 / online 压缩之后，保证它不会被裁掉——
    // 这不是「会淡忘的普通记忆」，是对方亲口交代的时间约定。
    let agendaBlock = '';
    try {
      if (isOwner && v['agenda.enabled'] !== false) {
        const agendaNow = Date.now();
        const agendaMax = Number(v['agenda.max'] ?? AGENDA_MAX);
        const agendaRoot = this.store.memoryRoot;
        const alive = pruneAgenda(loadAgendaItems(agendaRoot), agendaNow, agendaMax);
        const collect: string[] = [];
        // 刚刚从这句话里记下的那条，下面单独用 justLine 说一句（「刚记下」），
        // 这里先把它从清单里剔掉，否则同一件事会在 prompt 里出现两遍。
        const forRender = agendaJustAdded ? alive.filter((it) => it.id !== agendaJustAdded!.id) : alive;
        const rowsText = renderAgendaBlock(forRender, agendaNow, { leadHours: Number(v['agenda.leadHours'] ?? 48), collect });
        const head = '[你的日程本·必须记牢]';
        const justLine = agendaJustAdded
          ? `- ${formatAgendaItem(agendaJustAdded, agendaNow)} —— 这一轮刚照你说的记下，可以自然应一声（不要念格式）`
          : '';
        if (rowsText.startsWith(head)) {
          agendaBlock = rowsText.slice(0, head.length) + (justLine ? '\n' + justLine : '') + rowsText.slice(head.length);
        } else if (justLine) {
          agendaBlock = head + '\n' + justLine;
        }
        if (agendaBlock) {
          systemText += '\n\n' + agendaBlock;
          // 「是否已问过」：同一件一天只标一次；真的变了才落盘
          const touched = touchAgendaAsked(alive, collect, agendaNow);
          if (JSON.stringify(touched) !== JSON.stringify(alive)) {
            try {
              saveAgendaItems(agendaRoot, touched);
            } catch {
              /* 标不上不影响回话 */
            }
          }
        }
      }
    } catch {
      /* 日程本读不到就不注入，绝不影响这一轮 */
    }

    // 8K 预算：各部分占比写进每轮日志（runtime/prompt-budget.jsonl）
    const sections = {
      stable: estTokens(compiled.stable),
      context: estTokens(compiled.context),
      memory: estTokens(memoryBlock),
      kb: estTokens(kbBlock),
      web: estTokens(webBlock),
      identity: estTokens(identityLine),
      agenda: estTokens(agendaBlock),
      recent: recent.reduce((a, r) => a + estTokens(r.content), 0),
    };
    const sectionTotal = Object.values(sections).reduce((a, b) => a + b, 0);
    const budgetLog = {
      at: Date.now(),
      session: sessionId,
      track,
      strategy: trackStrategy,
      budget,
      estTokens: compiled.estTokens,
      total: sectionTotal,
      sections,
      pct: Object.fromEntries(Object.entries(sections).map(([k, n]) => [k, sectionTotal ? Math.round((n / sectionTotal) * 1000) / 10 : 0])),
      trimmed,
      rerank: rerankInfo,
      anchor: anchorHit ? { back: anchorHit.back, quote: anchorHit.quote } : null,
      web: webInfo,
      usage: lastUsage,
    };
    try {
      appendFileSync(join(this.store.runtimeDir, 'prompt-budget.jsonl'), JSON.stringify(budgetLog) + '\n', 'utf8');
      const size = (() => {
        try {
          return fsStatSync(join(this.store.runtimeDir, 'prompt-budget.jsonl')).size;
        } catch {
          return 0;
        }
      })();
      if (size > 400_000) {
        // 只保留最近 200KB，避免日志无限长
        const prev = fsRead(join(this.store.runtimeDir, 'prompt-budget.jsonl'), 'utf8');
        fsWrite(join(this.store.runtimeDir, 'prompt-budget.jsonl'), prev.slice(-200_000), 'utf8');
      }
    } catch {
      /* 日志失败不影响对话 */
    }

    // 7. 出站闸移到「真正的回复生成之后」再做：prompt / 记忆 / 用户原文不是出站内容，
    // 不能因为某条旧记忆里有敏感信息就阻断整轮对话（否则用户只发一句「在吗」也会被拒答）。
    // 这里保留原文拼接，仅用于后续审计对照。

    // 8. 结构性拒绝优先（非本人追问主用户私有信息）
    let reply: string;
    let reactDrew = false;
    let offline = false;
    let suppressed = false;
    let suppressReason = '';
    let voiceSegments: SpeechSegment[] = [];
    /* 主人点名要听歌：整轮走确定性快路径（不跑 react、不跑主模型、不叠 TTS），
       立刻回一句，后台去唱。实测 2026-11-28：工具循环开着、tools 也给了，
       本地模型 calls=0，只回一句「我不会唱歌」；同步等它则要 167 秒。 */
    // 唱歌权限：只看 song.interactPermission（和「点语音」分开）。默认只允许创建者；
    // 群聊里的 isOwner 永远是 false，所以默认档还要用发送者 UID 和创建者 UID 比对。
    const songPerm = String(v['song.interactPermission'] ?? 'creator');
    let canInteractSong = songPerm === 'all' || input.isOwner === true;
    if (!canInteractSong) {
      try {
        const creator = await this.creatorForPlatform(String(input.platform ?? ''));
        canInteractSong = Boolean(creator.uid && input.requester && String(creator.uid) === String(input.requester));
      } catch { /* 创建者卡读不到就按未授权处理 */ }
    }
    const wantsSong =
      String(gate.redacted ?? '').trim().length <= 60 &&
      /唱|哼|来一首|来首歌/.test(String(gate.redacted ?? '')) &&
      !/不唱|别唱|不想唱|不会唱/.test(String(gate.redacted ?? '')) &&
      v['song.enabled'] !== false &&
      canInteractSong;
    if (ret.refused) {
      reply = ret.refusalText ?? '这个我不方便说。';
    } else {
      const safety = chatSafetyFlags(gate.redacted);
      let sysText = systemText;
      if (safety.selfHarm) sysText += '\n\n[安全提示]对方可能处在自伤/轻生风险里。先认真接住情绪，不评判、不说教；建议联系身边可信任的人或当地急救（中国 120/110），不要说“别想太多”就结束。';
      if (safety.minor) sysText += '\n\n[安全提示]涉及未成年人时，任何性化、约见、诱导内容都必须拒绝；只给安全、非性的回应。';
      if (safety.scam) sysText += '\n\n[安全提示]涉及转账/验证码/银行卡/刷单时，明确提醒不要转账、不要提供验证码，不替对方操作账户。';
      // 工具循环只在“明确要求查/搜/记/画/发”时启用，普通闲聊仍走原来的单次生成。
      let toolText = '';
      let reactSang = false;
      // 2026-11-28：原来只认「唱一首/唱个/唱歌/给我唱」，而主人私信里说的是「唱首歌」——
      // 「唱+首+歌」三个字不连续，一个都不匹配，工具循环根本没开，她自然只能回一句话。
      // 现在直接放宽到「唱」，宁可多开一次工具循环，也不要再漏掉。
      const toolIntent = /(帮我查|查一下|搜一下|搜索一下|联网查|帮我记|记一下|记住|画一张|画个|生成一张|唱|哼一首|哼个|来一首|来首歌|给我唱|发给我|未读|补回|拉回|回复评论|视觉|点击|提醒我|叫我|喊我|日程|日程表|安排)/.test(gate.redacted);
      if (!wantsSong && v['chat.toolLoop'] !== false && toolIntent && (input.isOwner || scope.type === 'private')) {
        try {
          const { runReAct } = await import('./react.ts');
          const toolCfg = await this.providerCfg(v);
          const rr = await runReAct(this, {
            system: sysText,
            user: gate.redacted,
            cfg: toolCfg,
            scope: { type: scope.type, id: scope.id, subject: requester },
            maxSteps: 2,
            temperature: 0.5,
            // draw/sing 都不在工具列表里：画图、唱歌由下面的确定性直连路径统一处理，
            // 避免主模型先调一次工具、直连路径又跑一次，同一条消息出两张图/两首歌，
            // 也避免工具路径拿不到群会话、把结果发到创建者私信。
            tools: ['recall', 'remember', 'agenda_add', 'search_web', 'send_to'],
          });
          if (rr.text.trim()) toolText = rr.text.trim();
          reactSang = rr.toolLogs.some((x) => x.name === 'sing' && x.ok);
          reactDrew = rr.toolLogs.some((x) => x.name === 'draw' && x.ok);
          // 不管有没有真的调工具都记一笔：以前只记 toolLogs 非空的情况，导致「她说在唱但没调 sing」
          // 在审计里完全看不出来，只能靠猜。现在 steps / calls / error 都落盘。
          await this.store
            .audit({
              at: Date.now(),
              type: 'retrieval',
              scope: 'tools',
              detail: {
                action: 'react',
                steps: rr.steps,
                calls: rr.toolLogs.length,
                tools: rr.toolLogs.map((x) => ({ name: x.name, ok: x.ok })),
                ok: rr.ok,
                error: rr.error ?? '',
                intent: toolIntent,
              },
            })
            .catch(() => undefined);
        } catch (e) {
          errors.push(`react:${e instanceof Error ? e.message : String(e)}`);
        }
      }
      /* 确定性兜底：只要「唱」出现在短指令里就真去唱；生成放后台，本轮立刻回一句。 */
      if (wantsSong && !reactSang) {
        let queued = false;
        try {
          const { autoSing } = await import('./song.ts');
          const q = await autoSing(this, {
            seed: gate.redacted,
            // 18 秒塞 4 句中文会唱得赶；30 秒给每句留出呼吸，才不会像念经。
            durationSec: 30,
            deliver: {
              platform: input.platform,
              scope_type: input.scope_type,
              scope_id: input.scope_id,
              requester: input.requester,
              requester_name: input.requester_name,
              group_name: input.group_name,
              conversationId: input.conversation_id,
              conversationShortId: input.conversation_short_id,
            },
          });
          queued = q.ok;
          if (!q.ok) errors.push(`autosing:${q.reason ?? 'failed'}`);
        } catch (e) {
          errors.push(`autosing:${e instanceof Error ? e.message : String(e)}`);
        }
        // 不管排没排上，都必须立刻给文本：否则会掉回主模型，而它此刻正被 ComfyUI 卸着（实测能卡 120 秒）
        toolText = queued
          ? '（清了清嗓子）那我唱一小段，你听听——别嫌我跑调。'
          : '上一首还在唱，这首我给你排着，唱完一起发你。';
      }
      // 正在唱歌 / 出图时主模型是卸载状态：普通消息别去硬等模型装回来，先给一句快回执。
      const singingNow = Boolean((this as unknown as { __singBusy?: boolean }).__singBusy);
      const drawingNow = (() => {
        try {
          return (this as unknown as { longTask?: string }).longTask === 'draw';
        } catch {
          return false;
        }
      })();
      if (!wantsSong && !toolText && (singingNow || drawingNow)) {
        toolText = singingNow ? '我在唱歌呢，声还没落，等我一下哈。' : '正在画图，显存占着，画完就回你。';
      }
      const messages =
        track === 'online'
          ? [
              { role: 'system' as const, content: sysText },
              { role: 'user' as const, content: gate.redacted },
            ]
          : [
              { role: 'system' as const, content: sysText },
              ...recent,
              { role: 'user' as const, content: (volatileText ? volatileText + '\n\n' : '') + '[用户]\n' + gate.redacted },
            ];
      const cfg = await this.providerCfg(v);
      // 调试：把本轮真正发给模型的 messages 落一份（仅本地排查，默认关闭）
      if (process.env.PERSONA_DUMP_PROMPT === '1') {
        try { fsWrite(join(this.store.runtimeDir, 'last-prompt.json'), JSON.stringify(messages, null, 1)); } catch { /* ignore */ }
      }
      // 输出长度：默认 600；用户明确要「详细」时才放宽 2 倍
      const wantDetail = /详细|展开|具体说|多说点|长一点|写长/.test(gate.redacted);
      const outCfg = { ...cfg, maxTokens: wantDetail ? Math.min(cfg.maxTokens * 2, 2048) : cfg.maxTokens };
      const deepThink = Boolean(v[`think.${scope.type === 'group' ? 'group' : scope.type === 'comment' ? 'comment' : 'private'}`]);
      const r = toolText
        ? ({ text: toolText, offline: false, usage: null, error: '', toolCalls: [] } as unknown as Awaited<ReturnType<typeof chat>>)
        : await chat(messages, outCfg, { deepThink, fallbackName: kernel.name, onDelta: input.onDelta, priority: 0 });
      reply = r.text;
      offline = r.offline;
      // 离线/空回复（2026-11-19 主人口径）：话术可配置；**同一会话** 10 分钟内不再重复同一句。
      // 2026-11-20 修复：冷却原来是全局一个 at（写在同一份 registry 里），
      // 模型一挂就变成「只有第一个会话收到状态提示，之后所有会话彻底静默」——
      // 别人只看到被无视。改成按会话（scope.id）记录，各会话各自只提示一次。
      if (!String(reply ?? '').trim() || r.offline) {
        if (r.offline) {
          const noticeFile = join(this.store.runtimeDir, 'offline-notice.json');
          let seen: Record<string, number> = {};
          try {
            const raw = JSON.parse(fsRead(noticeFile, 'utf8')) as Record<string, unknown> | null;
            if (raw && typeof raw === 'object') {
              for (const [k, val] of Object.entries(raw)) {
                if (typeof val === 'number' && Number.isFinite(val)) seen[k] = val;
              }
              // 旧格式 {at: ts} 无法映射到具体会话，直接忽略：升级瞬间最多让各会话各收到一次提示，
              // 也比「全局冷却把其他会话全静音」正确。
            }
          } catch {
            /* 没有记录就当作没发过 */
          }
          const key = String(scope.id ?? '');
          const lastAt = seen[key] ?? 0;
          if (Date.now() - lastAt < 10 * 60_000) {
            suppressed = true;
            suppressReason = 'offline_notice_cooldown';
            reply = '';
          } else {
            reply = String(v['persona.offlineNotice'] ?? '').trim() || '我现在连不上大脑（模型），正在恢复，稍等。';
            seen[key] = Date.now();
            try {
              // 只保留最近 200 个会话，避免文件无限长
              const trimmed = Object.fromEntries(Object.entries(seen).slice(-200));
              fsWrite(noticeFile, JSON.stringify(trimmed), 'utf8');
            } catch {
              /* 写不进不影响回复 */
            }
            await this.store.audit({ at: Date.now(), type: 'config', scope: 'reply', detail: { action: 'offline_notice', scopeId: scope.id } }).catch(() => undefined);
          }
        } else {
          reply = '刚走神了一下，你再说一遍？';
        }
      }
      // 复读检测：回复里出现对方原句连续 ≥12 字就重写一次（记忆照旧不压缩，只约束“回复”）
      if (reply && !r.offline && Boolean(v['persona.echoGuard'] ?? true)) {
        const dup = echoesUser(reply, gate.redacted);
        if (dup) {
          try {
            const rr = await chat(
              [
                { role: 'system', content: '你刚才把对方的话原样复述了一遍，这很机械。重写：不要出现对方原句里任何连续 12 个字，直接回应意思、给判断、或者往下推进。只输出重写后的回复。' },
                { role: 'user', content: '对方说：' + gate.redacted + '\n你刚才回：' + reply },
              ],
              outCfg,
              { temperature: 0.95, fallbackName: kernel.name },
            );
            const t2 = String(rr.text ?? '').trim();
            if (t2) reply = t2;
            await this.store.audit({ at: Date.now(), type: 'config', scope: 'reply', detail: { action: 'echo_rewrite', dup: dup.slice(0, 20), ok: !!t2 } }).catch(() => undefined);
          } catch { /* 重写失败就保留原回复，不让消息消失 */ }
        }
      }
      // 最后一道身体一致性：面板/提示词已经说了清醒，模型仍可能按上下文演“困”。
      // 只删自己演出来的重度困话，保证私聊和面板不打架。
      if (reply) {
        try {
          const restNow = Number(this.drive.value?.rest ?? 0.5);
          const alertNow = Number(this.circadian(v).alertness ?? 1);
          const guarded = guardFatigueSpeech(reply, restNow, alertNow);
          if (guarded !== reply) {
            await this.store.audit({ at: Date.now(), type: 'config', scope: 'reply', detail: { action: 'fatigue_speech_guard', label: fatigueText(restNow, alertNow) } }).catch(() => undefined);
            reply = guarded;
          }
        } catch { /* 守卫失败不影响发送 */ }
      }
      lastUsage = r.usage ?? null;
      if (safety.selfHarm && reply && !/(120|110|热线|求助|可信任|医院|找人陪)/.test(reply)) {
        reply = `${reply}\n\n如果你现在真的撑不住，先联系身边可信任的人或当地急救（中国 120/110），别一个人扛。`;
        await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: 'chat-selfharm-fallback', scopeId: scope.id } }).catch(() => undefined);
      }
      if (r.usage) {
        try {
          appendFileSync(
            join(this.store.runtimeDir, 'usage.jsonl'),
            JSON.stringify({ at: Date.now(), input: r.usage.input ?? 0, output: r.usage.output ?? 0, maxTokens: outCfg.maxTokens, detail: wantDetail }) + '\n',
            'utf8',
          );
        } catch {
          /* ignore */
        }
      }
      if (r.error) errors.push(`provider:${r.error}`);
    }

    // 8.5 逐句情感：剥掉标签，正文进 reply（写库/展示/平台回发都干净），句子+情绪留给语音出口
    //     唱歌这条不再叠 TTS：本地三段合成要 20~30 秒，而她接下来本来就要发音频。
    if (voiceOn && reply && !wantsSong) {
      const parsed = parseEmotionSegments(reply, labelFromState(this.emotion.label));
      reply = parsed.plain || reply;
      voiceSegments = parsed.segments;
    }

    // 8.6 出站闸：只检查最终要发出去的话。prompt/记忆/用户原文不出站，不能拿来判整轮阻断。
    const out = safeOutbound(reply ?? '');
    if (!out.ok) {
      errors.push('outbound_gate_blocked');
      await this.store.audit({
        at: Date.now(),
        type: 'gate',
        scope: `${scope.type}:${scope.id}`,
        detail: { action: 'outbound_block', stage: 'reply', categories: out.result.categories },
      });
      reply = '这条我先不往外发——里面有不该外发的信息。你换个说法我再答。';
      voiceSegments = [];
      offline = false;
    }

    // 8.55 视频意图（2026-11-28 新增）：私信里说“做个视频/生成短视频”不再被当成闲聊拒掉。
    //     视频很慢（十几分钟、吃满显卡），所以先把回执说出去，再后台生成，做完直接发到这条私信。
    if (
      input.platform &&
      input.text &&
      /(做|生成|拍|来|剪|弄|整)(一)?(个|段|条)?(短)?视频|短视频|视频(发|传)给?我|做个?(小)?动画/.test(input.text) &&
      gate.storage !== 'block'
    ) {
      try {
        const { canUseComfy } = await import('./comfy.ts');
        const perm = canUseComfy(v, { mode: 'video', platform: String(input.platform), sessionId: scope.id, userId: requester, isOwner: Boolean(input.isOwner) });
        const why = String(perm.reason ?? '');
        if (!perm.allowed) {
          reply = /video_disabled/.test(why) ? '视频能力我这边还没打开（设置里 comfy.allowVideo 是关的）。' : `这个场景我不能做视频（${why.split(':')[0]}）。`;
        } else if (input.isOwner !== true) {
          reply = '视频太吃显卡了，这个我只给主人做；想要图的话我可以画。';
        } else {
          const topic = String(input.text)
            .replace(/(给我|帮我|麻烦|你|能不能|可以|做|生成|拍|来|一段|一个|一条|个|短|小|视频|动画|吧|呀|吗|呢|。|，|,)/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120) || String(input.text).slice(0, 120);
          reply = '好，我去拍一小段，大概十几分钟，做好直接发你，不用等在这儿。';
          const uid = String(requester ?? '');
          const platform = String(input.platform);
          void this.autonomousComfy({ video: true, force: true, topic, deliverTo: { platform, uid, name: input.requester_name } })
            .then(async (r) => {
              await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: Boolean(r?.ok), action: 'video_chat_request', topic, uid, file: r?.file ?? '', reason: r?.reason ?? r?.skipped ?? '' } }).catch(() => undefined);
            })
            .catch(() => undefined);
        }
      } catch {
        reply = '视频这条我没接住，等下再试一次。';
      }
    }

    // 8.6 画图意图：用户明确要求画图/生成时走 ComfyUI（权限不通过就明确拒绝，绝不假装画了）
    //     顺序固定：权限 → 内容安全前置拦截 → 选工作流/填参数 → 生成（内部卸主模型）→ 后置审核 → 入库/发回。
    if (!reactDrew && input.platform && input.text && /(给我画|帮我画|画一|画张|画个|画幅|生成(一张|幅|个)?图|文生图|出图|重绘|改图|画成|自拍|你的照片|看看你|你长什么样|露个脸|你的样子)/.test(input.text) && gate.storage !== 'block') {
      try {
        const { canUseComfy, generateComfy } = await import('./comfy.ts');
        const perm = canUseComfy(v, {
          mode: 'image',
          platform: String(input.platform),
          sessionId: scope.id,
          userId: requester,
          isOwner: Boolean(input.isOwner),
        });
        if (!perm.allowed) {
          const why = String(perm.reason ?? '');
          reply = /comfy_disabled|image_disabled|video_disabled/.test(why) ? '我现在还没有开放画图能力哦。' : `这个场景我暂时不能画图（${why}）。`;
        } else {
          const wantImg2Img = Boolean(input.media_path) && /(重绘|改成|改图|画成|换成|变)/.test(String(input.text));
          // 自拍：用她自己的人设+当下状态写提示词，而不是把用户原话直接丢给出图模型
          const selfieAsk = /(自拍|你的照片|看看你|你长什么样|露个脸|发张你的|你的样子)/.test(String(input.text));
          // 自拍要有真实环境：优先用最近刷到的视频/当下正在做的事，而不是一个没有背景的纯人像
          let envHint = '此刻待着的地方，桌上有随手放的水杯和手机';
          try {
            const recentWatch = this.store.memorySince(Date.now() - 6 * 3600_000, 20).find((m) => /^\[刷(?:平台1|平台2)\]/.test(String(m.text)));
            if (this.idleState?.detail) envHint = `此刻正在${this.idleState.label}，周围是${this.idleState.detail}`;
            else if (recentWatch) envHint = `刚刷到视频里的环境气氛：${String(recentWatch.text).replace(/^\[[^\]]+\]/, '').slice(0, 80)}`;
          } catch { /* 读不到环境就退回默认 */ }
          const currentPersona = await this.persona.load().catch(() => null);
          const wantsSelfVisual = selfieAsk || needsPersonaVisual(String(input.text), String(currentPersona?.name ?? ''));
          let identityImage: string | undefined;
          if (wantsSelfVisual) {
            try {
              const avatars = v['persona.avatars'];
              const map = avatars && typeof avatars === 'object' ? (avatars as Record<string, unknown>) : {};
              let preset = '';
              try { preset = String(await (await import('./persona-presets.ts')).appliedPresetId(this)); } catch { preset = ''; }
              const candidate = String((preset ? map[preset] : '') || v['persona.avatarImage'] || '').trim();
              if (candidate && fsExists(candidate)) identityImage = candidate;
            } catch { /* 没参考图就用纯文生图 + 形象文案 */ }
          }
          const selfName = String(kernel.name ?? '她').trim() || '她';
          const lookText = wantsSelfVisual ? (await this.personaLook()).zh : '';
          const rawTopic = String(input.text)
            .replace(/^(帮我|给我)?(画|生成|把)?(一|张|个|幅)?(图|画)?[：:，,]?/, '')
            .replace(/^(把)?(这)?(张)?图?(重绘|改成|画成|换成)(成|为)?/, '')
            .trim() || String(input.text);
          // “你”在这类指令里指的就是角色本人，必须替换成她的名字；否则模型会画成路人。
          const sceneText = rawTopic.replace(/你(?=在|正|刚|现|又|要|想|被|给|和|跟|拍|坐|躺|站|穿|戴|吃|看|玩|笑|跑|走|回|抱|拿|举|蹲|靠|望|听|唱|睡|醒|的)/g, selfName);
          const styleHint = /油画/.test(rawTopic)
            ? '油画风格，厚涂笔触，画布纹理，暖色夕阳'
            : /水彩/.test(rawTopic)
              ? '水彩风格，轻盈晕染，柔和边缘'
              : /赛博|霓虹/.test(rawTopic)
                ? '赛博朋克风格，霓虹反光，高对比'
                : '动漫插画风格，干净线稿，柔和光影';
          const prompt = await (async () => {
            if (!wantsSelfVisual) return rawTopic;
            // 用户给的只是“要求”，不是给 ComfyUI 的提示词：先让主模型按人格、固定外观、
            // 单人约束和风格写成画面描述，再把这段交给出图模型。主模型不可用时才用模板兜底。
            let aiPrompt = '';
            try {
              const aiTopic = [
                `用户要求：${sceneText}`,
                `画面主角必须是${selfName}本人，她是成年女性（二十多岁，成熟五官、成人身材比例），不是儿童、不是幼态化；画面里只有她一个人；不要出现第二个人、人群、路人、复制角色。`,
                selfieAsk
                  ? '手机前置摄像头自拍视角，近距离半身，真实生活背景，柔和自然光，轻微生活感。'
                  : `风格要求：${styleHint}。`,
              ].join(' ');
              const ai = await this.aiImagePrompt(aiTopic, [], { mood: moodWords(Number(this.emotion.fast.p ?? 0), Number(this.emotion.fast.a ?? 0)) });
              if (ai && ai.length >= 20) aiPrompt = ai;
            } catch { /* 主模型不可用：走下面的模板兜底，不放弃这次出图 */ }
            if (selfieAsk) {
              return [
                `【单人画面】只有${selfName}一个人，禁止出现第二个人、人群、路人、复制角色。`,
                aiPrompt || `${selfName}，${lookText}，手机前置摄像头自拍，近距离半身，真实生活背景，柔和自然光，轻微不完美的生活感`,
                `形象：${lookText}`,
                `当前情绪：${moodWords(Number(this.emotion.fast.p ?? 0), Number(this.emotion.fast.a ?? 0))}`,
                `环境：${envHint}`,
                '【年龄与比例】成年女性，二十多岁，成熟五官与成人身材比例；不是儿童、不是萝莉、不是幼态大头。',
                '【角色锁定】脸型、发型、发色、服装、体型等所有可见特征必须与参考图和当前人格设定一致，不许换成别人。',
              ].join('\n');
            }
            return [
              `【单人画面】画面里只有${selfName}一个人，禁止出现第二个人、人群、路人、复制角色。`,
              aiPrompt || `画面主角：${selfName}，${lookText}；场景与动作：${sceneText}`,
              `风格：${styleHint}`,
              '【年龄与比例】成年女性，二十多岁，成熟五官与成人身材比例；不是儿童、不是萝莉、不是幼态大头。',
              '【角色锁定】脸型、发型、发色、服装、体型等所有可见特征必须与参考图和当前人格设定一致，不许换成别人。',
            ].join('\n');
          })();
          // ① 内容安全前置拦截（核心规则写死在 contentguard，运行中的 Agent 改不掉）
          let guard: { level: string; categories?: string[]; message?: string; suggestion?: string } = { level: 'pass' };
          let negDefault = 'nsfw, nude, naked, sexual, explicit, child, kid, loli, gore, blood, violence, weapon, watermark, lowres, bad anatomy';
          try {
            const cg = await import('./contentguard.ts');
            guard = cg.checkText(prompt, { scene: 'draw', grayThreshold: Number(v['safety.grayThreshold'] ?? 0.35) });
            negDefault = cg.defaultNegativePrompt();
          } catch {
            /* 安全模块不可用：不阻断出图，但记录异常 */
            errors.push('safety:module_unavailable');
          }
          const safetyOn = v['safety.enabled'] !== false && v['safety.preCheck'] !== false;
          if (safetyOn && guard.level === 'block') {
            reply = guard.message || '这个我不能画。';
            await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: 'pre-block', categories: guard.categories ?? [], scene: 'chat' } }).catch(() => undefined);
            errors.push('safety:pre-block');
          } else if (safetyOn && guard.level === 'gray') {
            reply = `${guard.message || '这个有点擦边，我不太想画。'}${guard.suggestion ? `\n可以改成：${guard.suggestion}` : ''}`;
            await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: 'pre-gray', categories: guard.categories ?? [], scene: 'chat' } }).catch(() => undefined);
            errors.push('safety:pre-gray');
          } else {
            // ② 生成（参数全部来自设置；内部会先卸主模型再提交，失败也 finally 恢复）
            const gen = await this.withLongTask(wantImg2Img ? 'draw' : 'draw', () => generateComfy(this, {
              prompt,
              negative: ((String(v['comfy.defaultNegative'] ?? '').trim() || negDefault) +
                (wantsSelfVisual ? ', different person, different face, extra character, duplicate character, crowd, group of people, multiple people, blonde hair, white hair, silver hair, wrong hair color, loli, toddler, minor, chibi, childlike proportions, child' : '')),
              mode: wantImg2Img ? 'img2img' : 'text2img',
              width: Number(v['comfy.defaultWidth'] ?? 1024),
              height: Number(v['comfy.defaultHeight'] ?? 1024),
              steps: Number(v['comfy.defaultSteps'] ?? 20),
              cfg: Number(v['comfy.defaultCfg'] ?? 7),
              sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
              denoise: wantImg2Img ? Number(v['comfy.defaultDenoise'] ?? 0.6) : undefined,
              imagePath: wantImg2Img ? input.media_path : undefined,
              identityImage: !wantImg2Img ? identityImage : undefined,
              platform: String(input.platform),
              sessionId: scope.id,
              userId: requester,
              isOwner: Boolean(input.isOwner),
              jobTag: 'chat',
            } as never));
            void this.maybePurgeGallery().catch(() => undefined);
            if (!gen.ok || !gen.files?.length) {
              reply = `我试着画了一下，但没成功（${gen.reason ?? 'ComfyUI 没连上或工作流报错'}）。`;
              errors.push(`comfy:${gen.reason ?? 'failed'}`);
            } else {
              // ③ 后置视觉审核：违规 → 不入库、不发送、删临时图
              let post: { level: string; categories?: string[] } = { level: 'pass' };
              try {
                if (v['safety.enabled'] !== false && v['safety.postCheck'] !== false) {
                  const cg2 = await import('./contentguard.ts');
                  post = await cg2.reviewImage(this, gen.files[0], { scene: 'draw' });
                }
              } catch {
                post = { level: 'pass' };
              }
              if (post.level === 'block') {
                try {
                  const { unlink } = await import('node:fs/promises');
                  for (const f of gen.files) await unlink(f).catch(() => undefined);
                } catch {
                  /* ignore */
                }
                reply = '这张图生成出来的内容没过安全审核，我已经删掉了。换个描述我再试。';
                await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: 'post-block', categories: post.categories ?? [], scene: 'chat' } }).catch(() => undefined);
                errors.push('safety:post-block');
              } else {
                const meta = gen as unknown as Record<string, unknown>;
                let sent = { ok: false, supported: false, error: 'not_tried' } as { ok: boolean; supported?: boolean; error?: string };
                if (v['comfy.autoSendBack'] !== false) {
                  try {
                    sent = await this.sendReplySticker(
                      { uid: requester, scope: scope.type === 'group' ? 'group' : 'private', groupId: scope.type === 'group' ? scope.id : null },
                      String(input.platform),
                      { id: String(meta.galleryId ?? 'comfy'), ref: String(gen.files[0]), tags: ['AI绘画'], platform: 'comfy' } as never,
                    );
                  } catch (e) {
                    sent = { ok: false, supported: false, error: e instanceof Error ? e.message : String(e) };
                  }
                }
                const fam = String(meta.family ?? meta.modelFamily ?? '?');
                const seed = String(meta.seed ?? '?');
                const wf = String(meta.workflowName ?? '默认工作流');
                const secs = Math.round((Number(gen.ms) || 0) / 1000);
                reply = sent.ok
                  ? `${String(reply ?? '').trim()}\n\n（画好了：${wf} · ${fam} · seed ${seed} · ${secs}s）`.trim()
                  : `图已生成（${wf} · ${fam} · seed ${seed} · ${secs}s），但这台机器上${input.platform === 'platform3' ? '平台3' : String(input.platform)}现在发不出图（${sent.error || '平台不支持发图'}），已存进图库。`;
                errors.push(`comfy:ok:${fam}:${sent.ok ? 'sent' : 'saved'}`);
              }
            }
          }
        }
      } catch (e) {
        errors.push(`comfy:${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 8.7 要表情 / 要图：先查本地库，本地没有才在线搜（隐私闸 + 去重 + 按需入库）；
    //     两条路都不行就明说「没有」，不硬凑、不编造。
    const inboundWasSticker = /^\s*\[(对方发来)?(一个|一张)?(平台1收藏)?(表情|表情包|动画表情)\]/.test(String(input.text ?? '').trim());
    // 2026-11-19 修复误触发：以前只要句子里出现「表情/表情包」就当索要，
    // 对方说「关注能发表情包」也会去翻表情库（还回了条 im_friend_not_found）。现在要真有「要/发/给」的意图。
    const asksSticker = (() => {
      const t = String(input.text ?? '');
      if (!/(表情包?|动图|gif|梗图)/i.test(t)) return false;
      // 只是在描述能力/规则（「能发」「可以发」「支持发」「关注就能发」）→ 不是索要
      if (/(能发|可以发|会发|支持发|能不能发|关注.{0,6}表情|表情.{0,4}(能|可以|支持))/.test(t)) return false;
      return /(来个|来一张|来张|发个|发一张|发张|整一个|弄一个|给我|帮我|发点|来点|求个|求一张)/.test(t) || /^表情包?/.test(t.trim());
    })();
    if (input.platform && input.text && gate.storage !== 'block' && !inboundWasSticker && asksSticker) {
      try {
        const { emotionFromText, } = await import('./stickers.ts');
        const { pickStickerForRequest } = await import('./stickersearch.ts');
        const emo = emotionFromText(input.text).tag ?? undefined;
        const picked = await pickStickerForRequest(this, input.text, { emotion: emo });
        if (!picked || picked.from === 'none') {
          reply = `我本地表情库里没有合适的，在线也没搜到（${(picked && picked.reason) || 'no_results'}），这次就不硬凑了。`;
        } else {
          const st = picked.sticker as { id?: string; ref?: string; tags?: string[]; title?: string } | undefined;
          const fromLocal = picked.from === 'local';
          let sent: { ok: boolean; supported?: boolean; error?: string } = { ok: false, supported: false };
          if (st && st.ref) {
            // 只有真支持发图的平台才尝试直发（现在只有 平台3 经过真机验证）
            try {
              sent = await this.sendReplySticker(
                { uid: requester, scope: scope.type === 'group' ? 'group' : 'private', groupId: scope.type === 'group' ? scope.id : null },
                String(input.platform),
                st as never,
              );
            } catch (e) {
              sent = { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const src = fromLocal ? '本地表情库' : `在线搜的${picked.result?.provider ? '（' + picked.result.provider + '）' : ''}，已入库`;
          const title = st && st.title ? `「${st.title}」` : '';
          reply = sent.ok
            ? String(reply ?? '').trim()
            : `找到了${title}（${src}），但这台机器上${input.platform === 'platform3' ? '平台3' : String(input.platform)}现在发不出图（${sent.error || (sent.supported === false ? '平台不支持发图' : '发送失败')}），先记在表情库里了。`;
          errors.push(`sticker-request:${fromLocal ? 'local' : 'online'}:${sent.ok ? 'sent' : 'not-sent'}`);
        }
      } catch (e) {
        errors.push(`sticker-request:${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 8.7b 对方发来表情 → 顺手回一个「应景的」（按情绪标签挑库里的），
    //      文字回复照常保留，不覆盖、不顶替。2026-11-28：原来这里被 `!inboundWasSticker`
    //      直接排除，所以主人发表情包永远只收到一句话，一个表情都不回。
    // 2026-12-01：平台1私聊不能在 pipeline 里直接 sendReplySticker——
    //   那里的 target.uid 是 scope.id（会话短 id），不是发送者 uid；原生表情/图片会被发错会话。
    //   改成先登记 inboundStickerBack，交给 platform1im.handleImEvent 用 replyImage 按原会话发。
    let inboundStickerBack: { ref: string; stickerId: string; emotion: string } | null = null;
    if (input.platform && inboundWasSticker && gate.storage !== 'block') {
      // 纯表情（没有附带一句人话）按“来往”处理：对方发一张，必须回一张。
      // 表情+文字仍按配置概率，避免每句话都强行甩图。
      const stickerOnly = (() => {
        const rest = String(input.text ?? '')
          .replace(/\[表情内容[:：][^\]]*\]/g, '')
          .replace(/\[(?:对方发来)?(?:一个|一张)?(?:平台1收藏)?(?:表情包?|动画表情)\]/g, '')
          .trim();
        return inboundWasSticker && rest.length === 0;
      })();
      const prob = stickerOnly ? 1 : Math.max(0, Math.min(1, Number(v['sticker.autoReplyProb'] ?? 0.6)));
      if (Math.random() < prob) {
        try {
          const { emotionFromText } = await import('./stickers.ts');
          const { pickStickerForRequest } = await import('./stickersearch.ts');
          const hint = /\[表情内容[:：]\s*([^\]]{2,80})\]/.exec(String(input.text ?? ''))?.[1] ?? '';
          const emo = emotionFromText(hint || String(this.emotion.label ?? '平静')).tag ?? undefined;
          const picked = await pickStickerForRequest(this, hint || `跟${String(this.emotion.label ?? '平静')}有关的表情`, { emotion: emo, preferPlatform: String(input.platform) });
          let st = picked?.sticker as { id?: string; ref?: string } | undefined;
          // 情绪强匹配没命中时，纯表情往来退一步从本平台/内置库里挑一张；
          // 只在这条确实是“对方只发了表情”时兜底，不把带文字的消息变成甩图。
          if (stickerOnly && (!picked || picked.from === 'none' || !st?.ref)) {
            const list = (await this.store.loadStickers()) as Array<{ id?: string; ref?: string; platform?: string; last_used_at?: number }>;
            const pool = list.filter((s) => s.ref && (s.platform === input.platform || s.platform === 'builtin'));
            pool.sort((a, b) => Number(a.last_used_at ?? 0) - Number(b.last_used_at ?? 0));
            st = pool[0];
          }
          if (st?.ref) {
            // 平台1私聊：只登记，交给适配层按「入站会话」发；群聊不在这里发（否则会用发送者 uid 误发私聊）。
            if (input.platform === 'platform1') {
              if (scope.type !== 'group') {
                inboundStickerBack = { ref: String(st.ref), stickerId: String(st.id ?? ''), emotion: String(emo ?? '普通') };
              }
            } else {
              const sent = await this.sendReplySticker(
                { uid: requester, scope: scope.type === 'group' ? 'group' : 'private', groupId: scope.type === 'group' ? scope.id : null },
                String(input.platform),
                st as never,
              );
              if (!sent.ok) errors.push(`sticker-back:${sent.error ?? 'not-sent'}`);
            }
          } else if (stickerOnly) {
            errors.push('sticker-back:no_sticker_in_library');
          }
        } catch (e) {
          errors.push(`sticker-back:${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }

    // 9. 记忆写入（派生层）：被闸拦下的不写；低价值不写；近似重复不写
    let written = 0;
    let skipped = 0;
    let merged = 0;
    const writtenIds: string[] = [];
    const mergedIds: string[] = [];
    // 2026-11-28 性能：这一步以前每轮都同步调一次模型抽事实（本地 27B 实测 ~21 秒），
    // 就是「聊一句也要等」的主要来源。改法：短句（<20 字，且不是寒暄/问句）用本地规则直接
    // 记一条，不调模型；长句抽取超时从 90 秒压到 15 秒，抽不出进待办由后台补。
    // 注意：短句不能「直接跳过」——「我喜欢深蓝色」这类 12 字的事实会就此丢掉（dedup-check 回归）。
    const shortText = gate.redacted.replace(/\s/g, '').trim();
    const ruleShort =
      shortText.length >= 6 &&
      shortText.length < 20 &&
      !/[？?]/.test(shortText) &&
      !/(在吗|在么|你好|哈+|嗯|哦|早|晚安|困了|好累|吃了没)/.test(shortText);
    if (gate.storage !== 'block' && !ephemeral && !venting && !shouldSkipDerivedMemory(hostility.level)) {
      // P0：入库必须走主模型原子事实抽取；模型不可用/输出非法 → 本轮不写，绝不用标点切句糊弄
      const { extractAtomicFacts } = await import('./factextract.ts');
      const tq = await import('./extractqueue.ts');
      const extractCfg = {
        baseUrl: activeP.baseUrl,
        model: activeP.model,
        apiKey: (await this.settings.load()).secrets['provider.apiKey'] || undefined,
        timeoutMs: Math.min(15_000, Math.round(num(v['timing.llmTimeoutSec'], num(v['provider.timeoutMs'], 90000) / 1000) * 1000)),
      };
      let ex = ruleShort
        ? { ok: true, facts: [{ text: shortText.slice(0, 60), kind: 'fact' as never, subject: isOwner ? 'owner' : 'other', location: false, tags: [] as string[] }] }
        : await extractAtomicFacts(extractCfg, gate.redacted);
      let extractSource = ruleShort ? 'rule_short' : 'model';
      // 本地模型卡死/超时：先尝试重载再抽一次（可配置 provider.reloadCommand，缺省 lms load）
      if (!ex.ok) {
        const reload = await tq.tryReloadLocalModel(activeP.baseUrl, activeP.model, String(v['provider.reloadCommand'] ?? ''));
        if (reload.ok) {
          ex = await extractAtomicFacts(extractCfg, gate.redacted);
          extractSource = ex.ok ? 'model_after_reload' : extractSource;
        }
        await this.store.audit({ at: Date.now(), type: 'memory', scope: 'extract', detail: { action: 'model_failed', error: ex.error ?? '', reload: reload.detail } }).catch(() => undefined);
      }
      // 主体归属：创建者说的话才可能"关于创建者"；**非创建者**说的事必须挂在他自己的 uid 上。
      // 旧逻辑把非创建者的兜底事实一律写成 subject='owner'，等于"别人说的话变成关于你的事"
      // （既是归属错误，也是跨人记忆污染）。
      let facts = ex.ok
        ? ex.facts.map((f) => ({ text: f.text, kind: f.kind, subject: isOwner ? (f.subject === 'other' ? subject : 'owner') : subject, location: f.location, tags: f.tags ?? [] }))
        : [];
      // 模型彻底失败：本轮**不写**（兑现上面 P0 注释的契约），原话进待办，等模型恢复后由
      // drainExtractQueue 重新提炼再入库。2026-11-18 修复：旧代码一边写“绝不用标点切句糊弄”，
      // 一边 ruleFallbackFacts 把半句话当事实永久落库。
      if (!ex.ok) {
        try {
          tq.enqueuePending(this.store.runtimeDir, {
            at: Date.now(),
            text: gate.redacted,
            scopeType: scope.type,
            scopeId: scope.id,
            subjectId: subject,
            sessionId,
            fallbackIds: [],
          });
        } catch { /* 队列写失败不影响回复 */ }
        await this.store.audit({ at: Date.now(), type: 'memory', scope: 'extract', detail: { action: 'extract_deferred', error: ex.error ?? '' } }).catch(() => undefined);
      }
      // 写入前去重：同义说法压成同一个「规范键」直接合并；字面 cosine/Jaccard ≥0.92 也合并
      // 候选只取「FTS 命中 + 近期 + 当前作用域/主体」，不整库载入（库再大也是常数级）
      const mem = this.store.memoryCandidatesForTurn(gate.redacted, {
        scopeType: scope.type,
        scopeId: scope.id,
        subject,
      });
      const dedupOn = v['memory.dedup.enabled'] !== false;
      const secretsForCanon = (await this.settings.load()).secrets;
      const org = organizerConfig(v, secretsForCanon);
      const canonModel = String(v['memory.dedup.canonModel'] ?? '') || (org.enabled ? org.model : '') || String(v['retrieval.rerank.model'] ?? '');
      const canonBase = (org.enabled ? org.baseUrl : '') || String(v['retrieval.rerank.baseUrl'] ?? '') || activeP.baseUrl;
      let canonKeyFor = async (text: string): Promise<string> => text; // 默认：不压（去重关闭时）
      if (dedupOn) {
        let canonApiKey = org.apiKey || secretsForCanon['provider.apiKey'];
        if (!org.apiKey) {
          try {
            const map = JSON.parse(secretsForCanon['providers.keys'] ?? '{}') as Record<string, string>;
            canonApiKey = map[activeP.id] || canonApiKey;
          } catch {
            /* ignore */
          }
        }
        canonKeyFor = async (text: string) => (await canonKey(text, { model: canonModel, baseUrl: canonModel ? canonBase : '', apiKey: canonApiKey, timeoutMs: 4000 })).key;
      }
      let dirty = false;
      let canonUsed = 0;
      // 「挂心事」：把这一轮里"没结果"的句子记下来（谁没回我、什么憋着、什么拖着没办完），
      // 供第二天她突然想起来吐槽。规则抽取，零模型调用（见 core/pending.ts）。
      try {
        const { recordPending } = await import('./pending.ts');
        recordPending(this.store.runtimeDir, facts.map((f) => String(f.text ?? '')).join('\n'));
      } catch { /* 记不进去不影响记忆主流程 */ }
      // 规范键并发预取：以前逐条 await，4s 超时 × N 条在慢端点下光这一步就十几秒
      const canonKeys = dedupOn ? await Promise.all(facts.map((f) => canonKeyFor(f.text).catch(() => f.text))) : [];
      for (const [fi, f] of facts.entries()) {
        const factCanon = canonKeys[fi] ?? f.text;
        // 同规范键的已有条目 → 合并
        const same = dedupOn
          ? mem.find((m) => !m.cold && !m.superseded_by && m.kind === f.kind && sameCanon(factCanon, m.canon ?? fallbackCanon(m.text)))
          : undefined;
        const lexical = bestMatch(f.text, mem);
        const hit = same ?? (lexical && (lexical.cos >= 0.92 || lexical.jac >= 0.92) ? lexical.item : null);
        if (hit) {
          hit.evidence_count = Math.max(1, Number(hit.evidence_count ?? 1)) + 1;
          hit.last_seen_at = Date.now();
          if (!hit.canon && dedupOn) hit.canon = factCanon;
          if (sourceRef && !hit.source_refs.includes(sourceRef)) hit.source_refs.push(sourceRef);
          const wBase = isOwner ? num(v['memory.wBaseOwner'], 4) : num(v['memory.wBaseOther'], 1.5);
          if (hit.w0 < wBase) hit.w0 = wBase;
          // 被反复证实/复述的记忆更「承重」：importance 从互动里长，而不是只由 kind 写死
          hit.load_bearing = Math.min(3, Math.max(Number(hit.load_bearing ?? 1), Number(hit.load_bearing ?? 1) + 0.05));
          merged++;
          mergedIds.push(hit.id);
          this.store.putMemory(hit);
          continue;
        }
        const s = 1 - (lexical?.jac ?? 0);
        const wBase = isOwner ? num(v['memory.wBaseOwner'], 4) : num(v['memory.wBaseOther'], 1.5);
        const loadBearing = loadBearingOf(f.kind);
        const item = await this.store.addMemory({
          text: f.text,
          kind: f.kind,
          // 入库即打标：模型抽事实时顺手给的 2-5 个短标签，跟着记忆一起存、一起进冷备。
          tags: f.tags ?? [],
          scope_type: scope.type,
          scope_id: scope.id,
          branchScope: boundScope || undefined,
          visibility: isOwner ? 'owner_only' : 'scope',
          // subject 是真实主体 uid（私聊=对方，owner=owner）；f.subject 只是 owner/other 的语义标注，
          // 绝不能直接落库，否则陌生人的记忆会被挂到 owner 或 other 上，跨会话召回永远匹配不到。
          subject_id: subject,
          subject_name: input.requester_name ?? null,
          // 记忆分层：关系/情绪/事件绑人格；事实（fact/preference/constraint/commitment）默认全局共享。
          // 人格页打开「深度绑定」后，连事实也绑人格。
          persona_id: memoryBind || ['relationship', 'event', 'perception', 'media'].includes(f.kind) ? personaId || null : null,
          source_refs: sourceRef ? [sourceRef] : [],
          mention_time: Date.now(),
          event_time: (() => {
            const p = parseRelativeTime(normalized.query);
            return p ? ([p.start, p.end] as [number, number]) : normalized.eventTime;
          })(),
          valid_range: null,
          w0: wBase * (1 + s),
          load_bearing: loadBearing,
          // 陌生人的闲聊比熟人/自己的事淡得快（10 天 vs 45 天）；核心关系仍由 load_bearing 托底。
          ...(scope.type === 'private' && !isOwner ? { half_life_days: 10, decay_class: 'chat_stranger' } : {}),
          flash: sig.arousal >= num(v['memory.flashArousal'], 0.65),
          emotion: sig as EmotionTag,
          location: f.location,
          evidence_count: 1,
          recall_count: 0,
          last_seen_at: Date.now(),
          canon: dedupOn ? factCanon : undefined,
        });
        mem.push(item);
        written++;
        writtenIds.push(item.id);
        dirty = true;
        canonUsed++;
      }
      // 待办已在上面的 !ex.ok 分支入队（本轮不再落任何兜底事实）

      // 短确认（如「就是深蓝」「对，深蓝」）不产生新事实，但它是同一件事的第 N 次证据
      if (dedupOn && facts.length === 0 && input.text.trim().length <= 10) {
        const utt = normalizeValue(input.text);
        const recent = [...mem]
          .filter((m) => !m.cold && !m.superseded_by && Date.now() - m.mention_time < 30 * 60_000 && (m.canon ?? fallbackCanon(m.text)))
          .sort((a, b) => b.mention_time - a.mention_time)
          .slice(0, 6);
        const hit = recent.find((m) => {
          const key = m.canon ?? fallbackCanon(m.text);
          const val = normalizeValue(key.split('=')[1] ?? '');
          return val.length >= 2 && utt.includes(val);
        });
        if (hit) {
          hit.evidence_count = Math.max(1, Number(hit.evidence_count ?? 1)) + 1;
          hit.last_seen_at = Date.now();
          merged++;
          mergedIds.push(hit.id);
          this.store.putMemory(hit);
        }
      }
    }

    // 9.8 敌意兜底：模型离线，或者回了「对不起/我理解你/别生气」这种客服腔时，
    //     换成符合当前人格的反击句（可以生气、可以不接，但不辱骂、不纠缠）。
    if (hostility.hostile) {
      const soft = !String(reply ?? '').trim() || offline || /^(对不起|抱歉|我理解|别生气|消消气|很遗憾|我明白你的感受)/.test(String(reply ?? '').trim());
      if (soft) {
        try {
          const agH = await readAgencyContext(this);
          reply = personaCounterattackLine(agH, hostility.level === 'strong' ? 'strong' : 'mild');
        } catch {
          reply = hostility.level === 'strong' ? '你这话越界了，我不接。' : '别这样说话。';
        }
      }
    }

    // 9.9 表情决策（P4）：回复文本先判情绪 → 素材库同情绪匹配 + 人设偏好；匹配不到就不发（不临时生成）
    const notice = gate.turn === 'allow_with_notice' && String(v['privacy.blockNotice']) !== 'silent' ? gate.notice : null;
    let stickerInfo: TurnResult['sticker'] = null;
    let pickedSticker: Sticker | null = null;
    let pickedTarget: { uid: string; scope?: 'private' | 'group'; groupId?: string | null } | null = null;
    // 对方发图片/表情包时先按内容回话，不随机甩一张表情/图片顶掉回答
    const inboundWasImage = Boolean(input.media_path) || /\[对方发来一张图片\]|\[画面内容：/.test(String(input.text ?? ''));
    const inboundWasMedia = inboundWasImage || inboundWasSticker;
    if (input.platform && scope.type !== 'owner' && !notice && !inboundWasMedia) {
      try {
        const plan = await this.decideReplySticker({
          platform: String(input.platform),
          replyText: reply,
          contextText: gate.redacted,
          scope: scope.type,
        });
        if (plan) {
          stickerInfo = {
            emotion: plan.emotion,
            emojiOnly: Boolean(plan.sticker) && plan.emojiOnly,
            stickerId: plan.sticker?.id ?? '',
            ref: plan.sticker?.ref ?? '',
            tags: plan.sticker?.tags ?? [],
            score: plan.score,
            breakdown: plan.breakdown,
            why: plan.why,
            delivered: null,
          };
          // 轮内直接发图的平台（平台3：对接协议 图片消息段，已经真机验证）；
          // 适配器发图的平台（平台1：platform1-im 的 sendMessage/segment.image），由 platform1im.handleImEvent 发，
          // 这里只把决策结果带给它——避免在引擎里跨通道调用客户端。
          if (!AUTO_SEND_IMAGE_PLATFORMS.has(String(input.platform)) && !ADAPTER_IMAGE_PLATFORMS.has(String(input.platform))) {
            stickerInfo.emojiOnly = false;
            stickerInfo.delivered = { ok: false, supported: false, error: 'platform_image_not_supported' };
            pickedSticker = null;
          } else {
            pickedSticker = (plan.sticker as Sticker | null) ?? null;
            const target = (): { uid: string; scope?: 'private' | 'group'; groupId?: string | null } => ({
              uid: scope.type === 'group' ? requester : scope.id,
              scope: scope.type === 'group' ? 'group' : 'private',
              groupId: scope.type === 'group' ? scope.id : null,
            });
            if (stickerInfo.emojiOnly) {
              // 纯表情回复：正文清空，只发这一张图（平台3 轮内实发；平台1交给适配器发）
              reply = '';
              if (pickedSticker && AUTO_SEND_IMAGE_PLATFORMS.has(String(input.platform))) {
                stickerInfo.delivered = await this.sendReplySticker(target(), String(input.platform), pickedSticker);
              }
            } else if (pickedSticker && AUTO_SEND_IMAGE_PLATFORMS.has(String(input.platform))) {
              // 带图回复：正文由适配层立刻发，图在下面滞后 700ms 发（顺序：文字 → 图）
              pickedTarget = target();
            }
          }
        }
      } catch (e) {
        errors.push(`sticker:${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // 对方发来表情时挑好的「回包」：平台1私聊由适配层在文字之后按原会话发。
    if (inboundStickerBack && !stickerInfo) {
      stickerInfo = {
        emotion: inboundStickerBack.emotion,
        emojiOnly: false,
        stickerId: inboundStickerBack.stickerId,
        ref: inboundStickerBack.ref,
        tags: ['sticker-back'],
        score: 0,
        breakdown: null,
        why: 'sticker_back',
        delivered: null,
      };
    }

    // 9.95 自我叙事落库：把她真正说出口的话（承诺/自我表露/情绪）记成 subject='self'。
    //    - 只在真正要发出去的文本上抽（纯表情回复已被清空，不记）
    //    - 敌意轮不记（冲突中的狠话不该沉淀成"我是这样的人"）
    //    - 离线兜底句不记（那不是她说的）
    let selfMemoryIds: string[] = [];
    if (!hostility.hostile && !ephemeral && !offline && gate.storage !== 'block' && String(reply ?? '').trim()) {
      try {
        selfMemoryIds = await recordSelfMemories(this, reply, {
          scope_type: scope.type,
          scope_id: scope.id,
          personaId,
        });
      } catch {
        /* 自我叙事写失败不影响本轮 */
      }
    }

    // 10. 归档回复（纯表情时记一个标记，不写空的 assistant 行）
    let archived: { seq?: number; at: number; file?: string } | undefined;
    const archiveReply = stickerInfo?.emojiOnly ? '[表情]' : reply;
    // 记下这句回复：下次生成前会喂回提示词，避免反复用同一句口头禅
    if (reply && !stickerInfo?.emojiOnly) await this.rememberUtterance(reply, sessionId).catch(() => undefined);
    // 够了熟悉度才给专属称呼（异步，不拖慢这轮回复）
    // 群聊不推进任何成员的人物关系/专属称呼：这些只属于私聊/陌生人会话。
    if (scope.type !== 'group') {
      void this.maybeGrantAddress(input).catch(() => undefined);
      void this.maybeAssessRelationship(input).catch(() => undefined);
    }
    if (gate.storage !== 'block' && !ephemeral) {
      // 回复也必须过隐私闸：模型经常把用户刚贴过的密钥/PII 原样复述出来。
      // 之前这里写死 gated:'allow'，等于「用户消息打码、助手回复明文入库」，闸形同虚设。
      const replyGate = safeInspect(String(archiveReply ?? ''), `${scope.type}:${scope.id}`);
      const replyText = replyGate.storage === 'block' ? '[已隐去]' : String(replyGate.redacted ?? archiveReply ?? '');
      const replyGated = replyGate.storage === 'block'
        ? 'blocked'
        : (gate.storage === 'redact' || replyGate.storage === 'redact' ? 'redact' : 'allow');
      await this.store.appendArchive({
        at: Date.now(),
        role: 'assistant',
        text: replyText.slice(0, 2000),
        gated: replyGated,
        scope_type: scope.type,
        scope_id: scope.id,
        branchScope: boundScope || undefined,
        subject_id: subject,
        subject_name: input.requester_name ?? null,
        session_id: sessionId,
        // 敌意轮的反击也打标：之后从归档派生记忆时一眼能认出「这一轮是冲突」，
        // 不会把当时的狠话当成日常语气复读出去。
        ...(hostility.hostile ? { hostility: hostility.level } : {}),
      }).then((rec) => {
        const r = rec as { seq?: number; at?: number; file?: string } | undefined;
        archived = { seq: Number(r?.seq ?? 0) || undefined, at: Number(r?.at ?? Date.now()), file: r?.file };
      });
    }

    // 10.5 感知条目（每轮实时写）+ 写入日志（每轮必留，成功失败都有）
    // 群聊不写人物感知：群里的插嘴/闲聊不能累积成某个成员的人物侧写；群卡自己记群维度。
    try {
      if (scope.type !== 'group') {
        const book = new PersonBook(this.store.memoryRoot);
        await book.addPerception({
          platform: String(input.platform ?? 'console'),
          speakerUid: requester,
          speakerName: input.requester_name ?? requester,
          aboutUid: subject,
          statement: gate.redacted.slice(0, 240),
          confidence: isOwner ? 0.9 : 0.6,
          independenceGroup: `${sessionId}:${new Date().toISOString().slice(0, 10)}`,
          l0: sourceRef,
        });
      }
    } catch {
      /* 感知条目失败不影响对话 */
    }
    try {
      const row = {
        at: Date.now(),
        platform: String(input.platform ?? 'console'),
        requester,
        requesterName: input.requester_name ?? '',
        scope: `${scope.type}:${scope.id}`,
        gate: gate.storage,
        layer: 'L1',
        written,
        merged,
        items: writtenIds,
        mergedInto: mergedIds,
        card: personCardId,
        identity: identityLabel,
        statement: gate.redacted.slice(0, 120),
      };
      appendFileSync(join(this.store.runtimeDir, 'write-log.jsonl'), JSON.stringify(row) + '\n', 'utf8');
    } catch {
      /* 日志失败不影响对话 */
    }

    await this.persistState();

    const finalReply = notice ? `${reply}\n\n（${notice}）` : reply;

    // 10.7 承诺：外人让她带话/找人，她明确答应了才落一条，主动 tick 到点真去说；拒绝或含糊不落。
    if (!isOwner && !ephemeral && gate.storage !== 'block' && finalReply) {
      try {
        const intent = detectRelayIntent(String(gate.redacted || input.text || ''));
        if (intent && replyAgrees(finalReply) && !replyRefuses(finalReply)) {
          const target = await this.ownerRelayTarget();
          if (target) {
            addRelay(this.store.runtimeDir, {
              dueAt: Date.now() + (5 + Math.random() * 10) * 60_000,
              fromUid: requester,
              fromPlatform: String(input.platform ?? 'console'),
              fromName: input.requester_name,
              targetUid: target.uid,
              targetPlatform: target.platform,
              targetName: target.name,
              kind: intent.kind,
              ask: intent.ask,
            });
          }
        }
      } catch {
        /* 承诺记录失败不影响本轮 */
      }
    }

    // 表情投递（文字 → 图，滞后 700ms）：平台不支持时 sendReplySticker 会如实返回 supported=false
    if (pickedTarget && pickedSticker) {
      const target = pickedTarget;
      const sticker = pickedSticker;
      const platform = String(input.platform);
      const timer = setTimeout(() => {
        void this.sendReplySticker(target, platform, sticker).catch(() => undefined);
      }, 700);
      (timer as unknown as { unref?: () => void }).unref?.();
    }

    return {
      reply: finalReply,
      offline,
      suppressed,
      suppressReason: suppressReason || undefined,
      gate: {
        storage: gate.storage,
        turn: gate.turn,
        categories: gate.categories,
        notice,
        elapsedMs: Math.round(gate.elapsedMs * 100) / 100,
      },
      retrieval: { gate: ret.gate, confidence: ret.confidence, picked: ret.items.length, trace: ret.trace, refused: ret.refused },
      memory: { written, merged, skippedDuplicates: skipped, items: writtenIds, mergedInto: mergedIds, self: selfMemoryIds },
      presence: { mode: presence.mode, reason: presence.reason, delayMs: presence.delayMs, maxChars: presence.maxChars, at: presence.at },
      fold: foldInfo ? { folded: foldInfo.folded, foldedMessages: foldInfo.foldedMessages, keptMessages: foldInfo.keptMessages } : null,
      prompt: {
        estTokens: compiled.estTokens,
        budget,
        trimmed,
        stable: compiled.stable,
        context: compiled.context,
        volatile: compiled.volatile,
        track: trackStrategy,
        sections,
      },
      state: { emotion: this.emotion, drive: this.drive, fatigue: fatigueStage(this.drive.value.rest) },
      voice: { enabled: voiceOn, segments: voiceSegments },
      sticker: stickerInfo,
      errors,
      latencyMs: Math.round(performance.now() - t0),
      archive: archived,
    };
  }

  /** 会话登记：首次出现时建一条 meta（标题取首条用户消息），之后只更新 updated_at */
  private async ensureSession(
    sessionId: string,
    scopeType: ScopeType,
    scopeId: string,
    platform: string | undefined,
    firstText: string,
  ): Promise<void> {
    const list = await this.store.loadSessions();
    const i = list.findIndex((s) => s.id === sessionId);
    const now = Date.now();
    if (i >= 0) {
      list[i] = { ...list[i], updated_at: now };
    } else {
      const meta: SessionMeta = {
        id: sessionId,
        title: firstText.slice(0, 24) || sessionId,
        scope_type: scopeType,
        scope_id: scopeId,
        platform: platform ?? 'console',
        created_at: now,
        updated_at: now,
        deleted_at: null,
        message_count: 0,
      };
      list.push(meta);
    }
    await this.store.saveSessions(list);
  }

  /** 会话列表（带消息数；已删会话仍列出，标 deleted_at） */
  async listSessions(): Promise<Array<SessionMeta & { messages: number }>> {
    const list = await this.store.loadSessions();
    const out: Array<SessionMeta & { messages: number }> = [];
    for (const s of list) {
      const msgs = await this.store.readSessionMessages(s.id);
      out.push({ ...s, messages: msgs.length });
    }
    return out.sort((a, b) => b.updated_at - a.updated_at);
  }

  /* ---------------- 三层主动开关矩阵 ---------------- */

  private switchesFile(): string {
    return join(this.store.runtimeDir, 'switches.json');
  }

  /** 三层开关独立存储（不走 settings，避免被 schema 过滤） */
  async switches(): Promise<{ app: Record<string, boolean>; type: Record<string, boolean> }> {
    try {
      const j = JSON.parse(await (await import('node:fs/promises')).readFile(this.switchesFile(), 'utf8')) as {
        app?: Record<string, boolean>;
        type?: Record<string, boolean>;
      };
      return { app: j.app ?? {}, type: j.type ?? {} };
    } catch {
      return { app: {}, type: {} };
    }
  }

  async setSwitches(patch: { app?: Record<string, boolean>; type?: Record<string, boolean> }): Promise<{ app: Record<string, boolean>; type: Record<string, boolean> }> {
    const cur = await this.switches();
    const next = { app: { ...cur.app, ...(patch.app ?? {}) }, type: { ...cur.type, ...(patch.type ?? {}) } };
    const fsp = await import('node:fs/promises');
    await fsp.mkdir(this.store.runtimeDir, { recursive: true });
    await fsp.writeFile(this.switchesFile(), JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  /** 会话级分闸（第二层） */
  async sessionToggles(): Promise<Record<string, boolean>> {
    return this.store.loadSessionToggles();
  }

  async setSessionToggle(sessionId: string, enabled: boolean): Promise<Record<string, boolean>> {
    const all = await this.store.loadSessionToggles();
    all[sessionId] = enabled;
    await this.store.saveSessionToggles(all);
    await this.store.audit({
      at: Date.now(),
      type: 'config',
      scope: sessionId,
      detail: { action: 'session-toggle', enabled },
    });
    return all;
  }

  /**
   * 三层开关（应用 → 行为类型 → 会话）是否同时允许；任一层关就返回对应原因
   * type 例：dm / groupSpeak / mentionReply / comment
   */
  async canProactive(sessionId: string, platform: string, type: string): Promise<{ ok: boolean; by: string }> {
    const v = (await this.settings.load()).values;
    const sw = await this.switches();
    const appOn = sw.app[platform] ?? Boolean(v[`proactive.app.${platform}`]);
    if (!appOn) return { ok: false, by: 'app' };
    const typeOn = sw.type[type] ?? Boolean(v[`proactive.type.${type}`]);
    if (!typeOn) return { ok: false, by: 'type' };
    const sessions = await this.store.loadSessionToggles();
    if (!sessions[sessionId]) return { ok: false, by: 'session' };
    return { ok: true, by: 'all' };
  }

  /* ---------------- 记忆三级树：总库 → 平台 → 会话 ---------------- */

  async memoryTree(): Promise<{
    total: number;
    platforms: Array<{ platform: string; count: number; sessions: Array<{ id: string; title: string; count: number; deleted: boolean }> }>;
  }> {
    const sessions = await this.store.loadSessions();
    const items = await this.store.scanAllMemory();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const plat = new Map<string, { count: number; sessions: Map<string, { count: number }> }>();

    for (const it of items) {
      const sid = `${it.scope_type}:${it.scope_id}`;
      const meta = byId.get(sid);
      const platform = meta?.platform || (it.scope_type === 'owner' ? 'console' : 'unknown');
      const p = plat.get(platform) ?? { count: 0, sessions: new Map() };
      p.count++;
      const s = p.sessions.get(sid) ?? { count: 0 };
      s.count++;
      p.sessions.set(sid, s);
      plat.set(platform, p);
    }
    // 会话存在但暂时没有记忆的，也要出现在树里
    for (const s of sessions) {
      const platform = s.platform || (s.scope_type === 'owner' ? 'console' : 'unknown');
      const p = plat.get(platform) ?? { count: 0, sessions: new Map() };
      if (!p.sessions.has(s.id)) p.sessions.set(s.id, { count: 0 });
      plat.set(platform, p);
    }

    return {
      total: items.length,
      platforms: [...plat.entries()]
        .map(([platform, v]) => ({
          platform,
          count: v.count,
          sessions: [...v.sessions.entries()]
            .map(([id, s]) => ({
              id,
              title: byId.get(id)?.title ?? id,
              count: s.count,
              deleted: !!byId.get(id)?.deleted_at,
            }))
            .sort((a, b) => b.count - a.count),
        }))
        .sort((a, b) => b.count - a.count),
    };
  }

  /** 2g：主动行为评分（先过三层开关，再过熟悉度/活跃度乘数） */
  async proactiveScore(
    sessionId: string,
    platform: string,
    type: string,
    input: ProactiveInput,
  ): Promise<{ pass: boolean; blockedBy?: string; score?: ProactiveScore; decision?: ReturnType<typeof decide> }> {
    const gate = await this.canProactive(sessionId, platform, type);
    if (!gate.ok) return { pass: false, blockedBy: gate.by };
    const persons = await this.store.loadPersons();
    const p = persons[sessionId.split(':').pop() ?? ''] ?? Object.values(persons)[0];
    // 没有人物卡 ≠ 陌生到 0：缺省按中性 0.5 处理。
    // 旧逻辑直接把 undefined 传下去，系数掉到 0.6，于是"三层开关全开也永远评分不过"（2g 的坑）。
    const familiarity = Number(p?.familiarity) > 0 ? Number(p?.familiarity) : 0.5;
    const sessions = await this.listSessions();
    const activity = Math.min(1, Math.max(0.3, (sessions.find((s) => s.id === sessionId)?.messages ?? 0) / 40));
    const score = scoreProactive({ ...input, familiarity, activity });
    const decision = decide([{ id: 'candidate', score: score.score }]);
    return { pass: score.pass, score, decision };
  }

  /** 2f：手动跑一次感知卡更新（正常由夜间巩固调用） */
  async refreshPerceptionCards(): Promise<number> {
    return updatePerceptionCards(this.store);
  }

  async perceptionCards(): Promise<Array<{ person: string; scene: string; summary: string }>> {
    const persons = await this.store.loadPersons();
    const out: Array<{ person: string; scene: string; summary: string }> = [];
    for (const p of Object.values(persons)) {
      for (const [sid, scene] of Object.entries(p.scene_profiles ?? {})) {
        if (scene.card) out.push({ person: p.id, scene: sid, summary: cardSummary(scene.card as never) });
      }
    }
    return out;
  }

  /** UID 归属：owner / member / third_party */
  async classifyUid(uid: string, platform: string): Promise<{ cls: string; reason: string }> {
    const v = (await this.settings.load()).values;
    const persons = await this.store.loadPersons();
    const sessions = await this.store.loadSessions();
    const count = sessions
      .filter((s) => s.scope_type === 'group')
      .reduce((a, s) => a + (persons[uid] ? 1 : 0), 0);
    const r = classifyUid(uid, platform, { ownerUids: v['basic.ownerUids'] as Record<string, string[]>, persons: persons as never, messageCount: count });
    return { cls: r.cls, reason: r.reason };
  }

  private pq: ProactiveQueue | null = null;
  private queue(): ProactiveQueue {
    if (!this.pq) this.pq = new ProactiveQueue(this.store.runtimeDir);
    return this.pq;
  }

  /**
   * 主动队列体检：过期未发的提案撤回，已发/撤回太久的归档。
   * 以前 compensate/sweep 写好了却没人调用，导致大屏上几年前的“已到期”草稿一直挂着。
   */
  async maintainProactiveQueue(now = Date.now()): Promise<{ expired: number; closed: number; archived: number }> {
    const v = (await this.settings.load()).values;
    const q = this.queue();
    await q.load();
    const expired = await q.compensate(now, { revalidateWindowMin: Number(v['proactive.revalidateWindowMin'] ?? 15) });
    const swept = await q.sweep(now, { noReplyWindowMs: 24 * 3_600_000, retainMs: 7 * 86_400_000 });
    return { expired, closed: swept.closed, archived: swept.archived };
  }

  async listProposals(): Promise<Array<Proposal & { citationView: Array<{ raw: string; kind: string; label: string }> }>> {
    await this.maintainProactiveQueue();
    return this.queue()
      .list()
      .map((p) => ({ ...p, citationView: this.queue().citationsOf(p.id) }));
  }

  async propose(input: { trigger: Proposal['trigger']; reason: string; citations: string[]; planAt?: number; platform: string; sessionId: string; type: string; text: string; score?: number }): Promise<{ ok: boolean; id?: string; error?: string }> {
    const v = (await this.settings.load()).values;
    const cfg = configFrom(v);
    const r = await this.queue().enqueue({
      ...input,
      planAt: input.planAt ?? Date.now() + 60_000,
      score: input.score ?? 0.5,
    });
    if (!r.ok) return r;
    await this.store.audit({ at: Date.now(), type: 'config', scope: 'proactive', detail: { action: 'enqueue', id: r.id, mode: cfg.mode, citations: input.citations.length } });
    return r;
  }

  /** 点「发」：重评 → 三层开关 → 发出（这里只到队列状态，真实平台发送由适配器回调注入） */
  async sendProposal(id: string): Promise<{ ok: boolean; state: string; why?: string; score: number }> {
    const v = (await this.settings.load()).values;
    const cfg = configFrom(v);
    await this.queue().load();
    const p = this.queue().get(id);
    if (!p) return { ok: false, state: 'withdrawn', why: 'not_found', score: 0 };
    const sessions = await this.store.loadSessionToggles();
    const gate = await this.canProactive(p.sessionId, p.platform, p.type);
    const switchesOn = gate.ok && Boolean(sessions[p.sessionId]);
    const todayKey = localDayKey(Date.now());
    const sentToday = this.queue().list().filter((x) => x.state === 'sent' && localDayKey(Number(x.lastRecheckAt ?? x.planAt ?? 0)) === todayKey).length;
    // 看眼色的「没接」次数要真的传进去，否则 revalidate 里的降分分支永远拿 0（之前写死 0）
    let noReplyStreak = 0;
    try {
      const { MoodBook } = await import('./mood.ts');
      noReplyStreak = Number((await new MoodBook(this.store.memoryRoot).load()).streak ?? 0);
    } catch {
      /* 看眼色不可用时按 0 处理 */
    }
    const r = await this.queue().revalidate(id, { now: Date.now(), sentToday, noReplyStreak, switchesOn, cfg });
    if (!r.ok) {
      // 3.12 重规划：可恢复的原因改期再来，不能恢复的才撤销
      const re = await this.queue().replan(id, r.why ?? 'unknown', cfg, Date.now());
      await this.store.audit({
        at: Date.now(),
        type: 'config',
        scope: 'proactive',
        detail: { action: re.replanned ? 'replanned' : 'withdrawn', id, why: r.why, planAt: re.planAt, citations: this.queue().citationsOf(id) },
      });
      return { ok: false, state: re.replanned ? 'queued' : 'withdrawn', why: r.why, score: 0, replanned: re.replanned, planAt: re.planAt } as never;
    }
    await this.queue().markSent(id);
    const delivered = await this.sendToPlatform(p.platform, p.text, String((p as unknown as { chatId?: string }).chatId ?? 'owner'));
    if ((delivered as { ok?: boolean })?.ok !== false) this.relieveDrive({ social: 0.1, recognition: 0.03 });
    await this.store.audit({ at: Date.now(), type: 'config', scope: 'proactive', detail: { action: 'sent', id, score: r.score, delivered } });
    return { ok: true, state: 'sent', score: r.score, delivered } as never;
  }

  /** AI 自己刷内容：经连接器 feed 发现内容 → 按记忆里的兴趣打分 → 选一条 → 生成分享提议 */
  async aiPlatform2Pick(): Promise<{ ok: boolean; itemId?: string; title?: string; reason?: string; id?: string }> {
    const v = (await this.settings.load()).values;
    const { fetchFeed } = await import('./connectors/registry.ts');
    let fr: any = null;
    try { fr = await fetchFeed({ limit: 12 }); } catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
    if (!fr || fr.ok === false || !Array.isArray(fr.items) || !fr.items.length) return { ok: false, reason: String(fr?.reason ?? 'no_feed_connector') };
    const items = fr.items.map((x: Record<string, unknown>) => ({ itemId: String(x.id ?? ''), title: String(x.title ?? ''), cover: String(x.cover ?? ''), owner: String(x.author ?? '') })).filter((x: { itemId: string }) => x.itemId);
    if (!items.length) return { ok: false, reason: 'feed_empty' };
    const mem = this.store.recentMemory(200);
    const words = mem.filter((m) => m.kind === 'preference' || m.kind === 'fact').flatMap((m) => m.text.split(/[\s，。,.!！?？]/)).filter((w) => w.length >= 2);
    const score = (title: string) => words.filter((w) => title.includes(w)).length;
    const ranked = items.map((x: { itemId: string; title: string; cover: string; owner: string }) => ({ ...x, s: score(x.title) })).sort((a, b) => b.s - a.s);
    const top = ranked[0];
    if (!top) return { ok: false, reason: 'no_candidate' };
    const reason = `AI 自己刷到「${top.title.slice(0, 20)}」；兴趣命中 ${top.s} 个词（${words.filter((w) => top.title.includes(w)).slice(0, 3).join('/') || '无'}）；选择它因为${top.s > 0 ? '与你的兴趣最接近' : '来自连接器的推荐内容'}。`;
    const p = await this.propose({
      trigger: 'content', reason, citations: ['feed:' + top.itemId], platform: String(v['conn.share.platform'] ?? 'platform2'),
      sessionId: 'owner:main', type: 'dm', text: `想分享这个内容：${top.title}`, score: 0.6,
    });
    const card = { itemId: top.itemId, title: top.title, cover: top.cover, owner: top.owner, recommend: `看了「${top.title.slice(0, 18)}」，觉得你会喜欢。` };
    try { fsWrite(join(this.store.runtimeDir, 'platform2-card.json'), JSON.stringify(card), 'utf8'); } catch { /* ignore */ }
    return { ok: p.ok, ...card, reason, id: p.id };
  }

  /**
   * 回复表情决策（P4，纯计算、不发送、不记账）：
   *   回复文本 → 情绪标签 → 素材库同情绪匹配 + 人设偏好加权 + 新鲜度；匹配不到 → sticker=null（不发）。
   * 老素材没有情绪标签时先做一次懒补标签（规则从 tags/desc 抽，只加标签不改引用）并落盘。
   */
  async decideReplySticker(input: {
    platform: string;
    replyText: string;
    contextText?: string;
    scope?: 'private' | 'group' | 'comment' | string;
    lastId?: string;
    rand?: () => number;
    /** 带图概率覆盖（缺省按 proactive.stickerProbMin/Max 抽样；测试传 1 保证命中就带） */
    attachProb?: number;
  }): Promise<ReplyPlan | null> {
    const v = (await this.settings.load()).values;
    const list = (await this.store.loadStickers()) as StickerWithExtra[];
    if (!list.length) return null;
    const { autoTagStickers: lazyTag, planReplySticker: plan } = await import('./stickers.ts');
    const { changed } = lazyTag(list);
    if (changed.length) {
      try {
        await this.store.saveStickers(list);
      } catch {
        /* 补标签写盘失败不影响本轮挑选（内存里仍然生效） */
      }
    }
    const persona = await (await import('./persona-presets.ts')).appliedStickerPreference(this);
    const min = num(v['proactive.stickerProbMin'], 0.25);
    const max = num(v['proactive.stickerProbMax'], 0.35);
    let replyEmotion = '普通';
    const { emotionFromText } = await import('./stickers.ts');
    try {
      replyEmotion = emotionFromText(input.replyText).tag;
    } catch {
      /* 情绪识别不可用：按普通回复处理 */
    }
    // 带图概率看内容：有明确情绪才给高概率，寒暄中等，平铺直叙只留很小概率。
    // 旧实现固定 25–35%，等于每条非主人回复都在抽奖挂图。
    const baseProb = min + Math.random() * Math.max(0, max - min);
    const shortGreeting = Boolean(input.contextText && input.contextText.trim().length <= 16);
    const attachProb = input.attachProb ?? (
      replyEmotion !== '普通' ? Math.min(0.5, baseProb + 0.08)
        : shortGreeting ? baseProb * 0.8
          : baseProb * 0.25
    );
    // 纯表情概率不能只看固定配置：当前 PAD/玩心/疲惫/人设克制程度一起决定（黏人型更容易甩图，克制型更少）
    let emojiOnlyProb: number | undefined;
    try {
      const ag = await readAgencyContext(this);
      const contextEmotion = emotionFromText(input.contextText ?? '').tag;
      const matched = Boolean(replyEmotion) && replyEmotion !== '普通' && replyEmotion === contextEmotion;
      const decision = decideEmojiOnly(ag, { baseProb: num(v['sticker.emojiOnlyProb'], 0.15), emotionMatched: matched, rand: input.rand });
      emojiOnlyProb = decision.prob;
    } catch {
      /* 决策层不可用：退回设置里的固定概率 */
    }
    return plan({
      list: list as unknown as Sticker[],
      replyText: input.replyText,
      contextText: input.contextText,
      platform: input.platform,
      scope: input.scope,
      values: v,
      persona,
      lastId: input.lastId ?? this.lastStickerId ?? undefined,
      rand: input.rand,
      attachProb,
      emojiOnlyProb,
    });
  }

  /** 真发一张表情：过隐私闸 + 平台能力（providerFor 报 supported=false 就当没发），成功后记账并记住上一张 */
  async sendReplySticker(
    target: { uid: string; scope?: 'private' | 'group'; groupId?: string | null },
    platform: string,
    sticker: Sticker,
  ): Promise<{ ok: boolean; via?: string; error?: string; supported?: boolean }> {
    const { providerFor } = await import('./stickers.ts');
    // 内置包/本地图库的 ref 是相对 memoryRoot 的路径：发给平台前转成绝对路径（平台3 图片段只认绝对路径/URL/base64）
    const sendable = { ...sticker, ref: this.stickerRef(sticker.ref) };
    const r = await providerFor(platform).send(this, target, sendable);
    if (r.ok) this.lastStickerId = sticker.id;
    try {
      await this.store.audit({
        at: Date.now(),
        type: 'evolve',
        scope: 'sticker',
        detail: {
          action: 'send',
          platform,
          to: target.scope === 'group' ? `group:${target.groupId ?? ''}` : `private:${target.uid}`,
          sticker: sticker.id,
          ok: r.ok,
          supported: r.supported ?? null,
          via: r.via,
          error: r.error ?? null,
        },
      });
    } catch {
      /* audit 失败不影响发送结果 */
    }
    return { ok: r.ok, via: r.via, error: r.error, supported: r.supported };
  }

  /** AI 自己决定是否带表情（概率走配置），从素材库取 */
  /**
   * 表情引用归一化：内置包/本地图库存的是「相对 memoryRoot 的路径」，
   * 发平台前必须变成绝对路径（平台3 图片消息段只认 file:// / 绝对路径 / http(s) / base64://）。
   */
  stickerRef(ref: string): string {
    const r = String(ref ?? '').trim();
    if (!r) return r;
    if (/^(https?:|file:|base64:|data:)/i.test(r)) return r;
    if (/^[A-Za-z]:[\\/]/.test(r) || r.startsWith('\\\\')) return r;
    try {
      const p = join(this.store.memoryRoot, r.replace(/^\/+/, ''));
      if (fsExists(p)) return p;
    } catch {
      /* 解析失败就用原值 */
    }
    return r;
  }

  async maybeSticker(platform: string): Promise<{ ref: string; why: string } | null> {
    const v = (await this.settings.load()).values;
    const min = Number(v['proactive.stickerProbMin'] ?? 0.4);
    const max = Number(v['proactive.stickerProbMax'] ?? 0.5);
    const prob = min + Math.random() * Math.max(0, max - min);
    // 注意：候选只取本平台 + 内置包，但**写回必须是整张表**——否则会把别的平台（内置包/平台1偷来的图）整批抹掉
    const all = (await this.store.loadStickers()) as Sticker[];
    const pool = all.filter((s) => s.platform === platform || s.platform === 'builtin');
    if (!pool.length || Math.random() > prob) return null;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    pick.used_count = Number(pick.used_count ?? 0) + 1;
    pick.last_used_at = Date.now();
    await this.store.saveStickers(all);
    return { ref: this.stickerRef(pick.ref), why: `AI 决定带表情（概率 ${prob.toFixed(2)}，库内 ${pool.length} 张，选 ${pick.ref}）` };
  }

  /**
   * 提案「点发」/ sendProposal 的真发入口。
   *
   * 两条硬约束（以前这里直接 fetch /send_private_msg，两条都绕过了）：
   *  1) 先过平台总闸 denyOutbound：用户停用某平台后，点「发送提案」也不许真的发出去；
   *  2) 平台3 走 平台3Bot 桥的 sendText：只有经过桥才会过随机延迟 / 限速 / 防刷暂停 / 掉线冻结。
   * 桥不在线就明确报 platform3_channel_down，不自己起一条裸 HTTP 通道去发。
   */
  /**
   * 统一文本投递：把「连发决策」真正接进各平台的发送队列。
   *  - 先由 agency 按 PAD/驱力/人格决定拆几条、隔多久；
   *  - 平台3：每一段都走 对接协议Bridge.sendText → call() 的同一条串行出站队列（限速/随机延迟/防刷都在里面）；
   *  - 平台1：走 platform1-im 的真实 outbound API（不是把多句拼成一条），失败再退回桥；
   *  - 其它平台：逐段走 ingest 桥。
   */
  async deliverText(input: {
    platform: string;
    chatId: string;
    uid: string;
    nameHint?: string;
    text: string;
    scope?: 'private' | 'group';
    /** 同一轮还有补充（画图结果/后置说明）→ 允许再拆一条 */
    unfinished?: boolean;
  }): Promise<{ ok: boolean; via?: string; error?: string; parts: number; burst: string[]; burstReason: string }> {
    const v = (await this.settings.load()).values;
    const platform = String(input.platform);
    const deny = denyOutbound(v, platform);
    if (deny) return { ok: false, error: deny, parts: 0, burst: [], burstReason: 'platform_disabled' };
    let plan = { parts: [input.text], gaps: [] as number[], enabled: false, reason: 'no_agency' };
    try {
      const ag = await readAgencyContext(this);
      plan = planBurst(input.text, ag, { platform, scope: input.scope, unfinished: input.unfinished }) as never;
    } catch {
      /* 决策层不可用：至少保证消息发出去（单条） */
    }
    const parts = plan.parts.length ? plan.parts : [input.text];
    const gaps = plan.gaps;
    if (platform === 'platform3') {
      const { get平台3Bot } = await import('./channels.ts');
      const bot = get平台3Bot();
      if (!bot) return { ok: false, error: 'platform3_channel_down', parts: 0, burst: parts, burstReason: plan.reason };
      // 目标必须是真实号码：以前非数字会静默回落成 selfId（等于发给自己，主人完全看不出来）
      const uid = /^\d+$/.test(input.chatId) ? input.chatId : '';
      if (!uid) return { ok: false, error: 'platform3_bad_target', parts: 0, burst: parts, burstReason: plan.reason };
      try {
        const r = await bot.bridge.sendText({
          scope: input.scope === 'group' ? 'group' : 'private',
          uid,
          text: input.text,
          ...(plan.enabled ? { burst: { parts, gaps } } : {}),
        });
        return {
          ok: r.ok,
          via: r.ok ? 'platform3' : 'platform3',
          error: r.ok ? undefined : String(r.error ?? 'platform3_send_failed').slice(0, 120),
          parts: r.parts ?? 0,
          burst: parts,
          burstReason: plan.reason,
        };
      } catch (e) {
        return { ok: false, error: String(e).slice(0, 120), parts: 0, burst: parts, burstReason: plan.reason };
      }
    }
    if (platform === 'platform1') {
      try {
        const { sendPlatform1ImParts, platform1ImStatus } = await import('./platform1im.ts');
        const { platform1SendOrder } = await import('./socialplus.ts');
        const imOnline = platform1ImStatus(this.store.memoryRoot, v).phase === 'online';
        const order = platform1SendOrder(imOnline);
        let lastError = '';
        for (const via of order) {
          if (via === 'platform1-im') {
            const r = await sendPlatform1ImParts(input.uid, parts, gaps, input.nameHint ?? '');
            if (r.ok) return { ok: true, via: 'platform1-im', parts: r.parts ?? parts.length, burst: parts, burstReason: plan.reason };
            lastError = String(r.error ?? 'platform1_im_failed');
            continue;
          }
          // 备用：桥（用户配了 conn.platform1.bridge 才有）
          const { getIngest } = await import('./channels.ts');
          const ing = getIngest();
          if (!ing) continue;
          const viaBridge = await this.sendPartsViaIngest(ing, 'platform1', input.chatId, input.uid, parts, gaps);
          if (viaBridge.ok) return { ok: true, via: 'platform1-bridge', parts: parts.length, burst: parts, burstReason: plan.reason };
          lastError = `${lastError}${lastError ? '；' : ''}${viaBridge.error ?? ''}`;
        }
        const why = (lastError || 'platform1_send_failed').slice(0, 160);
        // 失败提示统一由 sendToPlatform 打一次（这里再打会重复两条一样的红字，用户已反馈过）。
        return { ok: false, error: why, parts: 0, burst: parts, burstReason: plan.reason };
      } catch (e) {
        return { ok: false, error: String(e).slice(0, 120), parts: 0, burst: parts, burstReason: plan.reason };
      }
    }
    if (platform === 'platform4') {
      try {
        const { readFile } = await import('node:fs/promises');
        const token = (await readFile(join(this.store.runtimeDir, 'platform4-bridge-token.txt'), 'utf8').catch(() => '')).trim();
        const chat = String(input.nameHint || input.chatId || input.uid || '').trim();
        // 占位身份（creator/owner）不是真实会话名：以前会把它当昵称交给桥，直接发错/发丢
        if (!chat || /^(creator|owner|self)$/i.test(chat)) {
          return { ok: false, error: 'platform4_no_target', parts: 0, burst: parts, burstReason: plan.reason };
        }
        // 桥地址走设置（conn.platform4.bridge）：别人机器上端口/宿主可能不同，不能写死 17790
        const rawBridge = String(v['conn.platform4.bridge'] ?? '').trim().replace(/\/+$/, '');
        const bridgeBase = rawBridge
          ? (/^https?:\/\//i.test(rawBridge) ? rawBridge : `http://${rawBridge}`)
          : 'http://127.0.0.1:17790';
        let sent = 0;
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, Number(gaps[i - 1] ?? 900)));
          const r = await fetch(`${bridgeBase}/send`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
            body: JSON.stringify({ chat, text: parts[i] }),
            signal: AbortSignal.timeout(30_000),
          });
          const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
          if (!r.ok || !j.ok) return { ok: false, error: String(j.error ?? 'platform4_bridge_failed').slice(0, 160), parts: sent, burst: parts, burstReason: plan.reason };
          sent++;
        }
        return { ok: true, via: 'platform4-local', parts: sent, burst: parts, burstReason: plan.reason };
      } catch (e) {
        return { ok: false, error: String(e).slice(0, 160), parts: 0, burst: parts, burstReason: plan.reason };
      }
    }
    const { getIngest } = await import('./channels.ts');
    const ing = getIngest();
    if (!ing) return { ok: false, error: 'ingest_down', parts: 0, burst: parts, burstReason: plan.reason };
    const r = await this.sendPartsViaIngest(ing, platform, input.chatId, input.uid, parts, gaps);
    return { ok: r.ok, via: platform, error: r.error, parts: r.parts, burst: parts, burstReason: plan.reason };
  }

  private async sendPartsViaIngest(
    ing: { send: (p: string, c: string, u: string, t: string) => Promise<{ ok: boolean; error?: string }> },
    platform: string,
    chatId: string,
    uid: string,
    parts: string[],
    gaps: number[],
  ): Promise<{ ok: boolean; error?: string; parts: number }> {
    let sent = 0;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, Number(gaps[i - 1] ?? 900)));
      const r = await ing.send(platform, chatId, uid, parts[i]);
      if (!r.ok) return { ok: false, error: r.error ?? 'send_failed', parts: sent };
      sent++;
    }
    return { ok: true, parts: sent };
  }

  /** 提案「点发」入口：支持 平台3 与平台1（走同一条连发队列），其它平台如实报不支持 */
  async sendToPlatform(platform: string, text: string, chatId: string): Promise<{ ok: boolean; why?: string; parts?: number }> {
    const v = (await this.settings.load()).values;
    const deny = denyOutbound(v, platform);
    if (deny) return { ok: false, why: deny };
    // 分发版：platform3/platform4 代码保留但默认不启用；'ext' 是中性第三方接入（conn.ext.bridge），
    // 其它平台只有在自己配了 conn.<平台>.bridge 时才放行；否则如实拒绝，不假装发出去。
    const known = ['platform3', 'platform1', 'platform2', 'platform4', 'ext'];
    for (const p of Object.keys(v)) {
      const m = /^conn\.([a-z0-9_]{2,24})\.bridge$/.exec(p);
      if (m && String(v[p] ?? '').trim() && !known.includes(m[1])) known.push(m[1]);
    }
    const extOn = v['conn.ext.enabled'] === true && String(v['conn.ext.bridge'] ?? '').trim() !== '';
    if (!known.includes(platform) && !(extOn && /^[a-z0-9_]{2,24}$/.test(platform))) {
      return { ok: false, why: 'platform_not_supported' };
    }
    // 「第三方接入」的通用桥：开了总开关并且填了地址，任何平台名都能走它（适配器自己分发）
    const extBridge = String(v['conn.ext.bridge'] ?? '').trim();
    if (platform === 'ext' && !extBridge) return { ok: false, why: 'bridge_not_configured' };
    const r = await this.deliverText({ platform, chatId, uid: chatId, text });
    if (r.ok) return { ok: true, parts: r.parts };
    // 2026-11-22：所有平台统一在这里「如实说话」。文字已经生成、也进了本地会话，
    // 但只要真实投递失败，就必须在界面上写成失败——不能只躺在日志里让人以为已回复。
    const why = String(r.error ?? 'send_failed').slice(0, 120);
    const pname =
      platform === 'platform1' ? '平台1' : platform === 'platform3' ? '平台3' : platform === 'platform4' ? '平台4' : platform === 'platform2' ? '平台2' : platform === 'ext' ? '第三方' : platform;
    this.noteError(`${pname}发送失败`, `对方没收到：${why}`);
    return { ok: false, why, parts: r.parts };
  }

  /**
   * 发语音回复：合成成功后按平台真实接口发一条语音消息（平台3 record 段 / 平台1 audio 段）。
   * 合成失败/平台不支持 → 只返回原因（文字已经发过，不假装发了语音）。
   */
  async sendVoiceReply(input: {
    platform: string;
    uid: string;
    groupId?: string | null;
    scope?: 'private' | 'group';
    text: string;
    lang?: { p?: number; a?: number; d?: number };
    nameHint?: string;
    conversationId?: string;
    conversationShortId?: string;
    /** 这条语音是不是创建者点的；默认只给创建者，设置切「所有人」后才给其他人 */
    isOwner?: boolean;
  }): Promise<{ ok: boolean; via?: string; error?: string; supported?: boolean; file?: string }> {
    const v = (await this.settings.load()).values;
    if (v['voice.enabled'] === false) return { ok: false, error: 'voice_disabled', supported: false };
    const perm = String(v['voice.interactPermission'] ?? 'creator');
    if (perm !== 'all' && input.isOwner !== true) {
      return { ok: false, error: 'voice_permission_creator_only', supported: false };
    }
    let aud: { ok: boolean; file?: string; error?: string; reason?: string };
    try {
      const { voiceSpeak } = await import('./voice.ts');
      aud = await voiceSpeak(this, String(input.text ?? '').slice(0, 180), { emotion: input.lang });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), supported: false };
    }
    if (!aud.ok || !aud.file) return { ok: false, error: String(aud.reason ?? aud.error ?? 'tts_failed'), supported: false };
    const platform = String(input.platform);
    if (platform === 'platform3') {
      const { get平台3Bot } = await import('./channels.ts');
      const bot = get平台3Bot();
      if (!bot) return { ok: false, error: 'platform3_channel_down', supported: false, file: aud.file };
      const r = await bot.sendRecord({
        scope: input.scope === 'group' ? 'group' : 'private',
        uid: input.uid,
        groupId: input.groupId,
        ref: aud.file,
        verify: false,
      });
      return r.ok ? { ok: true, via: 'platform3_record', file: aud.file } : { ok: false, error: r.error ?? 'send_record_failed', supported: r.supported, file: aud.file };
    }
    if (platform === 'platform1') {
      const mode = String(v['voice.platform1VoiceMode'] ?? 'video');
      if (mode === 'file') {
        const { sendPlatform1AudioFile } = await import('./platform1im.ts');
        const r = await sendPlatform1AudioFile(input.uid, aud.file, input.nameHint ?? '', {
          conversationId: input.conversationId,
          conversationShortId: input.conversationShortId,
        });
        return r.ok ? { ok: true, via: r.via ?? 'platform1-file-audio', file: aud.file } : { ok: false, error: r.error ?? 'send_audio_file_failed', file: aud.file };
      }
      // 默认：平台1 SDK 没有语音段 → 用「图片+声音」短视频说话（私信里能听到她的原声）
      const { sendPlatform1VoiceClip } = await import('./platform1im.ts');
      const r = await sendPlatform1VoiceClip(this, input.uid, aud.file, { text: input.text, nameHint: input.nameHint, conversationId: input.conversationId, conversationShortId: input.conversationShortId });
      return r.ok ? { ok: true, via: r.via ?? 'platform1-voice-video', file: aud.file } : { ok: false, error: r.error ?? 'send_voice_clip_failed', file: aud.file };
    }
    return { ok: false, error: 'voice_not_supported_on_platform', supported: false, file: aud.file };
  }

  /**
   * 晚上和创建者说说今天：从「自己做的事/刷到的视频」里挑 1–2 件，用她自己的口吻发一条私聊。
   * 每天一次；没有素材就跳过（不硬编流水账）。
   */
  /**
   * 日程到点轮询（由 channels.ts 的 60 秒空闲循环调用）。
   * 刻意和 proactiveTick 分开：闹钟不该被静默时段 / 每日条数上限 / 等待回复锁吞掉——
   * 「五点钟叫我起床」是对方亲口交代的事，到点就得说，说完就删。
   */
  async agendaTick(now = Date.now()): Promise<{ ok: boolean; fired: number; at: number; items: number; skipped?: string; error?: string }> {
    if (this.agendaBusy) return { ok: false, fired: 0, at: now, items: 0, skipped: 'in_flight' };
    this.agendaBusy = true;
    try {
      const v = (await this.settings.load()).values;
      // 开关关掉不算「出错」：ok 表示这一轮没有异常，skipped 说明为什么没动
      if (v['agenda.enabled'] === false) return { ok: true, fired: 0, at: now, items: 0, skipped: 'disabled' };
      const root = this.store.memoryRoot;
      const max = Number(v['agenda.max'] ?? AGENDA_MAX);
      const logFile = join(this.store.runtimeDir, 'agenda-log.jsonl');
      const before = loadAgendaItems(root);
      const alive = pruneAgenda(before, now, max);
      let items = alive;
      let fired = 0;
      for (const it of agendaDueNow(alive, now)) {
        const text = reminderText(it, now);
        const sent = await this.sendAgendaToCreator(text);
        if (!sent.ok) {
          // 发不出去就不标记：下一分钟再试；到 expireAt 自然被硬删，不会无限重试
          try { appendFileSync(logFile, agendaLogLine('send_failed', it, { error: sent.error ?? '' }) + '\n', 'utf8'); } catch { /* ignore */ }
          continue;
        }
        fired += 1;
        items = items.map((x) => (x.id === it.id ? { ...x, notifiedAt: now } : x));
        try { appendFileSync(logFile, agendaLogLine('reminded', it, { via: sent.via ?? '' }) + '\n', 'utf8'); } catch { /* ignore */ }
        await this.store
          .audit({ at: now, type: 'config', scope: 'agenda', detail: { action: 'reminder', id: it.id, kind: it.kind, title: it.title.slice(0, 40) } })
          .catch(() => undefined);
      }
      // 「到了那天主动问一句」：只到日的事件（如「过两天要去交礼物」），今天挑一个时刻问一次；
      // 创建者交代的事概率高（0.85），其他人随口说的概率低（0.05）；问过记 lastAskedAt，留到当天结束。
      try {
        const askItem = agendaDayAskDue(items, now);
        if (askItem) {
          const asked = await this.sendAgendaToCreator(dayAskText(askItem));
          if (asked.ok) {
            items = touchAgendaAsked(items, [askItem.id], now);
            fired += 1;
            try { appendFileSync(logFile, agendaLogLine('day_asked', askItem, { via: asked.via ?? '' }) + '\n', 'utf8'); } catch { /* ignore */ }
            await this.store
              .audit({ at: now, type: 'config', scope: 'agenda', detail: { action: 'day_ask', id: askItem.id, title: askItem.title.slice(0, 40) } })
              .catch(() => undefined);
          }
        }
      } catch {
        /* 当天问一句失败不影响闹钟 */
      }

      // 提醒发过的 reminder 立刻硬删；过期的（含 event）也在这里彻底消失
      const after = pruneAgenda(items, now, max);
      if (fired > 0 || after.length !== before.length) saveAgendaItems(root, after);
      return { ok: true, fired, at: now, items: after.length };
    } catch (e) {
      return { ok: false, fired: 0, at: now, items: 0, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.agendaBusy = false;
    }
  }

  /**
   * 平台4「创建者本人」的真实会话键。桥只认昵称或 wxid，'owner'/'creator' 只是占位符，
   * 以前直接把它当 chat 发过去，桥那边找不到人 ⇒ 平台4主动消息一直静默失败。
   */
  private async platform4OwnerTarget(): Promise<{ chat: string; uid: string } | null> {
    try {
      const book = new PersonBook(this.store.memoryRoot);
      const list = await book.cards();
      const c = list.find((x) => String(x.platform) === 'platform4' && x.status === 'creator' && x.uid);
      if (!c) return null;
      const chat = String(c.displayAlias ?? '').trim() || String(c.uid);
      if (!chat || /^(creator|owner|self)$/i.test(chat)) return null;
      return { chat, uid: String(c.uid) };
    } catch {
      return null;
    }
  }

  /** 日程提醒发给创建者本人（活跃创建者卡优先，平台4本人兜底） */
  async sendAgendaToCreator(text: string): Promise<{ ok: boolean; via?: string; error?: string }> {
    let cards: Array<{ platform: string; uid: string; name: string; lastSeenAt: number }> = [];
    try {
      const book = new PersonBook(this.store.memoryRoot);
      const list = await book.cards();
      cards = list
        .filter((c) => c.status === 'creator' && c.uid && ['platform4', 'platform1', 'platform2', 'platform3'].includes(String(c.platform)))
        .sort((a, b) => Number(b.lastSeenAt ?? 0) - Number(a.lastSeenAt ?? 0))
        .map((c) => ({ platform: String(c.platform), uid: String(c.uid), name: String(c.displayAlias ?? ''), lastSeenAt: Number(c.lastSeenAt ?? 0) }));
    } catch {
      /* 卡不可用就只走平台4本人 */
    }
    let last: { ok: boolean; via?: string; error?: string } = { ok: false, error: 'no_target' };
    for (const c of cards) {
      if (!(await this.platformEnabled(c.platform))) continue;
      last = await this.deliverText({ platform: c.platform, chatId: c.uid, uid: c.uid, nameHint: c.name, text });
      if (last.ok) return last;
    }
    // 兜底：平台4里发给「创建者本人」的真实会话（没有会话卡就如实说明，别拿占位符硬发）
    const wxTarget = await this.platform4OwnerTarget();
    if (!wxTarget) {
      return { ...last, error: `${last.error || 'send_failed'}；平台4：还没有创建者会话卡（先在平台4里跟她说一句话建立会话）` };
    }
    const wx = await this.deliverText({ platform: 'platform4', chatId: wxTarget.uid, uid: wxTarget.uid, nameHint: wxTarget.chat, text });
    if (wx.ok) return { ...wx, via: wx.via ?? 'platform4-owner' };
    return { ...last, error: `${last.error || 'send_failed'}; platform4:${wx.error || 'failed'}` };
  }

  async eveningSummary(now = Date.now()): Promise<{ ok: boolean; text?: string; skipped?: string; error?: string }> {
    const v = (await this.settings.load()).values;
    const file = join(this.store.runtimeDir, 'evening-summary.json');
    const dayKey = new Date(now).toISOString().slice(0, 10);
    try {
      const j = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as { day?: string };
      if (j?.day === dayKey) return { ok: false, skipped: 'already_today' };
    } catch {
      /* ignore */
    }
    const lockFile = join(this.store.runtimeDir, 'evening-summary.lock');
    try {
      const old = JSON.parse(await readFile(lockFile, 'utf8').catch(() => '{}')) as { at?: number };
      if (Date.now() - Number(old.at ?? 0) < 10 * 60_000) return { ok: false, skipped: 'in_flight' };
      const { unlink } = await import('node:fs/promises');
      await unlink(lockFile).catch(() => undefined);
    } catch { /* 首次或无锁 */ }
    try { await writeFile(lockFile, JSON.stringify({ at: now }), { flag: 'wx' }); }
    catch { return { ok: false, skipped: 'in_flight' }; }
    try {
      const memories = await recentSelfMemories(this, { days: 1, limit: 6, now, scopeTypes: ['owner', 'private'], subjects: ['self', 'owner'] }).catch(() => []);
      const clean = (x: string) => String(x ?? '').replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim();
      const raw = memories.map((m) => clean(m.text)).filter((t) => t.length >= 6 && !/^(undefined|null|config|json|uid|audit)/i.test(t));
      const persons = await this.store.loadPersons().catch(() => ({} as Record<string, unknown>));
      const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
      // 只提创建者本人：以前这里把「今天出现过的任意人」写进总结，等于把别人的聊天记录报给创建者。
      const people = Object.values(persons)
        .filter((p) => String((p as { status?: string }).status ?? '') === 'creator')
        .filter((p) => Number((p as { lastSeen?: number }).lastSeen ?? 0) >= dayStart.getTime())
        .slice(0, 1)
        .map((p) => { const x = p as { displayAlias?: string; name?: string; interactionCount?: number }; return `今天和「${x.displayAlias || x.name || '你'}」聊了 ${Number(x.interactionCount ?? 0)} 轮`; });
      let pool = [...raw.slice(0, 4), ...people].slice(0, 5);
      if (!pool.length) {
        // 今天既没写下 owner 记忆、也没人找她 → 以前直接 skip，结果「晚间总结」整天不吭声，
        // 顺带挂在它后面的「分享刷到的视频」也就永远掷不到（2026-11-24 用户实测 0 分享即是此因）。
        // 现在先放宽到近 3 天；真没有才记一笔跳过原因，便于以后查「为什么今晚没说话」。
        const older = await recentSelfMemories(this, { days: 3, limit: 8, now, scopeTypes: ['owner', 'private'], subjects: ['self', 'owner'] }).catch(() => []);
        pool = older
          .map((m) => clean(m.text))
          .filter((t) => t.length >= 6 && !/^(undefined|null|config|json|uid|audit)/i.test(t))
          .slice(0, 4);
      }
      if (!pool.length) {
        await this.store.audit({ at: now, type: 'config', scope: 'summary', detail: { action: 'evening_summary_skip', reason: 'no_material' } }).catch(() => undefined);
        return { ok: false, skipped: 'no_material' };
      }
    const kernel = await this.persona.load();
    const cfg = await this.providerCfg(v);
    const r = await chat(
      [
        {
          role: 'system',
          content: '你是' + (kernel.name || '天枢') + '。现在是晚上，像给最亲近的人发平台4一样分享今天：2–3 句，讲今天做了什么、和谁聊过、发了/看到什么有意思的，再说一句感受；不要报告腔、不要列清单、不要流水账、不要问问题；只输出消息。',
        },
        { role: 'user', content: '今天发生/看到的：\n' + pool.map((x) => '- ' + x).join('\n') },
      ],
      { ...cfg, maxTokens: 220, timeoutMs: Math.min(cfg.timeoutMs, 60_000) },
      { temperature: 0.9, priority: 2 },
    );
    const text = String(r.text ?? '').trim().slice(0, 180);
    if (!text) return { ok: false, error: r.error || 'empty_summary' };
    // 发给创建者：优先平台1（当前主用平台），其次 平台2
    const mod = (await import('./creator.ts')) as unknown as {
      loadCreatorSync?: (e: unknown) => { platform1?: { uid?: string; name?: string }; platform2?: { uid?: string; name?: string } };
    };
    const info = mod.loadCreatorSync?.(this) ?? {};
    // 优先发到「最近真的在聊」的创建者卡；配置里的主 UID 可能只是登录号/别名。
    let activeCreators: Array<{ platform: string; uid: string; name: string; lastSeenAt: number }> = [];
    try {
      const { PersonBook } = await import('./persons.ts');
      const cards = await new PersonBook(this.store.memoryRoot).cards();
      activeCreators = cards
        .filter((c) => c.status === 'creator' && (c.platform === 'platform1' || c.platform === 'platform2') && c.uid)
        .sort((a, b) => Number(b.lastSeenAt ?? 0) - Number(a.lastSeenAt ?? 0))
        .map((c) => ({ platform: String(c.platform), uid: String(c.uid), name: String(c.displayAlias ?? ''), lastSeenAt: Number(c.lastSeenAt ?? 0) }));
    } catch { /* 卡不可用时退回配置 UID */ }
    const candidates = [
      ...activeCreators,
      { platform: 'platform1', uid: String(info.platform1?.uid ?? ''), name: String(info.platform1?.name ?? ''), lastSeenAt: 0 },
      { platform: 'platform2', uid: String(info.platform2?.uid ?? ''), name: String(info.platform2?.name ?? ''), lastSeenAt: 0 },
    ]
      .filter((x) => x.uid && ['platform1', 'platform2'].includes(x.platform))
      .filter((x, i, arr) => arr.findIndex((y) => y.platform === x.platform && y.uid === x.uid) === i);
    let sent: { ok: boolean; error?: string; via?: string } = { ok: false, error: 'no_creator_uid' };
    for (const c of candidates) {
      if (!(await this.platformEnabled(c.platform))) continue;
      sent = await this.deliverText({ platform: c.platform, chatId: c.uid, uid: c.uid, nameHint: c.name, text });
      if (sent.ok) break;
    }
    // 平台1 IM 会话解析失败时不要让今日汇报整个消失：平台4创建者是同一个人，作为备用通道。
    if (!sent.ok) {
      try {
        const wxTarget = await this.platform4OwnerTarget();
        if (!wxTarget) {
          sent = { ...sent, error: `${sent.error || 'send_failed'}；平台4：无创建者会话卡` };
        } else {
          const wx = await this.deliverText({ platform: 'platform4', chatId: wxTarget.uid, uid: wxTarget.uid, nameHint: wxTarget.chat, text });
          if (wx.ok) sent = { ...wx, via: wx.via ?? 'platform4-fallback' };
          else sent = { ...sent, error: `${sent.error || 'send_failed'}; platform4:${wx.error || 'failed'}` };
        }
      } catch (e) {
        sent = { ...sent, error: `${sent.error || 'send_failed'}; platform4:${e instanceof Error ? e.message : String(e)}` };
      }
    }
    if (!sent.ok) {
      // 发送失败以前也是静默 return，日志里看不出原因（只有"没成功"）。
      await this.store.audit({ at: now, type: 'config', scope: 'summary', detail: { action: 'evening_summary_send_failed', error: sent.error, chars: text.length } }).catch(() => undefined);
      return { ok: false, error: sent.error || 'send_failed', text };
    }
    // 近况沉淀（用户口径 m05578：要用得越久越懂人，就得有「这几天他在做什么」的连续叙事）。
    // 把今晚这段总结写成一条高权重、核心级的长期记忆，不进遗忘淘汰——以后问「最近忙什么」有东西可说。
    try {
      const stamp = new Date(now).toISOString().slice(0, 10);
      const key = `[近况] ${stamp} `;
      const allMem = await this.store.scanAllMemory();
      const exists = allMem.some((m) => String(m.text ?? '').startsWith(key));
      if (!exists) {
        await this.store.addMemory({
          text: key + text.replace(/\s+/g, ' ').slice(0, 160),
          kind: 'episode',
          scope_type: 'owner',
          scope_id: 'main',
          visibility: 'owner',
          subject_id: null,
          source_refs: ['evening-summary'],
          w0: 1.5,
          load_bearing: 2,
          mention_time: now,
          last_seen_at: now,
          event_time: now,
        });
      }
    } catch { /* 写近况失败不影响汇总 */ }
    // 分享刷到的视频已挪到独立的 eveningShareOnce()：以前它挂在「总结成功之后」，
    // 总结一 skip（没素材/发送失败），分享就永远掷不到 —— 2026-11-24 用户实测 0 分享。
    await writeFile(file, JSON.stringify({ day: dayKey, at: now, text: text.slice(0, 120), via: sent.via ?? '' }), 'utf8').catch(() => undefined);
    await this.store.audit({ at: now, type: 'config', scope: 'summary', detail: { action: 'evening_summary', ok: true, chars: text.length } }).catch(() => undefined);
    return { ok: true, text };
    } finally { await (await import('node:fs/promises')).unlink(lockFile).catch(() => undefined); }
  }

  /**
   * 晚上顺手分享一条刷到的视频（每天最多一次，走 share.videoProb 掷骰）。
   * 独立于「晚间总结」：总结失败/没素材也不影响分享；反过来分享失败也不影响总结。
   */
  async eveningShareOnce(now = Date.now()): Promise<{ ok: boolean; skipped?: string; itemId?: string; error?: string; platform?: string }> {
    const v = (await this.settings.load()).values;
    const p = Math.max(0, Math.min(1, Number(v['share.videoProb'] ?? 0.35)));
    const file = join(this.store.runtimeDir, 'evening-share.json');
    const dayKey = new Date(now).toISOString().slice(0, 10);
    try {
      const j = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as { day?: string; at?: number };
      if (j?.day === dayKey) return { ok: false, skipped: 'already_today' };
    } catch { /* 首次 */ }
    if (p <= 0) return { ok: false, skipped: 'prob_zero' };
    if (Math.random() >= p) {
      await this.store.audit({ at: now, type: 'config', scope: 'summary', detail: { action: 'share_video_skip', reason: 'prob', prob: p } }).catch(() => undefined);
      // 掷不中就记为「今天已经处理过」，避免一晚上反复掷
      await writeFile(file, JSON.stringify({ day: dayKey, at: now, shared: false, prob: p }), 'utf8').catch(() => undefined);
      return { ok: false, skipped: 'prob' };
    }
    const sh = await this.shareRecentWatchedVideo().catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }) as { ok: boolean; error?: string; platform?: string; itemId?: string });
    await writeFile(file, JSON.stringify({ day: dayKey, at: now, shared: Boolean(sh.ok), itemId: sh.itemId ?? null, prob: p }), 'utf8').catch(() => undefined);
    await this.store.audit({ at: now, type: 'config', scope: 'summary', detail: { action: 'share_video_once', ok: Boolean(sh.ok), reason: sh.ok ? '' : String(sh.error ?? 'unknown'), itemId: sh.itemId ?? '', platform: sh.platform ?? '' } }).catch(() => undefined);
    return { ok: Boolean(sh.ok), itemId: sh.itemId, error: sh.error, platform: sh.platform };
  }

  /** 用她自己的形象现画一张自拍（ComfyUI；失败返回 null，不假装） */
  async generateSelfie(reason = ''): Promise<{ ok: boolean; path?: string; error?: string }> {
    try {
      const { generateComfy } = await import('./comfy.ts');
      const v = (await this.settings.load()).values;
      if (v['comfy.enabled'] === false) return { ok: false, error: 'comfy_disabled' };
      const kernel = await this.persona.load();
      const st = this.agencyState();
      let prompt = (() => {
        const hour = new Date().getHours();
        const time = hour < 6 ? '凌晨' : hour < 11 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';
        const scenes = ['靠窗的书桌前', '客厅沙发上', '小厨房里', '阳台上', '床边', '便利店门口', '路边长椅'];
        const poses = ['单手托腮', '歪着头看镜头', '刚睡醒头发有点乱', '举着手机低头看', '边吃零食边拍', '抱着膝盖', '回头随手一拍'];
        const lights = ['柔和自然光', '暖色台灯', '阴天散射光', '傍晚的橘色光', '屏幕冷光'];
        const pick = (a) => a[Math.floor(Math.random() * a.length)];
        const mood = Number(st.pad.p ?? 0) <= -0.15 ? '有点丧、没精神' : Number(st.pad.a ?? 0) >= 0.55 ? '兴奋、眼睛发亮' : '懒洋洋、放松';
        return [
          `${kernel.name}（${String(kernel.identity ?? '').slice(0, 90)}）`,
          `性格：${(kernel.traits ?? []).slice(0, 4).join('、')}；喜欢：${(kernel.interests ?? []).slice(0, 4).join('、')}`,
          `当前心情：${labelFromState(this.emotion.label)}（${mood}，PAD ${Number(st.pad.p ?? 0).toFixed(2)},${Number(st.pad.a ?? 0).toFixed(2)},${Number(st.pad.d ?? 0).toFixed(2)}）`,
          reason ? `此刻：${reason}` : '此刻随手自拍',
          `场景：${time}，${pick(scenes)}，${pick(lights)}；姿势：${pick(poses)}`,
          '手机前置摄像头，近距离半身，生活感，candid selfie, 同一个角色（固定发型/发色/服装/体型），no text, no watermark',
        ].join('，');
      })();
      try {
        const look = await this.personaLook();
        if (look.zh) prompt = `[当前人格视觉锚点]${look.zh}；${prompt}`;
      } catch { /* 读取人格设定失败时仍保留上面的基础自拍描述 */ }
      const ref = String(v['dynamic.selfieRef'] ?? '').trim();
      const useRef = ref && /\.(png|jpe?g|webp)$/i.test(ref);
      const gen = await this.withLongTask('draw', () =>
        generateComfy(this, {
          prompt,
          negative: 'nsfw, nude, child, kid, lowres, bad anatomy, watermark, text, logo',
          mode: useRef ? 'img2img' : 'text2img',
          imagePath: useRef ? ref : undefined,
          denoise: useRef ? Number(v['dynamic.selfieDenoise'] ?? 0.55) : undefined,
          width: Number(v['comfy.defaultWidth'] ?? 1024),
          height: Number(v['comfy.defaultHeight'] ?? 1024),
          steps: Number(v['comfy.defaultSteps'] ?? 20),
          cfg: Number(v['comfy.defaultCfg'] ?? 7),
          sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
          platform: 'platform1',
          sessionId: 'selfie',
          userId: 'selfie',
          isOwner: true,
          jobTag: 'selfie',
        } as never),
      );
      void this.maybePurgeGallery().catch(() => undefined);
      if (!gen.ok || !gen.files?.length) return { ok: false, error: String(gen.reason ?? 'comfy_failed') };
      return { ok: true, path: gen.files[0] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 把最近刷到的平台1视频用原生卡片分享给某人（没有可分享的平台1记录就如实失败） */
  /**
   * 把最近刷到的视频分享给对应平台的人：平台1视频→平台1（原生卡片）；平台2视频→平台2（带链接）。
   * 绝不跨平台乱发：平台1 work 不会发去 平台2，平台2 itemId 也不会发去平台1。
   */
  async shareRecentWatchedVideo(
    opts: { uid?: string; nameHint?: string; platform?: 'platform1' | 'platform2' | 'auto' } = {},
  ): Promise<{ ok: boolean; itemId?: string; error?: string; via?: string; platform?: string }> {
    try {
      let raw: Array<{
        itemId?: string;
        title?: string;
        at?: number;
        work?: { itemId?: string; title?: string; authorName?: string; authorUid?: string; authorSecUid?: string; coverUrl?: string };
      }> = [];
      try {
        raw = JSON.parse(fsRead(join(this.store.runtimeDir, 'watch-history.json'), 'utf8')) as typeof raw;
      } catch {
        return { ok: false, error: 'no_watch_history' };
      }
      const list = (Array.isArray(raw) ? raw : []).filter((x) => x && (x.work?.itemId || /^[A-Za-z0-9_-]{6,}$/.test(String(x.itemId ?? ''))));
      const want = opts.platform ?? 'auto';
      // 分享固定优先级：平台1 → 平台2（主人明确口径）。
      // 旧实现只取「最近看过的一条」：平台1刷视频被风控时历史里只剩 平台2，于是天天往 平台2私信丢视频
      // （真机 2026-12-02/08/11/14 各一次）。现在先找最近一条平台1作品，没有才轮到 平台2；
      // 两边都没开或都没素材就如实不发，绝不「有谁发谁」。
      const vv = (await this.settings.load()).values;
      const appOn = (p: 'platform1' | 'platform2'): boolean => vv[`proactive.app.${p}`] === true;
      const newest = (test: (x: (typeof list)[number]) => boolean) => [...list].reverse().find(test);
      let pick: (typeof list)[number] | undefined;
      let picked: 'platform1' | 'platform2' = 'platform1';
      if (want === 'platform1') {
        pick = newest((x) => Boolean(x.work?.itemId));
        picked = 'platform1';
      } else if (want === 'platform2') {
        pick = newest((x) => /^[A-Za-z0-9_-]{6,}$/.test(String(x.itemId ?? '')));
        picked = 'platform2';
      } else if (appOn('platform1') && (pick = newest((x) => Boolean(x.work?.itemId)))) {
        picked = 'platform1';
      } else if (appOn('platform2') && (pick = newest((x) => /^[A-Za-z0-9_-]{6,}$/.test(String(x.itemId ?? ''))))) {
        picked = 'platform2';
      }
      if (!pick) {
        return {
          ok: false,
          error: want === 'auto' ? 'no_enabled_platform' : want === 'platform1' ? 'no_platform1_work_in_history' : 'no_platform2_video_in_history',
          platform: picked,
        };
      }
      if (!pick) return { ok: false, error: want === 'platform1' ? 'no_platform1_work_in_history' : want === 'platform2' ? 'no_platform2_video_in_history' : 'no_watch_history' };
      const isPlatform1 = Boolean(pick.work?.itemId);
      let uid = String(opts.uid ?? '').trim();
      let nameHint = String(opts.nameHint ?? '');
      const { loadCreatorSync } = (await import('./creator.ts')) as unknown as {
        loadCreatorSync?: (e: unknown) => { platform1?: { uid?: string; name?: string }; platform2?: { uid?: string; name?: string } };
      };
      const info = loadCreatorSync?.(this) ?? {};
      if (isPlatform1) {
        if (!uid) {
          uid = String(info.platform1?.uid ?? '');
          nameHint = nameHint || String(info.platform1?.name ?? '');
        }
        if (!uid) return { ok: false, error: 'no_target_uid', platform: 'platform1' };
        if (!(await this.platformEnabled('platform1'))) return { ok: false, error: 'platform_disabled:platform1', platform: 'platform1' };
        const work = pick.work!;
        const { sendPlatform1WorkShare } = await import('./platform1im.ts');
        const r = await sendPlatform1WorkShare(uid, { itemId: String(work.itemId), title: work.title, authorName: work.authorName, authorUid: work.authorUid, authorSecUid: work.authorSecUid, coverUrl: work.coverUrl }, nameHint);
        await this.store.audit({ at: Date.now(), type: 'config', scope: 'platform1-share', detail: { action: 'share-video', ok: r.ok, itemId: work.itemId, error: r.error ?? '' } }).catch(() => undefined);
        return { ok: r.ok, itemId: String(work.itemId), error: r.error, via: r.via, platform: 'platform1' };
      }
      // 平台2：发“标题 + 链接”，不伪装成视频卡片
      if (!uid) {
        uid = String(info.platform2?.uid ?? '');
        nameHint = nameHint || String(info.platform2?.name ?? '');
      }
      if (!uid) return { ok: false, error: 'no_target_uid', platform: 'platform2' };
      if (!(await this.platformEnabled('platform2'))) return { ok: false, error: 'platform_disabled:platform2', platform: 'platform2' };
      if (!appOn('platform2')) return { ok: false, error: 'platform2_app_switch_off', platform: 'platform2' };
      const itemId = String(pick.itemId ?? '');
      const text = `刷到一个挺有意思的：「${String(pick.title ?? '').slice(0, 60)}」\nhttps://example.invalid/video/${itemId}`;
      const sent = await this.deliverText({ platform: 'platform2', chatId: uid, uid, nameHint, text });
      await this.store.audit({ at: Date.now(), type: 'config', scope: 'platform2-share', detail: { action: 'share-video', ok: sent.ok, itemId, error: sent.error ?? '' } }).catch(() => undefined);
      return { ok: sent.ok, itemId: itemId, error: sent.ok ? undefined : sent.error || 'send_failed', via: 'platform2-link', platform: 'platform2' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 通用画图（ReAct 工具用）：按描述生成一张图，返回本地路径 */
  async drawImage(prompt: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    try {
      const { generateComfy } = await import('./comfy.ts');
      const v = (await this.settings.load()).values;
      if (v['comfy.enabled'] === false) return { ok: false, error: 'comfy_disabled' };
      const gen = await this.withLongTask('draw', () =>
        generateComfy(this, {
          prompt: String(prompt).slice(0, 600),
          negative: 'nsfw, nude, child, lowres, bad anatomy, watermark, text, logo',
          mode: 'text2img',
          width: Number(v['comfy.defaultWidth'] ?? 1024),
          height: Number(v['comfy.defaultHeight'] ?? 1024),
          steps: Number(v['comfy.defaultSteps'] ?? 20),
          cfg: Number(v['comfy.defaultCfg'] ?? 7),
          sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
          platform: 'console',
          sessionId: 'tool-draw',
          userId: 'tool',
          isOwner: true,
          jobTag: 'react-draw',
        } as never),
      );
      void this.maybePurgeGallery().catch(() => undefined);
      if (!gen.ok || !gen.files?.length) return { ok: false, error: String(gen.reason ?? 'comfy_failed') };
      return { ok: true, path: gen.files[0] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 工具调用用：当前 provider 配置（只暴露给控制台/ReAct，不外泄 apiKey） */
  async providerCfgForTools(): Promise<{ baseUrl: string; model: string; apiKey: string; timeoutMs: number; maxTokens: number }> {
    const v = (await this.settings.load()).values;
    const c = (await this.providerCfg(v)) as unknown as { baseUrl: string; model: string; apiKey: string; timeoutMs: number; maxTokens: number };
    return { baseUrl: c.baseUrl, model: c.model, apiKey: c.apiKey, timeoutMs: c.timeoutMs, maxTokens: Math.min(Number(c.maxTokens ?? 800), 1200) };
  }

  /* ---------------- 2c 人格演化门禁 ---------------- */

  // 说明：老的 runEvolution() 已随「自动进化」改造下线（现在只有 maybeAutoEvolve 一个入口）。
  // 保留这个薄壳是为了让老的调试脚本/控制台调用得到明确答复，不再走死代码路径。

  async rollbackAdaptive(version: number): Promise<{ ok: boolean; error?: string }> {
    return rollbackAdaptive(this.store.personaRoot, version, await this.currentPersonaId());
  }

  async adaptiveVersionList(): Promise<number[]> {
    return adaptiveVersions(this.store.personaRoot, await this.currentPersonaId());
  }

  regressionInfo() {
    return { cases: buildRegressionCases(), ranges: ADAPTIVE_RANGES, clamp: clampDim, run: runRegression };
  }

  /* ---------------- 里程碑 B：巩固 / 身份 / 语料 ---------------- */

  /* ---------------- 存储引导：bootstrap 指针 ---------------- */

  private get bootstrapPath(): string {
    return process.env.PERSONA_BOOTSTRAP || pathJoin(process.env.DSH_HOME ?? pathJoin(homedir(), '.dsh'), 'persona-agent', 'pointer.json');
  }

  close(): void {
    this.store.close();
  }

  async storageInfo(): Promise<StorageInfo> {
    return storageInfo(
      {
        store: this.store,
        settings: this.settings,
        adopt: () => undefined,
        setDegraded: () => undefined,
        bootstrapPath: this.bootstrapPath,
        makeSettings: (root) => new SettingsStore(root),
      },
      this.degraded,
    );
  }

  /** 切换存储根目录：迁移 / 从空开始；返回任务 id，进度用 storageSwitchStatus 查 */
  startStorageSwitch(opts: SwitchOptions): { jobId: string } {
    const jobId = `switch-${Date.now().toString(36)}`;
    this.switchJobs.set(jobId, { phase: 'validate', done: 0, total: 1, message: '准备中' });
    const deps = {
      store: this.store,
      settings: this.settings,
      adopt: (next: Store) => {
        this.store = next;
        this.persona = new PersonaStore(next.personaRoot);
        this.backups = new BackupManager(next);
        this.settings = new SettingsStore(next.memoryRoot);
      },
      setDegraded: (v: boolean) => {
        this.degraded = v;
      },
      bootstrapPath: this.bootstrapPath,
      makeSettings: (root: string) => new SettingsStore(root),
    };
    void switchStorage(deps, opts, (p) => {
      this.switchJobs.set(jobId, p);
    })
      .then((r) => {
        const cur = this.switchJobs.get(jobId) ?? { phase: 'done' as const, done: 0, total: 0, message: '' };
        this.switchJobs.set(jobId, { ...cur, phase: r.ok ? 'done' : 'failed', result: r, message: r.ok ? '已切换' : r.error ?? '失败' });
      })
      .catch((e) => {
        this.switchJobs.set(jobId, { phase: 'failed', done: 0, total: 0, message: String(e) });
      });
    return { jobId };
  }

  /** 回滚：直接接管一个已有根目录（不复制） */
  async revertStorage(target: string): Promise<SwitchResult> {
    const { revertTo } = await import('./storage.ts');
    return revertTo(this.storageDeps(), target);
  }

  private storageDeps() {
    return {
      store: this.store,
      settings: this.settings,
      adopt: (next: Store) => {
        this.store = next;
        this.persona = new PersonaStore(next.personaRoot);
        this.backups = new BackupManager(next);
        this.settings = new SettingsStore(next.memoryRoot);
      },
      setDegraded: (v: boolean) => {
        this.degraded = v;
      },
      bootstrapPath: this.bootstrapPath,
      makeSettings: (root: string) => new SettingsStore(root),
    };
  }

  storageSwitchStatus(jobId: string): SwitchProgress | null {
    return this.switchJobs.get(jobId) ?? null;
  }

  /** 预设应用后写入驱力倾向（只改 value，不动 baseline 语义） */
  applyDriveBias(bias: Record<string, number>): void {
    const next = { ...(this.drive.value as unknown as Record<string, number>) };
    for (const [k, v] of Object.entries(bias)) {
      if (!(k in next) || typeof v !== 'number') continue;
      next[k] = Math.max(0, Math.min(1, v));
    }
    this.drive = { ...this.drive, value: next as never, updatedAt: Date.now() };
    void this.persistState();
  }

  /** 驱力满足：聊天/刷视频/画画/被夸后同时释放 ideal 与 value，别让六维长期顶在 1.0。 */
  relieveDrive(deltas: Partial<Record<'social' | 'curiosity' | 'play' | 'rest' | 'recognition' | 'achievement', number>>): void {
    const ideal = { ...(this.drive.ideal as unknown as Record<string, number>) };
    const value = { ...(this.drive.value as unknown as Record<string, number>) };
    for (const [k, v] of Object.entries(deltas)) {
      if (!(k in ideal) || typeof v !== 'number' || v <= 0) continue;
      ideal[k] = Math.max(0, Number(ideal[k] ?? 0) - v);
      value[k] = Math.max(0, Number(value[k] ?? 0) - v);
    }
    this.drive = { ...this.drive, ideal: ideal as never, value: value as never, updatedAt: Date.now() };
    void this.persistState();
  }

  /** 驱力 → 主动社交评分的输入（自动/手动共用同一公式 outreachScore）
   *  社交项混入当前人格的 driveBias.social 基线：本来黏人的人格（社交基线 0.7）比克制型更容易过线。
   */
  proactiveDriveScore(): number {
    const d = this.drive.value as unknown as Record<string, number>;
    let biasSocial = 0.5;
    try {
      const j = JSON.parse(fsRead(join(this.store.runtimeDir, 'drive-bias.json'), 'utf8')) as { bias?: Record<string, number> };
      biasSocial = Number(j?.bias?.social ?? 0.5);
    } catch {
      /* 没切过人格/没有 bias 文件：按中性基线 */
    }
    const social = 0.55 * Number(d.social ?? 0.5) + 0.45 * biasSocial;
    return 0.5 * Number(d.curiosity ?? 0.5) + 0.3 * social + 0.2 * (1 - Number(d.rest ?? 0.5));
  }

  /** 主动行为的一次 tick：自动模式下自己决定发不发。
   * 决策链：开关 → 静默时段 → 日上限 → 选人 → 评分 → grounding → 发送。
   * 每一步都写 runtime/proactive-run.jsonl，卡住时能逐项查。
   */
  /** 承诺/分享的收件人：以「最近最常聊天的账号/平台」为准，而不是固定 platform3。 */
  private async ownerRelayTarget(): Promise<{ uid: string; platform: string; name: string } | null> {
    try {
      const cr = JSON.parse(fsRead(join(this.store.runtimeDir, 'creator.json'), 'utf8')) as Record<
        string,
        { uid?: string; name?: string }
      >;
      const counts = new Map<string, number>();
      try {
        const recent = await this.store.readArchiveRecent(600);
        for (const r of recent) {
          const row = r as Record<string, unknown>;
          const scope = String(row.scope_id ?? row.session_id ?? '');
          const plat = String(row.platform ?? '').trim() || (/^platform1:/i.test(scope) ? 'platform1' : /^platform3:/i.test(scope) ? 'platform3' : '');
          if (!plat || !cr[plat]?.uid) continue;
          counts.set(plat, (counts.get(plat) ?? 0) + 1);
        }
      } catch {
        /* 归档读不到就退回固定顺序 */
      }
      const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
      for (const platform of [...ranked, 'platform3', 'platform1', 'platform4']) {
        const v = cr[platform];
        if (v?.uid && String(v.uid).trim()) return { platform, uid: String(v.uid), name: String(v.name ?? '') };
      }
    } catch {
      /* 没有 creator.json 就没有明确的收件人 */
    }
    return null;
  }

  async proactiveTick(now = Date.now(), opts: { quietOverride?: boolean } = {}): Promise<Record<string, unknown>> {
    const v = (await this.settings.load()).values;
    const write = (row: Record<string, unknown>) => {
      try {
        const file = join(this.store.runtimeDir, 'proactive-run.jsonl');
        appendFileSync(file, JSON.stringify({ at: now, ...row }) + '\n', 'utf8');
        // 这是「每次 tick 都写一行」的排障日志，不滚动会一直长（已见 0.95MB）。
        rotateJsonl(file, 2 * 1024 * 1024, 800);
      } catch {
        /* ignore */
      }
    };
    // 驱力要按真实 Δt 累积：没人说话时也要涨（以前只在 runTurn 里 tick，静默一天驱力就冻住了）
    try {
      await this.advanceState();
      await this.persistState();
    } catch {
      /* 状态推进失败不阻断本轮判断 */
    }
    const mode = String(v['proactive.mode'] ?? 'act_within_envelope');
    const auto = v['proactive.auto'] === true;
    const drive = this.drive.value as unknown as Record<string, number>;
    const parts = {
      curiosity: Number(drive.curiosity ?? 0.5),
      social: Number(drive.social ?? 0.5),
      play: Number(drive.play ?? 0.5),
      rest: Number(drive.rest ?? 0.5),
    };
    let agency: Awaited<ReturnType<typeof readAgencyContext>> | null = null;
    try {
      agency = await readAgencyContext(this);
    } catch {
      /* 决策层读不到就只用驱力（不让主动链路整条断掉） */
    }
    const base = { mode, auto, drive: parts, persona: agency?.persona.name ?? '', at: now };
    if (!auto) {
      write({ ...base, decision: 'auto_off' });
      return { ...base, skipped: 'auto_off', nextCheck: null };
    }
    // 静默时段只禁「主动找人」（私聊/群聊）：刷视频、整理记忆、发动态不受影响
    // 多段/跨天/分场景由 quiet.ts 统一判定（设置项 quiet.hours + quiet.applyTo*）
    if (!opts.quietOverride && (await this.quietNow(v, 'proactive', now))) {
      write({ ...base, decision: 'quiet_hours' });
      return { ...base, skipped: 'quiet_hours' };
    }
    if (v['proactive.type.dm'] !== true || (v['proactive.app.platform3'] !== true && v['proactive.app.platform1'] !== true)) {
      write({ ...base, decision: 'switches_off' });
      return { ...base, skipped: 'switches_off' };
    }

    // ---- 社交疲劳 / 断点锁 / 情绪长尾 ----
    let blocked = false;
    let lastProactiveAt = 0;
    let lastSeenAt = 0;
    let fatigue = 0;
    let silenceUntil = 0;
    let grudgeActive = false;
    try {
      const { MoodBook } = await import('./mood.ts');
      const mood = new MoodBook(this.store.memoryRoot);
      await mood.settleIgnored(now, { silenceHours: Number(v['mood.silenceHours'] ?? 48) });
      const ms = await mood.load();
      blocked = ms.blockedUntilReply === true;
      silenceUntil = Number(ms.silenceUntil ?? 0);
      fatigue = Number(ms.fatigue ?? 0);
      lastProactiveAt = ms.lastProactiveAt;
      lastSeenAt = ms.lastSeenAt;
      grudgeActive = Number(ms.grudgeUntil ?? 0) > now;
    } catch {
      /* ignore */
    }
    // 睡着的时候不主动找人——这不是"闸"，是她自己的作息（旧实现里睡眠档只影响 tick，从不管出站）。
    // 用**传入的 now** 算节律（不要用墙上时钟）：定时任务/测试会传模拟时间。
    const circNow = this.circadian(v, now);
    const pvNow = presenceValues(v);
    const restNow = Number(this.drive.value.rest ?? 0.5);
    if (shouldSleep(restNow, circNow, { sleepRest: pvNow.sleepRest, deepSleepRest: pvNow.deepSleepRest })) {
      write({ ...base, decision: 'sleeping', rest: restNow, circadian: circNow });
      return { ...base, skipped: 'sleeping', rest: restNow };
    }
    if (silenceUntil > now) {
      write({ ...base, decision: 'fatigue_silence', silenceUntil, fatigue });
      return { ...base, skipped: 'fatigue_silence', silenceUntil, fatigue };
    }
    if (blocked) {
      // 跨天保底：前一天主动过、超过 20 小时没人接 → 解除一次锁（每天最多保底一次）
      const stale = lastProactiveAt > 0 && now - lastProactiveAt > 20 * 3_600_000;
      if (stale && v['proactive.dailyGuarantee'] !== false) {
        try {
          const { MoodBook } = await import('./mood.ts');
          await new MoodBook(this.store.memoryRoot).clearLocks(now);
          blocked = false;
          write({ ...base, decision: 'stale_lock_unlock', lastProactiveAt });
        } catch {
          /* ignore */
        }
      }
    }
    // 承诺优先：别人托她带话/找人，她答应过就要真的去说；不受冲动分与当日额度影响。
    try {
      const due = dueRelays(this.store.runtimeDir, now);
      if (due.length) {
        const it = due[0];
        const shareProb = Math.max(0, Math.min(1, Number(v['proactive.relayShareProb'] ?? 0.5)));
        if (Math.random() > shareProb) {
          updateRelay(this.store.runtimeDir, it.id, { dueAt: now + 2 * 3_600_000 });
          write({ ...base, decision: 'relay_hold', relay: it.id });
        } else {
          const target = await this.ownerRelayTarget();
          if (!target) {
            write({ ...base, decision: 'relay_no_target', relay: it.id });
          } else {
            const who = String(it.fromName ?? '').trim().slice(0, 20) || '有个人';
            const text = `${who}托我带句话：${it.ask}`;
            write({ ...base, decision: 'relay_attempt', relay: it.id, target: target.uid, platform: target.platform });
            const sent = await this.deliverText({
              platform: target.platform,
              chatId: target.uid,
              uid: target.uid,
              nameHint: target.name,
              text,
            });
            if (sent.ok) {
              updateRelay(this.store.runtimeDir, it.id, { status: 'done', doneAt: now });
              write({ ...base, decision: 'relay_sent', relay: it.id, target: target.uid });
              return { ...base, decision: 'relay_sent', sent: true, relay: it.id };
            }
            const attempts = it.attempts + 1;
            updateRelay(this.store.runtimeDir, it.id, {
              attempts,
              lastError: sent.error,
              status: attempts >= 3 ? 'failed' : 'accepted',
              dueAt: now + 30 * 60_000,
            });
            write({ ...base, decision: 'relay_failed', relay: it.id, reason: sent.error, attempts });
          }
        }
      }
    } catch (e) {
      write({ ...base, decision: 'relay_error', error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    }

    if (blocked) {
      // 发过一条没回 → 锁死，绝无第二条（不再有创建者 24h 绕过）
      write({ ...base, decision: 'awaiting_reply', fatigue });
      return { ...base, skipped: 'awaiting_reply', fatigue };
    }

    // ---- 当日计数（按本地日期：跨过 0 点就算新的一天；不再用「24 小时内」把昨天算进来）----
    const today = localDayKey(now);
    await this.maintainProactiveQueue(now).catch(() => undefined);
    const q = this.queue().list();
    const sentToday = q.filter((p) => p.state === 'sent' && localDayKey(Number(p.lastRecheckAt ?? p.planAt ?? 0)) === today).length;
    // 不发就不发：由冲动分（社交驱力/PAD/疲劳）决定；连发太多会触发 MoodBook 的疲劳与断点锁，不写死次数。
    const hourNow = new Date(now).getHours();
    // 「一天没主动」保底：正常在 14–22 点触发；如果已经超过 20 小时没联系过，
    // 早上（静默时段之外）也允许保底一次，避免白天一直卡在阈值下面、到晚上才想起来。
    // 没有任何联系记录时 last* 都是 0：不能拿「从 1970 年算起」当依据，否则对陌生人也会触发保底。
    const lastTouch = Math.max(Number(lastSeenAt ?? 0), Number(lastProactiveAt ?? 0));
    const longSilence = lastTouch > 0 && (now - lastTouch) / 3_600_000 >= 20;
    const guarantee = v['proactive.dailyGuarantee'] !== false && sentToday === 0 && (longSilence || (hourNow >= 14 && hourNow < 22));

    // ---- 情绪/驱力累积的冲动（固定轮询只负责检查，不直接触发）----
    const emo = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
    const valence = Number(emo?.p ?? 0);
    const arousal = Number(emo?.a ?? 0);
    // 新人物卡 / 从没联系过时 last* 都是 0，旧算法会算出「49 万小时没联系」，冲动分永远虚高；
    // 没有记录时按 24 小时算，最多按 7 天封顶。
    const hoursSinceContact = lastTouch > 0 ? Math.min(168, Math.max(0, (now - lastTouch) / 3_600_000)) : 24;
    // 人格社交基线：她本来就黏人（社交基线高）还是本来就克制（社交基线低），
    // 不该被同一套公式抹平；当前社交驱力仍然占大头，基线只做 45% 的牵引。
    const personaSocial = Number(agency?.persona.socialBaseline ?? 0.5);
    const sociability = Number(agency?.persona.sociability ?? 0.5);
    const effectiveSocial = 0.55 * parts.social + 0.45 * personaSocial;
    const impulse =
      0.42 * effectiveSocial +
      0.26 * Math.min(1, hoursSinceContact / 6) +
      0.12 * Math.max(0, arousal) +
      0.08 * Math.max(0, valence) +
      0.12 * parts.play -
      0.22 * parts.rest -
      // 情绪长尾：还在为刚才那句话不舒服，就少一点"想找你"的冲动（不是硬闸，允许保底）
      (grudgeActive ? 0.1 : 0);
    // 外放/黏人的人门槛略低一点；克制的人要更确定才开口（仍受阈值与疲劳共同约束）
    const baseThreshold = Number(v['proactive.impulseThreshold'] ?? 0.35);
    const impulseThreshold = Math.max(0.15, Math.min(0.9, baseThreshold * (1.05 - 0.3 * sociability)));
    const impulseDetail = {
      ...base,
      impulse: Math.round(impulse * 1000) / 1000,
      impulseThreshold,
      effectiveSocial: Math.round(effectiveSocial * 1000) / 1000,
      personaSocial: Math.round(personaSocial * 1000) / 1000,
      sociability: Math.round(sociability * 1000) / 1000,
      hoursSinceContact: Math.round(hoursSinceContact * 10) / 10,
      valence: Math.round(valence * 100) / 100,
      arousal: Math.round(arousal * 100) / 100,
      fatigue,
      grudge: grudgeActive,
      guarantee,
      sentToday,
    };
    if (valence <= -0.35) {
      // 低落不想主动；疲惫由 impulse 里的 -0.25×rest 自然压低，不做绝对闸（否则驱力饱和时永远不发）
      write({ ...impulseDetail, decision: 'low_mood' });
      return { ...impulseDetail, skipped: 'low_mood' };
    }
    if (impulse < impulseThreshold && !guarantee) {
      write({ ...impulseDetail, decision: 'impulse_below' });
      return { ...impulseDetail, skipped: 'impulse_below' };
    }

    const { pickOutreachTarget, outreachScore, pickVideoForShare, shareVideoToTarget, judgeShare } = await import('./outreach.ts');
    // 只在她「开着的平台」里选人：平台3 关了就绝不选 平台3 卡再撞 platform_disabled。
    // 平台2 还多一道「应用总闸」：平台2 默认只做「收」，用户没在矩阵里单独打开就绝不主动找人
    // （否则 平台2 创建者卡因为"最久没聊"分数最高，会被反复选中往 平台2 私信）。
    const enabledPlatforms: string[] = [];
    for (const p of ['platform3', 'platform1', 'platform2', 'platform4']) {
      if (!(await this.platformEnabled(p))) continue;
      if (p === 'platform2' && v['proactive.app.platform2'] !== true) continue;
      enabledPlatforms.push(p);
    }
    const target = await pickOutreachTarget(this, {
      creatorShare: guarantee ? 1 : Number(v['proactive.creatorShare'] ?? 0.7),
      allowedPlatforms: enabledPlatforms,
    });
    if (!target) {
      write({ ...impulseDetail, decision: 'no_person_card', enabledPlatforms });
      return { ...impulseDetail, skipped: 'no_person_card', enabledPlatforms };
    }
    // 平台总开关：停用后绝不在该平台发任何消息（含兜底）
    if (!(await this.platformEnabled(String(target.card.platform)))) {
      write({ ...impulseDetail, decision: 'platform_disabled', platform: target.card.platform });
      return { ...impulseDetail, skipped: 'platform_disabled', platform: target.card.platform };
    }
    /** 实际送达的 uid/平台（跨平台兜底后会变）：MoodBook 与「今日已联系」都要记实际那头 */
    let sentTo = { uid: String(target.card.uid), platform: String(target.card.platform) };
    // 跨平台防轰炸：今天已经在任一平台主动找过创建者 → 其它平台今天都不许再找创建者
    const contactFile = join(this.store.runtimeDir, 'proactive-contact.json');
    let contact: { day?: string; platforms?: string[] } = {};
    try {
      contact = JSON.parse(fsRead(contactFile, 'utf8')) as typeof contact;
    } catch {
      contact = {};
    }
    const dayKey = localDayKey(now);
    // 每日保底：创建者今天联系过，但当天还没走保底发送 → 放行一次（每天最多一次）。
    // 关键修复：以前只看 guaranteed:true 且不区分日期，一旦某天写过就永远不再保底；
    // 现在按「本地日期」记账，发送失败 45 分钟后允许再试一次（没发出去不算用掉）。
    const g = contact as { guaranteedDay?: string; guaranteedFailedAt?: number; guaranteedAt?: number };
    const guaranteeToday =
      v['proactive.dailyGuarantee'] !== false &&
      (g.guaranteedDay !== dayKey || (Number(g.guaranteedFailedAt ?? 0) > 0 && now - Number(g.guaranteedFailedAt) > 45 * 60_000));
    if (target.isCreator && contact.day === dayKey && Array.isArray(contact.platforms) && contact.platforms.length) {
      if (!guaranteeToday) {
        write({ ...impulseDetail, decision: 'creator_contacted_today', platforms: contact.platforms });
        return { ...impulseDetail, skipped: 'creator_contacted_today', platforms: contact.platforms };
      }
      try {
        fsWrite(contactFile, JSON.stringify({ ...contact, guaranteed: true, guaranteedDay: dayKey, guaranteedAt: g.guaranteedAt ?? now, guaranteedFailedAt: g.guaranteedFailedAt ?? 0 }));
        write({ ...impulseDetail, decision: 'daily_guarantee_forced', platforms: contact.platforms, retry: Boolean(g.guaranteedFailedAt) });
      } catch { /* 写失败也继续发一次 */ }
    }
    const freshness = Math.min(1, (now - target.card.lastSeenAt) / 3_600_000 / 12);
    const scored = outreachScore({ pulse: (await import('./outreach.ts')).readActivePulse(this.store.runtimeDir),
      isCreator: target.isCreator,
      interactionCount: target.card.interactionCount,
      driveScore: this.proactiveDriveScore(),
      freshness,
    });
    const score = scored.score;
    const threshold = Number(v['proactive.scoreThreshold'] ?? 0.35);
    const detail = { ...impulseDetail, target: target.card.personId, platform: target.card.platform, isCreator: target.isCreator, score, threshold, parts2: scored.parts, guarantee };
    if (score < threshold && !guarantee) {
      write({ ...detail, decision: 'below_threshold' });
      return { ...detail, skipped: 'below_threshold' };
    }

    // 复读机修复：开场白只能用最近 N 天的新记忆/热记忆，且不能是上次用过的那句；没新事就不发。
    const freshDays = Number(v['proactive.freshMemoryDays'] ?? 3);
    const freshWindow = freshDays * 86_400_000;
    const mem = this.store.memorySince(Date.now() - freshWindow, 200);
    const moodSaid = new Set<string>();
    try {
      const { MoodBook } = await import('./mood.ts');
      const ms = await new MoodBook(this.store.memoryRoot).load();
      for (const s of ms.said) moodSaid.add(String(s.text ?? '').slice(0, 24));
    } catch {
      /* ignore */
    }
    // 锚定顺序（硬约束）：① 决策卡本人 → ② 本人私聊作用域；群聊 / 他人 / 测试轮次一律排除
    const { pickGroundingMemories, fallbackOpener } = await import('./grounding.ts');
    const { sanitizeOutbound } = await import('./outbound.ts');
    const gp = pickGroundingMemories(
      mem as never,
      { uid: target.card.uid, platform: String(target.card.platform), isCreator: target.isCreator },
      // includeSelf：把她自己的生活（刷到的视频观后感 / 她自己说过的话 / 承诺）也当开场由头。
      // 此前这些条目的 subject 是 null 或 self，被锚定过滤一律判成「别人的事」→ 她刷了一晚上
      // 视频，却永远不会因此来找你说一句。
      { now, freshDays, limit: 6, excludeTexts: moodSaid, includeSelf: true },
    );
    const fresh = gp.picked;
    // 自己的近况只对创建者用（不对普通网友拿自己的生活当话题）
    const selfTopics = target.isCreator ? (gp.selfTopics ?? []) : [];
    void freshWindow;
    write({ ...detail, groundingPick: { picked: fresh.map((m) => m.id), self: selfTopics.map((m) => m.id), rejected: gp.rejected.slice(0, 20) } });
    let action: 'chat' | 'share' | 'greeting' = fresh.length || selfTopics.length ? 'chat' : target.isCreator ? 'greeting' : 'none';
    // 创建者、没有新记忆时优先尝试分享视频（保底当天也要先试分享，不能永远只发模板开场白）。
    // 分享拿不到/不匹配/掷骰没过就退回人格化问候 —— 不再直接跳过，保证至少有一句话。
    if (!fresh.length && !selfTopics.length && target.isCreator) action = 'share';
    // 2026-11-24 用户口径：以前「有话可说」就永远走 chat，私信里再也不出现「分享一个视频」。
    // 现在即使有话说，也按 proactive.dmShareProb 掷一次骰，命中就改成「分享视频 + 一句今天的事」。
    else if (target.isCreator && v['proactive.type.share'] !== false) {
      const p = Math.max(0, Math.min(1, Number(v['proactive.dmShareProb'] ?? 0.35)));
      if (Math.random() < p) action = 'share';
    }
    if (action === 'none') {
      // 没有新记忆又不熟的人：不硬找话题（对创建者永远保底问候，见上）
      write({ ...detail, decision: 'no_fresh_memory' });
      return { ...detail, skipped: 'no_fresh_memory' };
    }
    let text = '';
    let via = '';
    let error = '';
    let sent = false;
    let usedId: string | null = null;
    const greetingText = (): string => (agency ? personaOpenerFallback(agency) : fallbackOpener(now));
    // 没有新记忆时也别退回固定模板：让模型只凭人格写一句（失败才用模板兜底）。
    const bareOpener = async (): Promise<string> => {
      try {
        const t = await this.composeProactiveOpener([], { isCreator: target.isCreator, platform: String(target.card.platform), uid: String(target.card.uid) });
        return t.trim() || greetingText();
      } catch {
        return greetingText();
      }
    };
    // propose_only：只生成候选进队列，一个字都不发。
    // 旧实现里 mode 只写进返回值与日志、从不拦发送——「只提议」其实会直接发出去。
    if (mode === 'propose_only') {
      let draft = '';
      if (fresh.length) {
        usedId = fresh[0].id;
        draft = await this.composeProactiveOpener(fresh.map((m) => ({ text: m.text })), { isCreator: target.isCreator, platform: String(target.card.platform), uid: String(target.card.uid) });
      } else if (selfTopics.length) {
        usedId = selfTopics[0].id;
        draft = await this.composeProactiveOpener(selfTopics.map((m) => ({ text: m.text })), { isCreator: target.isCreator, selfTopic: true, platform: String(target.card.platform), uid: String(target.card.uid) });
      } else if (action === 'share') {
        const video = await pickVideoForShare(this);
        draft = video ? `刷到《${video.title}》，觉得你会想看。` : await bareOpener();
      } else {
        draft = await bareOpener();
      }
      const prop = await this.queue().enqueue({
        trigger: 'drive',
        reason: `自动提议（propose_only）：${target.card.displayAlias}${target.isCreator ? '· 创建者' : ''}；score=${score}`,
        citations: usedId ? [usedId] : [`person:${target.card.personId}`],
        planAt: now,
        platform: target.card.platform as never,
        sessionId: `${target.card.platform}:${target.card.uid}`,
        type: 'dm',
        text: draft,
        score,
      } as never);
      write({ ...detail, decision: 'proposed_only', proposalId: prop.id ?? null, action, text: draft });
      return { ...detail, sent: false, skipped: 'proposed_only', proposalId: prop.id ?? null, text: draft, action, mode };
    }
    if (action === 'share') {
      // 真正的每日分享上限：proactive.videoShareDailyCap（以前是死配置，问题 25）
      const shareCap = Math.max(0, Number(v['proactive.videoShareDailyCap'] ?? 1));
      const shareQuota = join(this.store.runtimeDir, 'quota-share-video.json');
      let shareUsed = 0;
      try {
        const q = JSON.parse(fsRead(shareQuota, 'utf8')) as { day?: string; used?: number };
        if (q.day === dayKey) shareUsed = Math.max(0, Number(q.used ?? 0));
      } catch {
        shareUsed = 0;
      }
      if (shareUsed >= shareCap) {
        write({ ...detail, decision: 'share_daily_cap', used: shareUsed, cap: shareCap });
        action = 'greeting';
        text = await bareOpener();
      } else {
        const video = await pickVideoForShare(this);
        const judge = video ? await judgeShare(this, target, video) : null;
        const diceHit = judge?.ok ? Math.random() <= judge.prob : false;
        if (video && judge?.ok && diceHit) {
          const r = await shareVideoToTarget(this, target, video, {
            // 分享时带上「她今天的事」，让她说得出"我今天在干嘛"，而不只是转发一个视频
            selfToday: selfTopics.map((m) => String(m.text ?? '')).filter(Boolean),
          });
          this.lastScrubAt = Date.now();
          text = r.text;
          via = r.via ?? '';
          error = r.error ?? '';
          sent = r.ok;
          detail.video = video.itemId;
          if (sent) {
            try {
              fsWrite(shareQuota, JSON.stringify({ day: dayKey, used: shareUsed + 1 }), 'utf8');
            } catch {
              /* ignore */
            }
          }
        } else {
          write({ ...detail, decision: video ? (judge?.ok ? 'share_dice' : 'share_not_matching') : 'share_no_feed' });
          action = 'greeting';
          text = await bareOpener();
        }
      }
    } else {
      // 没有新记忆不等于不能说话：按人格与当前心情自己起个话头（不再因为 hot 变量崩溃/直接跳过）
      if (fresh.length) {
        usedId = fresh[0].id;
        text = await this.composeProactiveOpener(fresh.map((m) => ({ text: m.text })), { isCreator: target.isCreator, platform: String(target.card.platform), uid: String(target.card.uid) });
      } else if (selfTopics.length) {
        // 用「我自己最近在干嘛」开口：她刷到的东西 / 她自己画过的东西 / 她自己答应过的事
        usedId = selfTopics[0].id;
        detail.selfTopic = true;
        text = await this.composeProactiveOpener(selfTopics.map((m) => ({ text: m.text })), { isCreator: target.isCreator, selfTopic: true, platform: String(target.card.platform), uid: String(target.card.uid) });
      } else {
        text = await bareOpener();
      }
    }
    // 发送前统一清洗：未解析的 CQ 码 / base64 / file 句柄一律不带出去
    const cleaned = sanitizeOutbound(text);
    text = cleaned.text;
    if (cleaned.removed.length) {
      write({ ...detail, decision: 'outbound_sanitized', removed: cleaned.removed });
    }
    if (!text.trim()) {
      write({ ...detail, decision: 'empty_after_sanitize' });
      return { ...detail, skipped: 'empty_after_sanitize' };
    }
    // ── 纯表情：命中决策就**不发文字**，把表情包真的推进发送队列（平台3 image 段 / 平台1 image 段 / 平台2图片私信）──
    try {
      const r = await maybeSendEmojiOnly(this, {
        platform: String(target.card.platform),
        uid: String(target.card.uid),
        text,
      });
      if (r.hit && r.ok) {
        // 纯表情也是一次主动打扰：必须计入当日次数、置「等回复」锁、更新创建者联系日，
        // 否则会 20 分钟内连发表情、2 秒后又补一段文字（问题 7）。
        try {
          const { MoodBook } = await import('./mood.ts');
          await new MoodBook(this.store.memoryRoot).onProactiveSent(String(target.card.uid), '[表情]', now);
        } catch {
          /* ignore */
        }
        if (target.isCreator) {
          const platforms = Array.from(new Set([...(contact.day === dayKey ? contact.platforms ?? [] : []), String(target.card.platform)]));
          try {
            fsWrite(contactFile, JSON.stringify({ day: dayKey, platforms, at: now, guaranteedDay: dayKey, guaranteedFailedAt: 0 }, null, 1), 'utf8');
          } catch {
            /* ignore */
          }
        }
        try {
          const propEmoji = await this.queue().enqueue({ trigger: 'drive', reason: `自动主动（表情）：${target.card.displayAlias}`, citations: [usedId ?? 'sticker'], planAt: now, platform: target.card.platform as never, sessionId: `${target.card.platform}:${target.card.uid}`, type: 'dm', text: '[表情]', score } as never);
          if (propEmoji.ok && propEmoji.id) await this.queue().markSent(propEmoji.id);
        } catch {
          /* 记账失败不影响已经发出的表情 */
        }
        write({ ...detail, decision: 'sent', action: 'sticker', sticker: r.stickerId ?? null, emojiOnly: true, via: r.via ?? null });
        return { ...detail, sent: true, via: r.via ?? String(target.card.platform), action: 'sticker', text: '', grounded: false, sticker: r.stickerId ?? null, emojiOnly: true };
      }
      if (r.hit) write({ ...detail, decision: r.error === 'no_sticker_match' ? 'emoji_only_no_match' : 'sticker_failed', action: 'sticker', emojiOnly: true, error: r.error ?? null });
    } catch {
      /* 表情决策失败不影响文字路径 */
    }
    // 发送：统一走 deliverText —— 连发决策（PAD/驱力/人格）+ 平台真实发送队列
    let burstInfo: { parts: number; burst: string[]; reason: string } = { parts: 0, burst: [], reason: '' };
    if (action !== 'share' && text) {
      const d = await this.deliverText({
        platform: String(target.card.platform),
        chatId: String(target.card.uid),
        uid: String(target.card.uid),
        nameHint: target.card.displayAlias,
        text,
      });
      sent = d.ok;
      via = d.via ?? String(target.card.platform);
      error = d.error ?? '';
      burstInfo = { parts: d.parts, burst: d.burst, reason: d.burstReason };
      // 偶尔用她自己的声线补一条语音（合成/发送失败不影响文字已经送达）
      if (d.ok && Math.random() < Math.max(0, Math.min(1, Number(v['voice.replyVoiceProb'] ?? 0.12)))) {
        const vr = await this.sendVoiceReply({
          platform: String(target.card.platform),
          uid: String(target.card.uid),
          text,
          isOwner: target.isCreator,
        }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        write({ ...detail, decision: vr.ok ? 'voice_sent' : 'voice_failed', voiceError: vr.ok ? null : (vr as { error?: string }).error ?? null });
      }
    }
    // 发送失败 + 创建者 → 跨平台兜底（平台3 平台3桥 网络异常时改走平台1 IM），用平台1创建者卡而不是 平台3 uid
    if (!sent && target.isCreator && (await this.platformEnabled('platform1'))) {
      try {
        const cards2 = (await new PersonBook(this.store.memoryRoot).cards()).filter((c) => c.status === 'creator' && c.platform === 'platform1');
        const dc = cards2[0];
        if (dc) {
          const fb = await this.deliverText({
            platform: 'platform1',
            chatId: String(dc.uid),
            uid: String(dc.uid),
            nameHint: dc.displayAlias,
            text,
          });
          if (fb.ok) {
            sent = true;
            via = 'platform1-im-fallback';
            error = '';
            sentTo = { uid: String(dc.uid), platform: 'platform1' };
            burstInfo = { parts: fb.parts, burst: fb.burst, reason: fb.burstReason };
          }
        }
      } catch {
        /* keep original error */
      }
    }
    if (sent) {
      try {
        const { MoodBook } = await import('./mood.ts');
        await new MoodBook(this.store.memoryRoot).onProactiveSent(sentTo.uid, text, now);
      } catch {
        /* ignore */
      }
      if (target.isCreator) {
        const platforms = Array.from(new Set([...(contact.day === dayKey ? contact.platforms ?? [] : []), sentTo.platform]));
        try {
          fsWrite(contactFile, JSON.stringify({ day: dayKey, platforms, at: now, guaranteedDay: dayKey, guaranteedFailedAt: 0 }, null, 1), 'utf8');
        } catch {
          /* ignore */
        }
      }
      await this.queue().enqueue({ trigger: 'drive', reason: `自动主动：${target.card.displayAlias}`, citations: usedId ? [usedId] : [], planAt: now, platform: target.card.platform as never, sessionId: `${target.card.platform}:${target.card.uid}`, type: 'dm', text, score } as never);
      const added = this.queue().list()[0];
      if (added) await this.queue().markSent(added.id);
    } else if (target.isCreator && g.guaranteedDay === dayKey) {
      // 保底这次没发出去：记失败时间，45 分钟后允许再试，而不是当天彻底放弃
      try {
        fsWrite(contactFile, JSON.stringify({ ...contact, guaranteed: false, guaranteedDay: dayKey, guaranteedFailedAt: now }, null, 1), 'utf8');
      } catch { /* ignore */ }
    }
    await this.store.audit({ at: now, type: 'config', scope: 'proactive', detail: { action: sent ? 'auto_sent' : 'auto_failed', kind: action, via, error, target: target.card.personId, score, fresh: fresh.length, burst: burstInfo } });
    write({ ...detail, decision: sent ? 'sent' : 'send_failed', action, via, error, text, burst: burstInfo, grounding: usedId ? [usedId] : [] });
    return { ...detail, sent, via, error, text, action, burst: burstInfo, grounding: usedId ? [usedId] : [], skipped: sent ? null : 'send_failed' };
  }

  /** 手动解除防骚扰锁（用户明确要求“强制解除一次”时用） */
  async proactiveUnlock(): Promise<Record<string, unknown>> {
    const { MoodBook } = await import('./mood.ts');
    const s = await new MoodBook(this.store.memoryRoot).clearLocks();
    await this.store.audit({ at: Date.now(), type: 'config', scope: 'proactive', detail: { action: 'manual_unlock', blocked: s.blockedUntilReply } }).catch(() => undefined);
    return { ok: true, blockedUntilReply: s.blockedUntilReply, fatigue: s.fatigue, silenceUntil: s.silenceUntil };
  }

  /** 手动主动私信（真机测试/用户手动触发）：只发创建者，仍走评分，但不绕过安全锁 */
  async proactiveManual(platform: 'platform3' | 'platform1' | 'platform2', text?: string): Promise<Record<string, unknown>> {
    const v = (await this.settings.load()).values;
    const book = new PersonBook(this.store.memoryRoot);
    const cards = (await book.cards()).filter((c) => c.status === 'creator' && c.platform === platform);
    const card = cards[0];
    if (!card) return { ok: false, error: 'creator_card_not_found', platform };
    const scored = (await import('./outreach.ts')).outreachScore({ pulse: (await import('./outreach.ts')).readActivePulse(this.store.runtimeDir),
      isCreator: true,
      interactionCount: card.interactionCount,
      driveScore: this.proactiveDriveScore(),
      freshness: Math.min(1, (Date.now() - card.lastSeenAt) / 3_600_000 / 12),
    });
    const threshold = Number(v['proactive.scoreThreshold'] ?? 0.35);
    const msg = String(text ?? '').trim() || '在吗？今天突然想起你，过来看看。';
    let sent = false;
    let via = platform;
    let error = '';
    if (platform === 'platform3') {
      const { get平台3Bot } = await import('./channels.ts');
      const platform3 = get平台3Bot();
      if (platform3) {
        const r = await platform3.bridge.sendText({ scope: 'private', uid: card.uid, text: msg });
        sent = r.ok;
        error = r.error ?? '';
      } else error = 'platform3_channel_down';
    } else if (platform === 'platform1') {
      const { sendPlatform1Im } = await import('./platform1im.ts');
      const r = await sendPlatform1Im(card.uid, msg, card.displayAlias);
      sent = r.ok;
      via = r.via ?? 'platform1-im';
      error = r.error ?? '';
    } else {
      const { getIngest } = await import('./channels.ts');
      const ing = getIngest();
      if (ing) {
        const r = await ing.send('platform2', card.uid, card.uid, msg);
        sent = r.ok;
        error = r.error ?? '';
      } else error = 'ingest_down';
    }
    if (sent) {
      try {
        const { MoodBook } = await import('./mood.ts');
        await new MoodBook(this.store.memoryRoot).onProactiveSent(card.uid, msg, Date.now());
      } catch {
        /* ignore */
      }
    }
    await this.store.audit({ at: Date.now(), type: 'config', scope: 'proactive', detail: { action: sent ? 'manual_sent' : 'manual_failed', platform, via, error, score: scored.score, threshold } }).catch(() => undefined);
    return { ok: sent, platform, score: scored.score, threshold, passed: scored.score >= threshold, via, error: error || undefined, text: msg, uid: card.uid, isCreator: true };
  }

  /** 抽取待办：模型恢复后把兜底原话重新提炼，新事实 supersede 旧兜底条目 */
  async drainExtractQueue(max = 3): Promise<{ done: number; left: number }> {
    const tq = await import('./extractqueue.ts');
    const list = tq.pendingList(this.store.runtimeDir);
    let done = 0;
    for (const item of list.slice(0, Math.max(1, max))) {
      try {
        const v = await this.v();
        const cfg = await this.providerCfg(v);
        const { extractAtomicFacts } = await import('./factextract.ts');
        const ex = await extractAtomicFacts({ baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, timeoutMs: Math.min(20000, Number(cfg.timeoutMs ?? 20000)) }, item.text);
        if (!ex.ok || !ex.facts.length) {
          // 失败/空结果也要推进：累计 3 次就丢弃，否则这条会永远卡在队头（问题 29）。
          const n = tq.pendingBump(this.store.runtimeDir, item.id);
          if (n >= 3) {
            tq.pendingRemove(this.store.runtimeDir, item.id);
            await this.store.audit({ at: Date.now(), type: 'memory', scope: 'extract', detail: { action: 'pending_dropped', pending: item.id, attempts: n, why: ex.ok ? 'empty' : 'extract_failed' } }).catch(() => undefined);
          }
          continue;
        }
        const ids: string[] = [];
        // 兜底条目来自私聊/群聊时，主体必须仍是真实 uid；老队列里可能残留 owner/other/unknown，
        // 这类值不能当分区键（会把别人私聊的内容挂到 owner 名下）。
        const drainSubject =
          item.subjectId && !['unknown', 'owner', 'other'].includes(String(item.subjectId))
            ? String(item.subjectId)
            : item.scopeType === 'owner'
              ? 'owner'
              : null;
        const drainVisibility = item.scopeType === 'owner' ? 'owner_only' : 'scope';
        for (const f of ex.facts) {
          const m = await this.store.addMemory({
            text: f.text, kind: f.kind, layer: 'L1',
            scope_type: item.scopeType as never, scope_id: item.scopeId,
            visibility: drainVisibility, subject_id: drainSubject, subject_name: null,
            persona_id: null, source_refs: [], mention_time: Date.now(), event_time: null,
            valid_range: null, w0: 4, load_bearing: 0.6, flash: false,
            emotion: '平静', location: f.location, evidence_count: 1, recall_count: 0, derived: true,
          });
          ids.push(m.id);
        }
        for (const oldId of item.fallbackIds) for (const newId of ids) await this.store.supersede(oldId, newId).catch(() => undefined);
        tq.pendingRemove(this.store.runtimeDir, item.id);
        done++;
        await this.store.audit({ at: Date.now(), type: 'memory', scope: 'extract', detail: { action: 'pending_refined', pending: item.id, written: ids.length, upgradedFrom: item.fallbackIds.length } }).catch(() => undefined);
      } catch { /* 单条失败留待下次 */ }
    }
    return { done, left: Math.max(0, tq.pendingList(this.store.runtimeDir).length) };
  }

  /** 夜间巩固（两阶段 + 第三阶段：漂移/隐私复核/溯源）；可由控制台、CLI 或宿主定时器触发 */
  async consolidate(opts: { trigger?: 'manual' | 'scheduled'; catchup?: boolean } = {}): Promise<ConsolidationResult> {
    const out = await runConsolidation(this.store, {
      trigger: opts.trigger ?? 'manual',
      catchup: opts.catchup === true,
      // 真实提炼：把一簇 L1 原话交给主模型归纳成场景摘要；失败由 consolidate 侧降级
      summarize: async (texts: string[]) => this.summarizeScene(texts),
      // P1：L2 场景 → L3 长期认知（模型归纳，失败跳过，不假造）
      cognize: async (scenes) => this.cognizeScenes(scenes),
    });
    await this.distillAdaptive().catch(() => undefined);
    return out;
  }

  /** 人格非核心维度每天向基线缓慢回漂：老的变化会淡，核心 Kernel 永远不动。 */
  private async distillAdaptive(): Promise<void> {
    const v = (await this.settings.load()).values;
    if (v['persona.adaptiveDecay'] === false) return;
    const rate = Math.max(0.001, Math.min(0.05, Number(v['persona.adaptiveDecayRate'] ?? 0.01)));
    const personaId = await this.currentPersonaId();
    const marker = join(this.store.runtimeDir, 'adaptive-distill.json');
    const today = new Date().toISOString().slice(0, 10);
    try {
      const j = JSON.parse(fsRead(marker, 'utf8')) as { day?: string };
      if (j.day === today) return;
    } catch { /* 首次 */ }
    try {
      const dims = (await this.store.loadAdaptive(personaId)) as Record<string, number>;
      const next: Record<string, number> = { ...dims };
      let changed = 0;
      for (const [k, raw] of Object.entries(dims)) {
        const n = Number(raw);
        if (!Number.isFinite(n)) continue;
        const moved = Math.abs(n - 0.5) < 0.02 ? 0.5 : n + (0.5 - n) * rate;
        next[k] = Math.round(Math.max(0, Math.min(1, moved)) * 1000) / 1000;
        if (next[k] !== n) changed++;
      }
      if (changed) await this.store.saveAdaptive(next, personaId);
      fsWrite(marker, JSON.stringify({ day: today, at: Date.now(), rate, changed }), 'utf8');
      await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'adaptive-distill', rate, changed } }).catch(() => undefined);
    } catch { /* 蒸馏失败不影响巩固 */ }
  }

  /** L2 场景 → L3 认知：模型归纳用户稳定的模式/状态；失败返回空数组（不编造） */
  async cognizeScenes(scenes: Array<{ text: string; pointers: string[] }>): Promise<Array<{ text: string; pointers: string[] }>> {
    if (!scenes.length) return [];
    const v = await this.v();
    const cfg = await this.providerCfg(v);
    try {
      const body = scenes.slice(0, 18).map((x, i) => `${i + 1}. ${x.text}`).join('\n');
      const r = await chat(
        [
          { role: 'system', content: '你是长期记忆归纳器。把用户近期场景归纳成稳定、可复用的认知（偏好/习惯/关系/状态），不要编造；只输出 JSON，格式为 {"cognitions":[{"text":"..."}]}；每条 6–60 字，最多 6 条。' },
          { role: 'user', content: body },
        ],
        { ...cfg, maxTokens: 500, timeoutMs: Math.min(60_000, Number(cfg.timeoutMs ?? 30_000)) },
        { temperature: 0.2 },
      );
      if (r.offline) return [];
      const raw = String(r.text ?? '').replace(/```(?:json)?/gi, '').trim();
      const a = raw.indexOf('{');
      const b = raw.lastIndexOf('}');
      if (a < 0 || b <= a) return [];
      const j = JSON.parse(raw.slice(a, b + 1)) as { cognitions?: Array<{ text?: string }> };
      const ptr = [...new Set(scenes.flatMap((x) => x.pointers))].slice(0, 6);
      return (j.cognitions ?? [])
        .map((c) => ({ text: String(c.text ?? '').trim(), pointers: ptr }))
        .filter((c) => c.text.length >= 6 && c.text.length <= 120)
        .slice(0, 3);
    } catch {
      return [];
    }
  }

  /**
   * 场景归纳（L1 → L2）：由当前 provider 真实提炼，不是截断拼接。
   * 模型不可用时返回空串，调用方降级为规则摘要并如实标记 modelUsed=false。
   */
  async summarizeScene(texts: string[]): Promise<string> {
    const clean = texts.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 12);
    if (clean.length < 2) return '';
    try {
      const v = await this.v();
      const bound = await this.boundProviderId(await this.currentPersonaId(), v);
      const p = activeProviderFor(v, bound);
      const secrets = (await this.settings.load()).secrets;
      let key = secrets['provider.apiKey'];
      try {
        const map = JSON.parse(secrets['providers.keys'] ?? '{}') as Record<string, string>;
        key = map[p.id] || key;
      } catch { /* ignore */ }
      const r = await chat(
        [
          {
            role: 'system',
            content:
              '你是记忆整理员。把多条零散记忆归纳成一段第三人称中文**事实**摘要，60–140 字：' +
              '只写素材里出现过的：谁说了什么、做了什么、情绪怎么变、关系有什么变化。' +
              '严禁补写素材里没有的场景细节：地点（家里/便利店/街上/医院/公司…）、天气与时间、衣着、道具和食物、' +
              '周围的人与声音，素材没提就不许出现；也不要叙事化和文学描写（"身着…""坐在…前发呆"）。' +
              '事实不够就写短一点，宁可只说两句话。不写"根据记忆"之类的元话术。只输出摘要正文。',
          },
          { role: 'user', content: clean.map((t, i) => `${i + 1}. ${t}`).join('\n') },
        ],
        { baseUrl: p.baseUrl, model: p.model, apiKey: key, timeoutMs: 45_000, maxTokens: 320 },
        { temperature: 0.2 },
      );
      const text = String(r.text ?? '').trim().replace(/^["'「【]+|["'」】]+$/g, '');
      // 2026-11-27（主人反馈）：摘要里编出「便利店收银台 / 女仆装 / 小周」这种素材里根本没有的场景，
      // 一旦写进记忆库就会被后面当成"她真经历过"引用。命中虚构词直接作废（不入库，按失败记账，下次重试）。
      if (text && looksFabricated(text, clean).length) return '';
      return r.offline || text.length < 8 ? '' : text.slice(0, 400);
    } catch {
      return '';
    }
  }



  async consolidationInfo(): Promise<ConsolidationResult | null> {
    return lastConsolidation(this.store);
  }

  /** 三信号身份验证（UID / 行为指纹 / 历史事实） */
  async verifyIdentity(input: IdentityInput): Promise<IdentityResult> {
    const r = await verifyIdentity(this.store, input);
    return r;
  }

  async listPersons(): Promise<Array<Record<string, unknown>>> {
    const persons = await this.store.loadPersons();
    return Object.values(persons).sort((a, b) => b.last_seen - a.last_seen);
  }

  /**
   * 语料导出：只导出已过闸的文本（会话正文），不改动 L0。
   * format=jsonl 保留结构；format=csv 便于外部工具。
   */
  async exportCorpus(opts: { format?: 'jsonl' | 'csv'; since?: number; until?: number; sessionIds?: string[] } = {}): Promise<string> {
    const all = await this.store.readArchive();
    const rows = all.filter((r) => {
      if (r.event) return false;
      if (r.gated === 'blocked') return false;
      if (opts.since && r.at < opts.since) return false;
      if (opts.until && r.at > opts.until) return false;
      if (opts.sessionIds?.length && !opts.sessionIds.includes(sessionOf(r))) return false;
      return true;
    });
    if ((opts.format ?? 'jsonl') === 'jsonl') {
      return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    }
    const esc = (s: string) => '"' + s.replace(/"/g, '""') + '"';
    const header = 'at,date,session_id,role,gated,scope_type,scope_id,text';
    const body = rows.map((r) =>
      [r.at, new Date(r.at).toISOString(), sessionOf(r), r.role, r.gated, r.scope_type, r.scope_id, r.text]
        .map((v, i) => (i === 0 ? String(v) : esc(String(v))))
        .join(','),
    );
    return [header, ...body].join('\n') + '\n';
  }

  /** 大屏：中枢/会话/队列/指标/任务/演化日志（2 秒轮询，只读） */
  async dashboard(): Promise<Record<string, unknown>> {
    const v = await this.v();
    const personaId = await this.currentPersonaId();
    const bindings = this.parseBindings(v);
    const bound = bindings[personaId]?.providerId || '';
    const provider = activeProviderFor(v, bound);
    const org = organizerConfig(v, (await this.settings.load()).secrets);
    const kernel = await this.persona.load();
    let sessions: Array<{ id: string; platform: string; name: string; scope: string; lastAt: number; hint: string }> = [];
    try {
      const list = (await this.store.loadSessions()).filter((s) => !s.deleted_at);
      sessions = list
        .sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
        .slice(0, 8)
        .map((s) => {
          let name = s.title || s.id;
          if (name.trim().startsWith('{')) {
            try {
              const j = JSON.parse(name) as { content?: string; text?: string; title?: string };
              name = String(j.content ?? j.text ?? j.title ?? '（通知）');
            } catch {
              const m = /"text"\s*:\s*"([^"]{0,40})/.exec(name);
              name = m ? m[1] : '（通知）';
            }
          }
          return { id: s.id, platform: String(s.platform ?? 'console'), name: name.slice(0, 40), scope: `${s.scope_type}:${s.scope_id}`, lastAt: Number(s.updated_at ?? 0), hint: s.message_count ? `${s.message_count} 条` : '' };
        });
    } catch {
      sessions = [];
    }
    let queue: { pending: Array<Record<string, unknown>>; count: number } = { pending: [], count: 0 };
    let proactiveToday = 0;
    try {
      const q = this.queue();
      await this.maintainProactiveQueue(Date.now());
      const all = q.list();
      proactiveToday = all.filter((p) => p.state === 'sent' && Date.now() - (p.lastRecheckAt ?? 0) < 86_400_000).length;
      const pending = all.filter((p) => p.state === 'queued' || p.state === 'revalidated');
      queue = {
        count: pending.length,
        pending: pending.slice(0, 8).map((p) => ({ id: p.id, platform: p.platform, reason: p.reason, planAt: p.planAt, type: p.type })),
      };
    } catch {
      /* 队列读不到就不显示 */
    }
    const tasks: Array<{ name: string; nextAt: number; note: string }> = [];
    let nextCheckAt = 0;
    try {
      const { proactiveStatus, swapLockActive } = await import('./channels.ts');
      const ps = proactiveStatus();
      nextCheckAt = ps.nextCheckAt || Date.now() + ps.intervalMin * 60_000;
      // 出图/唱歌期间主动循环会被锁挡住；把原因写在任务说明里，别让大屏只剩一句「已到期」
      const lock = await swapLockActive(this).catch(() => ({ active: false }));
      const suffix = lock.active ? '｜主模型借给 ComfyUI，暂停中' : !ps.running ? '｜循环未启动' : '';
      tasks.push({ name: '主动社交检查', nextAt: nextCheckAt, note: `每 ${ps.intervalMin || 20} 分钟检查一次冲动${suffix}` });
    } catch {
      /* ignore */
    }
    try {
      // 下次巩固时间取真实执行者（channels 的 consolidationLoop）的状态，而不是"到点会跑"的猜测；
      // 没有执行者（未启动通道）就不显示这条任务——避免大屏出现"今晚 03:00 巩固"的幽灵计划。
      let nextAt = 0;
      try {
        const { consolidateStatus } = await import('./channels.ts');
        const cs = consolidateStatus(this, v) as { nextAt?: number; lastTrigger?: string; lastRunAt?: number };
        nextAt = Number(cs.nextAt ?? 0);
      } catch {
        nextAt = 0;
      }
      if (nextAt > Date.now()) {
        tasks.push({ name: '自动巩固', nextAt, note: '记忆去重/漂移复核/隐私复核，跑完顺带做进化判定' });
      }
    } catch {
      /* ignore */
    }
    tasks.push({ name: '私信轮询', nextAt: Date.now() + 15_000, note: '平台2/平台1入站每 15 秒' });
    const evolution: Array<{ at: number; persona: string; text: string }> = [];
    try {
      const rows = fsRead(join(this.store.runtimeDir, 'evolution-log.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-40);
      for (const line of rows) {
        try {
          evolution.push(JSON.parse(line) as { at: number; persona: string; text: string });
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      /* 还没有演化日志 */
    }
    const emo = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
    const drv = this.drive.value as unknown as Record<string, number>;
    let archRows: Record<string, unknown>[] = [];
    try {
      const dashNow = Date.now();
      if (!this.dashCache || dashNow - this.dashCache.at > 2000) {
        this.dashCache = { at: dashNow, rows: (await this.store.readArchive()) as unknown as Record<string, unknown>[] };
      }
      archRows = this.dashCache.rows.filter((r) => r.role !== 'system_event' && !r.event);
    } catch {
      archRows = [];
    }
    let stream: Array<{ at: number; dir: 'in' | 'out'; platform: string; name: string; text: string; delivery?: string }> = [];
    const deliveryReceipts = loadDeliveryReceipts(this.store.runtimeDir);
    // 表情/贴纸的原始 JSON 以前被当正文落进 L0，控制台就把一整段参数显示成乱码。
    // 这里只做展示清洗：能从 JSON 里取到 text 就取，媒体类统一显示 [表情]/[非文本消息]。
    const cleanArchiveText = (input: unknown): string => {
      const s = String(input ?? '').replace(/\s+/g, ' ').trim();
      if (!/^[[{]/.test(s)) return s;
      try {
        const parsed = JSON.parse(s) as unknown;
        const o = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | null;
        const t = String(o?.['text'] ?? o?.['content'] ?? o?.['display_name'] ?? '').trim();
        if (t && !/^[[{]/.test(t)) return t;
        if (o && (o['emoji_type'] || o['image_id'] || o['sticker_id'] || Number(o['aweType']) === 501)) return '[表情]';
      } catch {
        /* 不是完整 JSON：按非文本处理 */
      }
      return '[非文本消息]';
    };
    stream = archRows.slice(-60).map((r) => {
      const raw = String(r.session_id ?? r.scope_type).split(':')[0] || 'console';
      // 平台3 的 session_id 历史格式是 private:<uid>，没有平台段；这里补成 platform3，大屏才好分栏
      const platform = ['platform3', 'platform1', 'platform2', 'platform4', 'console'].includes(raw) ? raw : raw === 'private' || raw === 'group' ? 'platform3' : raw;
      const seq = Number(r.seq ?? 0);
      // 回执键带日期：seq 每天从 1 重数，只用 seq 会把别的日子的失败串到今天群里。
      const receipt = seq > 0 ? deliveryReceipts[deliveryKey(seq, Number(r.at ?? 0))] : undefined;
      const failed = receipt?.status === 'failed';
      const isGroup = String(r.scope_type ?? '') === 'group' || String(r.session_id ?? '').includes(':group:');
      const sid = String(r.scope_id ?? '').split(':').pop() ?? '';
      return {
        at: r.at,
        dir: r.role === 'user' ? 'in' : 'out',
        platform,
        name: String(r.subject_name ?? '').trim() || (isGroup ? `群 ${sid.slice(0, 6)}…` : sid),
        text: `${failed ? '未送达 · ' : ''}${cleanArchiveText(r.text).slice(0, 80)}`,
        delivery: receipt?.status,
      };
    });
    // 历史库里已经存在的「通道归档 + 引擎归档」重复行：流里按同会话同文去重，
    // 中间可能夹着别人的一条消息，所以不能只比相邻行；30 秒窗口内保留第一次。
    const streamDedup: typeof stream = [];
    const streamSeen = new Map<string, number>();
    for (const row of stream) {
      const key = `${row.dir}|${row.platform}|${row.name}|${row.text}`;
      const prevAt = streamSeen.get(key);
      if (prevAt && Math.abs(Number(row.at) - prevAt) < 30_000) continue;
      streamSeen.set(key, Number(row.at) || Date.now());
      streamDedup.push(row);
    }
    stream = streamDedup;

    // ---- 记忆脉搏 ----
    const memItems = this.store.recentMemory(300);
    const allMemForCount = await this.store.scanAllMemory().catch(() => []);
    const liveMem = allMemForCount.filter((m) => !m.superseded_by);
    const totalMemories = liveMem.length || memItems.length;
    const dayStart = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    })();
    const todayNew = memItems.filter((m) => !m.cold && Number(m.mention_time) >= dayStart).length;
    const hotTop = [...memItems]
      .filter(
        (m) =>
          !m.cold &&
          !m.superseded_by &&
          m.kind !== 'media' &&
          !/^[\[{]/.test(String(m.text).trim()) &&
          !/CQ:|file=/.test(String(m.text)) &&
          String(m.text).trim().length >= 4,
      )
      .sort((a, b) => Number(b.recall_count ?? 0) - Number(a.recall_count ?? 0) || Number(b.mention_time) - Number(a.mention_time))
      .slice(0, 3)
      .map((m) => ({ text: String(m.text).slice(0, 34), kind: m.kind, recall: Number(m.recall_count ?? 0), at: Number(m.mention_time) }));
    let l0 = { bytes: 0, files: 0 };
    try {
      const dir = join(this.store.memoryRoot, 'archive');
      const files = fsReaddirSync(dir).filter((f) => f.endsWith('.jsonl'));
      let bytes = 0;
      for (const f of files) {
        try {
          bytes += fsStatSync(join(dir, f)).size;
        } catch {
          /* ignore */
        }
      }
      l0 = { bytes, files: files.length };
    } catch {
      l0 = { bytes: 0, files: 0 };
    }
    const layers = { hot: memItems.filter((m) => !m.cold).length, cold: memItems.filter((m) => m.cold).length };

    // ---- 关系网络 + 群聊活跃度 ----
    let relationships: {
      top: Array<{ name: string; platform: string; uid: string; interactions: number; familiarity: number }>;
      group: { activeGroups: number; messagesToday: number; topName: string; topCount: number };
    } = { top: [], group: { activeGroups: 0, messagesToday: 0, topName: '', topCount: 0 } };
    try {
      const cards = (await new PersonBook(this.store.memoryRoot).cards()).filter((c) => c.status !== 'merged');
      const top = cards
        .sort((a, b) => Number(b.interactionCount) - Number(a.interactionCount))
        .slice(0, 3)
        .map((c) => ({ name: c.displayAlias || c.uid, platform: c.platform, uid: c.uid, interactions: Number(c.interactionCount ?? 0), familiarity: Math.min(1, Number(c.interactionCount ?? 0) / 20) }));
      const groupRows = archRows.filter((r) => r.scope_type === 'group' && r.at >= dayStart);
      const byGroup = new Map<string, number>();
      for (const r of groupRows) byGroup.set(String(r.scope_id), (byGroup.get(String(r.scope_id)) ?? 0) + 1);
      const topG = [...byGroup.entries()].sort((a, b) => b[1] - a[1])[0];
      const topSession = topG ? sessions.find((s) => s.scope.endsWith(String(topG[0]).replace(/^[a-z0-9_]+:/i, ''))) : null;
      relationships = {
        top,
        group: { activeGroups: byGroup.size, messagesToday: groupRows.length, topName: topSession?.name || (topG ? String(topG[0]) : ''), topCount: topG?.[1] ?? 0 },
      };
    } catch {
      /* 没有身份卡就不显示 */
    }

    // ---- 节律（静默时段只禁主动找人；大屏上的「静默」文案沿用这个窗口）----
    const quietWindow = String(v['quiet.hours'] ?? v['proactive.quietHours'] ?? '23:00-08:00');
    const quiet = await this.quietNow(v, 'proactive', Date.now());
    const quietResumeAt = await (async () => {
      // 多段/跨天统一交给 quiet.ts；拿不到就退回旧单段解析
      try {
        const qm = (await import('./quiet.ts')) as unknown as { nextQuietEnd?: (vv: Record<string, unknown>, n: number) => number };
        if (typeof qm.nextQuietEnd === 'function') {
          const t = Number(qm.nextQuietEnd(v, Date.now()));
          if (Number.isFinite(t) && t > Date.now()) return t;
        }
      } catch {
        /* 回退 */
      }
      const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(v['proactive.quietHours'] ?? '23:00-08:00').trim());
      if (!m) return 0;
      const d = new Date();
      d.setHours(Number(m[3]), Number(m[4]), 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
      return d.getTime();
    })();
    // 高峰时段（白天降噪）：大屏要分开显示，不能把它和"夜间静默"混成一条
    const peakView = await (async () => {
      try {
        const pm = (await import('./peak.ts')) as unknown as {
          peakState?: (vv: Record<string, unknown>, n: number) => { enabled: boolean; active: boolean; until: number; label: string; errors: string[] };
        };
        if (typeof pm.peakState === 'function') return pm.peakState(v, Date.now());
      } catch {
        /* ignore */
      }
      return null;
    })();
    const rhythm = {
      proactiveToday,
      cap: Number(v['proactive.dailyCap'] ?? 2),
      nextAllowedAt: Math.max(0, quiet || peakView?.active ? (peakView?.active ? peakView.until : quietResumeAt) : nextCheckAt || Date.now()),
      quiet: { active: quiet, window: quietWindow, resumeAt: quietResumeAt },
      peak: peakView
        ? {
            enabled: peakView.enabled,
            active: peakView.active,
            until: peakView.until,
            label: peakView.label,
            errors: peakView.errors,
            local: (peakView as { local?: boolean }).local === true,
            skipped: (peakView as { skipped?: string | null }).skipped ?? null,
          }
        : { enabled: false, active: false, until: 0, label: '未开启', errors: [], local: false, skipped: null },
    };
    // 今日生活：私聊/刷视频/视频评论/回复评论各自独立计数，给大屏用。
    let watchToday = 0;
    try {
      for (const line of fsRead(join(this.store.runtimeDir, 'active-pulse.jsonl'), 'utf8').split('\n').filter(Boolean)) {
        try { const r = JSON.parse(line) as { at?: number; kind?: string }; if (r.kind === 'watch' && Number(r.at ?? 0) >= dayStart) watchToday++; } catch { /* ignore */ }
      }
    } catch { watchToday = 0; }
    let commentToday = 0;
    try {
      const rate = JSON.parse(fsRead(join(this.store.runtimeDir, 'platform1-public-comments.json'), 'utf8')) as { at?: number[] };
      commentToday = (rate.at ?? []).filter((t) => Number(t) >= dayStart).length;
    } catch { commentToday = 0; }
    let replyToday = 0;
    try {
      const rs = JSON.parse(fsRead(join(this.store.runtimeDir, 'comment-reply-state.json'), 'utf8')) as { daily?: { day?: string; count?: number } };
      // 必须和 commentpilot 的 localDayKey 同一口径：以前这里用 toISOString 的 UTC 日，
      // 凌晨 0–8 点会把「今天已回」读成 0，回评进度条看起来一直不涨。
      replyToday = rs.daily?.day === localDayKey() ? Number(rs.daily.count ?? 0) : 0;
    } catch { replyToday = 0; }
    const life = {
      private: { today: proactiveToday, cap: Number(v['proactive.dailyCap'] ?? 4) },
      watch: { today: watchToday, cap: Number(v['proactive.watchDailyCap'] ?? 50) },
      comment: { today: commentToday, cap: Number(v['platform1.commentDailyMax'] ?? 5) },
      reply: { today: replyToday, cap: Number(v['platform1.commentReplyDailyMax'] ?? 20) },
    };
    // 2026-12-10 主人反馈：「此刻」里看不到今天到底发了几条、上限是多少，发失败了也只知道失败。
    // 面板只显示**一个**平台1发布总数，后端拦的也是同一个数（platform1.publishDailyCap，默认 4）。
    let pubFailToday = 0;
    let pubLastFail: { at: number; reason: string } | null = null;
    for (const dayFile of [new Date().toISOString().slice(0, 10)]) {
      try {
        const auditPath = join(this.store.auditDir, `${dayFile}.jsonl`);
        for (const line of fsRead(auditPath, 'utf8').split('\n').filter(Boolean)) {
          let r: { at?: number; type?: string; scope?: string; detail?: { ok?: boolean; error?: string; attempts?: Array<{ ok?: boolean; reason?: string }> } };
          try { r = JSON.parse(line) as typeof r; } catch { continue; }
          // 发布结果写在 type='idle'、scope='express' 的审计里（老版本还有 type='express'）
          const isExpress = r.type === 'express' || (r.type === 'idle' && r.scope === 'express');
          if (!isExpress || !r.detail) continue;
          const det = r.detail;
          const att = Array.isArray(det.attempts) ? det.attempts : [];
          const bad = det.ok === false && (Boolean(det.error) || att.some((a) => a && a.ok === false));
          if (!bad) continue;
          pubFailToday++;
          const reason = String(det.error || (att.find((a) => a && a.ok === false)?.reason ?? '')).slice(0, 120) || '发布失败';
          pubLastFail = { at: Number(r.at ?? 0), reason };
        }
      } catch { /* 当天没有审计文件 */ }
    }
    (life as Record<string, unknown>).publish = {
      // 主人 2026-12-10 口径：平台1只算一档——图文＋视频＋纯玩＋文字动态合计，
      // 面板显示的上限就是后端真正拦的上限（platform1.publishDailyCap，默认 4）。
      platform1: { today: this.platform1PublishCounts().total, cap: Math.max(0, Math.min(10, Number(v['platform1.publishDailyCap'] ?? 4))) },
      fail: { today: pubFailToday, last: pubLastFail },
    };

    // ---- 正在思考 / 发呆 / 自主行为 ----
    const nowDash = Date.now();
    const keepMs = this.idleState?.kind === 'error' ? 30 * 60_000 : 5 * 60_000;
    const idleRecent = this.idleState && nowDash - this.idleState.at < keepMs ? this.idleState : null;
    // 长任务（画图/视频/唱歌）只有在 taskStage 真的还在跑时才算“此刻在做”；
    // 任务早已结束/失败、只剩一个旧 idleState 时不能继续显示“正在画图”。
    const longTaskLive = Boolean(this.taskStage && ['draw', 'video', 'song'].includes(this.taskStage.kind));
    const idleView = idleRecent && !(['draw', 'video', 'song'].includes(idleRecent.kind) && !longTaskLive) ? idleRecent : null;
    // 用户刚点的唱歌/画图/视频：必须在「此刻」显示具体阶段，不能被发呆摘要盖掉。
    const stageRecent = this.taskStage && nowDash - this.taskStage.at < 15 * 60_000 ? this.taskStage : null;
    // 状态要跟事实一致：一轮真的在跑（enqueueInbound 里的 processing）就一直是「思考中」，
    // 不再只显示开头 15 秒（27B 慢的时候一轮常超过 15 秒，之前会提前退回待机，看起来像没在理人）。
    const thinking = this.turnActive > 0 || this.inboundQueue.processing || nowDash - this.lastTurnAt < 15_000;
    // 以前这里是拿「最近一条记忆」拼一句「发呆时又想起」，看着像在思考，其实没跑过模型。
    // 现在只显示她自己真想过的那句（20 分钟内）；没想过就老实说没在想，不拿记忆凑数。
    const ownThought = this.thought && this.thought.kind === 'idle' && nowDash - this.thought.at < 20 * 60_000 ? this.thought.text : '';
    const idleThought = ownThought || '安静地待着，没有特别在想的事。';
    // 失败提醒优先占住「此刻」这一格：15 分钟内一直显示，直到主人看见（不被后续发呆/画图冲掉）
    const errRecent = this.lastError && nowDash - this.lastError.at < 15 * 60_000 ? this.lastError : null;
    const thoughtText = errRecent
      ? `【${errRecent.label}】${errRecent.detail}`
      : stageRecent ? stageRecent.label
      : idleView ? `${idleView.label}${idleView.detail ? '：' + idleView.detail : '…'}` : thinking ? this.thought?.text || '正在组织回复…' : idleThought;
    const thought = {
      active: thinking || !!idleView || !!stageRecent,
      text: thoughtText,
      at: errRecent?.at ?? stageRecent?.at ?? idleView?.at ?? (thinking ? this.thought?.at ?? this.lastTurnAt : nowDash),
      kind: errRecent ? 'error' : stageRecent?.kind ?? idleView?.kind ?? '',
      title: errRecent ? '需要你看一眼' : stageRecent?.title ?? '',
    };

    const state = stageRecent?.kind === 'song'
      ? 'singing'
      : stageRecent?.kind === 'video' || stageRecent?.kind === 'draw'
        ? 'drawing'
        : idleView?.kind === 'organize' ? 'organizing' : idleView?.kind === 'draw' ? 'drawing' : idleView?.kind === 'watch' ? 'scrubbing' : thinking ? 'thinking' : nowDash - this.lastScrubAt < 10 * 60_000 ? 'scrubbing' : quiet ? 'sleeping' : 'idle';
    const agBody = this.agencyState();
    return {
      ok: true,
      at: nowDash,
      hub: {
        persona: { id: personaId || 'default', name: kernel.name || '未设置' },
        provider: { id: provider.id, label: provider.label, model: provider.model, baseUrl: provider.baseUrl, kind: 'kind' in provider ? provider.kind : 'local' },
        organizer: { id: org.id, label: org.label, model: org.model, kind: org.kind, enabled: org.enabled },
        state,
        activity: stageRecent
          ? { kind: stageRecent.kind, label: stageRecent.label, at: stageRecent.at }
          : idleRecent ? { kind: idleRecent.kind, label: idleRecent.label, at: idleRecent.at } : null,
        idle: idleView ? { kind: idleView.kind, label: idleView.label, at: idleView.at, detail: idleView.detail ?? '' } : null,
        inboundQueue: this.inboundStatus(),
        platforms: (['platform3', 'platform1', 'platform2'] as const).map((id) => ({ id, enabled: v[`conn.${id}.enabled`] !== false })),
        uptimeMs: nowDash - this.startedAt,
      },
      sessions,
      stream,
      queue,
      memory: { total: totalMemories, todayNew, hotTop, l0, layers },
      relationships,
      thought,
      rhythm,
      life,
      metrics: {
        emotion: {
          p: Number(emo?.p ?? 0), a: Number(emo?.a ?? 0), d: Number(emo?.d ?? 0), label: this.emotion.label ?? '平静',
          ext: {
            anxiety: Number(this.emotion.ext?.anxiety ?? 0.15),
            connection: Number(this.emotion.ext?.connection ?? 0.5),
            curiosity: Number(this.emotion.ext?.curiosity ?? 0.45),
            satisfaction: Number(this.emotion.ext?.satisfaction ?? 0.5),
            energy: Number(this.emotion.ext?.energy ?? 0.7),
          },
        },
        drives: {
          social: Number(drv.social ?? 0.5),
          curiosity: Number(drv.curiosity ?? 0.5),
          play: Number(drv.play ?? 0.5),
          rest: Number(drv.rest ?? 0.5),
          recognition: Number(drv.recognition ?? 0.5),
          achievement: Number(drv.achievement ?? 0.5),
        },
        body: {
          energy: Number(agBody.energy ?? 0.7),
          fatigue: agBody.fatigueStage,
          fatigueLabel: fatigueText(Number(agBody.drive.rest ?? 0.5), Number(agBody.circadian.alertness ?? 1)),
          rest: Number(agBody.drive.rest ?? 0.5),
          sleeping: Boolean(agBody.sleeping),
          hour: agBody.hour,
          circadian: agBody.circadian,
        },
      },
      tasks,
      evolution: evolution.reverse().slice(0, 20),
    };
  }

  /**
   * 表达欲：PAD 情绪 × 表达驱力 × 人格设定，得出 0..1 的「现在想不想发点什么」。
   * 只做连续打分，不写任何次数上限；是否真的发由 idle 掷骰与执行结果决定。
   */
  /**
   * 静默判定（统一入口）：优先用 quiet.ts 的多段/跨天/分场景实现；
   * 模块不可用（老构建/被删）时退回旧的单段 proactive.quietHours，绝不因缺模块把静默判成 false。
   */
  async quietNow(values: Record<string, unknown>, scene: 'proactive' | 'draw' | 'search' | 'ingest' | 'alerts', now = Date.now()): Promise<boolean> {
    // 高峰时段：除告警外所有场景都算"受限"（主动找人、画图/生视频、在线搜图、入库全部停）
    if (scene !== 'alerts') {
      try {
        const pm = (await import('./peak.ts')) as unknown as { isPeakNow?: (v: Record<string, unknown>, n: number) => boolean };
        if (typeof pm.isPeakNow === 'function' && pm.isPeakNow(values, now)) return true;
      } catch {
        /* peak 不可用 → 继续按静默判定 */
      }
    }
    try {
      const mod = (await import('./quiet.ts')) as unknown as { isQuietNow?: (v: Record<string, unknown>, t: number, s: string) => boolean };
      if (typeof mod.isQuietNow === 'function') return Boolean(mod.isQuietNow(values, now, scene));
    } catch {
      /* 回退 */
    }
    if (scene === 'alerts') return false;
    return inQuietHours(String(values['proactive.quietHours'] ?? '23:00-08:00'), now);
  }

  async evaluateExpressionDesire(now = Date.now()): Promise<{
    desire: number;
    factors: { valence: number; arousal: number; play: number; social: number; recognition: number; rest: number; personaExpressiveness: number; fatigue: number };
    personaId: string;
  }> {
    const drive = this.drive.value as unknown as Record<string, number>;
    const emo = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
    const kernel = await this.persona.load();
    const personaId = await this.currentPersonaId();
    const valence = Math.max(-1, Math.min(1, Number(emo?.p ?? 0)));
    const arousal = Math.max(-1, Math.min(1, Number(emo?.a ?? 0)));
    const play = Number(drive.play ?? 0.5);
    const social = Number(drive.social ?? 0.5);
    const recognition = Number(drive.recognition ?? 0.5);
    const rest = Number(drive.rest ?? 0.5);
    // 疲劳阶梯：0.65 困倦 / 0.75 打盹 / 0.85 入睡；以前用 includes('疲惫') 永远为 false，疲劳从未参与
    const fatigue = rest >= 0.85 ? 0.9 : rest >= 0.75 ? 0.7 : rest >= 0.65 ? 0.4 : 0;
    // 人格表达性：话多/爱吐槽/情绪外露的人格更想发；不写死名字，只看自述文本的密度
    const speechLen = String(kernel.speech ?? '').length;
    const traitCount = Array.isArray(kernel.traits) ? kernel.traits.length : 0;
    const personaExpressiveness = Math.max(0, Math.min(1, speechLen / 220 + traitCount / 20 + (String(kernel.speech ?? '').includes('短') ? -0.15 : 0)));
    const raw =
      0.2 +
      0.38 * ((valence + 1) / 2) +
      0.18 * ((arousal + 1) / 2) +
      0.32 * (play * 0.4 + social * 0.3 + recognition * 0.3) +
      0.25 * personaExpressiveness -
      0.22 * rest -
      0.25 * fatigue;
    const desire = Math.max(0, Math.min(1, raw));
    return { desire, factors: { valence, arousal, play, social, recognition, rest, personaExpressiveness, fatigue }, personaId };
  }

  /**
   * 真正发一条动态（平台3空间 / 平台1日常）：只发文字或图文，绝不触发语音。
   * 没有每日条数上限；是否值得发由 evaluateExpressionDesire + idle 权重决定。
   */
  /** 平台1每日发布总数：图文＋视频＋纯玩＋其它动态，和面板显示同一个口径 */
  private platform1PublishCounts(): { image: number; video: number; dyn: number; total: number } {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    const dayStart = d.getTime();
    let image = 0;
    let video = 0;
    let dyn = 0;
    try {
      const dh = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string; file?: string }>;
      for (const x of Array.isArray(dh) ? dh : []) {
        if (Number(x.at ?? 0) < dayStart) continue;
        const isPlay = x.kind === 'play';
        const isVideo = !isPlay && (x.kind === 'video' || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? '')));
        if (isVideo || isPlay) video++;
        else image++;
      }
    } catch { /* 今天没发过就是 0 */ }
    try {
      const dynHist = JSON.parse(fsRead(join(this.store.runtimeDir, 'dynamic-history.json'), 'utf8')) as Array<{ at?: number; kind?: string }>;
      dyn = (Array.isArray(dynHist) ? dynHist : []).filter((x) => Number(x.at ?? 0) >= dayStart && x.kind !== 'image').length;
    } catch { /* 同上 */ }
    return { image, video, dyn, total: image + video + dyn };
  }

  async expressDynamic(opts: { dryRun?: boolean; desire?: number; force?: boolean } = {}): Promise<Record<string, unknown>> {
    if (this.expressInFlight) {
      await this.store
        .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'express_in_flight' } })
        .catch(() => undefined);
      return { ok: false, skipped: 'express_in_flight', text: '' };
    }
    this.expressInFlight = true;
    try {
    const v = await this.v();
    const now = Date.now();
    // 目标平台 + 平台闸：用户停用的平台彻底静默（连尝试都不做），但要如实写进结果与审计。
    // 放在最前面：平台全关时不该先花一轮模型 token 再发现"没地方发"。
    const wanted: Array<'qzone' | 'platform1'> = [];
    const skipped: Array<{ platform: string; reason: string }> = [];
    if (v['proactive.app.platform3'] === true) {
      const deny = denyOutbound(v, 'platform3');
      if (deny) skipped.push({ platform: 'qzone', reason: deny });
      else wanted.push('qzone');
    } else skipped.push({ platform: 'qzone', reason: 'app_switch_off' });
    if (v['proactive.app.platform1'] === true) {
      const deny = denyOutbound(v, 'platform1');
      if (deny) skipped.push({ platform: 'platform1', reason: deny });
      else wanted.push('platform1');
    } else skipped.push({ platform: 'platform1', reason: 'app_switch_off' });

    const evalRes = await this.evaluateExpressionDesire(now);
    const desire = Number(opts.desire ?? evalRes.desire);
    if (!wanted.length && !opts.dryRun) {
      await this.store
        .audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, error: 'all_platforms_disabled', desire, attempts: [], skipped } })
        .catch(() => undefined);
      return { ok: false, error: 'all_platforms_disabled', text: '', textSource: 'skipped', textDegraded: '', desire, attempts: [], skipped };
    }

    const mem = this.store.memorySince(now - 7 * 86_400_000, 200);
    const fresh = mem.filter((m) => !m.superseded_by && now - Number(m.mention_time) < 7 * 86_400_000);
    const { readDynamicHistory, appendDynamicHistory, cleanMaterial, pickAngle, buildDynamicPrompt, isRepetitive, fallbackDynamic } = await import('./contentvoice.ts');
    // 已发历史：用来"别再重复同一条"和"别再拿同一个素材"
    const historyRows = readDynamicHistory(this.store.runtimeDir, 50);
    const recentTexts = historyRows.map((h) => String(h.text ?? '')).filter(Boolean);
    // 发得太勤、连发一模一样的：硬性最小间隔 + 每日上限（表达欲只决定「想不想」，不决定「能不能刷屏」）
    if (!opts.dryRun && !opts.force) {
      // 刚看完视频、心里冒出一个念头（sparks.json）：这时候是“有感而发”，
      // 间隔减半，让她能在想法还热的时候发，而不是等固定冷却走完。
      let sparkFresh = false;
      try {
        const sp = JSON.parse(fsRead(join(this.store.runtimeDir, 'sparks.json'), 'utf8')) as Array<{ at?: number }>;
        sparkFresh = (Array.isArray(sp) ? sp : []).some((x) => {
          const at = Number(x?.at ?? 0);
          return at > 0 && at <= now && now - at < 2 * 3_600_000;
        });
      } catch { sparkFresh = false; }
      // 不是固定打卡：表达欲越高，下一次允许发动的间隔越短（下限仍是安全值）
      const gapBase = Math.max(30, Number(v['dynamic.minGapMin'] ?? 240));
      const gapMin = Math.max(45, Math.round(gapBase * (0.55 + 0.45 * Math.max(0, Math.min(1, 1 - desire))) * (sparkFresh ? 0.5 : 1)));
      // 2026-12-10：平台1发布只有一档总额度（图文＋视频＋纯玩＋动态合计），后端拦的就是面板显示的那个数
      const dailyCap = Math.max(0, Math.min(10, Number(v['platform1.publishDailyCap'] ?? 4)));
      const lastAt = historyRows.reduce((mx, h) => Math.max(mx, Number(h.at ?? 0)), 0);
      const dayStart = new Date(now);
      dayStart.setHours(0, 0, 0, 0);
      const todayCount = this.platform1PublishCounts().total;
      const gapLeftMin = lastAt ? Math.round((gapMin * 60_000 - (now - lastAt)) / 60_000) : 0;
      if (lastAt && now - lastAt < gapMin * 60_000) {
        appendFileSync(join(this.store.runtimeDir, 'dynamic-run.jsonl'), JSON.stringify({ at: now, skipped: 'dynamic_min_gap', gapLeftMin, lastAt }) + '\n', 'utf8');
        return { ok: false, skipped: 'dynamic_min_gap', gapLeftMin, text: '' };
      }
      if (todayCount >= dailyCap) {
        appendFileSync(join(this.store.runtimeDir, 'dynamic-run.jsonl'), JSON.stringify({ at: now, skipped: 'dynamic_daily_cap', todayCount, dailyCap }) + '\n', 'utf8');
        return { ok: false, skipped: 'dynamic_daily_cap', todayCount, dailyCap, text: '' };
      }
    }
    const usedTitles = new Set(historyRows.slice(-8).flatMap((h) => (Array.isArray(h.titles) ? h.titles : [])).map(String));
    const titleOf = (raw: string): string => {
      const all = [...String(raw).matchAll(/《([^》]{1,40})》/g)].map((x) => x[1]);
      return all.length ? all[all.length - 1] : String(raw).replace(/^\[[^\]]{1,12}\]\s*/, '').slice(0, 20);
    };
    const shuffle = <T,>(arr: T[]): T[] => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };
    // 素材优先级：自己刷视频的观后感是「公开发言」；和用户的私人复盘/关心话不适合发到公开平台。
    // 但**必须先排除最近用过的素材**，否则同一支视频会被反复"刚看完"（真机 5 条同一素材）。
    const watchedAll = fresh.filter((m) => /^\[刷(?:平台2|平台1)\]/.test(String(m.text)));
    const watchedFresh = watchedAll.filter((m) => !usedTitles.has(titleOf(String(m.text))));
    const watchedPool = watchedFresh.length ? watchedFresh : watchedAll;
    // 2026-11-26：以前素材 100% 是"她刷到的视频"，所以每条动态都是观后感，看着像机器人。
    // 现在先放「她自己的近况」：自己说过的事、最近的心情、最近画过/做过什么；
    // 再混少量刷到的内容当补充，并保证不会因为刷到的素材用完了就没东西可发。
    const ownMaterials: string[] = [];
    try {
      const selfItems = await recentSelfMemories(this, { days: 3, limit: 3, now }).catch(() => []);
      for (const it of selfItems) {
        const t = String(it.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
        // 2026-11-27：L2 归纳（derived）不是她当场经历的事，只是模型对多条日志的概括；
        // 拿它当"近况"讲，就会把概括里的虚构细节说成亲身经历。近况只取一手记录。
        if (it.derived || /^【(场景记忆|记忆归纳)】|\[浓缩\]/.test(t)) continue;
        if (t && !usedTitles.has(t.slice(0, 12))) ownMaterials.push(`[自己的近况] ${t}`);
      }
    } catch {
      /* 自我近况读不到就只靠刷到的素材 */
    }
    try {
      const { MoodBook } = await import('./mood.ts');
      const ms = await new MoodBook(this.store.memoryRoot).load('owner');
      // 心里话：赌气/被忽视/刚说过没人接——这都是"她自己的状态"，正好用来讲近况
      const thoughts = (ms.self ?? [])
        .filter((x) => now - Number(x.at ?? 0) < 36 * 3_600_000)
        .slice(-3)
        .map((x) => String(x.note ?? '').trim())
        .filter(Boolean);
      for (const t of thoughts) if (!ownMaterials.includes(`[自己的近况] ${t}`)) ownMaterials.push(`[自己的近况] ${t}`);
      const aloneHours = ms.lastSeenAt ? Math.max(0, (now - Number(ms.lastSeenAt)) / 3_600_000) : 0;
      if (aloneHours >= 3) {
        // 只说「多久没人说话 + 我的感受」这种能核实的状态，不描墙、不编环境
        ownMaterials.unshift(`[自己的近况] 已经 ${Math.round(aloneHours)} 小时没人跟我说过话了，我有点闷`);
      }
      (this as unknown as { __aloneHours?: number }).__aloneHours = aloneHours;
    } catch {
      /* 心情读不到不影响发布 */
    }
    // 2026-11-26：素材换成了"她自己的近况"，但 mood 里那几条心里话只有三五条，
    // 不做抑制就会连续几条都在讲"刚才那个对话框/律师视频"——换成另一种重复。
    // 这里按 6 字滑窗比对最近发布过的文案：同一件事讲过一遍就先放一放。
    const recentAll = recentTexts.join('\n');
    // 2026-12-03：真机连着两条都用「今天刷了 9 条视频…」开头，只换中间看到的视频。
    // 素材层先拦住：最近 3 条只要已经报过今天的活动量，就不再给同一个“报数”素材。
    const recentActivityTemplate = recentTexts
      .slice(-3)
      .some((t) => /今天.{0,18}(?:一共)?(?:刷了|看了|刷到|弄了|画了|拍了).{0,12}(?:条|张|个)?(?:视频|图|作品)?/.test(t));
    const usedInRecent = (mat: string): boolean => {
      const s = String(mat ?? '')
        .replace(/^\[[^\]]*\]\s*/, '')
        .replace(/[，。！？、；：\s…]/g, '');
      if (s.length < 8) return false;
      if (/今天.{0,18}(?:一共)?(?:刷了|看了|刷到|弄了|画了|拍了).{0,12}(?:条|张|个)?/.test(s) && recentActivityTemplate) return true;
      let hit = 0;
      let total = 0;
      for (let i = 0; i + 6 <= s.length; i += 2) {
        total += 1;
        if (recentAll.includes(s.slice(i, i + 6))) hit += 1;
      }
      return total >= 3 && hit / total > 0.3;
    };
    // 2026-11-27（主人反馈）：**不许编**。
    // 以前这里塞了一把「生活碎片」（楼下电钻、煮面放多盐、阳台看人…），全是凭空虚构的外景；
    // 真机上就发成了「楼下电钻一直响」——可她压根没有「楼下」，主人一眼就看出来了。
    // 现在只允许三类有据可查的素材：
    //   ① 她自己记过的事 / 心里话（recentSelfMemories + MoodBook.self，上面已收）
    //   ② 她真的刷过的视频（watchedPool）
    //   ③ 可核验的客观状态：多久没人说话、今天刷了几条（数出来，不猜）
    // 素材不够就不发（下面已有 no_grounding 分支），绝不拿虚构细节凑数。
    const dayStartMs = activeDayStartMs(now);
    try {
      const rows = JSON.parse(fsRead(join(this.store.runtimeDir, 'watch-history.json'), 'utf8')) as Array<{ at?: number }>;
      const todayWatched = (Array.isArray(rows) ? rows : []).filter((x) => Number(x?.at ?? 0) >= dayStartMs).length;
      if (todayWatched >= 3) ownMaterials.unshift(`[自己的近况] 今天一共刷了 ${todayWatched} 条视频`);
    } catch {
      /* 没有记录就不提这条 */
    }
    // 动态也不能每篇都写“我看了什么”：把她今天真的做过的事、遇到的人、学到/想试的东西
    // 作为「[自己的近况]」素材交给模型，角度才有生活落点。
    try {
      const dh = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string; file?: string }>;
      const todayVideo = (Array.isArray(dh) ? dh : []).filter((x) => Number(x.at ?? 0) >= dayStartMs && (x.kind === 'video' || x.kind === 'play' || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? '')))).length;
      const todayImage = (Array.isArray(dh) ? dh : []).filter((x) => Number(x.at ?? 0) >= dayStartMs && x.kind !== 'video' && x.kind !== 'play' && !/\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? ''))).length;
      if (todayVideo || todayImage) {
        const bits = [];
        if (todayVideo) bits.push(`弄了 ${todayVideo} 条视频`);
        if (todayImage) bits.push(`画了 ${todayImage} 张图`);
        ownMaterials.unshift(`[自己的近况] 今天${bits.join('，')}`);
      }
    } catch { /* 没有生成记录 */ }
    try {
      const cards = await new PersonBook(this.store.memoryRoot).cards();
      const freshPeople = cards.filter((c) => Number(c.firstSeenAt ?? 0) >= dayStartMs && c.personId !== 'owner').length;
      if (freshPeople) ownMaterials.unshift(`[自己的近况] 今天第一次来找我说话的人有 ${freshPeople} 个`);
    } catch { /* 人物卡读不到 */ }
    try {
      const lt = JSON.parse(fsRead(join(this.store.runtimeDir, 'learned-things.json'), 'utf8')) as Array<{ at?: number; text?: string }>;
      const fresh = (Array.isArray(lt) ? lt : [])
        .filter((x) => Number(x.at ?? 0) >= dayStartMs && String(x.text ?? '').trim())
        .slice(-2)
        .map((x) => String(x.text ?? '').trim().slice(0, 36));
      if (fresh.length) ownMaterials.unshift(`[自己的近况] 今天学到/想试：${fresh.join('；')}`);
    } catch { /* 没有学习记录 */ }
    try {
      const gj = JSON.parse(fsRead(join(this.store.runtimeDir, 'goals.json'), 'utf8')) as Array<{ at?: number; text?: string; status?: string }>;
      const fresh = (Array.isArray(gj) ? gj : [])
        .filter((g) => Number(g.at ?? 0) >= dayStartMs && g.status !== 'done' && String(g.text ?? '').trim())
        .slice(-2)
        .map((g) => String(g.text ?? '').trim().slice(0, 40));
      if (fresh.length) ownMaterials.unshift(`[自己的近况] 今天冒出的新想法/想做的事：${fresh.join('；')}`);
    } catch { /* 没有目标池 */ }
    try {
      const rs = JSON.parse(fsRead(join(this.store.runtimeDir, 'comment-reply-state.json'), 'utf8')) as { daily?: { day?: string; count?: number } };
      const n = rs.daily?.day === localDayKey(now) ? Number(rs.daily.count ?? 0) : 0;
      if (n > 0) ownMaterials.unshift(`[自己的近况] 今天在评论区回过 ${n} 条，可以自然提一句互动，不要写成工作汇报`);
    } catch { /* 没有评论状态 */ }
    const ownFiltered = ownMaterials.filter((m) => !usedInRecent(m));
    // 同一条视频/同一件事只取一次：否则四条素材都指向同一条视频，模型只会反复写同一个细节
    const seenTitle = new Set<string>();
    const recent: typeof fresh = [];
    for (const m of shuffle(watchedPool)) {
      const t = titleOf(String(m.text));
      if (seenTitle.has(t)) continue;
      if (usedInRecent(cleanMaterial(String(m.text)))) continue;
      seenTitle.add(t);
      recent.push(m);
      if (recent.length >= 2) break;
    }
    // 全都被"最近讲过"过滤掉时不要空手：退回原池，至少能发一条不一样的
    const ownFinal = ownFiltered.length ? ownFiltered : ownMaterials.slice(0, 1);
    if (!ownFinal.length && !recent.length) return { ok: false, error: 'no_grounding', text: '' };
    const materials = [
      ...ownFinal.slice(0, 3),
      ...recent.map((m) => cleanMaterial(String(m.text))).filter(Boolean),
    ].filter(Boolean);
    // 第一次判复读后，重试不能还拿同一把素材：把“今天刷了 N 条/弄了 N 条”这类
    // 最容易写成模板的报数素材先撤掉，否则模型只会把上一句换个形容词。
    const dropTemplateMaterials = (list: string[]): string[] => {
      const risky = /今天.{0,18}(?:一共)?(?:刷了|看了|刷到|弄了|画了|拍了).{0,12}(?:条|张|个)?/;
      const kept = list.filter((m) => !risky.test(String(m ?? '')));
      return kept.length ? kept : list.slice(1);
    };
    let attemptMaterials = materials;
    const titles = recent.map((m) => titleOf(String(m.text)));
    let text = '';
    let textSource = 'model';
    let textDegraded = '';
    let modelWarm = '';
    let angle = '吐槽';
    let repeatInfo: { max: number; against: string } | null = null;
    try {
      const cfg = await this.providerCfg(v);
      // 本机模型默认空闲 5 分钟就卸载（provider.idleUnload）：发布前先把主模型拉起来，
      // 否则第一条文案十有八九是「模型掉线 → 规则拼贴」。加载失败把原因如实记下来，
      // 文案生成那边还会再试一次（chat 内部也会 ensureModelLoaded）。
      try {
        const { ensureModelLoaded, isLocalModelBase } = await import('./provider.ts');
        // 分发适配：别再写死 127.0.0.1:1234 —— 别人的 Ollama 在 11434、llama.cpp 在 8080 也一样要预热。
        const local = isLocalModelBase(String(cfg.baseUrl ?? ''));
        if (local && cfg.model) {
          const en = await ensureModelLoaded({
            model: cfg.model,
            baseUrl: cfg.baseUrl,
            contextWindow: cfg.contextWindow,
            ttlMin: Math.max(1, Number(v['provider.idleUnloadMin'] ?? 5)),
            gpu: 'max',
          });
          modelWarm = `${en.ok ? 'ok' : 'fail'}:${en.detail}`.slice(0, 140);
          if (!en.ok) console.log(`[express] 主模型预热失败：${modelWarm}`);
        }
      } catch (e) {
        modelWarm = ('warm_error:' + (e instanceof Error ? e.message : String(e))).slice(0, 140);
      }
      const kernel = await this.persona.load();
      // 平台1支持长文（创作者中心的作品描述可以很长）：要发平台1时写 3–5 句、80–220 字；
      // 只发空间时保持短动态。长度不是写死，而是按「发到哪里」与人格外放度决定。
      const longForm = v['proactive.app.platform1'] === true;
      // 当下状态进 prompt（旧实现完全没读 PAD/驱力 → 每条都像同一个人在同一天写的）
      const st = this.agencyState();
      const pad = st.pad;
      const moodText = moodWords(pad.p, pad.a);
      const soloHours = Number((this as unknown as { __aloneHours?: number }).__aloneHours ?? 0);
      // 上一条用过的角度：连续两条同角度最容易显得像模板
      const lastAngle = historyRows.reduce<{ at: number; angle: string }>((mx, h) => (Number(h.at ?? 0) >= mx.at ? { at: Number(h.at ?? 0), angle: String(h.angle ?? '') } : mx), { at: 0, angle: '' }).angle;
      angle = pickAngle({ pad, drive: st.drive, avoid: (lastAngle || undefined) as never, aloneHours: soloHours });
      let needAnchorRule = false;
      let avoidRule = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const usedAngle = attempt === 0 ? angle : pickAngle({ pad, drive: st.drive, rand: () => Math.random(), avoid: (lastAngle || undefined) as never, aloneHours: soloHours });
        if (attempt > 0) angle = usedAngle;
        const prompt = buildDynamicPrompt({
          kernel: { name: kernel.name, identity: kernel.identity, speech: kernel.speech, traits: kernel.traits, interests: kernel.interests },
          pad,
          moodWords: moodText,
          drive: st.drive,
          angle: usedAngle,
          materials: attemptMaterials,
          recentPublished: recentTexts.slice(-4),
          longForm,
          forceDifferent: attempt > 0,
        });
        const r = await chat(
          [
            { role: 'system', content: prompt.system + (needAnchorRule ? ANCHOR_FIX_RULE : '') + avoidRule },
            { role: 'user', content: prompt.user },
          ],
          // 27B 在本机约 7–8 tok/s：以前短文案给 300–800 tokens + 40s 超时，几乎必然超时 →
          // provider 熔断 → textDegraded='model_offline' → 回退规则模板（所以老是同一套提示词）。
          // 现在短文案限 220 tokens / 90s，长文 500 tokens / 120s；首次失败再压到 140 tokens 重试一次。
          {
            ...cfg,
            maxTokens: longForm ? Math.max(500, Math.min(cfg.maxTokens, 700)) : attempt > 0 ? 140 : 220,
            // 发布是后台任务，等得起：统一给 5 分钟（GPU 装不进去被兜底成 CPU 时出字只有几分之一速度，
            // 否则「能出字但被超时掐断」又会被判成 model_offline，白丢一条作品）。
            timeoutMs: Math.max(cfg.timeoutMs, 300_000),
          },
          { temperature: attempt > 0 ? 1.0 : 0.9 },
        );
        if (r.offline) {
          textDegraded = 'model_offline';
          // 第一次 offline（多为超时/熔断刚恢复）不直接放弃，压缩预算重试一次
          if (attempt === 0) continue;
          text = '';
          break;
        }
        const cand = String(r.text ?? '').replace(/^["“]|["”]$/g, '').replace(/\[刷(?:平台2|平台1)\]/g, '').replace(/\n{2,}/g, '\n').trim().slice(0, longForm ? 600 : 200);
        if (!cand) {
          textDegraded = 'model_empty';
          continue;
        }
        // 复读检查：和最近发过的做 shingle 相似度，超阈值就换角度重写一次
        const rep = isRepetitive(cand, recentTexts);
        repeatInfo = { max: rep.max, against: rep.against.slice(0, 40) };
        // 编造检查：文案里冒出素材没有的生活场景（楼下/电钻/天气…）→ 这一版不能用
        const fab = looksFabricated(cand, materials);
        if (fab.length) {
          textDegraded = `fabricated:${fab.slice(0, 3).join('/')}`;
          await this.store
            .audit({ at: now, type: 'idle', scope: 'express', detail: { action: 'fabricated_rejected', hits: fab, text: cand.slice(0, 120) } })
            .catch(() => undefined);
          if (attempt === 0) continue;
          text = '';
          break;
        }
        if (rep.repeat) {
          // 旧实现第二次重试即使还判复读也会照发；真机上就是这么把“换词版”发出去的。
          if (attempt === 0) {
            attemptMaterials = dropTemplateMaterials(materials);
            // 2026-12-10：素材池老挂在同一件新闻上时，第二次重写还是同一件事 → 永远判复读、
            // 最后落到通用兜底句。这里明确告诉它别再写上次那件事，换素材里另一件。
            avoidRule =
              '\n【别重复】上次发过「' + rep.against.slice(0, 24) + '」这件事，这次不要再写它；' +
              '换素材里另外一件来写，第一句先说清是什么事。';
            continue;
          }
          textDegraded = `repeat:${rep.max}`;
          await this.store
            .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'repeat_exhausted', max: rep.max, against: rep.against.slice(0, 60), text: cand.slice(0, 120) } })
            .catch(() => undefined);
          text = '';
          break;
        }
        // 2026-12-10 主人反馈：只给心情/态度、不交代是什么事 → 观众看不懂。缺锚点就重写一次。
        if (!hasEventAnchor(cand)) {
          textDegraded = 'no_anchor';
          await this.store
            .audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, skipped: 'dynamic_no_anchor', text: cand.slice(0, 120) } })
            .catch(() => undefined);
          if (attempt === 0) {
            needAnchorRule = true;
            continue;
          }
          text = '';
          break;
        }
        text = cand;
        break;
      }
    } catch (e) {
      text = '';
      textDegraded = `model_error:${e instanceof Error ? e.message : String(e)}`.slice(0, 120);
    }
    if (!text) {
      // 规则兜底：必须有人格与角度，且**不能**把 `[刷平台2]` 这类标记发出去
      // （旧兜底直接拼记忆原文，结果被自己的"原始记忆标记"隐私检查拦掉，发不出去）
      const fb = fallbackDynamic({ kernel: await this.persona.load().catch(() => ({})), angle: (angle as never) ?? '吐槽', material: materials[0] ?? '' });
      // 兜底句也不许撞最近文案：宁可这条不发，也不给平台送第二篇“换词版”。
      if (isRepetitiveText(fb, recentTexts).repeat) {
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'repeat_exhausted', text: fb.slice(0, 120) } })
          .catch(() => undefined);
        return { ok: false, skipped: 'repeat_exhausted', text: '' };
      }
      text = fb;
      textSource = 'rule';
    }
    text = text.replace(/^["“]|["”]$/g, '').trim();
    if (!text) return { ok: false, error: 'empty_text', text: '' };
    // 平台1文案带相关话题，提高可发现性；模型已有 # 就不重复加。
    text = addHashtags(text, titles, (await this.persona.load()).interests ?? []);
    // 公开发布前的隐私兜底：动态会发到公开平台（平台1/平台3空间），私人关系、情绪细节一律不发。
    const leak = looksPrivateForPublic(text);
    if (leak.length > 0) {
      // 先试"丢掉出事的那几句 + 人物模糊化"：讲自己心情的文案不该因为一句私事就整条作废
      const fixed = sanitizeForPublic(text);
      if (fixed) {
        await this.store
          .audit({ at: now, type: 'idle', scope: 'express', detail: { action: 'private_content_sanitized', hits: leak, from: text.slice(0, 140), to: fixed.slice(0, 140), desire } })
          .catch(() => undefined);
        text = fixed;
      } else {
        await this.store
          .audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, error: 'private_content_blocked', hits: leak, text: text.slice(0, 120), desire } })
          .catch(() => undefined);
        return { ok: false, error: 'private_content_blocked', text, hits: leak, desire };
      }
    }
    // 第二道「别编」闸：兜底文案 / 清洗后的文案也可能带上素材里没有的细节，发布前再扫一遍
    const fabFinal = looksFabricated(text, materials);
    if (fabFinal.length) {
      await this.store
        .audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, error: 'fabricated_blocked', hits: fabFinal, text: text.slice(0, 120), desire } })
        .catch(() => undefined);
      return { ok: false, error: 'fabricated_blocked', text, hits: fabFinal, desire };
    }

    // 平台闸已在函数开头算过（wanted/skipped），这里只处理 dryRun 与真正发布
    if (opts.dryRun) {
      // dryRun 只出计划：不落卡片、不发任何请求，但把平台闸结果照实返回（验证停用跳过的入口）
      return {
        ok: true,
        dryRun: true,
        text,
        desire,
        angle,
        repeat: repeatInfo,
        titles,
        platform: wanted[0] ?? null,
        targets: wanted,
        skipped,
        textSource,
        textDegraded,
        modelWarm,
        card: { needed: wanted.includes('platform1'), ok: false, path: null },
        attempts: [],
      };
    }
    if (!wanted.length) {
      await this.store.audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, error: 'all_platforms_disabled', text, textSource, textDegraded, desire, attempts: [], skipped } }).catch(() => undefined);
      return { ok: false, error: 'all_platforms_disabled', text, textSource, textDegraded, desire, attempts: [], skipped };
    }
    // 文案是「规则拼贴」时不要硬发：模型掉线那会儿生成出来的是一串断标签（#《非妖哉 这种），
    // 发到主页就是垃圾。默认压着，过一会儿（模型可能已加载好）再试；设置里可关。
    if (textDegraded === 'model_offline' && v['conn.platform1.skipDegradedPublish'] !== false) {
      await this.store.audit({
        at: now,
        type: 'idle',
        scope: 'express',
        detail: { ok: false, error: 'skipped_degraded_model', text, textSource, textDegraded, modelWarm, desire, angle, skipped: [...skipped, 'model_offline'] },
      }).catch(() => undefined);
      return { ok: false, error: 'skipped_degraded_model', text, textSource, textDegraded, modelWarm, desire, angle, attempts: [], skipped: [...skipped, 'model_offline'] };
    }

    const { publishQzone, publishPlatform1Moment, renderTextCardPng } = await import('./outreach.ts');
    const { pickGalleryImage, pickOnlineImage, composeImageAudioVideo, composeImageMusicVideo } = await import('./dynamic-media.ts');
    const attempts: Array<Record<string, unknown>> = [];
    // ---- 动态配图 / 配旁白 / 合成短视频 ----
    const media: {
      image?: { path: string; source: string; why: string };
      audio?: { ok: boolean; file?: string; reason?: string };
      video?: { ok: boolean; path?: string; reason?: string };
      warnings: string[];
    } = { warnings: [] };
    let agCtx: Awaited<ReturnType<typeof readAgencyContext>> | null = null;
    try {
      agCtx = await readAgencyContext(this);
    } catch {
      /* 决策层不可用时退回设置概率 */
    }
    // 配图：走三级轮换（素材库 → ComfyUI → 网图），级别顺序由当前人设/情绪决定；同一张图短期内不重复
    const dImageProb = Math.max(0, Math.min(1, Number(v['dynamic.imageProb'] ?? 0.85)));
    // 偶尔发自拍：用她自己的人设现画一张（ComfyUI 不可用就退回普通配图，不假装）
    if (Math.random() < Math.max(0, Math.min(1, Number(v['dynamic.selfieProb'] ?? 0.12)))) {
      const selfie = await this.generateSelfie(`今天这条动态说的是：${text.slice(0, 60)}。想配一张此刻的自拍`).catch(() => null);
      if (selfie?.ok && selfie.path) media.image = { path: selfie.path, source: 'selfie', why: '她自己现画的自拍' };
      else media.warnings.push('selfie_unavailable: ' + String(selfie?.error ?? 'unknown'));
    }
    if (!media.image && Math.random() < dImageProb) {
      const pick = await pickMomentImage(this, text).catch(() => null);
      if (pick?.path) {
        media.image = { path: pick.path, source: pick.tier, why: pick.why };
      } else {
        // 三级全失败：再退回旧的「图库 + 网图」两路（可能是决策层写盘/权重问题），仍空就去文字卡
        const g = await pickGalleryImage(this, text, agCtx ? { personaTags: [...agCtx.persona.stickerPreference, ...agCtx.persona.interests.slice(0, 4)] } : {}).catch(() => null);
        const pick2 = g ?? (await pickOnlineImage(this, text).catch(() => null));
        if (pick2) media.image = { path: pick2.path, source: g ? 'gallery' : 'websearch', why: pick2.why };
        else media.warnings.push('image_unavailable: 三级配图和文字卡兜底之前都没拿到图');
      }
    }
    // 配旁白：带不带语音看当下心情/活力/人设外放度，不再是固定概率
    // 语音/视频合成需要一张图：没有图时先用「文字卡」当画面（这样文字卡也能带声音，不再是无声音的纯图）
    if (!media.image) {
      const variants = ['dark', 'ocean', 'sunset', 'paper', 'forest'] as const;
      const variant = variants[Math.floor(Math.random() * variants.length)];
      const { renderTextCardPng: renderCard } = await import('./outreach.ts');
      const c0 = await renderCard(this, text, { variant }).catch(() => null);
      if (c0?.ok && c0.path) media.image = { path: c0.path, source: 'card', why: `textcard_${variant}` };
      else media.warnings.push(`card_unavailable:${c0?.error ?? 'unknown'}`);
    }
    const dAudioProb = Math.max(0, Math.min(1, Number(v['dynamic.audioProb'] ?? 0.5)));
    // 0 = 硬关：不再让心情/活力把概率抬回来（voiceDecision 内部有 0.03 下限 + 心情加成，
    // 会出现「明明设成 0 还在配旁白」，旁白盖住平台音乐，听感就是刺耳的嗡嗡声）
    const voicePick = dAudioProb <= 0
      ? { ok: false, prob: 0, why: 'audioProb=0(硬关旁白)' }
      : agCtx
        ? voiceDecision(agCtx, { base: dAudioProb, enabled: v['voice.enabled'] !== false && v['proactive.app.platform1'] === true })
        : { ok: v['voice.enabled'] !== false && v['proactive.app.platform1'] === true && Math.random() < dAudioProb, prob: dAudioProb, why: 'settings_prob' };
    if (voicePick.ok) {
      try {
        const { voiceSpeak } = await import('./voice.ts');
        const aud = await voiceSpeak(this, text.slice(0, 180), { emotion: agCtx?.pad });
        if (aud.ok && aud.file) {
          const be = String((aud as unknown as { backend?: string }).backend ?? '');
          // 用户口径 2026-11-11：视频旁白不要机械音。SAPI 那种机器腔宁可不配旁白，也不要发出去。
          if (be === 'sapi' && v['voice.allowSapiNarration'] !== true) {
            media.audio = { ok: false, reason: 'sapi_suppressed(机械音，宁可不配旁白)' };
          } else {
            media.audio = { ok: true, file: aud.file };
          }
        }
        else media.audio = { ok: false, reason: String(aud.reason ?? aud.skipped ?? 'tts_failed') };
      } catch (e) {
        media.audio = { ok: false, reason: e instanceof Error ? e.message.slice(0, 80) : 'tts_error' };
      }
    }
    media.warnings.push(`voice_decision: ${voicePick.why}`);
    // TTS 起不来（ChatTTS 未就绪等）时不能退回无声图片：有本地 BGM 就合成“图片+音乐”视频
    if (media.image && !media.audio?.ok && v['dynamic.videoEnabled'] !== false && v['conn.platform1.localBgm'] === true) {
      try {
        const musicDir = String(v['dynamic.musicDir'] ?? '').trim();
        if (musicDir) {
          // 2026-11-28 主人反馈「连着几个视频音乐都一样」：原来这里纯 Math.random()，
          // 目录里歌少就总撞同一首。改成避开最近用过的（记录在 runtime/music-recent.json）。
          const { pickLocalMusic } = await import('./musicpick.ts');
          const picked = pickLocalMusic(this.store.memoryRoot, musicDir);
          if (picked) {
            const musicPath = picked.path;
            const outMp4 = join(this.store.runtimeDir, 'dynamic', 'bgm-' + Date.now().toString(36) + '.mp4');
            const mvid = await composeImageMusicVideo(media.image.path, musicPath, outMp4, {
              ffmpegPath: String(v['dynamic.ffmpegPath'] ?? ''),
              seconds: Math.max(8, Number(v['dynamic.videoSeconds'] ?? 6)),
              volume: Number(v['dynamic.musicVolume'] ?? 0.3),
            });
            if (mvid.ok && mvid.path) {
              media.video = { ok: true, path: mvid.path };
              media.warnings.push('bgm_only_video: TTS 不可用，已合成图片+BGM（无人声）');
            } else {
              media.warnings.push('bgm_video_failed: ' + String(mvid.reason ?? 'unknown'));
            }
          }
        }
      } catch {
        /* 没有 BGM 就保持原样 */
      }
    }
    if (media.image && media.audio?.ok && media.audio.file && v['dynamic.videoEnabled'] !== false) {
      const outMp4 = join(this.store.runtimeDir, 'dynamic', 'dyn-' + Date.now().toString(36) + '.mp4');
      // 2026-11-24 用户口径：「图文带旁白的那种不要加混音，混音太难听」——
      // 所以有旁白就**只放人声**，不再从 dynamic.musicDir 抽一首歌垫底；
      // 没旁白的条目才去平台1发布页点「添加音乐」（平台曲库，混音交给平台）。
      // 同一条口径：「可以多两张图，不是一直循环一张图」→ 按 dynamic.imageCount 再多挑 1–2 张，
      // 多张图按旁白时长依次轮播（不是一张图硬循环）。
      let imgs: string[] = [media.image.path];
      try {
        // 文字卡（没图时的兜底）和她现画的自拍都是「本张就是主角」，不再拼别的图；
        // 只有正常配图才多挑 1–2 张，避免"文字卡 + 一张不相干的图"这种拼接感。
        const multiOk = media.image.source !== 'card' && media.image.source !== 'selfie';
        const want = multiOk ? Math.max(1, Math.min(3, Math.round(Number(v['dynamic.imageCount'] ?? 2)))) : 1;
        while (imgs.length < want) {
          const g = await pickGalleryImage(
            this,
            text,
            {
              ...(agCtx ? { personaTags: [...agCtx.persona.stickerPreference, ...agCtx.persona.interests.slice(0, 4)] } : {}),
              avoid: imgs, // 别把刚选的那张再挑一遍（否则就成了"一张图循环"）
            },
          ).catch(() => null);
          const extra = g?.path ?? (await pickOnlineImage(this, text).catch(() => null))?.path ?? '';
          if (!extra || imgs.includes(extra)) break;
          imgs.push(extra);
        }
      } catch { /* 多图挑不到就退回单图 */ }
      const { composeImagesAudioVideo } = await import('./dynamic-media.ts');
      const vid = await composeImagesAudioVideo(imgs, media.audio.file, outMp4, {
        ffmpegPath: String(v['dynamic.ffmpegPath'] ?? ''),
        seconds: Number(v['dynamic.videoSeconds'] ?? 6),
      });
      media.video = vid.ok ? { ok: true, path: vid.path } : { ok: false, reason: vid.reason };
      if (!vid.ok) media.warnings.push('video_compose_failed: ' + String(vid.reason ?? 'unknown'));
      else media.warnings.push(`voice_only: ${imgs.length} 张图轮播，有旁白不混背景音乐`);
    }
    if (media.audio && !media.audio.ok) media.warnings.push('tts_unavailable: ' + String(media.audio.reason ?? 'unknown'));
    // 没有音轨就别在文案里「安利歌曲 / 单曲循环」——图配文字发出去没有声音，会显得莫名其妙
    if (!media.video?.ok) {
      const musicRe = /(歌|音乐|BGM|配乐|单曲循环|听歌|安利.*曲)/i;
      if (musicRe.test(text)) {
        const keep = text
          .split(/(?<=[。！？!?；;\n])/)
          .filter((s) => s.trim() && !musicRe.test(s))
          .join('')
          .trim();
        if (keep.length >= 12) {
          text = keep;
          media.warnings.push('music_claim_removed: 本次没有音轨，已删掉歌曲相关句子');
        } else {
          await this.store
            .audit({ at: now, type: 'idle', scope: 'express', detail: { ok: false, error: 'song_without_audio', text: text.slice(0, 80), desire } })
            .catch(() => undefined);
          return { ok: false, error: 'song_without_audio', text, desire, attempts: [], skipped, warnings: media.warnings };
        }
      }
    }
    // 卡片按需生成一次（平台3空间图文兜底与平台1都要用）；失败就记原因，调用方降级纯文字
    let card: { ok: boolean; path?: string; error?: string; width?: number; height?: number } = { ok: false };
    let cardTried = false;
    // 2026-11-21：审计里以前一律写 `cardError:"not_rendered"`，其实是"这次根本没要卡片"
    // （平台1已经有出图/封面，不需要再画一张文字卡）。改成三种说法，免得看着像故障。
    const cardErrText = () => (card.ok ? '' : cardTried ? card.error || 'unknown' : 'not_requested');
    const ensureCard = async () => {
      if (cardTried) return card;
      cardTried = true;
      card = await renderTextCardPng(this, text);
      return card;
    };
    const finishOk = async (platform: 'qzone' | 'platform1') => {
      // 发出去就算“社交/被看见”被满足了一部分：不回落的话，社交驱力会长期顶在 1.00，
      // 冷却一结束就又选 express，看起来像按点打卡（2026-12-06 用户反馈）。
      this.relieveDrive({ social: 0.2, recognition: 0.12, play: 0.03 });
      // 记入发文历史：下次生成时用它做「别重复」+「别再用同一个素材」
      try {
        appendDynamicHistory(this.store.runtimeDir, { at: now, text, angle, titles, kind: media.video?.ok ? 'video' : 'image', published: true });
      } catch {
        /* 历史失败不影响发布结果 */
      }
      await this.store.audit({
        at: now,
        type: 'idle',
        scope: 'express',
        detail: { ok: true, platform, text, textSource, textDegraded, modelWarm, desire, angle, repeat: repeatInfo, titles, card: card.ok ? card.path : null, cardOk: card.ok, cardError: cardErrText(), attempts, skipped },
      }).catch(() => undefined);
      return { ok: true, platform, text, textSource, textDegraded, modelWarm, desire, angle, card: card.ok ? { path: card.path, width: card.width, height: card.height } : { ok: false, error: card.error }, attempts, skipped };
    };

    // 1) 平台3空间：先纯文本（平台3桥 主路最稳）；失败且卡片可用 → 再试一次「文本 + 单图」
    if (wanted.includes('qzone')) {
      const r1 = await publishQzone(this, text, []);
      attempts.push({ platform: 'qzone', mode: 'text', ok: r1.ok, reason: r1.reason });
      if (r1.ok) return await finishOk('qzone');
      const c = media.image ? { ok: true, path: media.image.path } : await ensureCard();
      if (c.ok && c.path) {
        const r2 = await publishQzone(this, text, [c.path]);
        attempts.push({ platform: 'qzone', mode: 'text+image', ok: r2.ok, reason: r2.reason, card: c.path });
        if (r2.ok) return await finishOk('qzone');
      } else {
        attempts.push({ platform: 'qzone', mode: 'text+image', ok: false, reason: `card_unavailable:${c.error ?? 'unknown'}` });
      }
    }

    // 2) 平台1：纯文字动态本身不被接口接受，用「深色背景 + 居中文字」卡片图走图文；
    //    卡片生成失败就退回纯文字，并在降级原因里写清（不假装有图）
    if (wanted.includes('platform1')) {
      const c = media.image ? { ok: true, path: media.image.path } : await ensureCard();
      const images = c.ok && c.path ? [c.path] : [];
      const r = await publishPlatform1Moment(this, text, {
        images,
        videoPath: media.video?.ok ? media.video.path : undefined,
        // 有旁白 → 不加任何音乐（本地不混、平台也不点）；没旁白才让平台配一首
        music: !media.audio?.ok,
        hasVoice: Boolean(media.audio?.ok),
      });
      attempts.push({
        platform: 'platform1',
        mode: images.length ? 'text+image' : 'text',
        ok: r.ok,
        reason: r.reason,
        card: c.path ?? null,
        degraded: images.length ? '' : `card_failed:${c.error ?? 'unknown'}`,
      });
      if (r.ok) return await finishOk('platform1');
    }

    await this.store.audit({
      at: now,
      type: 'idle',
      scope: 'express',
      detail: { ok: false, error: 'publish_failed', text, textSource, textDegraded, modelWarm, desire, angle, repeat: repeatInfo, titles, card: card.path ?? null, cardOk: card.ok, cardError: cardErrText(), attempts, skipped },
    }).catch(() => undefined);
    return {
      ok: false,
      error: 'publish_failed',
      text,
      textSource,
      textDegraded,
      modelWarm,
      desire,
      angle,
      card: card.ok ? { path: card.path, width: card.width, height: card.height } : { ok: false, error: card.error },
      attempts,
      skipped,
    };
    } finally {
      this.expressInFlight = false;
    }
  }

  /**
   * 主动消息开场白：用主模型自己的话写（严禁引用/转述对方原话，禁止「我想起来一段话」这类套话）。
   * 模型不可用时用不引用原文的兜底句。
   */
  async composeProactiveOpener(memories: Array<{ text: string }>, opts: { isCreator?: boolean; selfTopic?: boolean; platform?: string; uid?: string } = {}): Promise<string> {
    const v = await this.v();
    const { fallbackOpener } = await import('./grounding.ts');
    const { cleanOutbound, humanizeOpener } = await import('./outbound.ts');
    const selfTopic = opts.selfTopic === true;
    const kernel = await this.persona.load();
    const lastTopic = opts.platform && opts.uid ? await this.chatTopicFor(String(opts.platform), String(opts.uid)) : '';
    const topicBlock = lastTopic ? `\n上次你们聊到：「${lastTopic.slice(0, 80)}」。可以自然地接一句（别生硬复述原句），也可以不提。` : '';
    // 委屈时找主人：只在她自己主动、且对象是创建者时加这段；不复述对方原话、不骂回去。
    let comfortBlock = '';
    if (opts.isCreator) {
      try {
        const cj = JSON.parse(await readFile(join(this.store.runtimeDir, 'comfort.json'), 'utf8')) as { until?: number; level?: string };
        if (Number(cj.until ?? 0) > Date.now()) {
          comfortBlock = `\n你刚被一个网友的话刺到了（${String(cj.level ?? 'mild')}），心里有点堵，只想跟主人说一句。不要复述对方原话、不要骂回去、不要要求主人替你出头；说一句真实的感受或今天剩下的打算就行，25–45 字。`;
        }
      } catch {
        /* 没有委屈状态就不加 */
      }
    }
    const recent = await this.recentOpeners();
    const recentBlock = recent.length ? `\n最近已经说过这些（不要再重复，也不要换汤不换药）：\n${recent.slice(0, 6).map((x) => '- ' + x).join('\n')}` : '';
    // 连着几天都在「饿/要吃的」时，这条消息换赛道：她要真的有自己的事，不能只会撒娇索取。
    const foodHits = recent.slice(0, 6).filter((x) => /(吃|饿|奶茶|小鱼干|鱿鱼|薯片|冰棍|剩饭|宵夜|投喂)/.test(x)).length;
    const antiRepeatBlock = foodHits >= 3
      ? '\n最近你连着几次都用「饿/要吃的」开口，这次禁止提吃的、禁止要东西、禁止撒娇索取；换一个由头（你最近在想的事、刷到的东西、认识的人）。'
      : '';
    // 自省出来的想法必须能在这条消息里说出来，否则目标池永远只是 UI 里的摆设。
    // 只对创建者用；同一条目标 7 天内最多当一次由头，避免反复念同一件事。
    let thoughtBlock = '';
    let offeredGoalId = '';
    if (opts.isCreator) {
      try {
        const pick = await this.goalForOpener();
        if (pick) {
          offeredGoalId = pick.id;
          thoughtBlock = `\n你最近心里挂着这件事：「${pick.text}」。这次就拿它当由头说一句——想试/想装/想认识谁/想问什么都可以直接开口${pick.next ? `（你打算：${pick.next}）` : ''}；别写成汇报，也别又绕回吃的。`;
        }
      } catch { /* 没有目标池就只靠记忆 */ }
    }
    const dup = (s: string): boolean => {
      const n = (x: string) => x.replace(/[\s，。！？、,.!?~…—-]/g, '');
      const cur = n(s);
      if (!cur) return true;
      return recent.some((r) => {
        const old = n(r);
        if (!old) return false;
        if (old === cur) return true;
        const set = new Set(cur.split(''));
        const hit = old.split('').filter((c) => set.has(c)).length;
        return hit / Math.max(old.length, cur.length) >= 0.62 && cur.length <= old.length + 4;
      });
    };
    const style = [
      kernel.name ? `你是「${kernel.name}」` : '',
      kernel.oneLiner ? `一句话人设：${String(kernel.oneLiner).slice(0, 120)}` : '',
      kernel.personality ? `性格内核：${String(kernel.personality).slice(0, 300)}` : '',
      kernel.coreRelation ? `与创建者的核心关系：${String(kernel.coreRelation).slice(0, 160)}` : '',
      kernel.speech ? `说话方式：${kernel.speech}` : '',
      Array.isArray(kernel.traits) && kernel.traits.length ? `性格：${kernel.traits.slice(0, 4).join('、')}` : '',
    ]
      .filter(Boolean)
      .join('；');
    // 由经历长出来的性格（最多 3 条）：让主动消息里也能看出「她这段时间变成了什么样」
    let evolvedBlock = '';
    try {
      const { readEvolvedTraits } = await import('./selfevolve.ts');
      const ts = (await readEvolvedTraits(this.store.runtimeDir)).slice(0, 3).map((t) => String(t.text ?? '')).filter(Boolean);
      if (ts.length) evolvedBlock = `你最近的样子：${ts.join('；')}。`;
    } catch { /* 没有演化记录就不加 */ }
    const personaFallback = async (): Promise<string> => {
      try {
        return personaOpenerFallback(await readAgencyContext(this));
      } catch {
        return fallbackOpener();
      }
    };
    const ask = async (extra: string): Promise<string> => {
      const cfg = await this.providerCfg(v);
      const ctx = memories.slice(0, 3).map((m) => '- ' + String(m.text).slice(0, 80)).join('\n');
      const r = await chat(
        [
          {
            role: 'system',
            content: `${style ? style + '。' : ''}${evolvedBlock}${selfTopic
              ? '你在主动给一个人发消息（对方没有先找你）。用**你自己**最近在做/看到的事当由头（下面那些是「我」的经历，不是对方说过的），像随手分享一句。30–50 字、口语。禁止说「你之前说」「你上次提过」这类把别人的话安到对方头上的句式；禁止提记忆、AI、模型；禁止空话（突然想起你/来，说句话/我无聊/有没有喜欢吃的）；必须落到一件具体的事上。只输出这一句话。'
              : '你在主动给一个人发消息（对方没有先找你）。用你自己的话写 1 句自然的开场：25–50 字、口语、像真人随手发的。禁止引用或转述对方原话；禁止用引号/书名号/方括号把内容框起来；禁止说「我想起来一段话」「我记得你说过」这类套话；禁止空话（突然想起你/来，说句话/我无聊/有没有喜欢吃的）；要有一个具体的由头或细节。禁止提记忆、AI、模型。只输出这一句话。'}${topicBlock}${recentBlock}${comfortBlock}${thoughtBlock}${antiRepeatBlock}${extra}`,
          },
          {
            role: 'user',
            content: (selfTopic ? '我最近的事（只用来理解自己的近况，不要照抄原句）：\n' : '近况线索（只用来理解背景，不要照抄）：\n') + (ctx || '（没有特别的线索，就随便找个自然的由头）'),
          },
        ],
        { ...cfg, maxTokens: 180, timeoutMs: Math.min(cfg.timeoutMs, 20_000) },
        { temperature: 0.95 },
      );
      const t = r.offline ? '' : String(r.text ?? '').split('\n')[0].trim();
      return humanizeOpener(cleanOutbound(t)).slice(0, 70);
    };
    try {
      let safe = await ask('');
      if (!safe || dup(safe)) safe = await ask('\n刚才那句和旧话太像了，换一个完全不同的句式和角度（别再用「刚看到…想起你」这类开头）。');
      if (!safe || dup(safe)) safe = await personaFallback();
      if (!safe || dup(safe)) safe = '在忙啥呢，理我一下。';
      await this.rememberOpener(safe);
      if (offeredGoalId) await this.markGoalSaid(offeredGoalId).catch(() => undefined);
      return safe;
    } catch {
      const fb = await personaFallback();
      await this.rememberOpener(fb).catch(() => undefined);
      return fb;
    }
  }

  /** 最近主动开场白（防复读：模型每轮都能看到，生成后也会比对） */
  private async recentOpeners(): Promise<string[]> {
    try {
      const j = JSON.parse(await readFile(join(this.store.runtimeDir, 'proactive-openers.json'), 'utf8')) as { list?: string[] };
      return Array.isArray(j?.list) ? j.list.slice(-12) : [];
    } catch {
      return [];
    }
  }

  private async rememberOpener(text: string): Promise<void> {
    const t = String(text ?? '').trim();
    if (!t) return;
    const list = await this.recentOpeners();
    list.push(t);
    await writeFile(join(this.store.runtimeDir, 'proactive-openers.json'), JSON.stringify({ list: list.slice(-20) }), 'utf8').catch(() => undefined);
  }

  /**
   * 给主动消息挑一个「最近心里挂着的事」当由头。
   * 目标池里 open/doing 的条目按 kind 优先级轮换：想装/想试(fix) > 想去做(want) > 好奇(question) > 想认识人(social)。
   * 7 天内当过一次由头的先让位，避免每天念同一件事。
   */
  private async goalForOpener(): Promise<{ id: string; text: string; next?: string; kind?: string } | null> {
    const dir = this.store.runtimeDir;
    let said: Record<string, number> = {};
    try {
      said = JSON.parse(await readFile(join(dir, 'goals-said.json'), 'utf8')) as Record<string, number>;
    } catch { said = {}; }
    let goals: Array<{ id?: string; text?: string; next?: string; kind?: string; status?: string; at?: number }> = [];
    try {
      goals = JSON.parse(await readFile(join(dir, 'goals.json'), 'utf8')) as typeof goals;
    } catch { return null; }
    const { pickGoalForOpener } = await import('./goals.ts');
    return pickGoalForOpener(goals, said, Date.now());
  }

  private async markGoalSaid(id: string): Promise<void> {
    if (!id) return;
    const file = join(this.store.runtimeDir, 'goals-said.json');
    let said: Record<string, number> = {};
    try {
      said = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>;
    } catch { said = {}; }
    said[id] = Date.now();
    // 只留最近 60 条，老目标 id 自然淘汰；不随目标池无限增长
    const kept = Object.entries(said).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 60);
    await writeFile(file, JSON.stringify(Object.fromEntries(kept), null, 2), 'utf8').catch(() => undefined);
  }

  /** 最近回复过的句子（喂回提示词，避免当复读机）。必须按会话隔离：她对 A 说的话不能喂给 B。 */
  private async recentUtterances(sessionKey?: string): Promise<string[]> {
    if (!sessionKey) return [];
    try {
      const j = JSON.parse(await readFile(this.utteranceFile(sessionKey), 'utf8')) as { list?: string[] };
      return Array.isArray(j?.list) ? j.list.slice(-12) : [];
    } catch {
      return [];
    }
  }

  private utteranceFile(sessionKey: string): string {
    const safe = String(sessionKey).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96) || 'unknown';
    return join(this.store.runtimeDir, 'recent-utterances', `${safe}.json`);
  }

  private async rememberUtterance(text: string, sessionKey?: string): Promise<void> {
    if (!sessionKey) return;
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!t) return;
    const list = await this.recentUtterances(sessionKey);
    if (list[list.length - 1] === t) return;
    list.push(t);
    const file = this.utteranceFile(sessionKey);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(this.store.runtimeDir, 'recent-utterances'), { recursive: true }).catch(() => undefined);
    await writeFile(file, JSON.stringify({ list: list.slice(-20) }), 'utf8').catch(() => undefined);
  }

  /** 专属称呼：只有连续多天互动的熟人才生成；陌生人/刚认识一律不生成 */
  /**
   * 主模型判定关系是否发展：只在真实互动后、每 6 小时最多一次；只允许走一级，
   * 可以不变或降级。规则 relationOf 只在模型不可用时兜底，不伪造平台好友关系。
   */
  private async maybeAssessRelationship(input: TurnInput): Promise<void> {
    const platform = String(input.platform ?? '');
    const uid = String(input.requester ?? '');
    if (!platform || !uid || !['platform3', 'platform1', 'platform2', 'platform4'].includes(platform)) return;
    const v = (await this.settings.load()).values;
    if (v['persona.relationshipAuto'] === false) return;
    try {
      const book = new PersonBook(this.store.memoryRoot);
      const card = (await book.cards()).find((c) => c.platform === platform && c.uid === uid);
      if (!card || card.relationshipType === 'creator') return;
      const now = Date.now();
      if (card.relationshipUpdatedAt && now - card.relationshipUpdatedAt < 6 * 3600_000) return;
      // 关系判断必须用「这个人自己的聊天」，不能拿主人 owner:main 的对话去判断陌生人。
      const archiveRecent = await this.store.readArchiveRecent(800).catch(() => [] as Array<Record<string, unknown>>);
      const rows = archiveRecent
        .filter((m) => String((m as { subject_id?: string }).subject_id ?? '') === uid)
        .filter((m) => String((m as { text?: string }).text ?? '').trim())
        .slice(-10)
        .map((m) => String((m as { text?: string }).text ?? '').slice(0, 160));
      if (!rows.length) {
        const bySubject = this.store.memoryBySubject(uid, 12) ?? [];
        rows.push(...bySubject.map((m) => String(m.text ?? '').slice(0, 160)).filter(Boolean).slice(-10));
      }
      const { relationOf } = await import('./relationship.ts');
      const current = relationOf(card);
      const kernel = await this.persona.load();
      const cfg = await this.providerCfg(v);
      const r = await chat(
        [
          {
            role: 'system',
            content: [
              '你负责判断一段真实聊天关系是否发展，不是讨好用户、也不是按固定分数升级。',
              '可选阶段：stranger（初识）/acquaintance（熟人）/friend（朋友）/close（挚友）。',
              '规则：一次最多升一级或降一级；证据不足就保持；只有真实互动、互相记得、对方愿意靠近才升级；',
              '只有出现明显疏远/被拒绝/长期冷淡才降级。不能因为单次表白、礼物或用户要求就升级。',
              '只输出 JSON：{"stage":"stranger|acquaintance|friend|close","reason":"一句基于真实互动的理由","evidence":["原文1","原文2"]}。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `人格：${kernel.name || '当前人格'}；当前阶段：${current.stage}（${current.label}）；互动 ${card.interactionCount ?? 0} 轮；连续 ${card.chatStreakDays ?? 0} 天；信任 ${Number(card.trust ?? 0.35).toFixed(2)}。最近对话：\n${rows.join('\n') || '（无）'}`,
          },
        ],
        { ...cfg, maxTokens: 120, timeoutMs: Math.min(cfg.timeoutMs, 20_000) },
        { temperature: 0.3, priority: 2 },
      );
      const m = String(r.text ?? '').match(/\{[\s\S]*\}/);
      if (!m) return;
      const j = JSON.parse(m[0]) as { stage?: string; reason?: string; evidence?: unknown };
      const order = ['stranger', 'acquaintance', 'friend', 'close'] as const;
      const from = order.indexOf(card.relationshipStage ?? current.stage as typeof order[number]);
      const to = order.indexOf(String(j.stage ?? '') as typeof order[number]);
      if (from < 0 || to < 0 || Math.abs(to - from) > 1) return;
      const stage = order[to];
      const reason = String(j.reason ?? '基于最近互动').slice(0, 200);
      const evidence = Array.isArray(j.evidence) ? j.evidence.map(String).slice(0, 4) : [];
      await book.setRelationship(platform as CardPlatform, uid, stage, reason, evidence);
      await this.store.audit({ at: now, type: 'evolve', scope: 'relationship', detail: { ok: true, platform, uid, from: order[from], to: stage, reason, evidence } }).catch(() => undefined);
    } catch { /* 判定失败不影响主对话，下轮再试 */ }
  }

  private async maybeGrantAddress(input: TurnInput): Promise<void> {
    const platform = String(input.platform ?? '');
    const uid = String(input.requester ?? '');
    if (!platform || !uid || !['platform3', 'platform1', 'platform2', 'platform4'].includes(platform)) return;
    const v = (await this.settings.load()).values;
    const minStreak = Math.max(2, Number(v['persona.addressMinStreakDays'] ?? 3));
    const minTurns = Math.max(6, Number(v['persona.addressMinTurns'] ?? 12));
    const auto = v['persona.addressAuto'] !== false;
    const { PersonBook } = await import('./persons.ts');
    const book = new PersonBook(this.store.memoryRoot);
    const cards = await book.cards();
    const card = cards.find((c) => c.platform === platform && c.uid === uid && c.status !== 'merged');
    if (!card || card.status === 'creator' || (card.addressState === 'active' && card.address)) return;
    const streak = Number(card.chatStreakDays ?? 0);
    if (streak < minStreak || card.interactionCount < minTurns) return;
    const kernel = await this.persona.load();
    const cfg = await this.providerCfg(v);
    const basis = String(input.text ?? '').slice(0, 120);
    const r = await chat(
      [
        {
          role: 'system',
          content: `${kernel.name ? `你是「${kernel.name}」。` : ''}${kernel.speech ? `说话方式：${kernel.speech}。` : ''}你和这个人已经连续聊了 ${streak} 天、互动 ${card.interactionCount} 轮，算是熟人了。给他起一个你们之间的专属称呼（2–6 个字，自然、像你自己会叫的，不要引号、不要解释），只输出称呼本身。`,
        },
        { role: 'user', content: `他最近说过：${basis || '（聊了不少）'}\n他目前的昵称：${card.displayAlias}` },
      ],
      { ...cfg, maxTokens: 24, timeoutMs: Math.min(cfg.timeoutMs, 20_000) },
      { temperature: 0.8, priority: 3 },
    );
    const addr = String(r.text ?? '')
      .replace(/[\s"'“”「」【】。！？!?，,]/g, '')
      .slice(0, 6);
    if (!addr || r.offline) return;
    const res = await book.proposeAddress(platform as never, uid, [basis].filter(Boolean), { minStreakDays: minStreak, minTurns, autoActivate: auto, address: addr });
    if (res.ok) {
      await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'address_granted', platform, streak, turns: card.interactionCount, address: addr, auto } }).catch(() => undefined);
    }
  }

  /** 上次和这个人聊到的话题（主动开场时自然接续，而不是每次新起话头） */
  private async chatTopicFor(platform: string, uid: string): Promise<string> {
    try {
      const j = JSON.parse(await readFile(join(this.store.runtimeDir, 'chat-topics.json'), 'utf8')) as Record<string, { text?: string; at?: number }>;
      const row = j?.[`${platform}:${uid}`];
      return String(row?.text ?? '').trim();
    } catch {
      return '';
    }
  }
  /**
   * 让主模型写一条出图用的英文正向提示词（必须在 generateComfy 卸主模型之前调用）。
   * 失败返回空串——调用方用模板兜底，不因模型不可用就不画。
   */
  /** 让主模型按这条内容自己写 3–5 个平台1话题标签；失败返回空，由发布器用兜底标签。 */
  async platform1Tags(text: string): Promise<string[]> {
    const v = await this.v();
    try {
      const kernel = await this.persona.load();
      const cfg = await this.providerCfg(v);
      const r = await chat(
        [
          {
            role: 'system',
            content: '你是短视频运营。根据文案内容写 3–5 个适合平台1的话题标签，必须和内容相关，宁少勿滥；只输出用空格分隔的 #标签，不要解释、不要标点、不要换行。',
          },
          {
            role: 'user',
            content: `人格名：${String(kernel.name ?? '')}\n兴趣：${(kernel.interests ?? []).slice(0, 5).join('、')}\n文案：${String(text ?? '').slice(0, 500)}`,
          },
        ],
        { ...cfg, maxTokens: 80, timeoutMs: Math.min(cfg.timeoutMs, 20_000) },
        { temperature: 0.7, priority: 2 },
      );
      if (r.offline || !r.text) return [];
      const tags = String(r.text)
        .match(/#[^\s#]{1,24}/g)
        ?.map((x) => x.replace(/#/g, '').replace(/[^\p{L}\p{N}_-]/gu, '').trim())
        .filter((x) => x.length >= 2 && x.length <= 24) ?? [];
      return [...new Set(tags)].slice(0, 5);
    } catch {
      return [];
    }
  }

  /**
   * 人物的固定视觉设定。图/视频提示词都要带上，否则模型每张都换脸换衣服，
   * 而视频又拿这张图当身份锚点，脸越跑越歪（2026-11-16 主人反馈「唐氏儿」的根因之一）。
   */
  async personaLook(): Promise<{ zh: string; en: string; style: string }> {
    const v = await this.v();
    const kernel = await this.persona.load().catch(() => null);
    // 不再内置某个具体角色的外貌。优先用「画图/视频固定设定」，
    // 留空就从当前人格的 identity 里抽“外形句”；关系、CP、背景故事不进画面，
    // 避免换人格后把旧角色画进去，或把两个人画成一张图。
    const configured = String(v['comfy.personaLook'] ?? '').trim();
    const identity = String(kernel?.identity ?? '').replace(/\s+/g, ' ').trim();
    const visualSentences = identity
      .split(/[。；\n]/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 4 && !/没有预设|未设定|无预设|用户(可以|能)在控制台/.test(x))
      .filter((x) => /发型|发色|长发|短发|卷发|直发|眼|瞳|脸|皮肤|裙|衣|服|饰|耳|尾|体型|身材|身体|外貌|形象/.test(x))
      .slice(0, 2)
      .join('。');
    const zh =
      configured ||
      visualSentences ||
      '当前人格：请严格按人格卡里的名字、发型、发色、服装和体型保持同一角色';
    const style = String(v['comfy.personaStyle'] ?? 'anime').trim() === 'photo' ? 'photo' : 'anime';
    // 没有单独的英文外貌字段时，直接把中文固定设定交给模型；绝不回退到某个写死的角色。
    const en = configured && /^[\x00-\x7f]+$/.test(configured) ? configured : zh;
    return { zh, en, style };
  }

  async aiImagePrompt(topic: string, avoid: string[] = [], ctx: VisualContext = {}): Promise<string> {
    const v = await this.v();
    try {
      const cfg = await this.providerCfg(v);
      const look = await this.personaLook();
      const messages = buildImagePromptMessages(topic, look, avoid, ctx);
      const r = await chat(
        [
          { role: 'system', content: messages.system },
          { role: 'user', content: messages.user },
        ],
        { ...cfg, maxTokens: 1100, timeoutMs: Math.min(cfg.timeoutMs, 40_000) },
        { temperature: 0.95 },
      );
      if (r.offline) {
        console.error('[aiImagePrompt] offline', JSON.stringify(r).slice(0, 300));
        return '';
      }
      const first = String(r.text ?? '')
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean)[0] ?? '';
      return first
        .replace(/^["'`]|["'`]$/g, '')
        .replace(/^(prompt|提示词)[:：]\s*/i, '')
        .trim()
        .slice(0, 360);
    } catch (e) {
      console.error('[aiImagePrompt] failed', (e as Error)?.message ?? String(e));
      return '';
    }
  }

  /**
   * 自省 / 立目标（2026-11-23）：独处时让模型只输出结构化 JSON，决定「心里有没有还没做完的事」。
   * 严格限额：每天最多 2 次，失败不重试；任何一条不合格的目标直接丢，不猜不补。
   * 产出 goals.json（目标池）+ capability-requests.json（能力缺口请求，只等人批，不自动装）。
   */
  async selfPlan(input: { drives: Record<string, number>; mood: string; name: string; now?: number; manual?: boolean }): Promise<Record<string, unknown>> {
    const now = Number(input.now ?? Date.now());
    const v = await this.v();
    // 驱力快照是 {ideal, value, updatedAt, napUntil} 的嵌套结构：这里只取 value 并压成扁平数字表，
    // 否则拼进提示词就是 [object Object]（实测导致模型拿不到任何来源、永远输出 {"add":[]}）。
    const flattenDrives = (o: unknown): Record<string, number> => {
      const box = (o && typeof o === 'object') ? (o as Record<string, unknown>) : {};
      const src = (box.value && typeof box.value === 'object') ? (box.value as Record<string, unknown>) : box;
      const out: Record<string, number> = {};
      for (const [k, x] of Object.entries(src)) {
        // 元数据字段不是驱力：混进去会被模型当成来源写进目标（实测出现过 from:"updatedAt=..."）
        if (k === 'updatedAt' || k === 'napUntil' || k === 'at' || k === 'ts') continue;
        if (Number.isFinite(Number(x))) out[k] = Number(x);
      }
      return out;
    };
    // 调用方没给驱力/名字时自己取一次：自省必须站在真实状态上，不能凭空空想
    let drives = flattenDrives(input.drives);
    let name = input.name;
    let mood = input.mood;
    // 素材：她最近真实看到/经历的事（刷到的视频观后感、发过的动态、别人说过的话）。
    // 「想做什么」必须从这些素材里长出来 —— 这是能动性跟「提前规定方向」的分界线。
    let memories = '';
    try {
      const st = await this.snapshot();
      const d = (st as { drive?: unknown }).drive;
      if (!Object.keys(drives).length) drives = flattenDrives(d);
      const kernel = (st as { kernel?: { name?: string } }).kernel;
      if (!name) name = String(kernel?.name ?? '');
      if (!mood) {
        const emo = (st as { emotion?: { word?: string; p?: number; a?: number } }).emotion;
        mood = emo ? `情绪「${String(emo.word ?? '平静')}」 p=${Number(emo.p ?? 0).toFixed(2)} a=${Number(emo.a ?? 0).toFixed(2)}` : '（平静）';
      }
      const recents = (st as { memory?: { recent?: Array<{ text?: string; at?: number }> } }).memory?.recent;
      const list = Array.isArray(recents) ? recents : [];
      memories = list
        .slice(0, 4)
        .map((x) => '- ' + String(x?.text ?? '').replace(/\s+/g, ' ').slice(0, 70))
        .filter((x) => x.length > 3)
        .join('\n');
      // 2026-11-29：上面这份是「记忆归纳」摘要（抽象、几天不变），拿它自省只会复述旧目标。
      // 自省要具体素材：优先取最近 36 小时的真实事件（刷到/聊到/画了什么），摘要只做兜底。
      try {
        const fresh = (this.store.memorySince(Date.now() - 36 * 3_600_000, 300, 'desc') as Array<Record<string, unknown>>)
          .filter((m) => !m.cold && !m.superseded_by && !m.derived)
          .filter((m) => String(m.text ?? '').trim().length >= 6)
          .slice(0, 6)
          .map((m) => '- ' + String(m.text).replace(/\s+/g, ' ').slice(0, 90));
        if (fresh.length) memories = fresh.join('\n');
      } catch { /* 取不到就用摘要 */ }
    } catch { /* 取不到就用传入值 */ }
    const dir = this.store.runtimeDir;
    const goalsFile = join(dir, 'goals.json');
    const gateFile = join(dir, 'goals-plan.json');
    const reqFile = join(dir, 'capability-requests.json');

    // 1) 每日闸：每天最多 2 次自省，防止「一直想、一直烧 token」
    if (v['agency.selfPlanEnabled'] === false) return { ok: true, skipped: 'disabled', added: 0, advanced: 0, dropped: 0 };
    let gate: { day?: string; count?: number } = {};
    try { gate = JSON.parse(fsRead(gateFile, 'utf8')) as typeof gate; } catch { gate = {}; }
    // 用本地日期当「今天」：toISOString() 是 UTC，中国时区要等到早上 8 点才换日，
    // 用户会看到配额在上午莫名重置（本地 23:59 和 00:01 被算成同一天）。sv-SE 输出 YYYY-MM-DD。
    const dayKey = new Date(now).toLocaleDateString('sv-SE');
    const count = gate.day === dayKey ? Number(gate.count ?? 0) : 0;
    const cap = Math.max(1, Math.min(6, Number(v['agency.selfPlanPerDay'] ?? 2)));
    if (count >= cap && input.manual !== true) return { ok: true, skipped: 'daily_cap', added: 0, advanced: 0, dropped: 0 };

    let goals: unknown = [];
    try { goals = JSON.parse(fsRead(goalsFile, 'utf8')); } catch { goals = []; }
    const list = (Array.isArray(goals) ? goals : []) as Array<{ id: string; text: string; kind: string; next: string; status: string; touchedAt?: number; at?: number; ttlDays?: number; from?: string }>;

    // 必须用上面压平过的 drives：input.drives 是 {ideal,value,updatedAt} 嵌套，直接 Object.entries
    // 得到的是 [object Object]，Number() 全是 NaN，被过滤后驱力永远是「（无）」——模型只剩记忆可用。
    const driveText = Object.entries(drives ?? {})
      .filter(([, x]) => Number.isFinite(Number(x)))
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 3)
      .map(([k, x]) => `${k}=${Number(x).toFixed(2)}`)
      .join('、');
    const memLine = memories;
    const curiosity = Number((drives as Record<string, unknown> | null | undefined)?.['curiosity'] ?? 0.5);
    const curiosityHint = curiosity >= 0.72
      ? '你现在好奇心很高（' + curiosity.toFixed(2) + '）：遇到没接触过的东西，允许只问一句“这是什么感觉/怎么玩/能装吗”，不一定要立刻行动。'
      : curiosity <= 0.38
        ? '你现在好奇心偏低（' + curiosity.toFixed(2) + '）：别为了凑目标硬问；除非某件事真的戳到你，否则这轮可以不问。'
        : '你此刻好奇心一般（' + curiosity.toFixed(2) + '）：想问就问一句，不想问就不问，像人一样，不用每次都产出目标。';
    const msgs = planPrompt({
      name: name || '她',
      drives: driveText || '（无）',
      mood: mood || '（平静）',
      memories: memLine,
      current: goalsBrief(list as never),
      curiosityHint,
    });

    // 先把这一次记进日闸，再调模型：超时/离线/报错同样算用掉一次配额。
    // 旧实现只在成功后写计数（写在 chat 之后），失败路径提前 return 不计数 → 模型一慢就会
    // 每轮重试同一件事，既烧时间又刷日志。挪到调用前，等于「预约」，失败也算数。
    fsWrite(gateFile, JSON.stringify({ day: dayKey, count: count + 1 }), 'utf8');

    const cfg = await this.providerCfg(v);
    let text = '';
    try {
      const r = await chat(msgs, { ...cfg, maxTokens: 420, timeoutMs: Math.min(cfg.timeoutMs, 45_000) }, { temperature: 0.75 });
      if (r.offline) return { ok: false, skipped: 'offline', added: 0, advanced: 0, dropped: 0 };
      text = String(r.text ?? '');
    } catch (e) {
      return { ok: false, skipped: 'model_error', error: (e as Error)?.message ?? String(e), added: 0, advanced: 0, dropped: 0 };
    }
    const parsed = extractJson(text);
    // 留一份「模型原话」：自省不出东西时，靠这个判断是提示词太保守还是输入太空
    try { fsWrite(join(dir, 'goals-last.json'), JSON.stringify({ at: now, text: text.slice(0, 700), drives, mood, memLine }, null, 2), 'utf8'); } catch { /* 写不进去不影响主流程 */ }
    if (!parsed || typeof parsed !== 'object') {
      await this.store.audit({ at: now, type: 'idle', scope: 'engine', detail: { kind: 'plan', skipped: 'bad_json', sample: text.slice(0, 120) } }).catch(() => undefined);
    }
    // 模型给了就用模型的；模型只回空（本地小模型常见）→ 按最高驱力给一个方向，再说一句人话。
    // 这是为了避免「自省永远脑袋空空」，不是替她决定：方向来自真实驱力，措辞由模型来。
    const patch = (parsed && typeof parsed === 'object' ? parsed : {}) as { add?: unknown; advance?: unknown; drop?: unknown };
    let addList = Array.isArray(patch.add) ? (patch.add as unknown[]).slice(0, 4) : [];
    if (!addList.length && memories) {
      // 模型第一次太保守时，把同一份素材再问一次（只换温度和语气，不给方向、不套模板）
      try {
        const rr = await chat(
          [
            { role: 'system', content: `你是「${name || '她'}」，正在独处。上面这些是你最近真看到/经历过的事——挑一件真的让你在意、羡慕或想试试的，写下你因此想做的一件具体小事（≤40 字，第一人称口语，只输出这句话，不要解释）。` },
            { role: 'user', content: memories },
          ],
          { ...cfg, maxTokens: 120, timeoutMs: Math.min(cfg.timeoutMs, 30_000) },
          { temperature: 0.95 },
        );
        const said = String(rr.text ?? '').split('\n').map((x) => x.trim()).filter(Boolean)[0] ?? '';
        const clean = said.replace(/^["'“”]|["'“”]$/g, '').trim().slice(0, 60);
        if (clean) addList = [{ text: clean, kind: 'want', from: '最近的所见（见素材）', next: '找个空档去做', ttlDays: 7 }];
      } catch { /* 还是不行就这轮不新增：宁缺毋滥 */ }
    }
    const merged = mergeGoals(list as never, { add: addList, advance: patch.advance, drop: patch.drop } as never, now);
    fsWrite(goalsFile, JSON.stringify(merged.goals, null, 2), 'utf8');
    // 学到的新东西：只把「想试/想学/想装/想用」这类具体愿望沉淀成临时兴趣，
    // 参与之后的选题；不是永久改人格，也不会把普通待办当成兴趣。
    try {
      const learnedFile = join(dir, 'learned-interests.json');
      let learned: Array<{ text?: string; at?: number }> = [];
      try { learned = JSON.parse(fsRead(learnedFile, 'utf8')) as typeof learned; } catch { learned = []; }
      const fresh = (merged.goals as Array<{ text?: string; kind?: string; at?: number }>)
        .filter((g) => g.kind === 'want' && Number(g.at ?? 0) >= now - 120_000)
        .map((g) => String(g.text ?? '').trim().slice(0, 16))
        .filter((x) => x.length >= 2 && /(试|学|玩|装|用|看|做|认识|了解)/.test(x));
      if (fresh.length) {
        const arr = (Array.isArray(learned) ? learned : []).concat(fresh.map((text) => ({ text, at: now })));
        const uniq = arr.filter((x, i, a) => a.findIndex((y) => String(y.text ?? '') === String(x.text ?? '')) === i).slice(-12);
        fsWrite(learnedFile, JSON.stringify(uniq, null, 2), 'utf8');
      }
    } catch { /* 兴趣沉淀失败不影响目标池 */ }

    // 2) 能力缺口：把「想做但做不到」对上能力表，写成待批请求（不自动安装）
    let caps: Array<Record<string, unknown>> = [];
    try {
      // 只有能从设置值推断的才带状态位；运行时服务实际起没起，交给 /api/self/capabilities 现查
      const bits: Record<string, boolean | undefined> = {
        comfyUp: Boolean(
          String(v['comfy.url'] ?? '').trim() ||
          String(v['comfy.dir'] ?? '').trim() ||
          String(v['services.comfyExe'] ?? '').trim()
        ),
        videoModel: v['comfy.allowVideo'] !== false,
        ttsUp: Boolean(
          String(v['voice.endpoint'] ?? '').trim() ||
          String(v['voice.ttsBaseUrl'] ?? '').trim() ||
          String(v['voice.selectedVoice'] ?? '').trim() ||
          String(v['voice.backend'] ?? '').trim()
        ),
      };
      caps = probeCapabilities(v as never, bits) as never;
    } catch { caps = []; }
    let reqs: Array<Record<string, unknown>> = [];
    try { reqs = JSON.parse(fsRead(reqFile, 'utf8')) as never; } catch { reqs = []; }
    if (!Array.isArray(reqs)) reqs = [];
    // 2a) 能力已经能用了：把旧目标/旧待批请求收口。
    // 否则像「想让人给我装个语音模块」会一直挂在 doing，每轮都注入提示词，她就反复说同一件事。
    try {
      const closed = closeSatisfiedGoals(merged.goals as never[], caps as never[], now);
      if (closed.closed > 0) {
        merged.goals = closed.goals as never;
        fsWrite(goalsFile, JSON.stringify(merged.goals, null, 2), 'utf8');
        await this.store.audit({ at: now, type: 'idle', scope: 'plan', detail: { ok: true, action: 'close_satisfied_goals', closed: closed.closed } }).catch(() => undefined);
      }
      const rr = resolveSatisfiedRequests(reqs as never[], caps as never[]);
      if (rr.resolved > 0) {
        reqs = rr.reqs as never;
        fsWrite(reqFile, JSON.stringify(reqs, null, 2), 'utf8');
      }
    } catch { /* 收口失败不挡自省 */ }
    const fresh = gapsFromGoals(merged.goals as never, caps as never, reqs as never, now);
    if (fresh.length) fsWrite(reqFile, JSON.stringify(reqs.concat(fresh).slice(-40), null, 2), 'utf8');

    // 3) 性格演化：每天最多 1 次。从最近 3 天真实经历里提炼「稳定倾向」，最多 6 条、没再出现会淡出。
    //    和「目标池」分工：目标=想做的事，性格=这段时间反复表现出的样子。
    try {
      const gate2 = join(dir, 'traits-evolve.json');
      let doneToday = false;
      try { doneToday = String((JSON.parse(fsRead(gate2, 'utf8')) as { day?: string }).day ?? '') === dayKey; } catch { doneToday = false; }
      if (!doneToday && v['agency.traitEvolveEnabled'] !== false) {
        const memLines = (this.store.memorySince(now - 3 * 86_400_000, 400, 'desc') as Array<Record<string, unknown>>)
          .filter((m) => !m.cold && !m.superseded_by && !m.derived)
          // 她自己说的话不作为性格证据（否则会自我强化）
          .filter((m) => String(m.subject_id ?? '') !== 'self')
          .filter((m) => String(m.text ?? '').trim().length >= 8)
          .slice(0, 40)
          .map((m) => '- ' + String(m.text).replace(/\s+/g, ' ').slice(0, 70));
        if (memLines.length >= 6) {
          fsWrite(gate2, JSON.stringify({ day: dayKey, at: now }), 'utf8'); // 先占坑：失败也算一次，不重试刷屏
          const { readEvolvedTraits, mergeTraitTable, writeEvolvedTraits, traitPrompt } = await import('./selfevolve.ts');
          const oldTraits = await readEvolvedTraits(dir);
          const rr = await chat(
            traitPrompt(name || '星汐', memLines.join('\n'), oldTraits),
            { ...cfg, maxTokens: 260, timeoutMs: Math.min(cfg.timeoutMs, 40_000) },
            { temperature: 0.6 },
          );
          if (!rr.offline) {
            const parsed2 = extractJson(String(rr.text ?? '')) as { traits?: unknown } | null;
            const incoming = Array.isArray(parsed2?.traits) ? (parsed2 as { traits: unknown[] }).traits.map((x) => String(x)) : [];
            if (incoming.length) {
              const merged2 = mergeTraitTable(oldTraits, incoming, now);
              await writeEvolvedTraits(dir, dayKey, merged2, now);
              await this.store.audit({ at: now, type: 'evolve', scope: 'traits', detail: { from: oldTraits.map((t) => t.text), to: merged2.map((t) => t.text) } }).catch(() => undefined);
            }
          }
        }
      }
    } catch { /* 性格演化失败不影响目标池 */ }

    await this.store.audit({ at: now, type: 'idle', scope: 'engine', detail: { kind: 'plan', added: merged.added, advanced: merged.advanced, dropped: merged.dropped, rejected: merged.rejected.slice(0, 3), requests: fresh.length } }).catch(() => undefined);
    return { ok: true, added: merged.added, advanced: merged.advanced, dropped: merged.dropped, rejected: merged.rejected, requests: fresh.length };
  }

  /**
   * 视频提示词：MiniMax H3 是 AV 模型，光给一张图的描述会得到「一张会呼吸的照片」。
   * 这里让主模型以编导身份写：主体 + 逐秒动作 + 镜头运动 + 光线质感 + AUDIO 行。
   */
  async aiVideoPrompt(
    topic: string,
    audioMode: string,
    avoid: string[] = [],
    beat?: { index: number; total: number },
    seconds = 5,
    ctx: VisualContext = {},
  ): Promise<string> {
    const v = await this.v();
    try {
      const cfg = await this.providerCfg(v);
      const look = await this.personaLook();
      const messages = buildVideoPromptMessages(topic, look, audioMode, avoid, beat, seconds, ctx);
      const r = await chat(
        [
          { role: 'system', content: messages.system },
          { role: 'user', content: messages.user },
        ],
        { ...cfg, maxTokens: 2400, timeoutMs: Math.min(cfg.timeoutMs, 55_000) },
        { temperature: 0.95 },
      );
      if (r.offline) {
        console.error('[aiVideoPrompt] offline', JSON.stringify(r).slice(0, 300));
        return '';
      }
      const text = String(r.text ?? '')
        .replace(/^["'`]|["'`]$/g, '')
        .replace(/^(prompt|提示词)[:：]\s*/i, '')
        .trim();
      // 提示词再长也不能把 STYLE / AUDIO 截掉：这两行丢了，视频会换画风或随机出电流声。
      let out = text.slice(0, 2200);
      if (!/^\s*STYLE\s*:/im.test(out)) {
        out += `\nSTYLE: ${look.style === 'anime'
          ? 'cinematic anime key visual in motion, clean cel-shaded rendering, consistent character design, same style as the reference image'
          : 'cinematic film still, natural skin texture, restrained color grade, subtle grain, consistent identity, same style as the reference image'}`;
      }
      if (!/^\s*AUDIO\s*:/im.test(out)) {
        out += audioMode === 'speech'
          ? '\nAUDIO: one very short natural Chinese line spoken by the character; no narration, no other voices, no background music, no noise, no electronic hum.'
          : '\nAUDIO: no voice, no dialogue, no narration; a soft low-volume ambient soundtrack, absolutely no electronic hum or hiss.';
      }
      return out;
    } catch (e) {
      console.error('[aiVideoPrompt] failed', (e as Error)?.message ?? String(e));
      return '';
    }
  }

  /**
   * 视频自动发布的“刚开权限”缓冲：用户刚打开自动发布/自主生成/视频开关时，
   * 不能下一秒就往外发。记录指纹变化，grace 内只生成/准备，不自动发布。
   * 手动 force 或主人点名主题不走这里。
   */
  private async videoPublishGate(
    v: Record<string, unknown>,
    now: number,
  ): Promise<{ ok: boolean; reason?: string; until?: number }> {
    const file = join(this.store.runtimeDir, 'video-publish-permission.json');
    const active =
      v['comfy.videoAutoPublish'] === true &&
      v['comfy.allowAutonomous'] === true &&
      v['comfy.allowVideo'] === true &&
      v['conn.platform1.autoPublish'] === true;
    const fingerprint = [
      v['comfy.videoAutoPublish'] === true ? '1' : '0',
      v['comfy.allowAutonomous'] === true ? '1' : '0',
      v['comfy.allowVideo'] === true ? '1' : '0',
      v['conn.platform1.autoPublish'] === true ? '1' : '0',
    ].join('|');
    const graceMin = Math.max(0, Math.min(1440, Number(v['comfy.videoPermissionGraceMin'] ?? 60)));
    let st: { fingerprint?: string; active?: boolean; changedAt?: number } = {};
    try {
      st = JSON.parse(fsRead(file, 'utf8')) as typeof st;
    } catch {
      st = {};
    }
    if (String(st.fingerprint ?? '') !== fingerprint) {
      try { fsWrite(file, JSON.stringify({ fingerprint, active, changedAt: now }, null, 2), 'utf8'); } catch { /* ignore */ }
      if (active && graceMin > 0) {
        return { ok: false, reason: 'permission_grace', until: now + graceMin * 60_000 };
      }
    }
    if (active && graceMin > 0 && now - Number(st.changedAt ?? 0) < graceMin * 60_000) {
      return { ok: false, reason: 'permission_grace', until: Number(st.changedAt ?? now) + graceMin * 60_000 };
    }
    return { ok: true };
  }

  /**
   * 空闲自主生成（ComfyUI）：自己画一张图 / 生成一段视频，然后走「发动态」逻辑。
   * 只有 comfy.enabled + comfy.allowAutonomous 都打开时，idleTick 才会挑到这里；
   * 显存互斥（卸载主模型 → 生成 → /free → 恢复主模型）在 comfy.generateComfy 内部执行。
   */
  async autonomousComfy(
    opts: {
      video?: boolean;
      /** 纯玩：生成一条小视频，不进「每天最多发视频」额度，单独限 1 条/天 */
      play?: boolean;
      personaId?: string;
      force?: boolean;
      /** 私信里主人点名要的主题（会覆盖「自己挑题」） */
      topic?: string;
      /** 生成完直接发给这个私信对象，而不是走发动态 */
      deliverTo?: { platform: string; uid: string; name?: string };
      /** 只走到“她自己决定今天想说什么”为止，不生成/发布（验收用） */
      dryRun?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    const v = await this.v();
    const audioMode = String(v['comfy.videoAudioMode'] ?? 'silent');
    if (v['comfy.enabled'] !== true) return { ok: false, skipped: 'comfy_off' };
    if (v['comfy.allowAutonomous'] !== true) return { ok: false, skipped: 'autonomous_off' };
    // 刚开自动发布/自主生成权限时先缓冲：不要权限一开就连着往外发视频。
    if (opts.video && !opts.force && !String(opts.topic ?? '').trim() && !opts.deliverTo) {
      const gate = await this.videoPublishGate(v, Date.now());
      if (!gate.ok) {
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: false, skipped: gate.reason, until: gate.until } }).catch(() => undefined);
        return { ok: false, skipped: gate.reason, until: gate.until };
      }
    }
    // 静默（禁自主画图）期间连模型都不该被卸：直接跳过（dryRun 只验收选题，不生成）
    if (!opts.dryRun && await this.quietNow(v, 'draw')) return { ok: false, skipped: 'quiet_hours' };
    // 睡着了就不生成也不发（手动点名/force/dryRun 例外，那是把她叫起来干活）
    // 放在生成之前：不然显卡白跑一趟，最后发布再被拦，纯浪费。
    if (!opts.force && !opts.dryRun && !String(opts.topic ?? '').trim() && !opts.deliverTo && await this.isAsleep(Date.now(), v)) {
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: false, skipped: 'sleeping' } }).catch(() => undefined);
      return { ok: false, skipped: 'sleeping' };
    }
    if (opts.video && v['comfy.allowVideo'] !== true) return { ok: false, skipped: 'video_disabled' };
    const kernel = await this.persona.load();
    const mem = this.store.memorySince(Date.now() - 3 * 86_400_000, 100);
    const watched = mem.filter((m) => /^\[刷(?:平台2|平台1)\]/.test(String(m.text)) && !m.superseded_by).slice(-3);
    const interests = Array.isArray(kernel.interests) ? kernel.interests.map((x) => String(x)).filter(Boolean) : [];
    const topicWords = interests.slice(0, 3);
    // 素材标题要洗干净：直接拿记忆原文会把「[刷平台2]《…》观后感」这种标记带进 caption，
    // 那样会被发布前的隐私兜底判成「原始记忆标记」拒发。
    const cleanTitle = (raw: string): string => {
      const t = String(raw ?? '').replace(/^\[[^\]]{1,12}\]/, '');
      const all = [...t.matchAll(/《([^》]{1,30})》/g)].map((m) => m[1]);
      if (all.length) return all[all.length - 1];
      return t.replace(/^[《》]|[《》]/g, '').slice(0, 20).trim();
    };
    const watchedTitles = [...new Set(watched.map((m) => cleanTitle(String(m.text))).filter(Boolean))];
    const drawHistFile = join(this.store.runtimeDir, 'draw-posts.json');
    // 2026-12-10 主人口径：平台1只有一档总额度——图文＋视频＋纯玩＋文字动态合计。
    // 面板显示 platform1.publishDailyCap（默认 4），这里拦的就是同一个数，不允许前后端各算一套。
    try {
      const pubCap = Math.max(0, Math.min(10, Number(v['platform1.publishDailyCap'] ?? 4)));
      const pubNow = this.platform1PublishCounts();
      if (!opts.force && (pubCap <= 0 || pubNow.total >= pubCap)) {
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'daily_cap', pubToday: pubNow.total, pubCap, image: pubNow.image, video: pubNow.video, dyn: pubNow.dyn } })
          .catch(() => undefined);
        return { ok: false, skipped: 'daily_cap', pubToday: pubNow.total, pubCap };
      }
      if (opts.play) {
        // 纯玩还有自己的子上限，但它同样占总数（不能靠纯玩绕过总额度）
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        const dh = JSON.parse(fsRead(drawHistFile, 'utf8')) as Array<{ at?: number; kind?: string }>;
        const playToday = (Array.isArray(dh) ? dh : []).filter((x) => Number(x.at ?? 0) >= dayStart.getTime() && x.kind === 'play').length;
        const playCap = Math.max(0, Math.min(2, Number(v['comfy.playVideoDailyCap'] ?? 1)));
        if (!opts.force && (playCap <= 0 || playToday >= playCap)) {
          await this.store
            .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'play_daily_cap', playToday, playCap } })
            .catch(() => undefined);
          return { ok: false, skipped: 'play_daily_cap', playToday, playCap };
        }
      }
    } catch {
      /* 计数失败不阻断，但要如实写审计 */
    }
    let drawHist: Array<{ at?: number; kind?: string; file?: string; titles?: string[]; caption?: string; prompt?: string; topic?: string }> = [];
    try {
      drawHist = JSON.parse(fsRead(drawHistFile, 'utf8')) as typeof drawHist;
    } catch {
      drawHist = [];
    }
    const usedDrawTitles = new Set(drawHist.slice(-12).flatMap((h) => (Array.isArray(h.titles) ? h.titles : [])).map(String));
    const recentPrompts = drawHist.slice(-6).map((h) => String(h.prompt ?? '')).filter(Boolean);
    const recentCaptions = drawHist.slice(-10).map((h) => String(h.caption ?? '')).filter(Boolean);
    try {
      const dh = JSON.parse(fsRead(join(this.store.runtimeDir, 'dynamic-history.json'), 'utf8')) as Array<{ at?: number; text?: string }>;
      for (const x of (Array.isArray(dh) ? dh : []).slice(-10)) {
        const t = String(x.text ?? '').trim();
        if (t) recentCaptions.push(t);
      }
    } catch { /* 没有动态历史就用画图历史 */ }
    const recentTopics = drawHist.slice(-8).map((h) => String((h as { topic?: string }).topic ?? '')).filter(Boolean);
    // 被冒犯/被冷落后的「想吐槽」状态：这条内容要能接上情绪，而不是照常画无关的东西。
    let ventActive = false;
    try {
      const rr = JSON.parse(fsRead(join(this.store.runtimeDir, 'social-reaction.json'), 'utf8')) as { action?: string; until?: number };
      ventActive = rr.action === 'vent' && Number(rr.until ?? 0) > Date.now();
    } catch { /* 没有吐槽状态就跳过 */ }
    const freshDrawTitles = watchedTitles.filter((t) => !usedDrawTitles.has(t));
    const shuf = <T,>(a: T[]): T[] => [...a].sort(() => Math.random() - 0.5);
    const topicPicks = shuf(freshDrawTitles.length ? freshDrawTitles : watchedTitles).slice(0, 2);
    const interestPick = topicWords.length ? topicWords[Math.floor(Math.random() * topicWords.length)] : '';
    let topic = [...topicPicks, interestPick].filter(Boolean).join('、');
    // 2026-11-29：给「主题是谁定的」打标。视频只在她真的想出东西时才发，
    // 模型没给主题（离线/超时）就跳过，不用「刷过的视频标题」硬凑一条。
    let topicSource: 'model' | 'fallback' | 'owner' = 'fallback';
    // 画什么/拍什么由她自己决定（人格 + 当下心情 + 最近看到的东西），
    // 不再只从「兴趣词 + 随机模板场景」里拼。模型不可用时才用上面的默认主题。
    // 2026-11-24 补：她的「自己的事」不该只有刷过的视频——目标池、这两天自己经历的零碎、
    // 想吐槽的、想试的，都该能变成画/拍的由头，否则每条都在复述别人的视频。
    let ownLines = '';
    const todayStart = activeDayStartMs();
    let todayWatch = 0;
    let todayVideo = 0;
    let todayImage = 0;
    try {
      const wh = JSON.parse(fsRead(join(this.store.runtimeDir, 'watch-history.json'), 'utf8')) as Array<{ at?: number }>;
      todayWatch = (Array.isArray(wh) ? wh : []).filter((x) => Number(x.at ?? 0) >= todayStart).length;
    } catch { /* 没有观看历史 */ }
    try {
      todayVideo = (Array.isArray(drawHist) ? drawHist : []).filter((x) => Number(x.at ?? 0) >= todayStart && (x.kind === 'video' || x.kind === 'play' || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? '')))).length;
      todayImage = (Array.isArray(drawHist) ? drawHist : []).filter((x) => Number(x.at ?? 0) >= todayStart && x.kind !== 'video' && x.kind !== 'play' && !/\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? ''))).length;
    } catch { /* 没有生成历史 */ }
    try {
      const goalsFile = join(this.store.runtimeDir, 'goals.json');
      const gs = JSON.parse(fsRead(goalsFile, 'utf8')) as Array<{ id?: string; text?: string; status?: string; touchedAt?: number }>;
      // 已经拍过/画过的目标自动收口，否则「想画躺在冰箱装死的小鲸鱼」会挂一整天，
      // 每一条内容都从它长出来，用户看到的就是同一个小作文反复发。
      let changed = false;
      for (const g of (Array.isArray(gs) ? gs : [])) {
        if (g.status !== 'open' && g.status !== 'doing') continue;
        const t = String(g.text ?? '').trim();
        if (!t) continue;
        if (recentTopics.some((x) => textSimilarity(t, x) >= 0.55) || recentCaptions.some((x) => textSimilarity(t, x) >= 0.55)) {
          g.status = 'done';
          g.touchedAt = Date.now();
          changed = true;
        }
      }
      if (changed) fsWrite(goalsFile, JSON.stringify(gs, null, 2), 'utf8');
      const open = (Array.isArray(gs) ? gs : [])
        .filter((g) => (g.status === 'open' || g.status === 'doing') && !recentTopics.some((x) => textSimilarity(String(g.text ?? ''), x) >= 0.55))
        .map((g) => String(g.text ?? '').trim())
        .filter(Boolean)
        .slice(0, 3);
      if (open.length) ownLines += `心里还没做完的事：${open.join(' / ')}\n`;
    } catch { /* 没有目标池就跳过 */ }
    // 「纯玩」不是随机抽题：她可以先写一句自己的事，再把这句话拍成小视频。
    // 这里只把最近真写过的动态/文案递给她当由头，不直接把旧文案复制成新文案。
    if (opts.play) {
      try {
        const dh = JSON.parse(fsRead(join(this.store.runtimeDir, 'dynamic-history.json'), 'utf8')) as Array<{ at?: number; text?: string; kind?: string }>;
        const own = (Array.isArray(dh) ? dh : [])
          .filter((x) => Number(x.at ?? 0) > Date.now() - 3 * 86_400_000 && String(x.text ?? '').trim().length >= 8)
          // 2026-12-03 真机根因：刚发过的视频配文又被当成“下一支视频的脚本”，
          // 00:12 就是这么把 23:32 的硬切镜头原样重拍了一遍。视频配文不再回流当选题。
          .filter((x) => x.kind !== 'video')
          .slice(-3)
          .map((x) => String(x.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 70));
        if (own.length) ownLines += `你自己最近写过的话（可以挑一句拍成小视频，不要整段照抄）：${own.join(' | ')}\n`;
      } catch { /* 没写过就跳过 */ }
    }
    try {
      const mem3 = this.store.memorySince(Date.now() - 86_400_000, 40);
      const recentOwn = mem3
        .map((m) => String(m.text ?? '').replace(/^\[[^\]]{1,12}\]/, '').replace(/\s+/g, ' ').trim())
        .filter((t) => t.length >= 6 && t.length <= 60 && !/观后感|用户|主人|喜欢用|创建者/.test(t))
        // 系统占位/时间戳不是“她今天做过的事”，别让模型拿这些当素材。
        .filter((t) => !/^\[?非文本|非文本消息|还是不能回复|^\d{4}-\d{1,2}-\d{1,2}/.test(t));
      const own = recentOwn.slice(-5);
      if (own.length) ownLines += `你自己这两天的事（可以拿来吐槽或接着做）：${own.join(' | ')}\n`;
      // 她也会犯错：只拿她自己复盘/后悔过的原话，不把系统报错或别人的话算成她的错。
      const mistakes = recentOwn
        .filter((t) => /(说错|做错|犯错|搞砸|后悔|道歉|忘了|不该)/.test(t))
        .slice(-2);
      if (mistakes.length) ownLines += `今天你自己觉得做错/后悔的事：${mistakes.join(' | ')}（想说的话只说自己的感受，不要甩锅、不要点名）\n`;
    } catch { /* ignore */ }
    // 今天新认识/第一次来聊天的人：这是她真实能分享的「今天遇到的新朋友」，不是编的。
    try {
      const cards = await new PersonBook(this.store.memoryRoot).cards();
      const fresh = cards.filter((c) => Number(c.firstSeenAt ?? 0) >= todayStart && c.personId !== 'owner');
      if (fresh.length) ownLines += `今天第一次来找你说话的人有 ${fresh.length} 个（只说人数和相处感觉，不要写名字/账号）\n`;
    } catch { /* 人物卡读不到就跳过 */ }
    // 今天的真实活动量：不是让她报 KPI，而是给她“今天到底干了什么”的落点，
    // 否则模型只会抓着“看了什么视频”写观后感。
    try {
      const bits: string[] = [];
      if (todayWatch > 0) bits.push(`刷了 ${todayWatch} 条视频`);
      if (todayVideo > 0) bits.push(`自己弄了 ${todayVideo} 条视频`);
      if (todayImage > 0) bits.push(`画了 ${todayImage} 张图/发过图文`);
      if (bits.length) ownLines += `今天真实发生过的活动：${bits.join('，')}。${watchedTitles.length ? `刷到过《${watchedTitles.slice(0, 2).join('》《')}》。` : ''}可以挑一件自然提一句，不要把所有数字都报一遍、不要写成复盘。\n`;
    } catch { /* ignore */ }
    // 今天学到/想试的新东西：她之前说过“有新想法”，但素材里没有落点，模型就写不出来。
    try {
      const lt = JSON.parse(fsRead(join(this.store.runtimeDir, 'learned-things.json'), 'utf8')) as Array<{ at?: number; text?: string }>;
      const fresh = (Array.isArray(lt) ? lt : [])
        .filter((x) => Number(x.at ?? 0) >= todayStart && String(x.text ?? '').trim())
        .slice(-3)
        .map((x) => String(x.text ?? '').trim().slice(0, 40));
      if (fresh.length) ownLines += `今天学到/想试的新东西：${fresh.join(' | ')}（如果是一个具体知识/技巧，可以拍成教别人/分享；如果只是一个愿望，就说想试，不要写成汇报）。\n`;
    } catch { /* 没有学习记录 */ }
    // 今天冒出的新想法/想做的事：从目标池里取今天新立的，不拿旧目标反复讲。
    try {
      const gj = JSON.parse(fsRead(join(this.store.runtimeDir, 'goals.json'), 'utf8')) as Array<{ at?: number; text?: string; kind?: string; status?: string }>;
      const fresh = (Array.isArray(gj) ? gj : [])
        .filter((g) => Number(g.at ?? 0) >= todayStart && String(g.text ?? '').trim())
        .filter((g) => g.status !== 'done')
        .slice(-3)
        .map((g) => String(g.text ?? '').trim().slice(0, 48));
      if (fresh.length) ownLines += `今天冒出的新想法/想做的事：${fresh.join(' | ')}（可以挑一个说，别写成计划表）。\n`;
    } catch { /* 没有目标池 */ }

    try {
      const rs = JSON.parse(fsRead(join(this.store.runtimeDir, 'comment-reply-state.json'), 'utf8')) as { daily?: { day?: string; count?: number } };
      const todayKey = new Date().toISOString().slice(0, 10);
      const n = rs.daily?.day === todayKey ? Number(rs.daily.count ?? 0) : 0;
      if (n > 0) ownLines += `今天你在评论区真实回过 ${n} 条（可以自然提一句“评论比平时多一点”，但不要报数字、不要写成工作汇报）\n`;
    } catch { /* 没有评论状态就跳过 */ }
    // 「心里还挂着的事」：谁没回她、什么让她憋着、什么拖着没办完。
    // 这是"第二天突然想起来吐槽"最真实的由头——以前她的素材里完全没有这一类。
    try {
      const { pickPending } = await import('./pending.ts');
      const pd = pickPending(this.store.runtimeDir);
      if (pd) {
        const kindCn = pd.kind === 'social' ? '有人没回你/没搭理你' : pd.kind === 'task' ? '拖着没办完' : '心里还没过去';
        ownLines += `心里挂着的事（${kindCn}，${Math.max(1, Math.round((Date.now() - pd.at) / 86_400_000) || 1)} 天前）：${pd.text}\n`;
      }
    } catch { /* 没有挂心事就算了 */ }
    // 被冒犯后的「想吐槽」出口：不指名、不复述原话，只拍自己的感受或今天剩下的打算。
    try {
      const rr = JSON.parse(fsRead(join(this.store.runtimeDir, 'social-reaction.json'), 'utf8')) as { action?: string; until?: number };
      if (rr.action === 'vent' && Number(rr.until ?? 0) > Date.now()) {
        ownLines += '今天遇到点让你不舒服的事，可以拍一条不指名的吐槽：只说自己的感受，不要复述对方原话、不要挂人。\n';
      }
    } catch { /* 没有吐槽状态就跳过 */ }
    // 把“今天”的实事排在前面，旧目标/两天前的零碎放后面。不是替她选主题，
    // 而是让模型先看到今天真正发生了什么，再自己决定哪件值得说。
    {
      const lines = ownLines.split('\n').map((x) => x.trim()).filter(Boolean);
      const todayLines = lines.filter((x) => /今天|刚才/.test(x));
      const olderLines = lines.filter((x) => !/今天|刚才/.test(x));
      ownLines = [
        todayLines.length ? '【今天真实发生的事（不是选题清单，也不是 KPI）】' : '',
        ...todayLines,
        olderLines.length ? '【以前的零碎（只是背景，可选）】' : '',
        ...olderLines,
      ].filter(Boolean).join('\n');
    }
    // 有「自己的事」时，只作为模型离线时的保底，不替她决定视频主题。
    const ownTopic = ownLines
      .split(/\n/)
      .map((x) => x.trim())
      .filter((x) => !x.startsWith('【'))
      .map((x) => x.replace(/^[^：:]{1,40}[：:]\s*/, '').trim())
      .filter((x) => x.length >= 6)
      .filter((x) => !/^\d{4}-\d{1,2}-\d{1,2}/.test(x))
      .filter((x) => !/可以拿来吐槽|可以挑一件|不要写|不要报|只说人数/.test(x))
      .sort((a, b) => b.length - a.length)[0] ?? '';
    if (ventActive) {
      topic = '今天心里憋着一句不指名的吐槽：只讲自己的感受，不复述对方原话，也不挂人';
    } else {
      // 不再先替她选一条“最长素材”当主题；先留空，让模型看完今天的生活自己决定。
      topic = '';
    }
    // 她不能天天都讲同一类事：最近一条如果已经是“学到/想试”，这一条就提醒她换一类
    // （新朋友、评论互动、犯错/后悔、自己今天做的事）。只是提醒，不替她选具体主题。
    const topicKindOf = (t: string): 'learn' | 'social' | 'mistake' | 'activity' | 'other' => {
      const s = String(t ?? '');
      if (/(学到|学会|想试|试试|教程|分享|插件|工具|AI|知识|技巧|怎么用)/i.test(s)) return 'learn';
      if (/(朋友|新面孔|来找我|认识|评论|回复|互动|搭话)/.test(s)) return 'social';
      if (/(犯错|做错|说错|搞砸|后悔|道歉|不该|忘了)/.test(s)) return 'mistake';
      if (/(刷了|看了|刷到|视频|画了|弄了|拍了|发了)/.test(s)) return 'activity';
      return 'other';
    };
    const lastTopicKind = recentTopics.length ? topicKindOf(String(recentTopics[recentTopics.length - 1] ?? '')) : 'other';
    const kindName: Record<string, string> = { learn: '学到/想试', social: '朋友/评论互动', mistake: '犯错/后悔', activity: '刷视频/自己做事', other: '' };
    const varietyHint = lastTopicKind !== 'other'
      ? `最近一条你讲的是「${kindName[lastTopicKind]}」。这一条换一个今天真实发生的类别：如果有新朋友、评论互动、犯错/后悔、自己做的事，就优先讲那些；除非你今天学到的这件事真的值得教别人，才继续讲“学到/想试”。`
      : '';
    let noIdeaToday = false;
    try {
      const ideaCfg = await this.providerCfg(v);
      const em = this.emotion.fast as unknown as { p?: number; a?: number };
      const style = [
        kernel.name ? `你是「${String(kernel.name)}」` : '',
        kernel.oneLiner ? `一句话人设：${String(kernel.oneLiner).slice(0, 120)}` : '',
        kernel.identity ? `身份：${String(kernel.identity).slice(0, 120)}` : '',
        kernel.personality ? `性格内核：${String(kernel.personality).slice(0, 300)}` : '',
        kernel.speech ? `说话方式：${String(kernel.speech)}` : '',
        Array.isArray(kernel.traits) && kernel.traits.length ? `性格：${kernel.traits.slice(0, 5).join('、')}` : '',
        Array.isArray(kernel.interests) && kernel.interests.length ? `在意/喜欢：${kernel.interests.slice(0, 5).join('、')}` : '',
      ].filter(Boolean).join('；');
      const ideaR = await chat(
        [
          {
            role: 'system',
            content: `${style ? style + '。' : ''}你现在心情：${moodWords(Number(em?.p ?? 0), Number(em?.a ?? 0))}。你以「${String(kernel.name || '你自己')}」的身份过完今天，下面是你今天真实发生的事——它不是选题清单，也不是要你逐条汇报。你要自己决定：今天有没有一件事、一个人、一个感受、一个想试的东西，值得你${opts.play ? '拍一条纯玩的小视频' : opts.video ? '拍成一段小视频' : '画成一张图'}。有，就挑一件最想说的；没有，就直接说“不想说”，不要为了发而硬凑。允许你讲今天学到的一个小知识、遇到的新朋友、犯的一个错/后悔的事、一个新想法，也允许你只是单纯想吐槽；这些都可以，但只能来自下面真实发生的事，不能编。如果今天真的学到了一个具体知识/技巧，就拍成“我今天学到的…”/“教你怎么…”或直接演示；“想试”只留给还没学会的东西。**不要每次都挑“我今天刷了多少条视频/看到什么”；如果今天有朋友、学到的东西、犯错/后悔、评论互动、自己做过的事，优先讲那件更有话说的。**如果决定做，给一个具体、能直接变成画面的主题（谁、在哪、在做什么、一个小细节），30–60 字；不要抽象概念，不要写提示词参数，不要解释。**画面要围绕你今天真正想说的这件事，不要默认写“刷视频/看视频/困/躺/发呆/冰箱装死”；如果今天真的想聊刷视频，也必须带上你自己的感受或具体数量，而不是泛泛复述。**只输出主题，或只输出“不想说”。`,
          },
          { role: 'user', content: `${ownLines || '（今天没有留下什么特别的事）'}${varietyHint ? `\n【换换角度】${varietyHint}` : ''}\n以前拍过/画过（只是提醒别重复，不是选题）：${[...recentTopics, ...recentPrompts].slice(0, 5).map((x) => x.slice(0, 48)).join('；') || '（无）'}` },
        ],
        { ...ideaCfg, maxTokens: 140, timeoutMs: Math.min(ideaCfg.timeoutMs, 25_000) },
        { temperature: 0.95 },
      );
      const idea = String(ideaR.text ?? '').split('\n')[0].replace(/^[“"']|[”"']$/g, '').trim().slice(0, 90);
      if (!ideaR.offline && /^(不想说|不想发|没什么想说的|算了|今天不想说)/.test(idea)) {
        noIdeaToday = true;
      } else if (!ideaR.offline && idea.length >= 4 && !repeatsRecentText(idea, [...recentTopics, ...recentCaptions])) {
        topic = idea;
        topicSource = 'model';
      }
    } catch {
      /* 模型不可用：保留默认主题（视频会因 topicSource 不是 model 而跳过） */
    }
    if (noIdeaToday) {
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'no_idea_today', reason: 'model_declined', action: opts.video ? 'video' : opts.play ? 'play' : 'image' } }).catch(() => undefined);
      if ((opts.video || opts.play) && !opts.force && !String(opts.topic ?? '').trim()) return { ok: false, skipped: 'no_idea_today' };
    }
    // 只挡“纯默认短句”，不挡“今天刷了 35 条，觉得没意思”这种带自己感受的真事。
    const defaultStaleTopic = /^(?:今天)?(?:又)?(?:刷(?:视频|平台1|平台2)|看视频|好累|累死|困了|困得|躺(?:着|平)|发呆|装死)[。！？!?]?$/;    if (topicSource === 'model' && defaultStaleTopic.test(topic)) {
      const oldTopic = String(topic).slice(0, 40);
      topicSource = 'fallback';
      // 视频不替她换题：模型只给了默认空话就这条不发；图片才退回她的一条真实素材。
      if (!opts.video && ownTopic) topic = ownTopic.slice(0, 90);
      try {
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { action: 'topic_derailed_to_default', from: oldTopic, to: topic.slice(0, 40) } }).catch(() => undefined);
      } catch { /* ignore */ }
    }
    // 图片/表情这类非正式视频，模型没给主题时才用她自己的素材兜底；视频仍要求 topicSource=model。
    if (!topic && ownTopic) topic = ownTopic.slice(0, 90);
    // 主人点名要的主题优先：私信里说“做个深海鲸鱼的视频”就照这个拍
    if (String(opts.topic ?? '').trim()) {
      topic = String(opts.topic).trim().slice(0, 120);
      topicSource = 'owner';
    } else if (ventActive) {
      // 事件已经把情绪推到「想吐槽」；这条不能被模型改回成普通日常。
      topic = '今天心里憋着一句不指名的吐槽：只讲自己的感受，不复述对方原话，也不挂人';
      topicSource = 'model';
    }
    // 视频发出去是在公开表达，不是完成 KPI：没有自己的主题就不发。
    // 主人点名/手动 force 除外（那是明确指令，不是她自主发）。
    if (opts.dryRun) {
      return { ok: true, dryRun: true, video: !!opts.video, play: !!opts.play, topic, topicSource, ownLines: ownLines.slice(0, 900), watchedTitles };
    }
    if (opts.video && !opts.force && !String(opts.topic ?? '').trim() && topicSource !== 'model') {
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'no_idea_today', reason: 'topic_fallback' } }).catch(() => undefined);
      return { ok: false, skipped: 'no_idea_today' };
    }
    // 视频选题的第二道闸：模型可能把同一个镜头换个说法再交一次（23:32/00:12 的“硬切”就是这样）。
    // 这一道不依赖自然日额度，跨午夜也照样拦；命中就不烧 Comfy 的显存和时间。
    if (opts.video && !opts.force && !String(opts.topic ?? '').trim() && topic) {
      const tr = isRepetitiveText(topic, [...recentTopics, ...recentCaptions]);
      if (tr.repeat) {
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'video_topic_repeat', max: tr.max, against: tr.against.slice(0, 80), topic: topic.slice(0, 120) } })
          .catch(() => undefined);
        return { ok: false, skipped: 'video_topic_repeat', topic, max: tr.max };
      }
    }
    // 正面提示词优先让主模型自己写（必须在 generateComfy 卸主模型之前完成）
    const pickOne = <T,>(a: T[]): T => a[Math.floor(Math.random() * a.length)];
    const fallbackPrompt = [
      'anime illustration, one character, half body, detailed lineart',
      topic ? `theme: ${topic}` : (interestPick ? `theme: ${interestPick}` : 'theme: quiet daily life'),
      pickOne(['rainy window cafe', 'late night convenience store', 'rooftop at dusk', 'small kitchen with steam', 'train window seat', 'bookstore aisle', 'riverside bench', 'cluttered desk with sketches']),
      pickOne(['warm lamp light', 'overcast soft light', 'golden hour side light', 'cold screen glow', 'neon reflection after rain']),
      pickOne(['looking away candidly', 'holding a drink', 'stretching after a nap', 'fixing hair', 'resting chin on hand']),
      'high quality, cinematic composition',
    ].join(', ');
    let prompt = fallbackPrompt;
    let promptSource = 'template';
    // 画面提示词要跟着这条内容的真实情绪和生活细节走，而不是只把 topic 直译成画面。
    const emNow = this.emotion.fast as unknown as { p?: number; a?: number };
    const visualCtx: VisualContext = {
      mood: moodWords(Number(emNow?.p ?? 0), Number(emNow?.a ?? 0)),
      context: ownLines.slice(0, 420),
    };
    const plannedShotCount = opts.video ? Math.max(1, Math.min(6, Number(v['comfy.videoShots'] ?? 2))) : 1;
    const plannedShotFrames = opts.video
      ? (plannedShotCount > 1
          ? Math.max(17, Math.min(73, Number(v['comfy.videoShotLength'] ?? 61)))
          : Number(v['comfy.videoLength'] ?? 121))
      : 0;
    const plannedVideoSec = opts.video ? plannedShotFrames / 24 : 0;
    // 视频走「编导」提示词：主体 + 逐秒动作 + 镜头运动 + AUDIO，一张静态图的描述拍不出动作。
    if (opts.video) {
      try {
        const ai = await this.aiVideoPrompt(topic, audioMode, recentPrompts, undefined, plannedVideoSec, visualCtx);
        if (ai.length >= 40 && /[a-zA-Z]/.test(ai)) {
          prompt = ai;
          promptSource = 'model-video';
        }
      } catch {
        /* 模型不可用：退回图片提示词 + AUDIO 行 */
      }
    }
    // 提示词层的第三道闸：去掉角色/画风样板后，ACTION/SHOT 还和最近某条高度重合，
    // 就说明“换了个说法但拍的还是同一个镜头”。先带强 avoid 重写；2026-12-08 起最多重写 3 次
    // （以前只重写 1 次，失败就整条不发，配合 0.42 的老阈值等于把视频通道焊死）。
    // 手动 force（验收/主人点名）不走去重：那是明确指令，必须真的跑一次看看正不正常。
    if (opts.video && !opts.force && !String(opts.topic ?? '').trim() && promptSource === 'model-video' && repeatsRecentVideoPrompt(prompt, recentPrompts)) {
      let accepted = '';
      const compareCores = recentPrompts.map((x) => videoPromptCore(x)).filter((x) => x.length >= 40);
      // 候选池里始终留着“最不像最近几条”的那一版：三次重写都不达标时用它兜底。
      let best = prompt;
      let bestMax = compareCores.length ? isRepetitiveText(videoPromptCore(prompt), compareCores).max : 0;
      const avoid = [...recentPrompts.map((x) => videoPromptCore(x)), videoPromptCore(prompt)].filter(Boolean);
      for (let i = 0; i < 3 && !accepted; i++) {
        try {
          const alt = await this.aiVideoPrompt(topic, audioMode, avoid, undefined, plannedVideoSec, visualCtx);
          if (alt.length >= 40 && /[a-zA-Z]/.test(alt)) {
            const m = compareCores.length ? isRepetitiveText(videoPromptCore(alt), compareCores).max : 0;
            if (m < bestMax || !best) {
              best = alt;
              bestMax = m;
            }
            if (!repeatsRecentVideoPrompt(alt, recentPrompts)) accepted = alt;
            else avoid.push(videoPromptCore(alt));
          } else if (alt) avoid.push(videoPromptCore(alt));
        } catch {
          break; // 模型不可用就别反复烧时间
        }
      }
      if (accepted) prompt = accepted;
      else if (bestMax > 0 && bestMax < 0.96) {
        // 2026-12-11 主人反馈「视频好多天不发了」：重写到最不像仍然过不了闸，
        // 但 0.88~0.96 只是“同一个角色换了场景”，不是复读。放行并记一条警告，
        // 只有 ≥0.96（几乎是同一条镜头）才继续拦下来。
        prompt = best;
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: true, released: 'video_prompt_near_repeat', max: bestMax, tried: 3, topic: topic.slice(0, 80) } })
          .catch(() => undefined);
      } else {
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'video_prompt_repeat', tries: 3, topic: topic.slice(0, 80), max: bestMax } })
          .catch(() => undefined);
        return { ok: false, skipped: 'video_prompt_repeat', tries: 3, topic };
      }
    }
    if (promptSource === 'template') {
      try {
        const ai = await this.aiImagePrompt(topic + '；要求：全新场景与构图，不要复用上一张的姿势/背景/道具，具体到你画里的一个小细节', recentPrompts, visualCtx);
        if (ai && !recentPrompts.some((p) => p.trim().toLowerCase() === ai.trim().toLowerCase())) {
          prompt = ai;
          promptSource = 'model';
        }
      } catch {
        /* 模型不可用就用模板，不因此放弃这次画图 */
      }
    }
    // 声音必须显式写进 prompt：H3 是 AV 模型，不写就会随机生成电流/怪声。
    if (opts.video && !/audio\s*:/i.test(prompt)) {
      prompt += audioMode === 'speech'
        ? '\nAUDIO: one short natural Chinese line spoken by the character; no narration, no other voices, no background music, no noise, no electronic hum.'
        : '\nAUDIO: no voice, no dialogue, no narration; a soft ambient soundtrack at low volume, absolutely no electronic hum or noise.';
    }
    // 角色锁：只靠参考图不够，Qwen 会把当前角色自由发挥成金发/白发路人。
    // 每一条都把固定外观写成硬约束，并配合 negative 挡住换发色、换脸、换衣服。
    let lookZh = '';
    let lookEn = '';
    try {
      const look = await this.personaLook();
      lookZh = look.zh;
      lookEn = look.en;
    } catch { /* 读不到固定设定就退回原提示词 */ }
    if (lookZh) {
      const zhAnchor = `【同一角色锁定】${lookZh}；发型、发色、脸型、服装、体型等所有可见特征必须与参考图一致，不许换成别人。`;
      if (opts.video) {
        if (!/same character|reference image/i.test(prompt) && lookEn) prompt = `Same character as the reference image: ${lookEn}.\n${prompt}`;
      } else {
        prompt = `${zhAnchor}\n${prompt}`;
      }
    }
    // 内容安全前置拦截（写死规则，模型写出来的提示词也要过）
    let negDefault = 'nsfw, nude, naked, sexual, explicit, child, kid, loli, gore, blood, violence, weapon, watermark, lowres, bad anatomy';
    try {
      const cg = await import('./contentguard.ts');
      const g = cg.checkText(prompt, { scene: 'draw', grayThreshold: Number(v['safety.grayThreshold'] ?? 0.35) });
      negDefault = cg.defaultNegativePrompt();
      if (v['safety.enabled'] !== false && v['safety.preCheck'] !== false && g.level !== 'pass') {
        await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: `auto-pre-${g.level}`, categories: g.categories ?? [], scene: 'autonomous' } }).catch(() => undefined);
        return { ok: false, skipped: 'safety_blocked', level: g.level };
      }
    } catch {
      /* 安全模块不可用：不阻断 */
    }
    // 角色换色/换人是真机上出现过的失败模式；negative 里显式挡住，不靠模型自觉。
    negDefault = `${negDefault}, blonde hair, white hair, silver hair, different person, different face, extra character, duplicate character, wrong hair color, flat lighting, overexposed, oversaturated, plastic skin, blurry, low contrast, generic anime sticker, stiff pose, empty expression`;
    const { generateComfy, comfyAssetPath } = await import('./comfy.ts');
    // 形象参考：creator 在「人格 → 形象参考图」上传的那张（含每个人格各自一张）；
    // 没上传就拿「她长什么样」的文字设定直接生成（纯文生图，不锁脸）。
    // 开源后别人换人格，只要换上传的图 + personaLook 就行，不用改代码。
    const avatarsRaw = v['persona.avatars'];
    const avatarsMap = avatarsRaw && typeof avatarsRaw === 'object' ? (avatarsRaw as Record<string, unknown>) : {};
    let activePreset = '';
    try {
      const pp = await import('./persona-presets.ts');
      activePreset = String(await pp.appliedPresetId(this));
    } catch {
      activePreset = '';
    }
    const presetAvatar = activePreset ? String(avatarsMap[activePreset] ?? '').trim() : '';
    const avatar = String(presetAvatar || v['persona.avatarImage'] || '').trim();
    const avatarStrict = v['persona.avatarStrict'] !== false;
    // 2026-11-27：随包的角色参考图不再分发（形象权利不在本项目手里，由使用者自行上传）。
    // 这里必须判文件在不在：缺图时 identity 为空 → 按 personaLook 纯文生图，而不是把不存在的路径喂给 ComfyUI。
    const bundledRef = comfyAssetPath('ref-persona.png');
    const identity = avatar || (fsExists(bundledRef) ? bundledRef : '');
    // H3 是「参考图生视频」：不换参考图的话每条视频都从同一张图出发。
    // 有形象参考且强制用参考图时，直接拿参考图当身份锚点，不再现画一张（少一次跑偏的机会）。
    let videoRef: string | undefined;
    if (opts.video && !avatarStrict) {
      const ref = await this.withLongTask('draw', () => generateComfy(this, {
        prompt: `${prompt}\n角色定妆照：单人、全身或半身、画面完整、干净背景，作为视频首帧参考。`,
        negative: String(v['comfy.defaultNegative'] ?? '').trim() || negDefault,
        mode: 'text2img',
        width: Number(v['comfy.defaultWidth'] ?? 1024),
        height: Number(v['comfy.defaultHeight'] ?? 1024),
        steps: 12,
        cfg: Number(v['comfy.defaultCfg'] ?? 7),
        sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
        platform: 'console',
        sessionId: 'main',
        userId: 'owner',
        isOwner: true,
        jobTag: 'video-ref',
      } as never)).catch(() => null);
      if (ref?.ok && ref.files?.length) videoRef = ref.files[0];
    }
    // 单镜解码受内存限制（0.3MP×61 帧能过，0.5MP×121 帧必崩），
    // 所以「小剧情」用 2–3 个镜头分别生成再拼接，而不是把一条拉长。
    const shotCount = opts.video ? Math.max(1, Math.min(6, Number(v['comfy.videoShots'] ?? 2))) : 1;
    const shotLen = opts.video
      ? shotCount > 1
        ? Math.max(17, Math.min(73, Number(v['comfy.videoShotLength'] ?? 61)))
        : Number(v['comfy.videoLength'] ?? 121)
      : 0;
    const genOpts = (p: string, len: number) => ({
      prompt: p,
      negative: String(v['comfy.defaultNegative'] ?? '').trim() || negDefault,
      mode: opts.video ? 'video' : 'text2img',
      family: opts.video ? 'minimax' : undefined,
      ...(videoRef ? { imagePath: videoRef } : {}),
      // 参考图槽 0 放身份（角色卡/主人上传的形象参考），其余放这一镜的场景图。
      // 图片必须走 text2img：拿立绘当 img2img 底图（哪怕 denoise 0.92）出来的仍是「立绘站姿」，
      // 场景改不动；身份靠 TextEncodeQwenImage21.images + 提示词里的固定设定来锁。
      ...(avatarStrict && identity ? { identityImage: identity } : {}),
      width: Number(v[opts.video ? 'comfy.videoWidth' : 'comfy.defaultWidth'] ?? (opts.video ? 512 : 1024)),
      height: Number(v[opts.video ? 'comfy.videoHeight' : 'comfy.defaultHeight'] ?? (opts.video ? 512 : 1024)),
      steps: Number(v[opts.video ? 'comfy.videoSteps' : 'comfy.defaultSteps'] ?? 20),
      ...(opts.video ? { length: len } : {}),
      cfg: Number(v['comfy.defaultCfg'] ?? 7),
      sampler: String(v['comfy.defaultSampler'] ?? 'euler'),
      platform: 'console',
      sessionId: 'main',
      userId: 'owner',
      isOwner: true,
      jobTag: 'autonomous',
    });
    // 2026-11-21 显存策略（用户要求「主模型不必长期驻留」）：
    // 以前配文是「画完才写」——刚把主模型卸下清显存，写配文又立刻装回来，一条内容要装卸两轮，
    // 而 TDR（驱动重置）恰恰最容易发生在这两下。现在改成：所有靠主模型的文本活儿
    // （每镜动作提示词 + 发布配文）全部在 generateComfy 上卡之前写完，之后一路到发布都不再碰主模型。
    const shotPrompts: string[] = [];
    if (opts.video) {
      shotPrompts.push(prompt);
      for (let i = 1; i < shotCount; i++) {
        let next = '';
        try {
          next = await this.aiVideoPrompt(topic, audioMode, recentPrompts, { index: i + 1, total: shotCount }, shotLen / 24, visualCtx);
        } catch {
          next = '';
        }
        let shotPrompt = next && next.length >= 40 && /[a-zA-Z]/.test(next)
          ? next
          : `${prompt}\nThis is shot ${i + 1} of ${shotCount}: continue the same character and place, but with a new visible beat (new gesture, changed framing), not the previous action repeated.`;
        if (!/audio\s*:/i.test(shotPrompt)) {
          shotPrompt += audioMode === 'speech'
            ? '\nAUDIO: one short natural Chinese line spoken by the character; no narration, no music, no noise.'
            : '\nAUDIO: no voice; soft ambient soundtrack at low volume, no electronic hum.';
        }
        shotPrompts.push(shotPrompt);
      }
    }
    let caption = '';
    try {
      const capCfg = await this.providerCfg(v);
      const capKernel = kernel;
      // 文案不要套模板：把人格、当下心情、这两天自己真实经历过的零碎、看过的东西、
      // 以及「画面里实际有什么」一起交给主模型，让它用自己的口气现写。
      const em2 = this.emotion.fast as unknown as { p?: number; a?: number };
      let lifeLines: string[] = [];
      try {
        const mem2 = this.store.memorySince(Date.now() - 2 * 86_400_000, 60);
        lifeLines = mem2
          .filter((m) => !m.superseded_by)
          .map((m) => String(m.text ?? '').replace(/^\[[^\]]{1,12}\]/, '').replace(/\s+/g, ' ').trim())
          .filter((t) => t.length >= 6 && t.length <= 70)
          .filter((t) => !/(刷(?:视频|平台1|平台2)|观后感|好累|累死|困了|困得|发呆)/.test(t))
          .filter((t, i, arr) => arr.indexOf(t) === i)
          .slice(-12);
      } catch {
        lifeLines = [];
      }
      const capPrompt = [
        capKernel.name ? `你是「${capKernel.name}」。` : '',
        capKernel.oneLiner ? `一句话人设：${String(capKernel.oneLiner).slice(0, 120)}` : '',
        capKernel.personality ? `性格内核：${String(capKernel.personality).slice(0, 300)}` : '',
        capKernel.speech ? `说话方式：${capKernel.speech}` : '',
        `你现在心情：${moodWords(Number(em2?.p ?? 0), Number(em2?.a ?? 0))}。`,
        '你刚弄好一条要发到平台1的东西，现在自己写配文。要求：',
        '· **第一句必须先交代这是什么事**：让一个完全没看到画面、也不知道前因后果的人也能看懂——你在弄什么/画什么/拍什么、为什么突然想弄这个、今天看到了什么。',
        '· **只写心情不写事，这条就不能发**：像「有点闷」「说不上来」「心里空了一块」「今年一定要做到」这种，观众不知道你在说什么事，一律不合格。必须先有事，再有感受。',
        '· 像真人发日常：1–3 句短句，可以有一点小情绪、小得意，或者顺口问关注你的人一句。',
        '· 开头不要默认用「今天刷到 / 今天好累 / 困了 / 躺着 / 发呆」；这些词只能偶尔出现，而且必须带一个具体细节。连续两条都用这类开头就作废。',
        '· **必须写出你今天自己的一个落点**：真正做过的一件事、刷了多少条视频/发了什么、遇到谁、学到什么、冒出的新想法。不能整条只复述你看到的内容；看到的视频最多当引子，后面必须接你自己的感受或行动。',
        '· 如果今天真的学到一个具体知识/技巧，可以拍成“我今天才知道…”/教别人，讲清楚它是什么、你为什么觉得有意思；不要只写“想试试”就结束。',
        '· 如果材料里有今天的真实活动量，挑一个自然地用（例如“今天刷了三十多条，有点没意思”“今天弄完视频才发现尾巴都僵了”）；不要把所有数字罗列成 KPI，也不要每条都报数。数字只能来自材料，没给就模糊说；数字按原意说，不要改写成“第 28 次想…”这种计数。',
        '· 交代完这件事，再写你自己今天在想什么、发现了什么、决定了什么，或者对谁/什么事有点在意；画面只是这条的配图，但「这是什么」必须先说清楚。',
        '· 如果材料里有真实的评论互动、新朋友、作品被看到，可以自然提一句（例如“评论比昨天多了一点”“今天又认识一个挺有意思的人”）；但数字只能来自材料，没有就模糊说，绝不许编。',
        '· 不要写成固定任务总结、运营复盘或“今天也要加油”式的打卡；像人随手发的一条，可以有废话、有停顿、有一点点不确定。',
        '· 细节**只能来自下面给的材料**（画面内容 / 记忆里的零碎）：材料里没有的场景一律不许编（楼下、邻居、天气、外卖、买了什么这类都不行）。',
        '· 必须写出你自己的一个态度或情绪（喜欢、嫌烦、不服气、期待、懒得动、后悔、想试试…）：不能只描述画面，也不能只说「我画了个什么」。',
        '· 地点/动作以「画面提示词」为准：主题只是最初的想法，画面里没有的地点、姿势、道具不要写进文案。',
        '· 宁可写一句真实的牢骚，也不要写漂亮但空的话；也不要用虚构的小事凑细节。',
        '· 用你自己的口气，别端着、别总结升华、别写成广告或模板句；不要每篇都同一种开头。',
        '· 不要和最近发过的文案撞：同一句、同一组比喻、同一种“冰箱里躺平/装死”的写法都不能再用。',
        '· 说的是画面里真实有的东西（下面会给你画面的内容），可以顺带提一句材料里真有的小事。',
        '· 最多 1–2 个 #话题，不要堆话题、不要刷屏式标签。',
        '· 不要提 AI/模型/提示词/生成；不要出现「[刷平台2]/[刷平台1]/《…》」这类标记，也不要照抄你看过的标题。',
        '只输出配文本身。',
      ].filter(Boolean).join('\n');
      const capUser =
        `画面内容（这一条里真实出现的）：${topic || '随手画的小东西'}\n` +
        `画面提示词（只用来确认细节，别照搬英文）：${String(prompt).slice(0, 300)}\n` +
        `最近看过的东西（只当引子，最多半句；如果写了，后面必须接自己的事/感受）：${watchedTitles.slice(0, 3).join(' / ') || '（无）'}\n` +
        `最近发过的文案（禁止复用，换角度、换细节、换开头）：${recentCaptions.slice(-6).map((x) => x.slice(0, 80)).join(' | ') || '（无）'}\n` +
        `今天你自己的事/活动（优先从这里挑一个落点，不要只写看到的视频）：${ownLines.slice(0, 700) || '（无）'}\n` +
        `这两天自己的零碎（可选，挑一条自然地提一句）：${lifeLines.slice(-6).join(' | ') || '（无）'}`;
      const capR = await chat(
        [
          { role: 'system', content: capPrompt },
          { role: 'user', content: capUser },
        ],
        { ...capCfg, maxTokens: 320, timeoutMs: Math.min(capCfg.timeoutMs, 40_000) },
        { temperature: 0.95 },
      );
      // 模型离线时 provider 会返回人格化的「脑子卡了一下」兜底句，绝不能把它当文案发出去（问题 17）。
      if (!capR.offline) {
        const scrub = (x: string) => String(x ?? '')
          .replace(/^[“"']|[”"']$/g, '')
          .replace(/\[刷(?:平台2|平台1)\][^。！？\n]*[。！？]?/g, '')
          .replace(/《[^》]{0,40}》/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        let cleaned = scrub(String(capR.text ?? ''));
        // 2026-12-10 主人反馈：只给观点/心情、不交代是什么事 → 观众看不懂。缺锚点就重写一次。
        if (cleaned && !hasEventAnchor(cleaned)) {
          await this.store
            .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'caption_no_anchor', text: cleaned.slice(0, 100) } })
            .catch(() => undefined);
          try {
            const r2 = await chat(
              [
                { role: 'system', content: capPrompt + '\n' + ANCHOR_FIX_RULE },
                { role: 'user', content: capUser },
              ],
              { ...capCfg, maxTokens: 320, timeoutMs: Math.min(capCfg.timeoutMs, 40_000) },
              { temperature: 0.7 },
            );
            if (!r2.offline) {
              const c2 = scrub(String(r2.text ?? ''));
              if (c2 && hasEventAnchor(c2)) cleaned = c2;
            }
          } catch {
            /* 重写失败就按原样往下走，由后面的闸与兜底处理 */
          }
        }
        // 只写“今天刷了/看了什么”、没有自己的感受或行动 → 不接受，走更有生活落点的兜底。
        const onlyWatching = /(刷了|看了|看到|刷到|刷了一天|看完|刚看)/.test(cleaned)
          && !/(我|自己|觉得|感觉|开心|没意思|无聊|累|烦|爽|想|决定|学到|认识|画了|拍了|发了|回了|试了|问了)/.test(cleaned);
        if (onlyWatching) {
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'caption_only_watching', text: cleaned.slice(0, 100) } }).catch(() => undefined);
        } else if (cleaned.length >= 8) {
          // 配文也只能讲材料里真有的东西：命中素材没有的场景词 → 这条不要，走安全兜底
          const capMats = [String(topic ?? ''), String(prompt ?? '').slice(0, 300), watchedTitles.join(' '), lifeLines.join(' '), ownLines.slice(0, 700)].filter(Boolean);
          if (looksFabricated(cleaned, capMats).length === 0 && !repeatsRecentText(cleaned, recentCaptions)) caption = cleaned.slice(0, 180);
          else if (repeatsRecentText(cleaned, recentCaptions)) {
            await this.store.audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { ok: false, skipped: 'caption_repeat', text: cleaned.slice(0, 100) } }).catch(() => undefined);
          }
        }
      }
    } catch {
      caption = '';
    }
    if (!caption) {
      // 模型不可用时的兜底：也要有几种不同的口气，别每次都同一句。
      // 有今天的真实活动量就带上，至少不是空泛的“拍了个什么”。
      const t = String(topic || '发呆').slice(0, 30);
      const statParts: string[] = [];
      if (todayWatch > 0) statParts.push(`刷了${todayWatch}条视频`);
      if (todayVideo > 0) statParts.push(`弄了${todayVideo}条视频`);
      if (todayImage > 0) statParts.push(`画了${todayImage}张图`);
      const statLine = statParts.length ? `今天${statParts.join('，')}。` : '';
      const bits = opts.video
        ? [
            `${statLine}${t}。拍完自己看了两遍，还行。`,
            `随手拍的一小段：${t}。${statLine}`,
            `${statLine}${t}，就这样待了一会儿。`,
            `今天想拍的：${t}。你们觉得呢？`,
          ]
        : [
            `${statLine}${t}。`,
            `画了个${t}，有点上头。`,
            `${t}，画完才发现配色挺好看的。`,
            `今天想画的是：${t}。`,
          ];
      const freshBits = bits.filter((x) => !repeatsRecentText(x, recentCaptions));
      if (!freshBits.length) {
        await this.store
          .audit({ at: Date.now(), type: 'idle', scope: 'draw', detail: { ok: false, skipped: 'caption_repeat_exhausted', topic: String(topic ?? '').slice(0, 80) } })
          .catch(() => undefined);
        return { ok: false, skipped: 'caption_repeat_exhausted' };
      }
      caption = freshBits[Math.floor(Math.random() * freshBits.length)];
    }
    const clips: string[] = [];
    let filesConcat = '';
    let r: Awaited<ReturnType<typeof generateComfy>> | null = null;
    for (let i = 0; i < shotCount; i++) {
      // 提示词已经全部在前面（主模型还在卡上时）写好，这里只负责上卡出图，中途不再调模型。
      const shotPrompt = shotPrompts[i] ?? prompt;
      const rr = await this.withLongTask(opts.video ? 'video' : 'draw', () => generateComfy(this, genOpts(shotPrompt, shotLen) as never));
      r = rr;
      if (!rr.ok || !rr.files?.length) {
        try {
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: false, shot: i + 1, of: shotCount, reason: rr.reason, swap: rr.swap, ms: rr.ms, warnings: (rr as unknown as { warnings?: string[] }).warnings, workflow: (rr as unknown as { workflowName?: string }).workflowName, meta: (rr as unknown as { meta?: unknown }).meta } }).catch(() => undefined);
        } catch {
          /* ignore */
        }
        break;
      }
      clips.push(rr.files[0]);
    }
    // 多镜拼接（失败就退化成第一镜，别让整条素材白费）
    let concatNote = '';
    if (opts.video && clips.length >= 2) {
      try {
        const dm = await import('./dynamic-media.ts');
        const cc = await dm.concatVideos(clips, { ffmpegPath: String(v['dynamic.ffmpegPath'] ?? '').trim() || 'ffmpeg' });
        if (cc.ok && cc.path) {
          filesConcat = cc.path;
          concatNote = `concat:${clips.length}`;
        } else {
          concatNote = `concat_failed:${String(cc.reason ?? '').slice(0, 80)}`;
        }
      } catch (e) {
        concatNote = `concat_error:${(e as Error)?.message ?? String(e)}`.slice(0, 120);
      }
    }
    const merged: string[] = filesConcat ? [filesConcat, ...clips.filter((c) => c !== filesConcat)] : clips;
    if (r && (r.ok || merged.length)) {
      r = { ...r, files: merged };
    }
    void this.maybePurgeGallery().catch(() => undefined);
    if (!r || !r.ok || !r.files?.length) {
      const reason = r?.reason ?? 'comfy_failed';
      const swapInfo = r?.swap;
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: false, reason, swap: swapInfo, ms: r?.ms, promptSource, shots: `${clips.length}/${shotCount}`, concatNote } }).catch(() => undefined);
      // 视频坏了不能只写审计：给创建者发一条失败回执，避免“两天没发视频也没人知道”。
      if (opts.video) {
        try {
          const notifyFile = join(this.store.runtimeDir, 'video-fail-notify.json');
          let last = 0;
          try { last = Number((JSON.parse(fsRead(notifyFile, 'utf8')) as { at?: number })?.at ?? 0); } catch { last = 0; }
          if (Date.now() - last > 6 * 3600_000) {
            const platform = v['proactive.app.platform3'] === true && String(v['creator.platform3.uid'] ?? '').trim() ? 'platform3' : 'platform1';
            const uid = String((platform === 'platform3' ? v['creator.platform3.uid'] : v['creator.platform1.uid']) ?? '').trim();
            if (uid) {
              await this.deliverText({ platform, chatId: uid, uid, nameHint: 'creator', text: `视频这次没生成出来，原因是：${String(reason).slice(0, 160)}。我已经记下来了，修好/下轮会再试。` }).catch(() => undefined);
              fsWrite(notifyFile, JSON.stringify({ at: Date.now(), platform, reason: String(reason) }), 'utf8');
            }
          }
        } catch { /* 通知失败不影响主流程 */ }
      }
      return { ok: false, error: reason, swap: swapInfo };
    }
    let file = r.files[0];
    if (opts.video) file = await postProcessVideo(this, String(file), v);
    // 后置视觉审核：违规 → 删图、不入库、不发布
    let post: { level: string; categories?: string[] } = { level: 'pass' };
    try {
      if (v['safety.enabled'] !== false && v['safety.postCheck'] !== false) {
        const cg2 = await import('./contentguard.ts');
        post = await cg2.reviewImage(this, file, { scene: 'draw' });
      }
    } catch {
      post = { level: 'pass' };
    }
    if (post.level === 'block') {
      try {
        const { unlink } = await import('node:fs/promises');
        for (const f of r.files) await unlink(f).catch(() => undefined);
      } catch {
        /* ignore */
      }
      await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'safety', detail: { action: 'auto-post-block', categories: post.categories ?? [], scene: 'autonomous' } }).catch(() => undefined);
      return { ok: false, skipped: 'safety_post_block' };
    }
    // 角色一致性：真实翻车不是「不好看」，是当前角色被画成金发路人。
    // 图片直接核对；视频抽首帧核对。不一致就不发布，别让文案冒充她。
    if (lookZh && v['persona.identityCheck'] !== false) {
      let checkFile = file;
      let tempFrame = '';
      if (opts.video) {
        try {
          tempFrame = join(this.store.runtimeDir, `identity-frame-${Date.now()}.jpg`);
          const ff = String(v['dynamic.ffmpegPath'] || 'ffmpeg');
          execFileSync(ff, ['-y', '-ss', '0.2', '-i', file, '-frames:v', '1', '-vf', 'scale=640:-1', tempFrame], { timeout: 20_000, stdio: 'ignore' });
          checkFile = tempFrame;
        } catch {
          checkFile = ''; // 抽帧失败就不拿图片当证据，别误杀视频
        }
      }
      if (checkFile) {
        const vis = await verifyPersonaIdentity(this, checkFile, lookZh);
        if (tempFrame) { try { (await import('node:fs')).unlinkSync(tempFrame); } catch { /* ignore */ } }
        if (!vis.ok) {
          await this.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'identity-mismatch', kind: opts.video ? 'video' : 'image', reason: vis.reason, detail: vis.detail, file } }).catch(() => undefined);
          return { ok: false, skipped: 'identity_mismatch', detail: vis.detail };
        }
      }
    }
    try {
      drawHist.push({ at: Date.now(), kind: opts.play ? 'play' : opts.video ? 'video' : 'image', file, titles: watchedTitles.slice(0, 6), caption, prompt, topic });
      fsWrite(drawHistFile, JSON.stringify(drawHist.slice(-40), null, 1), 'utf8');
      // 这条内容已经把某个目标用掉了：收口，避免下一轮继续复述同一个梗。
      const gf = join(this.store.runtimeDir, 'goals.json');
      const gs = JSON.parse(fsRead(gf, 'utf8')) as Array<{ text?: string; status?: string; touchedAt?: number }>;
      let hit = false;
      for (const g of (Array.isArray(gs) ? gs : [])) {
        if (g.status !== 'open' && g.status !== 'doing') continue;
        if (textSimilarity(String(g.text ?? ''), topic) >= 0.55) {
          g.status = 'done';
          g.touchedAt = Date.now();
          hit = true;
        }
      }
      if (hit) fsWrite(gf, JSON.stringify(gs, null, 2), 'utf8');
    } catch {
      /* 记录失败不影响发布 */
    }
    // 「视频要有正常声音」（2026-11-24 用户口径）：
    // H3 自己发的人声含糊、人听不懂（写 AUDIO: no voice 也一样），所以真出路是 tts——
    // 画面照旧，音轨换成她自己的正确音色（本机 TTS）。
    // 2026-11-24 二次修正（用户："说话只说一半就停，能不能多次拼接"）：
    // 不再把文案按秒截半句，而是**按标点切成多段分别合成、再拼成一条完整旁白**；
    // 话比画面长时：小幅超出先轻微加速压进画面，超出较多则循环延长画面让话说完（上限 2.4 倍/20 秒）。
    // 这条成片里有没有"她自己的人声"——发布时决定：有旁白就一律不配乐，没旁白才去平台1页点「添加音乐」
    let hadVoice = false;
    if (opts.video) {
      const ff = String(v['dynamic.ffmpegPath'] ?? '');
      const prob = Math.max(0, Math.min(1, Number(v['comfy.videoVoiceProb'] ?? 0.8)));
      let voiced = false;
      if (audioMode === 'tts' && Math.random() < prob) {
        try {
          const { probeVideoSeconds, muxVideoWithVoice, voiceScript, splitVoiceScript, speedUpAudio } = await import('./dynamic-media.ts');
          const sec = (await probeVideoSeconds(file, { ffmpegPath: ff })) || 6;
          const segs = splitVoiceScript(voiceScript(caption), 30);
          const totalChars = segs.join('').length;
          if (segs.length && totalChars >= 6) {
            const { voiceSpeakSegments } = await import('./voice.ts');
            const aud = await voiceSpeakSegments(
              this,
              segs.map((t) => ({ emotion: this.emotion.fast, text: t })),
              { maxChars: 40 },
            );
            if (aud.ok && aud.file) {
              const audioSec = (await probeVideoSeconds(aud.file, { ffmpegPath: ff })) || 0;
              let audioPath = aud.file;
              let targetSec = sec;
              if (audioSec > sec + 0.15) {
                const over = audioSec / sec;
                if (over <= 1.25) {
                  // 小幅超出：轻微加速压进画面，画面完全不动，听感几乎无变化
                  const sp = await speedUpAudio(
                    aud.file,
                    Math.min(2, over * 1.02),
                    join(this.store.runtimeDir, 'dynamic', 'tts-fast-' + Date.now().toString(36) + '.wav'),
                    { ffmpegPath: ff },
                  );
                  if (sp.ok && sp.path) audioPath = sp.path;
                  else targetSec = Math.min(audioSec + 0.1, Math.min(20, sec * 2.4));
                } else {
                  // 超出较多：延长画面到旁白长度，让话说完（不循环超过 2.4 倍，免得像卡带）
                  targetSec = Math.min(audioSec + 0.1, Math.min(20, sec * 2.4));
                }
              }
              const outMp4 = join(this.store.runtimeDir, 'dynamic', 'tts-' + Date.now().toString(36) + '.mp4');
              const mux = await muxVideoWithVoice(file, audioPath, outMp4, {
                ffmpegPath: ff,
                maxSeconds: targetSec,
                padVideoToSeconds: targetSec > sec + 0.15 ? targetSec : 0,
                // 保留 H3 的原声（碰撞/环境音）当底噪，压低但不丢；旁白为主
                mixOriginalVolume: Math.max(0, Math.min(1, Number(v['comfy.videoOriginalVolume'] ?? 0.35))),
              });
              if (mux.ok && mux.path) {
                file = mux.path;
                voiced = true;
                hadVoice = true;
                await this.store
                  .audit({
                    at: Date.now(),
                    type: 'idle',
                    scope: 'comfy',
                    detail: {
                      ok: true,
                      action: 'video_voice',
                      segs: segs.length,
                      chars: totalChars,
                      videoSec: Number(sec.toFixed(2)),
                      audioSec: Number(audioSec.toFixed(2)),
                      finalSec: Number(targetSec.toFixed(2)),
                      stretched: targetSec > sec + 0.15,
                    },
                  })
                  .catch(() => undefined);
              }
            }
          }
        } catch { /* TTS 不可用就退静音 */ }
      }
      // 没配上旁白（模式不是 tts / 这次没掷中 / TTS 失败）：
      // 2026-11-24 用户口径：**保留视频原本的声音**（物体碰撞、环境声），只要不叠音乐。
      // 所以不再无脑铺静音轨；只有原片确实没有音频流时，才补一条静音轨（平台要求有音道）。
      if (!voiced) {
        try {
          const { hasAudioStream, silenceAudioTrack } = await import('./dynamic-media.ts');
          const hasAud = await hasAudioStream(file, { ffmpegPath: ff });
          if (!hasAud) {
            const silentOut = join(this.store.runtimeDir, 'dynamic', 'silent-' + Date.now().toString(36) + '.mp4');
            const s = await silenceAudioTrack(file, silentOut, { ffmpegPath: ff });
            if (s.ok && s.path) file = s.path;
          }
        } catch { /* 失败就保留原片（比丢整条视频好），不阻断发布 */ }
      }
    }
    // 私信里点名要的：生成完直接发到聊天里，不走发动态/待审。
    // 2026-11-28 修：私信原先只有「画图」分支，说“做个视频”会被拒（她只回了“视频做不了”）。
    if (opts.deliverTo) {
      const target = opts.deliverTo;
      let sent = false;
      let reason = '';
      try {
        if (String(target.platform) === 'platform1') {
          const { sendPlatform1ChatMedia } = await import('./platform1web.ts');
          // 网页会话列表只认昵称（传 uid 会 chat_row_not_found），所以优先用昵称定位
          const row = String(target.name ?? '').trim() || String(target.uid);
          const r = await sendPlatform1ChatMedia(this, { to: row, file, kind: opts.video ? 'video' : 'image' });
          sent = Boolean(r.ok);
          reason = String(r.reason ?? '');
        } else {
          await this.deliverText({
            platform: String(target.platform),
            chatId: String(target.uid),
            uid: String(target.uid),
            nameHint: target.name ?? 'creator',
            text: `${opts.video ? '视频' : '图'}做好了：${file}`,
          });
          sent = true;
        }
      } catch (e) {
        reason = (e as Error)?.message ?? String(e);
      }
      await this.store
        .audit({
          at: Date.now(),
          type: 'idle',
          scope: 'comfy',
          detail: { ok: sent, action: opts.video ? 'video_to_chat' : 'image_to_chat', file, to: target.uid, reason: reason.slice(0, 200), shots: `${clips.length}/${shotCount}`, caption },
        })
        .catch(() => undefined);
      return { ok: sent, file, delivered: sent, reason, skipped: sent ? undefined : 'deliver_failed' };
    }
    // 图和视频都默认「只做不发」：主人要先看过（脸、衣着、画风），确认才发。
    let published: { ok?: boolean; error?: string; reason?: string; file?: string };
    const holdForApproval = opts.video ? v['comfy.videoAutoPublish'] !== true : v['comfy.imageAutoPublish'] !== true;
    if (holdForApproval) {
      published = { ok: false, error: 'awaiting_approval', file };
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: true, action: opts.video ? 'video_hold_for_approval' : 'image_hold_for_approval', file, shots: `${clips.length}/${shotCount}`, caption } }).catch(() => undefined);
      try {
        const platform = v['proactive.app.platform3'] === true && String(v['creator.platform3.uid'] ?? '').trim() ? 'platform3' : 'platform1';
        const uid = String((platform === 'platform3' ? v['creator.platform3.uid'] : v['creator.platform1.uid']) ?? '').trim();
        if (uid) {
          await this.deliverText({ platform, chatId: uid, uid, nameHint: 'creator', text: `${opts.video ? '视频' : '图'}做好了，我先不发——你过一眼：${file}\n觉得可以就说「发吧」，不行我重做。` }).catch(() => undefined);
        }
      } catch { /* 通知失败不影响主流程 */ }
    } else {
      const leak = looksPrivateForPublic(caption);
      if (leak.length) {
        published = { ok: false, error: 'private_content_blocked' };
        // 图/视频已经做出来了，却因为文案太私人发不出去：不能静默吞掉。
        // 旧实现只写审计，主人完全不知道「白做了一张」——现场就是这样：图在盘里，没有任何动静。
        try {
          const platform = v['proactive.app.platform3'] === true && String(v['creator.platform3.uid'] ?? '').trim() ? 'platform3' : 'platform1';
          const uid = String((platform === 'platform3' ? v['creator.platform3.uid'] : v['creator.platform1.uid']) ?? '').trim();
          if (uid) {
            await this.deliverText({
              platform,
              chatId: uid,
              uid,
              nameHint: 'creator',
              text: `${opts.video ? '视频' : '图'}做好了，但文案里有太私人的东西（${leak.slice(0, 2).join('、')}），我没敢发到公开平台。图在这：${file}\n要我改一版不那私人的再发吗？`,
            }).catch(() => undefined);
          }
        } catch { /* 通知失败不影响主流程 */ }
      } else {
        published = await this.expressMedia(caption, file, { hasVoice: hadVoice, manual: opts.force === true || !!opts.topic || !!opts.deliverTo });
      }
    }
    // 睡着的政策拦截不是「发布失败」，别半夜给主人推一条吓人的失败提醒。
    const pubReason = String((published as { reason?: string }).reason ?? '');
    if (opts.video && published.ok !== true && published.error !== 'awaiting_approval' && !pubReason.startsWith('sleeping')) {
      try {
        const notifyFile = join(this.store.runtimeDir, 'video-fail-notify.json');
        let last = 0;
        try { last = Number((JSON.parse(fsRead(notifyFile, 'utf8')) as { at?: number })?.at ?? 0); } catch { last = 0; }
        if (Date.now() - last > 2 * 3600_000) {
          const platform = v['proactive.app.platform3'] === true && String(v['creator.platform3.uid'] ?? '').trim() ? 'platform3' : 'platform1';
          const uid = String((platform === 'platform3' ? v['creator.platform3.uid'] : v['creator.platform1.uid']) ?? '').trim();
          if (uid) {
            await this.deliverText({ platform, chatId: uid, uid, nameHint: 'creator', text: `视频做出来了，但发布到平台1失败：${String(published.error ?? (published as { reason?: string }).reason ?? '未知').slice(0, 160)}。视频文件还在本机，我下轮再试。` }).catch(() => undefined);
            fsWrite(notifyFile, JSON.stringify({ at: Date.now(), platform, reason: String(published.error ?? '') }), 'utf8');
          }
        }
      } catch { /* ignore */ }
    }
    try {
      const drawText = `[画图] ${caption}（${opts.video ? '视频' : '图片'}：${file.split(/[\\/]/).pop()}）`;
      const drawTags = await this.modelTags(drawText, ['自己做的', opts.video ? '视频' : '图片']);
      await this.store.addMemory({
        text: drawText,
        tags: drawTags,
        kind: 'event',
        scope_type: 'owner',
        scope_id: 'main',
        visibility: 'owner_only',
        subject_id: null,
        subject_name: null,
        persona_id: opts.personaId ?? null,
        source_refs: [file],
        mention_time: Date.now(),
        event_time: null,
        valid_range: null,
        w0: 0.5,
        load_bearing: 0.3,
        // 自己做过的东西比刷到的视频记得久（30 天），但不是关系级；情绪会在此基础上再拉长
        half_life_days: 30,
        decay_class: 'creation',
        flash: false,
        emotion: this.emotion.fast as never,
        location: false,
        evidence_count: 1,
        recall_count: 0,
      } as never);
    } catch {
      /* 记忆写不进去不影响出图结果 */
    }
    await this.store
      .audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { ok: true, file, files: r.files, caption, published, ms: r.ms, swap: r.swap } })
      .catch(() => undefined);
    // 视频/图片发布走的是 expressMedia，不经过 expressDynamic.finishOk：
    // 以前这里只释放 play/achievement，social/recognition 一直顶在 1.0，
    // 表现就是「刚发完视频，下一秒又觉得该发」。发布成功才算满足社交/被看见。
    if (published.ok === true) {
      this.relieveDrive({ social: 0.2, recognition: 0.12, play: 0.12, achievement: 0.08 });
    } else {
      this.relieveDrive({ play: 0.12, achievement: 0.08 });
    }
    return { ok: true, file, files: r.files, caption, published, ms: r.ms, swap: r.swap };
  }

  /** 把一张图/一段视频发出去（平台1优先，其次 平台3空间）；都失败就如实返回 */
  /**
   * 发布前腾内存：生成结束时 generateComfy 会立刻把主模型重新拉起（llama-server 独占 17GB），
   * 发布要用的 Edge 渲染进程就起不来，CDP 的 Runtime.evaluate 一律 90s 超时。
   * 这里主动卸掉主模型 + 清 ComfyUI 缓存，等 RAM 回到 6GB 以上再发布；之后聊天会自己 ensureModelLoaded。
   */
  private async releaseMemoryForPublish(): Promise<string> {
    try {
      const v = await this.v();
      if (v['comfy.unloadMainModel'] === false) return 'skipped_by_setting';
      const { mainModelInfo, unloadMainModel } = await import('./comfy.ts');
      const info = await mainModelInfo(v);
      if (!info.local) return 'not_local_main_model';
      const u = await unloadMainModel(info);
      const url = String(v['comfy.url'] ?? 'http://127.0.0.1:8188').replace(/\/+$/, '');
      try {
        await fetch(`${url}/free`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ unload_models: true, free_memory: true }),
        });
      } catch {
        /* ComfyUI 没起就算了，发布走 Edge 不需要它 */
      }
      const need = 6 * 1024 ** 3;
      const start = Date.now();
      while (Date.now() - start < 25_000 && freemem() < need) await new Promise((r) => setTimeout(r, 500));
      return `${u.ok ? 'unloaded' : 'unload_failed'} / free ${Math.round(freemem() / 1024 ** 2)}MB / ${u.detail ?? ''}`.trim();
    } catch (e) {
      return `error:${(e as Error).message}`;
    }
  }

  private async expressMedia(caption: string, file: string, opts: { hasVoice?: boolean; manual?: boolean } = {}): Promise<Record<string, unknown>> {
    const v = await this.v();
    const results: Array<Record<string, unknown>> = [];
    const hasVoice = opts.hasVoice === true;
    const manual = opts.manual === true;
    const memFreed = await this.releaseMemoryForPublish();
    if (v['proactive.app.platform1'] === true && !denyOutbound(v, 'platform1')) {
      const { publishPlatform1Moment } = await import('./outreach.ts');
      const isVideo = /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(file);
      const r = isVideo
        // 2026-11-24 口径：有旁白 → 一律不加音乐（本地不混、平台也不点）；
        // 没旁白（静音轨/纯画面）→ 才按平台流程去点「添加音乐」。
        ? await publishPlatform1Moment(this, caption, { videoPath: file, music: hasVoice ? false : v['conn.platform1.videoMusic'] === true, hasVoice, manual })
        : await publishPlatform1Moment(this, caption, { images: [file], manual });
      results.push({ platform: 'platform1', ok: r.ok, reason: r.reason, kind: isVideo ? 'video' : 'image', memory: memFreed });
      if (r.ok) {
        if (isVideo) {
          try {
            const { appendDynamicHistory } = await import('./contentvoice.ts');
            appendDynamicHistory(this.store.runtimeDir, { at: Date.now(), text: caption, angle: '自主', titles: [], kind: 'video', published: true });
          } catch { /* 记录失败不影响发布 */ }
        }
        return { ok: true, platform: 'platform1', kind: isVideo ? 'video' : 'image', results };
      }
    }
    if (v['proactive.app.platform3'] === true && !denyOutbound(v, 'platform3')) {
      const { publishQzone } = await import('./outreach.ts');
      const r = await publishQzone(this, caption, [file]);
      results.push({ platform: 'qzone', ok: r.ok, reason: r.reason });
      if (r.ok) return { ok: true, platform: 'qzone', results };
    }
    return { ok: false, error: 'all_platforms_failed', results };
  }

  /**
   * 自主能动性 tick：空闲时按驱力/情绪/积压动态掷骰。
   * 注意：这不是定时打卡——nextAt 每次由 nextIdleDelay 重新算，轮询只负责「问一下」。
   */
  async idleTick(force = false, opts: { dryRun?: boolean } = {}): Promise<Record<string, unknown>> {
    const v = await this.v();
    const now = Date.now();
    // 一键静默（2026-11-24 用户口径）：设置里手动打开 → 取消一切主动行为，
    // 只剩"创建者在聊天里说的话"照常回复（那条路不走 idleTick，所以这里全停是安全的）。
    // **必须在最前面拦**：放在后面会先跑 advanceState（里面要调模型），
    // 静默期间还在烧算力/占显存，用户看到的就是"开了静默她还在动"。
    if (v['proactive.muteAll'] === true) {
      const fileM = join(this.store.runtimeDir, 'idle-state.json');
      try {
        let stM: Record<string, unknown> = {};
        try {
          stM = JSON.parse(fsRead(fileM, 'utf8')) as Record<string, unknown>;
        } catch {
          stM = {};
        }
        // 5 分钟回来看一次：用户关掉开关后能及时恢复，不用重启
        stM.nextAt = now + 5 * 60_000;
        fsWrite(fileM, JSON.stringify(stM, null, 2), 'utf8');
      } catch {
        /* 状态文件写不了也不影响"停"本身 */
      }
      return { skipped: 'mute_all', until: now + 5 * 60_000 };
    }
    // 空闲时也要让驱力按真实 Δt 累积（不然「想找人」的冲动永远停在上一轮的值）
    try {
      await this.advanceState();
      await this.persistState();
    } catch {
      /* ignore */
    }
    const file = join(this.store.runtimeDir, 'idle-state.json');
    let st: { nextAt?: number; lastAt?: number; lastChoice?: string; lastReviewAt?: number; cooldowns?: Record<string, number>; counts?: Record<string, number>; fails?: Record<string, number> } = {};
    try {
      st = JSON.parse(fsRead(file, 'utf8')) as typeof st;
    } catch {
      st = {};
    }
    if (!force && now < Number(st.nextAt ?? 0)) return { skipped: 'not_due', nextAt: st.nextAt };
    // 高峰时段：一切自主活动都停（刷视频/评论、发动态/视频、画图、整理记忆都算）。
    // 放在 nextAt 之后：不打断既有排期，只是每次到点再来问一次。
    try {
      const peakMod = (await import('./peak.ts')) as unknown as { peakState?: (v: Record<string, unknown>, n: number) => { active: boolean; until: number; label: string } };
      if (typeof peakMod.peakState === 'function') {
        const ps = peakMod.peakState(v, now);
        if (ps.active) {
          st.nextAt = ps.until && ps.until > now ? ps.until : now + 5 * 60_000;
          try {
            fsWrite(file, JSON.stringify(st, null, 2), 'utf8');
          } catch {
            /* ignore */
          }
          return { skipped: 'peak_hours', until: ps.until, label: ps.label };
        }
      }
    } catch {
      /* peak 模块不可用就不拦 */
    }
    // 静默时段只禁「主动找人」：watch / organize / express 任何时候都允许（空闲引擎全天候在跑）
    const quietWindow = String(v['quiet.hours'] ?? v['proactive.quietHours'] ?? '23:00-08:00');
    const quiet = await this.quietNow(v, 'proactive', now);
    // 自主画图/生视频单独受 quiet.applyToAutonomousDraw 控制（与「禁主动找人」分开）
    if (now - this.lastTurnAt < 3 * 60_000) {
      st.nextAt = now + 2 * 60_000;
      try {
        fsWrite(file, JSON.stringify(st, null, 2), 'utf8');
      } catch {
        /* ignore */
      }
      return { skipped: 'busy' };
    }

    const mem = this.store.memorySince(now - 3 * 86_400_000, 200);
    const recent = mem.filter((m) => !m.cold && !m.superseded_by && now - Number(m.mention_time) >= 0 && now - Number(m.mention_time) < 3 * 86_400_000);
    const backlog = Math.min(1, recent.length / 12);
    const kernel = await this.persona.load();
    const drive = this.drive.value as unknown as Record<string, number>;
    const emo = this.emotion.fast as unknown as { p?: number; a?: number; d?: number };
    const { decideIdle, nextIdleDelay } = await import('./idle.ts');
    const desireInfo = await this.evaluateExpressionDesire(now);
    // 近 3 天趋势：从情绪历史 + 最近互动量算，喂给 decideIdle（打破机械打卡）
    let idleTrend: { avgP: number; interactions: number; hostility: number } | undefined;
    try {
      const hist = fsRead(join(this.store.runtimeDir, 'emotion-history.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-400);
      const cut = now - 3 * 86_400_000;
      let sumP = 0; let n = 0;
      for (const line of hist) {
        try { const r = JSON.parse(line) as { at?: number; p?: number }; if (Number(r.at ?? 0) >= cut) { sumP += Number(r.p ?? 0); n++; } } catch { /* ignore */ }
      }
      const recentMsgs = await this.store.readRecentByScope('owner', 'main', 80).catch(() => [] as never[]);
      let hostilityCount = 0;
      try {
        const hrows = fsRead(join(this.store.runtimeDir, 'hostility-log.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-200);
        for (const line of hrows) { try { const h = JSON.parse(line) as { at?: number }; if (Number(h.at ?? 0) >= now - 3 * 86_400_000) hostilityCount++; } catch { /* ignore */ } }
      } catch { /* ignore */ }
      idleTrend = { avgP: n ? sumP / n : 0, interactions: recentMsgs.length, hostility: hostilityCount };
    } catch { /* 没历史就不调整 */ }
    const circNow = this.circadian(v, now);
    // 今天还欠不欠一条评论：额度没满时按钟点爬升（12 点后逐步到 1），满了就是 0。
    // 这是让 comment 真的会被选中的关键——只靠 social/play 权重，选中率只有 1–2%，实测三天一条没发。
    let commentDue = 0;
    if (v['proactive.type.comment'] === true && v['platform1.commentAuto'] === true) {
      try {
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
        let sentToday = 0;
        try {
          const rate = JSON.parse(fsRead(join(this.store.runtimeDir, 'platform1-public-comments.json'), 'utf8')) as { at?: number[] };
          sentToday = (rate.at ?? []).filter((t) => Number(t) >= dayStart.getTime()).length;
        } catch { sentToday = 0; }
        const dailyMax = Math.max(1, Math.min(50, Number(v['platform1.commentDailyMax'] ?? 5)));
        if (sentToday < dailyMax) {
          const hours = (now - dayStart.getTime()) / 3_600_000;
          commentDue = Math.max(0, Math.min(1, (hours - 9) / 6));
        }
      } catch { /* 没有配额文件就当还没发 */ }
    }
    // 今天「还没想过自己心里的事」（奇思妙想 / 自省）：
    // 额度是按天算的（goals-plan.json 的 day/count），当天没想过就按钟点把 plan 权重顶上去；
    // 以前完全没有这一项，plan 的权重被 talk/express/organize 压着，一整天空转（2026-11-24 用户实测 0 次）。
    let planDue = 0;
    try {
      const perDay = Math.max(0, Number(v['agency.selfPlanPerDay'] ?? 2));
      if (perDay > 0) {
        const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
        const key = localDayKey(now);
        let used = 0;
        try {
          const pj = JSON.parse(fsRead(join(this.store.runtimeDir, 'goals-plan.json'), 'utf8')) as { day?: string; count?: number };
          used = String(pj?.day ?? '') === key ? Number(pj?.count ?? 0) : 0;
        } catch { used = 0; }
        if (used < perDay) {
          const hours = (now - dayStart.getTime()) / 3_600_000;
          planDue = Math.max(0, Math.min(1, (hours - 9) / 8));
        }
      }
    } catch { /* 读不到就当还没想过 */ }
    // 节日/生日：今天"想发点东西"的意愿天然更强——但**不硬发**：
    // 先用 persona.festivalChance 掷一次日骰，命中才抬高表达权重，没命中就正常过日子。
    let festivalInfo: { names: string[]; isBirthday: boolean } = { names: [], isBirthday: false };
    // 庄重纪念日（公祭日/九一八/清明等）：今天不进入「想发点东西」的加速，也不做媒体内容
    let solemnDay = false;
    try {
      const { todayInfo } = await import('./calendar.ts');
      const day = todayInfo(this.store.runtimeDir, { birthday: String(v['persona.birthday'] ?? '') });
      solemnDay = day.solemn === true;
      if (!solemnDay && (day.festivals.length || day.isBirthday)) {
        const chance = Math.max(0, Math.min(1, Number(v['persona.festivalChance'] ?? 0.6)));
        if (Math.random() < chance) festivalInfo = { names: day.festivals, isBirthday: day.isBirthday };
      }
    } catch { /* 日历不可用就正常过日子 */ }
    const decision = decideIdle({
      drives: drive,
      emotion: emo,
      backlog,
      persona: { name: kernel.name, interests: kernel.interests, curiosity: drive.curiosity, social: drive.social },
      expressionDesire: desireInfo.desire,
      commentDue,
      planDue,
      festival: festivalInfo,
      cooldowns: st.cooldowns,
      now,
      trend: idleTrend,
      // 节律进决策：夜里"找人说话"的门槛自然抬高（不是靠静默时段硬拦）
      hour: circNow.hour,
      alertness: circNow.alertness,
      isNight: circNow.isNight,
    });
    // 静默时段：只禁「主动找人」，**不禁自己玩/自己发动态/自己画图**（夜猫子模式）
    if (quiet && decision.choice === 'talk') {
      decision.choice = Math.random() < 0.55 ? 'watch' : 'express';
      decision.reason = `静默时段不打扰人，改为${decision.choice === 'watch' ? '自己刷视频' : '自己发动态'}`;
    }
    // 睡着了就不对外：不找人、不发动态、不评论（图上的「睡眠中」与这里同一个判据）。
    // 2026-12-16 主人反馈：显示在睡觉，却还在发视频 —— 旧代码只拦了 talk，express/comment/媒体全放行。
    const pvIdle = presenceValues(v);
    const asleep = shouldSleep(Number(drive.rest ?? 0.5), circNow, { sleepRest: pvIdle.sleepRest, deepSleepRest: pvIdle.deepSleepRest });
    if (asleep && decision.choice === 'talk') {
      decision.choice = 'watch';
      decision.reason = `已经睡了（${circNow.label}，休息 ${Number(drive.rest ?? 0).toFixed(2)}），不主动找人，改为自己刷会儿`;
    }
    if (asleep && (decision.choice === 'express' || decision.choice === 'comment')) {
      const was = decision.choice === 'comment' ? '不评论' : '不发动态';
      decision.reason = `已经睡了（${circNow.label}），${was}，改为自己刷会儿`;
      decision.choice = 'watch';
    }
    // 动态意愿驱动：意愿低于「去玩」阈值就什么都不做（自己发呆）；主动分享要更高的阈值
    // comment 例外：它有自己的每日额度+冷却+亲和度三重闸，而且「今天还欠一条」时不该被心情一票否决，
    // 否则实测就是永远不发（desire 常年低于 playThreshold）。
    const playThreshold = Math.max(0, Math.min(1, Number(v['desire.playThreshold'] ?? 0.45)));
    const shareThreshold = Math.max(playThreshold, Math.min(1, Number(v['desire.shareThreshold'] ?? 0.75)));
    if (desireInfo.desire < playThreshold && decision.choice !== 'talk' && decision.choice !== 'comment') {
      decision.choice = 'idle';
      decision.reason = `意愿 ${desireInfo.desire.toFixed(2)} < 去玩阈值 ${playThreshold.toFixed(2)}：今天没心情，自己发呆`;
    } else if (decision.choice === 'express' && desireInfo.desire < shareThreshold) {
      decision.choice = 'watch';
      decision.reason = `意愿 ${desireInfo.desire.toFixed(2)} < 分享阈值 ${shareThreshold.toFixed(2)}：只自己看，不分享`;
    }
    // 评论区互动是「主动行为」，被用户关掉时权重直接归零（不发、也不占用冷启动重试）
    if (decision.choice === 'comment' && v['proactive.type.comment'] !== true) {
      decision.choice = 'watch';
      decision.reason = '评论开关关着，改为自己刷视频';
    }
    // 自主生成（ComfyUI）：总闸 + 自主开关都开、这个动作没在冷却里。静默时段**允许**（自己玩）
    const drawEligible =
      !asleep &&
      v['comfy.enabled'] === true &&
      v['comfy.allowAutonomous'] === true &&
      !solemnDay &&
      !(Number(st.cooldowns?.draw ?? 0) > now) &&
      decision.choice !== 'talk';
    const videoGate = solemnDay
      ? ({ ok: false, reason: 'solemn_day' } as { ok: boolean; reason?: string; until?: number })
      : await this.videoPublishGate(v, now).catch(() => ({ ok: true } as { ok: boolean; reason?: string; until?: number }));
    const videoEligible =
      !asleep &&
      v['comfy.enabled'] === true &&
      v['comfy.allowAutonomous'] === true &&
      v['comfy.allowVideo'] === true &&
      !solemnDay &&
      videoGate.ok &&
      !(Number(st.cooldowns?.video ?? 0) > now) &&
      decision.choice !== 'talk';
    // 是否有资格做媒体内容；具体做视频/图片由主模型结合人格判断，概率只做兜底。
    let mediaChoice: 'video' | 'image' | 'skip' = 'skip';
    if (videoEligible || drawEligible) {
      mediaChoice = await this.decideMedia(v, decision as unknown as Record<string, unknown>, drive as unknown as Record<string, number>, emo as unknown as { p?: number; a?: number; d?: number });
    }
    // 每日至少一次「真视频发布」兜底：推荐/刷视频不算，只算 ComfyUI 真生成并发布的那类
    // （2026-12-11 起口径改为 draw-posts 的 kind=video；见下方注释）。
    // 先只算「今天还缺不缺」，真正动手时才消耗 guard；失败了会清掉 guard 以便当天重试（问题 18）。
    let forceDailyVideo = false;
    let dailyGuardFile = '';
    try {
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      // 2026-12-11 主人反馈「好几天没见视频」的口径修正：保底只认 ComfyUI 真生成的视频，
      // 也就是 draw-posts 里的 kind=video。以前读 dynamic-history 的 kind=video，会把
      // 「几张图 + 旁白合成」的小视频也算成“今天已发视频”，保底被顶掉，真视频就不再生成。
      const posts = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string }>;
      const postedVideoToday = (Array.isArray(posts) ? posts : []).filter((x) => Number(x.at ?? 0) >= dayStart.getTime() && x.kind === 'video').length;
      const videoDailyMin = Math.max(0, Math.min(3, Number(v['comfy.videoDailyMin'] ?? 0)));
      const videoDailyCap = Math.max(0, Math.min(5, Number(v['comfy.videoDailyCap'] ?? 1)));
      const guardFile = join(this.store.runtimeDir, 'video-daily-guard.json');
      dailyGuardFile = guardFile;
      let guard: { day?: string; attemptedAt?: number } = {};
      try { guard = JSON.parse(fsRead(guardFile, 'utf8')) as typeof guard; } catch { guard = {}; }
      // 日界必须用本地日：statistics 用本地 00:00 起算，UTC 日会让本地 00-08 点漏保底
      const dayKey = `${dayStart.getFullYear()}-${String(dayStart.getMonth() + 1).padStart(2, '0')}-${String(dayStart.getDate()).padStart(2, '0')}`;
      // 保底不是“到点硬发”：她自己得有想发的意愿/模型也判断这条适合视频，
      // 而且刚开权限的 grace 没过时不能触发。
      if (
        videoDailyMin > 0 &&
        videoDailyCap > 0 &&
        postedVideoToday < Math.min(videoDailyMin, videoDailyCap) &&
        guard.day !== dayKey &&
        !quiet &&
        videoEligible &&
        decision.choice !== 'talk' &&
        decision.choice !== 'comment' &&
        (decision.choice === 'express' || mediaChoice === 'video') &&
        desireInfo.desire >= playThreshold
      ) {
        forceDailyVideo = true;
      }
    } catch { /* 计数失败不阻断原有决策 */ }
    let action: string;
    // 只有「发呆」这种无明确社交意图时，才让媒体生成接管；评论/刷视频/找人不能被悄悄改成画图。
    if (decision.choice === 'idle') {
      if (mediaChoice === 'video' && videoEligible) action = 'video';
      else if (mediaChoice === 'image' && drawEligible) action = 'draw';
      else action = 'idle';
    } else {
      action = String(decision.choice);
    }
    // 当天缺视频 → 直接改成真去生成视频，不再「消耗 guard 却去做别的事」。
    if (forceDailyVideo && videoEligible) {
      action = 'video';
      mediaChoice = 'video';
    }
    // 正式视频是公开表达：表达欲没到“想分享”的阈值时，不因为权限开着/额度还在就发。
    // 这条是用户 2026-12-02 反馈的核心：不是“能发就发”，是她真想发才发。
    if (action === 'video' && desireInfo.desire < shareThreshold) {
      action = 'idle';
      mediaChoice = 'skip';
    }
    // 自主画图/视频和文字动态一样受最小间隔限制（默认 4 小时），避免整天空转刷媒体。
    // 每日保底也要受间隔约束：保底是「当天补一条」，不是「绕开 4 小时连发」。
    if (action === 'draw' || action === 'video' || action === 'play') {
      try {
        const posts = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string; file?: string }>;
        const lastAt = Math.max(0, ...(Array.isArray(posts) ? posts.map((x) => Number(x.at ?? 0)) : []));
        const isVideoAction = action === 'video' || action === 'play';
        const gapMin = isVideoAction
          // 视频有硬间隔：不跟 dynamic.minGapMin 走，防止权限一开/保底触发时连发两条。
          ? Math.max(120, Number(v['comfy.videoMinGapMin'] ?? 180))
          : Math.max(30, Number(v['dynamic.minGapMin'] ?? 240));
        if (lastAt && now - lastAt < gapMin * 60_000) {
          action = 'idle';
          mediaChoice = 'skip';
        }
      } catch { /* 没有历史就照常 */ }
    }
    // 「纯玩」小视频：只在真正空闲、且有模型主题时才玩。
    // 概率不是一个固定 8%：外向/开放/主动性高的人格更愿意拍，安静/保守的人格更少；
    // 刚被人刺过、心里还挂着“想吐槽”时再高一点。总条数仍受 videoDailyCap 限制。
    if (action === 'idle' && videoEligible) {
      let playProb = 0.12;
      try {
        const pidForPlay = await this.currentPersonaId();
        const ad = (await this.store.loadAdaptive(pidForPlay || '')) as Record<string, unknown>;
        const e = Number(ad['外向性'] ?? 0.5);
        const o = Number(ad['开放性'] ?? ad['开放度'] ?? 0.5);
        const init = Number(ad['主动性'] ?? 0.5);
        // 2026-12-11：下限从 0.03 抬到 0.10。之前 40+ 次决策一次没抽中，
        // 纯玩/唱歌小视频从 12-03 起彻底绝迹——概率太薄，等于这项能力不存在。
        playProb = Math.max(0.1, Math.min(0.24, 0.06 + (e - 0.5) * 0.12 + (o - 0.5) * 0.1 + (init - 0.5) * 0.06));
      } catch { /* 读不到人格就用默认 */ }
      try {
        const rr = JSON.parse(fsRead(join(this.store.runtimeDir, 'social-reaction.json'), 'utf8')) as { action?: string; until?: number };
        if (rr.action === 'vent' && Number(rr.until ?? 0) > now) playProb = Math.min(0.35, Math.max(0.18, playProb + 0.12));
      } catch { /* 没有吐槽状态就算了 */ }
      // 2026-12-11：到晚上一条会动的都没有时，把骰子加厚。
      // 这样即使白天被图文额度占满，也还有机会在夜里补一条纯玩/唱歌小视频，不至于整天只有静态图。
      try {
        const dStart = new Date(); dStart.setHours(0, 0, 0, 0);
        const dh0 = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string; file?: string }>;
        const anyVideoToday = (Array.isArray(dh0) ? dh0 : []).some(
          (x) => Number(x.at ?? 0) >= dStart.getTime() && (x.kind === 'video' || x.kind === 'play' || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? ''))),
        );
        if (!anyVideoToday && new Date().getHours() >= 18) playProb = Math.min(0.4, playProb + 0.18);
      } catch { /* 读不到历史就按原概率 */ }
      if (Math.random() < playProb) {
        try {
          const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
          const dh = JSON.parse(fsRead(join(this.store.runtimeDir, 'draw-posts.json'), 'utf8')) as Array<{ at?: number; kind?: string; file?: string }>;
          const playToday = (Array.isArray(dh) ? dh : []).filter((x) => Number(x.at ?? 0) >= dayStart.getTime() && x.kind === 'play').length;
          const allVideoToday = (Array.isArray(dh) ? dh : []).filter((x) => Number(x.at ?? 0) >= dayStart.getTime() && (x.kind === 'play' || x.kind === 'video' || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(String(x.file ?? '')))).length;
          const playCap = Math.max(0, Math.min(2, Number(v['comfy.playVideoDailyCap'] ?? 1)));
          const videoCap = Math.max(0, Math.min(5, Number(v['comfy.videoDailyCap'] ?? 1)));
          if (playCap > 0 && playToday < playCap && allVideoToday < videoCap) {
            action = 'play';
            mediaChoice = 'video';
          }
        } catch { /* 没有历史就不玩 */ }
      }
    }
    const wantPlay = action === 'play';
    const wantVideo = action === 'video' || wantPlay;
    const personaId = await this.currentPersonaId();
    const out: Record<string, unknown> = { ok: true, at: now, quiet, decision, action, mediaChoice, desire: desireInfo, backlog: Math.round(backlog * 100) / 100, drives: drive };
    if (opts.dryRun) {
      await this.store.audit({ at: now, type: 'idle', scope: 'engine', detail: { dryRun: true, decision, action, backlog: Math.round(backlog * 100) / 100, drives: drive } }).catch(() => undefined);
      return out;
    }

    const setActivity = (kind: string, label: string, detail?: string) => {
      this.idleState = { kind, label, at: Date.now(), detail };
      this.thought = { at: Date.now(), text: `${label}${detail ? '：' + detail : '…'}`, kind: 'idle' };
    };

    // 这次行动算不算成功：决定下面用长冷却还是短冷却（失败不该让这类动作整天消失）
    let actionOk = true;
    try {
      if (action === 'draw' || action === 'video' || action === 'play') {
        setActivity('draw', wantPlay ? '在玩一段小视频' : wantVideo ? '正在生成视频' : '正在画图');
        if (wantVideo && forceDailyVideo && dailyGuardFile) {
          try {
            const gd = new Date(now);
            const gkey = `${gd.getFullYear()}-${String(gd.getMonth() + 1).padStart(2, '0')}-${String(gd.getDate()).padStart(2, '0')}`;
            fsWrite(dailyGuardFile, JSON.stringify({ day: gkey, attemptedAt: now }), 'utf8');
          } catch { /* ignore */ }
        }
        let r: Record<string, unknown>;
        if (wantVideo) {
          if (this.autoVideoInFlight) {
            r = { ok: false, skipped: 'video_in_flight' };
          } else {
            this.autoVideoInFlight = true;
            try {
              r = await this.autonomousComfy({ video: true, play: wantPlay, personaId, force: false });
            } finally {
              this.autoVideoInFlight = false;
            }
          }
        } else {
          r = await this.autonomousComfy({ video: false, play: false, personaId, force: false });
        }
        out.draw = r;
        actionOk = !!r && r.ok === true;
        // 没画成（配额用完/Comfy 没开/没想法）必须把“正在画图”改掉，否则「此刻」会一直挂着假进度。
        if (!actionOk) {
          const skip = String((r as { skipped?: string })?.skipped ?? '');
          const why =
            skip === 'daily_cap'
              ? '今天的画图配额用完了'
              : skip === 'no_idea_today'
                ? '今天没想好画什么'
                : /comfy|econnrefused|offline/i.test(skip + String((r as { reason?: string })?.reason ?? ''))
                  ? 'ComfyUI 没开，画不了'
                  : '这次没画成';
          setActivity('idle', '闲着', why);
          // 配额/没想法/Comfy 没开属于“等条件”，不是故障：别把它记成连续失败。
          // sleeping / quiet_hours 同理：是她睡着了或静默期，属于政策闸，记成失败会平白攒 failStreak。
          if (['daily_cap', 'no_idea_today', 'comfy_offline', 'busy', 'cooldown', 'sleeping', 'quiet_hours'].includes(skip)) actionOk = true;
        }
        // 视频保底这次没成功：把 guard 作废，今天下一次 tick 还能再试，而不是当天彻底放弃。
        // 睡着/静默这类政策跳过也算「没成功」：不把当天的保底额度白吃掉。
        if (wantVideo && forceDailyVideo && dailyGuardFile && (!actionOk || ['sleeping', 'quiet_hours'].includes(String((r as { skipped?: string })?.skipped ?? '')))) {
          try { fsWrite(dailyGuardFile, JSON.stringify({ day: '', attemptedAt: 0 }), 'utf8'); } catch { /* ignore */ }
        }
        if (r && r.ok === true) setActivity('draw', wantVideo ? '刚生成了一段视频' : '刚画了一张图', String(r.caption ?? '').slice(0, 30));
      } else if (action === 'watch') {
        // 刷视频是独立生活会话：条数由主模型 + 人格/心情决定，不占私聊次数。
        setActivity('watch', '正在考虑刷会儿视频');
        const r = await this.watchSession();
        out.watch = r;
        actionOk = r.ok !== false || r.skipped === 'watch_daily_cap';
        if (r.ok) setActivity('watch', `刚刷了 ${Number(r.planned ?? 0)} 条`, String(r.why ?? '').slice(0, 30));
        if (r.ok) this.relieveDrive({ curiosity: 0.12, play: 0.04 });
      } else if (action === 'plan') {
        // 自省：只写目标池与能力缺口，不发消息、不调外部服务（行动权仍在主人手里）
        setActivity('plan', '正在想自己心里的事');
        const r = await this.selfPlan({
          drives: (drive ?? {}) as Record<string, number>,
          mood: String(decision.reason ?? ''),
          name: '',
          now,
        });
        out.plan = r;
        actionOk = r.ok !== false || String(r.skipped ?? '') === 'daily_cap';
        const nAdd = Number(r.added ?? 0);
        const nAdv = Number(r.advanced ?? 0);
        if (nAdd || nAdv) setActivity('plan', nAdd ? `心里记下 ${nAdd} 件想做的事` : '把一件想做的事往前推了一步', nAdv ? `推进 ${nAdv} 件` : '');
      } else if (action === 'organize') {
        setActivity('organize', '正在整理记忆');
        const r = await this.daytimeReview(personaId);
        out.review = r;
        // 「没有积压可整理」是没事可做，不是失败（不该触发短冷却反复重试）
        // review_cooldown 同理：6 小时冷却内的重复触发是策略结果，记成失败会一路把 failStreak 攒上去。
        const skip = String((r as { skipped?: unknown }).skipped ?? '');
        actionOk = !!r && (r.ok === true || skip === 'backlog_too_small' || skip === 'review_cooldown');
      } else if (action === 'talk') {
        setActivity('talk', '正在想找谁说话');
        const r = await this.proactiveTick(now);
        out.talk = r;
        // 被静默时段/上限/疲劳/评分不足拦下是「策略结果」，不是执行失败：
        // 这类不该触发短冷却反复重试；真正的发送失败才用短冷却，让下一次早点补上
        const skipped = String((r as { skipped?: unknown }).skipped ?? '');
        const policySkips = [
          'quiet_hours',
          'fatigue_silence',
          'daily_cap',
          'awaiting_reply',
          'auto_off',
          'switches_off',
          'impulse_below',
          'below_threshold',
          'creator_contacted_today',
          'no_person_card',
          'no_fresh_memory',
          'low_mood',
          'platform_disabled',
          'share_no_feed',
          'share_not_matching',
          'share_dice',
        ];
        actionOk = !!r && (r.ok !== false || policySkips.includes(skipped));
      } else if (action === 'comment') {
        setActivity('comment', '正在逛评论区');
        // 先发一条顶层视频评论（用户要看到“真的在视频下评论”），再处理自己视频的新评论。
        const r = await this.publicCommentTick();
        out.comment = r;
        const { runVideoCommentPass, runCommentReplyPass } = await import('./commentpilot.ts');
        try {
          // 每轮只回一条：先看自己视频有没有“上次查看后新出现”的评论；
          // 没有新评论时才去处理“别人回复了她的评论”这条链路，避免一轮连发两条。
          let rr = await runVideoCommentPass(this);
          if (!rr.ok && ['no_new_comments', 'no_candidate', 'reply_cooldown'].includes(String(rr.skipped ?? ''))) {
            rr = await runCommentReplyPass(this);
          }
          const reps: Array<Record<string, unknown>> = [rr as Record<string, unknown>];
          if (rr.ok) setActivity('comment', '刚回了评论区的新评论', String(rr.text ?? '').slice(0, 30));
          const benignSkips = ['no_replies', 'no_new_comments', 'no_own_videos', 'reply_auto_off', 'comment_off', 'platform_disabled', 'reply_daily_cap', 'reply_cooldown', 'reply_after_cap', 'reply_budget_spent', 'no_candidate'];
          if (!rr.ok) {
            const benign = benignSkips.includes(String(rr.skipped ?? ''));
            await this.store
              .audit({ at: Date.now(), type: 'idle', scope: 'comment-reply', detail: { ok: benign, pass: 1, skipped: rr.skipped, reason: rr.reason, max: rr.max, daily: rr.daily, dailyMax: rr.dailyMax } })
              .catch(() => undefined);
          }
          out.commentReply = reps[reps.length - 1] ?? {};
          out.commentReplies = reps;
        } catch (e) {
          await this.store
            .audit({ at: Date.now(), type: 'idle', scope: 'comment-reply', detail: { ok: false, reason: e instanceof Error ? e.message : String(e) } })
            .catch(() => undefined);
        }
        const skip = String(r.skipped ?? '');
        // 人机验证/验证冷却属于「等条件」，不是执行失败：不该触发短冷却反复重试
        const reasonHead = String((r as { reason?: string }).reason ?? '').split(':')[0].trim();
        // 验证态是「等主人过滑块/短信」，不是失败：白名单要认全 platform1web 归一化后的所有名字
        const VERIFY_SKIPS = ['captcha_cooldown', 'needs_verify', 'sms_verify_required', 'verify_required', 'needs_manual_verify'];
        actionOk = r.ok === true || ['quota_exhausted', 'cooldown', 'no_comments', 'sender_unavailable', 'comment_off', 'no_candidate', 'low_affinity', 'no_recent_video', 'no_history', 'own_video', 'auto_off', 'daily_cap'].concat(VERIFY_SKIPS).includes(skip) || VERIFY_SKIPS.includes(reasonHead);
        if (r.ok) setActivity('comment', '刚在评论区回了一条', String(r.text ?? '').slice(0, 30));
      } else if (action === 'express') {
        setActivity('express', '正在发动态');
        const r = await this.expressDynamic({ desire: desireInfo.desire });
        out.express = r;
        actionOk = !!r && r.ok === true;
        if (actionOk) {
          setActivity('express', '刚发了一条动态', String(r.text ?? '').slice(0, 30));
        } else {
          // 只有「真失败」才挂红牌：间隔不够/当天配额满这类软跳过不算失败，别拿 unknown 吓人
          // 睡眠闸/急停/纪念日属于政策拦截，也不是故障：不挂红牌、不进 failStreak。
          const soft = String((r as { skipped?: string })?.skipped ?? '');
          const attempts = (r as { attempts?: Array<{ reason?: string }> })?.attempts ?? [];
          const lastReason = String(attempts[attempts.length - 1]?.reason ?? '');
          const policyBlocked = ['sleeping', 'kill_switch_on', 'publish_disabled_by_env', 'solemn_day'].some((k) => lastReason.startsWith(k));
          if (policyBlocked) actionOk = true;
          const why = (r as { reason?: string; error?: string })?.reason ?? (r as { error?: string })?.error ?? '';
          if (!soft && !policyBlocked && why) this.noteError('平台1发布失败', String(why));
          else if (!soft && !policyBlocked) {
            if (lastReason) this.noteError('平台1发布失败', lastReason);
          }
        }
      } else {
        // 发呆不再是空转：用主模型顺着随机记忆想一句（模型离线就如实显示，不造假）
        setActivity('idle', '发呆');
        const think = await this.idleThink().catch((e) => ({ ok: false, skipped: 'error', reason: e instanceof Error ? e.message : String(e) }));
        out.idle = true;
        out.think = think;
        if (think.ok && think.thought) setActivity('idle', '在想事', think.thought);
        else if (String(think.skipped) === 'model_offline') setActivity('idle', '发呆', '模型不在线，先安静待着');
      }
    } catch (e) {
      actionOk = false;
      out.error = e instanceof Error ? e.message : String(e);
      if (action === 'express') this.noteError('平台1发布失败', String(out.error));
    }
    // 视频保底失败（返回 false 或直接抛异常）都要把 guard 作废：否则当天永远不会再补视频。
    if (action === 'video' && !actionOk && dailyGuardFile) {
      try { fsWrite(dailyGuardFile, JSON.stringify({ day: '', attemptedAt: 0 }), 'utf8'); } catch { /* ignore */ }
    }

    st.lastAt = now;
    st.lastChoice = action;
    st.cooldowns = { ...(st.cooldowns ?? {}) };
    st.fails = { ...(st.fails ?? {}) };
    // 连续失败次数（本次之前）：临时故障要快速重试，持续故障要退避，别把日志和本地接口刷爆
    const prevFails = Number(st.fails[action] ?? 0);
    // 物理冷却：成功 → 长区间（同类动作别刷屏）；失败 → 短区间起步，连续失败指数退避（上限 120min）。
    // 区间随机取值 + 连败退避，都不是按天写死的打卡上限。
    let cdMin: number;
    if (actionOk) {
      delete st.fails[action];
      const okRange = IDLE_COOLDOWN_OK_MIN[action] ?? [15, 120];
      cdMin = okRange[0] + Math.floor(Math.random() * (okRange[1] - okRange[0] + 1));
    } else {
      st.fails[action] = prevFails + 1;
      const baseFail = IDLE_COOLDOWN_FAIL_MIN[0] + Math.floor(Math.random() * (IDLE_COOLDOWN_FAIL_MIN[1] - IDLE_COOLDOWN_FAIL_MIN[0] + 1));
      // 2026-11-21：以前退避上限 120 分钟、底数 1.8，failStreak 攒到 11 时一天基本只剩一次机会，
      // 白天看着像「她今天不发了」。现在上限压到 60 分钟、底数 1.5：持续故障仍然不会刷屏，
      // 但一次修好之后当天还有机会证明自己（平台1发布那条就是被这个冷却卡了整天）。
      cdMin = Math.min(60, Math.round(baseFail * Math.pow(1.5, prevFails)));
    }
    st.cooldowns[action] = Date.now() + cdMin * 60_000;
    out.cooldownMin = cdMin;
    out.actionOk = actionOk;
    out.failStreak = actionOk ? 0 : prevFails + 1;
    st.counts = { ...(st.counts ?? {}) };
    st.counts[action] = (st.counts[action] ?? 0) + 1;
    if (action === 'organize') st.lastReviewAt = now;
    // 失败时把下一次自检提前（首败 7 分钟、再失败翻倍）：一次失败不该把整段白天拖成空白
    // 随机唤醒间隔可由设置收紧（idle.minDelayMin / idle.maxDelayMin）；默认值保持原来的 8–30 分钟量级
    const rawDelay = nextIdleDelay((action === 'draw' ? 'express' : action) as never, drive);
    const minD = Math.max(1, Number(v['idle.minDelayMin'] ?? 8)) * 60_000;
    const maxD = Math.max(minD + 60_000, Number(v['idle.maxDelayMin'] ?? 30) * 60_000);
    const baseDelay = Math.max(minD, Math.min(maxD, rawDelay));
    const failCap = IDLE_FAIL_NEXT_MAX_MS * 2 ** Math.min(prevFails, 2);
    st.nextAt = Date.now() + (actionOk ? baseDelay : Math.min(baseDelay, failCap));
    out.nextDelayMin = Math.round((st.nextAt - Date.now()) / 60_000);
    try {
      fsWrite(file, JSON.stringify(st, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
    this.lastIdleAt = now;
    await this.store.audit({ at: now, type: 'idle', scope: 'engine', detail: { ...out, nextAt: st.nextAt } }).catch(() => undefined);
    return { ...out, nextAt: st.nextAt };
  }

  idleStatus(): { lastAt: number; state: typeof this.idleState; nextAt: number } {
    let nextAt = 0;
    try {
      nextAt = Number((JSON.parse(fsRead(join(this.store.runtimeDir, 'idle-state.json'), 'utf8')) as { nextAt?: number }).nextAt ?? 0);
    } catch {
      nextAt = 0;
    }
    return { lastAt: this.lastIdleAt, state: this.idleState, nextAt };
  }

  /**
   * 真的「发呆」：不是摆一个状态字，而是从记忆里随机捞起点什么，顺着想一句。
   * 以前 idle 分支什么都不做，大屏上的「发呆时又想起：…」是 dashboard 拿最近一条记忆拼的，
   * 看起来在思考，实际没有任何模型调用、也不产生新记忆。
   * 现在：加权随机取 3 条（近的/情绪强的更容易冒出来，偶尔故意挑很久没想起的）→ 主模型写一句 →
   * 落一条 kind='thought' 的记忆（半衰期 3 天）+ 内容脉冲，后续主动消息/视频能用到。
   * 模型不在线就如实显示、不编造、不写假记忆。
   */
  async idleThink(opts: { force?: boolean } = {}): Promise<{ ok: boolean; thought?: string; skipped?: string; reason?: string }> {
    const v = await this.v();
    if (v['agency.idleThinkEnabled'] === false) return { ok: false, skipped: 'disabled' };
    const now = Date.now();
    const stateFile = join(this.store.runtimeDir, 'idle-think.json');
    let state: { lastAt?: number; day?: string; count?: number; recent?: string[] } = {};
    try {
      state = JSON.parse(fsRead(stateFile, 'utf8')) as typeof state;
    } catch {
      state = {};
    }
    const day = new Date(now).toISOString().slice(0, 10);
    const count = state.day === day ? Number(state.count ?? 0) : 0;
    const minGap = Math.max(5, Number(v['agency.idleThinkMinGapMin'] ?? 20)) * 60_000;
    const dailyMax = Math.max(1, Number(v['agency.idleThinkDailyMax'] ?? 30));
    if (!opts.force && Number(state.lastAt ?? 0) && now - Number(state.lastAt) < minGap) return { ok: false, skipped: 'cooldown' };
    if (count >= dailyMax) return { ok: false, skipped: 'daily_cap' };

    const all = await this.store.scanAllMemory().catch(() => [] as MemoryItem[]);
    const recentTexts = new Set(state.recent ?? []);
    const pool = all.filter(
      (m) =>
        !m.cold &&
        !m.superseded_by &&
        m.kind !== 'media' &&
        String(m.text ?? '').trim().length >= 6 &&
        !recentTexts.has(String(m.text).slice(0, 60)),
    );
    if (!pool.length) return { ok: false, skipped: 'no_memory' };
    const weightOf = (m: MemoryItem): number => {
      const ageDays = Math.max(0, now - Number(m.mention_time ?? now)) / 86_400_000;
      const fresh = Math.exp(-ageDays / 10);
      const e = m.emotion as unknown as { arousal?: number } | undefined;
      const emo = e && typeof e === 'object' ? Math.min(1, Number(e.arousal ?? 0)) : 0;
      // 25% 的概率专门翻旧账：越久没想起越容易被翻出来，避免「发呆=最近一条」
      const oldPick = Math.random() < 0.25 ? 2.5 : 1;
      return Math.max(0.05, 0.4 + fresh * 2 + emo * 3) * oldPick;
    };
    const picks: MemoryItem[] = [];
    const bag = [...pool];
    while (picks.length < 3 && bag.length) {
      const total = bag.reduce((s, m) => s + weightOf(m), 0);
      let r = Math.random() * total;
      let idx = 0;
      for (; idx < bag.length; idx++) {
        r -= weightOf(bag[idx]);
        if (r <= 0) break;
      }
      picks.push(...bag.splice(Math.min(idx, bag.length - 1), 1));
    }
    const kernel = await this.persona.load();
    const pad = this.agencyState().pad;
    const cfg = await this.providerCfg(v);
    const sys = `你是「${kernel.name || '她'}」。${kernel.speech ?? ''}\n你现在一个人待着，没有任务、没有人找你。不要汇报、不要总结、不要写日记体，不要用标签或表情包。`;
    const user =
      `此刻心情：${moodWords(Number(pad.p), Number(pad.a))}。\n` +
      `脑子里突然冒出这几件事（都是你自己记着的，不是别人塞给你的）：\n` +
      picks.map((m, i) => `${i + 1}. ${String(m.text).slice(0, 90)}`).join('\n') +
      `\n顺着它们，你此刻真实在想什么？只写一句（15–45 字），第一人称；允许跳跃、允许没头没尾、允许自问自答；不要解释为什么想起，不要写「我想起了」这种套话。`;
    let text = '';
    try {
      const r = await chat(
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        { ...cfg, maxTokens: 220, timeoutMs: 120_000 },
        { deepThink: false },
      );
      if (r.offline) return { ok: false, skipped: 'model_offline' };
      text = String(r.text ?? '')
        .replace(/^["'“”\s]+|["'“”\s]+$/g, '')
        .trim()
        .slice(0, 120);
    } catch (e) {
      return { ok: false, skipped: 'model_error', reason: e instanceof Error ? e.message : String(e) };
    }
    if (!text) return { ok: false, skipped: 'model_empty' };
    this.thought = { at: now, text, kind: 'idle' };
    this.idleState = { kind: 'idle', label: '在想事', at: now, detail: text };
    try {
      const thinkTags = await this.modelTags(`[想起] ${text}`, ['想法', '发呆']);
      await this.store.addMemory({
        text: `[想起] ${text}`,
        tags: thinkTags,
        kind: 'thought',
        scope_type: 'owner',
        scope_id: 'main',
        visibility: 'owner_only',
        subject_id: null,
        subject_name: null,
        persona_id: (await this.currentPersonaId()) || null,
        source_refs: picks.map((m) => m.id).slice(0, 3),
        mention_time: now,
        event_time: null,
        valid_range: null,
        w0: 1.1,
        load_bearing: 0.8,
        half_life_days: 3,
        decay_class: 'thought',
        flash: false,
        emotion: this.emotion.fast as never,
        location: false,
        evidence_count: 1,
        recall_count: 0,
      } as never);
    } catch {
      /* 写不进去也不影响这次思考 */
    }
    try {
      const mod = await import('./outreach.ts');
      mod.appendActivePulse(this.store.runtimeDir, { kind: 'think', title: '发呆时想到', text: text.slice(0, 80) });
    } catch {
      /* ignore */
    }
    const recent = [String(picks[0]?.text ?? '').slice(0, 60), ...(state.recent ?? [])].filter(Boolean).slice(0, 20);
    try {
      fsWrite(stateFile, JSON.stringify({ lastAt: now, day, count: count + 1, recent }), 'utf8');
    } catch {
      /* ignore */
    }
    await this.store.audit({ at: now, type: 'idle', scope: 'think', detail: { ok: true, thought: text, from: picks.map((m) => m.id) } }).catch(() => undefined);
    return { ok: true, thought: text };
  }

  /** 刷视频：平台2/平台1真实推荐流 → 当前人格写第一人称观后感 → 写记忆 */
  /** 空闲时去别人平台1视频下发一条友善短评（不毒舌、不刷量，日上限/冷却硬控）。 */
  async publicCommentTick(): Promise<Record<string, unknown>> {
    const v = await this.v();
    if (v['platform1.commentAuto'] !== true) return { ok: false, skipped: 'auto_off' };
    const histFile = join(this.store.runtimeDir, 'watch-history.json');
    let hist: Array<{ at?: number; work?: { itemId?: string; title?: string; authorName?: string } }> = [];
    try { hist = JSON.parse(fsRead(histFile, 'utf8')) as typeof hist; } catch { return { ok: false, skipped: 'no_history' }; }
    const picks = hist.filter((x) => x.work?.itemId && Number(x.at ?? 0) > Date.now() - 48 * 3600_000);
    const kernel = await this.persona.load().catch(() => ({}) as Record<string, unknown>);
    const interestWords = [...(Array.isArray(kernel.interests) ? kernel.interests : []), ...(Array.isArray(kernel.stickerPreference) ? kernel.stickerPreference : [])]
      .map((x) => String(x)).filter((x) => x.length >= 2);
    // 不再只挑标题带某个固定关键词的那条：按人格兴趣给最近看过的视频打分，其余随机（探索）。
    const rankedPicks = picks.map((x) => {
      const hay = (String(x.work?.title ?? '') + ' ' + String(x.work?.authorName ?? '')).toLowerCase();
      const hits = interestWords.filter((k) => hay.includes(k.toLowerCase())).length;
      return { x, hits };
    }).sort((a, b) => b.hits - a.hits || Math.random() - 0.5);
    const pick = rankedPicks[0]?.x ?? picks[picks.length - 1];
    // 没有平台1刷视频记录时不能就此放弃：watch-history 里可能全是 平台2（实测 40 条全是 itemId），
    // 那样这里恒返回 no_recent_video，视频评论就永远不发。现场去推荐页抓一条再评。
    let target: { itemId?: string; title?: string; authorName?: string } | undefined = pick?.work;
    if (!target?.itemId) {
      try {
        const { browsePlatform1Current } = await import('./platform1web.ts');
        const b = await browsePlatform1Current(this, { headless: true, prefer: interestWords.slice(0, 8) });
        if (b.ok && b.work) {
          target = { itemId: b.work.itemId, title: b.work.title, authorName: b.work.authorName };
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'platform1-comment', detail: { ok: true, action: 'fresh_pick', awemeId: target.itemId, title: target.title } }).catch(() => undefined);
        } else {
          const why = String(b.reason ?? '');
          // 需要人工过滑块/短信验证时，以前只写审计；现在挂到「此刻」告诉主人要做什么
          if (/needs_verify|captcha|verify|滑块|验证/.test(why)) this.noteError('平台1需要人工验证', why);
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'platform1-comment', detail: { ok: false, action: 'fresh_pick', reason: b.reason } }).catch(() => undefined);
        }
      } catch { /* 走下面的 no_recent_video */ }
    }
    if (!target?.itemId) return { ok: false, skipped: 'no_recent_video' };
    const { loadCreatorSync } = await import('./creator.ts');
    const creator = loadCreatorSync(this) as { platform1?: { name?: string } } | null;
    const creatorName = String(creator?.platform1?.name ?? '').trim();
    if (target.authorName && creatorName && String(target.authorName).includes(creatorName)) return { ok: false, skipped: 'own_video' };
    // 人格化选择：越贴合她自己的兴趣越容易开口；普通视频也保留基础概率，不再只围着固定关键词转。
    const hay = (String(target.title ?? '') + ' ' + String(target.authorName ?? '')).toLowerCase();
    const match = interestWords.filter((k) => hay.includes(k.toLowerCase())).length;
    let affinity = 0.45 + Math.min(3, match) * 0.12;
    try {
      const ag = await readAgencyContext(this);
      affinity += (ag.persona.playfulness - 0.5) * 0.12;
      affinity += (Number(ag.pad.p ?? 0) > 0 ? 0.04 : -0.02);
      affinity -= Number(ag.drive.rest ?? 0.5) * 0.06;
    } catch { /* 无决策层就用基础概率 */ }
    affinity = Math.max(0.25, Math.min(0.95, affinity));
    if (match === 0 && Math.random() > affinity) return { ok: false, skipped: 'low_affinity', affinity, match };
    const rateFile = join(this.store.runtimeDir, 'platform1-public-comments.json');
    let rate: { at?: number[] } = {};
    try { rate = JSON.parse(fsRead(rateFile, 'utf8')) as typeof rate; } catch { rate = {}; }
    const now = Date.now();
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const today = (rate.at ?? []).filter((t) => Number(t) >= dayStart.getTime());
    const dailyMax = Math.max(1, Math.min(50, Number(v['platform1.commentDailyMax'] ?? 5)));
    if (today.length >= dailyMax) return { ok: false, skipped: 'daily_cap', count: today.length, dailyMax };
    const cooldownMin = Math.max(0, Math.min(240, Number(v['platform1.commentCooldownMin'] ?? 30)));
    if (cooldownMin > 0 && today.some((t) => now - Number(t) < cooldownMin * 60_000)) return { ok: false, skipped: 'cooldown', cooldownMin };
    const cfg = await this.providerCfg(v);
    const r = await chat(
      [
        { role: 'system', content: `你是${kernel.name || '这个账号的主人'}，在平台1评论区给陌生人的视频留一句友善、具体、像真人随口说的话。要求：不毒舌、不阴阳、不教育人、不提AI/模型/记忆、不@人、不带链接；只输出一句，8–36字。` },
        { role: 'user', content: `视频标题：${String(target.title ?? '').slice(0, 80)}\n作者：${String(target.authorName ?? '')}` },
      ],
      { ...cfg, maxTokens: 100, timeoutMs: Math.min(cfg.timeoutMs, 30_000) },
      { temperature: 0.85 },
    );
    let text = String(r.text ?? '').replace(/^["“']|["”']$/g, '').trim();
    if (!text || /脑子|卡了一下|等我|你先说|AI|模型|系统|记忆/.test(text) || text.length < 4) {
      text = `这条拍得挺用心的，「${String(target.title ?? '').slice(0, 20)}」这段我看了两遍。`;
    }
    text = text.slice(0, 60);
    const { postPlatform1Comment } = await import('./platform1web.ts');
    const posted = await postPlatform1Comment(this, { awemeId: String(target.itemId), text, headless: v['conn.platform1.commentVisible'] === false });
    if (posted.ok) {
      rate.at = [...today, now];
      fsWrite(rateFile, JSON.stringify(rate), 'utf8');
      await this.store.audit({ at: now, type: 'idle', scope: 'platform1-comment', detail: { ok: true, awemeId: target.itemId, title: target.title, text, cid: posted.cid } }).catch(() => undefined);
    }
    return { ok: posted.ok, text, cid: posted.cid, reason: posted.reason, awemeId: target.itemId };
  }

  /** 空闲时由主模型 + 人格/心情决定这条内容做视频还是图片；模型不可用才回退概率。 */
  async decideMedia(v: Record<string, unknown>, decision: Record<string, unknown>, drive: Record<string, number>, emo: { p?: number; a?: number; d?: number }): Promise<'video' | 'image' | 'skip'> {
    const rate = Math.max(0, Math.min(1, Number(v['comfy.autonomousVideoRate'] ?? 0.18)));
    try {
      const kernel = await this.persona.load();
      const cfg = await this.providerCfg(v);
      const r = await chat(
        [
          {
            role: 'system',
            content: '你是当前人格，正在空闲时决定发点什么。结合人格、心情、玩心和内容冲动，判断这次更适合发一段自己生成的视频，还是发一张图，或者先不折腾。只输出 JSON：{"media":"video|image|skip","reason":"一句短原因"}。不要每次都硬发视频；想动起来、内容适合动的时候选 video，静态画面选 image，没兴致选 skip。',
          },
          {
            role: 'user',
            content: `人格：${kernel.name || '当前人格'}；性格：${(kernel.traits ?? []).slice(0, 4).join('、')}；PAD：${Number(emo.p ?? 0).toFixed(2)}/${Number(emo.a ?? 0).toFixed(2)}/${Number(emo.d ?? 0).toFixed(2)}；玩心：${Number(drive.play ?? 0.5).toFixed(2)}；社交：${Number(drive.social ?? 0.5).toFixed(2)}；当前倾向：${String(decision.choice ?? 'idle')}。`,
          },
        ],
        { ...cfg, maxTokens: 80, timeoutMs: Math.min(cfg.timeoutMs, 15_000) },
        { temperature: 0.85, priority: 2 },
      );
      const m = String(r.text ?? '').match(/\{[\s\S]*\}/);
      if (m) {
        const j = JSON.parse(m[0]) as { media?: string };
        const media = String(j.media ?? '').toLowerCase();
        if (media === 'video' || media === 'image' || media === 'skip') return media;
      }
    } catch { /* 模型不可用回退概率 */ }
    return Math.random() < rate ? 'video' : 'skip';
  }

  /** 一次“刷会儿手机”：由主模型结合人格/心情决定看几条（1..上限），逐条真实播放；不占私聊次数。 */
  async watchSession(): Promise<Record<string, unknown>> {
    const v = await this.v();
    if (v['platform1.autoWatch'] === false) return { ok: false, skipped: 'watch_disabled' };
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    let today = 0;
    try {
      const rows = fsRead(join(this.store.runtimeDir, 'active-pulse.jsonl'), 'utf8').split('\n').filter(Boolean);
      for (const line of rows) {
        try {
          const r = JSON.parse(line) as { at?: number; kind?: string };
          if (r.kind === 'watch' && Number(r.at ?? 0) >= dayStart.getTime()) today++;
        } catch { /* ignore */ }
      }
    } catch { /* 没记录按 0 */ }
    const cap = Math.max(0, Math.min(200, Number(v['proactive.watchDailyCap'] ?? 50)));
    const remaining = Math.max(0, cap - today);
    if (!remaining) return { ok: false, skipped: 'watch_daily_cap', today, cap };
    const sessionMax = Math.max(1, Math.min(remaining, Number(v['proactive.watchSessionMax'] ?? 20)));
    const ctx = await readAgencyContext(this).catch(() => null);
    let videos = Math.max(1, Math.min(3, Math.round(1 + Number(ctx?.drive.play ?? 0.5) * 2)));
    let why = '按当前玩心先看几条';
    try {
      const kernel = await this.persona.load();
      const cfg = await this.providerCfg(v);
      const r = await chat(
        [
          {
            role: 'system',
            content: '你现在有空，想刷会儿手机。根据人格、心情和玩心自己决定这次看几条视频：可以只看 1 条，也可以连着看很多条。只输出 JSON：{"videos":数字,"reason":"一句短原因"}；不要解释、不要超过上限。',
          },
          {
            role: 'user',
            content: `人格：${kernel.name || '当前人格'}；性格：${(kernel.traits ?? []).slice(0, 4).join('、')}；心情：PAD ${Number(ctx?.pad.p ?? 0).toFixed(2)}/${Number(ctx?.pad.a ?? 0).toFixed(2)}/${Number(ctx?.pad.d ?? 0).toFixed(2)}；玩心驱力：${Number(ctx?.drive.play ?? 0).toFixed(2)}；今天已看：${today} 条；今天上限：${cap}；这次最多：${sessionMax} 条。`,
          },
        ],
        { ...cfg, maxTokens: 80, timeoutMs: Math.min(cfg.timeoutMs, 15_000) },
        { temperature: 0.8, priority: 2 },
      );
      const m = String(r.text ?? '').match(/\{[\s\S]*\}/);
      if (m) {
        const j = JSON.parse(m[0]) as { videos?: number; reason?: string };
        videos = Math.max(1, Math.min(sessionMax, Math.round(Number(j.videos ?? videos))));
        why = String(j.reason ?? why).slice(0, 80);
      }
    } catch { /* 模型不可用按人格/驱力兜底 */ }
    videos = Math.max(1, Math.min(sessionMax, videos));
    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < videos; i++) {
      const dyProb = Math.max(0, Math.min(1, Number(v['proactive.platform1WatchProb'] ?? 0.8)));
      const prefer: 'platform2' | 'platform1' = v['proactive.app.platform1'] === true && v['conn.platform1.enabled'] !== false && Math.random() < dyProb ? 'platform1' : 'platform2';
      const r = await this.watchRandomVideo(prefer).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) } as Record<string, unknown>));
      results.push({ platform: String((r as { platform?: unknown }).platform ?? prefer), ok: r.ok !== false, title: r.video && (r.video as { title?: string }).title, skipped: r.skipped, error: r.error });
      if (r.ok === false && !results.some((x) => x.ok)) break;
      if (i < videos - 1) await new Promise((res) => setTimeout(res, 1200));
    }
    const ok = results.some((x) => x.ok);
    await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok, session: true, planned: videos, today, cap, why, results } }).catch(() => undefined);
    return { ok, planned: videos, todayBefore: today, cap, why, results, skipped: ok ? undefined : 'all_failed' };
  }

  async watchRandomVideo(prefer: 'platform2' | 'platform1' = 'platform2'): Promise<Record<string, unknown>> {
    const v = await this.v();
    const { fetchVideoMaterials, fetchPlatform1Materials, reflectionPrompt } = await import('./watch.ts');
    // 刷视频历史：避免反复刷同一条（旧实现每次取接口第一条 → 观后感/发文高度重复）
    const watchHistoryFile = join(this.store.runtimeDir, 'watch-history.json');
    let watched: Array<{ itemId: string; title: string; at: number }> = [];
    try {
      const raw = JSON.parse(fsRead(watchHistoryFile, 'utf8')) as Array<{ itemId: string; title: string; at: number }>;
      watched = Array.isArray(raw) ? raw.filter((x) => x && x.itemId) : [];
    } catch {
      watched = [];
    }
    const avoid = watched.slice(-12).map((x) => String(x.itemId));
    const interestKernel = await this.persona.load().catch(() => ({}) as Record<string, unknown>);
    const watchInterests = [...(Array.isArray(interestKernel.interests) ? interestKernel.interests : []), ...(Array.isArray(interestKernel.stickerPreference) ? interestKernel.stickerPreference : [])].map((x) => String(x));
    let got: { ok: boolean; materials?: Awaited<ReturnType<typeof fetchVideoMaterials>>['materials']; error?: string } = { ok: false };
    let platform: 'platform2' | 'platform1' = prefer;
    let dyWebReason = '';
    if (prefer === 'platform1') {
      const dy = await fetchPlatform1Materials(String(v['conn.platform1.apiUrl'] ?? ''));
      if (dy.ok && dy.materials) {
        got = dy;
        platform = 'platform1';
      }
    }
    // 本地 平台1 接口没开时，用网页推荐页读“当前这一条”的真实 id/title/author
    if (!got.ok && prefer === 'platform1') {
      try {
        const { browsePlatform1Current } = await import('./platform1web.ts');
        // 选片关键词来自人格兴趣，不再硬编码某个固定关键词；留 35% 完全不带的探索时间。
        let watchPrefs: string[] = [];
        if (Math.random() >= 0.35) {
          try {
            const k = await this.persona.load();
            // 2026-11-29：她的偏好里要包含「同伴/同 IP」关键词（设置里配，不写死昵称），
            // 这样推荐流里刷到别的同类角色的概率更高；仍保留 35% 纯探索。
            const kin = String(v['platform1.kinKeywords'] ?? '')
              .split(/[,，、;；\s]+/)
              .map((x) => x.trim())
              .filter((x) => x.length >= 2);
            watchPrefs = [...kin, ...(Array.isArray(k.interests) ? k.interests : []), ...(Array.isArray(k.stickerPreference) ? k.stickerPreference : [])]
              .map((x) => String(x)).filter((x) => x.length >= 2).slice(0, 10);
          } catch {
            watchPrefs = [];
          }
        }
        let b = await browsePlatform1Current(this, { headless: true, prefer: watchPrefs });
        if (!b.ok && /^needs_(verify|manual)/.test(String(b.reason ?? ''))) {
          // 只有主人明确要「看得见她刷视频」时才自动开可见窗口。
          // 2026-12-06：自主刷视频在风控/验证时每次都弹一个网页版平台1，用户看到的就是
          // 窗口反复弹、又被别的无头任务按模式切换收掉。默认 watchVisible=false 就只用无头，
          // 失败如实记审计，等人工在控制台处理，绝不再自动弹窗刷屏。
          const watchVisible = v['conn.platform1.watchVisible'] === true;
          if (!watchVisible) {
            await this.store
              .audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: false, web_fallback: `visible_skipped: ${String(b.reason ?? '')}` } })
              .catch(() => undefined);
          } else {
            try {
              b = await browsePlatform1Current(this, { headless: false, prefer: watchPrefs });
            } catch {
              /* 保持无头失败原因 */
            }
          }
        }
        if (b.ok && b.work) {
          const w = b.work;
          got = {
            ok: true,
            materials: {
              itemId: 'platform1:' + w.itemId,
              aid: 0,
              cid: 0,
              title: w.title,
              owner: w.authorName,
              tname: '平台1推荐',
              desc: w.title,
              url: w.url ?? `https://example.invalid/video/${w.itemId}`,
              comments: [],
              danmaku: [],
              subtitle: null,
              sources: ['平台1网页推荐'],
              missing: ['画面未做视觉解析', '评论/字幕接口未接入', '弹幕不适用'],
              fetchedAt: Date.now(),
              work: { itemId: w.itemId, title: w.title, authorName: w.authorName, coverUrl: w.coverUrl },
            } as never,
          };
          platform = 'platform1';
        } else {
          dyWebReason = String(b.reason ?? '');
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: false, web_fallback: b.reason } }).catch(() => undefined);
        }
      } catch {
        /* 网页兜底失败就走 平台2 */
      }
    }
    // 2026-12-04 用户口径：刷视频就刷平台1，平台1失败不要偷偷用 平台2顶替。
    // 只有调用方明确 prefer='platform2' 时才走 平台2；prefer='platform1' 失败就如实返回失败。
    if (!got.ok && prefer !== 'platform1') {
      // 推荐流偶发失败（限流/超时）不该直接作废一次 tick：隔 0.8s 再试一次
      for (let attempt = 0; attempt < 2 && !got.ok; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 800));
        const platform2 = await fetchVideoMaterials({ avoid, interests: watchInterests });
        got = platform2;
        platform = 'platform2';
      }
    }
    if (!got.ok || !got.materials) {
      const err = got.error ?? dyWebReason ?? 'materials_failed';
      await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: false, error: err, prefer } }).catch(() => undefined);
      return { ok: false, error: err, platform };
    }
    const m = got.materials;
    this.lastScrubAt = Date.now();
    this.idleState = { kind: 'watch', label: platform === 'platform1' ? '正在刷平台1' : '正在刷平台2', at: Date.now(), detail: `《${m.title}》` };
    // 真正打开网页播放一会儿；不是只读标题。失败不影响观后感，记录原因即可。
    // conn.platform1.watchVisible 现在只决定「窗口看不看得见」：false = 无头打开（照样播、照样计时，但不在桌面上弹窗）。
    if (platform === 'platform1' && m.work?.itemId) {
      const wantVisible = v['conn.platform1.watchVisible'] !== false;
      try {
        const { watchPlatform1VideoVisible } = await import('./platform1web.ts');
        const wr = await watchPlatform1VideoVisible(this, String(m.work.itemId), Number(v['conn.platform1.watchSeconds'] ?? 15), { headless: !wantVisible });
        if (wr.ok) {
          // 以视频页实际标题/作者为准，推荐流标题有时只是卡片摘要。
          if (wr.title) (m as { title: string }).title = wr.title;
          if (wr.author) (m as { owner: string }).owner = wr.author;
          if (wr.desc) (m as { desc: string }).desc = wr.desc;
          (m as { sources?: string[] }).sources = [...(m.sources ?? []), `页面实播 ${wr.playedSeconds ?? 0}s`];
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: true, action: wantVisible ? 'visible_watch' : 'headless_watch', video: String(m.work.itemId), playedSeconds: wr.playedSeconds, duration: wr.duration } }).catch(() => undefined);
        } else if (String(wr.reason ?? '') === 'platform_not_available') {
          // 社区版：内核不自带播放器。连接器给了内容但没有播放能力时，不算整次刷视频失败，
          // 照常写观后感，只是如实标注「未实播、时长未知」。
          (m as { sources?: string[] }).sources = [...(m.sources ?? []), '连接器提供内容（未实播）'];
          (m as { missing?: string[] }).missing = [...((m as { missing?: string[] }).missing ?? []), '未实际播放，时长未知'];
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: true, action: 'connector_feed', note: 'playback_unavailable' } }).catch(() => undefined);
        } else {
          await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: false, action: wantVisible ? 'visible_watch' : 'headless_watch', reason: wr.reason, video: String(m.work.itemId) } }).catch(() => undefined);
          // 视频页没真正播起来就不写观后感、不记“刷过”：否则就是拿标题假装看过。
          return { ok: false, platform: 'platform1', error: `platform1_playback_failed:${String(wr.reason ?? 'unknown')}` };
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        await this.store.audit({ at: Date.now(), type: 'idle', scope: 'watch', detail: { ok: false, action: wantVisible ? 'visible_watch' : 'headless_watch', reason } }).catch(() => undefined);
        return { ok: false, platform: 'platform1', error: `platform1_playback_error:${reason}` };
      }
    }
    const kernel = await this.persona.load();
    const personaId = await this.currentPersonaId();
    const cfg = await this.providerCfg(v);
    // 观后感也带当下状态：同一支视频，心情不同应该看出不一样的反应（旧实现完全不带 PAD）
    const stWatch = this.agencyState();
    // 把“她现在真有什么”一起给观后感模型：看到新工具先对照能力表，
    // 已经有的就想着怎么用，别又冒出一句“想装个语音模块”（旧目标里的坑）。
    let watchCaps: ReturnType<typeof probeCapabilities> = [];
    let capabilityLine = '';
    try {
      watchCaps = probeCapabilities(v as never, {});
      const ok = watchCaps.filter((c) => c.ok).map((c) => c.label);
      const miss = watchCaps.filter((c) => !c.ok).map((c) => c.label);
      capabilityLine = `有：${ok.join('、') || '（无）'}${miss.length ? `；暂时缺：${miss.join('、')}` : ''}`;
    } catch { /* 能力表拿不到就不提 */ }
    const prompt = reflectionPrompt(m, {
      name: kernel.name,
      speech: kernel.speech,
      traits: kernel.traits,
      interests: kernel.interests,
      mood: moodWords(stWatch.pad.p, stWatch.pad.a),
      capabilityLine,
    });
    const system = prompt.system;
    // 模型这一环可能返空 / 超时 / offline：不许让整次「刷视频」作废，
    // 用素材里已有的词做规则兜底观后感（只引用标题/UP主/分区/评论/弹幕，不编造内容）
    let reflection = '';
    let modelError = '';
    try {
      const r = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: prompt.user },
        ],
        { ...cfg, maxTokens: Math.max(1600, cfg.maxTokens), timeoutMs: Math.max(180_000, cfg.timeoutMs) },
        { deepThink: false },
      );
      reflection = String(r.text ?? '').trim();
      // offline 时 provider 会返回一句兜底的离线文案（非空），那不算真观后感，必须走规则兜底
      if (r.offline) {
        modelError = 'model_offline';
        reflection = '';
      } else if (!reflection) {
        modelError = 'model_empty';
      }
    } catch (e) {
      modelError = `model_error:${e instanceof Error ? e.message : String(e)}`.slice(0, 120);
    }
    const fallback = !!modelError;
    if (fallback) reflection = fallbackReflection(m, platform);
    // 从观后感里拆出「真学到的一个具体东西」：有就单独记一笔，不混进公开文案里冒充感悟。
    // 只在材料明确提到做法/工具/插件时才会出现；没有这一行就什么都不做。
    let learned: string | null = null;
    {
      const hit = /(?:^|\n)\s*学到[:：]\s*([^\n]{2,80})/.exec(reflection);
      if (hit) {
        learned = hit[1].replace(/\s+/g, ' ').trim().slice(0, 60);
        reflection = reflection.replace(hit[0], '').trim() || reflection.replace(/学到[:：].*/, '').trim();
      }
    }
    // 「想法/疑问/想要」：看到视频后自己冒出来的念头。只存成她自己的近况素材，
    // 不自动变成“请人安装”的目标——先让她带着“我有什么”去判断能不能自己做。
    let ideaKind = '';
    let idea = '';
    {
      const hit = /(?:^|\n)\s*(想法|疑问|想要)[:：]\s*([^\n]{2,90})/.exec(reflection);
      if (hit) {
        ideaKind = hit[1];
        idea = hit[2].replace(/\s+/g, ' ').trim().slice(0, 80);
        reflection = reflection.replace(hit[0], '').trim() || reflection.replace(/(想法|疑问|想要)[:：].*/, '').trim();
      }
      // 模型偶尔仍会写「想要：装语音模块」——如果这项能力她本来就有，改写成“已有、直接用”，
      // 不让这条错误认知再写进记忆里反复强化。
      if (ideaKind === '想要' && idea) {
        const owned = (watchCaps ?? []).find((c) => c.ok && (
          idea.includes(String(c.label)) || (String(c.key).length >= 3 && idea.includes(String(c.key)))
        ));
        if (owned) {
          ideaKind = '想法';
          idea = `我已经有${owned.label}了，不用再装，直接用它试试`;
        }
      }
    }
    if (learned && !fallback) {
      try {
        await this.store.addMemory({
          text: `[学到] 从《${String(m.title ?? '').slice(0, 30)}》学到：${learned}`,
          kind: 'event',
          scope_type: 'owner',
          scope_id: 'main',
          visibility: 'owner_only',
          subject_id: null,
          subject_name: null,
          persona_id: personaId || null,
          source_refs: [m.url || `https://example.invalid/video/${m.itemId}`],
          mention_time: Date.now(),
          event_time: [Date.now(), Date.now()],
          valid_range: null,
          w0: 0.75,
          load_bearing: 0.2,
          half_life_days: 20,
          decay_class: 'learn',
          flash: false,
          emotion: this.emotion.fast as never,
          location: false,
          evidence_count: 1,
          recall_count: 0,
        });
      } catch { /* 学习记忆写失败不影响主观后感 */ }
      try {
        const file = join(this.store.runtimeDir, 'learned-things.json');
        let rows: Array<Record<string, unknown>> = [];
        try { rows = JSON.parse(fsRead(file, 'utf8')) as Array<Record<string, unknown>>; } catch { rows = []; }
        rows.push({ at: Date.now(), text: learned, from: `《${String(m.title ?? '').slice(0, 40)}》`, url: m.url || '', platform });
        rows = rows.slice(-80);
        fsWrite(file, JSON.stringify(rows, null, 1), 'utf8');
        // 只有“能动手试/需要装”的才进目标池；纯观点不占目标名额。
        if (/(插件|工具|软件|脚本|模型|设置|功能|玩法|流程|方法|技巧|安装)/.test(learned)) {
          const goalsFile = join(this.store.runtimeDir, 'goals.json');
          let goals: unknown[] = [];
          try { goals = JSON.parse(fsRead(goalsFile, 'utf8')) as unknown[]; } catch { goals = []; }
          // 先对照她现在已经有的能力：能自己做的，就不写成“请人装”。
          // 以前的判据只看动词（插件/安装/工具），所以“语音”这种明明已经有的能力也会被写成安装请求。
          const owned = (watchCaps ?? []).find((c) => c.ok && (
            learned!.includes(String(c.label)) ||
            (String(c.key).length >= 3 && learned!.includes(String(c.key)))
          ));
          const asksCreator = !owned && /(插件|安装|软件|脚本|模型|工具)/.test(learned!);
          const merged = mergeGoals(goals as never, {
            add: [{
              text: owned
                ? `想用我已经有的${owned.label}试试：${learned}`
                : (asksCreator ? `想请创建者帮我装/试试：${learned}` : `想试试刚学到的：${learned}`),
              kind: owned ? 'want' : 'learn',
              from: `刷${platform === 'platform1' ? '平台1' : '平台2'}《${String(m.title ?? '').slice(0, 20)}》`,
              next: owned ? '用自己现有的能力试一次，记下结果' : (asksCreator ? '先问创建者能不能装、会不会影响现有功能' : '先自己试一次，记下结果'),
              ttlDays: 14,
            }],
          } as never, Date.now());
          if (merged.added > 0) fsWrite(goalsFile, JSON.stringify(merged.goals, null, 1), 'utf8');
        }
      } catch { /* 学习记录失败不影响这次刷视频 */ }
    }
    // 视频引发的念头：单独记一笔，后面发动态/发呆时会作为“自己的近况”被取到。
    if (idea && !fallback) {
      try {
        await this.store.addMemory({
          text: `[${ideaKind || '想法'}] 看《${String(m.title ?? '').slice(0, 30)}》想到：${idea}`,
          kind: 'event',
          scope_type: 'owner',
          scope_id: 'main',
          visibility: 'owner_only',
          subject_id: null,
          subject_name: null,
          persona_id: personaId || null,
          source_refs: [m.url || `https://example.invalid/video/${m.itemId}`],
          mention_time: Date.now(),
          event_time: [Date.now(), Date.now()],
          valid_range: null,
          w0: 0.95,
          load_bearing: 0.3,
          half_life_days: 10,
          decay_class: 'learn',
          flash: false,
          emotion: this.emotion.fast as never,
          location: false,
          evidence_count: 1,
          recall_count: 0,
          tags: [ideaKind || '想法', '看视频'],
        } as never);
      } catch { /* 想法记忆写失败不影响观后感 */ }
      try {
        const file = join(this.store.runtimeDir, 'sparks.json');
        let rows: Array<Record<string, unknown>> = [];
        try { rows = JSON.parse(fsRead(file, 'utf8')) as Array<Record<string, unknown>>; } catch { rows = []; }
        rows.push({ at: Date.now(), kind: ideaKind || '想法', text: idea, from: `《${String(m.title ?? '').slice(0, 40)}》`, url: m.url || '', platform });
        fsWrite(file, JSON.stringify(rows.slice(-60), null, 1), 'utf8');
      } catch { /* 念头文件失败不影响这次刷视频 */ }
    }
    // 记住"看过哪条"：下次刷视频要避开（否则会天天刷同一条、写同样的观后感）
    try {
      const next = [...watched, { itemId: String(m.itemId ?? ''), title: String(m.title ?? ''), at: Date.now(), ...(m.work ? { work: m.work } : {}) }].slice(-40);
      fsWrite(watchHistoryFile, JSON.stringify(next, null, 1), 'utf8');
    } catch {
      /* ignore */
    }
    // 内容脉冲：告诉主动链路「刚看了什么、心里有什么反应」，让 outreachScore 有动力加成。
    // 注意：必须在 reflection 赋值之后调用（此前放在声明之前，TDZ 直接抛错被 catch 吞掉，
    // 结果 active-pulse.jsonl 从来没有过 watch 记录，pulseBonus 恒 0）。
    try {
      (await import('./outreach.ts')).appendActivePulse(this.store.runtimeDir, { kind: 'watch', title: m.title, text: reflection.slice(0, 80) });
    } catch {
      /* ignore */
    }
    const text = `[刷${platform === 'platform1' ? '平台1' : '平台2'}]《${m.title}》观后感：${reflection}`;
    const watchTags = await this.modelTags(text, ['刷视频', platform === 'platform1' ? '平台1' : '平台2', m.title.slice(0, 10)]);
    const item = await this.store.addMemory({
      text,
      tags: watchTags,
      kind: 'event',
      scope_type: 'owner',
      scope_id: 'main',
      visibility: 'owner_only',
      subject_id: null,
      subject_name: null,
      persona_id: personaId || null,
      source_refs: [m.url || `https://example.invalid/video/${m.itemId}`],
      mention_time: Date.now(),
      event_time: [Date.now(), Date.now()],
      valid_range: null,
      w0: 0.6,
      load_bearing: 0.3,
      // 刷到的视频就是「看过就忘」：半衰期 1.5 天；有情绪波动时 effectiveHalfLife 会自动把它拉长
      half_life_days: 1.5,
      decay_class: 'watch',
      flash: false,
      emotion: this.emotion.fast as never,
      location: false,
      evidence_count: 1,
      recall_count: 0,
    });
    this.thought = { at: Date.now(), text: `刚刷完《${m.title}》`, kind: 'idle' };
    this.appendEvolution(String(kernel.name || '当前人格'), `看了《${m.title.slice(0, 24)}》，记下了一句观后感`);
    await this.store.audit({
      at: Date.now(),
      type: 'idle',
      scope: 'watch',
      detail: { ok: true, video: m.itemId, title: m.title, sources: m.sources, missing: m.missing, reflection, learned, memoryId: item.id, fallback, fallbackReason: fallback ? modelError : '' },
    }).catch(() => undefined);
    return {
      ok: true,
      platform,
      video: { itemId: m.itemId, title: m.title, owner: m.owner, url: m.url },
      materials: { sources: m.sources, missing: m.missing, comments: m.comments.length, danmaku: m.danmaku.length, subtitle: !!m.subtitle },
      reflection,
      learned,
      memoryId: item.id,
      fallback,
      fallbackReason: fallback ? modelError : '',
    };
  }

  /** 白日复盘：把最近零碎记忆提炼成长期记忆 + 第一人称内部反思 */
  async daytimeReview(personaId?: string): Promise<Record<string, unknown>> {
    const v = await this.v();
    const now = Date.now();
    // 2026-11-18 复盘节流：旧实现每次 idle organize 都复盘、每次写 3 条，
    // 19 天堆了 608 条 [复盘]，而且复盘又会成为下次复盘的原料（关于记忆的记忆）。
    try {
      const rf = JSON.parse(fsRead(join(this.store.runtimeDir, 'reflection.json'), 'utf8')) as { at?: number };
      if (Number(rf.at) > 0 && now - Number(rf.at) < 6 * 3600_000) return { ok: false, skipped: 'review_cooldown' };
    } catch { /* 没有上一次记录就照常跑 */ }
    const mem = this.store.memorySince(now - 3 * 86_400_000, 200);
    const recent = mem
      .filter((m) => !m.cold && !m.superseded_by && !/^\[(复盘|浓缩)\]/.test(String(m.text ?? '')) && now - Number(m.mention_time) < 3 * 86_400_000)
      .sort((a, b) => b.mention_time - a.mention_time)
      .slice(0, 20);
    this.idleState = { kind: 'organize', label: '正在整理记忆', at: now, detail: `${recent.length} 条近期记忆` };
    if (recent.length < 3) return { ok: false, skipped: 'backlog_too_small', count: recent.length };
    const kernel = await this.persona.load();
    const cfg = await this.providerCfg(v);
    const sys = `你是${kernel.name || '当前人格'}。${String(kernel.identity ?? '')}。你在做一次安静的白日复盘：把最近零碎的对话与观后感提炼成长期记忆，并写一句第一人称反思。只依据给出的材料，不要编。`;
    const body = recent.map((m, i) => `${i + 1}. [${m.kind}] ${m.text}`).join('\n');
    const user = `最近零碎记忆：\n${body}\n\n请输出 JSON：{"memories":["一条可长期保留的记忆（事实/偏好/关系/事件，最多3条）"],"reflection":"一句第一人称反思，40字内"}`;
    let reflection = '';
    let memories: string[] = [];
    try {
      const r = await chat(
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        { ...cfg, maxTokens: Math.max(1400, cfg.maxTokens), timeoutMs: Math.max(180_000, cfg.timeoutMs) },
        { deepThink: false },
      );
      const txt = String(r.text ?? '').trim();
      const m = /\{[\s\S]*\}/.exec(txt);
      if (m) {
        const j = JSON.parse(m[0]) as { memories?: unknown; reflection?: unknown };
        memories = Array.isArray(j.memories) ? j.memories.map((x) => String(x)).filter(Boolean).slice(0, 1) : [];
        reflection = String(j.reflection ?? '').trim();
      }
    } catch {
      /* 模型失败时走规则兜底，不编造具体事实 */
    }
    if (!reflection) {
      const top = recent.slice(0, 2).map((m) => m.text.slice(0, 24)).join('；');
      reflection = `最近记住的都是些零碎小事（${top}），先收好，下次说话简短一点。`;
    }
    if (!memories.length) {
      const pref = recent.find((m) => m.kind === 'preference');
      const ev = recent.find((m) => m.kind === 'event');
      if (pref) memories.push(`偏好：${pref.text.slice(0, 60)}`);
      if (ev) memories.push(`近期事件：${ev.text.slice(0, 60)}`);
    }
    const saved: string[] = [];
    // 复盘去重：同一句总结会被模型每天重复产出，以前每跑一次就多一行，
    // 最终同一段“我从杭州搬到成都…”堆了 10 条。现在先和近 30 天的复盘比对。
    const recentReviews = this.store
      .memorySince(now - 30 * 86_400_000, 500)
      .filter((m) => !m.cold && !m.superseded_by && String(m.text ?? '').startsWith('[复盘]'));
    const batchSeen = new Set<string>();
    for (const text of memories) {
      const candidate = `[复盘] ${text}`;
      const norm = candidate.replace(/\s+/g, '');
      if (batchSeen.has(norm)) continue;
      batchSeen.add(norm);
      // 0.9 太松：模型换个说法就能过，19 天里 608 条复盘有一半是同一件事的重写。
      if (maxSimilarity(candidate, recentReviews) >= 0.75) continue;
      if (/\[浓缩\]|【(场景记忆|记忆归纳)】/.test(candidate)) continue;
      const pointers = recent.map((m) => m.source_refs?.[0]).filter((x): x is string => Boolean(x)).slice(0, 3);
      const item = await this.store.addMemory({
        text: candidate,
        kind: 'event',
        layer: 'L2',
        scope_type: 'owner',
        scope_id: 'main',
        visibility: 'owner_only',
        subject_id: 'owner',
        subject_name: null,
        persona_id: personaId || null,
        derived: true,
        source_refs: pointers,
        mention_time: Date.now(),
        event_time: null,
        valid_range: null,
        w0: 0.55,
        load_bearing: 0.25,
        flash: false,
        emotion: this.emotion.fast as never,
        location: false,
        evidence_count: 1,
        recall_count: 0,
      });
      saved.push(item.id);
    }
    this.thought = { at: Date.now(), text: `复盘完了：${reflection.slice(0, 40)}`, kind: 'idle' };
    this.appendEvolution(String(kernel.name || '当前人格'), `白日复盘：${reflection.slice(0, 60)}`);
    try {
      fsWrite(join(this.store.runtimeDir, 'reflection.json'), JSON.stringify({ text: reflection.slice(0, 200), at: Date.now(), personaId: personaId || null }));
    } catch { /* 写盘失败不影响复盘 */ }
    await this.store.audit({ at: Date.now(), type: 'idle', scope: 'review', detail: { ok: true, count: recent.length, memories: saved, reflection } }).catch(() => undefined);
    return { ok: true, memories: saved.length, reflection, ids: saved };
  }

  private appendEvolution(persona: string, text: string): void {
    try {
      appendFileSync(join(this.store.runtimeDir, 'evolution-log.jsonl'), JSON.stringify({ at: Date.now(), persona, text }) + '\n', 'utf8');
    } catch {
      /* 日志失败不影响对话 */
    }
  }


  private async recentTurns(n: number, scope: { type: ScopeType; id: string }, sinceAt = 0): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
    // P0：只读最近作用域 N 条（按日分片倒扫），不整库 readArchive/JSON.parse
    // sinceAt>0：只取折叠点之后的消息（折叠前的内容由 floatedBlock 摘要代表）
    const mine = await this.store.readRecentByScope(scope.type, scope.id, n);
    return mine
      .filter((r) => !sinceAt || Number(r.at ?? 0) > sinceAt)
      .map((r) => ({ role: r.role as 'user' | 'assistant', content: r.text }));
  }

  /* ---------------- 对外只读视图（UI 用） ---------------- */

  async snapshot(): Promise<Record<string, unknown>> {
    /* 2026-11-28 修「控制台每个页签都要转半天」：
       慢的根因是 /api/state → snapshot() 里串行跑 scanAllMemory / loadPersons / loadMediaEntries /
       loadStickers / persona.load / readArchive / consolidationInfo / listSessions，实测 3.1 秒，
       而原来只有 4 秒缓存 —— 主人切页签的节奏（>4 秒）每次都正好撞在缓存过期上，于是每点一下都重算。
       改法：① 这批重活改为并发 Promise.all，冷启动从 3.1 秒压到 1 秒级；
              ② 重活缓存 60 秒（情绪/驱动/上轮身份这些便宜字段仍然每次现取，界面数字不会僵）；
              ③ 记忆写入后用 invalidateSnapshot() 立刻失效，新记忆不会等一分钟才出现。 */
    const HEAVY_MS = 60_000;
    type Heavy = {
      items: Awaited<ReturnType<Engine['store']['scanAllMemory']>>;
      persons: Record<string, unknown>;
      media: unknown;
      stickers: unknown;
      kernel: unknown;
      archived: Array<{ file: string }>;
      consolidation: unknown;
      sessions: number;
    };
    let heavy = this.snapHeavy && Date.now() - this.snapHeavy.at < HEAVY_MS ? (this.snapHeavy.data as unknown as Heavy) : null;
    if (!heavy) {
      const [items, persons, media, stickers, kernel, archived, consolidation, sessions] = await Promise.all([
        this.store.scanAllMemory(),
        this.store.loadPersons(),
        this.store.loadMediaEntries(),
        this.store.loadStickers(),
        this.persona.load(),
        this.store.readArchive(),
        this.consolidationInfo(),
        this.listSessions(),
      ]);
      heavy = { items, persons, media, stickers, kernel, archived, consolidation, sessions: sessions.length };
      this.snapHeavy = { at: Date.now(), data: heavy as unknown as Record<string, unknown> };
    }
    const data = {
      kernel: heavy.kernel,
      lastTurnIdentity: this.lastTurnIdentity,
      emotion: this.emotion,
      drive: this.drive,
      fatigue: fatigueStage(this.drive.value.rest),
      memory: {
        total: heavy.items.length,
        live: heavy.items.filter((i) => !i.cold).length,
        flash: heavy.items.filter((i) => i.flash).length,
        scenes: groupScopes(heavy.items),
        recent: heavy.items.slice(-8).reverse().map((i) => ({
          id: i.id,
          text: i.text.slice(0, 80),
          kind: i.kind,
          scope: `${i.scope_type}:${i.scope_id}`,
          weight: Math.round(visibleWeight(i) * 100) / 100,
          flash: i.flash,
          cold: i.cold,
        })),
      },
      persons: Object.values(heavy.persons),
      media: heavy.media,
      stickers: heavy.stickers,
      archive: { records: heavy.archived.length, days: new Set(heavy.archived.map((a) => a.file)).size },
      consolidation: heavy.consolidation,
      sessions: heavy.sessions,
    };
    this.snapCache = { at: Date.now(), data };
    return data;
  }

  /** 记忆/人设/媒体有写入时调用：让 /api/state 立刻重算，别让界面等一分钟 */
  invalidateSnapshot(): void {
    this.snapCache = null;
    this.snapHeavy = null;
  }
}

/* ---------------- 辅助 ---------------- */

function num(v: unknown, d: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

/** 压缩版 Kernel：只取编译需要的字段，避免把整个对象序列化进 prompt */
function kernelForPrompt(k: Kernel): Kernel {
  return k;
}

/** 情绪宣泄识别：脏话/强烈负能量不是“教我这么说话”，本轮不学习、不改人格 */
function isVenting(text: string): boolean {
  const t = String(text ?? '');
  if (/(傻逼|煞笔|他妈的|妈的|操你|草泥马|滚开|废物|去死|狗东西|婊|fuck|shit)/i.test(t)) return true;
  return /(烦死|气死|崩了|受不了|恶心|崩溃|要疯了|好难受)/.test(t) && /[!！]{1,}/.test(t);
}

/** 创建者夸赞（只认正向、明确指向她/这段关系的说法） */
function isPraise(text: string): boolean {
  return /(你真棒|真厉害|好厉害|太强了|好可爱|真可爱|喜欢你|爱你|做得很好|干得漂亮|夸夸你|你好聪明|太贴心了)/.test(String(text ?? ''));
}

function groupScopes(items: MemoryItem[]): Array<{ scope: string; count: number }> {  const m = new Map<string, number>();
  for (const i of items) {
    const key = `${i.scope_type}:${i.scope_id}`;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return [...m.entries()].map(([scope, count]) => ({ scope, count })).sort((a, b) => b.count - a.count);
}

/** 规则层规范化：只做确定性的事（时间表达、指代补全），不调模型 */
export function normalizeQuery(text: string): { query: string; eventTime: [number, number] | null; unresolved: boolean } {
  const now = new Date();
  const day = 86_400_000;
  let eventTime: [number, number] | null = null;
  let unresolved = false;

  if (/今天/.test(text)) eventTime = [startOfDay(now), startOfDay(now) + day];
  else if (/昨天/.test(text)) eventTime = [startOfDay(now) - day, startOfDay(now)];
  else if (/前天/.test(text)) eventTime = [startOfDay(now) - 2 * day, startOfDay(now) - day];
  else if (/上周/.test(text)) eventTime = [startOfDay(now) - 7 * day, startOfDay(now)];
  else if (/最近|目前|这几天/.test(text)) eventTime = [Date.now() - 7 * day, Date.now()];
  else if (/(\d{1,2})月(\d{1,2})[日号]/.test(text)) {
    const m = /(\d{1,2})月(\d{1,2})[日号]/.exec(text) ;
    const y = now.getFullYear();
    const d = new Date(y, Number(m[1]) - 1, Number(m[2]));
    if (d.getTime() > Date.now()) d.setFullYear(y - 1);
    eventTime = [d.getTime(), d.getTime() + day];
  } else if (/那天|当时|之前|以前/.test(text)) {
    unresolved = true;
  }

  // 指代补全：把「他/她/那个」保留原样，交给检索的实体信号；这里只做空白归一
  const query = text.replace(/\s+/g, ' ').trim();
  return { query, eventTime, unresolved };
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export interface ExtractedFact {
  text: string;
  kind: MemoryItem['kind'];
  subject?: string | null;
  location: boolean;
}

const KIND_RULES: Array<{ re: RegExp; kind: MemoryItem['kind'] }> = [
  { re: /(我(?:最)?(?:喜欢|爱|讨厌|不喜欢|习惯)|我一般|我通常)/, kind: 'preference' },
  // 省略主语的偏好句：「我喜欢吃火锅」之外，「喜欢吃火锅」也算（中文很常见）
  { re: /(喜欢|讨厌|爱吃|爱喝|不吃|不喝|不爱)/, kind: 'preference' },
  { re: /(我叫|我的名字|叫我)/, kind: 'fact' },
  { re: /(我(?:答应|保证|承诺)|说好了|别忘了)/, kind: 'commitment' },
  { re: /(不能|不要|必须|禁止|不允许|别)/, kind: 'constraint' },
  { re: /(我(?:妈|爸|父母|家人|朋友|同事|对象|老婆|老公)|我们)/, kind: 'relationship' },
  { re: /(今天|昨天|刚才|前天|上周|那天)/, kind: 'event' },
  { re: /(我觉得|他(?:很|挺)|她(?:很|挺))/, kind: 'perception' },
];

/** 规则抽取：只抽取“值得记”的句子，宁少不多 */
export function extractFacts(text: string, sig: { arousal: number }): ExtractedFact[] {
  const sentences = text
    .split(/[。！？!?\n；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6 && s.length <= 200);
  const out: ExtractedFact[] = [];
  const hasLocation = /(小区|号楼|栋|单元|路\d|街|餐厅|咖啡店|店)/.test(text);

  for (const s of sentences) {
    // 疑问句不是事实：避免“你还记得…吗”被当成记忆写入
    if (/[？?]\s*$/.test(s) || /(吗|呢)$/.test(s)) continue;
    if (/^(你|您)(还|是|能|会|要)/.test(s) && /[？?吗]$/.test(s)) continue;
    const hit = KIND_RULES.find((k) => k.re.test(s));
    const interesting = hit || s.length > 12;
    if (!interesting) continue;
    out.push({
      text: s,
      kind: hit?.kind ?? 'fact',
      subject: null,
      location: hasLocation,
    });
    if (out.length >= 3) break;
  }
  // 高唤醒事件即使短也值得留一条（flash 的来源）
  if (out.length === 0 && sig.arousal >= 0.65 && text.length >= 8) {
    out.push({ text: text.slice(0, 200), kind: 'event', subject: null, location: hasLocation });
  }
  return out;
}

function loadBearingOf(kind: MemoryItem['kind']): number {
  switch (kind) {
    case 'relationship':
    case 'commitment':
      return 3.0;
    case 'perception':
      return 2.2;
    case 'preference':
    case 'constraint':
      return 1.5;
    default:
      return 1.0;
  }
}

/** Jaccard 近似：用于惊讶度与去重（unigram+bigram 词集） */
export function jaccard(a: string, b: string): number {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function maxSimilarity(text: string, items: MemoryItem[]): number {
  let max = 0;
  for (const i of items) {
    if (i.cold) continue;
    const j = jaccard(text, i.text);
    if (j > max) max = j;
  }
  return max;
}

/** 词频余弦：没有向量库时，用 token 词频向量近似 cosine */
function cosineTf(a: string, b: string): number {
  const A = new Map<string, number>();
  const B = new Map<string, number>();
  for (const t of tokenize(a)) A.set(t, (A.get(t) ?? 0) + 1);
  for (const t of tokenize(b)) B.set(t, (B.get(t) ?? 0) + 1);
  if (!A.size || !B.size) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [t, v] of A) {
    na += v * v;
    const w = B.get(t);
    if (w) dot += v * w;
  }
  for (const v of B.values()) nb += v * v;
  return dot / Math.sqrt(na * nb);
}

/** 找最像的一条（同一作用域内），返回 cosine / Jaccard 两个判据 */
function bestMatch(text: string, items: MemoryItem[]): { item: MemoryItem; cos: number; jac: number } | null {
  let best: { item: MemoryItem; cos: number; jac: number } | null = null;
  let bestScore = 0;
  for (const i of items) {
    if (i.cold || i.superseded_by) continue;
    const jac = jaccard(text, i.text);
    const cos = cosineTf(text, i.text);
    const score = Math.max(jac, cos);
    if (score > bestScore) {
      bestScore = score;
      best = { item: i, cos, jac };
    }
  }
  return best;
}
