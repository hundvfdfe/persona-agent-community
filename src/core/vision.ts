/**
 * 视觉能力（不写死模型）：
 *  1. 先探测**当前主模型**能不能读图 —— 真发一张小图过去，看它答不答得出来（不是按模型名字猜）；
 *  2. 能读 → 图片直接交给主模型看；
 *  3. 不能读 → 用控制台单独配的 vision provider（本地 VL 或在线多模态）出描述，再注入主对话；
 *  4. 都没有 → 明确说“看不了”，不编造。
 *
 * 视频：本机没有 ffmpeg 时**不假装能抽帧**，如实返回 unsupported。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface VisionCfg {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  maxTokens: number;
}

export interface ProbeResult {
  /** supported / unsupported / unknown（探测失败或未声明） */
  state: 'supported' | 'unsupported' | 'unknown';
  detail: string;
  /** 探测依据：real-request / manual / not-configured */
  by: string;
  at: number;
}

/** 最小的 1x1 红色 PNG（data URL），用来做“你到底能不能读图”的真实探测 */
export const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function chatUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '') + '/chat/completions';
}

/** 从服务端返回体里抠一句人话原因（LM Studio 是 `{error:{message}}`，OpenAI 是 `{error:"..."}`） */
function errText(j: unknown): string {
  if (!j || typeof j !== 'object') return '';
  const o = j as Record<string, any>;
  const cands = [o['error']?.message, o['error'], o['message'], o['detail']];
  for (const c of cands) {
    const s = typeof c === 'string' ? c : c && typeof c === 'object' ? JSON.stringify(c) : '';
    if (s) return s.replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  return '';
}

/** 真实探测：把一张图塞进消息，看端点是否接受并返回文字 */
async function probeMainVisionOnce(cfg: VisionCfg, cacheFile?: string): Promise<ProbeResult> {
  if (!cfg.baseUrl || !cfg.model) {
    return { state: 'unknown', detail: '主模型还没配（baseUrl/model 为空）', by: 'not-configured', at: Date.now() };
  }
  if (cacheFile && existsSync(cacheFile)) {
    try {
      const j = JSON.parse(await readFile(cacheFile, 'utf8')) as ProbeResult & { key?: string };
      if (j.key === cfg.baseUrl + '|' + cfg.model && Date.now() - j.at < 10 * 60_000) return j;
    } catch {
      /* 缓存坏了就重探 */
    }
  }
  const body = {
    model: cfg.model,
    max_tokens: 16,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这张纯色图是什么颜色？只回一个词：红 / 绿 / 蓝。' },
          { type: 'image_url', image_url: { url: TINY_PNG } },
        ],
      },
    ],
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.min(cfg.timeoutMs, 20000));
  let result: ProbeResult;
  try {
    const r = await fetch(chatUrl(cfg.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {}) },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const text = await r.text();
    if (r.ok) {
      // 光有 200 不算“能读图”：真能读图就必须答出已知答案（红色）
      const answer = (() => {
        try {
          const j = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
          return j.choices?.[0]?.message?.content ?? '';
        } catch {
          return '';
        }
      })();
      if (/红/.test(answer)) {
        result = { state: 'supported', detail: '主模型原生读图可用（真实请求提到了图里的红色，答对）', by: 'real-request', at: Date.now() };
      } else {
        result = {
          state: 'unsupported',
          detail: `端点接受了图片但答不对内容（回答：${answer.slice(0, 30) || '空'}）——它其实看不见图`,
          by: 'real-request',
          at: Date.now(),
        };
      }
    } else if (/image|vision|multimodal|content.*array|unsupported/i.test(text) || r.status === 400) {
      result = { state: 'unsupported', detail: `主模型不吃图片输入（HTTP ${r.status}：${text.slice(0, 80)}）`, by: 'real-request', at: Date.now() };
    } else {
      result = { state: 'unknown', detail: `探测请求失败：HTTP ${r.status}`, by: 'real-request', at: Date.now() };
    }
  } catch (e) {
    result = { state: 'unknown', detail: `探测请求异常：${e instanceof Error ? e.message : String(e)}（可能是超时/断网）`, by: 'real-request', at: Date.now() };
  } finally {
    clearTimeout(timer);
  }
  if (cacheFile) {
    try {
      await mkdir(join(cacheFile, '..'), { recursive: true });
      await writeFile(cacheFile, JSON.stringify({ ...result, key: cfg.baseUrl + '|' + cfg.model }), 'utf8');
    } catch {
      /* 缓存失败不影响结果 */
    }
  }
  return result;
}

/** 探测主模型视觉：三次采样、两次一致才判定，避免单次卡顿/空回复误判。 */
export async function probeMainVision(cfg: VisionCfg, cacheFile?: string): Promise<ProbeResult> {
  const votes: ProbeResult[] = [];
  for (let i = 0; i < 3; i++) votes.push(await probeMainVisionOnce(cfg, undefined));
  const supported = votes.filter((v) => v.state === 'supported').length;
  const unsupported = votes.filter((v) => v.state === 'unsupported').length;
  let result: ProbeResult;
  if (supported >= 2) result = { ...votes.find((v) => v.state === 'supported')!, detail: '三次探测两次成功：' + votes.find((v) => v.state === 'supported')!.detail };
  else if (unsupported >= 2) result = { ...votes.find((v) => v.state === 'unsupported')!, detail: '三次探测两次明确不支持：' + votes.find((v) => v.state === 'unsupported')!.detail };
  else result = { state: 'unknown', detail: '三次探测结果不一致，保留未知，不贸然启用/禁用副视觉模型', by: 'real-request', at: Date.now() };
  if (cacheFile) {
    try { const { mkdir, writeFile } = await import('node:fs/promises'); const { join } = await import('node:path'); await mkdir(join(cacheFile, '..'), { recursive: true }); await writeFile(cacheFile, JSON.stringify({ ...result, key: cfg.baseUrl + '|' + cfg.model }), 'utf8'); } catch { /* ignore */ }
  }
  return result;
}

/** 用给定模型看一张图，输出一段描述（主模型能读图时就用主模型，不再调第二个） */
export async function describeImage(
  cfg: VisionCfg,
  imageDataUrl: string,
  prompt = '用两三句话描述这张图的内容：画面里有什么、在做什么、有没有文字。不要编造看不清的细节。',
): Promise<{ ok: boolean; text: string; error?: string }> {
  if (!cfg.baseUrl || !cfg.model) return { ok: false, text: '', error: 'vision_not_configured' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), cfg.timeoutMs);
  try {
    const r = await fetch(chatUrl(cfg.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {}) },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: Math.max(600, cfg.maxTokens),
        temperature: 0.3,
        // 本机 27B 是思考模型：不关思考会把 token 全烧在“思考过程”里，最终描述为空。
        // 只对 localhost 端点加这个 Qwen 模板参数，外部 OpenAI 兼容端点不乱塞未知字段。
        ...(/^(?:http:\/\/)?(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(cfg.baseUrl)) ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
      }),
      signal: ac.signal,
    });
    const j = (await r.json().catch(() => null)) as
      | { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>; error?: unknown; message?: unknown }
      | null;
    const msg = j?.choices?.[0]?.message;
    // 本机 27B 是思考模型：有时 content 空、只有 reasoning_content，直接判空会误报 http_200。
    // 但如果只有思考、没有最终描述，绝不能把「思考过程」当画面内容塞进对话（那会污染她的回复）。
    const rawContent = String(msg?.content ?? '').trim();
    const rawReason = String(msg?.reasoning_content ?? '').trim();
    const clean = (s: string): string => String(s ?? '')
      .replace(/^\s*(?:思考过程|Thinking Process)[:：][\s\S]*?(?=\n\s*(?:最终描述|最终答案|答案|描述|画面里|这张图|图中)[:：]?\s*)/i, '')
      .replace(/^\s*(?:最终描述|最终答案|答案|描述)[:：]\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const text = clean(rawContent) || clean(rawReason);
    if (!r.ok || !text || /^\s*(?:思考过程|Thinking Process)/i.test(text)) {
      // 2026-11-21：以前只回 `http_400`，日志里看不出是上下文爆了还是模型名不对，
      // 排障只能靠猜。这里把服务端给的那句原因带出来（截 140 字，够定位就够）。
      const why = errText(j) || '';
      const kb = Math.round(String(imageDataUrl ?? '').length / 1024);
      return { ok: false, text: '', error: `http_${r.status}${why ? `:${why}` : ''}(img=${kb}KB${text ? ',reasoning_only' : ''})` };
    }
    return { ok: true, text };
  } catch (e) {
    return { ok: false, text: '', error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** 下载平台图片 → data URL（只在本轮内存里用，不落盘） */
export async function fetchImageAsDataUrl(url: string, maxBytes = 8 * 1024 * 1024, headers: Record<string, string> = {}): Promise<{ ok: boolean; dataUrl?: string; error?: string; bytes?: number }> {
  if (!url) return { ok: false, error: 'empty_url' };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    const r = await fetch(url, {
      signal: ac.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...headers,
      },
    });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, error: `http_${r.status}` };
    const ct = r.headers.get('content-type') ?? 'image/jpeg';
    if (!ct.startsWith('image/')) return { ok: false, error: 'not_image:' + ct };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) return { ok: false, error: 'too_large', bytes: buf.length };
    return { ok: true, dataUrl: `data:${ct};base64,${buf.toString('base64')}`, bytes: buf.length };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 本机是否能抽视频帧（没有 ffmpeg 就如实说不行） */
export async function videoFramesSupported(): Promise<{ ok: boolean; detail: string }> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) resolve({ ok: false, detail: '本机没有 ffmpeg，视频抽帧不可用（不假装能看视频）' });
      else resolve({ ok: true, detail: String(out).split('\n')[0]?.slice(0, 80) ?? 'ffmpeg ok' });
    });
  });
}

/**
 * 把图片数据缩到长边 maxDim 再送视觉模型。
 * 27B 在 8192 ctx 下，原始收藏表情包 base64 太大会直接 400（上下文爆掉）；
 * 缩到 512 长边足够认出「画面是什么、什么情绪」。
 */
export async function shrinkImageDataUrl(dataUrl: string, maxDim = 512): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  try {
    const m = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(String(dataUrl ?? ''));
    if (!m) return { ok: false, error: 'bad_data_url' };
    const { execFile } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { readFile, writeFile, unlink } = await import('node:fs/promises');
    const ext = m[1] === 'jpeg' || m[1] === 'jpg' ? 'jpg' : m[1].replace(/[^a-z0-9]/gi, '') || 'img';
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const src = join(tmpdir(), `persona-vis-shrink-${stamp}.${ext}`);
    const out = join(tmpdir(), `persona-vis-shrink-${stamp}.jpg`);
    await writeFile(src, Buffer.from(m[2], 'base64'));
    const okRun = await new Promise<boolean>((res) => {
      execFile('ffmpeg', ['-y', '-i', src, '-vf', `scale='min(${maxDim},iw)':-2`, '-q:v', '4', out], { windowsHide: true, timeout: 20000 }, (err) => res(!err));
    });
    if (!okRun) { await unlink(src).catch(() => undefined); return { ok: false, error: 'ffmpeg_scale_failed' }; }
    const buf = await readFile(out);
    await unlink(src).catch(() => undefined);
    await unlink(out).catch(() => undefined);
    if (buf.length > 400 * 1024) return { ok: false, error: 'still_too_large' };
    return { ok: true, dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
