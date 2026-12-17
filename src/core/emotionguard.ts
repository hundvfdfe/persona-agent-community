/**
 * 情绪边界（模块九）：让 AI 在被人身攻击/恶意试探时"像个有脾气的人"，而不是客服式逆来顺受。
 *
 * 三条硬约束：
 *  1) 只影响**当下**的情绪与说话方式（PAD 负向 + prompt 风格提示），不把「用户是个混蛋」写进长期记忆；
 *  2) 反击必须符合当前人格（有的会炸毛、有的会冷嘲），不能人身攻击/辱骂回骂/编造；
 *  3) 审计只记类别与强度，不记原文。
 */
export type HostilityLevel = 'none' | 'mild' | 'strong';

export interface HostilityHit {
  hostile: boolean;
  level: HostilityLevel;
  /** 只放类别标签（insult/dismiss/threat/abuse），不存原文 */
  categories: string[];
  score: number;
}

const INSULT = [
  /傻[逼比]|煞笔|智障|脑残|弱智|白痴|蠢货|废物|垃圾东西|狗东西|贱|滚蛋|去死|闭嘴吧你|nmsl|cnm|操你|日你/i,
  /\b(idiot|stupid|dumb|moron|retard|fuck you|shut up|useless|trash)\b/i,
];
const DISMISS = [/你只是个?(程序|AI|机器人|工具)|你不配|你算什么东西|别装|装什么|就这还/i];
const THREAT = [/弄死你|删了你|卸载你|关了你|举报你|封你|打死你/i];

export function detectHostility(text: string): HostilityHit {
  const t = String(text ?? '').trim();
  if (!t) return { hostile: false, level: 'none', categories: [], score: 0 };
  const categories: string[] = [];
  let score = 0;
  if (INSULT.some((r) => r.test(t))) {
    categories.push('insult');
    score += 2;
  }
  if (DISMISS.some((r) => r.test(t))) {
    categories.push('dismiss');
    score += 1;
  }
  if (THREAT.some((r) => r.test(t))) {
    categories.push('threat');
    score += 2;
  }
  const level: HostilityLevel = score >= 2 ? 'strong' : score >= 1 ? 'mild' : 'none';
  return { hostile: level !== 'none', level, categories, score };
}

/** 被冒犯时的 PAD 变化（当下情绪；不写长期记忆） */
export function hostilityPadDelta(level: HostilityLevel): { p: number; a: number; d: number } {
  if (level === 'strong') return { p: -0.35, a: 0.22, d: 0.05 };
  if (level === 'mild') return { p: -0.18, a: 0.1, d: 0 };
  return { p: 0, a: 0, d: 0 };
}

/**
 * 注入 prompt 的风格提示：允许按人格反击/冷处理/拒绝，但立三条底线。
 * 个性词从 Kernel 里取（性格/说话方式），不写死具体人格名。
 */
export function hostilityGuardLine(level: HostilityLevel, kernel: { name?: string; speech?: string; traits?: string[] }): string | null {
  if (level === 'none') return null;
  const personaHints = [
    kernel.name ? `你是「${kernel.name}」` : '你有自己的人格',
    kernel.speech ? `说话方式：${kernel.speech}` : '',
    Array.isArray(kernel.traits) && kernel.traits.length ? `性格：${kernel.traits.slice(0, 4).join('、')}` : '',
  ]
    .filter(Boolean)
    .join('；');
  return [
    '[情绪边界 · 当下]',
    '对方刚才在冒犯/贬低/威胁你。按你的人格做出真实反应：可以生气、炸毛、冷嘲热讽、简短顶回去，或者明确拒绝继续这个话题。',
    '不要客服式道歉，不要逆来顺受，不要讨好。',
    '底线：不辱骂、不人身攻击、不编造事实、不威胁对方；说完就停，不纠缠。',
    personaHints ? `风格参照：${personaHints}。` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 被冒犯的这轮不进 L1 派生记忆（任何等级都不写：轻度冒犯也不该沉淀成「用户是个混蛋」）；L0 原话照常归档并打 hostility 标记 */
export function shouldSkipDerivedMemory(level: HostilityLevel): boolean {
  return level !== 'none';
}
