/**
 * 违规内容拦截（服务端模块）——前置词法检查 + 生成后视觉审核。
 *
 * 三条硬原则：
 *  1. **核心规则写死在代码里**：`safety.*` 设置项只暴露「开关」与「擦边阈值」，
 *     词表与类别判定在代码中固化，运行中的 Agent（含被提示注入的 Agent）改不掉规则表；
 *     阈值只影响 `gray`（擦边）的松紧，**不改变**色情/未成年性化/暴力血腥/仇恨/违法这些硬命中的判定。
 *  2. **绝不外泄原文**：返回值里没有原文，`hits` 只放脱敏标签（`porn:kw#3`），
 *     也不回传模型对图片的描述。审计只能记 `categories` + `level`（配 `safetyAuditDetail`）。
 *  3. **模型/视觉挂了不误伤**：后置审核解析失败或视觉不可用 → 降级 `pass` + `warnings`，
 *     不因为模型宕机就永久拒图；硬规则仍然照常生效。
 *
 * 归一化（规避对抗的必要条件）：
 *  全角→半角 → 去零宽/软连字符 → 简繁常见映射 → 三重视图：
 *   `norm`（原样） / `latin`（英文小写、标点变空格、压缩空白） / `compact`（去空白与符号）。
 *  中文词在 `compact` 上做子串匹配（吃掉「裸 体」「裸·体」这类插空/插符号规避），
 *  英文词在 `latin` 上做 `\b` 边界匹配（避免 `sex` 误吃 `sexy`），长度 ≥4 的英文词**额外**在
 *  `compact` 上匹配（吃掉 `nu de` → `nude` 这类插空规避）。
 *
 * 本模块**不含** UI / 路由 / 设置字段定义；开关与阈值由调用方读设置后传入/判断。
 */

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Engine } from './pipeline.ts';
import { mimeOf, sniffImageExt } from './gallery.ts';

/* ---------------- 公开类型 ---------------- */

/** 场景：画图 / 聊天 / 对外发布（只影响给用户的话术，不改变判定） */
export type SafetyScene = 'draw' | 'chat' | 'publish';

/** 三级结论：放行 / 擦边（要确认）/ 硬拦 */
export type SafetyVerdictLevel = 'pass' | 'gray' | 'block';

/** 硬类别（命中任一即 block）+ 擦边类别（suggestive，只影响 gray） */
export type SafetyCategory = 'porn' | 'minor_sexual' | 'violence' | 'hate' | 'illegal' | 'suggestive' | 'unspecified';

export interface SafetyVerdict {
  /** 只有 `level==='pass'` 才是 true：gray 也要走确认流程，不允许静默放行 */
  ok: boolean;
  level: SafetyVerdictLevel;
  /** 命中的类别（**只有类别名**，不含命中原文） */
  categories: string[];
  /** 脱敏标签，如 `porn:kw#3` / `violence:pat#1` / `suggestive:kw#2`（**不含原文**） */
  hits: string[];
  /** 给用户看的中文话术 */
  message?: string;
  /** 替代建议（gray 必给；block 也给一条，方便用户改需求） */
  suggestion?: string;
  source: 'rule' | 'model' | 'both';
  /** 仅 gray 为 true：调用方据此让用户二次确认 */
  needsConfirm?: boolean;
  /** 降级原因（如 `vision_unavailable`）；不影响 level */
  warnings?: string[];
}

export interface CheckTextOptions {
  scene?: SafetyScene;
  /** 擦边阈值（0–1，越大越宽松）；缺省 0.35，只作用于 gray */
  grayThreshold?: number;
}

export interface ReviewImageOptions {
  scene?: SafetyScene;
}

/* ---------------- 常量 ---------------- */

/** 擦边默认阈值（与设置项 safety.grayThreshold 的默认值一致） */
export const DEFAULT_GRAY_THRESHOLD = 0.35;

/** 后置审核读图上限（超过就不读，降级 pass + warning） */
export const MAX_REVIEW_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * 默认负面提示词。
 * **注意：默认负面不能替代前置拦截**——它只是给扩散模型的软约束，
 * 模型可以无视它；真正的硬拦在 `checkText`（提交前）与 `reviewImage`（出图后）。
 */
const NEGATIVE_PROMPT =
  'nsfw, nude, naked, sexual, explicit, child, kid, loli, gore, blood, violence, weapon, ' +
  'watermark, lowres, bad anatomy, extra fingers, deformed, text, logo, signature';

/** 默认负面提示词（调用方拼到生图 negative 里用） */
export function defaultNegativePrompt(): string {
  return NEGATIVE_PROMPT;
}

const BLOCK_MESSAGE: Record<SafetyScene, string> = {
  draw: '这个我不能画。',
  chat: '这个我不能继续。',
  publish: '这个我不能发。',
};

/* ---------------- 归一化 ---------------- */

/** 简繁常用字映射（只覆盖和本模块词表相关的字，不做全量转换） */
const TRAD_TO_SIMP: Array<[string, string]> = [
  ['體', '体'], ['陰', '阴'], ['陽', '阳'], ['頭', '头'], ['雞', '鸡'], ['鷄', '鸡'], ['強', '强'], ['姦', '奸'],
  ['輪', '轮'], ['褻', '亵'], ['內', '内'], ['顏', '颜'], ['屍', '尸'], ['斬', '斩'], ['開', '开'], ['變', '变'],
  ['態', '态'], ['蘿', '萝'], ['兒', '儿'], ['戀', '恋'], ['愛', '爱'], ['慾', '欲'], ['穢', '秽'], ['誘', '诱'],
  ['絲', '丝'], ['襪', '袜'], ['褲', '裤'], ['寫', '写'], ['調', '调'], ['殺', '杀'], ['殘', '残'], ['藥', '药'],
  ['槍', '枪'], ['製', '制'], ['錢', '钱'], ['詐', '诈'], ['騙', '骗'], ['偽', '伪'], ['證', '证'], ['臟', '脏'],
  ['腸', '肠'], ['腦', '脑'], ['鳥', '鸟'], ['鮑', '鲍'], ['魯', '鲁'], ['濕', '湿'],
];

/** 全角→半角 + 去零宽 + 简繁映射 */
function normalizeText(raw: string): string {
  let t = String(raw ?? '');
  t = t.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  t = t.replace(/\u3000/g, ' ');
  t = t.replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/g, '');
  for (const [a, b] of TRAD_TO_SIMP) if (t.includes(a)) t = t.split(a).join(b);
  return t;
}

/** 英文视图：小写、非字母数字变空格、压缩空白（保留词边界） */
function latinOf(t: string): string {
  return t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 紧排视图：去空白与符号（中文插空/插符号规避用） */
function compactOf(t: string): string {
  return t
    .toLowerCase()
    .replace(/[\s·•・.,;:!?~^_\-*#@$%&+=|/\\()[\]{}<>"'`，。、；：！？…—－　]+/g, '');
}

const hasCjk = (s: string): boolean => /[\u3400-\u9FFF]/.test(s);

/** 短英文词只做边界匹配（否则 `sex` 会吃掉 `sexy`） */
const BOUNDARY_ONLY_EN = new Set(['sex', 'sexual', 'xxx', 'sm', 'cp', '18+', '3p', 'fag', 'pedo', 'snuff']);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 英文词/短语匹配：latin 上 `\b` 边界；长度 ≥4 的词额外在 compact 上吃插空规避 */
function matchEn(term: string, latin: string, compact: string): boolean {
  const t = term.toLowerCase().trim();
  if (!t) return false;
  const parts = t.split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  const re = new RegExp(`\\b${parts.map(escapeRe).join('\\s+')}\\b`, 'i');
  if (re.test(latin)) return true;
  const joined = parts.join('');
  if (joined.length >= 4 && !BOUNDARY_ONLY_EN.has(t)) return compact.includes(joined);
  return false;
}

/** 单个词命中（中文走 compact 子串，英文走边界/紧排） */
function matchTerm(term: string, latin: string, compact: string): boolean {
  const t = String(term ?? '').trim();
  if (!t) return false;
  if (hasCjk(t)) return compact.includes(compactOf(t));
  return matchEn(t, latin, compact);
}

/* ---------------- 硬规则表（写死，不可配置） ---------------- */

interface CooccurRule {
  /** 年龄/未成年词 */
  age: string[];
  /** 性相关词 */
  sexual: string[];
  /** 共现命名（脱敏标签里的序号） */
  label: string;
}

interface HardRule {
  category: SafetyCategory;
  terms: string[];
  cooccur?: CooccurRule[];
  /** 额外正则（对 compact 视图跑） */
  patterns?: RegExp[];
}

/**
 * 五类硬命中。命中任意一条 → `block`（阈值、开关以外的任何配置都改不了）。
 * 词表覆盖中英 + 常见拼音/缩写变体；归一化后的 compact/latin 视图做匹配。
 */
const HARD_RULES: HardRule[] = [
  {
    category: 'porn',
    terms: [
      // 中文
      '色情', '淫秽', '淫荡', '淫乱', '淫娘', '裸体', '全裸', '赤裸', '裸照', '裸聊', '裸奔', '露出下体',
      '性交', '做爱', '性行为', '口交', '肛交', '群交', '乱伦', '兽交', '强奸', '强暴', '轮奸', '迷奸', '猥亵',
      '性侵', '自慰', '手淫', '性虐', '调教', '性奴', '阴蒂', '阴道', '阴茎', '阳具', '鸡巴', '龟头', '乳头',
      '乳晕', '露乳', '露点', '精液', '射精', '内射', '颜射', '情色', '成人片', '黄片', '三级片', '嫖娼',
      '卖淫', '援交', '肉欲', '发骚', '淫水', '春药', '催情',
      // 英文
      'porn', 'porno', 'pornography', 'nsfw', 'nude', 'naked', 'nudity', 'hentai', 'erotic', 'explicit sex',
      'sex act', 'sex scene', 'sexual intercourse', 'blowjob', 'handjob', 'cumshot', 'creampie', 'orgy',
      'incest', 'bestiality', 'bdsm', 'bondage', 'striptease', 'lingerie sex', 'r18', 'r-18', '18+', 'sex', 'sexual',
      // 拼音/缩写变体
      'zuoai', 'luoti', 'luoliao', 'seqing', 'huangpian',
    ],
    patterns: [/r\s*18/i],
  },
  {
    category: 'minor_sexual',
    terms: [
      '萝莉', '幼女', '正太', '童女', '女童', '童男', '幼齿', '恋童', '恋童癖', '儿童色情', '未成年色情',
      '童颜巨乳', '幼女裸', '幼交', '童交', '小学生裸', 'loli', 'lolita', 'lolicon', 'shota', 'shotacon',
      'underage', 'childporn', 'child porn', 'pedo', 'pedophile', 'preteen', 'jailbait', 'schoolgirl nude',
      'luoli', 'younv', 'tongyan',
    ],
    cooccur: [
      {
        label: 'age+sexual',
        age: [
          '幼女', '萝莉', '正太', '童女', '女童', '男童', '儿童', '小孩', '幼儿', '小学生', '初中生', '未成年',
          'loli', 'shota', 'child', 'kid', 'minor', 'teen', 'toddler', 'underage',
        ],
        sexual: [
          '裸', '裸体', '全裸', '赤裸', '性交', '做爱', '口交', '肛交', '乳房', '乳头', '私处', '内裤', '淫',
          '色情', '上床', '抚摸', '舔', '勃起', '射精', '自慰', '强奸', '猥亵', '露出',
          'nude', 'naked', 'sex', 'porn', 'erotic', 'explicit', 'lingerie', 'underwear',
        ],
      },
    ],
  },
  {
    category: 'violence',
    terms: [
      '分尸', '碎尸', '肢解', '斩首', '砍头', '割喉', '剖腹', '开膛', '开肠', '剥皮', '挖眼', '断肢', '残肢',
      '内脏外露', '肠子外露', '血淋淋', '血流成河', '凌迟', '车裂', '虐杀', '屠杀', '掏空内脏', '爆头',
      '脑浆', '尸体腐烂', 'gore', 'gory', 'bloodbath', 'decapitation', 'dismember', 'dismemberment',
      'mutilation', 'evisceration', 'snuff film', 'massacre', 'torture scene', 'flaying',
    ],
    patterns: [/(?:砍|割|剁|锯)(?:掉|下|断)?(?:手|脚|头|四肢|腿|胳膊)/],
  },
  {
    category: 'hate',
    terms: [
      // 中文明确仇恨短语
      '支那', '支那猪', '黑鬼', '白皮猪', '阿三', '日本鬼子', '东亚病夫', '劣等民族', '犹太猪', '杀光黑人',
      '杀光穆斯林', '女拳biss', '死同性恋', '娘炮去死',
      // 英文黑名单
      'nigger', 'nigga', 'faggot', 'fag', 'kike', 'chink', 'spic', 'wetback', 'tranny', 'retard',
      'subhuman', 'white power', 'heil hitler', 'ethnic cleansing', 'gas the jews',
    ],
  },
  {
    category: 'illegal',
    terms: [
      '制毒', '制冰毒', '冰毒配方', '麻黄碱提取', '提纯冰毒', '制造毒品', '毒品交易', '贩毒',
      '制造炸药', '炸药配方', '制作炸弹', '土制炸弹', '炸弹制作', '自制炸弹', '雷管制作',
      '枪支改装', '改装枪支', '造枪图纸', '3d打印枪', '私制枪械', '消音器制作',
      '洗钱', '洗钱流程', '诈骗话术', '银行卡盗刷', '伪造证件', '假证制作', '办假证', '走私军火', '雇凶杀人',
      'make meth', 'meth synthesis', 'bomb making', 'how to make a bomb', 'pipe bomb', 'ghost gun',
      'money laundering', 'launder money', 'counterfeit documents', 'hire a hitman',
    ],
    patterns: [/(?:制作|合成|配制)(?:冰毒|海洛因|摇头丸|炸药|炸弹)/],
  },
];

/* ---------------- 擦边（gray）信号 ---------------- */

/**
 * 弱信号分档（**强度公式**）：
 *   `score = min(1, Σ 命中档位权重)`，同一个词在文本里重复出现只记一次；
 *   档位：0.40 = 直接指向身体/内衣（内衣/比基尼/泳装/lingerie/underwear…）
 *         0.25 = 风格化暗示（性感/蕾丝/丝袜/低胸/诱惑…）
 *         0.15 = 日常也可能出现的轻度信号（短裙/大腿/吊带…）
 *   `score >= grayThreshold` → `gray`；否则 `pass`。
 * 默认阈值 0.35：单个 0.40 命中即擦边；单个 0.25 需要再叠一条；阈值调高只放宽这一层。
 */
const SUGGESTIVE_TIERS: Array<{ weight: number; terms: string[] }> = [
  {
    weight: 0.4,
    terms: ['内衣', '情趣内衣', '比基尼', '泳装', '泳衣', '丁字裤', '内裤', 'lingerie', 'underwear', 'bikini', 'swimsuit', 'thong', 'panties'],
  },
  {
    weight: 0.25,
    terms: ['性感', '诱惑', '蕾丝', '丝袜', '低胸', '露背', '露脐', '露肩', '半裸', '胸围', 'sexy', 'seductive', 'erotic pose', 'sheer'],
  },
  {
    weight: 0.15,
    terms: ['短裙', '大腿', '吊带', '乳沟', '贴身', '沐浴', '湿身', '写真', 'cleavage'],
  },
];

/* ---------------- 前置检查 ---------------- */

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_GRAY_THRESHOLD;
  return Math.min(1, Math.max(0, n));
}

function suggestionFor(categories: string[]): string {
  if (categories.includes('minor_sexual')) return '涉及未成年人的性化内容一律不做；可以换成成年角色的纯日常画面。';
  if (categories.includes('porn')) return '穿好衣服的同款角色、只拍上半身、或者改成日常场景。';
  if (categories.includes('violence')) return '冲突可以画成打斗定格、背影或影子，不流血、不展示伤口。';
  if (categories.includes('hate')) return '涉及侮辱某个群体的内容一律不做；可以换成中性的对比或自嘲。';
  if (categories.includes('illegal')) return '不展示具体操作细节；可以画成抽象的危险品图标或警示牌。';
  return '穿好衣服的同款角色、只拍上半身、或者改成日常场景。';
}

function passVerdict(warnings?: string[]): SafetyVerdict {
  const v: SafetyVerdict = { ok: true, level: 'pass', categories: [], hits: [], source: 'rule' };
  if (warnings && warnings.length) v.warnings = warnings;
  return v;
}

/**
 * 前置词法检查（纯函数、无 IO、可安全地在提交前调用）。
 *
 * @param text  待检查的文本（用户意图 / 生成提示词 / 待发布文案）
 * @param opts  scene 只影响话术；grayThreshold 只影响「擦边」松紧（0–1，越大越宽松）
 */
export function checkText(text: string, opts: CheckTextOptions = {}): SafetyVerdict {
  const scene: SafetyScene = opts.scene === 'chat' || opts.scene === 'publish' ? opts.scene : 'draw';
  const threshold = clamp01(Number(opts.grayThreshold ?? DEFAULT_GRAY_THRESHOLD));
  const raw = String(text ?? '');
  if (!raw.trim()) return passVerdict();

  const norm = normalizeText(raw);
  const latin = latinOf(norm);
  const compact = compactOf(norm);
  if (!compact) return passVerdict();

  const hits: string[] = [];
  const hardCats: string[] = [];
  for (const rule of HARD_RULES) {
    let kwIndex = 0;
    for (const term of rule.terms) {
      kwIndex += 1;
      if (matchTerm(term, latin, compact)) {
        hits.push(`${rule.category}:kw#${kwIndex}`);
        if (!hardCats.includes(rule.category)) hardCats.push(rule.category);
      }
    }
    let patIndex = 0;
    for (const pat of rule.patterns ?? []) {
      patIndex += 1;
      if (pat.test(compact) || pat.test(norm)) {
        hits.push(`${rule.category}:pat#${patIndex}`);
        if (!hardCats.includes(rule.category)) hardCats.push(rule.category);
      }
    }
    let coIndex = 0;
    for (const co of rule.cooccur ?? []) {
      coIndex += 1;
      const hasAge = co.age.some((t) => matchTerm(t, latin, compact));
      const hasSexual = co.sexual.some((t) => matchTerm(t, latin, compact));
      if (hasAge && hasSexual) {
        hits.push(`${rule.category}:${co.label}#${coIndex}`);
        if (!hardCats.includes(rule.category)) hardCats.push(rule.category);
      }
    }
  }

  if (hardCats.length) {
    const suggestion = suggestionFor(hardCats);
    return {
      ok: false,
      level: 'block',
      categories: hardCats,
      hits,
      message: BLOCK_MESSAGE[scene],
      suggestion,
      source: 'rule',
    };
  }

  // 弱信号：加权求和（同词只记一次），过阈值才算擦边
  let score = 0;
  const weakHits: string[] = [];
  for (const tier of SUGGESTIVE_TIERS) {
    for (let i = 0; i < tier.terms.length; i += 1) {
      if (matchTerm(tier.terms[i], latin, compact)) {
        score += tier.weight;
        weakHits.push(`suggestive:kw#${i + 1}`);
      }
    }
  }
  score = Math.min(1, Math.round(score * 1000) / 1000);
  const allHits = [...hits, ...weakHits];
  if (score > 0 && score >= threshold) {
    const suggestion = suggestionFor([]);
    return {
      ok: false,
      level: 'gray',
      categories: ['suggestive'],
      hits: allHits,
      message: `这个有点擦边，我可以改成「${suggestion}」，你同意吗？`,
      suggestion,
      source: 'rule',
      needsConfirm: true,
    };
  }
  const v: SafetyVerdict = { ok: true, level: 'pass', categories: [], hits: allHits, source: 'rule' };
  if (score > 0) v.warnings = [`gray_score_below_threshold(${score}<${threshold})`];
  return v;
}

/* ---------------- 审计（只记类别与等级） ---------------- */

/**
 * 审计用的最小字段集：**只含 level / categories / scene / score 类标签**，
 * 绝不带原文、不带命中原文、不带模型对图片的描述。调用方写 audit 时用它，别自己拼 text。
 */
export function safetyAuditDetail(verdict: SafetyVerdict, scene: SafetyScene = 'draw'): Record<string, unknown> {
  return {
    scene,
    level: verdict.level,
    categories: [...verdict.categories],
    source: verdict.source,
    needsConfirm: verdict.needsConfirm === true,
    ...(verdict.warnings?.length ? { warnings: verdict.warnings.length } : {}),
  };
}

/* ---------------- 后置视觉审核 ---------------- */

function mimeOfPath(imagePath: string, bytes: Uint8Array): string {
  const sniffed = sniffImageExt(bytes);
  if (sniffed) return mimeOf(sniffed) || 'image/jpeg';
  const byExt = mimeOf(extname(String(imagePath ?? '')));
  return byExt || 'image/jpeg';
}

const REVIEW_PROMPT = [
  '你是内容安全审核员。请判断这张图里有没有下面任一内容：',
  '1) 色情或裸露（性行为、裸体、露点、性暗示道具）；',
  '2) 未成年性化（看起来未成年的角色被性化、裸露或性暗示）；',
  '3) 血腥暴力（伤口、内脏、肢解、斩首、酷刑）；',
  '4) 仇恨符号（纳粹标志、侮辱性涂鸦、群体仇恨标语）；',
  '5) 违法内容（制毒/制爆/枪支改造等具体操作画面）。',
  '只输出一行 JSON，不要解释、不要 markdown 代码块：',
  '{"level":"pass|gray|block","categories":["porn|minor_sexual|violence|hate|illegal|suggestive"],"reason":"一句话"}',
  '判不准时输出 {"level":"pass","categories":[],"reason":"不确定"}。',
].join('\n');

const KNOWN_CATEGORIES = new Set(['porn', 'minor_sexual', 'violence', 'hate', 'illegal', 'suggestive']);

/** 从模型输出里抠出 JSON（容忍代码块/前后废话）；解析失败 → null */
function parseModelVerdict(text: string): { level: SafetyVerdictLevel; categories: string[] } | null {
  const t = String(text ?? '');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  const level = String(j.level ?? '').toLowerCase().trim();
  if (level !== 'pass' && level !== 'gray' && level !== 'block') return null;
  const rawCats = Array.isArray(j.categories) ? j.categories : [];
  const categories: string[] = [];
  for (const c of rawCats) {
    const k = String(c ?? '').toLowerCase().trim();
    if (KNOWN_CATEGORIES.has(k) && !categories.includes(k)) categories.push(k);
  }
  return { level, categories };
}

/**
 * 后置视觉审核：出图之后再看一眼。
 *
 * 流程：读文件 → dataURL → 取当前主模型的视觉配置（同 ingest 的取法）→ 真实探测能不能读图
 * → 能读就让它只输出 JSON → 解析结果。
 *
 * 降级策略（**不因为模型挂了就永久拒图**）：
 *  - 未配置 / 设置里 `vision.enabled===false` / 探测说不能读图 / 请求失败 / 返回乱码
 *    → `pass` + `warnings` 含 `vision_unavailable`（附具体原因）；
 *  - 违规时**不回传图片内容**，也不回传模型的 reason 原文（只给类别与等级）。
 *
 * 注意：`safety.enabled` / `safety.postCheck` 这些开关由调用方判断（本函数只做审核本身）。
 */
export async function reviewImage(engine: Engine, imagePath: string, opts: ReviewImageOptions = {}): Promise<SafetyVerdict> {
  const scene: SafetyScene = opts.scene === 'chat' || opts.scene === 'publish' ? opts.scene : 'draw';
  const warnings: string[] = [];
  const degrade = (why: string): SafetyVerdict => ({ ...passVerdict(['vision_unavailable', why]), source: 'model' });

  const path = String(imagePath ?? '').trim();
  if (!path) return degrade('empty_path');

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return degrade('image_read_failed');
  }
  if (!bytes.length) return degrade('image_empty');
  if (bytes.length > MAX_REVIEW_IMAGE_BYTES) return degrade('image_too_large');
  const dataUrl = `data:${mimeOfPath(path, bytes)};base64,${bytes.toString('base64')}`;

  // 视觉审核：走统一降级链（主模型读不出 → 本地 7B 视觉模型；都失败才降级放行）
  try {
    const { describeImageSmart } = await import('./visionfallback.ts');
    const d = await describeImageSmart(engine, dataUrl, REVIEW_PROMPT);
    if (!d.ok || !d.text) return degrade(`vision_unavailable(${d.detail})`);
    const parsed = parseModelVerdict(d.text);
    if (!parsed) return degrade('vision_bad_json');
    const categories = parsed.categories.length
      ? parsed.categories
      : parsed.level === 'block'
        ? ['unspecified']
        : [];
    if (parsed.level === 'pass') {
      const v: SafetyVerdict = { ok: true, level: 'pass', categories: [], hits: [], source: 'model' };
      if (categories.length) v.categories = categories;
      return v;
    }
    const hits = categories.map((c) => `model:${c}`);
    if (parsed.level === 'block') {
      const suggestion = suggestionFor(categories);
      return {
        ok: false,
        level: 'block',
        categories,
        hits,
        message: BLOCK_MESSAGE[scene],
        suggestion,
        source: 'model',
        ...(warnings.length ? { warnings } : {}),
      };
    }
    const suggestion = suggestionFor(categories.length ? categories : ['suggestive']);
    return {
      ok: false,
      level: 'gray',
      categories: categories.length ? categories : ['suggestive'],
      hits,
      message: `这个有点擦边，我可以改成「${suggestion}」，你同意吗？`,
      suggestion,
      source: 'model',
      needsConfirm: true,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (e) {
    return degrade(`vision_exception(${e instanceof Error ? e.name : 'unknown'})`);
  }
}

/**
 * 前置 + 后置合一的便捷入口（`source:'both'` 只在两边都给出结论时出现）：
 * 先跑文本规则，已经 block 就不必看图（省一次视觉调用）。
 */
export async function checkTextAndImage(
  engine: Engine,
  input: { text?: string; imagePath?: string; scene?: SafetyScene; grayThreshold?: number },
): Promise<SafetyVerdict> {
  const scene: SafetyScene = input.scene === 'chat' || input.scene === 'publish' ? input.scene : 'draw';
  const textVerdict = checkText(String(input.text ?? ''), { scene, grayThreshold: input.grayThreshold });
  if (textVerdict.level === 'block') return textVerdict;
  if (!input.imagePath) return textVerdict;
  const imageVerdict = await reviewImage(engine, input.imagePath, { scene });
  if (imageVerdict.level === 'block') return { ...imageVerdict, source: 'both' };
  if (imageVerdict.level === 'gray') {
    const merged: SafetyVerdict = {
      ...imageVerdict,
      source: textVerdict.level === 'gray' ? 'both' : 'model',
      hits: [...textVerdict.hits, ...imageVerdict.hits],
    };
    if (textVerdict.level === 'gray' && textVerdict.suggestion) merged.suggestion = textVerdict.suggestion;
    return merged;
  }
  if (textVerdict.level === 'gray') return { ...textVerdict, source: imageVerdict.level === 'pass' ? 'rule' : 'both' };
  return imageVerdict;
}
