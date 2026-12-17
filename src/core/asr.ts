/**
 * ASR：听懂语音。
 *
 * 隐私口径（2026-11-19 修正：以前文案写「本机转写、不联网」，实际却把音频 POST 给模型供应商）：
 *  1. 默认**只走本地**：本地 SenseVoice（sherpa-onnx）脚本；不是 wav 先用 ffmpeg 转 16k 单声道 wav
 *     （ffmpeg 走 voice-audio.ts 的统一解析，认 dynamic.ffmpegPath）；
 *  2. 本地不可用 / 失败时，**只有** `voice.asrUploadOk === true`（用户在设置里显式同意）才允许
 *     走「OpenAI 兼容 /audio/transcriptions」在线转写，且每次上传写一条 `type:'privacy'` 审计；
 *  3. 未授权上传 + 本地不可用 → 返回 `asr_local_unavailable`，调用方必须如实告诉用户
 *     「本机语音转写不可用」，绝不假装听懂，也绝不偷偷外发。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { resolveFfmpeg } from './voice-audio.ts';

export interface AsrResult {
  ok: boolean;
  text?: string;
  error?: string;
  ms?: number;
  /** 实际用的链路：local / openai / none */
  via?: 'local' | 'openai' | 'none';
  /** 可直接展示给用户的中文原因（前端文案不用再自己拼） */
  hint?: string;
  /** 本次是否真的把音频发给了外部供应商（隐私事实，不只是意图） */
  uploaded?: boolean;
}

/** 用 ffmpeg 转成 16k 单声道 wav；ffmpeg 缺失/转码失败时原样返回（调用方据此报 asr_audio_unsupported） */
export async function ensureWavForAsr(audioPath: string, outDir?: string, values: Record<string, unknown> = {}): Promise<string> {
  if (!existsSync(audioPath)) return audioPath;
  if (/\.wav$/i.test(audioPath)) return audioPath;
  const ffmpeg = await resolveFfmpeg(values);
  if (!ffmpeg) return audioPath;
  const out = join(outDir ?? process.cwd(), `asr-${Date.now().toString(36)}.wav`);
  try {
    mkdirSync(dirname(out), { recursive: true });
  } catch {
    /* ignore */
  }
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn(ffmpeg, ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', out], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve(false);
    }, 60_000);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && existsSync(out));
    });
  });
  return ok ? out : audioPath;
}

/** 本地脚本转写（SenseVoice） */
export async function transcribeLocal(py: string, script: string, audioPath: string, timeoutMs = 120_000): Promise<AsrResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(py, [script, audioPath], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ ok: false, error: 'asr_timeout', ms: Date.now() - t0, via: 'local' });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `asr_spawn:${e.message}`, ms: Date.now() - t0, via: 'local' });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const text = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
      if (code !== 0 || !text) return resolve({ ok: false, error: err.slice(-300) || `asr_exit_${code}`, ms: Date.now() - t0, via: 'local' });
      resolve({ ok: true, text, ms: Date.now() - t0, via: 'local' });
    });
  });
}

/** 在线转写（OpenAI 兼容 /audio/transcriptions，multipart）。小程序只应在 voice.asrUploadOk=true 时调用 */
export async function transcribeOpenAi(
  audioPath: string,
  opts: { baseUrl: string; apiKey?: string; model?: string; timeoutMs?: number },
): Promise<AsrResult> {
  const t0 = Date.now();
  const base = String(opts.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'asr_url_missing', via: 'openai' };
  try {
    const buf = await readFile(audioPath);
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
    fd.append('model', String(opts.model ?? 'whisper-1'));
    const r = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
      body: fd,
      signal: AbortSignal.timeout(Math.max(10_000, Number(opts.timeoutMs ?? 60_000))),
    });
    if (!r.ok) return { ok: false, error: `asr_http_${r.status}`, ms: Date.now() - t0, via: 'openai' };
    const j = (await r.json().catch(() => null)) as { text?: string } | null;
    const text = String(j?.text ?? '').trim();
    if (!text) return { ok: false, error: 'asr_empty', ms: Date.now() - t0, via: 'openai' };
    return { ok: true, text, ms: Date.now() - t0, via: 'openai' };
  } catch (e) {
    return { ok: false, error: `asr_openai_failed:${e instanceof Error ? e.message : String(e)}`, ms: Date.now() - t0, via: 'openai' };
  }
}

/** 脱敏后的地址（审计里只留协议 + 主机，别把 key/query 写进日志） */
function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(raw ?? '').slice(0, 80);
  }
}

/** 上传前写一条隐私审计：谁、什么时候、把哪个文件发给了哪家供应商 */
async function auditUpload(engine: Engine, file: string, v: Record<string, unknown>, baseUrl: string): Promise<void> {
  try {
    let bytes = 0;
    try {
      bytes = statSync(file).size;
    } catch {
      bytes = 0;
    }
    await engine.store.audit({
      at: Date.now(),
      type: 'privacy',
      scope: 'asr_upload',
      detail: {
        action: 'upload_audio_for_transcription',
        file,
        bytes,
        baseUrl: maskUrl(baseUrl),
        model: String(v['voice.asrModel'] ?? 'whisper-1'),
        consent: 'voice.asrUploadOk=true',
      },
    });
  } catch {
    /* 审计写失败不阻断转写；调用方仍会拿到 uploaded=true 的标记 */
  }
}

/** 在线转写目标：先 voice.asrUrl，再复用主模型 provider 的 baseUrl（与旧逻辑一致，只是提前到上传前解析） */
async function resolveUploadTarget(
  engine: Engine,
  v: Record<string, unknown>,
): Promise<{ baseUrl: string; apiKey?: string; model?: string } | null> {
  const explicitUrl = String(v['voice.asrUrl'] ?? '').trim();
  const explicitKey = String(v['voice.asrApiKey'] ?? '').trim();
  const model = String(v['voice.asrModel'] ?? 'whisper-1').trim() || 'whisper-1';
  if (explicitUrl) return { baseUrl: explicitUrl, apiKey: explicitKey || undefined, model };
  // 复用主模型 provider（OpenAI 兼容端点）
  try {
    const { activeProvider } = await import('./settings.ts');
    const active = activeProvider(v);
    if (active.baseUrl) {
      const cfg = await engine.settings.load();
      const key = String(cfg.secrets['provider.apiKey'] ?? '').trim();
      return { baseUrl: active.baseUrl, apiKey: key || undefined, model };
    }
  } catch {
    /* fall through */
  }
  return null;
}

export async function transcribeAudio(engine: Engine, audioPath: string): Promise<AsrResult> {
  const t0 = Date.now();
  const v = (await engine.settings.load()).values;
  if (v['voice.asrEnabled'] === false) return { ok: false, error: 'asr_disabled', via: 'none' };
  if (!existsSync(audioPath)) return { ok: false, error: 'audio_missing', via: 'none' };
  const wav = await ensureWavForAsr(audioPath, join(engine.store.runtimeDir, 'voice-in'), v).catch(() => audioPath);
  const wavUsable = /\.wav$/i.test(wav) && existsSync(wav);
  const py = String(v['voice.asrPython'] ?? '');
  const script = String(v['voice.asrScript'] ?? '');
  const localReady = !!py && !!script && existsSync(py) && existsSync(script);
  // 1) 本地脚本（默认路径，全程离线）
  let local: AsrResult | null = null;
  if (localReady) {
    if (!wavUsable) {
      local = { ok: false, error: 'asr_audio_unsupported', via: 'local', hint: '音频不是 wav，且本机 ffmpeg 转码失败（silk/amr 需要 ffmpeg；可在设置里装 ffmpeg 或填 dynamic.ffmpegPath）' };
    } else {
      local = await transcribeLocal(py, script, wav);
      if (local.ok) return local;
    }
  }
  const uploadOk = v['voice.asrUploadOk'] === true;
  // 2) 没有用户授权上传：只报本机结果，绝不外发
  if (!uploadOk) {
    if (!localReady) {
      return {
        ok: false,
        error: 'asr_local_unavailable',
        via: 'none',
        ms: Date.now() - t0,
        hint: '本机没有可用的离线 ASR（voice.asrPython + voice.asrScript 未配置或文件不存在）；如允许云端转写，请在设置里显式打开「允许上传音频转写」(voice.asrUploadOk)',
      };
    }
    return {
      ...(local ?? { ok: false }),
      error: `asr_local_failed:${local?.error ?? 'unknown'}`,
      ms: Date.now() - t0,
      hint: '本机离线 ASR 失败；未开启「允许上传音频转写」(voice.asrUploadOk)，音频不会离开本机',
    };
  }
  // 3) 用户已授权上传：先审计再发
  if (!wavUsable) {
    return { ok: false, error: 'asr_audio_unsupported', via: 'none', ms: Date.now() - t0, hint: '音频无法转成 wav（缺 ffmpeg 或格式不支持），在线转写也只能收 wav' };
  }
  const target = await resolveUploadTarget(engine, v);
  if (!target) {
    return {
      ok: false,
      error: local ? `asr_local_failed:${local.error ?? 'unknown'} / asr_unavailable` : 'asr_unavailable',
      via: 'none',
      ms: Date.now() - t0,
      hint: '已允许上传，但没有可用的在线转写端点（voice.asrUrl 为空、主模型 provider 也没有 baseUrl）',
    };
  }
  await auditUpload(engine, wav, v, target.baseUrl);
  const online = await transcribeOpenAi(wav, target);
  return { ...online, uploaded: true, ms: online.ms ?? Date.now() - t0 };
}
