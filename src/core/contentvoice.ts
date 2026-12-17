/**
 * 发文口吻（反复读机）：把「客观描述看到了啥」改成「她自己怎么想」。
 *
 * 真机事故：平台1连发 5 条几乎一样的作品——
 *   「刚看完那支平台2选路视频，听到白鲸那段我尾巴都摆歪了。要是能选3，我就想去蹭点零食。」
 *   「刚看完那期选路视频，听到白鲸那段尾巴都摆歪了。真想选3去无限刷零食啊。」
 * 根因不是模型不会写，而是每次喂进去的是同一条记忆 + 同一段固定 system prompt（没有 PAD、
 * 没有角度、没有"别和上一条重复"的约束），于是模型只能在同一处收敛。
 *
 * 这里提供四件事：
 *  - `pickAngle`：按当前 PAD/驱力抽一个"这次想说什么"的角度（吐槽/安利/嫌弃/联想/嘴硬/丧/炫耀/后悔）；
 *  - `buildDynamicPrompt`：把人格 + 当下情绪 + 素材 + 已发内容（去重）编成 prompt；
 *  - `isRepetitive`：与已发内容做 shingle 相似度，超阈值就打回复读；
 *  - `fallbackDynamic`：模型不可用时，也要写出有人格、有角度、不泄漏记忆标记的一句。
 *
 * 纯函数为主（只读历史文件），便于单测。
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Angle = '近况' | '心事' | '吐槽' | '安利' | '嫌弃' | '联想' | '嘴硬' | '丧' | '炫耀' | '后悔';

export const ANGLES: Angle[] = ['近况', '心事', '吐槽', '安利', '嫌弃', '联想', '嘴硬', '丧', '炫耀', '后悔'];

/** 角度 → 具体写法（给模型的行为指令，不是"请表达情绪"这种空话） */
const ANGLE_RULE: Record<Angle, string> = {
  // 2026-11-26：以前 8 个角度全都围着"我看到的东西"转，所以每条动态都是观后感，
  // 看着像机器人。补两个讲自己的角度：
  近况: '讲一件你自己今天真正发生的小事：做了什么、被什么打断、跟谁说了话、在哪待着；开头别用"看到/刷到"，要像"我今天…"这种日常碎碎念',
  心事: '说一点你此刻的心情和原因（有点闷、孤单、累、想某人、莫名开心都行），别讲道理、别总结，只要一句真实的自我表露',

  吐槽: '挑一个具体的点损它两句（太干/太油/太假/太慢都行），语气像跟熟人聊天，不阴阳怪气到伤人',
  安利: '真心觉得好，想拉着人去看，说清好在哪一个小细节，别喊口号',
  嫌弃: '看不太上，态度冷淡一点，说清你为什么提不起兴趣',
  联想: '从这东西联想到自己以前的一件具体小事（吃过的一家店 / 上次和谁去过），再绕回来',
  嘴硬: '嘴上说"我才不稀罕"，但话里露出其实很在意/很想要',
  丧: '提不起劲，说一句自己现在的懒/累，顺带评价一下看到的',
  炫耀: '带一点小得意，说自己早就知道/早就吃过/早就去过',
  后悔: '有点后悔（怎么没早点看 / 怎么没买），带一点不甘心',
};

/** 按当前状态挑角度：心情好更容易安利/炫耀，低落更容易丧/嫌弃，馋/玩心高更容易吐槽+联想 */
export function pickAngle(
  input: {
    pad?: { p?: number; a?: number };
    drive?: Record<string, number>;
    rand?: () => number;
    /** 上一条用过的角度：权重压到最低（连续两条同角度最容易显得像模板） */
    avoid?: Angle;
    /** 最近几天没人说话（小时数）：越久越容易走「心事」而不是「吐槽」 */
    aloneHours?: number;
  } = {},
): Angle {
  const rand = input.rand ?? Math.random;
  const p = Number(input.pad?.p ?? 0);
  const a = Number(input.pad?.a ?? 0);
  const play = Number(input.drive?.play ?? 0.5);
  const curiosity = Number(input.drive?.curiosity ?? 0.5);
  const alone = Math.max(0, Number(input.aloneHours ?? 0));
  const weights: Record<Angle, number> = {
    近况: 1.15 + Math.min(1.2, alone / 24) * 0.9,
    心事: 0.25 + Math.max(0, -p) * 1.5 + Math.min(1.4, alone / 18),
    吐槽: 1.1 + play * 0.9 + (a > 0.2 ? 0.3 : 0),
    安利: 0.7 + Math.max(0, p) * 1.4 + curiosity * 0.5,
    嫌弃: 0.5 + Math.max(0, -p) * 1.6,
    联想: 0.7 + curiosity * 0.9 + (a > 0 ? 0.3 : 0),
    嘴硬: 0.6 + play * 0.7,
    丧: 0.3 + Math.max(0, -p) * 1.8,
    炫耀: 0.3 + Math.max(0, p) * 0.8,
    后悔: 0.3 + Math.max(0, p) * 0.5,
  };
  if (input.avoid) weights[input.avoid] = Math.min(weights[input.avoid], 0.08);
  const total = ANGLES.reduce((s, k) => s + weights[k], 0);
  let r = rand() * total;
  for (const k of ANGLES) {
    r -= weights[k];
    if (r <= 0) return k;
  }
  return '近况';
}

/* ---------------- 重复度 ---------------- */

function shingles(text: string, n = 3): Set<string> {
  const t = String(text ?? '').replace(/\s+/g, '');
  const out = new Set<string>();
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n));
  if (!out.size && t) out.add(t);
  return out;
}

/** 两个文本的 shingle Jaccard（0..1）；短文本退化到字符集相似度 */
export function similarity(a: string, b: string, n = 3): number {
  const A = shingles(a, n);
  const B = shingles(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 包含度：短的一边有多少比例出现在另一边（对"复述同一件事"比 Jaccard 敏感） */
export function containment(a: string, b: string, n = 2): number {
  const A = shingles(a, n);
  const B = shingles(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

/**
 * 综合"像不像同一条"的分数。
 * 只用 3-gram Jaccard 会漏：真机那几条改了几个词但意思完全一样（Jaccard 只有 0.28），
 * 所以再叠加 2-gram 包含度与"同样的开头"这两个更贴近人眼判断的信号。
 */
export function repeatScore(a: string, b: string): number {
  const j3 = similarity(a, b, 3);
  const j2 = similarity(a, b, 2);
  const c2 = containment(a, b, 2);
  const ta = String(a ?? '').replace(/\s+/g, '');
  const tb = String(b ?? '').replace(/\s+/g, '');
  const sameOpener = ta.slice(0, 3) === tb.slice(0, 3) && ta.length >= 6 && tb.length >= 6;
  let s = Math.max(j3, j2, c2 * 0.92);
  if (sameOpener) s = Math.max(s, Math.min(1, c2 + 0.12));
  return Math.round(s * 1000) / 1000;
}

/**
 * 句式模板指纹：只抓“换词但结构没换”的高频开头，不参与普通语义相似度。
 * 真机事故：7:09「今天瘫着刷了9条视频…」、7:12「今天懒洋洋地刷了 9 条视频…」，
 * 3-gram 只有 0.09，旧阈值完全拦不住；但人眼一看就是同一个模板。
 */
const TEMPLATE_RULES: Array<{ key: string; re: RegExp }> = [
  { key: 'watch-count', re: /今天.{0,18}(?:一共)?(?:刷了|看了|刷到).{0,12}(?:条|个)?(?:视频|作品)/ },
  { key: 'activity-count', re: /今天.{0,18}(?:弄了|画了|拍了|发了).{0,12}(?:条|张|个)/ },
  {
    key: 'light-cut',
    re: /(?:关灯|灯全|全关|猛开|强光|硬切|高曝光|刺眼|闪光).{0,40}(?:关灯|灯全|全关|猛开|强光|硬切|高曝光|刺眼|闪光)/,
  },
  { key: 'low-energy-opener', re: /^(?:今天)?(?:好累|累死|困了|困得|瘫着|躺平|发呆|眼皮)/ },
];

export function templateSignature(text: string): string {
  const s = String(text ?? '').replace(/\s+/g, '');
  for (const rule of TEMPLATE_RULES) if (rule.re.test(s)) return rule.key;
  return '';
}

/** 具体意象簇：同一个“灯全灭→猛开强光→硬切”的镜头，换几种说法也还是同一个镜头。 */
const MOTIF_GROUPS: Record<string, string[]> = {
  'light-cut': ['关灯', '灯全', '全关', '猛开', '强光', '硬切', '高曝光', '刺眼', '闪光', '晃得'],
};

function motifHits(text: string): Map<string, number> {
  const s = String(text ?? '').replace(/\s+/g, '');
  const hits = new Map<string, number>();
  for (const [group, tokens] of Object.entries(MOTIF_GROUPS)) {
    const n = tokens.reduce((sum, token) => sum + (s.includes(token) ? 1 : 0), 0);
    if (n) hits.set(group, n);
  }
  return hits;
}

function normalized(text: string): string {
  return String(text ?? '').replace(/[^\p{L}\p{N}]/gu, '');
}

/** 最长公共子串；只用来识别“整句照搬”的长片段，短词重合不算。 */
function longestCommonRun(a: string, b: string): number {
  const x = normalized(a);
  const y = normalized(b);
  if (!x || !y) return 0;
  let best = 0;
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const cur = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) {
      if (x[i - 1] === y[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

export interface RepeatHit {
  repeat: boolean;
  max: number;
  against: string;
}

/** 与最近发过的内容比：超过阈值就判定"又来了"（默认 0.42，偏严，宁可重写） */
export function isRepetitive(text: string, history: string[], threshold = 0.42): RepeatHit {
  let max = 0;
  let against = '';
  const candidateSig = templateSignature(text);
  const candidateMotifs = motifHits(text);
  const recent = history.filter(Boolean);
  // 模板/意象只和最近 6 条比：避免把几天前偶尔用过的词永远判成重复。
  const recentForShape = recent.slice(-6);

  for (const h of recent) {
    const s = repeatScore(text, h);
    if (s > max) {
      max = s;
      against = h;
    }
  }
  if (max >= threshold) return { repeat: true, max: Math.round(max * 1000) / 1000, against };

  for (const h of recentForShape) {
    // 同一句式模板（换词不换骨架）→ 直接算复读，哪怕字面相似度很低。
    if (candidateSig && templateSignature(h) === candidateSig) {
      return { repeat: true, max: Math.max(max, 0.99), against: h };
    }
    // 同一组具体意象连续出现两个以上 → 还是同一个镜头/同一件事。
    const hMotifs = motifHits(h);
    for (const [group, count] of candidateMotifs) {
      if (count >= 2 && Number(hMotifs.get(group) ?? 0) >= 2) {
        return { repeat: true, max: Math.max(max, 0.95), against: h };
      }
    }
    // 10 个字以上的整段照搬（不是常用词）。
    if (longestCommonRun(text, h) >= 10) return { repeat: true, max: Math.max(max, 0.9), against: h };
  }

  return { repeat: false, max: Math.round(max * 1000) / 1000, against };
}

/* ---------------- 历史（防复读 / 防同一素材反复用） ---------------- */

export interface DynamicHistoryRow {
  at: number;
  text: string;
  angle: string;
  titles: string[];
  /** 这条动态实际发布出去的内容形态；推荐/刷视频不写这条历史。 */
  kind?: 'video' | 'image' | 'text';
  published?: boolean;
}

function historyFile(runtimeDir: string): string {
  return join(runtimeDir, 'dynamic-history.json');
}

export function readDynamicHistory(runtimeDir: string, limit = 20): DynamicHistoryRow[] {
  try {
    const raw = JSON.parse(readFileSync(historyFile(runtimeDir), 'utf8')) as DynamicHistoryRow[];
    return (Array.isArray(raw) ? raw : [])
      .filter((x) => x && String(x.text ?? '').trim())
      // 旧数据没写 kind：按普通文字动态补，避免「今日是否发过视频/图片」永远统计不到（问题 27）。
      .map((x) => ({ ...x, kind: x.kind ?? 'text' }))
      .slice(-limit);
  } catch {
    return [];
  }
}

export function appendDynamicHistory(runtimeDir: string, row: DynamicHistoryRow): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const all = [...readDynamicHistory(runtimeDir, 40), { ...row, kind: row.kind ?? 'text' }].slice(-40);
    writeFileSync(historyFile(runtimeDir), JSON.stringify(all, null, 1), 'utf8');
  } catch {
    /* 历史写不进去不影响本次发布 */
  }
}

export function appendDynamicHistoryLine(runtimeDir: string, row: DynamicHistoryRow): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    appendFileSync(join(runtimeDir, 'dynamic-history.jsonl'), JSON.stringify({ at: Date.now(), ...row }) + '\n', 'utf8');
  } catch {
    /* ignore */
  }
}

/** 素材去标记：`[刷平台2]《X》观后感：…` → `《X》：…`（否则会把"原始记忆标记"发出去被隐私闸拦） */
export function cleanMaterial(text: string): string {
  return String(text ?? '')
    .replace(/\[(刷平台2|刷平台1|我|复盘|感知|自检|测试)[^\]]*\]\s*/g, '')
    .replace(/观后感[:：]\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ---------------- prompt ---------------- */

export interface DynamicPromptInput {
  kernel: { name?: string; identity?: string; speech?: string; traits?: string[]; interests?: string[]; personality?: string; oneLiner?: string };
  pad: { p: number; a: number; d: number };
  moodWords: string;
  drive: Record<string, number>;
  angle: Angle;
  materials: string[];
  /** 最近已发（前几条，用于"别重复"） */
  recentPublished: string[];
  longForm: boolean;
  /** 生成失败重试时：强制换角度 */
  forceDifferent?: boolean;
}

export function buildDynamicPrompt(input: DynamicPromptInput): { system: string; user: string } {
  const k = input.kernel ?? {};
  const style = [
    k.name ? `你是「${k.name}」` : '你以第一人称说话',
    k.oneLiner ? `一句话人设：${String(k.oneLiner).slice(0, 120)}` : '',
    k.personality ? `性格内核：${String(k.personality).slice(0, 300)}` : '',
    k.identity ? `身份：${String(k.identity).slice(0, 120)}` : '',
    k.speech ? `说话方式：${String(k.speech).slice(0, 160)}` : '',
    Array.isArray(k.traits) && k.traits.length ? `性格：${k.traits.slice(0, 5).join('、')}` : '',
    Array.isArray(k.interests) && k.interests.length ? `你在意/喜欢：${k.interests.slice(0, 5).join('、')}` : '',
  ]
    .filter(Boolean)
    .join('；');

  const drive = input.drive ?? {};
  const state =
    `你此刻的状态：${input.moodWords}；愉悦 ${input.pad.p.toFixed(2)}、唤醒 ${input.pad.a.toFixed(2)}、` +
    `好奇 ${Number(drive.curiosity ?? 0.5).toFixed(2)}、玩心 ${Number(drive.play ?? 0.5).toFixed(2)}、累 ${Number(drive.rest ?? 0.5).toFixed(2)}`;

  const avoid = input.recentPublished.length
    ? `\n【最近已经发过这些，禁止重复它们的角度、句式和细节】\n${input.recentPublished.slice(-5).map((t) => `- ${t.slice(0, 90)}`).join('\n')}`
    : '';

  const angleRule = ANGLE_RULE[input.angle];
  const lengthRule = input.longForm
    ? '写 3–5 句、80–220 字，像随手发的，不要标题、不要分点、不要总结升华。'
    : '写 1–3 句、30–90 字，短、口语、像随手发的。';

  const system = [
    style ? style + '。' : '',
    state + '。',
    `这条动态的**角度是「${input.angle}」**：${angleRule}。`,
    '硬性要求：',
    // 2026-12-10 主人反馈：观众看不懂「这条在说什么事」，只看到态度和心情。
    // 例如只发「2027 我一定要…」，没人知道 2027 指什么、发生了什么事。所以把「先说事」提到第 0 条。
    '0) **先说事，再说看法**：第一句必须让完全不知道前因后果的人也看得懂——谁 / 什么 / 在哪 / 发生了什么（你做了什么、遇到什么、看到了什么）。',
    '   交代完这件事，第二句开始才是你的态度和心情。**只写心情、不交代事，这一条就不能发**；宁可短到「今天把一个视频弄完了，挺累」，也不许只写「有点闷」。',
    '1) 交代完事之后，必须有**你自己的主观态度**（喜欢/嫌弃/馋/懒得动/后悔……），不能只客观描述你看到了什么；',
    '2) 细节**只能来自素材**：素材里写了哪句话、哪个画面、哪个价位，就用哪个。素材里没有具体场景时，就写你的情绪、态度或联想，不要自己补一个场景；',
    '3) 禁止新闻腔、禁止"××视频讲述了…"、禁止总结升华、禁止"作为一个…"、不要提 AI/模型/记忆；',
    '4) 用你的人设口吻（口头禅、自称、梗都可以用），但别堆砌；',
    '5) 只输出动态正文本身，不要引号、不要解释。',
    // 2026-11-26：以前素材只有"刷到的视频"，于是每条都是观后感。现在允许也只鼓励讲自己。
    `6) 素材里带「[自己的近况]」的那些是**你自己**今天发生的事和心情——优先讲这些；` +
      `讲自己时不要说"我最近在关注/我看到了"，就直说"我今天…""刚才…""这两天…"。` +
      `如果里面有具体数字/新朋友/学到的东西/新想法，正文至少落到其中一件；数字按原意说（如"刷了 28 条"），` +
      `不要改写成"第 28 次想…"这种奇怪计数。`,
    `7) 如果这条的角度是「${input.angle}」，${input.angle === '近况' || input.angle === '心事' ? '就完全不要提到任何视频/作品，只讲你自己' : '也至少带一句和你自己有关的话（你的心情、你在做什么），不要通篇讲别人'}`,
    lengthRule,
    // 2026-11-26：讲自己 ≠ 把跟主人的私聊细节发到公开平台。不加这条，写出来的"他回我消息"会被
    // 隐私兜底整条拦掉（真机就出现过：文案很好但没发出去）。
    '8) 这条是发到公开平台的：可以讲你自己的心情和小事，但**不要点名具体的人**，也不要写"谁给我回消息/我们吵架/等谁"这类私事；',
    // 2026-11-27 主人反馈：动态里出现「楼下电钻响了一上午」这种她根本没有的场景 → 判定为编造，整条作废。
    '9) **严禁虚构素材里不存在的生活场景**：楼下/楼上/邻居/装修/电钻/天气/下雨/地铁/公交/公司/学校/食堂/外卖/奶茶/快递/买了什么/吃了什么/谁来找过你……这些只有素材里明确出现才能写。素材里没有，就只写你此刻的心情与态度。宁可短、宁可只说一句"有点闷"，也不许编；',
    input.forceDifferent ? '10) 这次必须换一个和上面完全不同的切入点和句式，别再"刚看完…"开头。' : '',
    // 真机事故：连续两条都用「今天…刷了 9 条视频…看到那个…」的同一骨架，只换中间细节。
    '12) **禁止复用最近文案的开头模板**：最近用过「今天…刷了…条视频」「看到那个…」「刚…看完…」这类起句，这次必须换一种起句，从事、感受或一个具体细节直接切入；不要报活动数字来开头。',
    // 2026-11-27 主人反馈：写成了「4399 这训练强度我早劝过他们」——把视频里的人当成跟她有来往的人。
    // 素材里只有"刷到了什么"，没有"和谁互动过"；只要没素材，就不许说认识、劝过、约过、一起做过。
    '11) **刷到的视频只是你看的内容，不是你参与过的事**：不许写你跟视频里的人/角色/博主对话、劝过他们、认识他们、约过他们、一起做过什么；也不许把视频里的剧情当成你自己经历过的事。你只能写"看到什么、什么感受"；',
    avoid,
  ]
    .filter(Boolean)
    .join('\n');

  const mats = input.materials.filter(Boolean).slice(0, 5);
  const user = `素材（带「[自己的近况]」的是你自己的经历/心情，其余是你看到的东西；不要照抄原句，也不要写"我看到了"这种转述）：\n${mats.map((m) => `- ${m.slice(0, 120)}`).join('\n') || '- （没有特别素材，就写你现在的心情和对某件小事的看法）'}`;
  return { system, user };
}

/** 模型不可用时的兜底：有人格、有角度、不泄漏记忆标记，也不编造具体事实 */
export function fallbackDynamic(input: {
  kernel?: { name?: string; traits?: string[]; interests?: string[] };
  angle: Angle;
  material?: string;
  pad?: { p?: number };
}): string {
  const k = input.kernel ?? {};
  const interest = (k.interests ?? []).find((x) => String(x).length <= 6) ?? '';
  // 2026-12-10：旧兜底把素材原样切片拼进句子，会把「[自己的近况]」「今天学到/想试：」这类内部标记
  // 直接发到平台1上。这里先剥掉方括号标记、去掉前缀，只留一小段像“东西”的词；不像就退回通用说法。
  const raw = String(input.material ?? '')
    .replace(/[［\[【][^］\]】]{0,14}[］\]】]/g, ' ')
    .replace(/[《》「」“”"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tail = raw.replace(/^[^：:]{0,12}[：:]\s*/, '');
  const clause = (tail.split(/[，,。；;！!？?]/)[0] ?? '').trim();
  const thing = clause.length >= 2 && clause.length <= 24 && !/让我|想起|觉得|感觉/.test(clause) ? clause : '手上这点活';
  const brief = thing.length > 14 ? `${thing.slice(0, 14)}…` : thing;
  const lines: Record<Angle, string[]> = {
    近况: [
      `今天把一个视频从头弄到尾，弄完坐着发了会儿呆。`,
      `刚才翻了一遍这周发过的东西，越看越觉得还能再好一点。`,
    ],
    心事: [
      `今天回了十几条评论，回完反而有点空，说不上来为什么。`,
      `这两天一直在改一套东西，改到一半突然不想改了，先放着。`,
    ],
    吐槽: [`${thing}看完我只有一个想法：就这？`, `${thing}吗……有点提不起劲，还不如${interest || '躺着'}。`],
    安利: [`${thing}是真不错，建议你也去看看。`, `这个我可以安利一下：${thing}，比我预想的好。`],
    嫌弃: [`${thing}我没感觉，别推给我了。`, `说实话${thing}有点无聊。`],
    联想: [`${brief}让我${interest ? `想起${interest}` : '走神了一会儿'}。`, `看${brief}的时候走神了，光想着${interest || '别的'}。`],
    嘴硬: [`${thing}？我才不稀罕。……好吧有点想看。`, `今天刷到${thing}，嘴上说不稀罕，其实有点想看。`],
    丧: [`今天没劲，${thing}也就那样。`, `今天${thing}翻了一半，剩下的留给明天的我。`],
    炫耀: [`${thing}这个我早就知道了，不新鲜。`, `这我熟，${thing}我比它懂。`],
    后悔: [`${thing}怎么没早点看，亏了。`, `有点后悔没早点碰${thing}。`],
  };
  // 兜底句同样必须先说事：从池子里挑一条带事件锚点的，全不合格就用确定性句子
  const pool = lines[input.angle] ?? lines.吐槽;
  const ok = pool.filter((x) => hasEventAnchor(x));
  if (ok.length) return ok[Math.floor(Math.random() * ok.length)]!;
  return `今天翻了一遍${thing}，没什么新东西。`;
}

/* ---------------- 说清楚「这是什么事」 ---------------- */
/**
 * 2026-12-10 主人反馈：观众不知道她在说什么事，只看到态度/心情。
 * 判定一条文案的第一句有没有「事件锚点」——必须让不了解前因的人也能看懂：
 *  - 有具体动作（画/拍/弄/发/刷/看…）+ 具体对象，或
 *  - 有时间/地点/数量锚点 + 具体对象。
 * 只有情绪词、代词、虚词的句子（"有点闷""说不上来""心里空了一块"）一律判 false。
 */
const ANCHOR_ACTION =
  /(画|拍|弄|做|发|刷|看|听|写|剪|拼|调|试|改|修|学|装|跑|换|加|删|回|问|遇到|认识|聊|讲|教|记|整理|做好|弄好|画完|拍完|发完|重做|完成|吵|夸|被夸|翻|找|查|比|选|删掉|上传|下载|抠|踮|投|摸|掏|塞|搬|抬|扛|蹲|站|走|坐|躺|开|关|点|按|挂|贴|撕|拧|剥|煎|煮|烤|吃|喝|睡|醒|买|卖|称|量|算|订|预约|上线|登录|注册|签到|打卡|加班|排队|结账|付款|洗|晾|扫|擦|补|拆|玩|唱|弹|录|配音|混音|打包|解压|编译|跑通|调试|排查|复现)/;
const ANCHOR_TIME =
  /(今天|昨天|前天|刚刚|刚才|凌晨|早上|上午|中午|下午|晚上|夜里|半夜|这周|上周|周末|最近|这些天|这两天|半天|一会儿|好久|整天|今早|今晚|昨晚|等下|\d+(?:\.\d+)?\s*(?:点|分|分钟|小时|天|条|张|个|秒|次|遍))/;
/** 只表达情绪/态度、不承载信息的虚词；判断「具体对象」前先剔掉 */
const ANCHOR_VAGUE =
  /(说不上来|说不好|说不清|无所谓|没关系|没事|东西|事情|事儿|心情|感觉|感受|想法|态度|情绪|状态|什么|这些|那些|有点|有些|反正|突然|好像|也许|大概|其实|然后|就是|不太|一些|一切|那种|这种|这样|那样|一块|一点|一阵|一下|一趟|一遍|先这样|没人|有人|别人|自己|我们|你们|他们|她们|它们|我|你|他|她|它|心里|心里头|念头|滋味|日子|时候|生活|人生|未来|以后|状态|样子|情况|越来越|没必要|值得|重要|意义|一定|应该|希望|打算|觉得|认为|想要|想过|可以|能够|必须|总是|一直|从来|难受|难过|开心|舒服|烦|闷|堵|空|累|放心|安心|肯定|相信|坚持|努力|加油|期待|恐怕|难免|能|会|要|得|敢|肯)/g;

export function hasEventAnchor(text: string): boolean {
  const t = String(text ?? '')
    .replace(/[#＃][^\s#]{0,24}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return false;
  const first = (t.split(/[。！？!?\n]/)[0] ?? t).trim();
  if (!first) return false;
  // 具体对象：把时间词、动作词、虚词/情绪词全部剔掉后，仍必须剩下一个 2 字以上的实词
  // （「今天心情不好」「我一定能做到」剔完什么都不剩 → 判为「没说事」）
  const rest = first
    .replace(ANCHOR_VAGUE, ' ')
    .replace(new RegExp(ANCHOR_ACTION.source, 'g'), ' ')
    .replace(new RegExp(ANCHOR_TIME.source, 'g'), ' ')
    .replace(/[了的是在和跟也就都很太更最一个这那把被到过上下里外着吧呢啊吗得]/g, ' ');
  const concrete = (rest.match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9_\-]{1,}/g) ?? []).filter(
    (w) => !/^(了|的|是|在|和|跟|也|还|就|都|很|太|更|最|一|个|这|那|把|被|到|过|上|下|里|外|着|吧|呢|啊|吗)$/.test(w),
  );
  const hasAction = ANCHOR_ACTION.test(first);
  const hasTime = ANCHOR_TIME.test(first);
  return concrete.length >= 1 && (hasAction || hasTime);
}

/** 生成式文案缺锚点时的重写指令：只追加这一条，不改原有人格设定 */
export const ANCHOR_FIX_RULE =
  '\n【必须重写】上一版只有心情或观点，没说清是什么事，观众看不懂。' +
  '这次第一句必须先交代这件事：谁/什么/在哪/做了什么、看到了什么，具体到完全不了解的人也能懂；' +
  '第二句再说你的态度。不要再用「有点闷/说不上来/心里空了一块」这种没有事的句子开头。';
