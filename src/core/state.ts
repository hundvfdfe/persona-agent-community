/**
 * 运行时状态（里程碑 A）：两层情绪 + 四维驱力。
 *
 * 依据（覆盖表优先）：
 *  - 情绪引擎三层 → **两层**：快情绪 / 慢心境。人格只影响基线值，不影响衰减速率（人格调制层作废）。
 *  - 驱力六维 → **四维**：social / curiosity / rest / recognition（play、achievement 删除）。
 *  - 硬件约束：状态衰减是后台纯计算，不调模型；按真实 Δt 计算，tick 不暴露给 UI。
 *  - rest 疲劳阶梯：困倦 0.65 → 打盹 0.75 → 入睡 0.85（同一根阶梯的三级）。
 */

export interface Pad {
  p: number; // -1..1 愉悦
  a: number; // -1..1 唤醒
  d: number; // -1..1 支配
}

export interface EmotionState {
  fast: Pad;
  mood: Pad;
  ext: {
    anxiety: number; // 0..1
    connection: number; // 0..1
    curiosity: number; // 0..1
    satisfaction: number; // 0..1
    energy: number; // 0..1 活力（与疲惫互斥）
  };
  updatedAt: number;
  lastLabel: string;
}

export type DriveKey = 'social' | 'curiosity' | 'play' | 'rest' | 'recognition' | 'achievement';

export interface DriveState {
  /** 理想值（按时间累积） */
  ideal: Record<DriveKey, number>;
  /** 对外呈现值（一阶惯性滤波后） */
  value: Record<DriveKey, number>;
  updatedAt: number;
  napUntil: number | null;
}

const DRIVE_KEYS: DriveKey[] = ['social', 'curiosity', 'play', 'rest', 'recognition', 'achievement'];

/** 半衰期换算的一阶衰减：v' = baseline + (v - baseline) * 2^(-dt/halfLife) */
export function decayTo(v: number, baseline: number, dtMs: number, halfLifeMs: number): number {
  if (halfLifeMs <= 0) return baseline;
  return baseline + (v - baseline) * Math.pow(2, -dtMs / halfLifeMs);
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function initEmotion(baseline: Pad): EmotionState {
  return {
    fast: { ...baseline },
    mood: { ...baseline },
    ext: { anxiety: 0.15, connection: 0.5, curiosity: 0.5, satisfaction: 0.5, energy: 0.7 },
    updatedAt: Date.now(),
    lastLabel: '平静',
  };
}

export function initDrive(): DriveState {
  const z: Record<DriveKey, number> = { social: 0.3, curiosity: 0.4, play: 0.3, rest: 0.25, recognition: 0.3, achievement: 0.35 };
  return { ideal: { ...z }, value: { ...z }, updatedAt: Date.now(), napUntil: null };
}

/**
 * 状态推进：按真实 Δt 衰减到基线，并按时间累积驱力理想值。
 * 纯算术，无模型调用（后台每 tick 一次）。
 */
export function tick(
  emo: EmotionState,
  drive: DriveState,
  baseline: Pad,
  cfg: {
    fastHalfLifeMin: number;
    moodHalfLifeH: number;
    sleeping?: boolean;
    restGainPerHour?: number;
    /** 由昼夜节律给出的「此刻应该有多困」0..1；给出时 rest 直接跟随它，不再按在线时长累积 */
    restIdeal?: number;
  },
): { emo: EmotionState; drive: DriveState } {
  const now = Date.now();
  const dt = Math.max(0, now - emo.updatedAt);

  const fast = {
    p: decayTo(emo.fast.p, baseline.p, dt, cfg.fastHalfLifeMin * 60_000),
    a: decayTo(emo.fast.a, baseline.a, dt, cfg.fastHalfLifeMin * 60_000),
    d: decayTo(emo.fast.d, baseline.d, dt, cfg.fastHalfLifeMin * 60_000),
  };
  const moodHalf = (cfg.sleeping ? cfg.moodHalfLifeH * 0.34 : cfg.moodHalfLifeH) * 3600_000;
  const mood = {
    p: decayTo(emo.mood.p, baseline.p, dt, moodHalf),
    a: decayTo(emo.mood.a, baseline.a, dt, moodHalf),
    d: decayTo(emo.mood.d, baseline.d, dt, moodHalf),
  };
  const ext = {
    anxiety: decayTo(emo.ext.anxiety, 0.15, dt, 45 * 60_000),
    connection: decayTo(emo.ext.connection, 0.5, dt, 4 * 3600_000),
    curiosity: decayTo(emo.ext.curiosity, 0.45, dt, 2 * 3600_000),
    satisfaction: decayTo(emo.ext.satisfaction, 0.5, dt, 8 * 3600_000),
    // 离线超过 3 小时按“她在睡觉/不在电脑前”算，体力恢复而不是继续掉
    energy: clamp(emo.ext.energy + ((cfg.sleeping || dt > 3 * 3600_000) ? 0.08 : -0.02) * Math.min(dt / 3600_000, 10), 0, 1),
  };

  // 驱力：理想值随时间上升；rest 在睡眠窗内下降
  // restGainPerHour 由昼夜节律给出（夜里更困 / 白天更缓），缺省保持旧的 0.055 以免破坏既有校准
  const hours = dt / 3600_000;
  // 进程停摆/电脑关机不能按“一直醒着”补算：一次 9 小时的离线会把 rest/社交全部顶到 1.0，
  // 从此她永远处在“被吵醒的困倦状态”。驱力补算最多按 2 小时算；情绪衰减仍按真实 Δt。
  const driveHours = Math.min(hours, 2);
  const restGain = Number.isFinite(Number(cfg.restGainPerHour)) ? Number(cfg.restGainPerHour) : 0.03;
  const ideal = { ...drive.ideal };
  ideal.social = clamp(ideal.social + 0.055 * driveHours, 0, 1);
  ideal.curiosity = clamp(ideal.curiosity + 0.04 * driveHours, 0, 1);
  // play 到 1 也会像成就一样钉死；留 0.92 的余量，玩过之后能看出下降。
  ideal.play = clamp(ideal.play + 0.035 * driveHours, 0, 0.92);
  // rest 优先跟随昼夜节律：白天低、夜里高，而不是「醒着就一直攒到 0.85」。
  // 这样她的作息是钟点，不是「在线时长一到就困」。
  const restIdeal = Number(cfg.restIdeal);
  if (Number.isFinite(restIdeal)) {
    ideal.rest = clamp(restIdeal, 0, 1);
  } else {
    // 长时间离线 = 睡了一觉：rest 反而回落；只有持续在线清醒才累积疲劳
    const restDelta = hours > 3 && !cfg.sleeping
      ? -0.04 * Math.min(hours, 10)
      : (cfg.sleeping ? -0.15 : restGain) * driveHours;
    ideal.rest = clamp(ideal.rest + restDelta, 0, 1);
  }
  ideal.recognition = clamp(ideal.recognition + 0.03 * driveHours, 0, 1);
  // achievement 是「今天有没有做成事」的驱力，不该像计时器一样无限涨到 1 并钉死。
  // 上限压到 0.88：没有新成果时会自然回落到这里，做成一轮再被 relieveDrive 消耗。
  ideal.achievement = clamp(ideal.achievement + 0.025 * driveHours, 0, 0.88);

  // 一阶惯性滤波（时间常数换算；固定 tick 下等价 0.7/0.3）
  const alpha = 1 - Math.exp(-(dt / 60_000) / 50);
  const value = { ...drive.value };
  for (const k of DRIVE_KEYS) value[k] = clamp(value[k] + alpha * (ideal[k] - value[k]), 0, 1);
  // 旧版本把 rest 攒到很高；切换到节律驱动后，醒着时允许一次「缓过来」：
  // 不让残余疲劳把她整天锁在「很困」里，但也不瞬间归零。
  if (Number.isFinite(restIdeal) && !cfg.sleeping && value.rest > ideal.rest + 0.2) {
    value.rest = clamp(ideal.rest + 0.2, 0, 1);
  }

  return {
    emo: { fast, mood, ext, updatedAt: now, lastLabel: emo.lastLabel },
    drive: { ideal, value, updatedAt: now, napUntil: drive.napUntil },
  };
}

export type EmotionSignal = {
  valence: 'pos' | 'neg' | 'neu';
  arousal: number;
  label: string;
  source: 'owner_stated' | 'behavior' | 'model' | 'rule';
};

/** 规则层情绪分类（不调模型）：词表 + 标点强度 */
const POS = ['开心', '高兴', '喜欢', '谢谢', '爱你', '太好了', '哈哈', '舒服', '顺利', '期待', '棒'];
const NEG = ['难过', '烦', '累', '生气', '讨厌', '崩溃', '难受', '焦虑', '害怕', '失望', '痛'];
const HIGH_AROUSAL = ['！！', '!!', '太', '超级', '非常', '真的', '气死', '崩溃', '救命', '哈哈哈'];

export function classifyEmotion(text: string): EmotionSignal {
  let pos = 0;
  let neg = 0;
  for (const w of POS) if (text.includes(w)) pos++;
  for (const w of NEG) if (text.includes(w)) neg++;
  // 简单否定与常见反讽：别把“我不开心”判成开心，也别漏掉“气死/烦死”。
  if (/(不开心|不高兴|不舒服|不好受)/.test(text)) { pos = Math.max(0, pos - 1); neg += 1; }
  if (/(气死|烦死|崩溃|受够|失望)/.test(text)) neg += 1;
  if (/(不难过|不烦|不累|不生气|不失望)/.test(text)) { neg = Math.max(0, neg - 1); pos += 1; }
  let boosts = 0;
  for (const w of HIGH_AROUSAL) if (text.includes(w)) boosts++;
  const arousal = clamp(0.3 + 0.12 * (pos + neg) + 0.15 * boosts, 0, 1);
  const valence: EmotionSignal['valence'] = pos > neg ? 'pos' : neg > pos ? 'neg' : 'neu';
  const label = valence === 'pos' ? (arousal > 0.6 ? '喜' : '亲近') : valence === 'neg' ? (arousal > 0.7 ? '怒' : '哀') : '平静';
  return { valence, arousal, label, source: 'rule' };
}

/** 快情绪推挤：同标签 15 分钟内重复只按 0.7 生效 */
export function pushEmotion(
  emo: EmotionState,
  sig: EmotionSignal,
  baseline: Pad,
  lastPush: { at: number; label: string } | null,
): EmotionState {
  const recent = lastPush && Date.now() - lastPush.at < 15 * 60_000 && lastPush.label === sig.label;
  const k = (recent ? 0.7 : 1) * (0.1 + 0.15 * sig.arousal);
  const dp = sig.valence === 'pos' ? k : sig.valence === 'neg' ? -k : 0;
  const da = sig.arousal > 0.5 ? k * 0.8 : -k * 0.2;
  const fast = {
    p: clamp(emo.fast.p + dp, -1, 1),
    a: clamp(emo.fast.a + da, -1, 1),
    d: clamp(emo.fast.d + (sig.valence === 'neg' ? -k * 0.4 : k * 0.2), -1, 1),
  };
  const mood = {
    p: clamp(emo.mood.p + dp * 0.3, -1, 1),
    a: clamp(emo.mood.a + da * 0.3, -1, 1),
    d: clamp(emo.mood.d, -1, 1),
  };
  const ext = {
    ...emo.ext,
    anxiety: clamp(emo.ext.anxiety + (sig.valence === 'neg' ? k * 0.6 : -k * 0.3), 0, 1),
    connection: clamp(emo.ext.connection + (sig.valence === 'pos' ? k * 0.5 : -k * 0.2), 0, 1),
    satisfaction: clamp(emo.ext.satisfaction + (sig.valence === 'pos' ? k * 0.5 : -k * 0.3), 0, 1),
  };
  void baseline;
  return { fast, mood, ext, updatedAt: Date.now(), lastLabel: sig.label };
}

/** 疲劳阶梯：0.65 困倦 / 0.75 打盹 / 0.85 入睡 */
export function fatigueStage(rest: number): 'awake' | 'drowsy' | 'nap' | 'sleep' {
  if (rest >= 0.85) return 'sleep';
  if (rest >= 0.75) return 'nap';
  if (rest >= 0.65) return 'drowsy';
  return 'awake';
}

/**
 * 面板与提示词共用的「身体状态」中文标签。
 * 必须和 presence.ts 的判定对齐：rest>=0.62 或 alertness<0.3 才算有点困；
 * 否则会出现私聊说“撑不住了”、面板却显示“清醒”的分裂。
 */
export function fatigueText(rest: number, alertness = 1): string {
  const r = Number.isFinite(rest) ? rest : 0.5;
  const a = Number.isFinite(alertness) ? alertness : 1;
  if (r >= 0.85) return '很困，快撑不住了';
  if (r >= 0.75) return '很困';
  if (r >= 0.65) return '困';
  if (r >= 0.62 || a < 0.3) return '有点困';
  if (r >= 0.42) return '有点乏';
  return '清醒';
}

/**
 * 最终回复出口的「身体一致性」硬闸。
 * 只收拾模型自己演出来的重度困话，不改用户原话、不改普通晚安；
 * 目的就是避免面板显示清醒、私聊却说“眼皮粘住了/撑不住了”。
 */
export function guardFatigueSpeech(text: string, rest: number, alertness = 1): string {
  const raw = String(text ?? '').trim();
  if (!raw) return raw;
  const label = fatigueText(rest, alertness);
  const heavy = /(眼皮|眼睛)[^。！？!?\n]{0,12}(粘|合|闭|打架|打颤|撑|睁不开)|撑不住|顶不住|要睡了|去睡了|先睡了|困得|困死|好困|太困|又困|困了|瞌睡|(?<!难)困(?!难)/;
  const level = label === '清醒' ? heavy : label === '有点乏' ? heavy : null;
  if (!level) return raw;
  const sentences = raw.match(/[^。！？!?\n]+[。！？!?…]*/g) ?? [raw];
  const bad = (s: string) => level.test(s) && !/不困|不睡|没困|还醒着|清醒/.test(s);
  if (!sentences.some(bad)) return raw;
  const kept = sentences.filter((s) => !bad(s)).join('').trim();
  return kept || '我还醒着，就是有点乏。';
}


/** 把 PAD 翻成一句人话（模型对 0.12 这种数字没有可操作的校准，对「有点低落」有） */
export function moodWords(p: number, a: number): string {
  const v = p >= 0.35 ? '心情不错' : p >= 0.1 ? '还算平稳' : p > -0.15 ? '有点闷' : p > -0.4 ? '情绪偏低' : '很低落';
  const ar = a >= 0.5 ? '很激动' : a >= 0.2 ? '有点躁' : a > -0.1 ? '平静' : '没什么劲';
  return `${v}、${ar}`;
}

/** 编译进 system prompt 的紧凑摘要（volatile 层，一行） */
export function emotionLine(emo: EmotionState, drive: DriveState): string {
  const f = (x: number) => x.toFixed(2);
  const stage = fatigueStage(drive.value.rest);
  return (
    `[情绪] P${f(emo.fast.p)}/A${f(emo.fast.a)}/D${f(emo.fast.d)} 心境P${f(emo.mood.p)} ` +
    `焦虑${f(emo.ext.anxiety)} 连接${f(emo.ext.connection)} 活力${f(emo.ext.energy)} ` +
    `| [驱力] 社交${f(drive.value.social)} 好奇${f(drive.value.curiosity)} 休息${f(drive.value.rest)} 认可${f(drive.value.recognition)} | ${stage} ` +
    `| 现在的状态：${moodWords(emo.fast.p, emo.fast.a)}`
  );
}
