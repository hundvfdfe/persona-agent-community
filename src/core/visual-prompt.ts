/**
 * 视觉提示词导演模板（图 / 视频共用）。
 *
 * 只做纯字符串构建，不依赖模型、不读设置、不碰文件，方便单测。
 * 目标不是“把主题翻译成画面”，而是先找情绪与一个可见的隐喻，再落到构图、光、
 * 色、镜头和材质上；否则模型很容易写成“一个人站在窗边，很好看”这种空描述。
 */

export type VisualStyle = 'anime' | 'photo';

export interface VisualLook {
  /** 固定角色外观，中文 */
  zh: string;
  /** 固定角色外观，英文 */
  en: string;
  style: VisualStyle;
}

export interface VisualContext {
  /** 当下的情绪词，例如“安静 / 有点雀跃” */
  mood?: string;
  /** 她真实生活里的零碎、这条想表达的事；只取情绪和细节，不许照抄成解释 */
  context?: string;
}

export interface VideoBeat {
  index: number;
  total: number;
}

const IMAGE_STYLE_ANIME =
  '电影感动画关键帧：干净的赛璐璐上色、清晰线稿、空气透视、柔和辉光；不是普通二次元立绘，不要平光。';
const IMAGE_STYLE_PHOTO =
  '电影感写真：35mm/50mm 镜头感、浅景深、真实皮肤与材质、自然色彩、轻微胶片颗粒；不是手机随手拍，不要塑料磨皮。';

const VIDEO_STYLE_ANIME =
  'cinematic anime key visual in motion, clean cel-shaded rendering, precise lineart, atmospheric depth, soft bloom, consistent character design; not a static illustration';
const VIDEO_STYLE_PHOTO =
  'cinematic film still, 35mm/50mm lens, shallow depth of field, natural skin texture, restrained color grade, subtle film grain; not a phone snapshot';

function cleanLine(s: unknown, max = 180): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 视频提示词里真正决定“拍什么”的行（去掉每条都一样的角色/画风/音频样板）。
 * 两条视频如果只有角色描述相同、ACTION 不同，不算重复；ACTION 也相同才是同一个镜头。
 */
export function videoPromptCore(prompt: string): string {
  return String(prompt ?? '')
    .split(/\r?\n/)
    // SHOT 里带着每条都一样的角色外观，不参与比对；ACTION/DETAIL/LIGHT 才是“拍什么”。
    .filter((line) => /^(?:ACTION|DETAIL|LIGHT(?:\s*&\s*COLOR)?)\s*:/i.test(line.trim()))
    .join('\n')
    .trim();
}

function avoidBlock(avoid: string[], limit: number, width: number): string {
  const rows = (avoid ?? [])
    .map((x) => cleanLine(x, width))
    .filter(Boolean)
    .slice(-limit)
    .map((x) => '- ' + x);
  return rows.length ? `\n最近用过（禁止复用同样的场景、构图、姿势、道具和光线）：\n${rows.join('\n')}` : '';
}

export function buildImagePromptMessages(
  topic: string,
  look: VisualLook,
  avoid: string[] = [],
  ctx: VisualContext = {},
): { system: string; user: string } {
  const styleRule = look.style === 'photo' ? IMAGE_STYLE_PHOTO : IMAGE_STYLE_ANIME;
  const mood = cleanLine(ctx.mood, 40);
  const context = cleanLine(ctx.context, 260);
  const system = [
    '你是「她」的视觉导演和图像提示词工程师。',
    '任务不是把主题直译成一张好看的人像，而是先找到这条内容真正想让人感觉到的东西，再用画面里的东西把它藏起来。',
    '写一条**中文**自然语言描述，约 120–180 字，逗号断句；不要英文 tag 堆砌，不要编号，不要解释意义，不要引号，不要参数，不要负向词。',
    '一条合格的描述要同时包含下面这些，但必须融成一段有先后顺序的画面，不要写成清单：',
    '1. 人物在做什么、在哪、穿什么；人物固定设定照抄，不要换人。',
    '2. 一个具体的“小动作/小细节”，让画面像被按下了暂停键，而不是摆拍。',
    '3. 三层空间：前景的遮挡或道具、中景的人物、背景的环境，画面有纵深；再选一种构图：三分法、中心对称、前景框景、低角度、俯视或大留白。',
    '4. 有方向的光：窗光、逆光、侧光或 practical light；同时给出主色 + 一个点缀色，不要全图一个色调。',
    '5. 一个能暗示主题的可见符号：道具、倒影、影子、空出来的位置、正在消失的蒸汽等；不要把“孤独/自由/成长”这类抽象词直接写出来。',
    '6. 画风：' + styleRule,
    '如果主题偏轻松、可爱，可以用低机位、近前景、圆润的小道具和暖色，让构图更亲近；如果主题偏孤独、沉重，就用留白、负空间、远一点的中景。不要每张都套同一个“窗边侧脸”模板。',
    `人物固定设定（每张都必须一致，直接复用这些词）：${look.zh}。`,
    '硬约束（违反就会难看，必须遵守）：',
    '- 画面主角永远是她本人（上面这段固定设定），不要换成别人：不要画陌生男性、不要让别人的脸当主体；主题里提到的人或事只作为背景或她看到的东西。',
    '- 衣着整洁：衣服干净、穿戴整齐、不敞开、不暴露、不破洞、不湿身、不凌乱；头发要顺，不要乱糟糟。',
    '- 景别只用中景、半身或全身，不要大头特写，不要让脸占画面一半以上；人物必须和环境发生关系。',
    '- 表情自然：浅浅的笑、安静的侧脸、好奇地看、微微出神；禁止龇牙、皱眉、瞪眼、哭喊、吐舌头、流口水、扭曲或狰狞的表情。',
    '- 人物是成年女孩，身材匀称健康，五官端正；不要畸形手、多余手指、怪异比例。',
    '- 不要画面内文字、字幕、水印、logo、UI、边框。',
    '**必须和最近用过的完全不同**：换场景、换构图、换光线、换动作，不能只改一两个词。' + avoidBlock(avoid, 5, 150),
  ].join('\n');
  const user = [
    `主题：${cleanLine(topic || '安静发呆的她', 120)}`,
    mood ? `她此刻的情绪：${mood}。不要把情绪写成形容词，让画面自己透出来。` : '',
    context ? `这条内容背后的真实零碎（只取情绪和一个具体细节，不要照抄成说明文字）：${context}` : '',
    '请先在心里想清楚：这条最想让人感觉到什么？然后只输出画面描述。',
  ].filter(Boolean).join('\n');
  return { system, user };
}

export function buildVideoPromptMessages(
  topic: string,
  look: VisualLook,
  audioMode: string,
  avoid: string[] = [],
  beat?: VideoBeat,
  seconds = 5,
  ctx: VisualContext = {},
): { system: string; user: string } {
  const styleLine = look.style === 'anime' ? VIDEO_STYLE_ANIME : VIDEO_STYLE_PHOTO;
  const audioRule = audioMode === 'speech'
    ? 'AUDIO: one very short, natural Chinese line spoken by the character (no more than 12 Chinese characters); no narration, no second speaker, no background music, no electrical hum or hiss.'
    : 'AUDIO: no voice, no dialogue, no narration; a soft low-volume ambient soundtrack that fits the scene, absolutely no electronic hum or hiss.';
  const context = cleanLine(ctx.context, 220);
  const mood = cleanLine(ctx.mood, 40);
  const sec = Math.max(2.5, Math.min(12, Number(seconds) || 5));
  const actionCount = sec <= 3 ? '2–3' : sec <= 6 ? '3–4' : '4–6';
  const beatText = beat && beat.total > 1
    ? `\n这是同一条小短剧的第 ${beat.index}/${beat.total} 个镜头：只写这一镜，动作要接着上一镜的结果往前走（转身之后坐下、放下杯子之后抬头看窗外），景别可以与上一镜不同（近景/中景/特写），不要重复同一个动作，也不要概括整段剧情。`
    : '';
  const system = [
    '你是短片导演，负责给 AI 视频模型写分镜式英文提示词。',
    '不要写“一个女孩在房间里微笑”这种会呼吸的照片；要设计一条能被拍出来的情绪曲线：起、承、转、合，最后留一个小余味。',
    '输出一段英文提示词，结构固定，每部分单独一行：',
    'SHOT: 谁、在哪、穿什么、景别与镜头（中景/半身/全身，35mm/50mm，平视或轻微俯仰）；人物固定设定必须照抄：' + look.en,
    `ACTION: 按秒推进的 ${actionCount} 个可见动作，用时间码和分号隔开（例如 0.0–1.5s 她抬眼看向窗外；1.5–3.0s 指尖碰到杯壁；……），总时长约 ${sec.toFixed(1)} 秒。`,
    'CAMERA: 一个镜头运动，只写一种：static tripod shot / very slow push-in / slow dolly left / gentle handheld drift / slow tilt-up；再加焦点转移或景深变化。',
    'LIGHT & COLOR: 有方向的光、主色 + 一个点缀色、电影感层次（window light, backlight rim, practical lamp, soft falloff, restrained color grade）；不要平光、不要过曝。',
    'DETAIL: 一个能暗示情绪的可见细节（蒸汽、倒影、晃动的窗帘、杯沿的水痕、她没放下的手），不要写抽象情绪词。',
    'STYLE: ' + styleLine + '（必须和参考图同一画风，不要中途换风格）。',
    'AUDIO: ' + audioRule.replace(/^AUDIO:\s*/, ''),
    '硬约束（违反就会画崩）：',
    '- 不要极端特写：脸不要占画面一半以上，用中景/半身或全身，让人物和环境都在画面里。',
    '- 人物必须是参考图里的同一个人（同发型、同发色、同服装、同体型），五官端正自然，不要扭曲、不要夸张表情、不要非人类比例。',
    '- 动作幅度要小：转头、眨眼、低头、呼吸、手指轻动、头发被风带起；不要走路、奔跑、跳跃、大幅甩头这类容易糊的动作。',
    '- 不要画面内文字、字幕、水印、logo、UI。',
    '只输出这些部分，不要标题、不要解释、不要引号、不要参数。动作必须是物理上能被拍到的；如果主题偏可爱，允许用更近的前景、圆润道具和暖色，但不要幼态化。' +
    beatText + avoidBlock(avoid, 4, 110),
  ].join('\n');
  const user = [
    `主题：${cleanLine(topic || '在窗边发呆的她', 120)}`,
    mood ? `她此刻的情绪：${mood}。把它变成动作和光线，不要写成字幕。` : '',
    context ? `这条内容背后的真实零碎（只取情绪和一个具体细节，不要照抄）：${context}` : '',
    beat && beat.total > 1
      ? `请写第 ${beat.index}/${beat.total} 镜，单镜约 ${sec.toFixed(1)} 秒；几个镜头连起来是一段完整的小剧情。`
      : `请写一条约 ${sec.toFixed(1)} 秒的单镜头提示词。`,
  ].filter(Boolean).join('\n');
  return { system, user };
}
