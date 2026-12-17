/**
 * 语音音频后处理：ffmpeg 韵律（音高/音量）+ 段间静音拼接。
 *
 * 只做「合成之后的音频加工」，不关心 TTS 后端与显存调度（那是 voice.ts 的事）。
 * 依赖约定：
 * - ffmpeg 优先用 <ttsRoot>/ffmpeg.exe，不存在则用 PATH 上的 ffmpeg；
 * - 采样率优先用 ffprobe（<ttsRoot>/ffprobe.exe 或 PATH），都没有时读 wav 头兜底（不写死 32000）。
 */
import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * ffmpeg 解析（全项目唯一实现；voice.ts 再导出给语音层各调用点）：
 *  1) 设置项 dynamic.ffmpegPath —— 官方「一键安装」写回的就是它；
 *  2) 环境变量 FFMPEG_PATH / PA_FFMPEG；
 *  3) PATH 上的 ffmpeg；
 *  4) 常见安装位置（<voice.ttsRoot>/ffmpeg.exe、%LOCALAPPDATA%\bin、~/.local/bin、/usr/bin …）。
 * 命中前都跑一次 `-version` 真探测，避免「文件在但跑不起来」被当成可用。
 */
export function ffmpegCandidates(values: Record<string, unknown> = {}): string[] {
  const out: string[] = [];
  const push = (p: unknown) => {
    const s = String(p ?? '').trim();
    if (s) out.push(s);
  };
  push(values['dynamic.ffmpegPath']);
  push(process.env.FFMPEG_PATH);
  push(process.env.PA_FFMPEG);
  // PATH 上的 ffmpeg（交给系统解析）
  push('ffmpeg');
  const ttsRoot = String(values['voice.ttsRoot'] ?? '').trim();
  if (ttsRoot) push(join(ttsRoot, 'ffmpeg.exe'));
  const localApp = String(process.env.LOCALAPPDATA ?? '').trim();
  if (localApp) push(join(localApp, 'bin', 'ffmpeg.exe'));
  const home = String(process.env.USERPROFILE ?? process.env.HOME ?? '').trim();
  if (home) push(join(home, '.local', 'bin', 'ffmpeg.exe'));
  push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  push('/usr/local/bin/ffmpeg');
  push('/usr/bin/ffmpeg');
  return Array.from(new Set(out));
}

/** 解析缓存：key = 入参快照。设置写完 dynamic.ffmpegPath 后 key 变化，旧结果自动失效（不吃启动时的旧缓存） */
const ffmpegCache = new Map<string, string | null>();

function ffmpegCacheKey(values: Record<string, unknown>): string {
  return [
    String(values['dynamic.ffmpegPath'] ?? ''),
    String(values['voice.ttsRoot'] ?? ''),
    String(process.env.FFMPEG_PATH ?? ''),
    String(process.env.PA_FFMPEG ?? ''),
  ].join('|');
}

/** 清空解析缓存（设置页刚写完 dynamic.ffmpegPath 时可主动调；正常不需要） */
export function resetFfmpegCache(): void {
  ffmpegCache.clear();
}

/** 找一个真能跑的 ffmpeg；找不到返回 null（调用方降级，不抛错） */
export async function resolveFfmpeg(values: Record<string, unknown> = {}): Promise<string | null> {
  const key = ffmpegCacheKey(values);
  if (ffmpegCache.has(key)) return ffmpegCache.get(key) ?? null;
  for (const c of ffmpegCandidates(values)) {
    if (c !== 'ffmpeg' && !existsSync(c)) continue;
    try {
      await run(c, ['-version'], { timeout: 8000, windowsHide: true });
      ffmpegCache.set(key, c);
      return c;
    } catch {
      /* 换下一个候选 */
    }
  }
  ffmpegCache.set(key, null);
  return null;
}

/** 同步兜底（不探测）：只给纯同步路径用；异步路径请用 resolveFfmpeg */
export function ffmpegBin(ttsRoot: string): string {
  const env = String(process.env.FFMPEG_PATH ?? process.env.PA_FFMPEG ?? '').trim();
  if (env && existsSync(env)) return env;
  const local = ttsRoot ? join(ttsRoot, 'ffmpeg.exe') : '';
  return local && existsSync(local) ? local : 'ffmpeg';
}

const probeCache = new Map<string, string | null>();
/** ffprobe 可执行文件：同目录 ffprobe.exe 优先，其次 PATH；都没有返回 null（走 wav 头兜底） */
export async function ffprobeBin(ttsRoot: string): Promise<string | null> {
  const key = String(ttsRoot || '');
  if (probeCache.has(key)) return probeCache.get(key) ?? null;
  // ffmpeg 同目录一般就带 ffprobe：先按统一解析到的 ffmpeg 找兄弟文件
  try {
    const ff = await resolveFfmpeg({ 'voice.ttsRoot': key });
    if (ff && ff !== 'ffmpeg') {
      const sib = join(dirname(ff), 'ffprobe.exe');
      if (existsSync(sib)) {
        probeCache.set(key, sib);
        return sib;
      }
    }
  } catch {
    /* 落到下面的常规探测 */
  }
  const local = key ? join(key, 'ffprobe.exe') : '';
  if (local && existsSync(local)) {
    probeCache.set(key, local);
    return local;
  }
  try {
    await run('ffprobe', ['-version'], { timeout: 8000, windowsHide: true });
    probeCache.set(key, 'ffprobe');
    return 'ffprobe';
  } catch {
    probeCache.set(key, null);
    return null;
  }
}

interface WavInfo {
  sampleRate: number;
  byteRate: number;
  dataBytes: number;
}

/** 读 RIFF 头：采样率 / 字节率 / 数据长度（只读前 64KB，data 的声明长度 + 文件大小算总长） */
export function readWavInfo(file: string): WavInfo | null {
  let buf: Buffer;
  let fileSize = 0;
  try {
    fileSize = statSync(file).size;
    const len = Math.min(fileSize, 65536);
    if (len < 44) return null;
    buf = Buffer.alloc(len);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, len, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let sampleRate = 0;
  let byteRate = 0;
  let dataBytes = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      sampleRate = buf.readUInt32LE(body + 4);
      byteRate = buf.readUInt32LE(body + 8);
    } else if (id === 'data') {
      const declared = size > 0 ? size : fileSize - body;
      dataBytes = Math.max(0, Math.min(declared, fileSize - body));
    }
    if (sampleRate && dataBytes) break;
    if (size <= 0) break;
    off = body + size + (size % 2);
  }
  if (!sampleRate) return null;
  return { sampleRate, byteRate, dataBytes };
}

/**
 * 本机没有 ffprobe 时的兜底：`ffmpeg -hide_banner -i <file>` 的 stderr 里读采样率与时长。
 * （ffmpeg 只给 -i 会以退出码 1 结束，错误对象里带着 stderr，所以必须从 error 里取。）
 */
async function ffmpegProbe(file: string, ttsRoot: string, values: Record<string, unknown> = {}): Promise<{ sampleRate: number | null; durationSec: number | null }> {
  let text = '';
  try {
    const ff = (await resolveFfmpeg(values)) ?? ffmpegBin(ttsRoot);
    const r = await run(ff, ['-hide_banner', '-i', file], { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    text = String(r.stderr ?? '') + String(r.stdout ?? '');
  } catch (e) {
    const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
    text = String(err?.stderr ?? '') + String(err?.stdout ?? '') + String(err?.message ?? '');
  }
  let sampleRate: number | null = null;
  const mHz = /(\d{4,6})\s*Hz/.exec(text);
  if (mHz) {
    const n = Number(mHz[1]);
    if (Number.isFinite(n) && n >= 8000) sampleRate = n;
  }
  let durationSec: number | null = null;
  const mDur = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
  if (mDur) {
    const sec = Number(mDur[1]) * 3600 + Number(mDur[2]) * 60 + Number(mDur[3]);
    if (Number.isFinite(sec) && sec > 0) durationSec = Math.round(sec * 1000) / 1000;
  }
  return { sampleRate, durationSec };
}

/** 采样率：ffprobe → ffmpeg stderr → wav 头兜底 */
export async function probeSampleRate(file: string, ttsRoot: string, values: Record<string, unknown> = {}): Promise<number | null> {
  const bin = await ffprobeBin(ttsRoot);
  if (bin) {
    try {
      const { stdout } = await run(bin, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'default=nw=1:nk=1', file], { timeout: 20000, windowsHide: true });
      const n = Number(String(stdout).trim().split(/\r?\n/)[0]);
      if (Number.isFinite(n) && n >= 8000) return Math.round(n);
    } catch {
      /* 落到 ffmpeg / wav 头兜底 */
    }
  }
  const p = await ffmpegProbe(file, ttsRoot, values);
  if (p.sampleRate) return p.sampleRate;
  return readWavInfo(file)?.sampleRate ?? null;
}

/** 时长（秒）：ffprobe → ffmpeg stderr → wav 头兜底 */
export async function probeDurationSec(file: string, ttsRoot: string, values: Record<string, unknown> = {}): Promise<number | null> {
  const bin = await ffprobeBin(ttsRoot);
  if (bin) {
    try {
      const { stdout } = await run(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeout: 20000, windowsHide: true });
      const n = Number(String(stdout).trim().split(/\r?\n/)[0]);
      if (Number.isFinite(n) && n > 0) return Math.round(n * 1000) / 1000;
    } catch {
      /* 落到 ffmpeg / wav 头兜底 */
    }
  }
  const p = await ffmpegProbe(file, ttsRoot, values);
  if (p.durationSec) return p.durationSec;
  const w = readWavInfo(file);
  if (w && w.byteRate > 0 && w.dataBytes > 0) return Math.round((w.dataBytes / w.byteRate) * 1000) / 1000;
  return null;
}

export interface ProsodyOpts {
  pitchSemitones: number;
  volumeDb: number;
  sampleRate: number;
  /** 额外的语速倍率（仅对合成阶段没有语速参数的引擎用，如 ChatTTS） */
  speed?: number;
}

/**
 * 韵律滤镜链：变调靠 asetrate + aresample 还原采样率（再 atempo 补回时长），音量用 volume。
 * 音高与音量都为 0 时返回 null（调用方跳过该段后处理）。
 */
export function prosodyFilter(o: ProsodyOpts): string | null {
  const sr = Math.max(8000, Math.round(Number(o.sampleRate) || 32000));
  const semis = Number(o.pitchSemitones) || 0;
  const vol = Number(o.volumeDb) || 0;
  const parts: string[] = [];
  const speed = Math.min(2, Math.max(0.5, Number(o.speed) || 1));
  if (Math.abs(semis) >= 0.05) {
    const f = Math.pow(2, semis / 12);
    const tempo = Math.min(2, Math.max(0.5, (1 / f) * speed)); // atempo 安全区间
    parts.push(`asetrate=${sr}*${f.toFixed(6)}`, `aresample=${sr}`, `atempo=${tempo.toFixed(6)}`);
  } else if (Math.abs(speed - 1) >= 0.02) {
    parts.push(`atempo=${speed.toFixed(6)}`);
  }
  if (Math.abs(vol) >= 0.05) parts.push(`volume=${vol.toFixed(2)}dB`);
  return parts.length ? parts.join(',') : null;
}

/** 对单个片段应用韵律滤镜，产物写 outFile（失败返回错误，调用方可退回原始合成音频） */
export async function postProcessSegment(inFile: string, outFile: string, filter: string, ttsRoot: string, values: Record<string, unknown> = {}): Promise<{ ok: boolean; file?: string; error?: string }> {
  try {
    if (!existsSync(inFile)) return { ok: false, error: 'input_missing' };
    mkdirSync(dirname(outFile), { recursive: true });
    const ff = await resolveFfmpeg(values);
    if (!ff) return { ok: false, error: 'ffmpeg_missing' };
    await run(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', inFile, '-filter:a', filter, '-ac', '1', '-c:a', 'pcm_s16le', outFile], {
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (!existsSync(outFile) || statSync(outFile).size < 1000) return { ok: false, error: 'output_empty' };
    return { ok: true, file: outFile };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    return { ok: false, error: err.slice(0, 300) };
  }
}

export interface ConcatOpts {
  ttsRoot: string;
  sampleRate: number;
  gapSec?: number;
  /** 设置快照（含 dynamic.ffmpegPath）；给了就按它解析 ffmpeg，保证「一键装完立刻生效」 */
  values?: Record<string, unknown>;
}

/**
 * 按顺序拼接多段音频，段间插入 gapSec（默认 0.22s）静音。
 * 所有输入统一重采样到同一采样率/单声道后 concat，兼容不同时长/采样率的片段。
 */
export async function concatWithGaps(files: string[], outFile: string, o: ConcatOpts): Promise<{ ok: boolean; file?: string; error?: string }> {
  const list = (files ?? []).filter((f) => !!f && existsSync(f));
  if (!list.length) return { ok: false, error: 'no_input' };
  const sr = Math.max(8000, Math.round(Number(o.sampleRate) || 32000));
  const gap = Math.max(0, Math.min(2, Number(o.gapSec ?? 0.22)));
  try {
    mkdirSync(dirname(outFile), { recursive: true });
    if (list.length === 1) {
      copyFileSync(list[0], outFile);
      if (!existsSync(outFile) || statSync(outFile).size < 1000) return { ok: false, error: 'output_empty' };
      return { ok: true, file: outFile };
    }
    const ff = (await resolveFfmpeg(o.values ?? { 'voice.ttsRoot': o.ttsRoot })) ?? ffmpegBin(o.ttsRoot);
    // 段间静音直接用 lavfi 输入（不落临时文件，避免并发请求互相覆盖）
    const inputs: Array<{ file?: string; lavfi?: boolean }> = [];
    list.forEach((f, i) => {
      inputs.push({ file: f });
      if (gap > 0 && i < list.length - 1) inputs.push({ lavfi: true });
    });
    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const it of inputs) {
      if (it.lavfi) args.push('-f', 'lavfi', '-t', String(gap), '-i', `anullsrc=r=${sr}:cl=mono`);
      else args.push('-i', String(it.file));
    }
    const norm = inputs.map((_, i) => `[${i}:a]aresample=${sr},aformat=sample_fmts=s16:channel_layouts=mono[a${i}]`).join(';');
    const filter = `${norm};${inputs.map((_, i) => `[a${i}]`).join('')}concat=n=${inputs.length}:v=0:a=1[out]`;
    args.push('-filter_complex', filter, '-map', '[out]', '-ar', String(sr), '-ac', '1', '-c:a', 'pcm_s16le', outFile);
    await run(ff, args, { timeout: 240000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    if (!existsSync(outFile) || statSync(outFile).size < 1000) return { ok: false, error: 'output_empty' };
    return { ok: true, file: outFile };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    return { ok: false, error: err.slice(0, 300) };
  }
}

/** ffmpeg 是否真的能跑（自测/诊断用，不阻塞主流程） */
export async function ffmpegUsable(ttsRoot: string, values: Record<string, unknown> = {}): Promise<boolean> {
  return (await resolveFfmpeg({ 'voice.ttsRoot': ttsRoot, ...values })) !== null;
}
