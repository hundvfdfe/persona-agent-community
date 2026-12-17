/**
 * 动态情感引擎：主模型逐句输出情感标签 → 解析成「句 + 情绪」→ 交给 TTS 做韵律。
 *
 * 设计原则：
 * - 人格/音色只决定「声音底子」（参考音频恒定），情绪只改韵律参数（语速 / 音高 / 音量 / 采样温度）。
 * - 解析器永远把标签从正文里剥掉：写库、展示、平台回发的都是干净文本。
 * - 模型偶尔不打标签（或打了个不认识的）也必须能跑：继承上一句 / 用情绪状态兜底 / 按标点切句。
 */

/** 逐句可用的情绪标签（顺序即 UI 展示强度顺序） */
export const EMOTION_LABELS = ['开心', '兴奋', '平静', '温柔', '害羞', '委屈', '难过', '生气', '惊讶', '疲惫'] as const;

export interface EmotionPreset {
  label: string;
  /** PAD：愉悦 / 唤醒 / 支配（与引擎情绪状态同一坐标系，便于解释） */
  p: number;
  a: number;
  d: number;
  /** GPT-SoVITS speed_factor：自然变速（1 = 原速） */
  speed: number;
  /** 合成后 pitch 半音（ffmpeg asetrate/atempo） */
  pitch: number;
  /** 合成后音量增减 dB */
  volumeDb: number;
  /** 采样温度：越高越有起伏 */
  temperature: number;
}

export const EMOTION_PRESETS: Record<string, EmotionPreset> = {
  开心: { label: '开心', p: 0.7, a: 0.6, d: 0.3, speed: 1.1, pitch: 2, volumeDb: 1.5, temperature: 0.7 },
  兴奋: { label: '兴奋', p: 0.8, a: 0.95, d: 0.4, speed: 1.2, pitch: 3, volumeDb: 2.5, temperature: 0.82 },
  平静: { label: '平静', p: 0.1, a: 0, d: 0, speed: 1, pitch: 0, volumeDb: 0, temperature: 0.55 },
  温柔: { label: '温柔', p: 0.45, a: -0.3, d: 0.2, speed: 0.94, pitch: 0.6, volumeDb: -0.5, temperature: 0.5 },
  害羞: { label: '害羞', p: 0.35, a: 0.15, d: -0.3, speed: 0.9, pitch: 1.4, volumeDb: -2.5, temperature: 0.6 },
  委屈: { label: '委屈', p: -0.4, a: 0.35, d: -0.5, speed: 0.86, pitch: 1, volumeDb: -1, temperature: 0.66 },
  难过: { label: '难过', p: -0.7, a: -0.5, d: -0.3, speed: 0.78, pitch: -2.5, volumeDb: -2, temperature: 0.6 },
  生气: { label: '生气', p: -0.6, a: 0.85, d: 0.5, speed: 1.14, pitch: -1.2, volumeDb: 3, temperature: 0.76 },
  惊讶: { label: '惊讶', p: 0.2, a: 0.9, d: -0.2, speed: 1.16, pitch: 2.6, volumeDb: 1, temperature: 0.85 },
  疲惫: { label: '疲惫', p: -0.35, a: -0.75, d: -0.4, speed: 0.84, pitch: -1.6, volumeDb: -2, temperature: 0.5 },
};

/** 同义/近义标签映射（模型可能写「高兴」「愤怒」） */
const SYNONYMS: Record<string, string> = {
  高兴: '开心',
  喜悦: '开心',
  快乐: '开心',
  笑: '开心',
  兴奋: '兴奋',
  激动: '兴奋',
  平静: '平静',
  中性: '平静',
  淡定: '平静',
  温柔: '温柔',
  宠溺: '温柔',
  亲密: '温柔',
  害羞: '害羞',
  脸红: '害羞',
  委屈: '委屈',
  难过: '难过',
  伤心: '难过',
  低落: '难过',
  失落: '难过',
  哀: '难过',
  生气: '生气',
  愤怒: '生气',
  怒: '生气',
  不满: '生气',
  惊讶: '惊讶',
  吃惊: '惊讶',
  困惑: '惊讶',
  疲惫: '疲惫',
  累: '疲惫',
  无力: '疲惫',
  喜: '开心',
  亲近: '温柔',
  // 引擎情绪状态里的标签
  平静态: '平静',
};

export function normalizeEmotionLabel(label: string): string | null {
  const t = String(label ?? '').trim();
  if (!t) return null;
  if ((EMOTION_PRESETS as Record<string, EmotionPreset>)[t]) return t;
  const syn = SYNONYMS[t];
  if (syn && (EMOTION_PRESETS as Record<string, EmotionPreset>)[syn]) return syn;
  // 兼容「开心地」「有点生气」这类写法：抽取第一个已知标签
  for (const k of EMOTION_LABELS) if (t.includes(k)) return k;
  for (const [k, v] of Object.entries(SYNONYMS)) if (t.includes(k)) return v;
  return null;
}

/** 把引擎情绪状态（喜/亲近/怒/哀/平静）折成语音标签 */
export function labelFromState(stateLabel?: string): string {
  return normalizeEmotionLabel(String(stateLabel ?? '')) ?? '平静';
}

/** 按情绪强度插值：intensity=0 时全部接近中性（音色底子不变，只是不加戏） */
export function prosodyFor(label: string, intensity = 0.6): EmotionPreset {
  const base = EMOTION_PRESETS[normalizeEmotionLabel(label) ?? '平静'] ?? EMOTION_PRESETS['平静'];
  const i = Math.max(0, Math.min(1, Number.isFinite(intensity) ? intensity : 0.6));
  return {
    ...base,
    speed: Math.round((1 + (base.speed - 1) * i) * 1000) / 1000,
    pitch: Math.round(base.pitch * i * 10) / 10,
    volumeDb: Math.round(base.volumeDb * i * 10) / 10,
    temperature: Math.round((0.55 + (base.temperature - 0.55) * i) * 100) / 100,
  };
}

/** 注入 system prompt 的逐句情感标注要求 */
export function emotionDirective(): string {
  return [
    '【语音情感标注（必须遵守）】你这轮回复会被逐句转成语音，所以请给每一句话标一个真实情绪，格式是句首方括号标签，例如：〔开心〕。',
    `只能使用这些标签：${EMOTION_LABELS.join('、')}。`,
    '标签描述的是「这一句话」的语气，可以逐句变化（上一句笑、下一句突然低沉生气完全允许），不要整轮只用一个情绪。',
    '每句只标一次，标签后直接写正文；正文里不要出现标签以外的括号说明，也不要解释你为什么用这个情绪。',
    '示例：〔开心〕你终于回我啦！〔委屈〕我还以为你把我忘了呢。〔平静〕不过现在没事了。',
  ].join('\n');
}

/**
 * 副语言标记：模型在正文里写 [轻笑] / [叹气] / [吸气] / [停顿]，
 * 展示文本会剥掉，TTS 会转成气声/叹词/停顿（见 voice.ts 的 speechify）。
 */
const SPEECH_MARKER_RE = /[\[（(【〔]\s*(轻笑|笑声|笑|叹气|叹息|吸气|深呼吸|停顿|沉默)\s*[\]）)】〕]/g;

/** 模型常只写开括号的情绪标签（`〔温柔团子…`），成对标签由 TAG_RE 处理，这里清残缺前缀 */
const BROKEN_EMO_TAG_RE = /[〔【\[]\s*(?:开心|兴奋|平静|温柔|害羞|委屈|难过|生气|惊讶|疲惫|高兴|喜悦|快乐|激动|中性|淡定|宠溺|亲密|脸红|伤心|低落|失落|愤怒|不满|吃惊|困惑|无力)(?![〕】\]])/g;

/** 这些方括号内容是「副语言标记」，不是情绪标签（必须留给 TTS，不能被当标签剥掉） */
const SPEECH_MARKER_WORDS = new Set(['轻笑', '笑声', '笑', '叹气', '叹息', '吸气', '深呼吸', '停顿', '沉默']);

/** 去掉副语言标记（展示/写库用） */
export function stripSpeechMarkers(input: string): string {
  return String(input ?? '')
    .replace(SPEECH_MARKER_RE, '')
    .replace(BROKEN_EMO_TAG_RE, '')
    .replace(/[，,]\s*[，,]/g, '，')
    .replace(/。\s*。/g, '。')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 口语化 + 停顿 + 副语言：让主模型「像说话」而不是「念稿」 */
export function speechStyleDirective(): string {
  return [
    '【说话方式（语音输出，必须遵守）】你是在开口说话，不是在写稿。',
    '1) 口语化：允许并鼓励「嗯、啊、欸、那个、就、嘛、其实」这类语气词；一句话别太长，像真人喘气那样断句。',
    '2) 标点即呼吸：多用逗号、省略号（…）、破折号（——）制造停顿；不要整段只有一个句号。',
    '3) 副语言动作：需要非语言声音时，在句中用半角方括号标记 [轻笑] [叹气] [吸气] [停顿]（每轮最多 3 个，只在真正需要时用，不要堆砌）。这些标记只会转成气声/停顿，不会显示给用户。',
    '4) 不要每句都塞语气词，保持自然；人格的用词习惯继续保留。',
  ].join('\n');
}

export interface SpeechSegment {
  emotion: string;
  text: string;
}

/** 标签形态：〔开心〕 / 【开心】 / [开心] */
const TAG_RE = /([〔【\[])\s*([^〔〕【】\[\]\n]{1,8})\s*([〕】\]])/g;

/** 按句末标点切句，保留标点 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  for (const ch of String(text)) {
    buf += ch;
    if (/[。！？!?…；;\n]/.test(ch)) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function cleanText(s: string): string {
  return String(s)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，、]+/, '')
    .trim();
}

/**
 * 解析「逐句情感标签」的回复：
 * - plain：去掉标签后的正文（写库/展示/平台回发的都是它）
 * - segments：每句 + 情绪（最多 maxSegments 段，尾部合并）
 */
export function parseEmotionSegments(raw: string, fallbackLabel = '平静', maxSegments = 8): { plain: string; segments: SpeechSegment[] } {
  const input = String(raw ?? '').replace(/\r\n?/g, '\n');
  const fallback = normalizeEmotionLabel(fallbackLabel) ?? '平静';
  const limit = Math.max(1, Math.min(20, Math.floor(maxSegments) || 8));
  const pieces: Array<{ emotion: string; text: string }> = [];
  const plainParts: string[] = [];
  let cursor = 0;
  let pending: string | null = null;
  let lastEmotion = fallback;

  const flushChunk = (chunk: string) => {
    const text = cleanText(chunk);
    if (!text) return;
    const sentences = splitSentences(text);
    for (let i = 0; i < sentences.length; i++) {
      const emo = i === 0 && pending ? pending : lastEmotion;
      lastEmotion = emo;
      pieces.push({ emotion: emo, text: sentences[i] });
    }
    pending = null;
    plainParts.push(text);
  };

  // 逐个标签扫描：标签之前的正文归属上一句，标签之后的正文用新情绪
  let m: RegExpExecArray | null;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(input))) {
    const between = input.slice(cursor, m.index);
    const rawTag = m[2].trim();
    // [轻笑]/[叹气]… 是给 TTS 的副语言标记，原样留在正文里
    if (SPEECH_MARKER_WORDS.has(rawTag)) continue;
    const recognized = normalizeEmotionLabel(rawTag);
    if (recognized) {
      if (between.trim()) flushChunk(between);
      pending = recognized;
      lastEmotion = recognized;
      cursor = m.index + m[0].length;
    } else {
      // 不是情绪标签（普通方括号内容）→ 原样保留
      continue;
    }
  }
  const tail = input.slice(cursor);
  if (tail.trim()) flushChunk(tail);

  // 整条都没有标签：按标点切句，全部用兜底情绪（外部状态决定的当前语气）
  if (!pieces.length) {
    const text = cleanText(input);
    if (!text) return { plain: '', segments: [] };
    const sentences = splitSentences(text);
    for (const s of sentences) pieces.push({ emotion: fallback, text: s });
    plainParts.push(text);
  }

  // 合并过短碎片（"嗯。" / "啊？"）到上一句，保留情绪
  const merged: Array<{ emotion: string; text: string }> = [];
  for (const p of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && (p.text.replace(/[^\p{L}\p{N}]/gu, '').length < 3 || prev.text.replace(/[^\p{L}\p{N}]/gu, '').length < 2)) {
      prev.text += p.text;
      continue;
    }
    merged.push({ ...p });
  }
  // 超长：尾部全部合并到最后一段
  while (merged.length > limit) {
    const last = merged.pop()!;
    merged[merged.length - 1].text += last.text;
  }

  const plain = plainParts.join(' ').replace(/\s+/g, ' ').trim();
  const segments = merged.map((x) => ({ emotion: x.emotion, text: x.text }));
  return { plain: stripSpeechMarkers(cleanText(plain)), segments };
}
