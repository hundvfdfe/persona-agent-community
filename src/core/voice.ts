/**
 * 语音系统：总开关 + 动态显存调度（A 极速并行 / B 分时复用 / C CPU 兜底）+ 空闲卸载。
 * 原则：开关关闭时一个 TTS 调用都不发；显存不足绝不硬塞；所有切换写审计。
 * 后端 auto：本机有 GPT-SoVITS 运行时（目录 + python）就用它，否则 SAPI；显式配置一律尊重。
 * 逐句对话合成见 voiceSpeakSegments：参考音频恒为所选音色，情绪只改韵律（speed/temperature + ffmpeg 后处理）。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import type { Engine } from './pipeline.ts';
import { activeProvider } from './settings.ts';
import { concatWithGaps, postProcessSegment, probeSampleRate, prosodyFilter, resolveFfmpeg } from './voice-audio.ts';
import { pruneSubdirBudget } from './retention.ts';
import { prosodyFor } from './voice-emotion.ts';

/** ffmpeg 统一解析（实现放在 voice-audio.ts，避免循环 import）：语音层所有调用点都从这里取，别再各写一套 */
export { resolveFfmpeg };
export { resetFfmpegCache } from './voice-audio.ts';

const run = promisify(execFile);
let ttsChild: ChildProcess | null = null;
/** ChatTTS 独立进程（AGPL-3.0；独立 venv + 独立端口 9881，主程序只走 HTTP） */
let chatttsChild: ChildProcess | null = null;

function portOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
    s.setTimeout(800, () => {
      s.destroy();
      resolve(false);
    });
  });
}

/** 本机是否可能用 Windows SAPI（System.Speech 只有 win32 有） */
export function sapiAvailable(): boolean {
  return process.platform === 'win32';
}

/**
 * GPT-SoVITS 服务地址（P0-1：以前写死 http://127.0.0.1:<port>，voice.endpoint 是死配置）。
 * 规则：voice.endpoint 优先，允许三种写法——
 *   http://host:port/  /  host:port  /  http://host:port/tts（带不带 /tts 都认）
 * 缺端口时补 voice.ttsPort；没配 voice.endpoint 就回落 http://127.0.0.1:<voice.ttsPort>。
 * 返回「基地址」（不含 /tts、不含尾斜杠），拼合成 URL 请用 ttsSynthUrl()。
 */
export function resolveTtsEndpoint(values: Record<string, unknown> = {}, fallbackPort = 9880): string {
  const port = Math.max(1024, Math.min(65535, Number(values['voice.ttsPort'] ?? fallbackPort) || fallbackPort));
  const raw = String(values['voice.endpoint'] ?? '').trim();
  if (!raw) return `http://127.0.0.1:${port}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const u = new URL(withScheme);
    if (!u.port) u.port = String(port);
    let path = u.pathname.replace(/\/+$/, '');
    if (/\/tts$/i.test(path)) path = path.slice(0, -4);
    u.pathname = path;
    u.search = '';
    u.hash = '';
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return `http://127.0.0.1:${port}`;
  }
}

/** 合成 URL：基地址 + /tts（endpoint 自带 /tts 时不会重复） */
export function ttsSynthUrl(values: Record<string, unknown> = {}, fallbackPort = 9880): string {
  return resolveTtsEndpoint(values, fallbackPort) + '/tts';
}

/** 是否本机地址（远端 TTS 服务不由本进程启停） */
function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === '';
}

/** 从配置里解析出的 endpoint 拆出 host/port，并判断是不是本机（远端服务不由本进程启停） */
function ttsHostPort(cfg: VoiceConfig): { host: string; port: number; local: boolean } {
  const base = cfg.ttsEndpoint || `http://127.0.0.1:${cfg.ttsPort}`;
  try {
    const u = new URL(base);
    const host = u.hostname || '127.0.0.1';
    const port = Number(u.port || cfg.ttsPort);
    return { host, port: port > 0 ? port : cfg.ttsPort, local: isLoopbackHost(host) };
  } catch {
    return { host: '127.0.0.1', port: cfg.ttsPort, local: true };
  }
}

/** 合成 URL（cfg 版）：基地址 + /tts */
function ttsSynthUrlOf(cfg: VoiceConfig): string {
  return (cfg.ttsEndpoint || `http://127.0.0.1:${cfg.ttsPort}`).replace(/\/+$/, '') + '/tts';
}

export type VoiceMode = 'auto' | 'fast' | 'swap' | 'cpu';
/** 配置值：auto = 运行时探测（有 GPT-SoVITS 运行时用它，否则 SAPI）；后三种为可选「内联标签」备用引擎 */
export type VoiceBackend = 'auto' | 'sapi' | 'gptsovits' | 'openai' | 'chattts' | 'cosyvoice' | 'qwen3tts';
/** 实际生效的后端（voiceStatus.backend 返回这个） */
export type EffectiveVoiceBackend = 'sapi' | 'gptsovits' | 'openai' | 'chattts' | 'cosyvoice' | 'qwen3tts';
/** 备用引擎统一按外部 HTTP 服务接入：不参与本地显存 swap，生命周期由用户/服务自己管 */
export function isInlineEngineBackend(b: string): boolean {
  return b === 'chattts' || b === 'cosyvoice' || b === 'qwen3tts';
}

export interface VramInfo {
  hasCuda: boolean;
  totalMB: number;
  usedMB: number;
  freeMB: number;
  source: string;
  error?: string;
}

export async function probeVram(): Promise<VramInfo> {
  try {
    const { stdout } = await run('nvidia-smi', ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'], { timeout: 8000, windowsHide: true });
    const line = String(stdout).trim().split(/\r?\n/)[0] ?? '';
    const [total, used, free] = line.split(',').map((x) => Number(String(x).trim()));
    if (![total, used, free].every((n) => Number.isFinite(n))) throw new Error('parse_failed:' + line);
    return { hasCuda: true, totalMB: total, usedMB: used, freeMB: free, source: 'nvidia-smi' };
  } catch (e) {
    return { hasCuda: false, totalMB: 0, usedMB: 0, freeMB: 0, source: 'none', error: e instanceof Error ? e.message : String(e) };
  }
}

/** 阈值：>4GB A；1.5–4GB B；<1.5GB 或无 CUDA C */
/** GPU 占用策略纯函数：coexist=绝不因 TTS 卸载主模型；cpu=只用 CPU/云端；swap=旧行为 */
export function applyGpuPolicy<T extends { mode: 'fast' | 'swap' | 'cpu'; reason: string }>(policy: 'coexist' | 'swap' | 'cpu', picked: T): T {
  if (policy === 'cpu') return { ...picked, mode: 'cpu', reason: 'GPU 策略=CPU：不碰显存' } as T;
  if (policy === 'coexist' && picked.mode === 'swap') return { ...picked, mode: 'cpu', reason: 'GPU 策略=coexist：不卸主模型，TTS 走 CPU/云端' } as T;
  return picked;
}

export function pickMode(configured: VoiceMode, vram: VramInfo): { mode: 'fast' | 'swap' | 'cpu'; reason: string; forced?: boolean } {
  if (vram.hasCuda && vram.freeMB > 4096) return { mode: 'fast', reason: `可用显存 ${(vram.freeMB / 1024).toFixed(2)}GB > 4GB` };
  if (vram.hasCuda && vram.freeMB >= 1536) return { mode: 'swap', reason: `可用显存 ${(vram.freeMB / 1024).toFixed(2)}GB 在 1.5–4GB` };
  const base = !vram.hasCuda ? { mode: 'cpu' as const, reason: '未检测到 CUDA，强制 CPU' } : { mode: 'cpu' as const, reason: `可用显存 ${(vram.freeMB / 1024).toFixed(2)}GB < 1.5GB` };
  if (configured === 'fast' || configured === 'swap') return { ...base, forced: true };
  return base;
}

/* ---------------- TTS 超时护栏（4.5）：任何后端都不许把调用方挂死 ---------------- */

/** 合成超时（只在本模块内部用来识别「是我们掐的」，不向外抛） */
class TtsTimeoutError extends Error {
  constructor(ms: number) {
    super(`tts_timeout_${ms}ms`);
    this.name = 'TtsTimeoutError';
  }
}

/**
 * 超时预算：
 *  - overrideMs（毫秒；测试/嵌入注入）原样使用，只保底 50ms —— 方便单测把超时压到 0.1s；
 *  - 否则读 voice.ttsTimeoutSec（默认 30 秒），夹在 5–120 秒。
 */
export function ttsTimeoutMs(raw: unknown, overrideMs?: unknown): number {
  const over = Number(overrideMs);
  if (Number.isFinite(over) && over > 0) return Math.max(50, Math.round(over));
  const sec = Number(raw);
  const eff = Number.isFinite(sec) && sec > 0 ? sec : 30;
  return Math.round(Math.min(120, Math.max(5, eff)) * 1000);
}

/** 给 fetch 用的取消信号：ms 后天花板 + 可叠加外层 deadline；用完必须 done() */
function linkAbort(ms: number, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const abort = () => {
    // 无论谁触发取消（天花板还是外层 deadline），都先清掉本层计时器：
    // 否则 fetch 永不 settle 时它会一直挂着，把进程/句柄留住
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    try {
      ac.abort(new Error('tts_deadline'));
    } catch {
      /* 已经 abort 过 */
    }
  };
  timer = setTimeout(abort, Math.max(50, Math.round(Number(ms) || 0)));
  // 计时器不参与「让进程活着」的判定（它只是取消信号的一部分）
  timer.unref?.();
  if (outer) {
    if (outer.aborted) abort();
    else outer.addEventListener('abort', abort, { once: true });
  }
  return {
    signal: ac.signal,
    done: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        outer?.removeEventListener('abort', abort);
      } catch {
        /* ignore */
      }
    },
  };
}

/**
 * 给任意 promise 套一层硬超时：超时 → { ok:false, timedOut:true, elapsedMs }；其它错误照常抛。
 * 超时后给被放弃的 promise 挂 catch，避免它稍后的拒绝变成 unhandledRejection。
 */
export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ ok: true; value: T; elapsedMs: number } | { ok: false; timedOut: true; elapsedMs: number }> {
  const t0 = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TtsTimeoutError(ms)), Math.max(50, Math.round(Number(ms) || 0)));
  });
  try {
    const value = await Promise.race([p, guard]);
    return { ok: true, value, elapsedMs: Date.now() - t0 };
  } catch (e) {
    if (e instanceof TtsTimeoutError) {
      p.catch(() => undefined);
      return { ok: false, timedOut: true, elapsedMs: Date.now() - t0 };
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface VoiceConfig {
  enabled: boolean;
  mode: VoiceMode;
  backend: VoiceBackend;
  endpoint: string;
  /** 云端 OpenAI 兼容 TTS 的基地址（voice.cloud.endpoint；旧配置回落到 voice.endpoint） */
  cloudEndpoint: string;
  /** GPT-SoVITS 服务基地址（resolveTtsEndpoint(values) 规范化结果，不含 /tts；P0-1） */
  ttsEndpoint: string;
  apiKey: string;
  voice: string;
  maxChars: number;
  idleUnloadMin: number;
  gpuPolicy: 'coexist' | 'swap' | 'cpu';
  cloudEnabled: boolean;
  chunkChars: number;
  mainModelId: string;
  refAudio: string;
  refText: string;
  refHappy: string;
  refHappyText: string;
  refSad: string;
  refSadText: string;
  ttsRoot: string;
  ttsPython: string;
  ttsPort: number;
  selectedVoice: string;
  speed: number;
  pitchSemitones: number;
  emotionIntensity: number;
  /** ChatTTS 独立进程（AGPL-3.0，独立 venv，不打包进 lib） */
  chatttsPython: string;
  chatttsScript: string;
  chatttsPort: number;
  chatttsDevice: 'cpu' | 'cuda';
  /** 强引擎失败/未安装时是否自动回退到本机可用后端（默认开） */
  fallbackEnabled: boolean;
  /** 备用引擎地址（外部 HTTP 服务；空 = 未配置） */
  engineUrls: { chattts: string; cosyvoice: string; qwen3tts: string; qwen3ttsKey: string };
}

export async function voiceConfig(engine: Engine): Promise<VoiceConfig> {
  const cfg = await engine.settings.load();
  const v = cfg.values;
  return {
    enabled: v['voice.enabled'] !== false,
    mode: (String(v['voice.mode'] ?? 'auto') as VoiceMode) || 'auto',
    backend: (String(v['voice.backend'] ?? 'auto') as VoiceBackend) || 'auto',
    endpoint: String(v['voice.endpoint'] ?? ''),
    // P0-1 的另一半：voice.endpoint 从此归 GPT-SoVITS 用；云端 TTS 单独读 voice.cloud.endpoint
    // （老配置没这个键时才回落到 voice.endpoint，避免升级后云端用户突然失效）
    cloudEndpoint: String(v['voice.cloud.endpoint'] ?? '') || String(v['voice.endpoint'] ?? ''),
    ttsEndpoint: resolveTtsEndpoint(v),
    apiKey: cfg.secrets['voice.apiKey'] || '',
    voice: String(v['voice.name'] ?? 'Microsoft Huihui Desktop'),
    maxChars: Math.max(20, Math.min(1000, Number(v['voice.maxChars'] ?? 200))),
    idleUnloadMin: Math.max(1, Math.min(240, Number(v['timing.voiceIdleMin'] ?? v['voice.idleUnloadMin'] ?? 15))),
    gpuPolicy: (['coexist', 'swap', 'cpu'].includes(String(v['voice.gpuPolicy'] ?? '')) ? String(v['voice.gpuPolicy']) : 'coexist') as 'coexist' | 'swap' | 'cpu',
    cloudEnabled: v['voice.cloud.enabled'] === true,
    chunkChars: Math.max(0, Math.min(500, Number(v['voice.chunkChars'] ?? 120))),
    mainModelId: String(v['voice.mainModelId'] ?? ''),
    refAudio: String(v['voice.refAudio'] ?? ''),
    refText: String(v['voice.refText'] ?? '今天天气真好，见到你真的很开心，我们出去走走吧。'),
    refHappy: String(v['voice.refHappy'] ?? ''),
    refHappyText: String(v['voice.refHappyText'] ?? '今天天气真好，见到你真的很开心，我们出去走走吧。'),
    refSad: String(v['voice.refSad'] ?? ''),
    refSadText: String(v['voice.refSadText'] ?? '今天有点累，心里沉沉的，想安静地待一会儿。'),
    ttsRoot: String(v['voice.ttsRoot'] ?? ''),
    ttsPython: String(v['voice.ttsPython'] ?? ''),
    ttsPort: Math.max(1024, Math.min(65535, Number(v['voice.ttsPort'] ?? 9880))),
    selectedVoice: String(v['voice.selectedVoice'] ?? ''),
    speed: Math.max(0.5, Math.min(1.5, Number(v['voice.speed'] ?? 1))),
    pitchSemitones: Math.max(-12, Math.min(12, Number(v['voice.pitchSemitones'] ?? 0))),
    emotionIntensity: Math.max(0, Math.min(1, Number(v['voice.emotionIntensity'] ?? 0.6))),
    chatttsPython: String(v['voice.engine.chattts.python'] ?? ''),
    chatttsScript: String(v['voice.engine.chattts.script'] ?? ''),
    chatttsPort: Math.max(1024, Math.min(65535, Number(v['voice.engine.chattts.port'] ?? 9881))),
    chatttsDevice: String(v['voice.engine.chattts.device'] ?? 'cpu') === 'cuda' ? 'cuda' : 'cpu',
    fallbackEnabled: v['voice.fallbackChain'] !== false,
    engineUrls: {
      chattts: String(v['voice.engine.chattts.url'] ?? 'http://127.0.0.1:9881/tts'),
      cosyvoice: String(v['voice.engine.cosyvoice.url'] ?? ''),
      qwen3tts: String(v['voice.engine.qwen3tts.url'] ?? ''),
      qwen3ttsKey: cfg.secrets['voice.engine.qwen3tts.apiKey'] || '',
    },
  };
}

/** 本机是否具备 GPT-SoVITS 运行时（目录 api_v2.py + python 可执行文件都在） */
export function ttsRuntimeReady(cfg: VoiceConfig): boolean {
  try {
    return existsSync(cfg.ttsPython) && existsSync(join(cfg.ttsRoot, 'api_v2.py'));
  } catch {
    return false;
  }
}

/** 某个内联引擎在当前机器上是否「值得尝试」：本机装了运行时，或配置了非默认的外部地址 */
function inlineBackendConfigured(cfg: VoiceConfig, backend: EffectiveVoiceBackend): boolean {
  if (backend === 'chattts') {
    if (chatttsRuntimeReady(cfg)) return true;
    const url = String(cfg.engineUrls.chattts ?? '').trim();
    // 默认回环地址代表「本机 ChatTTS」；没装运行时就不要假装配置过
    return !!url && url !== 'http://127.0.0.1:9881/tts';
  }
  if (backend === 'cosyvoice') return !!String(cfg.engineUrls.cosyvoice ?? '').trim();
  if (backend === 'qwen3tts') return !!String(cfg.engineUrls.qwen3tts ?? '').trim();
  return false;
}

/** 没有强引擎时，本机最终能用的后端：GPT-SoVITS → SAPI → 云端 OpenAI */
function nativeFallbackBackend(cfg: VoiceConfig): EffectiveVoiceBackend {
  if (ttsRuntimeReady(cfg)) return 'gptsovits';
  if (sapiAvailable()) return 'sapi';
  return cfg.cloudEnabled && cfg.cloudEndpoint && cfg.apiKey ? 'openai' : 'sapi';
}

/** 强引擎失败后的运行时回退顺序（不含主引擎自己） */
export function fallbackOrder(cfg: VoiceConfig, primary: EffectiveVoiceBackend): EffectiveVoiceBackend[] {
  if (!cfg.fallbackEnabled) return [];
  const out: EffectiveVoiceBackend[] = [];
  if (primary !== 'gptsovits' && ttsRuntimeReady(cfg)) out.push('gptsovits');
  if (primary !== 'sapi' && sapiAvailable()) out.push('sapi');
  if (primary !== 'openai' && cfg.cloudEnabled && cfg.cloudEndpoint && cfg.apiKey) out.push('openai');
  return out;
}

/** 把配置的 backend 解析成实际后端：auto 时探测运行时，显式值原样尊重（含可选备用引擎） */
export function resolveBackend(cfg: VoiceConfig): EffectiveVoiceBackend {
  if (cfg.backend === 'gptsovits' || cfg.backend === 'sapi' || cfg.backend === 'openai') {
    // P1-17：显式选了 SAPI 但平台不是 Windows（没有 System.Speech）时，配了云端就走云端，
    // 否则仍返回 sapi —— synthSapi() 会给出明确原因 sapi_unavailable，不再冒裸 spawn ENOENT。
    if (cfg.backend === 'sapi' && !sapiAvailable() && cfg.cloudEnabled && cfg.cloudEndpoint && cfg.apiKey) return 'openai';
    return cfg.backend;
  }
  if (isInlineEngineBackend(cfg.backend)) {
    const inline = cfg.backend as EffectiveVoiceBackend;
    // 兼容分发：强引擎没装/没配时，不让整个语音链路直接不可用；自动落回本机旧后端。
    if (cfg.fallbackEnabled && !inlineBackendConfigured(cfg, inline)) return nativeFallbackBackend(cfg);
    return inline;
  }
  if (ttsRuntimeReady(cfg)) return 'gptsovits';
  // P1-17：auto 分支以前在非 win32 也挑 sapi，最后报裸 ENOENT；现在只有 Windows 才挑 SAPI
  if (sapiAvailable()) return 'sapi';
  return cfg.cloudEnabled && cfg.cloudEndpoint && cfg.apiKey ? 'openai' : 'sapi';
}

/** 备用引擎地址（空 = 未配置） */
function engineUrl(cfg: VoiceConfig, backend: string): string {
  if (backend === 'chattts') return cfg.engineUrls.chattts;
  if (backend === 'cosyvoice') return cfg.engineUrls.cosyvoice;
  if (backend === 'qwen3tts') return cfg.engineUrls.qwen3tts;
  return '';
}

/** 可选「内联标签」引擎：统一打外部 HTTP 服务（返回音频字节），不碰本地显存调度 */
async function synthInlineEngine(
  cfg: VoiceConfig,
  backend: string,
  text: string,
  outFile: string,
  opts: { temperature?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const url = engineUrl(cfg, backend);
  if (!url) return { ok: false, error: `${backend}_not_configured` };
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (backend === 'qwen3tts' && cfg.engineUrls.qwen3ttsKey) headers.authorization = `Bearer ${cfg.engineUrls.qwen3ttsKey}`;
    const body: Record<string, unknown> = {
      text: backend === 'chattts' ? chatttsify(text) : speechify(text),
      voice: cfg.selectedVoice || undefined,
      // ChatTTS/CosyVoice/Qwen3-TTS 都支持在文本里写内联标签；统一透传
      inline_tags: true,
      response_format: 'wav',
    };
    // ChatTTS 用温度控制语气起伏（0.2 稳、0.5 活）；情绪韵律传进来
    if (backend === 'chattts') {
      body.temperature = Math.round(Math.max(0.15, Math.min(0.6, Number(opts.temperature ?? 0.3))) * 100) / 100;
      body.top_p = 0.7;
      body.top_k = 20;
    }
    // 机器快慢不一样：优先用调用方给的「剩余预算」（来自设置里的「语音合成超时」），
    // 没给才回落到默认（ChatTTS 90s / 其它 180s）。以前硬编码 30s，稍慢就回落 SAPI 变机器人音。
    const fallbackMs = backend === 'chattts' ? 90_000 : 180_000;
    const timeoutMs = Math.max(5_000, Number(opts.timeoutMs ?? 0) > 0 ? Number(opts.timeoutMs) : fallbackMs);
    const sig = linkAbort(timeoutMs, opts.signal);
    const r = await (async () => {
      try {
        return await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: sig.signal,
        });
      } finally {
        sig.done();
      }
    })();
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return { ok: false, error: `${backend}_http_${r.status}:${t.slice(0, 160)}` };
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000) return { ok: false, error: `${backend}_empty_audio` };
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, buf);
    return { ok: true };
  } catch (e) {
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return { ok: false, error: `${backend}_timeout` };
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface VoiceState {
  lastUsedAt: number;
  lastIdleUnloadAt: number;
  lastMode: string;
  lastBackend: string;
}
const statePath = (engine: Engine) => join(engine.store.runtimeDir, 'voice-state.json');
export function loadVoiceState(engine: Engine): VoiceState {
  try {
    return JSON.parse(readFileSync(statePath(engine), 'utf8')) as VoiceState;
  } catch {
    return { lastUsedAt: 0, lastIdleUnloadAt: 0, lastMode: '', lastBackend: '' };
  }
}
function saveVoiceState(engine: Engine, s: VoiceState): void {
  try {
    mkdirSync(engine.store.runtimeDir, { recursive: true });
    writeFileSync(statePath(engine), JSON.stringify(s, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

/** 启动/确认 GPT-SoVITS GPU 服务（模型常驻显存，空闲卸载会停掉它） */
async function ensureTtsServer(cfg: VoiceConfig, logFile: string): Promise<{ ok: boolean; started: boolean; error?: string }> {
  const ep = ttsHostPort(cfg);
  // 端口已在监听 → 直接复用（远端 endpoint 也算就绪：它的生命周期不归本进程管）
  if (await portOpen(ep.port, ep.host)) return { ok: true, started: false };
  if (!ep.local) return { ok: false, started: false, error: `tts_endpoint_unreachable:${ep.host}:${ep.port}` };
  if (!existsSync(cfg.ttsPython) || !existsSync(join(cfg.ttsRoot, 'api_v2.py'))) {
    return { ok: false, started: false, error: 'tts_runtime_missing' };
  }
  try {
    // 监听地址跟 voice.endpoint 走（本机换端口时不要还绑 9880），loopback 别名统一成 127.0.0.1
    const bindHost = ep.host === '::1' || ep.host === 'localhost' ? '127.0.0.1' : ep.host;
    ttsChild = spawn(cfg.ttsPython, ['api_v2.py', '-a', bindHost, '-p', String(ep.port), '-c', 'GPT_SoVITS/configs/tts_infer_custom.yaml'], {
      cwd: cfg.ttsRoot,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const sink = (d: Buffer) => {
      try {
        appendFileSync(logFile, d.toString('utf8'));
      } catch {
        /* ignore */
      }
    };
    ttsChild.stdout?.on('data', sink);
    ttsChild.stderr?.on('data', sink);
    ttsChild.on('exit', () => {
      ttsChild = null;
    });
    const t0 = Date.now();
    while (Date.now() - t0 < 240_000) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await portOpen(ep.port, ep.host)) return { ok: true, started: true };
      if (!ttsChild) return { ok: false, started: false, error: 'tts_server_exited' };
    }
    return { ok: false, started: false, error: 'tts_start_timeout' };
  } catch (e) {
    return { ok: false, started: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function stopTtsServer(port = 9880, host = '127.0.0.1'): Promise<{ ok: boolean; detail: string }> {
  // 远端 GPT-SoVITS（voice.endpoint 指向别的机器）不由本进程启停，别误杀本机 9880
  if (!isLoopbackHost(host)) return { ok: true, detail: 'remote_endpoint_not_stopped' };
  if (ttsChild) {
    const pid = ttsChild.pid;
    try {
      if (pid) await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 30000, windowsHide: true });
      ttsChild = null;
      return { ok: true, detail: `killed ${pid}` };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
  return stopByPort(port);
}

/** 按端口找监听进程并杀掉（TTS 服务不是本进程启动时用） */
async function stopByPort(port: number): Promise<{ ok: boolean; detail: string }> {
  try {
    const { stdout } = await run('netstat', ['-ano'], { timeout: 15000, windowsHide: true });
    const line = String(stdout)
      .split(/\r?\n/)
      .find((l) => new RegExp(`:${port}\\s`).test(l) && /LISTENING/i.test(l));
    const m = line ? /\s(\d+)\s*$/.exec(line.trim()) : null;
    if (m) {
      await run('taskkill', ['/PID', m[1], '/T', '/F'], { timeout: 30000, windowsHide: true });
      return { ok: true, detail: `killed port ${port} pid ${m[1]}` };
    }
    return { ok: true, detail: 'not_running' };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** ChatTTS 运行时是否「装好了」（独立 venv + 服务脚本都在）——只代表可被拉起，不代表此刻可用 */
export function chatttsRuntimeReady(cfg: VoiceConfig): boolean {
  try {
    return existsSync(cfg.chatttsPython) && existsSync(cfg.chatttsScript);
  } catch {
    return false;
  }
}

/** ChatTTS 是否「有配置」：装好了，或者用户填了外部服务地址 */
export function chatttsConfigured(cfg: VoiceConfig): boolean {
  return chatttsRuntimeReady(cfg) || !!String(cfg.engineUrls.chattts ?? '').trim();
}

interface ChatttsProbe {
  ok: boolean;
  at: number;
  ms?: number;
  error?: string;
}
/** 真实合成探测结果缓存：/voice/status 会被控制台轮询，不能每次都跑一次合成 */
const chatttsProbeCache = new Map<string, ChatttsProbe>();

/**
 * ChatTTS 是否「现在真的能用」（P1-20：以前 /voice/status 里 runtimeReady=true 而 ready=false，语义自相矛盾）：
 *  ready = 端口真在监听 **且** 一次真实合成探测通过（拿到 >1KB 的 wav）；
 *  configured = 有配置（装好了或填了 url）；installed = 本地运行时文件在。
 * 探测结果按 url 缓存 `voice.chatttsProbeCacheSec`（默认 600s），force=true 强制重探。
 */
export async function probeChattts(
  cfg: VoiceConfig,
  values: Record<string, unknown> = {},
  opts: { force?: boolean; text?: string } = {},
): Promise<{ ready: boolean; installed: boolean; configured: boolean; ms?: number; error?: string; cached?: boolean }> {
  const installed = chatttsRuntimeReady(cfg);
  const url = String(cfg.engineUrls.chattts ?? '').trim() || `http://127.0.0.1:${cfg.chatttsPort}/tts`;
  const configured = installed || !!String(cfg.engineUrls.chattts ?? '').trim();
  const hit = chatttsProbeCache.get(url);
  const ttl = Math.max(10_000, Number(values['voice.chatttsProbeCacheSec'] ?? 600) * 1000);
  if (!opts.force && hit && Date.now() - hit.at < ttl) {
    return { ready: hit.ok, installed, configured, ms: hit.ms, error: hit.error, cached: true };
  }
  const record = (p: ChatttsProbe) => {
    chatttsProbeCache.set(url, p);
    return { ready: p.ok, installed, configured, ms: p.ms, error: p.error, cached: false };
  };
  let host = '127.0.0.1';
  let port = cfg.chatttsPort;
  try {
    const u = new URL(url);
    host = u.hostname || host;
    port = Number(u.port || port) || port;
  } catch {
    /* 地址不合法 → 用默认 host/port 探 */
  }
  if (!(await portOpen(port, host))) return record({ ok: false, at: Date.now(), error: 'chattts_port_closed' });
  const timeoutMs = Math.max(5_000, Math.min(300, Number(values['voice.chatttsProbeTimeoutSec'] ?? 60)) * 1000);
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: opts.text ?? '你好', temperature: 0.2, top_p: 0.7, top_k: 20, response_format: 'wav' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return record({ ok: false, at: Date.now(), ms: Date.now() - t0, error: `chattts_probe_http_${r.status}` });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000) return record({ ok: false, at: Date.now(), ms: Date.now() - t0, error: 'chattts_probe_empty_audio' });
    return record({ ok: true, at: Date.now(), ms: Date.now() - t0 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const error = /abort|timeout|timed out/i.test(msg) ? `chattts_probe_timeout:${Math.round(timeoutMs / 1000)}s` : `chattts_probe_failed:${msg}`;
    return record({ ok: false, at: Date.now(), ms: Date.now() - t0, error });
  }
}

/**
 * 启动/确认 ChatTTS 独立服务（9881）。
 * 独立 venv + 独立进程：AGPL-3.0 代码不进 lib，主程序只发 HTTP。
 */
/** 启动时预热 TTS：不让用户手动开 ChatTTS/GPT-SoVITS。 */
export async function warmVoiceServer(engine: Engine): Promise<{ ok: boolean; backend?: string; error?: string }> {
  try {
    const cfg = await voiceConfig(engine);
    if (!cfg.enabled) return { ok: false, error: 'voice_disabled' };
    const backend = cfg.backend;
    if (backend === 'chattts') {
      const r = await ensureChatttsServer(cfg, 'chattts-warm.log');
      return { ok: r.ok, backend, error: r.error };
    }
    if (backend === 'gptsovits') {
      const r = await ensureTtsServer(cfg, 'tts-warm.log');
      return { ok: r.ok, backend, error: r.error };
    }
    return { ok: true, backend };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

async function ensureChatttsServer(cfg: VoiceConfig, logFile: string): Promise<{ ok: boolean; started: boolean; error?: string }> {
  // P1-20：端口开着不等于能用（可能是别的进程占了 9881，或服务正在加载模型半启动）。
  // 已开时也要做一次真实合成探测；不通过就按「不可用」返回，别把后续合成失败甩给调用方。
  if (await portOpen(cfg.chatttsPort)) {
    const p = await probeChattts(cfg, {}, { force: true });
    if (p.ready) return { ok: true, started: false };
    return { ok: false, started: false, error: p.error ?? 'chattts_unhealthy' };
  }
  if (!chatttsRuntimeReady(cfg)) return { ok: false, started: false, error: 'chattts_runtime_missing' };
  try {
    chatttsChild = spawn(
      cfg.chatttsPython,
      [cfg.chatttsScript, '--port', String(cfg.chatttsPort), '--device', cfg.chatttsDevice],
      {
        cwd: dirname(cfg.chatttsScript),
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', HF_ENDPOINT: 'https://hf-mirror.com' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const sink = (d: Buffer) => {
      try {
        appendFileSync(logFile, d.toString('utf8'));
      } catch {
        /* ignore */
      }
    };
    chatttsChild.stdout?.on('data', sink);
    chatttsChild.stderr?.on('data', sink);
    chatttsChild.on('exit', () => {
      chatttsChild = null;
    });
    const t0 = Date.now();
    let lastProbe: { error?: string } | null = null;
    let nextProbeAt = 0;
    while (Date.now() - t0 < 300_000) {
      await new Promise((r) => setTimeout(r, 1000));
      if (!chatttsChild) return { ok: false, started: false, error: 'chattts_server_exited' };
      if (!(await portOpen(cfg.chatttsPort))) continue;
      // 端口通了还要真能合成：模型加载期先每 5s 探一次，通过即算起好
      if (Date.now() < nextProbeAt) continue;
      const p = await probeChattts(cfg, {}, { force: true });
      if (p.ready) return { ok: true, started: true };
      lastProbe = p;
      nextProbeAt = Date.now() + 5_000;
    }
    return { ok: false, started: false, error: lastProbe?.error ? `chattts_start_timeout:${lastProbe.error}` : 'chattts_start_timeout' };
  } catch (e) {
    return { ok: false, started: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 停 ChatTTS（swap 结束 / 空闲卸载都走这里） */
async function stopChatttsServer(port = 9881): Promise<{ ok: boolean; detail: string }> {
  if (chatttsChild) {
    const pid = chatttsChild.pid;
    try {
      if (pid) await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 30000, windowsHide: true });
      chatttsChild = null;
      return { ok: true, detail: `killed ${pid}` };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
  return stopByPort(port);
}
async function lmsLoaded(): Promise<string[]> {
  try {
    const { stdout } = await run('lms', ['ps'], { timeout: 15000, windowsHide: true });
    return String(stdout)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !/^(IDENTIFIER|─|$)/i.test(l));
  } catch {
    return [];
  }
}

async function unloadMain(modelId: string): Promise<{ ok: boolean; detail: string }> {
  try {
    await run('lms', ['unload', modelId], { timeout: 60000, windowsHide: true });
    return { ok: true, detail: `lms unload ${modelId}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

async function loadMain(modelId: string, contextWindow = 32768): Promise<{ ok: boolean; detail: string }> {
  try {
    await run('lms', ['load', modelId, '--gpu', 'max', '-c', String(contextWindow), '-y'], { timeout: 240000, windowsHide: true });
    return { ok: true, detail: `lms load ${modelId} --gpu max -c ${contextWindow}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** CPU 兜底：Windows SAPI 合成 wav（真实音频，不占显存；非 Windows 明确返回 sapi_unavailable） */
async function synthSapi(text: string, voice: string, outFile: string): Promise<{ ok: boolean; error?: string }> {
  if (!sapiAvailable()) return { ok: false, error: 'sapi_unavailable' };
  try {
    mkdirSync(dirname(outFile), { recursive: true });
    const script = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      `$v = $env:PA_VOICE`,
      'if ($v) { try { $s.SelectVoice($v) } catch {} }',
      `$s.SetOutputToWaveFile($env:PA_OUT)`,
      `$s.Speak($env:PA_TEXT)`,
      '$s.Dispose()',
    ].join('\n');
    const scriptFile = join(engineTemp(), 'sapi-tts.ps1');
    writeFileSync(scriptFile, script, 'utf8');
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
      timeout: 90000,
      windowsHide: true,
      env: { ...process.env, PA_TEXT: text, PA_OUT: outFile, PA_VOICE: voice },
    });
    if (!existsSync(outFile) || statSync(outFile).size < 1000) return { ok: false, error: 'sapi_empty_audio' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function engineTemp(): string {
  const dir = join(process.env.TEMP ?? process.cwd(), 'persona-voice');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * TTS 表现力参数（2026-10 调优）：
 * - length_scale 1.1 → speed_factor 1/1.1（更松弛的语速）
 * - fragment_interval 0.40s：每个标点后留呼吸停顿（cut5 按标点切段，间隔由它控制）
 * - temperature 0.78–0.92 / top_k 24 / top_p 0.95：提高语调波动，避免播音腔
 * 注：本机 api_v2 没有 noise_scale/length_scale 字段（v2Pro 接口已去掉），用上述等价杠杆。
 */
const LENGTH_SCALE = 1.1;
const FRAGMENT_INTERVAL = 0.4;
const TOP_K = 24;
const TOP_P = 0.95;
const TEMPERATURE_BASE = 0.82;

/** ChatTTS 没有显式韵律参数，用温度控「语气起伏」：越激动/越惊讶温度越高，越沉重越低 */
const CHATTTS_TEMP: Record<string, number> = {
  开心: 0.5,
  兴奋: 0.55,
  惊讶: 0.55,
  害羞: 0.48,
  温柔: 0.42,
  平静: 0.34,
  委屈: 0.32,
  难过: 0.3,
  疲惫: 0.28,
  生气: 0.4,
};
function chatttsTemperature(emotion: string, intensity: number): number {
  const base = CHATTTS_TEMP[String(emotion ?? '').trim()] ?? 0.38;
  // 情绪起伏幅度只微调温度，温度过高会让 ChatTTS 咬字漂移
  const t = base + (Math.max(0, Math.min(1, intensity)) - 0.6) * 0.12;
  return Math.round(Math.max(0.15, Math.min(0.6, t)) * 100) / 100;
}

/** 把副语言标记 / 省略号转成 TTS 能读出来的叹词与停顿（展示文本已在解析层剥掉标记） */
export function speechify(input: string): string {
  let t = String(input ?? '');
  // 先处理副语言标记，再清标点：否则方括号会被下面的「只留汉字/ASCII」规则先删掉，
  // 留下「停顿」两个字被 TTS 原样念出来。
  t = t
    .replace(/[\[（(【〔]\s*(轻笑|笑声|笑)\s*[\]）)】〕]/g, '呵，')
    .replace(/[\[（(【〔]\s*(叹气|叹息)\s*[\]）)】〕]/g, '唉……')
    .replace(/[\[（(【〔]\s*(吸气|深呼吸)\s*[\]）)】〕]/g, '……')
    .replace(/[\[（(【〔]\s*(停顿|沉默)\s*[\]）)】〕]/g, '……')
    .replace(/[\[（(【〔]\s*(嗯|啊|欸)\s*[\]）)】〕]/g, '$1，');
  t = t.normalize('NFKC')
    .replace(/[\u2013\u2014\u2026]/g, ',')
    .replace(/[\uFF0C\u3002\uFF01\uFF1F\u3001\uFF1B\uFF1A]/g, (m) => ({ '\uFF0C': ',', '\u3002': '.', '\uFF01': '!', '\uFF1F': '?', '\u3001': ',', '\uFF1B': ';', '\uFF1A': ':' }[m] || ' '))
    // P1-10：不要只留汉字+ASCII —— 日文假名 / 韩文 / 俄文 / 带音标的拉丁字母都被这里清空过，
    // 导致「整句变空 → 合成失败」或「只剩标点」。按 Unicode script 白名单保留这些书写系统。
    .replace(/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Latin}0-9,.!?;: ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/\.{3,}/g, '……');
  t = t.replace(/[。]{2,}/g, '。');
  t = t.replace(/([，,]){2,}/g, '，');
  t = t.replace(/\s+/g, ' ');
  return t.trim();
}

/** ChatTTS 的内联标签：把中文副语言标记换成它认识的控制符 */
export function chatttsify(input: string): string {
  let t = String(input ?? '');
  t = t.replace(/[\[（(【]\s*(轻笑|笑声|笑)\s*[\]）)】]/g, '[laugh]');
  t = t.replace(/[\[（(【]\s*(叹气|叹息)\s*[\]）)】]/g, '[uv_break]');
  t = t.replace(/[\[（(【]\s*(吸气|深呼吸)\s*[\]）)】]/g, '[uv_break]');
  t = t.replace(/[\[（(【]\s*(停顿|沉默)\s*[\]）)】]/g, '[lbreak]');
  t = t.replace(/\.{3,}/g, '……');
  t = t.replace(/\s+/g, ' ');
  return t.trim();
}

/** 显式覆盖项：逐句对话合成时参考音频恒定、语速/温度由情绪韵律给 */
interface SynthOverride {
  ref?: string;
  promptText?: string;
  speed?: number;
  temperature?: number;
  /** 外层 deadline（4.5）：超时/调用方放弃时连同 fetch 一起取消 */
  signal?: AbortSignal;
  /** 本次合成的剩余预算（ms，来自 voice.ttsTimeoutSec）；缺省 180s */
  timeoutMs?: number;
}

async function synthGptsovits(
  cfg: VoiceConfig,
  text: string,
  outFile: string,
  emotion: { p?: number; a?: number; d?: number } = {},
  ov: SynthOverride = {},
): Promise<{ ok: boolean; error?: string; ref?: string; speed?: number; temperature?: number }> {
  const url = ttsSynthUrlOf(cfg);
  const p = Number(emotion.p ?? 0);
  const a = Number(emotion.a ?? 0);
  const custom = cfg.selectedVoice && !['happy2', 'sad2', 'happy', 'sad'].includes(cfg.selectedVoice);
  const useSad = !custom && p <= -0.2;
  const ref = ov.ref || (custom ? cfg.refAudio : useSad ? cfg.refSad : p >= 0.2 ? cfg.refHappy : cfg.refAudio);
  const promptText = ov.promptText || (custom ? cfg.refText : useSad ? cfg.refSadText : p >= 0.2 ? cfg.refHappyText : cfg.refText);
  const baseSpeed = useSad ? 0.82 : p >= 0.2 ? 1.2 : 1.0;
  // 调用方（逐句对话）给的 speed 已是最终 speed_factor；旧路径按 length_scale 1.1 拉慢
  const speed =
    ov.speed != null
      ? Math.round(Math.max(0.6, Math.min(1.6, Number(ov.speed))) * 1000) / 1000
      : Math.round(Math.max(0.6, Math.min(1.6, (cfg.speed * (1 + (baseSpeed - 1) * cfg.emotionIntensity)) / LENGTH_SCALE)) * 1000) / 1000;
  // 温度抬到 0.8 一带（情绪越强越活），并夹在 0.75–0.92，兼顾自然与稳定
  const rawTemp = ov.temperature != null ? Number(ov.temperature) : 0.55 + cfg.emotionIntensity * 0.35 + ((Math.max(-1, Math.min(1, a)) + 1) / 2) * 0.25;
  const temperature = Math.round(Math.max(0.75, Math.min(0.92, TEMPERATURE_BASE + (rawTemp - 0.55) * 0.35)) * 100) / 100;
  const spoken = speechify(text);
  const hasHan = /\p{Script=Han}/u.test(spoken);
  const hasLatin = /[A-Za-z]/.test(spoken);
  const hasKana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(spoken);
  const hasHangul = /\p{Script=Hangul}/u.test(spoken);
  const hasCyrillic = /\p{Script=Cyrillic}/u.test(spoken);
  // P1-11：纯英文/纯外文以前被整体删成空串；现在只有「中英混排」才按旧口径剥掉英文
  // （中文模型读英文容易读串），纯英文保留并声明 text_lang='en'。
  // P1-10 延伸：假名/韩文按 ja/ko 声明（GPT-SoVITS 支持 zh/en/ja/ko/yue）；
  // 俄文等西里尔字母 GPT-SoVITS 没有对应语言，保留文本但按 en 送（它读不准，但至少不是空串/400）。
  const textForTts = hasHan && hasLatin && !hasKana && !hasHangul ? spoken.replace(/[A-Za-z]+/g, ' ').replace(/\s+/g, ' ').trim() || spoken : spoken;
  const textLang = hasKana ? 'ja' : hasHangul ? 'ko' : hasHan ? 'zh' : hasLatin || hasCyrillic ? 'en' : 'zh';
  try {
    const sig = linkAbort(Math.max(5_000, Number(ov.timeoutMs ?? 0) > 0 ? Number(ov.timeoutMs) : 180_000), ov.signal);
    const r = await (async () => {
      try {
        return await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            text: textForTts,
            text_lang: textLang,
            ref_audio_path: ref,
            prompt_text: promptText,
            prompt_lang: 'zh',
            text_split_method: 'cut5',
            batch_size: 1,
            media_type: 'wav',
            streaming_mode: false,
            speed_factor: speed,
            temperature,
            top_k: TOP_K,
            top_p: TOP_P,
            repetition_penalty: 1.35,
            sample_steps: 32,
            // 标点之间的呼吸停顿（air/停顿感的主要来源）
            fragment_interval: FRAGMENT_INTERVAL,
          }),
          signal: sig.signal,
        });
      } finally {
        sig.done();
      }
    })();
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return { ok: false, error: `gptsovits_http_${r.status}:${t.slice(0, 160)}`, ref, speed, temperature };
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000) return { ok: false, error: 'gptsovits_empty', ref, speed, temperature };
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, buf);
    return { ok: true, ref, speed, temperature };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), ref, speed, temperature };
  }
}

async function synthOpenai(cfg: VoiceConfig, text: string, outFile: string, outer?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.cloudEndpoint) return { ok: false, error: 'openai_endpoint_missing' };
  if (!cfg.apiKey) return { ok: false, error: 'openai_key_missing' };
  try {
    const sig = linkAbort(180_000, outer);
    const r = await (async () => {
      try {
        return await fetch(cfg.cloudEndpoint.replace(/\/+$/, '') + '/audio/speech', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({ model: 'tts-1', input: text, voice: 'alloy', response_format: 'mp3' }),
          signal: sig.signal,
        });
      } finally {
        sig.done();
      }
    })();
    if (!r.ok) return { ok: false, error: `openai_http_${r.status}` };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500) return { ok: false, error: 'openai_empty' };
    writeFileSync(outFile, buf);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

interface SynthOneOptions {
  temperature?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  emotion?: { p?: number; a?: number; d?: number };
  ref?: string;
  promptText?: string;
  speed?: number;
  logFile?: string;
}

/** 用指定后端合成一段文本（不做分块/合并），供强引擎失败后的兼容回退复用 */
async function synthOnBackend(
  cfg: VoiceConfig,
  backend: EffectiveVoiceBackend,
  text: string,
  outFile: string,
  opts: SynthOneOptions = {},
): Promise<{ ok: boolean; error?: string }> {
  if (backend === 'sapi') return synthSapi(speechify(text), cfg.voice, outFile);
  if (backend === 'gptsovits') {
    const srv = await ensureTtsServer(cfg, opts.logFile ?? 'tts-fallback.log');
    if (!srv.ok) return { ok: false, error: srv.error ?? 'tts_start_failed' };
    return synthGptsovits(cfg, text, outFile, opts.emotion ?? {}, {
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      ref: opts.ref,
      promptText: opts.promptText,
      speed: opts.speed,
      temperature: opts.temperature,
    });
  }
  if (isInlineEngineBackend(backend)) {
    return synthInlineEngine(cfg, backend, text, outFile, {
      temperature: opts.temperature,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }
  return synthOpenai(cfg, speechify(text), outFile, opts.signal);
}

/**
 * 强引擎失败/未配置时的运行时兜底。
 * 只在 voice.fallbackChain=true 时生效；默认顺序 GPT-SoVITS → SAPI，
 * 保证分发到没装强引擎的电脑上仍能出声，而不是整条语音链路直接不可用。
 */
async function tryFallbackBackends(
  cfg: VoiceConfig,
  primary: EffectiveVoiceBackend,
  text: string,
  outFile: string,
  opts: SynthOneOptions = {},
): Promise<{ ok: boolean; backend?: EffectiveVoiceBackend; error?: string }> {
  for (const fb of fallbackOrder(cfg, primary)) {
    const r = await synthOnBackend(cfg, fb, text, outFile, opts).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }));
    if (r.ok) return { ok: true, backend: fb };
  }
  return { ok: false };
}

export interface SynthResult {
  ok: boolean;
  skipped?: 'voice_disabled' | 'empty_text' | 'too_long';
  mode?: 'fast' | 'swap' | 'cpu';
  freeMB?: number;
  backend?: string;
  file?: string;
  ms?: number;
  swap?: { unloaded: boolean; reloaded: boolean; unloadDetail?: string; loadDetail?: string; error?: string };
  error?: string;
  /** 4.5 降级信号：true = 这次没合成出音频，调用方应改发文字（并提示「嗓子哑了」） */
  textFallback?: boolean;
  /** 失败分类：tts_timeout = 掐在超时上；tts_failed = 后端真报错/空音频 */
  reason?: 'tts_timeout' | 'tts_failed';
  /** 从进入 voiceSpeak 到返回的真实耗时（超时也是真实等待时长） */
  elapsedMs?: number;
  /** P1-9：退回 SAPI 时记录原后端（以前返回了这个字段却没在类型里声明） */
  fallbackFrom?: string;
  /** 本次因为 voice.allowSapiFallback=false 而**没有**退 SAPI（error=tts_unavailable） */
  sapiFallbackDisabled?: boolean;
}

/**
 * 语音合成入口：唯一出口。开关关闭直接 return，绝不触碰 TTS。 */
/**
 * mode=swap 时：主模型（本地、已加载）→ 卸载 → 启动 GPT-SoVITS 进显存 → 合成 → 停 TTS → 重载主模型。 */
async function shiftPitch(file: string, semitones: number, values: Record<string, unknown> = {}): Promise<{ ok: boolean; error?: string }> {
  if (!semitones) return { ok: true };
  if (!existsSync(file)) return { ok: false, error: 'pitch_input_missing' };
  // P1-6：不再写死 join(ttsRoot,'ffmpeg.exe')，统一走 resolveFfmpeg（认 dynamic.ffmpegPath / FFMPEG_PATH / PATH）
  const ff = await resolveFfmpeg(values);
  if (!ff) return { ok: false, error: 'ffmpeg_missing' };
  const factor = Math.pow(2, semitones / 12);
  const out = file.replace(/\.(wav|mp3)$/i, `-pitch.$1`);
  try {
    await run(ff, ['-y', '-i', file, '-filter:a', `asetrate=32000*${factor},aresample=32000,atempo=${1 / factor}`, out], { timeout: 60000, windowsHide: true });
    if (!existsSync(out) || statSync(out).size < 1000) return { ok: false, error: 'pitch_output_empty' };
    const buf = readFileSync(out);
    writeFileSync(file, buf);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 解析本次合成用哪个音色（显式 voiceId > 人格绑定 > settings.selectedVoice），参考音频随之固定 */
async function applySpeakVoice(engine: Engine, cfg: VoiceConfig, values: Record<string, unknown>, voiceId?: string): Promise<string | undefined> {
  try {
    const { getVoice, resolveVoiceForPersona } = await import('./voices.ts');
    let ve = voiceId ? getVoice(engine, voiceId) : null;
    if (!ve) {
      const personaId = await engine.store.currentPersona();
      ve = resolveVoiceForPersona(engine, values, personaId);
    }
    if (ve) {
      cfg.refAudio = ve.ref;
      cfg.refText = ve.promptText;
      cfg.selectedVoice = ve.id;
      return ve.id;
    }
  } catch {
    /* 音色库读取失败就用默认参考音 */
  }
  return voiceId || cfg.selectedVoice || undefined;
}

export async function voiceSpeak(
  engine: Engine,
  inputText: string,
  opts: { emotion?: { p?: number; a?: number; d?: number }; voiceId?: string; timeoutMs?: number } = {},
): Promise<SynthResult> {
  const startedAt = Date.now();
  const cfg = await voiceConfig(engine);
  if (!cfg.enabled) return { ok: true, skipped: 'voice_disabled' };
  const text = String(inputText ?? '').trim().slice(0, cfg.maxChars);
  if (!text) return { ok: true, skipped: 'empty_text' };
  const v = (await engine.settings.load()).values;
  // 4.5：整条合成（探活 + 起服务 + 采样 + 后处理）共用一个 deadline；超时必定返回，绝不挂死调用方
  const budgetMs = ttsTimeoutMs(v['timing.ttsTimeoutSec'] ?? v['voice.ttsTimeoutSec'], opts.timeoutMs);
  const deadlineAt = startedAt + budgetMs;
  const remaining = (): number => Math.max(50, deadlineAt - Date.now());
  const budget = linkAbort(remaining());
  const vram = await probeVram();
  // 人格绑定的专属音色优先，其次 settings.voice.selectedVoice；opts.voiceId 可强制
  await applySpeakVoice(engine, cfg, v, opts.voiceId);
  const mainP = activeProvider(v);
  const mainBase = String(mainP.baseUrl ?? v['provider.baseUrl'] ?? '');
  const mainModel = cfg.mainModelId || String(mainP.model ?? v['provider.model'] ?? '');
  const mainIsLocal = /127\.0\.0\.1|localhost|\[::1\]/.test(mainBase);
  let effBackend = resolveBackend(cfg);
  // 云端 TTS：显式开启且有 endpoint 时完全不碰本地显存
  if (cfg.cloudEnabled && cfg.cloudEndpoint) effBackend = 'openai';
  let picked = pickMode(cfg.mode, vram);
  const localTts = effBackend === 'gptsovits' || effBackend === 'chattts';
  // 自动 + 本地 GPU TTS + 本地主模型：显存不够就让出主模型（ChatTTS 只有 device=cuda 才占显存）
  if (cfg.mode === 'auto' && localTts && mainIsLocal && picked.mode === 'cpu' && vram.hasCuda) {
    picked = { mode: 'swap', reason: `GPU TTS 需要显存；主模型可临时让出（当前空闲 ${(vram.freeMB / 1024).toFixed(2)}GB）` };
  }
  // 在线主模型：显存不是冲突源，直接快路径，不做 swap
  if (!mainIsLocal && picked.mode === 'swap') picked = { mode: 'fast', reason: '主模型在线（按 Token 计费），无本地显存冲突' };
  // ChatTTS 跑 CPU 时不占显存：不需要 swap（服务仍按需启停）
  if (effBackend === 'chattts' && cfg.chatttsDevice !== 'cuda') picked = { mode: 'fast', reason: 'ChatTTS 运行在 CPU（不占显存，无需 swap）' };
  // 其余外部 HTTP 引擎（CosyVoice/Qwen3-TTS）不参与本地显存 swap
  if (isInlineEngineBackend(effBackend) && effBackend !== 'chattts') picked = { mode: 'fast', reason: `${effBackend} 为外部服务，不占用本地显存` };
  // P0：GPU 策略兜底——coexist 时绝不卸载主模型，TTS 退 CPU/云端；cpu 直接强制
  picked = applyGpuPolicy(cfg.gpuPolicy, picked);
  // CPU 模式 + GPT-SoVITS：强制回到 SAPI（真正的 CPU 兜底），不假装 GPU
  const backend: EffectiveVoiceBackend = picked.mode === 'cpu' && effBackend === 'gptsovits' ? 'sapi' : effBackend;
  const t0 = Date.now();
  const state = loadVoiceState(engine);
  const outFile = join(engine.store.memoryRoot, 'media_library', 'voice', `tts-${Date.now().toString(36)}.${backend === 'openai' ? 'mp3' : 'wav'}`);
  const serverLog = join(engine.store.runtimeDir, 'tts-server.log');
  const chatttsLog = join(engine.store.runtimeDir, 'chattts-server.log');

  const ensure = async (): Promise<{ ok: boolean; started: boolean; error?: string }> => {
    if (backend === 'gptsovits') return ensureTtsServer(cfg, serverLog);
    if (backend === 'chattts') return ensureChatttsServer(cfg, chatttsLog);
    return { ok: true, started: false };
  };
  const emoP = Number(opts.emotion?.p ?? 0);
  const emoA = Number(opts.emotion?.a ?? 0);
  const emoLabel = emoP > 0.18 ? '开心' : emoP < -0.18 ? '低落' : emoA > 0.45 ? '兴奋' : '平静';
  const emoTemp = chatttsTemperature(emoLabel, cfg.emotionIntensity);
  const synth = async (): Promise<{ ok: boolean; error?: string }> => {
    // P0：分块合成（首字更快、峰值显存更低）；合并失败自动退回整段
    if (cfg.chunkChars > 0 && text.length > cfg.chunkChars * 2 && backend !== 'sapi') {
      const parts = splitChunks(speechify(text), cfg.chunkChars);
      if (parts.length > 1) {
        const tmpDir = join(engine.store.memoryRoot, 'media_library', 'voice', `.chunk-${Date.now().toString(36)}`);
        try {
          const { mkdirSync } = await import('node:fs');
          mkdirSync(tmpDir, { recursive: true });
          const files: string[] = [];
          for (let i = 0; i < parts.length; i++) {
            const f = join(tmpDir, `p${i}.wav`);
            const r =
              backend === 'gptsovits'
                ? await synthGptsovits(cfg, parts[i], f, opts.emotion ?? {}, { signal: budget.signal, timeoutMs: remaining() })
                : await synthInlineEngine(cfg, backend, parts[i], f, {
                    // P1-12：分块以前把温度写死 0.3（情绪全被抹平）；ChatTTS 用情绪温度，其它引擎保持 0.3
                    temperature: backend === 'chattts' ? emoTemp : 0.3,
                    signal: budget.signal,
                    timeoutMs: remaining(),
                  });
            if (!r.ok) throw new Error(r.error ?? 'chunk_failed');
            files.push(f);
          }
          const merged = await mergeWav(files, outFile, v);
          if (merged) return { ok: true };
          throw new Error('merge_failed');
        } catch {
          /* 分块失败退回整段 */
        }
      }
    }
    if (backend === 'sapi') return synthSapi(speechify(text), cfg.voice, outFile);
    if (backend === 'gptsovits') return synthGptsovits(cfg, text, outFile, opts.emotion ?? {}, { signal: budget.signal, timeoutMs: remaining() });
    if (isInlineEngineBackend(backend)) return synthInlineEngine(cfg, backend, text, outFile, { temperature: emoTemp, signal: budget.signal, timeoutMs: remaining() });
    return synthOpenai(cfg, speechify(text), outFile, budget.signal);
  };

  // 真正的合成体：整段包在 withTimeout 里；swap 的 finally（停服/重载主模型）仍会跑完
  const run = async (): Promise<SynthResult> => {
    let swap: SynthResult['swap'] | undefined;
    let actualBackend: EffectiveVoiceBackend = backend;
    let result: { ok: boolean; error?: string };
    if (picked.mode === 'swap' && mainIsLocal && backend !== 'sapi') {
      // 说话/唱歌和画图一样会抢显存：先落一把「主模型在让位」的锁，让主动 tick / 空闲循环 /
      // 聊天都静默，否则它们会在 TTS 起来时又 JIT 把 27B 拉回卡里，两边一起崩。
      const voiceLock = join(engine.store.memoryRoot, 'runtime', 'comfy-swap.lock');
      try { writeFileSync(voiceLock, JSON.stringify({ at: Date.now(), pid: process.pid, kind: 'voice' }), 'utf8'); } catch { /* 写不了锁也要继续 */ }
      process.env.PERSONA_MAIN_MODEL_SWAPPING = '1';
      const un = await unloadMain(mainModel);
      const sw: NonNullable<SynthResult['swap']> = { unloaded: un.ok, reloaded: false, unloadDetail: un.detail };
      if (!un.ok) {
        await engine.store.audit({ at: Date.now(), type: 'voice', scope: 'swap', detail: { ok: false, stage: 'unload', detail: un.detail, freeMB: vram.freeMB } }).catch(() => undefined);
        return { ok: false, error: `swap_unload_failed:${un.detail}`, mode: picked.mode, freeMB: vram.freeMB, backend };
      }
      try {
        const srv = await ensure();
        if (!srv.ok) throw new Error(srv.error ?? 'tts_start_failed');
        result = await synth();
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        if (backend === 'chattts') await stopChatttsServer(cfg.chatttsPort);
        else await stopTtsServer(cfg.ttsPort, ttsHostPort(cfg).host);
        const re = await loadMain(mainModel, Number(mainP.contextWindow ?? 32768) || 32768);
        sw.reloaded = re.ok;
        sw.loadDetail = re.detail;
        saveVoiceState(engine, { ...state, lastUsedAt: Date.now(), lastMode: 'swap', lastBackend: backend });
        await engine.store.audit({
          at: Date.now(),
          type: 'voice',
          scope: 'swap',
          detail: { ok: re.ok && !!result.ok, mode: 'swap', freeMB: vram.freeMB, backend, unload: un.detail, reload: re.detail, reloaded: re.ok, ms: Date.now() - t0 },
        }).catch(() => undefined);
        swap = sw;
        // 主模型已经重新装回来（或明确装不回来）：放开让位状态，聊天/主动 tick 恢复正常。
        // 放在 finally 的最后，保证 reload 期间 env 一直是 '1'，不会有请求趁机把第二份模型塞进来。
        delete process.env.PERSONA_MAIN_MODEL_SWAPPING;
        const { unlink: unlinkLock } = await import('node:fs/promises');
        await unlinkLock(voiceLock).catch(() => undefined);
      }
    } else {
      const srv = await ensure();
      result = srv.ok ? await synth() : { ok: false, error: srv.error ?? 'tts_start_failed' };
      // 兼容分发：强引擎（ChatTTS/CosyVoice/Qwen3-TTS）没装好、服务没起或合成失败时，
      // 自动按 GPT-SoVITS → SAPI 找可用后端，而不是让整条语音直接失败。
      if (!result.ok && cfg.fallbackEnabled && backend !== 'sapi' && backend !== 'openai') {
        const fb = await tryFallbackBackends(cfg, backend, text, outFile, {
          emotion: opts.emotion ?? {},
          signal: budget.signal,
          timeoutMs: remaining(),
          logFile: serverLog,
        });
        if (fb.ok) {
          result = { ok: true };
          actualBackend = fb.backend ?? actualBackend;
        }
      }
      saveVoiceState(engine, { ...state, lastUsedAt: Date.now(), lastMode: picked.mode, lastBackend: actualBackend });
    }

    let pitchInfo: { ok: boolean; error?: string } | null = null;
    if (result.ok && cfg.pitchSemitones) pitchInfo = await shiftPitch(outFile, cfg.pitchSemitones, v);
    const ms = Date.now() - t0;
    await engine.store.audit({
      at: Date.now(),
      type: 'voice',
      scope: 'synth',
      detail: { ok: result.ok, mode: picked.mode, reason: picked.reason, forced: picked.forced ?? false, freeMB: vram.freeMB, hasCuda: vram.hasCuda, backend: actualBackend, backendConfig: cfg.backend, fallbackFrom: actualBackend !== backend ? backend : null, swap: swap ?? null, ms, chars: text.length, voice: cfg.selectedVoice, speed: cfg.speed, pitch: cfg.pitchSemitones, pitchInfo, file: result.ok ? outFile : null },
    }).catch(() => undefined);
    if (!result.ok) return { ok: false, error: result.error, mode: picked.mode, freeMB: vram.freeMB, backend: actualBackend, swap, ms };
    return { ok: true, mode: picked.mode, freeMB: vram.freeMB, backend: actualBackend, file: outFile, ms, swap, ...(actualBackend !== backend ? { fallbackFrom: backend } : {}) };
  };

  try {
    // 说话/唱歌也要独占显存：拿到 'voice' 租约会先把 ComfyUI 的模型卸掉，
    // 期间聊天（'llm'）排队而不是把 27B 拉回来（以前就是这么崩的）。
    let raced: { ok: boolean; value?: SynthResult; timedOut?: boolean; elapsedMs: number };
    try {
      const ml = (await import('./modellease.ts')) as unknown as {
        withModelLease: <T>(k: 'llm' | 'comfy' | 'voice', fn: () => Promise<T>, ms?: number) => Promise<T>;
      };
      raced = await ml.withModelLease('voice', () => withTimeout(run(), remaining()), 120_000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith('model_lease_timeout')) {
        return { ok: false, error: 'voice_lease_busy', mode: picked.mode, freeMB: vram.freeMB, backend };
      }
      throw e;
    }
    if (!raced.ok) {
      // ChatTTS/GPT-SoVITS 超时或挂掉时，退到本机 SAPI，不让“配自己的声音”直接失败。
      // 但这是可关的：voice.allowSapiFallback=false 时宁可报 tts_unavailable，也不要机械音顶替本音色。
      const allowSapi = v['voice.allowSapiFallback'] !== false;
      if (backend !== 'sapi' && allowSapi) {
        const sapi = await synthSapi(speechify(text), cfg.voice, outFile).catch(() => ({ ok: false }));
        if (sapi.ok) {
          await engine.store.audit({ at: Date.now(), type: 'voice', scope: 'synth', detail: { ok: true, reason: 'fallback_sapi', backend: 'sapi', from: backend, ms: Date.now() - t0, chars: text.length, file: outFile } }).catch(() => undefined);
          return { ok: true, mode: picked.mode, freeMB: vram.freeMB, backend: 'sapi', file: outFile, ms: Date.now() - t0, swap: null, fallbackFrom: backend };
        }
      }
      const elapsedMs = Date.now() - startedAt;
      // 超时如实记审计（delivered/降级由调用方决定：textFallback=true → 发文字 + 提示嗓子哑了）
      await engine.store.audit({
        at: Date.now(),
        type: 'voice',
        scope: 'synth',
        detail: { ok: false, reason: 'tts_timeout', mode: picked.mode, freeMB: vram.freeMB, backend, ms: elapsedMs, budgetMs, chars: text.length, textFallback: true, sapiFallbackDisabled: !allowSapi && backend !== 'sapi' },
      }).catch(() => undefined);
      if (backend !== 'sapi' && !allowSapi) {
        // 关掉 SAPI 退档时给明确的「不可用」而不是伪装成超时失败
        return { ok: false, reason: 'tts_timeout', error: 'tts_unavailable', elapsedMs, textFallback: true, sapiFallbackDisabled: true, mode: picked.mode, freeMB: vram.freeMB, backend };
      }
      return { ok: false, reason: 'tts_timeout', error: 'tts_timeout', elapsedMs, textFallback: true, mode: picked.mode, freeMB: vram.freeMB, backend };
    }
    const res = raced.value;
    if (!res.ok) {
      // 合成失败（非超时）：同样带降级标记，调用方发文字。
      // 若已经用光预算（例如探活/起服务就吃掉了整段时间），如实归类成 tts_timeout
      const overBudget = Date.now() >= deadlineAt;
      const reason: 'tts_timeout' | 'tts_failed' = res.reason ?? (overBudget ? 'tts_timeout' : 'tts_failed');
      return { ...res, reason, textFallback: true, elapsedMs: res.ms ?? Date.now() - t0 };
    }
    return res;
  } catch (e) {
    // 兜底：任何意外异常都转成降级结果，绝不向调用方抛（4.5 契约）
    return { ok: false, reason: 'tts_failed', error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - startedAt, textFallback: true, mode: picked.mode, freeMB: vram.freeMB, backend };
  } finally {
    budget.done();
  }
}

/** 空闲卸载：TTS 后端空闲超过 idleUnloadMin 就释放；SAPI 无显存占用，只记审计 */
export async function voiceIdleTick(engine: Engine): Promise<Record<string, unknown>> {
  const cfg = await voiceConfig(engine);
  if (!cfg.enabled) return { skipped: 'voice_disabled' };
  const st = loadVoiceState(engine);
  if (!st.lastUsedAt) return { skipped: 'never_used' };
  const idleMs = Date.now() - st.lastUsedAt;
  if (idleMs < cfg.idleUnloadMin * 60_000) return { skipped: 'not_idle', idleMin: Math.round(idleMs / 60_000) };
  if (st.lastIdleUnloadAt >= st.lastUsedAt) return { skipped: 'already_unloaded' };
  const backend = resolveBackend(cfg);
  let detail: Record<string, unknown> = { backend, backendConfig: cfg.backend, idleMin: Math.round(idleMs / 60_000) };
  // 空闲时两个 TTS 服务都关掉：GPT-SoVITS（voice.endpoint 指向的本机端口）/ ChatTTS（独立进程）
  const ttsEp = ttsHostPort(cfg);
  const gpu = await stopTtsServer(ttsEp.port, ttsEp.host);
  const chat = await stopChatttsServer(cfg.chatttsPort);
  const stoppedGpu = gpu.detail !== 'not_running';
  const stoppedChat = chat.detail !== 'not_running';
  detail = {
    ...detail,
    action: stoppedGpu || stoppedChat ? 'unload' : 'none',
    gptsovits: gpu,
    chattts: chat,
    note:
      backend === 'sapi'
        ? 'SAPI 无显存占用；两个本地 TTS 服务空闲已确认关闭'
        : stoppedGpu || stoppedChat
          ? '本地 TTS 服务已停止，显存释放'
          : '两个本地 TTS 服务均未运行',
  };
  saveVoiceState(engine, { ...st, lastIdleUnloadAt: Date.now() });
  await engine.store.audit({ at: Date.now(), type: 'voice', scope: 'idle_unload', detail: { ok: true, ...detail } }).catch(() => undefined);
  return { ok: true, ...detail };
}

export async function voiceStatus(engine: Engine): Promise<Record<string, unknown>> {
  const cfg = await voiceConfig(engine);
  const vram = await probeVram();
  const effBackend = resolveBackend(cfg);
  let picked = pickMode(cfg.mode, vram);
  const vv = (await engine.settings.load()).values;
  const mainLocal = /127\.0\.0\.1|localhost|\[::1\]/.test(String(activeProvider(vv).baseUrl ?? ''));
  const localTts = effBackend === 'gptsovits' || effBackend === 'chattts';
  if (cfg.mode === 'auto' && localTts && mainLocal && picked.mode === 'cpu' && vram.hasCuda) {
    picked = { mode: 'swap', reason: `GPU TTS 需要显存；主模型可临时让出（当前空闲 ${(vram.freeMB / 1024).toFixed(2)}GB）` };
  }
  if (effBackend === 'chattts' && cfg.chatttsDevice !== 'cuda') picked = { mode: 'fast', reason: 'ChatTTS 运行在 CPU（不占显存，无需 swap）' };
  const st = loadVoiceState(engine);
  // 备用「内联标签」引擎：只报告配置与可达性（它们的生命周期不归本进程管）
  const engineList = ['chattts', 'cosyvoice', 'qwen3tts'];
  // P1-20：ChatTTS 的 ready 必须是「端口在监听 + 一次真实合成探测通过」；configured/installed 只说明有配置
  const chatProbe = await probeChattts(cfg, vv);
  const engines = await Promise.all(
    engineList.map(async (id) => {
      const url = engineUrl(cfg, id);
      if (id === 'chattts') {
        return {
          id,
          url,
          configured: chatProbe.configured,
          installed: chatProbe.installed,
          ready: chatProbe.ready,
          device: cfg.chatttsDevice,
          origin: 'spawn',
          probeMs: chatProbe.ms,
          probeError: chatProbe.error,
          probeCached: chatProbe.cached ?? false,
        };
      }
      let ready = false;
      try {
        const u = new URL(url);
        if (isLoopbackHost(u.hostname)) ready = await portOpen(Number(u.port || (u.protocol === 'https:' ? 443 : 80)), u.hostname);
      } catch {
        /* 未配置或地址不合法 */
      }
      return { id, url, configured: !!url, ready };
    }),
  );
  let loaded: string[] = [];
  try {
    loaded = await lmsLoaded();
  } catch {
    loaded = [];
  }
  return {
    ok: true,
    enabled: cfg.enabled,
    configMode: cfg.mode,
    effectiveMode: picked.mode,
    reason: picked.reason,
    forced: picked.forced ?? false,
    vram,
    // backend = 实际生效的后端；backendConfig 保留配置值（可能是 auto）
    backend: effBackend,
    backendConfig: cfg.backend,
    ttsRuntimeReady: ttsRuntimeReady(cfg),
    // P0-1：GPT-SoVITS 实际使用的地址（voice.endpoint 优先后规范化）+ 端口是否在监听。
    // ttsRuntimeReady 只代表「运行时文件在」，不代表服务此刻可用，别再据此判断 ready。
    ttsEndpoint: cfg.ttsEndpoint,
    ttsEndpointUrl: ttsSynthUrlOf(cfg),
    ttsServerUp: await portOpen(ttsHostPort(cfg).port, ttsHostPort(cfg).host),
    // P1-20：chattts.runtimeReady 与 engines.chattts.ready 以前一个看文件、一个看端口，语义互相打架。
    // 现在统一：configured/installed = 有配置/装好了；ready = 端口在监听 + 一次真实合成探测通过。
    chattts: {
      configured: chatProbe.configured,
      installed: chatProbe.installed,
      ready: chatProbe.ready,
      runtimeReady: chatProbe.ready,
      probeMs: chatProbe.ms,
      probeError: chatProbe.error,
      probeCached: chatProbe.cached ?? false,
      port: cfg.chatttsPort,
      device: cfg.chatttsDevice,
      url: cfg.engineUrls.chattts,
    },
    engines,
    loaded,
    state: st,
    idleUnloadMin: cfg.idleUnloadMin,
  };
}

/* ---------------- 逐句对话语音：一个情绪标签 → 一段韵律 ---------------- */

export interface SpeakSegmentInput {
  emotion: string;
  text: string;
}

export interface SegmentAudio {
  emotion: string;
  text: string;
  ok: boolean;
  ms: number;
  file?: string;
  error?: string;
  speed?: number;
  pitch?: number;
  volumeDb?: number;
}

export interface DialogueAudio {
  ok: boolean;
  file?: string;
  ms: number;
  voiceId?: string;
  segments: SegmentAudio[];
  error?: string;
  /** 4.5：整段没合成出来 → 调用方改发文字 */
  textFallback?: boolean;
  reason?: 'tts_timeout' | 'tts_failed';
}

/** 段间静音（秒），由 ffmpeg 在 concat 时插入 */
const SEGMENT_GAP_SEC = 0.22;

const round3 = (n: number): number => Math.round((Number(n) || 0) * 1000) / 1000;
const clampIntensity = (n: unknown): number => {
  const x = Number(n);
  return Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0.6));
};

/** 归一化逐句输入：去空句、按 maxChars 截断（标签交给 prosodyFor 归一化） */
function normalizeSegments(segments: SpeakSegmentInput[], maxChars: number): SpeakSegmentInput[] {
  const out: SpeakSegmentInput[] = [];
  for (const s of segments ?? []) {
    const text = String(s?.text ?? '').trim();
    if (!text) continue;
    out.push({ emotion: String(s?.emotion ?? '平静'), text: text.slice(0, maxChars) });
  }
  return out;
}

interface DialogueWork {
  ok: boolean;
  file?: string;
  error?: string;
  segments: SegmentAudio[];
}

/**
 * 逐句合成 → 每段按情绪韵律（speed/temperature 走 TTS，pitch/音量走 ffmpeg）→ 段间 0.22s 静音拼接。
 * 参考音频恒为所选音色；单段失败只标该段 ok:false，其余继续；全部失败才 ok:false。 */
/** 按句切块（不超过 max 字，尽量在标点处断） */
export function splitChunks(text: string, max: number): string[] {
  const out: string[] = [];
  let buf = '';
  for (const ch of text) {
    buf += ch;
    if (/[。！？!?；;\n]/.test(ch) && buf.length >= Math.max(20, max / 2)) { out.push(buf); buf = ''; }
    else if (buf.length >= max) { out.push(buf); buf = ''; }
  }
  if (buf.trim()) out.push(buf);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** 用 ffmpeg concat 合并 wav；没有 ffmpeg 就返回 false（调用方退回整段） */
async function mergeWav(files: string[], outFile: string, values: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const list = outFile + '.txt';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    // P1-5：参数必须是独立的 '-y'（以前写成 ' -y'，ffmpeg 报 Unrecognized option，合并静默失败）
    // P1-6：可执行文件走统一解析（dynamic.ffmpegPath / FFMPEG_PATH / PATH）
    const ff = await resolveFfmpeg(values);
    if (!ff) return false;
    const r = await run(ff, ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', outFile], { timeout: 60000, windowsHide: true });
    return r.code === 0;
  } catch {
    return false;
  }
}

async function synthesizeDialogue(
  engine: Engine,
  cfg: VoiceConfig,
  segments: SpeakSegmentInput[],
  opts: { voiceId?: string; intensity?: number; timeoutMs?: number; refOverride?: { ref: string; promptText?: string } },
): Promise<DialogueAudio> {
  const t0 = Date.now();
  const intensity = clampIntensity(opts.intensity ?? cfg.emotionIntensity);
  const vram = await probeVram();
  const values = (await engine.settings.load()).values;
  // 4.5：逐句合成的单段预算（默认 30s，可在设置里改）
  // P1-8：试听单独可配（voice.previewTimeoutSec），比合成预算更宽松；两者都夹在 ttsTimeoutMs 的 5–120s 区间之外时以显式值为准
  const baseBudget = ttsTimeoutMs(values['timing.ttsTimeoutSec'] ?? values['voice.ttsTimeoutSec']);
  const previewSec = Number(values['voice.previewTimeoutSec'] ?? 0);
  const previewBudget = previewSec > 0 ? Math.max(10_000, Math.min(300_000, previewSec * 1000)) : 0;
  const segBudgetMs = Math.max(baseBudget, Number(opts.timeoutMs ?? 0) > 0 ? Number(opts.timeoutMs) : previewBudget);
  // P1-8：克隆流程要「先试音、后入库」——refOverride 直接用一段还没注册的参考音频合成，
  // 不经过音色库（否则要先 registerVoice 才能试，失败就留下一个 pending 的坏音色）
  let voiceId: string | undefined;
  if (opts.refOverride?.ref) {
    cfg.refAudio = opts.refOverride.ref;
    if (opts.refOverride.promptText) cfg.refText = opts.refOverride.promptText;
    cfg.selectedVoice = '';
  } else {
    voiceId = await applySpeakVoice(engine, cfg, values, opts.voiceId);
  }
  const mainP = activeProvider(values);
  const mainBase = String(mainP.baseUrl ?? values['provider.baseUrl'] ?? '');
  const mainModel = cfg.mainModelId || String(mainP.model ?? values['provider.model'] ?? '');
  const mainIsLocal = /127\.0\.0\.1|localhost|\[::1\]/.test(mainBase);
  const effBackend = resolveBackend(cfg);
  let picked = pickMode(cfg.mode, vram);
  const localTts = effBackend === 'gptsovits' || effBackend === 'chattts';
  // 与 voiceSpeak 同一套调度：本地 GPU TTS 需要显存时，主模型可临时让出
  if (cfg.mode === 'auto' && localTts && mainIsLocal && picked.mode === 'cpu' && vram.hasCuda) {
    picked = { mode: 'swap', reason: `GPU TTS 需要显存；主模型可临时让出（当前空闲 ${(vram.freeMB / 1024).toFixed(2)}GB）` };
  }
  if (!mainIsLocal && picked.mode === 'swap') picked = { mode: 'fast', reason: '主模型在线（按 Token 计费），无本地显存冲突' };
  // ChatTTS 跑 CPU 不占显存；其余外部 HTTP 引擎不参与本地 swap
  if (effBackend === 'chattts' && cfg.chatttsDevice !== 'cuda') picked = { mode: 'fast', reason: 'ChatTTS 运行在 CPU（不占显存，无需 swap）' };
  if (isInlineEngineBackend(effBackend) && effBackend !== 'chattts') picked = { mode: 'fast', reason: `${effBackend} 为外部服务，不占用本地显存` };
  const backend: EffectiveVoiceBackend = picked.mode === 'cpu' && effBackend === 'gptsovits' ? 'sapi' : effBackend;

  const voiceDir = join(engine.store.memoryRoot, 'media_library', 'voice');
  const ts = Date.now().toString(36);
  // 逐句中间产物放 runtime（不进 media_library，避免污染媒体库/被当成成品）
  const segDir = join(engine.store.runtimeDir, 'voice-segs', ts);
  const finalFile = join(voiceDir, `tts-dialog-${ts}.wav`);
  const serverLog = join(engine.store.runtimeDir, 'tts-server.log');
  const chatttsLog = join(engine.store.runtimeDir, 'chattts-server.log');
  const state = loadVoiceState(engine);

  // 真正的合成工作（swap 时整段都在「主模型让出 → TTS 进显存 → 合成 → 停服 → 重载」窗口内）
  const work = async (): Promise<DialogueWork> => {
    mkdirSync(segDir, { recursive: true });
    // 每合成一段对话就多一个时间戳子目录（31 个/20MB 且从不清理）：只留最近 10 段、总量 150MB 以内。
    try {
      pruneSubdirBudget(join(engine.store.runtimeDir, 'voice-segs'), { keepDirs: 10, maxBytes: 150 * 1024 * 1024 });
    } catch {
      /* 清理失败不影响合成 */
    }
    const out: SegmentAudio[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const ps = prosodyFor(seg.emotion, intensity);
      // length_scale 1.1：整体更松弛，再叠加情绪语速
      const speed = Math.round(Math.max(0.6, Math.min(1.6, (cfg.speed * (Number(ps.speed) || 1)) / LENGTH_SCALE)) * 1000) / 1000;
      // 音调与语速同一套规则：情绪韵律叠加全局 voice.pitchSemitones（SAPI/openai 分支不应用 pitch）
      const pitch = Math.round(((Number(ps.pitch) || 0) + (Number(cfg.pitchSemitones) || 0)) * 10) / 10;
      const pad = String(i + 1).padStart(2, '0');
      const ext = backend === 'openai' ? 'mp3' : 'wav';
      const raw = join(segDir, `seg-${pad}.${ext}`);
      const t1 = Date.now();
      const item: SegmentAudio = { emotion: seg.emotion, text: seg.text, ok: false, ms: 0, speed, pitch, volumeDb: ps.volumeDb };
      let segBackend: EffectiveVoiceBackend = backend;
      // 4.5：单段也套超时护栏（+ 同一个取消信号），一句挂死不会拖垮整段回复
      const segSig = linkAbort(segBudgetMs);
      const runSeg = async (): Promise<{ ok: boolean; error?: string }> => {
        if (segBackend === 'sapi') return synthSapi(speechify(seg.text), cfg.voice, raw);
        if (segBackend === 'gptsovits') return synthGptsovits(cfg, seg.text, raw, {}, { ref: cfg.refAudio, promptText: cfg.refText, speed, temperature: ps.temperature, signal: segSig.signal });
        if (isInlineEngineBackend(segBackend)) return synthInlineEngine(cfg, segBackend, seg.text, raw, { temperature: segBackend === 'chattts' ? chatttsTemperature(seg.emotion, intensity) : 0.3 + intensity * 0.2, signal: segSig.signal });
        return synthOpenai(cfg, speechify(seg.text), raw, segSig.signal);
      };
      let r: { ok: boolean; error?: string } = { ok: false, error: 'tts_timeout' };
      try {
        const raced = await withTimeout(runSeg(), segBudgetMs);
        if (raced.ok) r = raced.value;
      } finally {
        segSig.done();
      }
      // 单句也走兼容回退：强引擎这句失败，不让整段对话直接少一句。
      if (!r.ok && cfg.fallbackEnabled && segBackend !== 'sapi' && segBackend !== 'openai') {
        const fb = await tryFallbackBackends(cfg, segBackend, seg.text, raw, {
          emotion: {},
          speed,
          temperature: ps.temperature,
          signal: segSig.signal,
          timeoutMs: segBudgetMs,
          logFile: serverLog,
        });
        if (fb.ok) {
          segBackend = fb.backend ?? segBackend;
          r = { ok: true };
        }
      }
      if (!r.ok) {
        out.push({ ...item, ms: Date.now() - t1, error: r.error ?? 'tts_failed' });
        continue;
      }
      let file = raw;
      // 韵律后处理：SAPI/在线后端不做 pitch；叠加后 pitch 与音量都为 0 的段（如「平静」且全局音调 0）跳过
      // ChatTTS 合成阶段没有韵律参数，音高/语速全在后处理做（音高再放大 1.8 倍，让情绪差异听得出来）
      if ((segBackend === 'gptsovits' || segBackend === 'chattts') && (Math.abs(pitch) >= 0.05 || Math.abs(Number(ps.volumeDb) || 0) >= 0.05 || (segBackend === 'chattts' && Math.abs(speed - 1) >= 0.02))) {
        const sr = (await probeSampleRate(raw, cfg.ttsRoot, values)) ?? 32000;
        const chat = segBackend === 'chattts';
        const filter = prosodyFilter({
          pitchSemitones: chat ? Math.round(pitch * 1.8 * 10) / 10 : pitch,
          volumeDb: ps.volumeDb,
          sampleRate: sr,
          speed: chat ? speed : undefined,
        });
        if (filter) {
          const pp = await postProcessSegment(raw, join(segDir, `seg-${pad}-p.wav`), filter, cfg.ttsRoot, values);
          if (pp.ok && pp.file) file = pp.file;
          // 后处理失败不废掉整段：用原始合成音频，记审计
          else await engine.store.audit({ at: Date.now(), type: 'voice', scope: 'prosody_skipped', detail: { index: i, error: pp.error ?? null, pitch, globalPitch: cfg.pitchSemitones, volumeDb: ps.volumeDb, filter } }).catch(() => undefined);
        }
      }
      out.push({ ...item, ok: true, ms: Date.now() - t1, file });
    }
    const good = out.filter((x) => x.ok && x.file);
    if (!good.length) {
      // 把首段失败原因带出去（例如 chattts_timeout → 前端降级文字）
      const firstErr = out.find((x) => x.error)?.error ?? 'tts_failed';
      return { ok: false, error: `all_segments_failed:${firstErr}`, segments: out };
    }
    const sr = (await probeSampleRate(String(good[0].file), cfg.ttsRoot, values)) ?? 32000;
    const cat = await concatWithGaps(good.map((x) => String(x.file)), finalFile, { ttsRoot: cfg.ttsRoot, sampleRate: sr, gapSec: SEGMENT_GAP_SEC, values });
    if (!cat.ok) return { ok: false, error: `concat_failed:${cat.error ?? ''}`, segments: out };
    return { ok: true, file: finalFile, segments: out };
  };

  const ensure = async (): Promise<{ ok: boolean; started: boolean; error?: string }> => {
    if (backend === 'gptsovits') return ensureTtsServer(cfg, serverLog);
    if (backend === 'chattts') return ensureChatttsServer(cfg, chatttsLog);
    return { ok: true, started: false };
  };

  let swap: SynthResult['swap'] | undefined;
  let res: DialogueWork = { ok: false, error: 'not_started', segments: [] };
  // 逐句合成同样要独占显存（否则一轮聊天回复里 30 句会被 ComfyUI/别的 tick 抢卡）
  const voiceLease = await (async () => {
    try {
      const ml = (await import('./modellease.ts')) as unknown as {
        tryModelLease: (k: 'llm' | 'comfy' | 'voice', ms?: number) => Promise<(() => void) | null>;
      };
      return await ml.tryModelLease('voice', 120_000);
    } catch {
      return null;
    }
  })();
  if (!voiceLease) return { ok: false, ms: Date.now() - t0, voiceId, segments: [], error: 'voice_lease_busy' };
  try {
  if (picked.mode === 'swap' && mainIsLocal && backend !== 'sapi') {
    // 和画图共用同一把让位锁：这期间主动 tick / 空闲循环 / 聊天全部静默，别再把主模型顶回来
    const voiceLock = join(engine.store.memoryRoot, 'runtime', 'comfy-swap.lock');
    try { writeFileSync(voiceLock, JSON.stringify({ at: Date.now(), pid: process.pid, kind: 'voice' }), 'utf8'); } catch { /* 写不了锁也要继续 */ }
    process.env.PERSONA_MAIN_MODEL_SWAPPING = '1';
    const un = await unloadMain(mainModel);
    if (!un.ok) {
      await engine.store.audit({ at: Date.now(), type: 'voice', scope: 'swap', detail: { ok: false, stage: 'unload', detail: un.detail, freeMB: vram.freeMB, backend } }).catch(() => undefined);
      return { ok: false, ms: Date.now() - t0, voiceId, segments: [], error: `swap_unload_failed:${un.detail}` };
    }
    const sw: NonNullable<SynthResult['swap']> = { unloaded: true, reloaded: false, unloadDetail: un.detail };
    try {
      const srv = await ensure();
      if (!srv.ok) throw new Error(srv.error ?? 'tts_start_failed');
      res = await work();
    } catch (e) {
      res = { ok: false, error: e instanceof Error ? e.message : String(e), segments: [] };
    } finally {
      // swap 合成完必须停服，把显存还给主模型（ChatTTS/GPT-SoVITS 各自停）
      if (backend === 'chattts') await stopChatttsServer(cfg.chatttsPort);
      else await stopTtsServer(cfg.ttsPort, ttsHostPort(cfg).host);
      const re = await loadMain(mainModel, Number(mainP.contextWindow ?? 32768) || 32768);
      sw.reloaded = re.ok;
      sw.loadDetail = re.detail;
      saveVoiceState(engine, { ...state, lastUsedAt: Date.now(), lastMode: 'swap', lastBackend: backend });
      await engine.store.audit({
        at: Date.now(),
        type: 'voice',
        scope: 'swap',
        detail: { ok: re.ok && !!res.ok, mode: 'swap', freeMB: vram.freeMB, backend, unload: un.detail, reload: re.detail, reloaded: re.ok, ms: Date.now() - t0 },
      }).catch(() => undefined);
      swap = sw;
      delete process.env.PERSONA_MAIN_MODEL_SWAPPING;
      const { unlink: unlinkLock2 } = await import('node:fs/promises');
      await unlinkLock2(voiceLock).catch(() => undefined);
    }
  } else {
    const srv = await ensure();
    res = srv.ok ? await work() : { ok: false, error: srv.error ?? 'tts_start_failed', segments: [] };
    saveVoiceState(engine, { ...state, lastUsedAt: Date.now(), lastMode: picked.mode, lastBackend: backend });
  }
  } finally {
    voiceLease();
  }

  const ms = Date.now() - t0;
  await engine.store.audit({
    at: Date.now(),
    type: 'voice',
    scope: 'segments',
    detail: {
      ok: res.ok,
      mode: picked.mode,
      reason: picked.reason,
      forced: picked.forced ?? false,
      freeMB: vram.freeMB,
      hasCuda: vram.hasCuda,
      backend,
      intensity,
      voice: cfg.selectedVoice,
      swap: swap ?? null,
      ms,
      segments: res.segments.map((s) => ({ emotion: s.emotion, ok: s.ok, ms: s.ms, speed: s.speed, pitch: s.pitch, volumeDb: s.volumeDb, error: s.error ?? null })),
      file: res.ok ? res.file ?? null : null,
    },
  }).catch(() => undefined);
  return {
    ok: res.ok,
    file: res.ok ? res.file : undefined,
    ms,
    voiceId,
    segments: res.segments,
    error: res.ok ? undefined : res.error,
    textFallback: res.ok ? undefined : true,
    reason: res.ok ? undefined : /timeout/i.test(String(res.error ?? '')) ? 'tts_timeout' : 'tts_failed',
  };
}

/** 逐句合成整段回复（每句按情绪标签做韵律），返回一条拼接好的 wav */
export async function voiceSpeakSegments(
  engine: Engine,
  segments: SpeakSegmentInput[],
  opts: { voiceId?: string; intensity?: number; maxChars?: number; timeoutMs?: number } = {},
): Promise<DialogueAudio> {
  const cfg = await voiceConfig(engine);
  if (!cfg.enabled) return { ok: false, ms: 0, segments: [], error: 'voice_disabled' };
  const maxChars = Math.max(20, Math.min(1000, Number(opts.maxChars ?? cfg.maxChars) || cfg.maxChars));
  const segs = normalizeSegments(segments, maxChars);
  if (!segs.length) return { ok: false, ms: 0, segments: [], error: 'empty_text' };
  return await synthesizeDialogue(engine, cfg, segs, opts);
}

/**
 * 单句试听（固定音色，默认台词自我介绍）；同样返回 DialogueAudio，段数是 1。
 * opts.force=true 表示用户显式的试听/克隆动作：即使总开关关闭也合成（总开关只约束自动播报）。 */
export async function voicePreview(engine: Engine, opts: { voiceId: string; text?: string; emotion?: string; force?: boolean; timeoutMs?: number }): Promise<DialogueAudio> {
  const cfg = await voiceConfig(engine);
  const voiceId = String(opts?.voiceId ?? '').trim();
  if (!cfg.enabled && opts?.force !== true) return { ok: false, ms: 0, voiceId, segments: [], error: 'voice_disabled' };
  let name = '';
  try {
    const { getVoice } = await import('./voices.ts');
    name = getVoice(engine, voiceId)?.name ?? '';
  } catch {
    name = '';
  }
  const text = String(opts?.text ?? '').trim() || `你好呀，我是${name || '这个音色'}，以后就用这个声音陪你说话啦。`;
  const segs = normalizeSegments([{ emotion: String(opts?.emotion ?? '温柔'), text }], cfg.maxChars);
  if (!segs.length) return { ok: false, ms: 0, voiceId, segments: [], error: 'empty_text' };
  return await synthesizeDialogue(engine, cfg, segs, { voiceId, timeoutMs: opts?.timeoutMs });
}

/**
 * 用「还没入库」的参考音频试合成一段（P1-8：先验证参考音能出声，再注册音色）。
 * 走 refOverride，不读音色库、不写 registry，所以失败不会留下 pending 的坏音色。
 * 返回 DialogueAudio（file 在 <memoryRoot>/media_library/voice/ 下，可直接 /api/voice/audio/<basename> 播放）。
 */
export async function voicePreviewRef(
  engine: Engine,
  opts: { ref: string; promptText?: string; text?: string; emotion?: string; force?: boolean; voiceName?: string; timeoutMs?: number },
): Promise<DialogueAudio> {
  const cfg = await voiceConfig(engine);
  if (!cfg.enabled && opts?.force !== true) return { ok: false, ms: 0, segments: [], error: 'voice_disabled' };
  const ref = String(opts?.ref ?? '').trim();
  if (!ref) return { ok: false, ms: 0, segments: [], error: 'tts_reference_missing' };
  if (!existsSync(ref)) return { ok: false, ms: 0, segments: [], error: `tts_reference_missing:${ref}` };
  const label = String(opts?.voiceName ?? '').trim() || '这个音色';
  const text = String(opts?.text ?? '').trim() || `你好呀，我是${label}，以后就用这个声音陪你说话啦。`;
  const segs = normalizeSegments([{ emotion: String(opts?.emotion ?? '温柔'), text }], cfg.maxChars);
  if (!segs.length) return { ok: false, ms: 0, segments: [], error: 'empty_text' };
  const promptText = String(opts?.promptText ?? '').trim();
  return await synthesizeDialogue(engine, cfg, segs, {
    timeoutMs: opts?.timeoutMs,
    refOverride: { ref, ...(promptText ? { promptText } : {}) },
  });
}

