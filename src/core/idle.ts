/**
 * 自主能动性引擎（自由意志）：空闲时按 驱力 × PAD情绪 × 人格 × 记忆积压 动态掷骰。
 * 不设固定打卡：轮询只负责问「现在要不要想点事」，真正的选择由权重+随机决定。
 */

export type IdleChoice = 'idle' | 'watch' | 'organize' | 'talk' | 'express' | 'comment' | 'plan';

export interface IdleTrend {
  /** 最近 3 天平均愉悦度（-1..1） */
  avgP: number;
  /** 最近 3 天互动条数（近似） */
  interactions: number;
  /** 最近 3 天被冒犯次数 */
  hostility: number;
}

export interface IdleInput {
  /** 最近 3 天的状态趋势（有就据此微调权重，破掉机械打卡感） */
  trend?: IdleTrend;
  drives: Record<string, number>;
  emotion: { p?: number; a?: number; d?: number };
  /** 0..1：最近 24h 未整理的零碎记忆积压程度 */
  backlog: number;
  persona: { name?: string; curiosity?: number; social?: number; interests?: string[] };
  rest?: number;
  /** 0..1：当前「表达欲」= PAD × 表达驱力 × 人格（由 engine.evaluateExpressionDesire 计算） */
  expressionDesire?: number;
  /** 0..1：今天「还欠着一条评论」的程度（0=今天额度已用完，1=整天没动过且已到白天） */
  commentDue?: number;
  /** 0..1：今天「还没想过自己心里的事」的程度（0=今天已 plan 过/关掉了，1=一整天没想过） */
  planDue?: number;

  /**
   * 今天是什么日子（节日/生日）。传了就把「想发点什么」的权重抬起来——
   * 但抬权重不是硬发：仍然要过随机、冷却和后续的概率闸。
   */
  festival?: { names?: string[]; isBirthday?: boolean };

  /** 各动作的冷却截止时间（ms）；未到期的动作权重为 0 */
  cooldowns?: Partial<Record<IdleChoice, number>>;
  now?: number;
  /** 当前钟点（0–23）：夜里说话的门槛天然更高 */
  hour?: number;
  /** 清醒度 0..1（来自昼夜节律） */
  alertness?: number;
  /** 是否在作息睡眠窗内 */
  isNight?: boolean;
}

export interface IdleDecision {
  choice: IdleChoice;
  weights: Record<IdleChoice, number>;
  reason: string;
}

/** 权重决策：驱力高就偏向对应行为；再加 0.85–1.15 的随机扰动，避免可预测 */
export function decideIdle(input: IdleInput): IdleDecision {
  const d = input.drives ?? {};
  const emo = input.emotion ?? {};
  const rest = Number(input.rest ?? d.rest ?? 0.5);
  const social = Number(d.social ?? 0.5);
  const curiosity = Number(d.curiosity ?? 0.5);
  const achievement = Number(d.achievement ?? 0.5);
  const play = Number(d.play ?? 0.5);
  const arousal = Math.max(0, Number(emo.a ?? 0));
  const valence = Number(emo.p ?? 0);
  const backlog = Math.max(0, Math.min(1, input.backlog));
  const desire = Math.max(0, Math.min(1, Number(input.expressionDesire ?? 0)));
  // 人格真的参与决策：兴趣数量与社交/好奇心倾向改变「刷什么、找不找人说」的权重。
  const persona = input.persona ?? {};
  const pSocial = Number.isFinite(Number(persona.social)) ? Number(persona.social) : social;
  const pCuriosity = Number.isFinite(Number(persona.curiosity)) ? Number(persona.curiosity) : curiosity;
  const interestCount = Array.isArray(persona.interests) ? persona.interests.filter(Boolean).length : 0;
  const interestBoost = 0.12 * Math.min(1, interestCount / 6);

  const base: Record<IdleChoice, number> = {
    // 发呆不是失败选项：休息驱力高时它应该经常赢
    idle: 0.18 + 0.9 * rest,
    watch: 0.12 + 1.15 * curiosity + 0.25 * play + 0.15 * arousal + interestBoost + 0.18 * (pCuriosity - 0.5),
    organize: 0.1 + 0.95 * backlog + 0.3 * achievement + (valence < -0.2 ? 0.15 : 0),
    talk: 0.08 + 0.9 * social + (1 - rest) * 0.2 + 0.18 * (pSocial - 0.5),
    // 表达欲：开心/感慨/被认可时权重陡增；情绪平或疲惫时几乎不选（没有硬性次数上限）
    express: 0.03 + 2.6 * desire * desire + 0.25 * Math.max(0, valence) + 0.12 * Math.max(0, arousal) + 0.18 * Math.max(0, -valence),
    // 评论区互动：想社交 + 有玩心时才会去；真去不去还要过每日 2–3 条硬锁与冷却（commentpilot）
    // commentDue 是「今天还欠着评论」的时钟分（0–1，由 pipeline 按今天已发条数/时间给）：
    // 不加这一项的话 comment 权重长期只有 0.01–0.1，选中率 1–2%，实际等于永远不发（用户实测三天 0 条）。
    comment: 0.04 + 0.55 * social * Math.min(1, play + 0.35) + 0.1 * Math.max(0, arousal) + 0.08 * Math.max(0, valence) + 0.12 * (pSocial - 0.5) + 2.5 * Math.max(0, Math.min(1, Number(input.commentDue ?? 0))),
    // 自省/立目标：独处时才想「我最近想做什么」。基础权重刻意压很低（3%–8%），
    // 但「今天还没想过」时按钟点爬升（planDue），否则永远被 talk/express/organize 压死
    // （2026-11-24 用户实测：一整天 0 次奇思妙想）。
    plan: 0.05 + 0.35 * achievement + 0.12 * Math.max(0, 0.6 - rest) + 0.1 * interestCount + 1.5 * Math.max(0, Math.min(1, Number(input.planDue ?? 0))),
  };
  const noise = () => 0.85 + Math.random() * 0.3;
  const weights = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Math.max(0.01, v * noise())])) as Record<IdleChoice, number>;
  // 节日/生日：把「想发点什么」的权重抬起来（生日最明显）。这不是硬发——
  // 只是让今天更容易走到 express，仍然受冷却、概率、以及她当下的心情影响。
  const fest = input.festival;
  if (fest && ((fest.names ?? []).length > 0 || fest.isBirthday === true)) {
    const bump = fest.isBirthday === true ? 2.4 : 1.7;
    weights.express = Math.max(0.06, weights.express * bump + (fest.isBirthday === true ? 0.55 : 0.3));
  }
  // 节律：夜里"找人"的门槛变高（不是禁），发呆/自己刷视频更自然；
  // 注意 watch / express 必须始终 > 0（自己玩、自己发动态全天允许）。
  const isNight = input.isNight === true;
  const alertness = Number.isFinite(Number(input.alertness)) ? Number(input.alertness) : 0.6;
  if (isNight) {
    weights.talk = Math.max(0.005, weights.talk * 0.45);
    weights.idle = Math.max(0.01, weights.idle * 1.25);
    weights.watch = Math.max(0.01, weights.watch * 1.1);
  }
  if (alertness < 0.3) {
    weights.talk = Math.max(0.005, weights.talk * 0.7);
    weights.watch = Math.max(0.01, weights.watch * 0.85);
  }
  const now = input.now ?? Date.now();
  const cooling: IdleChoice[] = [];
  for (const k of Object.keys(weights) as IdleChoice[]) {
    if (Number(input.cooldowns?.[k] ?? 0) > now) {
      weights[k] = 0;
      cooling.push(k);
    }
  }
  // 全部在冷却 → 只能发呆（发呆不做硬冷却）
  if (Object.values(weights).every((x) => x <= 0)) weights.idle = 1;
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  let choice: IdleChoice = 'idle';
  // 近 3 天趋势：开心/多互动 → 更想聊天；低落/被冒犯 → 更想自己待着看视频
  if (input.trend) {
    const t = input.trend;
    if (t.avgP < -0.15 || t.hostility > 0) {
      weights.watch = (weights.watch ?? 1) * 1.5;
      weights.talk = (weights.talk ?? 1) * 0.55;
      weights.express = (weights.express ?? 1) * 0.7;
      weights.idle = (weights.idle ?? 1) * 1.2;
    } else if (t.avgP > 0.2 || t.interactions >= 12) {
      weights.talk = (weights.talk ?? 1) * 1.35;
      weights.express = (weights.express ?? 1) * 1.2;
      weights.watch = (weights.watch ?? 1) * 0.85;
    }
  }

  for (const k of ['watch', 'organize', 'talk', 'express', 'comment', 'idle'] as IdleChoice[]) {
    r -= weights[k];
    if (r <= 0) {
      choice = k;
      break;
    }
  }
  const reason =
    choice === 'watch'
      ? `好奇心 ${curiosity.toFixed(2)}、兴趣 ${interestCount} 项、唤醒 ${arousal.toFixed(2)} 占优`
      : choice === 'organize'
        ? `零碎记忆积压 ${backlog.toFixed(2)}、成就 ${achievement.toFixed(2)} 占优`
        : choice === 'talk'
          ? `社交驱力 ${social.toFixed(2)} 占优`
          : choice === 'comment'
            ? `社交 ${social.toFixed(2)} + 玩心 ${play.toFixed(2)} 想去评论区转转`
            : choice === 'express'
              ? `表达欲 ${desire.toFixed(2)}、情绪 ${valence >= 0 ? '+' : ''}${valence.toFixed(2)} 占优`
              : `休息驱力 ${rest.toFixed(2)} 占优，选择发呆`;
  return { choice, weights, reason };
}

/** 下一次自检间隔：由状态动态决定，不是固定打卡（4–25 分钟） */
export function nextIdleDelay(choice: IdleChoice, drives: Record<string, number>): number {
  const rest = Number(drives.rest ?? 0.5);
  const curiosity = Number(drives.curiosity ?? 0.5);
  const baseMin = choice === 'idle' ? 10 + rest * 12 : choice === 'watch' ? 8 + (1 - curiosity) * 8 : choice === 'organize' ? 15 + rest * 10 : choice === 'express' ? 18 + rest * 12 : choice === 'comment' ? 10 + rest * 6 : 6 + (1 - rest) * 6;
  return Math.round((baseMin + Math.random() * 6) * 60_000);
}
