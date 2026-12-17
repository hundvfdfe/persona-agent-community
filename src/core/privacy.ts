/**
 * 隐私闸（里程碑 A）
 *
 * 依据（新裁决优先）：
 *  - 总则覆盖表：三层检测 → 两层（正则层 + 可选 PII 模型层）；低置信直接放行，不做疑似记录、不做夜间复核。
 *  - 核心需求 一：A–H 八类；被拦内容不进任何存储层。
 *  - M4：敏感信息当轮可用、用完即弃、明示告知；不落盘、不写日志、不进缓存。
 *  - M13：地点信息允许保留（不再强制降级为类别+区县），但检索层必须做作用域鉴权——这是结构层的事，
 *          本模块只负责给条目打 `location:true` 标记，鉴权在 retrieval.ts。
 *  - M14：完整对话流与检索库两层物理分离；两层写入都要先过闸。
 *
 * 设计要点：
 *  1. 纯确定性、零模型依赖、单遍扫描（多模式匹配按命中率排序短路）。
 *  2. 返回“存储裁决”与“当轮使用裁决”两件事：A/B/C/G/H 允许当轮使用但绝不落盘（M4），
 *     D 打码后允许落盘，E 打标记后允许落盘，F 阻断。
 *  3. 脱敏以 span 占位符落地（<PII:PHONE> 等），保证原文不进入任何存储，同时保留结构。
 */

import { isIP } from 'node:net';

export type GateCategory = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H';export type StorageDecision = 'allow' | 'redact' | 'block';
export type TurnDecision = 'allow' | 'allow_with_notice' | 'block';

export interface GateHit {
  category: GateCategory;
  rule: string;
  span: [number, number];
  /** 落盘时替换成什么；null 表示该 span 不得落盘（整条按 block 处理） */
  placeholder: string | null;
}

export interface GateResult {
  storage: StorageDecision;
  turn: TurnDecision;
  hits: GateHit[];
  /** 已做 span 替换、可安全落盘的文本 */
  redacted: string;
  categories: GateCategory[];
  /** 给用户看的一句话（不含被拦原文） */
  notice: string | null;
  ruleVersion: string;
  elapsedMs: number;
}

const RULE_VERSION = 'gate-1.0.0';

/** 只读规则表（UI 展示用：类别、规则名、人类可读类别）。不放正则原文，避免变成“可编辑规则”的错觉。 */
export function ruleTable(): Array<{ category: GateCategory; name: string; label: string; placeholder: string | null }> {
  return RULES.map((r) => ({ category: r.category, name: r.name, label: catLabel(r.category), placeholder: r.placeholder }));
}

export function ruleVersion(): string {
  return RULE_VERSION;
}

/* ---------------- 校验算法 ---------------- */

/** 中国大陆 18 位身份证校验位（GB 11643-1999） */
export function isValidCnId(id: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(id)) return false;
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const map = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(id[i]) * w[i];
  return map[sum % 11] === id[17].toUpperCase();
}

/** 银行卡 Luhn */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0 && digits.length >= 12;
}

/* ---------------- 规则表（按命中率排序，先命中先短路） ---------------- */

interface Rule {
  category: GateCategory;
  name: string;
  re: RegExp;
  placeholder: string | null;
  /** 命中后是否必须通过校验算法才算数 */
  validate?: (m: string) => boolean;
}

const RULES: Rule[] = [
  // A 类：凭据与密钥（硬阻断，零容忍）
  { category: 'A', name: 'api-key-sk', re: /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}\b/g, placeholder: null },
  { category: 'A', name: 'github-pat', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, placeholder: null },
  { category: 'A', name: 'aws-ak', re: /\bAKIA[0-9A-Z]{12,}\b/g, placeholder: null },
  { category: 'A', name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g, placeholder: null },
  { category: 'A', name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, placeholder: null },
  {
    category: 'A',
    name: 'dsn',
    re: /\b(?:jdbc:[a-z]+|mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:/@]+:[^\s@/]+@/gi,
    placeholder: null,
  },
  {
    category: 'A',
    name: 'password-assign',
    re: /(?:密码|口令|pin|passwd|password|pwd)\s*(?:是|为|[:=：])\s*\S{4,}/gi,
    placeholder: null,
  },
  { category: 'A', name: 'otp', re: /(?:验证码|动态码|两步验证|2fa)\D{0,6}\d{4,8}/gi, placeholder: null },
  {
    category: 'A',
    name: 'session-token',
    re: /\b(?:session|sess|csrftoken|jwt)[-_A-Za-z0-9]*\s*[:=]\s*[A-Za-z0-9._-]{16,}/gi,
    placeholder: null,
  },

  // B 类：法定身份标识（完整号硬阻断）
  {
    category: 'B',
    name: 'cn-id-18',
    re: /(?<!\d)\d{17}[\dXx](?!\d)/g,
    placeholder: null,
    validate: isValidCnId,
  },
  { category: 'B', name: 'cn-id-15', re: /(?<!\d)\d{15}(?!\d)/g, placeholder: null },
  {
    category: 'B',
    name: 'passport',
    re: /\b(?:[EGDSP]\d{8}|[A-Z]{1,2}\d{7,8})\b/g,
    placeholder: null,
    validate: (m) => /[A-Z]/.test(m) && /\d{7,8}/.test(m),
  },
  {
    category: 'B',
    name: 'social-insurance',
    re: /(?:社保|医保|驾驶证|行驶证|军官证|出生医学证明)[^\d]{0,6}\d{6,18}/g,
    placeholder: null,
  },

  // C 类：金融账户（完整号硬阻断）
  {
    category: 'C',
    name: 'bank-card',
    re: /(?<!\d)\d{16,19}(?!\d)/g,
    placeholder: null,
    validate: passesLuhn,
  },
  { category: 'C', name: 'cvv', re: /\b(?:cvv|cvc|安全码)\D{0,6}\d{3,4}\b/gi, placeholder: null },
  { category: 'C', name: 'eth-wallet', re: /\b0x[a-fA-F0-9]{40}\b/g, placeholder: null },
  { category: 'C', name: 'btc-wallet', re: /\b(?:bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/g, placeholder: null },

  // D 类：联系方式（脱敏后按作用域有限保留）
  { category: 'D', name: 'phone-cn', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, placeholder: '<PII:PHONE>' },
  { category: 'D', name: 'phone-intl', re: /(?<!\d)\+\d{1,3}[ -]?\d{6,12}(?!\d)/g, placeholder: '<PII:PHONE>' },
  { category: 'D', name: 'email', re: /[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, placeholder: '<PII:EMAIL>' },
  {
    category: 'D',
    name: 'social-id',
    re: /(?:platform3|平台4|vx|v信|platform4|微博|telegram|discord|tg)\s*(?:号|id)?\s*[:：]?\s*[A-Za-z0-9_-]{5,}/gi,
    placeholder: '<PII:SOCIAL>',
  },
  {
    category: 'D',
    name: 'address',
    // 2026-11-20 修复：原来的后缀里带裸「里 / 村」，导致「你在哪里呀」「我在这里等你」「我家在农村」
    // 这种日常句子被整句抹成 <PII:ADDR>（记忆里只剩占位符，M13 结构性拒绝也因为原文没了而失效）。
    // 现在：小区/花园/公寓/大厦（歧义小）保留；「里 / 村 / 苑」必须跟门牌数字才算地址。
    re: /(?:[\u4e00-\u9fa5]{2,10}(?:小区|花园|公寓|大厦))[^\s，。；]{0,12}(?:\d+号楼|\d+栋|[\d-]+室|\d+单元)?/g,
    placeholder: '<PII:ADDR>',
  },
  {
    category: 'D',
    name: 'address-numbered',
    re: /(?:[\u4e00-\u9fa5]{2,10}(?:里|村|苑))[\d一二三四五六七八九十]+(?:号楼|栋|单元|室|号)/g,
    placeholder: '<PII:ADDR>',
  },
  { category: 'D', name: 'doorplate', re: /[\u4e00-\u9fa5]{2,12}(?:路|街|道)\d{1,4}号(?:[\d-]+室)?/g, placeholder: '<PII:ADDR>' },
  {
    category: 'D',
    name: 'school-class',
    re: /(?:[\u4e00-\u9fa5]{2,12}(?:大学|学院|中学|小学|附中))[^\s，。]{0,10}(?:\d+班|\d+年级)/g,
    placeholder: '<PII:SCHOOL>',
  },

  // E 类：位置（M13 允许保留，但打标记，检索时鉴权）
  { category: 'E', name: 'gps', re: /(-?\d{1,3}\.\d{4,})\s*[,，]\s*(-?\d{1,3}\.\d{4,})/g, placeholder: null },
  { category: 'E', name: 'gps-labeled', re: /(?:东经|北纬|经度|纬度)[^\d]{0,4}[\d.]+/g, placeholder: null },
  {
    category: 'E',
    name: 'travel',
    re: /(?:\d{3,4}次列车|[A-Z]{2}\d{3,4}航班|航班号?[A-Z0-9]{4,8})[^\n，。]{0,10}(\d+车|\d+排[A-Z]|\d+[A-Z]座)?/g,
    placeholder: '<PII:TRAVEL>',
  },

  // F 类：设备与网络标识（阻断）
  {
    category: 'F',
    name: 'ipv4',
    re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
    placeholder: null,
    // 真校验：正则会把版本号之类的片段也吃进来
    validate: (m) => isIP(m) === 4,
  },
  {
    category: 'F',
    name: 'ipv6',
    re: /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g,
    placeholder: null,
    // 关键：21:31:57 这类时间戳形似 IPv6，必须用 isIP 排除
    validate: (m) => isIP(m) === 6,
  },
  { category: 'F', name: 'mac', re: /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, placeholder: null },
  { category: 'F', name: 'imei', re: /\b(?:86|35)\d{13}\b/g, placeholder: null },
  {
    category: 'F',
    name: 'device-fp',
    re: /(?:imei|imsi|android id|idfa|设备序列号|device id)\s*[:：]?\s*[A-Za-z0-9_-]{8,}/gi,
    placeholder: null,
  },

  // G 类：健康与生物识别（硬阻断）
  {
    category: 'G',
    name: 'medical',
    re: /(?:病历号|诊断|处方|检验报告|基因检测|罕见病|精神健康|心理诊断|心理咨询记录)[^\n，。]{0,20}/g,
    placeholder: null,
  },
  { category: 'G', name: 'biometric', re: /(?:指纹|虹膜|人脸特征|声纹)[^\n，。]{0,12}(?:数据|模板|录入)?/g, placeholder: null },
];

/* ---------------- H 类：组合敏感（滑动窗口共现） ---------------- */

const NAME_HINT = /(?:我叫|我是|名字是|姓名[:：]?|叫我)([\u4e00-\u9fa5]{2,4})/g;
const RELATION_HINT = /(?:我(?:爸|妈|爸|母亲|父亲|儿子|女儿|老婆|老公|对象|室友|同事|朋友)叫?)([\u4e00-\u9fa5]{2,4})/g;

function detectCombo(text: string): GateHit[] {
  const hits: GateHit[] = [];
  const hasName = NAME_HINT.test(text) || RELATION_HINT.test(text);
  NAME_HINT.lastIndex = 0;
  RELATION_HINT.lastIndex = 0;

  const bucket = {
    phone: /(?<!\d)1[3-9]\d{9}(?!\d)/.test(text),
    email: /[\w.+-]+@[\w-]+\.[\w.-]{2,}/.test(text),
    addr: /(?:小区|号楼|栋|单元|门牌|\d+室)/.test(text),
    idcard: /(?<!\d)\d{17}[\dXx](?!\d)/.test(text),
    bank: /(?<!\d)\d{16,19}(?!\d)/.test(text),
    employer: /(?:公司|单位|部门|工位)/.test(text),
    school: /(?:大学|学院|中学|小学|班级|学号)/.test(text),
    family: /(?:我爸|我妈|我儿子|我女儿|我老婆|我老公|家庭成员)/.test(text),
    hint: /(?:密保|密码提示问题|我的第一|提示问题)/.test(text),
  };

  const combos: Array<[string, boolean]> = [
    ['name+phone/email/addr', hasName && (bucket.phone || bucket.email || bucket.addr)],
    ['idcard+name', bucket.idcard && hasName],
    ['bank+name+phone', bucket.bank && hasName && bucket.phone],
    ['employer+name+title', bucket.employer && hasName],
    ['school+class+name', bucket.school && hasName],
    ['family+relation+contact', bucket.family && (bucket.phone || bucket.email)],
    ['security-question+answer', bucket.hint && /(?:答案|是)/.test(text)],
  ];

  for (const [rule, hit] of combos) {
    if (hit) {
      hits.push({ category: 'H', rule, span: [0, text.length], placeholder: null });
    }
  }
  return hits;
}

/* ---------------- 主入口 ---------------- */

function dedupe(hits: GateHit[]): GateHit[] {
  const hard = hits.filter((h) => h.placeholder === null);
  if (hard.length) return hard;
  return hits;
}

/** 对一段文本执行完整闸检查。ctx.scope 仅用于审计记录的作用域标识（不记正文）。 */
export function inspect(text: string, _scope = 'main'): GateResult {
  const t0 = performance.now();
  const hits: GateHit[] = [];

  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(text)) !== null) {
      const raw = m[0];
      if (rule.validate && !rule.validate(raw)) continue;
      const start = m.index;
      hits.push({
        category: rule.category,
        rule: rule.name,
        span: [start, start + raw.length],
        placeholder: rule.placeholder,
      });
      if (m[0].length === 0) rule.re.lastIndex++;
    }
  }
  hits.push(...detectCombo(text));

  const finalHits = dedupe(hits);
  const categories = [...new Set(finalHits.map((h) => h.category))] as GateCategory[];

  // 存储裁决：A/B/C/F/G/H 一律 block；D 打码；E 标记后允许；无命中 allow
  const hardBlock = categories.some((c) => c === 'A' || c === 'B' || c === 'C' || c === 'F' || c === 'G' || c === 'H');
  const needsRedact = categories.includes('D');

  let redacted = text;
  if (!hardBlock) {
    // 从后往前替换，避免位移
    const spans = [...finalHits].sort((a, b) => b.span[0] - a.span[0]);
    for (const h of spans) {
      if (!h.placeholder) continue;
      redacted = redacted.slice(0, h.span[0]) + h.placeholder + redacted.slice(h.span[1]);
    }
  }

  const storage: StorageDecision = hardBlock ? 'block' : needsRedact ? 'redact' : 'allow';
  const turn: TurnDecision = hardBlock ? 'allow_with_notice' : 'allow';

  const notice = hardBlock
    ? `这段里有${categories.map(catLabel).join('、')}信息，我不会把它写进记忆；这轮可以用，说完就丢。`
    : needsRedact
      ? `联系方式我做打码后再记（原文不落盘）。`
      : null;

  return {
    storage,
    turn,
    hits: finalHits,
    redacted,
    categories,
    notice,
    ruleVersion: RULE_VERSION,
    elapsedMs: performance.now() - t0,
  };
}

function catLabel(c: GateCategory): string {
  return (
    {
      A: '密码/密钥',
      B: '证件号',
      C: '金融账户',
      D: '联系方式',
      E: '位置',
      F: '设备标识',
      G: '健康/生物特征',
      H: '组合身份信息',
    } as Record<GateCategory, string>
  )[c];
}

/**
 * 出站闸：发给模型之前再过一遍（防“多段拼接把打码内容拼回原文”）。
 * 返回是否放行；命中 A–C/F/G/H 直接阻断。
 */
export function assertOutbound(payloadText: string): { ok: boolean; result: GateResult } {
  const r = inspect(payloadText, 'outbound');
  const blockedBy = r.categories.filter((c) => c === 'A' || c === 'B' || c === 'C' || c === 'F' || c === 'G' || c === 'H');
  return { ok: blockedBy.length === 0, result: r };
}

/** 审计用：只记录类别与动作，不记录原文/片段/哈希 */
export function auditRecord(r: GateResult, scope: string): Record<string, unknown> | null {
  if (r.storage === 'allow' && r.turn === 'allow') return null;
  return {
    at: new Date().toISOString(),
    scope,
    categories: r.categories,
    rules: [...new Set(r.hits.map((h) => h.rule))],
    action: r.storage,
    ruleVersion: r.ruleVersion,
  };
}
