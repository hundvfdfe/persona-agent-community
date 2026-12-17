/**
 * 动态配图 / 配声 / 合成短视频（发 平台3空间 / 平台1日常时用）
 *
 * 真实反馈：以前的「发动态」只有一张纯黑底 + 文字的卡片图，既没配图也没声音，看着像假人。
 * 这里按「本地图库 → 在线搜图 → 文字卡片」的顺序找图，再按概率用 TTS 生一段旁白，
 * 有 ffmpeg 就把「图 + 旁白」合成 mp4，交给平台的视频发布通道；任何一步拿不到就如实降级。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';

export interface DynamicMedia {
  image?: { path: string; source: 'gallery' | 'websearch' | 'card'; why: string };
  audio?: { ok: boolean; file?: string; reason?: string; ms?: number };
  video?: { ok: boolean; path?: string; reason?: string; ms?: number };
  warnings: string[];
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/**
 * 把视频里已有的声音（环境音/音效/台词）抬到正常可听音量。
 * 用途：ComfyUI 的 silent 模式只让模型给一点环境声，成片常常只有 -36 dB，手机上等于没声音；
 * 这里只做「音量归一化」，不添加任何音乐/旁白，不改变画面。
 */
export async function boostVideoAudio(
  input: string,
  opts: { ffmpegPath?: string; targetLufs?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  if (!existsSync(input)) return { ok: false, reason: 'no_input' };
  const out = input.replace(/\.(mp4|mov|webm|mkv|m4v)$/i, '') + '.loud.mp4';
  const lufs = Math.max(-24, Math.min(-9, Number(opts.targetLufs ?? -15)));
  const args = [
    '-y', '-loglevel', 'error',
    '-i', input,
    '-c:v', 'copy',
    '-af', `loudnorm=I=${lufs}:TP=-1.5:LRA=11`,
    '-c:a', 'aac', '-b:a', '128k',
    out,
  ];
  const r = await run(cmd, args, 120_000);
  if (!r.ok || !existsSync(out)) return { ok: false, reason: `ffmpeg_failed:${r.code}:${r.err}`.slice(0, 160), ms: Date.now() - t0 };
  try {
    const { unlinkSync, renameSync } = await import('node:fs');
    unlinkSync(input);
    renameSync(out, input);
  } catch (e) {
    return { ok: false, reason: `replace_failed:${e instanceof Error ? e.message : String(e)}`.slice(0, 160), ms: Date.now() - t0 };
  }
  return { ok: true, path: input, ms: Date.now() - t0 };
}

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ ok: boolean; code: number; err: string }> {
  return new Promise((res) => {
    let err = '';
    let done = false;
    const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      res({ ok: false, code: -1, err: 'timeout' });
    }, timeoutMs);
    p.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res({ ok: false, code: -2, err: String(e).slice(0, 120) });
    });
    p.on('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res({ ok: code === 0, code: code ?? -1, err });
    });
    void err;
  });
}

/**
 * 从本地图库挑一张图：优先自己画的（comfy），其次收到的图；按标签与文案重合 + 少用过排序。
 * opts.personaTags：当前人格的审美/兴趣标签（例如 fish/food/lazy）——命中度只做加权，不做硬过滤；
 * opts.avoid：最近已经发过的图（避免「每天同一张」）；全部都在 avoid 里才允许重复。
 */
export async function pickGalleryImage(
  engine: { store: { memoryRoot: string }; settings: { load(): Promise<{ values: Record<string, unknown> }> } },
  text: string,
  opts: { personaTags?: string[]; avoid?: string[]; rand?: () => number } = {},
): Promise<{ path: string; why: string } | null> {
  try {
    const { listGallery } = await import('./gallery.ts');
    const res = (await listGallery(engine as never, { withFileOnly: true })) as unknown as {
      items?: Array<{ id?: string; local_path?: string; tags?: string[]; platform?: string; used_count?: number; created_at?: number; source?: string }>;
    };
    const words = String(text ?? '')
      .split(/[\s，。,.!！?？、；;：:]+/)
      .filter((w) => w.length >= 2);
    const personaTags = (opts.personaTags ?? []).map((x) => String(x).toLowerCase()).filter(Boolean);
    const avoid = new Set((opts.avoid ?? []).map((x) => resolve(String(x))));
    const rows = (res.items ?? []).filter((it) => {
      const f = String(it.local_path ?? '');
      if (!f || !IMAGE_EXT.has(extname(f).toLowerCase())) return false;
      // 表情包/贴纸不能拿来当动态配图：这是“每次都是同一张图”的主要来源
      const norm = f.replace(/\\/g, '/').toLowerCase();
      return !norm.includes('/stickers/') && !norm.includes('/emoji/') && !/\/stk-[^/]+\.(png|gif|webp)$/.test(norm);
    });
    const scoreOf = (it: (typeof rows)[number], allowRepeats: boolean) => {
      const f = String(it.local_path ?? '');
      const tags = (it.tags ?? []).map(String);
      const lower = tags.map((x) => x.toLowerCase());
      const hits = tags.filter((t) => words.some((w) => t.includes(w) || w.includes(t))).length;
      const personaHits = personaTags.filter((t) => lower.some((x) => x.includes(t) || t.includes(x))).length;
      const comfy = it.platform === 'comfy' ? 2 : it.platform === 'websearch' ? 1 : 0;
      const used = Number(it.used_count ?? 0);
      const ageDays = (Date.now() - Number(it.created_at ?? 0)) / 86_400_000;
      const repeated = !allowRepeats && avoid.has(resolve(engine.store.memoryRoot, f)) ? -6 : 0;
      // 人设审美权重高于来源/新鲜度：同样没重复时，先挑「像这个人的」图
      return personaHits * 2.5 + hits * 2 + comfy - used * 0.5 - Math.min(3, Math.max(0, ageDays) / 30) + repeated;
    };
    const ranked = (() => {
      // 有语义/人格标签命中的图片优先；完全没有命中时才退回全部图片，避免“随便配一张不对的图”
      const matched = rows.filter((it) => {
        const tags = (it.tags ?? []).map((x) => String(x).toLowerCase());
        return tags.some((t) => words.some((w) => t.includes(w.toLowerCase()) || w.toLowerCase().includes(t))) ||
          tags.some((t) => personaTags.some((p) => t.includes(p) || p.includes(t)));
      });
      const base = matched.length ? matched : rows;
      return base.map((it) => ({ it, score: scoreOf(it, false) })).sort((a, b) => b.score - a.score);
    })();
    const top = ranked[0]?.it;
    if (!top) return null;
    // 前 3 名里随机（避免总挑同一张最高分），但必须真的在 avoid 之外
    const rand = opts.rand ?? Math.random;
    const pool = ranked.filter((r) => r.score > -6).slice(0, 3);
    const chosen = (pool.length ? pool[Math.floor(rand() * pool.length)] : ranked[0]).it;
    const abs = resolve(engine.store.memoryRoot, String(chosen.local_path));
    if (!existsSync(abs)) return null;
    const tags = (chosen.tags ?? []).map(String).join('/') || '无标签';
    return { path: abs, why: `本地图库 ${chosen.id ?? ''}（${chosen.platform ?? ''}；标签 ${tags}）` };
  } catch {
    return null;
  }
}

/** 在线搜一张图（走已配置的表情/图片搜索源；拿不到就返回 null，不编造） */
export async function pickOnlineImage(
  engine: { store: { memoryRoot: string }; settings: { load(): Promise<{ values: Record<string, unknown> }> } },
  text: string,
): Promise<{ path: string; why: string } | null> {
  try {
    const vv = (await engine.settings.load()).values as Record<string, unknown>;
    if (vv['sticker.search.enabled'] !== true) return null;
    const { searchStickerOnline } = await import('./stickersearch.ts');
    const r = (await searchStickerOnline(engine as never, String(text).slice(0, 40), { limit: 3, save: true })) as unknown as {
      ok?: boolean;
      items?: Array<{ localPath?: string; id?: string; url?: string }>;
      reason?: string;
    };
    if (!r.ok) return null;
    const first = (r.items ?? []).find((x) => x.localPath);
    if (!first?.localPath) return null;
    const abs = resolve(engine.store.memoryRoot, first.localPath);
    if (!existsSync(abs)) return null;
    return { path: abs, why: '在线搜图（已入库）' };
  } catch {
    return null;
  }
}

/** 把视频音轨换成静音（保留一条真音频流）。
 *  为什么不是 `-an`：完全没音轨的视频，平台常会当成无声片再自动配热门音乐；
 *  铺一条安静的 aac 轨既保证「没人说话」，也不会被平台二次加工。
 *  场景：H3 是 AV 模型，prompt 里写了 no voice 它也会吐出含糊人声/电流声（现场「听不懂说的话」）。 */
export async function silenceAudioTrack(
  videoPath: string,
  outPath: string,
  opts: { ffmpegPath?: string } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  if (!existsSync(videoPath)) return { ok: false, reason: `video_not_found:${videoPath}` };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const args = [
    '-y', '-i', videoPath,
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k',
    '-shortest', outPath,
  ];
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  if (r.status !== 0) return { ok: false, reason: `ffmpeg_failed:${String(r.stderr ?? '').slice(-160)}`, ms: Date.now() - t0 };
  return { ok: existsSync(outPath), path: outPath, ms: Date.now() - t0 };
}

/** 用 ffmpeg 把「一张图 + 一段旁白」合成一个短视频（图不动、音轨走旁白） */
/** TTS 不可用时的兜底：图片 + 本地 BGM 合成带音乐的视频（没有人声，但至少不是无声图片） */
export async function composeImageMusicVideo(
  imagePath: string,
  musicPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; seconds?: number; volume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  if (!existsSync(imagePath)) return { ok: false, reason: `image_not_found:${imagePath}` };
  if (!existsSync(musicPath)) return { ok: false, reason: `music_not_found:${musicPath}` };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const seconds = Math.max(3, Math.min(30, Number(opts.seconds ?? 8)));
  const vol = Math.max(0, Math.min(1, Number(opts.volume ?? 0.35)));
  const args = [
    '-y',
    '-loop', '1', '-i', imagePath,
    '-stream_loop', '-1', '-i', musicPath,
    '-filter_complex', `[1:a]volume=${vol}[a]`,
    '-map', '0:v:0', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
    '-t', String(seconds),
    '-c:a', 'aac', '-b:a', '128k', '-shortest',
    outPath,
  ];
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (r.status !== 0) return { ok: false, reason: `ffmpeg_failed:${String(r.stderr ?? '').slice(-160)}`, ms: Date.now() - t0 };
  return { ok: existsSync(outPath), path: outPath, ms: Date.now() - t0 };
}

/** 给已有视频叠加内置 BGM（保留原音轨，人声/环境声混进去）。 */
export async function addMusicToVideo(
  videoPath: string,
  musicPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; volume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  if (!existsSync(videoPath)) return { ok: false, reason: 'video_not_found' };
  const musicUrl = /^https?:\/\//i.test(musicPath);
  if (!musicUrl && !existsSync(musicPath)) return { ok: false, reason: 'music_not_found' };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const vol = Math.max(0.05, Math.min(0.5, Number(opts.volume ?? 0.35)));
  const probe = spawnSync('ffprobe', ['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1', videoPath], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const duration = Math.max(1, Math.min(30, Number(String(probe.stdout ?? '').trim()) || 6));
  // normalize=0 很关键：amix 默认会把两路各压一半，人声听上去突然变小；
  // 关掉归一化后原声保持原样，BGM 只加它自己的音量。
  const fadeOutAt = Math.max(0, duration - 1.2);
  const mixArgs = [
    '-y', '-i', videoPath, '-i', musicPath,
    '-filter_complex', `[0:a]apad[a0];[1:a]volume=${vol},afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutAt}:d=1.2[m];[a0][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]`,
    '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-t', String(duration), outPath,
  ];
  let r = await run(cmd, mixArgs, 120_000);
  if (!r.ok || !existsSync(outPath)) {
    // 源视频没有音轨时 amix 会失败，退化为只挂 BGM（同样做首尾淡入淡出）。
    const fallback = ['-y', '-i', videoPath, '-i', musicPath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-af', `volume=${vol},afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutAt}:d=1.2`, '-t', String(duration), outPath];
    r = await run(cmd, fallback, 120_000);
  }
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${r.code}:${r.err}`.slice(0, 160), ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/** 用另一条音轨**完全替换**视频原声（画面不动）。
 *  用途：H3 原生音频在 silent 模式下仍可能带出含糊人声；直接换成 BGM 更稳。 */
export async function replaceVideoAudio(
  videoPath: string,
  audioPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; volume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  if (!existsSync(videoPath)) return { ok: false, reason: 'video_not_found' };
  if (!existsSync(audioPath)) return { ok: false, reason: 'audio_not_found' };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const vol = Math.max(0.03, Math.min(0.5, Number(opts.volume ?? 0.18)));
  const args = [
    '-y', '-i', videoPath, '-i', audioPath,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
    '-af', `volume=${vol},afade=t=in:st=0:d=0.8,afade=t=out:st=2.2:d=0.8`,
    '-shortest', outPath,
  ];
  const r = await run(cmd, args, 120_000);
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${r.code}:${r.err}`.slice(0, 160), ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/** 把成片放大到 1080 高（lanczos + 轻锐化），只重编码视频、音轨原样复制。 */
export async function upscaleVideo(
  videoPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; height?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  if (!existsSync(videoPath)) return { ok: false, reason: 'video_not_found' };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const h = Math.max(480, Math.min(2160, Math.round(Number(opts.height ?? 1080))));
  const args = [
    '-y', '-i', videoPath,
    '-vf', `scale=-2:${h}:flags=lanczos,unsharp=5:5:0.35`,
    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium',
    '-c:a', 'copy', '-movflags', '+faststart', outPath,
  ];
  const r = await run(cmd, args, 300_000);
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${r.code}:${r.err}`.slice(0, 160), ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/**
 * 读视频真实时长（秒）。给「旁白要配得上画面长度」用：
 * 音频比画面长会被 -shortest 截成半句，比画面短则后面干瞪眼。
 * 拿不到就返回 0，让调用方用保守默认值。
 */
export async function probeVideoSeconds(
  videoPath: string,
  opts: { ffmpegPath?: string } = {},
): Promise<number> {
  try {
    if (!existsSync(videoPath)) return 0;
    const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
    // ffprobe 与 ffmpeg 同目录；没配路径时直接用 ffprobe
    const probe = cmd.replace(/ffmpeg(\.exe)?$/i, (m) => (/\.exe$/i.test(m) ? 'ffprobe.exe' : 'ffprobe'));
    const r = spawnSync(
      probe,
      ['-hide_banner', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true },
    );
    const first = String(r.stdout ?? '').trim().split(/\r?\n/)[0];
    const sec = Number(first);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  } catch {
    return 0;
  }
}

/**
 * 旁白脚本清洗：去掉发帖用的 #话题、emoji、链接和多余空白——那些念不出来。
 * 与 voiceLineForSeconds 的区别：这里**不按秒截断**，返回完整要说的话，
 * 交给 splitVoiceScript 切段、再交给 TTS 分批合成（拼起来就是整段）。
 */
export function voiceScript(text: string): string {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{20E3}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 把整段旁白按标点切成适合 TTS 的小段（每段 ≤ maxChars）。
 * 用户口径（2026-11-24）："说话只说一半就停，能不能多次拼接" ——
 * 所以不是截短文本，而是**多段各自合成再拼成一条**，话是完整的。
 */
export function splitVoiceScript(text: string, maxChars = 30): string[] {
  const clean = voiceScript(text);
  if (!clean) return [];
  const max = Math.max(8, Math.min(120, Number(maxChars) || 30));
  // 先按句读切；太长的再按逗号/顿号细切；仍然太长的硬切
  const rough = clean.split(/(?<=[。！？!?；;\n])/).flatMap((s) => s.split(/(?<=[，,、：:])/));
  const out: string[] = [];
  for (const piece of rough) {
    let p = piece.trim();
    while (p.length > max) {
      let cut = -1;
      for (const m of ['，', '、', '；', '：', ' ', '']) {
        const i = m ? p.lastIndexOf(m, max) : -1;
        if (i > cut) cut = i;
      }
      if (cut < Math.floor(max * 0.5)) cut = max;
      out.push(p.slice(0, cut).trim());
      p = p.slice(cut).trim();
    }
    if (p) out.push(p);
  }
  return out.filter((s) => s.length > 0);
}

/**
 * 音频变速（atempo）。只在小幅超出画面（≤25%）时用：
 * 把话压进画面里，比"延长视频/截半句"都自然。factor ∈ [1, 2]。
 */
export async function speedUpAudio(
  audioPath: string,
  factor: number,
  outPath: string,
  opts: { ffmpegPath?: string } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  const f = Math.max(1, Math.min(2, Number(factor) || 1));
  if (!existsSync(audioPath)) return { ok: false, reason: 'audio_not_found' };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const r = await run(cmd, ['-y', '-i', audioPath, '-filter:a', `atempo=${f.toFixed(3)}`, '-c:a', 'pcm_s16le', outPath], 120_000);
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${String(r.err ?? '').slice(-160)}`, ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/**
 * 按画面时长裁一句旁白台词。
 * 实测本机 GPT-SoVITS 中文语速 ≈ 5.3 字/秒（21 字念了 3.94 秒），
 * 所以按 5.2 字/秒、留 0.9 余量算预算；最少 10 字（免得只剩"嗯"）。
 * 超长时优先在标点处断开——宁可少说一句，也不要像切断的半句。
 * 顺带清掉发帖用的 #话题 标签和 emoji（那些念不出来）。
 */
export function voiceLineForSeconds(text: string, seconds: number, charsPerSec = 5.2): string {
  const clean = String(text ?? '')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sec = Number.isFinite(seconds) && seconds > 0 ? seconds : 6;
  const budget = Math.max(10, Math.floor(sec * charsPerSec * 0.9));
  if (clean.length <= budget) return clean;
  const head = clean.slice(0, budget);
  // 在预算范围内找最后一个句读；断点太靠前（<60%）就宁可硬截，不留一句没头没尾的
  const marks = ['，', '。', '！', '？', '；', '：', '、', '…', '~'];
  let cut = -1;
  for (const m of marks) {
    const i = head.lastIndexOf(m);
    if (i > cut) cut = i;
  }
  if (cut >= Math.floor(budget * 0.6)) return head.slice(0, cut).trim();
  return head.trim();
}

/**
 * 给已有视频替换成 TTS 旁白音轨（画面原样，音轨只留她自己的声音）。
 *
 * 2026-11-24 修正：原来固定 `-shortest`。旁白比画面短时（常见：4 秒话配 6 秒画面）
 * ffmpeg 会把**画面也截到 4 秒**，视频后半段整段消失；旁白比画面长时又会被砍成半句。
 * 现在：
 *  - 默认以画面时长为准（音频用 apad 补静音、超长部分截掉），画面一秒不少；
 *  - 给了 padVideoToSeconds 且大于画面时长时，**画面循环延长到那个长度**，
 *    让"话说完"优先于"画面只播一遍"（用户不接受说一半就停）。
 */
export async function muxVideoWithVoice(
  videoPath: string,
  audioPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; maxSeconds?: number; padVideoToSeconds?: number; mixOriginalVolume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  mkdirSync(join(outPath, '..'), { recursive: true });
  const sec = Number(opts.maxSeconds ?? 0);
  const pad = Number(opts.padVideoToSeconds ?? 0);
  const needPad = Number.isFinite(pad) && pad > 0 && (!Number.isFinite(sec) || pad > sec + 0.05);
  const outSec = needPad ? pad : sec;
  // 2026-11-24 用户口径：视频里物体碰撞之类的**原声要尽量保留**，只是不许再叠音乐。
  // mixOriginalVolume>0 且原片确实有音轨时：原声压到这个音量当底噪，旁白为主要声源。
  const mixVol = Math.max(0, Math.min(1, Number(opts.mixOriginalVolume ?? 0)));
  const keepOriginal = mixVol > 0 && (await hasAudioStream(videoPath, { ffmpegPath: cmd }));

  const args = ['-y', ...(needPad ? ['-stream_loop', '-1'] : []), '-i', videoPath, '-i', audioPath];
  if (keepOriginal) {
    args.push(
      '-filter_complex',
      `[0:a]volume=${mixVol.toFixed(2)}[a0];[1:a]volume=1[a1];[a0][a1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,apad[a]`,
      '-map', '0:v:0',
      '-map', '[a]',
    );
  } else {
    args.push('-map', '0:v:0', '-map', '1:a:0');
  }
  if (needPad) {
    // 循环读入后时间戳不连续，copy 会出错，必须重编码（短片子很快）
    args.push('-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24', '-c:a', 'aac');
  } else {
    args.push('-c:v', 'copy', '-c:a', 'aac');
  }
  if (!keepOriginal && Number.isFinite(outSec) && outSec > 0) {
    args.push('-af', 'apad');
  }
  if (Number.isFinite(outSec) && outSec > 0) {
    args.push('-t', outSec.toFixed(3));
  }
  args.push(outPath);
  const r = await run(cmd, args, needPad ? 300_000 : 60_000);
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${String(r.err ?? '').slice(-160)}`, ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/** 这条媒体文件里有没有音频流（H3 有些工作流只出画面，硬混音会失败） */
export async function hasAudioStream(mediaPath: string, opts: { ffmpegPath?: string } = {}): Promise<boolean> {
  try {
    if (!existsSync(mediaPath)) return false;
    const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
    const probe = cmd.replace(/ffmpeg(\.exe)?$/i, (m) => (/\.exe$/i.test(m) ? 'ffprobe.exe' : 'ffprobe'));
    const r = spawnSync(
      probe,
      ['-hide_banner', '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', mediaPath],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true },
    );
    return /audio/.test(String(r.stdout ?? ''));
  } catch {
    return false;
  }
}

/**
 * 「图 + 旁白」合成短视频，支持**多张图依次轮播**（2026-11-24 用户口径：
 * "纯图加旁白的那种可以多两张图，不是一直循环一张图"）。
 *
 * 图片按旁白时长均分：每张至少 2 秒；统一缩放到 1080×1920 并居中留黑边（平台1竖屏），
 * 尺寸不一致也不会拼失败。总时长以音频为准（音频短则画面尾部静音）。
 */
export async function composeImagesAudioVideo(
  images: string[],
  audioPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; seconds?: number; musicPath?: string; musicVolume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  const imgs = Array.from(new Set(images.map((x) => String(x ?? '').trim()).filter((x) => x && existsSync(x)))).slice(0, 3);
  if (!imgs.length) return { ok: false, reason: 'image_not_found' };
  if (!existsSync(audioPath)) return { ok: false, reason: `audio_not_found:${audioPath}` };
  mkdirSync(join(outPath, '..'), { recursive: true });
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';

  const fallbackSec = Math.max(3, Math.min(15, Number(opts.seconds ?? 6)));
  const audioSec = (await probeVideoSeconds(audioPath, { ffmpegPath: cmd })) || fallbackSec;
  const per = Math.max(2, audioSec / imgs.length);
  const total = (per * imgs.length).toFixed(2);

  const args: string[] = ['-y'];
  for (const img of imgs) {
    args.push('-loop', '1', '-t', per.toFixed(2), '-i', img);
  }
  args.push('-i', audioPath);
  const filters: string[] = [];
  for (let i = 0; i < imgs.length; i++) {
    filters.push(
      `[${i}:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=24,format=yuv420p[v${i}]`,
    );
  }
  filters.push(`${imgs.map((_, i) => `[v${i}]`).join('')}concat=n=${imgs.length}:v=1:a=0[v]`);
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map', '[v]',
    '-map', `${imgs.length}:a`,
    '-af', 'apad',
    '-c:v', 'libx264',
    '-crf', '20',
    '-preset', 'veryfast',
    '-r', '24',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-t', total,
    outPath,
  );
  const r = await run(cmd, args, 180_000);
  if (!r.ok || !existsSync(outPath)) return { ok: false, reason: `ffmpeg_failed:${r.code}:${String(r.err ?? '').slice(-120)}`.slice(0, 200), ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}

/** 兼容旧调用：单图就是 1 张的多图轮播 */
export async function composeImageAudioVideo(
  imagePath: string,
  audioPath: string,
  outPath: string,
  opts: { ffmpegPath?: string; seconds?: number; musicPath?: string; musicVolume?: number } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  // 旧参数里的 musicPath/musicVolume 不再生效：用户口径「有旁白绝不混音乐」
  void opts.musicPath;
  void opts.musicVolume;
  return composeImagesAudioVideo([imagePath], audioPath, outPath, { ffmpegPath: opts.ffmpegPath, seconds: opts.seconds });
}

/**
 * 把多段视频按顺序拼成一条（带音轨）。
 * 用途：H3 单次生成能解码的帧数受内存限制（本机 121 帧 + 0.5MP 解码会 hostbuf OOM），
 * 想要「一段小剧情」只能拆成 2–3 个镜头分别生成，再硬切拼接。
 *
 * 优先 concat demuxer + `-c copy`（秒级、零重编码）；各段参数不一致时 ffmpeg 会失败，
 * 自动退回 filter_complex 重编码（统一到 24fps / aac）。
 */
export async function concatVideos(
  inputs: string[],
  opts: { ffmpegPath?: string; outPath?: string } = {},
): Promise<{ ok: boolean; path?: string; reason?: string; ms?: number }> {
  const t0 = Date.now();
  const cmd = String(opts.ffmpegPath ?? '').trim() || 'ffmpeg';
  const list = inputs.map((x) => String(x ?? '')).filter((x) => x && existsSync(x));
  if (list.length < 2) return { ok: false, reason: `need_two_inputs:${list.length}` };
  const outPath = opts.outPath ?? list[0].replace(/\.(mp4|mov|webm|mkv|m4v)$/i, '') + `-concat${list.length}.mp4`;
  const listFile = outPath + '.txt';
  try {
    writeFileSync(listFile, list.map((p) => `file '${resolve(p).replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
  } catch (e) {
    return { ok: false, reason: `list_write_failed:${e instanceof Error ? e.message : String(e)}`.slice(0, 160) };
  }
  const fast = await run(cmd, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outPath], 180_000);
  if (fast.ok && existsSync(outPath) && statSync(outPath).size > 1024) {
    try {
      unlinkSync(listFile);
    } catch {
      /* ignore */
    }
    return { ok: true, path: outPath, ms: Date.now() - t0 };
  }
  const args: string[] = ['-y', '-loglevel', 'error'];
  for (const p of list) args.push('-i', p);
  const n = list.length;
  const pads: string[] = [];
  for (let i = 0; i < n; i++) pads.push(`[${i}:v:0][${i}:a:0]`);
  args.push(
    '-filter_complex',
    `${pads.join('')}concat=n=${n}:v=1:a=1[v][a]`,
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '24',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    outPath,
  );
  const slow = await run(cmd, args, 300_000);
  try {
    unlinkSync(listFile);
  } catch {
    /* ignore */
  }
  if (!slow.ok || !existsSync(outPath)) return { ok: false, reason: `concat_failed:${slow.code}:${slow.err}`.slice(0, 160), ms: Date.now() - t0 };
  return { ok: true, path: outPath, ms: Date.now() - t0 };
}
