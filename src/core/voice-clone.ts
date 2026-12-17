/**
 * 音色克隆 job（内存状态机）：上传 → 提取特征 → 合成测试音 → 完成。
 *
 * - 阶段真实推进：percent 只增不减，每阶段带中文 message；
 * - 全局串行：同一时刻只跑一个克隆 job，避免多条流程同时抢 GPU；
 * - job 只存活 10 分钟（完成后清理），不落盘持久化。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Engine } from './pipeline.ts';
import type { VoiceEntry } from './voices.ts';
import { resolveFfmpeg as unifiedFfmpeg } from './voice-audio.ts';

const run = promisify(execFile);

/** job 内存保留时长 */
const JOB_TTL_MS = 10 * 60 * 1000;
/** 参考音频时长要求（秒） */
const MIN_DURATION_SEC = 3;
const MAX_DURATION_SEC = 15;
/** ASR 失败 / 空文本时的兜底参考台词 */
const DEFAULT_PROMPT_TEXT = '这是音色参考音频。';

export type CloneStage = 'queued' | 'upload' | 'extract' | 'synth' | 'done' | 'error';

export interface CloneJobView {
  ok: boolean;
  jobId: string;
  stage: CloneStage;
  percent: number;
  message: string;
  voice?: VoiceEntry;
  previewUrl?: string;
  error?: string;
}

export interface StartCloneResult {
  ok: boolean;
  jobId?: string;
  error?: string;
  message?: string;
}

interface CloneJob {
  id: string;
  name: string;
  stage: CloneStage;
  percent: number;
  message: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  buf?: Buffer;
  ext?: string;
  voice?: VoiceEntry;
  previewUrl?: string;
  error?: string;
}

const jobs = new Map<string, CloneJob>();
/** 串行队列：clone 流程一个接一个跑 */
let chain: Promise<void> = Promise.resolve();

/* ---------------- 纯逻辑（可单测） ---------------- */

export interface SpeakSegmentInput {
  emotion: string;
  text: string;
}

export const MAX_SPEAK_SEGMENTS = 12;
export const MAX_SPEAK_CHARS = 400;

/**
 * 限制逐句合成的规模：段数 ≤12、总字数 ≤400（按 code point 计），超限截断并给出 warnings。
 */
export function clampSpeakSegments(raw: unknown): { segments: SpeakSegmentInput[]; warnings: string[] } {
  const warnings: string[] = [];
  const list = Array.isArray(raw) ? raw : [];
  const norm: SpeakSegmentInput[] = [];
  for (const it of list) {
    const obj = (it ?? {}) as { emotion?: unknown; text?: unknown };
    const text = String(obj.text ?? '').trim();
    if (!text) continue;
    norm.push({ emotion: String(obj.emotion ?? '').trim() || '平静', text });
  }
  let picked = norm;
  if (picked.length > MAX_SPEAK_SEGMENTS) {
    warnings.push(`段数超过 ${MAX_SPEAK_SEGMENTS}，已截断为前 ${MAX_SPEAK_SEGMENTS} 段`);
    picked = picked.slice(0, MAX_SPEAK_SEGMENTS);
  }
  const out: SpeakSegmentInput[] = [];
  let used = 0;
  let truncated = false;
  for (const s of picked) {
    if (used >= MAX_SPEAK_CHARS) {
      truncated = true;
      break;
    }
    const chars = Array.from(s.text);
    const room = MAX_SPEAK_CHARS - used;
    if (chars.length <= room) {
      out.push(s);
      used += chars.length;
    } else {
      out.push({ emotion: s.emotion, text: chars.slice(0, room).join('') });
      used = MAX_SPEAK_CHARS;
      truncated = true;
    }
  }
  if (truncated) warnings.push(`总字数超过 ${MAX_SPEAK_CHARS}，已截断`);
  return { segments: out, warnings };
}

/** 解析 dataURL：只接受音频（wav/mpeg/mp4/ogg/webm，兼容 mp3/m4a） */
export function parseAudioDataUrl(dataUrl: string): { ok: true; buf: Buffer; ext: string; mime: string } | { ok: false; error: string; message: string } {
  const m = /^data:(audio\/(?:wav|mpeg|mp3|mp4|m4a|x-m4a|ogg|webm));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl ?? '').trim());
  if (!m) {
    return { ok: false, error: 'bad_audio_data', message: '只支持 wav/mp3/m4a/ogg/webm 音频（dataURL base64）' };
  }
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return { ok: false, error: 'bad_audio_data', message: '音频内容为空' };
  const ext = mime.includes('wav') ? 'wav' : mime.includes('mpeg') || mime.includes('mp3') ? 'mp3' : mime.includes('ogg') ? 'ogg' : mime.includes('webm') ? 'webm' : 'm4a';
  return { ok: true, buf, ext, mime };
}

/** 从 wav 头估算时长（秒）；非 wav 或头部残缺返回 null */
export function wavDurationSec(buf: Buffer): number | null {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      if (off + 20 > buf.length) return null;
      byteRate = buf.readUInt32LE(off + 16); // fmt 块：format(2) channels(2) sampleRate(4) byteRate(4)
    } else if (id === 'data') {
      if (!byteRate) return null;
      const avail = Math.min(size, buf.length - (off + 8));
      if (avail <= 0) return null;
      return avail / byteRate;
    }
    off += 8 + size + (size % 2);
    if (size <= 0) return null;
  }
  return null;
}

/* ---------------- ffmpeg（统一解析在 voice-audio.ts；本文件只做转发 + 时长解析） ---------------- */

/**
 * 兼容旧导出：这个文件以前自带一套 ffmpeg 探测（只认 FFMPEG_PATH / PATH），
 * 与 voice.ts / asr.ts / song.ts / voice-audio.ts 各不相同（P1-6）。现在统一走
 * voice-audio.resolveFfmpeg —— 顺带能认 dynamic.ffmpegPath（设置页「一键安装」写的就是它）。
 */
export async function resolveFfmpeg(values: Record<string, unknown> = {}): Promise<string | null> {
  return unifiedFfmpeg(values);
}

/** 从 ffmpeg stderr 的 `Duration: 00:00:05.12` 解析秒数（纯函数，便于单测） */
export function parseFfmpegDuration(text: string): number | null {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text ?? ''));
  if (!m) return null;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

/** 读时长：ffmpeg -i（不带输出必然报错，但 stderr 里有 Duration）；拿不到返回 null */
export async function probeDurationSec(file: string, values: Record<string, unknown> = {}): Promise<number | null> {
  const bin = await resolveFfmpeg(values);
  if (!bin) return null;
  try {
    const { stderr } = await run(bin, ['-hide_banner', '-i', file], { timeout: 15000, windowsHide: true });
    return parseFfmpegDuration(String(stderr ?? ''));
  } catch (e) {
    // 正常路径：没有输出文件 → 退出码 1，Duration 仍在 stderr
    const stderr = (e as { stderr?: unknown })?.stderr;
    return parseFfmpegDuration(String(stderr ?? ''));
  }
}

/** 统一成 32k 单声道 wav；没有 ffmpeg 时 skipped=true（调用方用原始音频继续并如实标注） */
export async function normalizeToMonoWav(src: string, dst: string, values: Record<string, unknown> = {}): Promise<{ ok: boolean; skipped?: boolean; ffmpeg?: boolean }> {
  const bin = await resolveFfmpeg(values);
  if (!bin) return { ok: false, skipped: true, ffmpeg: false };
  try {
    await run(bin, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '32000', '-c:a', 'pcm_s16le', dst], {
      timeout: 60000,
      windowsHide: true,
    });
    return { ok: existsSync(dst), ffmpeg: true };
  } catch {
    return { ok: false, ffmpeg: true };
  }
}

/* ---------------- job 管理 ---------------- */

function nowId(): string {
  return 'clone-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

function progress(job: CloneJob, stage: CloneStage, percent: number, message: string): void {
  job.stage = stage;
  job.percent = Math.max(job.percent, Math.max(0, Math.min(100, Math.round(percent)))); // 单调递增
  job.message = message;
  job.updatedAt = Date.now();
}

/** 过期清理：完成/失败且超过 10 分钟未更新的 job 删掉；运行中/排队中的不删 */
function sweep(): void {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.running || j.stage === 'queued') continue;
    if (now - j.updatedAt > JOB_TTL_MS) jobs.delete(id);
  }
}

function view(j: CloneJob): CloneJobView {
  return {
    ok: j.stage !== 'error',
    jobId: j.id,
    stage: j.stage,
    percent: j.percent,
    message: j.message,
    voice: j.voice,
    previewUrl: j.previewUrl,
    error: j.error,
  };
}

export function getCloneJob(jobId: string): CloneJobView | null {
  sweep();
  const j = jobs.get(String(jobId ?? ''));
  return j ? view(j) : null;
}

/**
 * 创建克隆 job：先做同步校验（名称 1–24 字、dataURL 音频、1KB–12MB），再入串行队列异步跑。
 */
export function startCloneJob(engine: Engine, input: { name: string; dataUrl: string }): StartCloneResult {
  const name = String(input?.name ?? '').trim();
  const nameLen = Array.from(name).length;
  if (nameLen < 1 || nameLen > 24) return { ok: false, error: 'bad_name', message: '音色名称需要 1–24 个字' };
  const parsed = parseAudioDataUrl(String(input?.dataUrl ?? ''));
  if (!parsed.ok) return { ok: false, error: parsed.error, message: parsed.message };
  if (parsed.buf.length < 1000 || parsed.buf.length > 12 * 1024 * 1024) {
    return { ok: false, error: 'audio_size', message: '音频需在 1KB–12MB 之间' };
  }
  sweep();
  const job: CloneJob = {
    id: nowId(),
    name,
    stage: 'queued',
    percent: 0,
    message: '排队中…',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    running: false,
    buf: parsed.buf,
    ext: parsed.ext,
  };
  jobs.set(job.id, job);
  // 串行入队：前一个 job 结束（成功或失败）才轮到下一个
  chain = chain
    .then(() => executeClone(engine, job))
    .catch(() => undefined);
  return { ok: true, jobId: job.id };
}

async function executeClone(engine: Engine, job: CloneJob): Promise<void> {
  if (job.running) return; // 防并发重复消费
  job.running = true;
  const tmpDir = join(engine.store.runtimeDir, 'voice-clone');
  mkdirSync(tmpDir, { recursive: true });
  const rawPath = join(tmpDir, `${job.id}-raw.${job.ext ?? 'wav'}`);
  const normPath = join(tmpDir, `${job.id}-ref.wav`);
  try {
    const buf = job.buf ?? Buffer.alloc(0);
    const ext = job.ext ?? 'wav';
    // P1-6：ffmpeg 走统一解析，需要 settings 里的 dynamic.ffmpegPath（一键安装写的就是它）
    let values: Record<string, unknown> = {};
    try {
      values = (await engine.settings.load()).values;
    } catch {
      values = {};
    }

    /* ---- upload 5 → 20：解码/校验/时长 3–15s ---- */
    progress(job, 'upload', 5, '正在解码音频…');
    if (!buf.length) throw new Error('音频内容为空');
    progress(job, 'upload', 12, '正在校验音频大小与时长…');
    writeFileSync(rawPath, buf);
    let dur = ext === 'wav' ? wavDurationSec(buf) : null;
    if (dur === null) dur = await probeDurationSec(rawPath, values);
    if (dur !== null && (dur < MIN_DURATION_SEC || dur > MAX_DURATION_SEC)) {
      throw new Error(`音频时长 ${dur.toFixed(1)} 秒，需要 ${MIN_DURATION_SEC}–${MAX_DURATION_SEC} 秒`);
    }
    progress(job, 'upload', 20, dur !== null ? `音频校验通过（${dur.toFixed(1)} 秒）` : '音频校验通过（本机缺 ffmpeg，非 wav 无法测时长）');

    /* ---- extract 20 → 55：落盘 + 统一 mono 32k + ASR ---- */
    progress(job, 'extract', 26, '正在落盘参考音频…');
    const bin = await resolveFfmpeg(values);
    progress(job, 'extract', 34, bin ? '正在统一采样率（单声道 32k）…' : '未检测到 ffmpeg，跳过重采样（用原始音频）');
    const nr = bin ? await normalizeToMonoWav(rawPath, normPath, values) : { ok: false, skipped: true, ffmpeg: false };
    const refPath = nr.ok ? normPath : rawPath;
    const refExt = nr.ok ? 'wav' : ext;
    if (nr.ok) {
      // 统一后重新量一次时长（转码可能裁掉静音/无效帧）
      const d2 = await probeDurationSec(normPath, values);
      if (d2 !== null && (d2 < MIN_DURATION_SEC || d2 > MAX_DURATION_SEC)) {
        throw new Error(`音频有效时长 ${d2.toFixed(1)} 秒，需要 ${MIN_DURATION_SEC}–${MAX_DURATION_SEC} 秒`);
      }
      progress(job, 'extract', 40, `已统一为单声道 32k（${d2 !== null ? d2.toFixed(1) + ' 秒' : '时长未测出'}）`);
    } else if (nr.skipped) {
      // 缺 ffmpeg：只能对 wav 头兜底，非 wav 的采样率/时长无法校验 —— 如实标注
      const d1 = ext === 'wav' ? wavDurationSec(buf) : null;
      if (d1 !== null && (d1 < MIN_DURATION_SEC || d1 > MAX_DURATION_SEC)) {
        throw new Error(`音频时长 ${d1.toFixed(1)} 秒，需要 ${MIN_DURATION_SEC}–${MAX_DURATION_SEC} 秒`);
      }
      progress(job, 'extract', 40, '未重采样：本机缺 ffmpeg，直接使用原始音频');
    } else {
      progress(job, 'extract', 40, '重采样失败，直接使用原始音频');
    }
    const refBuf = await readFile(refPath);
    progress(job, 'extract', 46, '正在识别参考台词（ASR）…');
    let promptText = '';
    try {
      const { transcribeAudio } = await import('./asr.ts');
      const asr = await transcribeAudio(engine, refPath);
      if (asr.ok && String(asr.text ?? '').trim()) promptText = String(asr.text).trim();
    } catch {
      /* ASR 失败不阻断克隆 */
    }
    progress(job, 'extract', 55, promptText ? '参考特征提取完成' : '参考特征提取完成（ASR 不可用，用默认台词）');

    /* ---- synth 55 → 92：先用这段参考音试合成，能出声再入库（P1-8） ---- */
    // 以前是先 registerVoice（pending:true）再试音，试音失败就留下一个坏音色。
    // 现在顺序反过来：refOverride 直接拿这段音频试，成功才注册 —— 失败什么都不留。
    progress(job, 'synth', 60, '正在用这段参考音试合成…');
    let previewUrl: string | undefined;
    {
      const mod = (await import('./voice.ts')) as unknown as {
        voicePreviewRef?: (
          e: Engine,
          o: { ref: string; promptText?: string; text?: string; force?: boolean; voiceName?: string; timeoutMs?: number },
        ) => Promise<{ ok?: boolean; file?: string; error?: string }>;
      };
      if (typeof mod.voicePreviewRef !== 'function') throw new Error('voice_preview_unavailable');
      const previewSec = Number(values['voice.previewTimeoutSec'] ?? 0);
      const pv = await mod.voicePreviewRef(engine, {
        ref: refPath,
        promptText: promptText || DEFAULT_PROMPT_TEXT,
        voiceName: job.name,
        force: true, // 用户显式动作：语音总开关关闭也要试音
        ...(previewSec > 0 ? { timeoutMs: Math.max(10_000, Math.min(300_000, previewSec * 1000)) } : {}),
      });
      if (!pv?.ok || !pv?.file) throw new Error(pv?.error || 'preview_failed');
      previewUrl = '/api/voice/audio/' + basename(pv.file);
    }
    progress(job, 'synth', 78, '试音通过，正在注册音色…');
    const { registerVoice } = await import('./voices.ts');
    const voice = await registerVoice(engine, job.name, refBuf, refExt, promptText || DEFAULT_PROMPT_TEXT);
    job.voice = voice;
    job.previewUrl = previewUrl;
    job.updatedAt = Date.now();

    /* ---- done 100 ---- */
    progress(job, 'done', 100, '克隆完成，可以试听并保存音色');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 失败原因要能直接指向该修什么（以前只有一句「测试音合成失败」）
    const hint = /tts_reference_missing/.test(msg)
      ? '（参考音频不可用：文件不存在或不可读）'
      : /tts_timeout|timeout/i.test(msg)
        ? '（试音超时：可调大 voice.previewTimeoutSec，或先确认 TTS 服务能起来）'
        : /voice_preview_unavailable/.test(msg)
          ? '（语音模块没加载 voicePreviewRef：检查构建产物是否最新）'
          : /all_segments_failed|preview_failed|sapi_unavailable|chattts_|gptsovits_/.test(msg)
            ? '（TTS 后端没出声：看 /api/voice/status 的 backend 与探测结果）'
            : '';
    job.stage = 'error';
    job.error = msg;
    job.percent = Math.max(job.percent, 5);
    job.message = '克隆失败：' + msg + hint;
    job.updatedAt = Date.now();
  } finally {
    job.buf = undefined; // 释放内存（12MB 级 buffer 不留 10 分钟）
    job.running = false;
    job.updatedAt = Date.now();
    void rm(rawPath, { force: true }).catch(() => undefined);
    void rm(normPath, { force: true }).catch(() => undefined);
  }
}
