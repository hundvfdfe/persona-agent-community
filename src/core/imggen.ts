/**
 * 外部生图后端（不走 ComfyUI 的电脑用）。
 *
 * 分发包里很多人根本没有 ComfyUI，但可能有：
 *  - Stable Diffusion WebUI（Automatic1111 / Forge / SD.Next 一类）：自带 /sdapi/v1/txt2img；
 *  - 任意 OpenAI 兼容的生图接口（官方 images/generations、各种中转站、本地 vLLM/SD 服务）。
 *
 * 这两种都只需要「一个地址 + 一个模型名」，所以做成可填字段，不用改代码：
 *  - `image.backend` = a1111 / openai / comfy / off
 *  - `image.endpoint` = 例如 http://127.0.0.1:7860（A1111 根地址）或 https://api.openai.com/v1
 *  - `image.model`    = 例如 sd_xl_base_1.0.safetensors / dall-e-3 / flux-schnell
 *  - `image.apiKey`   = 需要鉴权时填（OpenAI 一类必填）
 *
 * 产物落在和 ComfyUI 同一个媒体目录（media_library/comfy），图库/聊天/审计的下游代码不用改。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { COMFY_MEDIA_DIR, rootOf } from './comfy.ts';

export type ImageBackend = 'comfy' | 'a1111' | 'openai' | 'off';

export interface ExtImageOpts {
  prompt: string;
  negative?: string;
  mode: 'text2img' | 'img2img' | 'video';
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  /** img2img 的源图（A1111 用 base64，OpenAI images/edits 不支持时忽略） */
  imagePath?: string;
}

export interface ExtImageResult {
  ok: boolean;
  files: string[];
  ms: number;
  reason?: string;
  backend?: ImageBackend;
  warnings?: string[];
  meta?: Record<string, unknown>;
}

interface BackendCfg {
  backend: ImageBackend;
  endpoint: string;
  model: string;
  apiKey: string;
}

function cfgOf(values: Record<string, unknown>): BackendCfg {
  const raw = String(values['image.backend'] ?? 'comfy').trim().toLowerCase();
  const backend: ImageBackend = raw === 'a1111' || raw === 'openai' || raw === 'off' ? raw : 'comfy';
  const endpoint = String(values['image.endpoint'] ?? '').trim().replace(/\/+$/, '');
  const model = String(values['image.model'] ?? '').trim();
  const apiKey = String(values['image.apiKey'] ?? '').trim();
  return { backend, endpoint, model, apiKey };
}

/** 把长边/比例压到后端能接受的尺寸（8 的倍数；A1111 的最小可用值是 64）。 */
function sizeFor(width?: number, height?: number): { w: number; h: number } {
  const snap = (n: number, min: number) => Math.max(min, Math.round(n / 8) * 8);
  const w = snap(Number(width) || 768, 64);
  const h = snap(Number(height) || 1024, 64);
  return { w: Math.min(2048, w), h: Math.min(2048, h) };
}

/** DALL·E 3 只认三个固定尺寸，其余 OpenAI 兼容服务一般只认正方形。 */
function openAiSize(w: number, h: number): string {
  if (w > h * 1.2) return '1792x1024';
  if (h > w * 1.2) return '1024x1792';
  return '1024x1024';
}

function b64ToBuf(b64: string): Buffer {
  const clean = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
  return Buffer.from(clean, 'base64');
}

async function toBytes(v: unknown): Promise<Buffer | null> {
  if (typeof v !== 'string' || !v) return null;
  if (/^https?:\/\//i.test(v)) {
    const r = await fetch(v, { signal: AbortSignal.timeout(120_000) }).catch(() => null);
    if (!r || !r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  }
  try {
    return b64ToBuf(v);
  } catch {
    return null;
  }
}

async function callA1111(url: string, cfg: BackendCfg, opts: ExtImageOpts): Promise<ExtImageResult> {
  const { w, h } = sizeFor(opts.width, opts.height);
  const body: Record<string, unknown> = {
    prompt: opts.prompt,
    negative_prompt: opts.negative ?? '',
    width: w,
    height: h,
    steps: Math.max(1, Math.round(Number(opts.steps) || 28)),
    cfg_scale: Number(opts.cfg) || 6,
    sampler_name: 'DPM++ 2M Karras',
    seed: Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : -1,
    batch_size: 1,
    n_iter: 1,
  };
  if (cfg.model) body['override_settings'] = { sd_model_checkpoint: cfg.model };
  const r = await fetch(`${url}/sdapi/v1/txt2img`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  }).catch((e: unknown) => ({ ok: false, status: 0, text: async () => String(e) }) as unknown as Response);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    return { ok: false, files: [], ms: 0, reason: `a1111_http_${r.status}: ${String(detail).slice(0, 200)}`, backend: 'a1111' };
  }
  const data = (await r.json().catch(() => ({}))) as { images?: unknown };
  const images = Array.isArray(data.images) ? data.images : [];
  const files: string[] = [];
  return { ok: images.length > 0, files, ms: 0, backend: 'a1111', meta: { width: w, height: h, raw: images } } as ExtImageResult;
}

async function callOpenAi(url: string, cfg: BackendCfg, opts: ExtImageOpts): Promise<ExtImageResult> {
  if (!cfg.model) return { ok: false, files: [], ms: 0, reason: 'image_model_missing', backend: 'openai' };
  if (!cfg.apiKey) return { ok: false, files: [], ms: 0, reason: 'image_api_key_missing', backend: 'openai' };
  const { w, h } = sizeFor(opts.width, opts.height);
  const body = {
    model: cfg.model,
    prompt: opts.prompt,
    n: 1,
    size: openAiSize(w, h),
    response_format: 'b64_json',
  };
  const r = await fetch(`${url}/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  }).catch((e: unknown) => ({ ok: false, status: 0, text: async () => String(e) }) as unknown as Response);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    return { ok: false, files: [], ms: 0, reason: `image_api_http_${r.status}: ${String(detail).slice(0, 200)}`, backend: 'openai' };
  }
  const data = (await r.json().catch(() => ({}))) as { data?: Array<{ b64_json?: string; url?: string }> };
  const items = Array.isArray(data.data) ? data.data : [];
  return { ok: items.length > 0, files: [], ms: 0, backend: 'openai', meta: { items } };
}

/**
 * 用外部后端生成一张图。返回和 GenerateOpts/GenerateResult 对齐的最小结构：
 * 成功时 files 里是已经落盘的绝对路径。
 */
export async function generateExternalImage(
  engine: unknown,
  opts: ExtImageOpts,
  values: Record<string, unknown>,
  secrets: Record<string, unknown> = {},
): Promise<ExtImageResult> {
  const t0 = Date.now();
  const cfg = cfgOf({ ...values, ...secrets });
  if (opts.mode === 'video') {
    return { ok: false, files: [], ms: 0, reason: 'external_backend_no_video', backend: cfg.backend };
  }
  if (!cfg.endpoint) {
    return { ok: false, files: [], ms: 0, reason: 'image_endpoint_missing', backend: cfg.backend };
  }
  const url = cfg.endpoint.replace(/\/+$/, '');

  let raw: ExtImageResult;
  let buffers: Buffer[] = [];
  if (cfg.backend === 'a1111') {
    raw = await callA1111(url, cfg, opts);
    const imgs = (raw.meta?.['raw'] as unknown[]) ?? [];
    for (const img of imgs.slice(0, 1)) {
      const buf = await toBytes(img);
      if (buf) buffers.push(buf);
    }
  } else {
    raw = await callOpenAi(url, cfg, opts);
    const items = (raw.meta?.['items'] as Array<{ b64_json?: string; url?: string }>) ?? [];
    for (const it of items.slice(0, 1)) {
      const buf = await toBytes(it.b64_json ?? it.url);
      if (buf) buffers.push(buf);
    }
  }
  if (!raw.ok || !buffers.length) {
    return { ok: false, files: [], ms: Date.now() - t0, reason: raw.reason ?? 'image_backend_empty', backend: cfg.backend };
  }

  const dir = join(rootOf(engine as never), COMFY_MEDIA_DIR);
  await mkdir(dir, { recursive: true });
  const id = randomUUID().slice(0, 8);
  const files: string[] = [];
  for (let i = 0; i < buffers.length; i++) {
    const dest = join(dir, `${id}-ext-${i}.png`);
    await writeFile(dest, buffers[i] as Buffer);
    files.push(dest);
  }
  return {
    ok: true,
    files,
    ms: Date.now() - t0,
    backend: cfg.backend,
    meta: { backend: cfg.backend, model: cfg.model, prompt: opts.prompt },
  };
}
