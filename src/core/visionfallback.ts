/**
 * 视觉降级链（2026-11-20 新增）：主模型能读图就直接用；读不出来（探测失败/请求 400/空返回）
 * 再换一个本地小视觉模型（默认 `qwen2.5-vl-7b-instruct`）重新识别。
 *
 * 为什么需要它：
 *  - 用户的主模型（27B 文本/多模态混合）**本身有视觉能力，但不稳定**——同一张图有时能描述、有时 400；
 *  - 只靠 `probeMainVision` 的缓存判定会把它永久判死（探测一次失败，后面全走"规则标签"）；
 *  - 本机显存只能同时装一个模型（27B 和 7B 同时驻留会 OOM），所以切 7B 前必须先卸主模型，识别完再恢复。
 *
 * 边界（很重要）：
 *  - 只有主模型**真的失败**才动 7B，成功就完全不碰（用户口径："7B 不一定非得启动"）；
 *  - 冷却期内不再反复装卸（默认 5 分钟），避免每次发图都触发一次 20–60 秒的模型切换；
 *  - 所有失败都**不阻断**业务流程：调用方拿到 `ok:false` 后照旧走规则标签/降级放行；
 *  - 纯函数式入口，不依赖 Engine 类型（用结构化接口，避免和 pipeline 循环引用）。
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './store.ts';

export type VisionVia = 'main' | 'fallback' | 'none';

export interface VisionOutcome {
  ok: boolean;
  text: string;
  via: VisionVia;
  /** 人话排障：主模型为什么失败、有没有切、切换是否成功 */
  detail: string;
}

export interface VisionEngineLike {
  settings: {
    load(): Promise<{ values: Record<string, unknown>; secrets: Record<string, string> }>;
  };
  store: {
    memoryRoot: string;
    audit?(evt: Record<string, unknown>): Promise<unknown>;
  };
}

const DEFAULT_PROMPT = '用两三句话描述这张图的内容：画面里有什么、在做什么、有没有文字。不要编造看不清的细节。';
const LMS_LOCAL_RE = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i;

interface FallbackState {
  lastSwapAt?: number;
  lastOkAt?: number;
  lastFailAt?: number;
  lastDetail?: string;
}

function statePath(memoryRoot: string): string {
  return join(memoryRoot, 'runtime', 'vision-fallback.json');
}

function isLocal(url: string): boolean {
  return LMS_LOCAL_RE.test(String(url ?? '').trim());
}

function keyFor(secrets: Record<string, string> | undefined, id: string, fallbackKey = ''): string {
  let apiKey = String(secrets?.['provider.apiKey'] ?? '');
  try {
    const map = JSON.parse(String(secrets?.['providers.keys'] ?? '{}')) as Record<string, string>;
    apiKey = map[id] || apiKey;
  } catch {
    /* 用默认 key */
  }
  return apiKey || fallbackKey;
}

/**
 * 显式用"小上下文"把降级模型装进显存。
 *
 * 为什么不能靠 JIT：LM Studio 走 API 即时加载时用的上下文默认值偏大（这台机器上默认值直接
 * `Failed to initialize the context: failed to allocate buffer for kv cache`），必须自己指定
 * `--context-length`（真实实测 4096 + 1 并行 = 8.8 GiB，能装进 16G 卡）。
 * `--ttl` 保证用完自动卸载，不长期占着显存（用户口径："7B 不一定非得启动"）。
 */
async function ensureLoaded(fbModel: string, fbBase: string, v: Record<string, unknown>, note: string): Promise<string> {
  if (!isLocal(fbBase)) return note;
  // 测试/无 lms 的环境可以显式跳过（真实运行不设这个变量）
  if (process.env.PERSONA_VISION_NO_LMS === '1') return `${note}lms_skipped(env)`;
  try {
    const { runLms } = await import('./comfy.ts');
    const ps = await runLms(['ps'], 20_000);
    if (ps.ok && ps.out.includes(fbModel)) return `${note}already_loaded`;
    const ctx = Math.max(1024, Math.min(32768, Number(v['vision.fallback.contextLength'] ?? 4096) || 4096));
    const parallel = Math.max(1, Math.min(4, Number(v['vision.fallback.parallel'] ?? 1) || 1));
    const ttlSec = Math.max(120, Math.round(Math.max(1, Number(v['vision.fallback.cooldownMin'] ?? 5)) * 120));
    const l = await runLms(
      ['load', fbModel, '--context-length', String(ctx), '--parallel', String(parallel), '--gpu', 'max', '--ttl', String(ttlSec)],
      150_000,
    );
    return `${note}load=${l.ok ? 'ok' : 'fail'}(${l.ok ? `${ctx}ctx/${parallel}p` : l.out.slice(0, 140)})`;
  } catch (e) {
    return `${note}load_error(${e instanceof Error ? e.message : String(e)})`;
  }
}

/**
 * 先主模型、失败再本地小模型。返回 `via` 说明到底是谁读的图。
 * `opts.allowFallback=false` 时只试主模型（审核类场景想严格一点时可以关）。
 */
export async function describeImageSmart(
  engine: VisionEngineLike,
  dataUrl: string,
  prompt = DEFAULT_PROMPT,
  opts: { allowFallback?: boolean; now?: number } = {},
): Promise<VisionOutcome> {
  const now = Number(opts.now ?? Date.now());
  const memoryRoot = engine.store.memoryRoot;
  let cfg: { values: Record<string, unknown>; secrets: Record<string, string> };
  try {
    cfg = await engine.settings.load();
  } catch {
    return { ok: false, text: '', via: 'none', detail: 'settings_unavailable' };
  }
  const v = cfg.values ?? {};
  if (v['vision.enabled'] === false) return { ok: false, text: '', via: 'none', detail: 'vision_disabled' };

  const { describeImage, probeMainVision, shrinkImageDataUrl } = await import('./vision.ts');
  const { activeProvider } = await import('./settings.ts');
  const act = activeProvider(v);
  const mainKey = keyFor(cfg.secrets, act.id);

  // ⓪ 先缩图：原图 base64 动辄 3–6MB，27B 的 8192 ctx 和 7B 的 4096 ctx 都会被它撑爆，
  // 表现就是 `http_400`（2026-11-21 审计里连续两次栽在这）。缩到长边 1024 足够认出画面内容。
  let sendImg = dataUrl;
  const origKb = Math.round(String(dataUrl ?? '').length / 1024);
  try {
    const sh = await shrinkImageDataUrl(dataUrl, 1024);
    if (sh.ok && sh.dataUrl && sh.dataUrl.length < String(dataUrl).length) sendImg = sh.dataUrl;
  } catch {
    /* 缩不了就用原图赌一次 */
  }

  // ① 主模型直试：不先看 probe 缓存。用户说它"有时能读有时不能"，直接试一次比缓存判定准。
  let mainError = '';
  if (act.baseUrl && act.model) {
    const r = await describeImage({ baseUrl: act.baseUrl, model: act.model, apiKey: mainKey || undefined, timeoutMs: 30_000, maxTokens: 400 }, sendImg, prompt);
    if (r.ok && r.text) return { ok: true, text: r.text, via: 'main', detail: '主模型识别成功' };
    mainError = r.error || 'empty';
  } else {
    mainError = 'main_not_configured';
  }

  // ② 降级判定
  const fallbackOn = opts.allowFallback !== false && v['vision.fallback.enabled'] !== false;
  const fbModel = String(v['vision.fallback.model'] ?? '').trim();
  if (!fallbackOn || !fbModel) {
    return { ok: false, text: '', via: 'none', detail: `main_failed(${mainError})；fallback_off` };
  }
  const fbBase = String(v['vision.fallback.baseUrl'] ?? '').trim() || act.baseUrl;
  if (!fbBase) return { ok: false, text: '', via: 'none', detail: `main_failed(${mainError})；fallback_no_base` };
  const fbKey = String(cfg.secrets['vision.fallback.apiKey'] ?? '') || (isLocal(fbBase) ? mainKey : '');
  const fbCfg = { baseUrl: fbBase, model: fbModel, apiKey: fbKey || undefined, timeoutMs: 90_000, maxTokens: 500 };

  const state = await readJsonSafe<FallbackState | null>(statePath(memoryRoot), () => null).then((r) => r.data ?? {});
  const cooldownMin = Math.max(1, Number(v['vision.fallback.cooldownMin'] ?? 5));
  const cooling = Number(state.lastSwapAt ?? 0) > 0 && now - Number(state.lastSwapAt ?? 0) < cooldownMin * 60_000;

  // ③ 冷却期内不再装卸：模型可能已被 TTL 卸掉 → 先用小上下文确保在显存里，再直接识别
  if (cooling) {
    const note = await ensureLoaded(fbModel, fbBase, v, 'cooldown:');
    const r = await describeImage(fbCfg, sendImg, prompt).catch((e) => ({ ok: false, text: '', error: String(e) }));
    if (r.ok && r.text) return { ok: true, text: r.text, via: 'fallback', detail: `主模型失败(${mainError})→冷却期内直用 ${fbModel}；${note}` };
    return { ok: false, text: '', via: 'none', detail: `main_failed(${mainError})；fallback_cooldown(${fbModel}:${(r as { error?: string }).error ?? 'empty'}；${note})` };
  }

  // ④ 需要真正换模型：先卸主模型腾显存（仅本机 LM Studio + 两个端点都是本机时），再按小上下文装 7B
  let swapNote = '';
  const autoUnload = v['vision.fallback.autoUnload'] !== false;
  if (autoUnload && isLocal(act.baseUrl) && isLocal(fbBase)) {
    try {
      const { mainModelInfo, unloadMainModel } = await import('./comfy.ts');
      const u = await unloadMainModel(await mainModelInfo(v));
      swapNote = `unload=${u.ok ? 'ok' : 'fail'}(${u.detail})`;
    } catch (e) {
      swapNote = `unload_error(${e instanceof Error ? e.message : String(e)})`;
    }
  }
  swapNote = await ensureLoaded(fbModel, fbBase, v, swapNote ? `${swapNote}；` : '');
  swapNote = `${swapNote}img=${origKb}KB→${Math.round(String(sendImg).length / 1024)}KB`;

  // ⑤ 探测 + 识别（探测结果按模型名缓存，避免每次重试都打一次 tiny png）
  let fbError = '';
  let text = '';
  try {
    const probe = await probeMainVision(fbCfg, join(memoryRoot, 'runtime', 'vision-probe-fallback.json'));
    if (probe.state === 'supported') {
      const r = await describeImage(fbCfg, sendImg, prompt);
      if (r.ok && r.text) text = r.text;
      else fbError = r.error || 'empty';
    } else {
      fbError = `probe_${probe.state}`;
    }
  } catch (e) {
    fbError = e instanceof Error ? e.message : String(e);
  }

  // ⑥ 恢复主模型：后台跑，不阻塞这次业务。注意 16G 卡装不下两个模型，必须先把 7B 卸掉再装主模型。
  // 2026-11-21：默认不再自动装回（comfy.reloadMainModel=false），看图完就把显存留空，下次聊天按需装。
  if (swapNote) {
    void (async () => {
      try {
        const { runLms, mainModelInfo, reloadMainModel } = await import('./comfy.ts');
        if (isLocal(fbBase)) await runLms(['unload', fbModel], 60_000);
        if (v['comfy.reloadMainModel'] === true) await reloadMainModel(await mainModelInfo(v));
      } catch {
        /* 恢复失败只影响下次首字延迟，不影响正确性 */
      }
    })();
  }

  const base: FallbackState = { ...state, lastSwapAt: now };
  if (text) {
    await writeJsonAtomic(statePath(memoryRoot), { ...base, lastOkAt: now, lastDetail: `fallback ok：${fbModel}` }, { pretty: true }).catch(() => undefined);
    void engine.store
      .audit?.({ at: now, type: 'config', scope: 'vision', detail: { action: 'fallback_ok', model: fbModel, mainError, swap: swapNote } })
      .catch?.(() => undefined);
    return { ok: true, text, via: 'fallback', detail: `主模型失败(${mainError})→${fbModel} 识别成功${swapNote ? `；${swapNote}` : ''}` };
  }
  mkdirSync(dirname(statePath(memoryRoot)), { recursive: true });
  await writeJsonAtomic(statePath(memoryRoot), { ...base, lastFailAt: now, lastDetail: `fallback fail：${fbError}` }, { pretty: true }).catch(() => undefined);
  void engine.store
    .audit?.({ at: now, type: 'config', scope: 'vision', detail: { action: 'fallback_fail', model: fbModel, mainError, fallbackError: fbError, swap: swapNote } })
    .catch?.(() => undefined);
  return { ok: false, text: '', via: 'none', detail: `main_failed(${mainError})；fallback_failed(${fbError})${swapNote ? `；${swapNote}` : ''}` };
}
