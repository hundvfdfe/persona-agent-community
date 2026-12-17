/**
 * ComfyUI 集成（纯服务端引擎，不含任何 UI / 路由 / 设置字段）。 *
* 职责： *  1. 状态探测（/system_stats）；
 *  2. 工作流解析：UI 格式（nodes/links）→ API 格式扁平化，并抽出摘要；
 *  3. 变量注入（提示词/尺寸/采样/种子/图片路径），不改原始对象。 *  4. 生成编排：权限→选工作流 →注入 →卸载主模型→排队 →轮询 →清显存→恢复主模型→下载产物。 *  5. 权限判定（全局总闸 / 图像视频分开）；owner_only → allowlist）。 *
 * 设置项由 core/settings.ts 定义，本文件只按字符串key 读，不自己加 key。 * 全程不静默：找不到节点、跨档替换、模型没装都写进 warnings / reason。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Engine } from './pipeline.ts';
import { withLmsLoadLock } from './provider.ts';

// ── 常量（测试可引用）────────────────────────────────────────────────────────

/** 画图超时上限（默认值；实际按comfy.timeoutImageMin 覆盖。*/
export const TIMEOUT_IMAGE_MS = 5 * 60 * 1000;
/** 视频超时上限（默认值；实际按comfy.timeoutVideoMin 覆盖。*/
export const TIMEOUT_VIDEO_MS = 20 * 60 * 1000;
/** 工作流保存目录（相对引擎 memoryRoot。*/
export const COMFY_WORKFLOW_DIR = 'data/comfy-workflows';

export const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';

/** 最近一次真实用到的 ComfyUI 地址：LLM 侧要「先放显存」时据此找后端 */
let lastComfyUrl = '';

/**
 * 让 ComfyUI 卸掉模型并释放显存（LLM 加载之前调用）。
 * 队列里还有任务时不强卸，返回 comfy_busy 让调用方稍后再试。
 */
export async function freeComfyMemory(urlHint = ''): Promise<string> {
  const url = String(urlHint || lastComfyUrl || DEFAULT_COMFY_URL).replace(/\/+$/, '');
  try {
    const q = await http(`${url}/queue`, { timeoutMs: 5000 });
    const j = q.json as { queue_running?: unknown[]; queue_pending?: unknown[] } | undefined;
    const running = (j?.queue_running ?? []).length;
    const pending = (j?.queue_pending ?? []).length;
    if (running || pending) return `comfy_busy:${running}/${pending}`;
  } catch {
    return 'comfy_unreachable';
  }
  try {
    await http(`${url}/free`, { method: 'POST', body: { unload_models: true, free_memory: true }, timeoutMs: 20_000 });
    return 'freed';
  } catch (e) {
    return `free_failed:${String((e as Error)?.message ?? e).slice(0, 80)}`;
  }
}
/** 视频产物落盘目录（相对memoryRoot。*/
export const COMFY_MEDIA_DIR = 'media_library/comfy';
/** 默认值文件（相对 memoryRoot）：data/comfy-defaults.json */
export const COMFY_DEFAULTS_FILE = 'data/comfy-defaults.json';

/** 内置默认（第三层。*/
export const BUILTIN_COMFY_DEFAULTS = {
  width: 1024,
  height: 1024,
  steps: 20,
  cfg: 7,
  sampler: 'euler',
  denoise: 0.6,
} as const;

/** 轮询间隔 */
const POLL_MS = 2000;
/** lms 加载主模型的超时 */
const LMS_LOAD_TIMEOUT_MS = 240_000;
/** 单次 HTTP 请求超时 */
const HTTP_TIMEOUT_MS = 30_000;

// ── 类型 ─────────────────────────────────────────────────────────────────────

export interface ApiNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}
export type ApiWorkflow = Record<string, ApiNode>;

/**
 * 节点映射：把「角色→节点 id」固定下来。 * 自动推断只是猜测；保存下来（sidecar）之后就以它为准，不再随推断规则变化而漂移。 */
export interface WorkflowMapping {
  positive?: string;
  negative?: string;
  sampler?: string;
  latent?: string;
  loadImages?: string[];
  video?: string[];
}

export type MappingSource = 'auto' | 'saved';

/** 模型家族：决定「这个工作流需要什么模型」，是自动选工作流的依。*/
export type ModelFamily = 'qwen' | 'minimax' | 'svd' | 'wan' | 'ltxv' | 'sd' | 'other';

export interface DetectedNode {
  id: string;
  class_type: string;
  role: 'positive' | 'negative' | 'sampler' | 'latent' | 'loadImage' | 'video' | 'checkpoint' | 'other';
  preview?: string;
}

export interface WorkflowSummary {
  positive: string;
  negative: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  checkpoint?: string;
  hasLoadImage: boolean;
  videoNodes: string[];
  nodeCount: number;
  // ── 人话摘要 / 节点映射 / 未知节点 ──
  purpose: 'text2img' | 'img2img' | 'video' | 'other';
  hasPositive: boolean;
  hasNegative: boolean;
  loadImageCount: number;
  samplers: number;
  latents: number;
  checkpoints: number;
  unknownNodes: Array<{ id: string; class_type: string }>;
  /** 中文人话摘要（一到两句），未知节点会在里面点。*/
  human: string;
  /** 生效的节点映射（opts.mapping 覆盖后的结果。*/
  mapping: WorkflowMapping;
  /** mapping 来源：auto=自动推断 / saved=用了传入（或 sidecar）的映射 */
  mappingSource: MappingSource;
  detected: DetectedNode[];
  /** 杩欎釜宸ヤ綔娴侀渶瑕佺殑妯″瀷瀹舵棌 */
  modelFamily: ModelFamily;
}

export interface ParseResult {
  ok: boolean;
  error?: string;
  format: 'ui' | 'api';
  api: ApiWorkflow;
  summary: WorkflowSummary;
  /** 解析过程里的非致命问题（跳过的不可转换节点等。*/
  warnings?: string[];
}

export interface ComfyStatus {
  reachable: boolean;
  url: string;
  version?: string;
  device?: { name: string; vramTotalMB: number; vramFreeMB: number };
  error?: string;
}

export interface ComfyTestResult extends ComfyStatus {
  hint: string;
}

export interface PermissionResult {
  allowed: boolean;
  reason: string;
  category?: 'image' | 'video';
}

export interface InjectOpts {
  positive?: string;
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  sampler?: string;
  /** 重绘幅度（图生图。*/
  denoise?: number;
  imagePath?: string;
}

/**
 * injectParams 的返回：**新的** api 工作流本身（原始对象不改），
 * 外加一个不可枚举的 warnings ——`res.warnings` 可读，`JSON.stringify(res)` 不会把它带进 /prompt。 */
export type InjectResult = ApiWorkflow & { warnings: string[] };

export interface GenerateOpts {
  prompt: string;
  negative?: string;
  mode: 'text2img' | 'img2img' | 'video';
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  sampler?: string;
  denoise?: number;
  imagePath?: string;
  /** 身份参考图（角色卡）：视频时与 imagePath 一起给两个参考槽，减少换脸 */
  identityImage?: string;
  workflowName?: string;
  /** 指定模型家族（qwen/minimax/...）；给了就不许跨家族回落 */
  family?: string;
  platform?: string;
  sessionId?: string;
  userId?: string;
  isOwner?: boolean;
  title?: string;
  jobTag?: string;
  /** 视频帧数（mode=video 时写入length。*/
  length?: number;
}

export interface GenerateResult {
  ok: boolean;
  reason?: string;
  files?: string[];
  ms?: number;
  promptId?: string;
  permission?: { allowed: boolean; reason: string };
  swap?: { unloaded?: boolean; reloaded?: boolean; model?: string; detail?: string };
  vram?: { beforeMB?: number; afterMB?: number; freeMB?: number };
  warnings?: string[];
  /** 本次实际生效的节点映。*/
  mapping?: WorkflowMapping;
  /** 映射来源：saved=用了 sidecar/传入的映射，auto=按规则自动推。*/
  mappingSource?: MappingSource;
  // ── 出图的可追溯参数（UI/审计/AI 回话都用得上）──
  family?: ModelFamily;
  workflowName?: string;
  purpose?: WorkflowSummary['purpose'];
  prompt?: string;
  negative?: string;
  seed?: number;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  denoise?: number;
  /** 并入图库后的素材 id（autoSaveToGallery=false 或入库失败时。undefined。*/
  galleryId?: string;
  galleryIds?: string[];
  /** 每张产物的.meta.json 路径 */
  metaFiles?: string[];
  meta?: Record<string, unknown>;
}

/** 三层默认值（engine 设置 > data/comfy-defaults.json > 内置。*/
export interface ComfyDefaults {
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  denoise: number;
}

export type DefaultsSource = 'settings' | 'file' | 'builtin';

export interface ResolvedDefaults {
  defaults: ComfyDefaults;
  /** 每个字段最终取自哪一。*/
  sources: Record<keyof ComfyDefaults, DefaultsSource>;
}

/** 工作流选择器 */
export interface PickWorkflowOpts {
  mode: 'text2img' | 'img2img' | 'video';
  family?: string;
  /** 这次没有可用的输入图（没上传形象图也没传源图）：优先挑不需要 LoadImage 的模板 */
  imageFree?: boolean;
}

export interface PickWorkflowResult {
  ok: boolean;
  name?: string;
  family?: ModelFamily;
  source?: 'saved' | 'builtin' | 'fallback';
  reason?: string;
  /** 参与本次选择的候选数（诊断用。*/
  candidates?: number;
}

/** 家族可用性（供AI 选型 / 供UI 显示。*/
export interface FamilyAvailability {
  family: ModelFamily;
  text2img: boolean;
  img2img: boolean;
  video: boolean;
  instances: number;
}

export interface WorkflowAvailability {
  families: FamilyAvailability[];
  checkpointFamilies: string[];
}

/** 能喂给引擎的最小形状（也接受{ memoryRoot } / 路径字符串） */
export type EngineLike = Pick<Engine, 'store' | 'settings'>;
type RootLike = EngineLike | { memoryRoot: string } | string;

// ── 路径与取值小工具 ─────────────────────────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
/** 包根目录：src/core →../..，lib/core →../..（两处一致） */
const PKG_ROOT = resolve(HERE, '..', '..');

/** 内置模板路径（assets/comfy/<name>.json。*/
export function comfyAssetPath(name: string): string {
  return join(PKG_ROOT, 'src', 'assets', 'comfy', name);
}

/** 记忆根目录：兼容 Engine / {memoryRoot} / 字符。*/
export function rootOf(x: RootLike | undefined | null): string {
  if (typeof x === 'string') return x;
  if (!x) return '';
  const anyX = x as Record<string, unknown>;
  const store = anyX['store'] as Record<string, unknown> | undefined;
  if (store && typeof store['memoryRoot'] === 'string') return store['memoryRoot'];
  if (typeof anyX['memoryRoot'] === 'string') return anyX['memoryRoot'];
  return '';
}

/** 工作流目录（绝对。*/
export function comfyWorkflowDir(root: RootLike | undefined | null): string {
  return join(rootOf(root), COMFY_WORKFLOW_DIR);
}

function baseUrlOf(values: Record<string, unknown>): string {
  const raw = String(values['comfy.url'] ?? '').trim() || DEFAULT_COMFY_URL;
  return raw.replace(/\/+$/, '');
}

function timeoutFor(values: Record<string, unknown>, category: 'image' | 'video'): number {
  const key = category === 'video' ? 'comfy.timeoutVideoMin' : 'comfy.timeoutImageMin';
  const fallback = category === 'video' ? TIMEOUT_VIDEO_MS : TIMEOUT_IMAGE_MS;
  const n = Number(values[key]);
  // 0 = 不设上限：画图/视频必须等 ComfyUI 自己返回成功或失败。
  if (Number.isFinite(n) && n === 0) return 0;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n * 60 * 1000);
}

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function slugify(name: string): string {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

interface HttpResult {
  status: number;
  text: string;
  json?: unknown;
}

async function http(url: string, init?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<HttpResult> {
  const timeoutMs = init?.timeoutMs ?? HTTP_TIMEOUT_MS;
  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

async function httpBytes(url: string, timeoutMs = 120_000): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`http_${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** object_info 缓存（同一 ComfyUI 实例 20s 内不重复拉全量） */
const objectInfoCache = new Map<string, { at: number; promise: Promise<Record<string, unknown>> }>();

async function objectInfoAll(url: string): Promise<Record<string, unknown>> {
  const hit = objectInfoCache.get(url);
  if (hit && Date.now() - hit.at < 20_000) return hit.promise;
  const promise = http(`${url}/object_info`, { timeoutMs: 60_000 }).then((r) => {
    if (r.status !== 200 || !r.json) throw new Error(`object_info_http_${r.status}`);
    return r.json as Record<string, unknown>;
  });
  objectInfoCache.set(url, { at: Date.now(), promise });
  try {
    return await promise;
  } catch (e) {
    objectInfoCache.delete(url);
    throw e;
  }
}

/**
 * 某节点某输入的可选值列表（COMBO）；节点/输入不存在返回空数组。 * 网络层错。*向上。*，让调用方区分「连不上 ComfyUI」与「本机真没这个模型」。 */
async function comboOptions(url: string, cls: string, input: string): Promise<string[]> {
  const all = await objectInfoAll(url);
  const node = all[cls] as Record<string, unknown> | undefined;
  if (!node) return [];
  const ins = (node['input'] ?? {}) as Record<string, unknown>;
  for (const bucket of ['required', 'optional']) {
    const b = (ins[bucket] ?? {}) as Record<string, unknown>;
    const spec = b[input];
    if (!Array.isArray(spec)) continue;
    const first = spec[0];
    if (Array.isArray(first)) return first.filter((x): x is string => typeof x === 'string');
  }
  return [];
}

// ── 1/2. 状态探测────────────────────────────────────────────────────────────

export async function comfyStatus(values: Record<string, unknown>, opts: { autoStart?: boolean } = {}): Promise<ComfyStatus> {
  const url = baseUrlOf(values);
  // ComfyUI 被意外关掉时自己拉起来（关掉后应用要能拉起来，不能整条链断）
  if (opts.autoStart !== false && values['comfy.autoStart'] !== false) {
    try {
      const { ensureComfy } = await import('./services.ts');
      const up = await ensureComfy(values);
      if (!up.ok && !up.started) {
        /* 拉不起来就继续走原探测，让调用方看到真实错误 */
      }
    } catch { /* 自动拉起失败不影响探。*/ }
  }
  try {
    const r = await http(`${url}/system_stats`, { timeoutMs: 8000 });
    if (r.status !== 200) return { reachable: false, url, error: `http_${r.status}` };
    const j = (r.json ?? {}) as Record<string, any>;
    const sys = (j['system'] ?? {}) as Record<string, unknown>;
    const devs = Array.isArray(j['devices']) ? (j['devices'] as Array<Record<string, unknown>>) : [];
    const d0 = devs[0];
    const out: ComfyStatus = {
      reachable: true,
      url,
      version: sys['comfyui_version'] === undefined ? undefined : String(sys['comfyui_version']),
    };
    if (d0) {
      out.device = {
        name: String(d0['name'] ?? ''),
        vramTotalMB: mb(Number(d0['vram_total'] ?? 0)),
        vramFreeMB: mb(Number(d0['vram_free'] ?? 0)),
      };
    }
    return out;
  } catch (e) {
    return { reachable: false, url, error: (e as Error).message };
  }
}

export async function comfyTest(values: Record<string, unknown>): Promise<ComfyTestResult> {
  const st = await comfyStatus(values);
  if (!st.reachable) {
    return {
      ...st,
      hint: `连不上 ComfyUI（${st.url}）。检查 ComfyUI 是否启动、地址端口对不对${st.error ? `；底层错误：${st.error}` : ''}` ,
    };
  }
  const dev = st.device;
  const vram = dev ? `，显存剩余${dev.vramFreeMB}/${dev.vramTotalMB} MB` : '';
  return {
    ...st,
    hint: `ComfyUI 可用（v${st.version ?? '?'}${dev ? `，${dev.name}` : ''}${vram}）`,
  };
}

// ── 3. 工作流解析：UI →API ──────────────────────────────────────────────────

/** UI-only 的伪节点，不进API */
const UI_SKIP_TYPES = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode', 'SetNode', 'GetNode', 'GroupNode']);
/** 只存在于前端、不进API 输入的widget */
const UI_ONLY_WIDGETS = new Set(['control_after_generate', 'upload', 'image_upload', 'randomize', 'fixed']);

/**
 * 已知节点的widget 顺序（UI widgets_values ）API inputs 名）。 * 拿不到映射时退回看 node.inputs 里的 widget 标记。 */
const KNOWN_WIDGETS: Record<string, string[]> = {
  CheckpointLoaderSimple: ['ckpt_name'],
  CheckpointLoader: ['config_name', 'ckpt_name'],
  UNETLoader: ['unet_name', 'weight_dtype'],
  CLIPLoader: ['clip_name', 'type', 'device'],
  VAELoader: ['vae_name'],
  DualCLIPLoader: ['clip_name1', 'clip_name2', 'type'],
  LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
  LoraLoaderModelOnly: ['lora_name', 'strength_model'],
  CLIPTextEncode: ['text'],
  CLIPTextEncodeSDXL: ['width', 'height', 'crop_w', 'crop_h', 'target_width', 'target_height', 'text_g', 'text_l'],
  CLIPSetLastLayer: ['stop_at_clip_layer'],
  TextEncodeQwenImage21: ['prompt', 'negative_prompt', 'resolution'],
  KSampler: ['seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'],
  KSamplerAdvanced: [
    'add_noise',
    'noise_seed',
    'control_after_generate',
    'steps',
    'cfg',
    'sampler_name',
    'scheduler',
    'start_at_step',
    'end_at_step',
    'return_with_leftover_noise',
  ],
  EmptyLatentImage: ['width', 'height', 'batch_size'],
  EmptySD3LatentImage: ['width', 'height', 'batch_size'],
  EmptyHunyuanLatentVideo: ['width', 'height', 'length', 'batch_size'],
  EmptyMiniMaxH3LatentAV: ['width', 'height', 'length', 'batch_size'],
  LoadImage: ['image', 'upload'],
  SaveImage: ['filename_prefix'],
  SaveImageAdvanced: ['filename_prefix', 'format', 'quality', 'color_profile'],
  ImageScale: ['upscale_method', 'width', 'height', 'crop'],
  ImageScaleBy: ['upscale_method', 'scale_by'],
  ModelSamplingAuraFlow: ['shift'],
  ModelSamplingSD3: ['shift'],
  CFGNorm: ['strength'],
  MiniMaxH3ImageToVideo: ['prompt', 'width', 'height', 'length'],
  MiniMaxH3ReferenceToVideo: ['prompt', 'width', 'height', 'length'],
  VideoLinearCFGGuidance: ['min_cfg'],
};

/** 视频相关节点识别 */
const VIDEO_CLASS_RE =
  /(MiniMax|SVD|VideoLinearCFGGuidance|VideoTriangleCFGGuidance|WanImageToVideo|Wan.*ToVideo|WanVace|SaveVideo|VHS_|LTXV|HunyuanVideo|EmptyHunyuanLatentVideo|EmptyMiniMaxH3LatentAV|CreateVideo|LoadVideo|VideoTrim|GetVideoComponents|SaveAnimated|animatediff)/i;

const LATENT_SIZE_CLASSES = new Set([
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'EmptyHunyuanLatentVideo',
  'EmptyMiniMaxH3LatentAV',
  'EmptyLTXVLatentVideo',
  'EmptyMochiLatentVideo',
  'EmptyCosmosLatentVideo',
]);

const TEXT_CLASSES = new Set([
  'CLIPTextEncode',
  'CLIPTextEncodeSDXL',
  'CLIPTextEncodeSDXLRefiner',
  'TextEncodeQwenImage21',
  'TextEncodeQwenImageEdit',
  'TextEncodeQwenImageEditPlus',
  'T5TextEncode',
  'TextEncodeHunyuanVideo_ImageToVideo',
]);

/** 采样器类（KSampler / KSamplerAdvanced / 自定义KSamplerXxx。*/
const SAMPLER_CLASS_RE = /^KSampler/;
/** 模型加载类（checkpoint 或独立扩散模型） */
const CHECKPOINT_CLASSES = new Set(['CheckpointLoaderSimple', 'CheckpointLoader', 'UNETLoader']);
/** 子图节点：type →uuid，没有前端无法展开 */
const SUBGRAPH_TYPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 已知节点清单：不在其中的类会进unknownNodes / warnings / human。 * 视频类与 KSampler* 走正则，不逐个列举。 */
const KNOWN_CLASSES = new Set<string>([
  // 文本/条件
  ...TEXT_CLASSES,
  'CLIPSetLastLayer',
  'ConditioningCombine',
  'ConditioningConcat',
  'ConditioningSetArea',
  // 閲囨牱
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
  // 潜空间/ 尺寸
  ...LATENT_SIZE_CLASSES,
  'EmptyQwenImageLayeredLatentImage',
  'LatentUpscale',
  'LatentUpscaleBy',
  'LatentFromBatch',
  // 解码 / 编码
  'VAEDecode',
  'VAEEncode',
  'VAEEncodeForInpaint',
  'VAEDecodeTiled',
  // 模型加载
  ...CHECKPOINT_CLASSES,
  'CLIPLoader',
  'DualCLIPLoader',
  'TripleCLIPLoader',
  'VAELoader',
  'LoraLoader',
  'LoraLoaderModelOnly',
  'ModelSamplingAuraFlow',
  'ModelSamplingSD3',
  'ModelSamplingFlux',
  'CFGNorm',
  // 图片读写 / 处理
  'LoadImage',
  'LoadImageMask',
  'SaveImage',
  'SaveImageAdvanced',
  'PreviewImage',
  'PreviewAny',
  'ImageScale',
  'ImageScaleBy',
  'ImageScaleToTotalPixels',
  'ImageCrop',
  'ImageBatch',
  'ImageBlur',
  'ImageInvert',
  // 鍓嶇浼妭鐐?/ 娉ㄩ噴
  'Note',
  'MarkdownNote',
  'PrimitiveNode',
  'PrimitiveString',
  'PrimitiveStringMultiline',
  'PrimitiveInt',
  'PrimitiveFloat',
  'PrimitiveBoolean',
  'Reroute',
  'SetNode',
  'GetNode',
  'GroupNode',
  'ComfySwitchNode',
  'ResolutionSelector',
  // Qwen Image 2.1 瀹舵棌
  'QwenImage21Cache',
  'TextGenerate',
  // 瑙嗛甯歌
  'SaveVideo',
  'LoadVideo',
  'CreateVideo',
  'VideoLinearCFGGuidance',
  'VideoTriangleCFGGuidance',
  'VideoTrim',
  'GetVideoComponents',
  'SaveAnimatedWEBP',
  'SaveAnimatedPNG',
  'SaveWEBM',
  'ImageToVideo',
]);

/** 按class_type 是否算“认识”的节点 */
function isKnownClass(cls: string): boolean {
  if (!cls) return false;
  if (KNOWN_CLASSES.has(cls)) return true;
  if (SAMPLER_CLASS_RE.test(cls)) return true;
  if (VIDEO_CLASS_RE.test(cls)) return true;
  return false;
}

function isUiWorkflow(obj: unknown): obj is Record<string, any> {
  return Boolean(obj && typeof obj === 'object' && Array.isArray((obj as Record<string, unknown>)['nodes']));
}

// ── 模型家族识别 ─────────────────────────────────────────────────────────────

/** 按节点类名判家族（视频家族特征最明确。*/
const FAMILY_CLASS_RULES: Array<{ re: RegExp; family: ModelFamily }> = [
  { re: /^minimax/i, family: 'minimax' },
  { re: /^svd/i, family: 'svd' },
  { re: /^wan[\d_]/i, family: 'wan' },
  { re: /^wanimage|^wantext|^wanvace|^wananimate|^wanmove|^wanfun|^waninfinite/i, family: 'wan' },
  { re: /^ltxv/i, family: 'ltxv' },
];

/** 按模型文件名判家族（顺序即优先级：qwen 最不会误判。*/
const FAMILY_NAME_RULES: Array<{ re: RegExp; family: ModelFamily }> = [
  { re: /qwen/i, family: 'qwen' },
  { re: /minimax/i, family: 'minimax' },
  { re: /(^|[_\-.\/])svd([_\-.\/]|$)|svd_xt|svd_img2vid/i, family: 'svd' },
  { re: /wan[\d_.\-]?(2|two)|wanvideo|wan_image|wan_text/i, family: 'wan' },
  { re: /ltxv|ltx[-_]?video|ltx[-_]?2/i, family: 'ltxv' },
  {
    re: /(sd[-_ ]?xl|sd[-_ ]?1[._-]?5|sd15|sd21|sd3|sd_15|stable[-_ ]?diffusion|dreamshaper|realistic[-_ ]?vision|juggernaut|majicmix|counterfeit|anything[-_]?v)/i,
    family: 'sd',
  },
];

/** 装模型名 →家族（导出给可用性描述测试用） */
export function familyOfModelName(name: string): ModelFamily {
  const s = String(name ?? '');
  if (!s) return 'other';
  for (const r of FAMILY_NAME_RULES) if (r.re.test(s)) return r.family;
  return 'other';
}

/** 从工作流推断它需要的模型家族：先看节点类名，再看模型文件。*/
export function inferModelFamily(api: ApiWorkflow): ModelFamily {
  const nodes = Object.values(api ?? {}).filter((n) => n && typeof n.class_type === 'string');
  // 1) 节点类名（视频家族）
  const classHits = new Map<ModelFamily, number>();
  for (const n of nodes) {
    for (const r of FAMILY_CLASS_RULES) {
      if (r.re.test(n.class_type)) {
        classHits.set(r.family, (classHits.get(r.family) ?? 0) + 1);
        break;
      }
    }
  }
  if (classHits.size) {
    let best: ModelFamily = 'other';
    let bestCount = 0;
    for (const [fam, cnt] of classHits) {
      if (cnt > bestCount) {
        best = fam;
        bestCount = cnt;
      }
    }
    return best;
  }
  // 2) 模型文件名（checkpoint/unet/clip/vae/lora 的模型类输入 + 任何 .safetensors 字符串）
  const names: string[] = [];
  const MODEL_INPUT_KEYS = ['ckpt_name', 'unet_name', 'clip_name', 'clip_name1', 'clip_name2', 'vae_name', 'lora_name', 'model_name'];
  for (const n of nodes) {
    for (const [k, v] of Object.entries(n.inputs ?? {})) {
      if (typeof v !== 'string' || !v) continue;
      if (MODEL_INPUT_KEYS.includes(k) || /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(v)) names.push(v);
    }
  }
  const nameHits = new Map<ModelFamily, number>();
  for (const nm of names) {
    const fam = familyOfModelName(nm);
    if (fam !== 'other') nameHits.set(fam, (nameHits.get(fam) ?? 0) + 1);
  }
  if (!nameHits.size) {
    // 认不出文件名时兜底：单文件checkpoint 路线就是 SD 家族（SD/SDXL/SD3 都走这个 loader。
    return nodes.some((n) => n.class_type === 'CheckpointLoaderSimple' || n.class_type === 'CheckpointLoader') ? 'sd' : 'other';
  }
  let best: ModelFamily = 'other';
  let bestCount = 0;
  for (const [fam, cnt] of nameHits) {
    if (cnt > bestCount) {
      best = fam;
      bestCount = cnt;
    }
  }
  return best;
}

/** 以"_" 开头的键是模板自带的注释元信息，不是节点 */
function stripMetaKeys(api: ApiWorkflow): ApiWorkflow {
  const out: ApiWorkflow = {};
  for (const [k, v] of Object.entries(api)) {
    if (k.startsWith('_')) continue;
    out[k] = v;
  }
  return out;
}

function isApiWorkflow(obj: unknown): obj is ApiWorkflow {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const entries = Object.entries(obj as Record<string, unknown>).filter(([k]) => !k.startsWith('_'));
  if (!entries.length) return false;
  return entries.every(
    ([, v]) => v && typeof v === 'object' && typeof (v as Record<string, unknown>)['class_type'] === 'string',
  );
}

interface NormLink {
  originId: number;
  originSlot: number;
}

/** links 可能是数组形式[id, origin, originSlot, target, targetSlot, type] 或对象形。*/
function normalizeLinks(raw: unknown): Map<number, NormLink> {
  const out = new Map<number, NormLink>();
  if (!Array.isArray(raw)) return out;
  for (const l of raw) {
    if (Array.isArray(l) && l.length >= 5) {
      out.set(Number(l[0]), { originId: Number(l[1]), originSlot: Number(l[2]) });
    } else if (l && typeof l === 'object') {
      const o = l as Record<string, unknown>;
      const id = Number(o['id']);
      if (Number.isFinite(id)) {
        out.set(id, { originId: Number(o['origin_id']), originSlot: Number(o['origin_slot'] ?? 0) });
      }
    }
  }
  return out;
}

/** 把UI 工作流扁平化成API 工作。*/
export function flattenUiWorkflow(ui: Record<string, any>): {
  api: ApiWorkflow;
  warnings: string[];
  /** 无法在无前端环境展开的子图节点（也是“未知节点”，要如实上报） */
  subgraphs: Array<{ id: string; class_type: string }>;
} {
  const api: ApiWorkflow = {};
  const warnings: string[] = [];
  const subgraphs: Array<{ id: string; class_type: string }> = [];
  const links = normalizeLinks(ui['links']);
  const nodes = Array.isArray(ui['nodes']) ? (ui['nodes'] as Array<Record<string, any>>) : [];
  const byId = new Map<number, Record<string, any>>();
  for (const n of nodes) byId.set(Number(n['id']), n);

  /** 顺着 Reroute / PrimitiveNode 找到真正的来。*/
  function resolveOrigin(linkId: number, depth = 0): { literal?: unknown; ref?: [string, number] } {
    if (depth > 32) return {};
    const l = links.get(linkId);
    if (!l) return {};
    const src = byId.get(l.originId);
    if (!src) return {};
    const type = String(src['type'] ?? '');
    if (type === 'PrimitiveNode') {
      const wv = src['widgets_values'];
      const val = Array.isArray(wv) ? wv[0] : undefined;
      return { literal: val };
    }
    if (type === 'Reroute') {
      const ins = Array.isArray(src['inputs']) ? (src['inputs'] as Array<Record<string, any>>) : [];
      const up = ins.find((i) => i && i['link'] != null);
      if (up) return resolveOrigin(Number(up['link']), depth + 1);
      return {};
    }
    return { ref: [String(l.originId), l.originSlot] };
  }

  for (const node of nodes) {
    const type = String(node['type'] ?? '');
    if (!type || UI_SKIP_TYPES.has(type)) continue;
    // 子图（type →uuid）无法在无前端环境展开：记录subgraphs + warnings，由摘要统一报为未知节点
    if (SUBGRAPH_TYPE_RE.test(type)) {
      subgraphs.push({ id: String(node['id']), class_type: type });
      warnings.push('warning');
      continue;
    }

    const inputs: Record<string, unknown> = {};
    const nodeInputs = Array.isArray(node['inputs']) ? (node['inputs'] as Array<Record<string, any>>) : [];
    const linkedWidgetNames = new Set<string>();

    for (const inp of nodeInputs) {
      if (!inp || inp['link'] == null) continue;
      const name = String((inp['widget'] && inp['widget']['name']) || inp['name'] || '');
      if (!name) continue;
      const resolved = resolveOrigin(Number(inp['link']));
      if (resolved.ref) {
        inputs[name] = resolved.ref;
      } else if (resolved.literal !== undefined) {
        inputs[name] = resolved.literal;
      } else {
        continue;
      }
      if (inp['widget']) linkedWidgetNames.add(name);
    }

    // widgets_values →API inputs（位置映射；被连线接管的 widget 槽位跳过但占位）
    const wv = node['widgets_values'];
    if (wv && typeof wv === 'object' && !Array.isArray(wv)) {
      for (const [k, v] of Object.entries(wv as Record<string, unknown>)) inputs[k] = v;
    } else if (Array.isArray(wv) && wv.length) {
      const known = KNOWN_WIDGETS[type];
      let names: string[] = [];
      if (known) {
        names = known;
      } else {
        names = nodeInputs
          .filter((i) => i && i['widget'] && typeof i['widget']['name'] === 'string')
          .map((i) => String(i['widget']['name']));
      }
      if (!names.length) {
        if (wv.length) warnings.push('warning');
      } else {
        const unlinked = names.filter((n) => !linkedWidgetNames.has(n) && !UI_ONLY_WIDGETS.has(n));
        const fullLength = wv.length === names.length;
        if (fullLength) {
          names.forEach((n, i) => {
            if (UI_ONLY_WIDGETS.has(n) || linkedWidgetNames.has(n)) return;
            if (i < wv.length) inputs[n] = wv[i];
          });
        } else {
          let idx = 0;
          for (const n of unlinked) {
            if (idx >= wv.length) break;
            inputs[n] = wv[idx];
            idx += 1;
          }
        }
      }
    }

    const entry: ApiNode = { class_type: type, inputs };
    if (typeof node['title'] === 'string' && node['title']) entry._meta = { title: node['title'] };
    api[String(node['id'])] = entry;
  }

  return { api, warnings, subgraphs };
}

function dropUndefined(m: WorkflowMapping): WorkflowMapping {
  const out: WorkflowMapping = {};
  if (typeof m.positive === 'string' && m.positive) out.positive = m.positive;
  if (typeof m.negative === 'string' && m.negative) out.negative = m.negative;
  if (typeof m.sampler === 'string' && m.sampler) out.sampler = m.sampler;
  if (typeof m.latent === 'string' && m.latent) out.latent = m.latent;
  if (Array.isArray(m.loadImages)) out.loadImages = m.loadImages.map(String).filter(Boolean);
  if (Array.isArray(m.video)) out.video = m.video.map(String).filter(Boolean);
  return out;
}

/**
 * 从API 工作流抽摘要：正负提示词、尺寸、采样参数、checkpoint、视频节点。 * 中文人话摘要、节点映射、未知节点清单。 *
 * @param mappingOverride 传了就以它为准（按key 覆盖自动推断），并标注mappingSource='saved'
 */
export function summarizeWorkflow(
  api: ApiWorkflow,
  mappingOverride?: WorkflowMapping,
  extraUnknown?: Array<{ id: string; class_type: string }>,
): WorkflowSummary {
  const ids = Object.keys(api).filter((id) => {
    const n = api[id];
    return Boolean(n) && typeof n === 'object' && typeof n.class_type === 'string' && n.class_type.length > 0;
  });
  const classOf = (id: string): string => (api[id] && typeof api[id].class_type === 'string' ? api[id].class_type : '');
  const byClass = (cls: string): string[] => ids.filter((id) => classOf(id) === cls);
  const refIdOf = (v: unknown): string | undefined => (Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined);

  const textOf = (id: string | undefined): string => {
    if (!id || !api[id]) return '';
    const ins = api[id].inputs ?? {};
    for (const k of ['text', 'prompt', 'text_g', 'positive', 'value']) {
      const v = ins[k];
      if (typeof v === 'string' && v) return v;
    }
    return '';
  };

  const samplerIds = ids.filter((id) => SAMPLER_CLASS_RE.test(classOf(id)));
  const samplerId = samplerIds[0];
  const samplerNode = samplerId ? api[samplerId] : undefined;
  const textIds = ids.filter((id) => TEXT_CLASSES.has(classOf(id)));
  const loadImageIds = byClass('LoadImage');
  const videoIds = ids.filter((id) => VIDEO_CLASS_RE.test(classOf(id)));
  const checkpointIds = ids.filter((id) => CHECKPOINT_CLASSES.has(classOf(id)));
  const latentIds = ids.filter((id) => LATENT_SIZE_CLASSES.has(classOf(id)));
  const sizeId = latentIds.find((id) => typeof api[id].inputs['width'] === 'number') ?? latentIds[0];
  const hasVaeEncode = ids.some((id) => classOf(id) === 'VAEEncode' || classOf(id) === 'VAEEncodeForInpaint');

  // ── 自动推断的映射──
  const autoPos = (samplerNode && refIdOf(samplerNode.inputs['positive'])) || textIds[0] || undefined;
  const autoNeg =
    (samplerNode && refIdOf(samplerNode.inputs['negative'])) || textIds.find((id) => id !== autoPos) || undefined;
  const autoMapping: WorkflowMapping = {
    positive: autoPos,
    negative: autoNeg,
    sampler: samplerId,
    latent: sizeId,
    loadImages: loadImageIds.length ? loadImageIds : undefined,
    video: videoIds.length ? videoIds : undefined,
  };

  // ── 覆盖：传进来的mapping 按key 生效 ──
  const override = mappingOverride ? dropUndefined(mappingOverride) : undefined;
  const merged: WorkflowMapping = { ...dropUndefined(autoMapping) };
  if (override) {
    for (const [k, v] of Object.entries(override)) {
      if (v === undefined) continue;
      (merged as Record<string, unknown>)[k] = v;
    }
  }
  // 只保留真实存在的节点 id，避免sidecar 指向已删除的节点
  const exists = (id?: string): string | undefined => (id && api[id] ? id : undefined);
  const mapping: WorkflowMapping = {
    positive: exists(merged.positive),
    negative: exists(merged.negative),
    sampler: exists(merged.sampler),
    latent: exists(merged.latent),
    loadImages: (merged.loadImages ?? []).filter((id) => Boolean(api[id])),
    video: (merged.video ?? []).filter((id) => Boolean(api[id])),
  };
  if (!mapping.loadImages!.length) delete mapping.loadImages;
  if (!mapping.video!.length) delete mapping.video;

  const width = sizeId && typeof api[sizeId].inputs['width'] === 'number' ? Number(api[sizeId].inputs['width']) : undefined;
  const height = sizeId && typeof api[sizeId].inputs['height'] === 'number' ? Number(api[sizeId].inputs['height']) : undefined;

  const ckptSimple = byClass('CheckpointLoaderSimple')[0];
  const unet = byClass('UNETLoader')[0];
  const checkpoint =
    (ckptSimple && String(api[ckptSimple].inputs['ckpt_name'] ?? '')) ||
    (unet && String(api[unet].inputs['unet_name'] ?? '')) ||
    undefined;

  const s = (samplerNode?.inputs ?? {}) as Record<string, unknown>;
  const samplerName = typeof s['sampler_name'] === 'string' ? String(s['sampler_name']) : undefined;
  const steps = typeof s['steps'] === 'number' ? Number(s['steps']) : undefined;
  const cfg = typeof s['cfg'] === 'number' ? Number(s['cfg']) : undefined;
  const denoise = typeof s['denoise'] === 'number' ? Number(s['denoise']) : undefined;

  const positiveText = textOf(mapping.positive);
  const negativeText = textOf(mapping.negative);
  const hasPositive = Boolean(mapping.positive) && positiveText.length > 0;
  const hasNegative = Boolean(mapping.negative) && negativeText.length > 0;

  // ── 未知节点 ──
  const unknownNodes: Array<{ id: string; class_type: string }> = [];
  for (const id of ids) {
    const cls = classOf(id);
    if (SUBGRAPH_TYPE_RE.test(cls) || !isKnownClass(cls)) unknownNodes.push({ id, class_type: cls });
  }
  // 子图节点不在扁平化后的api 里，但确实是工作流里的未识别节点
  for (const u of extraUnknown ?? []) {
    if (!unknownNodes.some((x) => x.id === u.id)) unknownNodes.push({ id: u.id, class_type: u.class_type });
  }
  const totalNodes = ids.length + (extraUnknown ?? []).filter((u) => !ids.includes(u.id)).length;

  // ── 用法──
  let purpose: WorkflowSummary['purpose'] = 'other';
  if (videoIds.length) purpose = 'video';
  else if (loadImageIds.length && (hasVaeEncode || (typeof denoise === 'number' && denoise < 1))) purpose = 'img2img';
  else if (samplerIds.length && (latentIds.length || textIds.length)) purpose = 'text2img';
  else if (loadImageIds.length) purpose = 'img2img';

  // ── detected ──
  const previewOf = (id: string): string | undefined => {
    const cls = classOf(id);
    if (id === mapping.positive || id === mapping.negative) {
      const t = textOf(id);
      return t ? t.slice(0, 60) : undefined;
    }
    if (id === mapping.sampler) {
      const parts = [samplerName ?? cls];
      if (typeof steps === 'number') parts.push(`${steps} 步`);
      return parts.join('/');
    }
    if (id === mapping.latent) return typeof width === 'number' && typeof height === 'number' ? `${width}脳${height}` : cls;
    if (CHECKPOINT_CLASSES.has(cls)) {
      const v = api[id].inputs['ckpt_name'] ?? api[id].inputs['unet_name'];
      return typeof v === 'string' && v ? v : '(鏈寚瀹氭ā鍨?';
    }
    if (cls === 'LoadImage') {
      const v = api[id].inputs['image'];
      return typeof v === 'string' && v ? v : '(鏈寚瀹氬浘鐗?';
    }
    return undefined;
  };
  const detected: DetectedNode[] = ids.map((id) => {
    const cls = classOf(id);
    let role: DetectedNode['role'] = 'other';
    if (id === mapping.positive) role = 'positive';
    else if (id === mapping.negative) role = 'negative';
    else if (id === mapping.sampler) role = 'sampler';
    else if (id === mapping.latent) role = 'latent';
    else if ((mapping.loadImages ?? []).includes(id)) role = 'loadImage';
    else if (videoIds.includes(id)) role = 'video';
    else if (CHECKPOINT_CLASSES.has(cls)) role = 'checkpoint';
    const node: DetectedNode = { id, class_type: cls, role };
    const pv = previewOf(id);
    if (pv) node.preview = pv;
    return node;
  });

  // ── 人话摘要 ──
  const nodeCount = totalNodes;
  const unknownTypes = Array.from(new Set(unknownNodes.map((u) => u.class_type)));
  const unknownPart = unknownTypes.length
    ? `，其中${unknownTypes.length} 个是未识别的自定义节点：${unknownTypes.join(', ')}`
    : '';
  let core: string;
  if (purpose === 'video') {
    const types = Array.from(new Set(videoIds.map(classOf)));
    core = `这是一个视频工作流：包含视频节点${types.join('、')}（视频节点不会自动注入提示词）`;
  } else if (purpose === 'img2img') {
    const dn = typeof denoise === 'number' ? `閲嶇粯骞呭害 ${denoise}` : '閲嶇粯骞呭害鏈煡';
    core = `这是一张图生图工作流：含${loadImageIds.length} 个LoadImage 接收你的图，${dn}，尺寸跟源图走`;
  } else if (purpose === 'text2img') {
    const sizeText =
      typeof width === 'number' && typeof height === 'number' ? `尺寸 ${width}×${height}` : '尺寸用模板默认值';
    const samplerText = samplerName
      ? `閲囨牱鍣?${samplerName}${typeof steps === 'number' ? `/${steps} 步` : ''}`
      : '閲囨牱鍣ㄦ湭鐭?';
    const posCount = mapping.positive ? 1 : 0;
    const negCount = mapping.negative ? 1 : 0;
    core = `这是一张文生图工作流：正面提示词${posCount} 处、负面${negCount} 处，${sizeText}。{samplerText}`;
  } else {
    core = '娌¤鍑虹敤閫?';
  }
  const human = `${core}，共 ${nodeCount} 个节点${unknownPart}。`;

  return {
    positive: positiveText,
    negative: negativeText,
    width,
    height,
    steps,
    cfg,
    sampler: samplerName,
    checkpoint: checkpoint || undefined,
    hasLoadImage: loadImageIds.length > 0,
    videoNodes: Array.from(new Set(videoIds.map(classOf))),
    nodeCount,
    purpose,
    hasPositive,
    hasNegative,
    loadImageCount: loadImageIds.length,
    samplers: samplerIds.length,
    latents: latentIds.length,
    checkpoints: checkpointIds.length,
    unknownNodes,
    human,
    mapping,
    mappingSource: override ? 'saved' : 'auto',
    detected,
    modelFamily: inferModelFamily(api),
  };
}

/** 空摘要（解析失败时返回，字段齐全以免 UI 读到 undefined。*/
function emptySummary(): WorkflowSummary {
  return {
    positive: '',
    negative: '',
    hasLoadImage: false,
    videoNodes: [],
    nodeCount: 0,
    purpose: 'other',
    hasPositive: false,
    hasNegative: false,
    loadImageCount: 0,
    samplers: 0,
    latents: 0,
    checkpoints: 0,
    unknownNodes: [],
    human: '这个文件没解析出任何节点，可能不是ComfyUI 工作流。',
    mapping: {},
    mappingSource: 'auto',
    detected: [],
    modelFamily: 'other',
  };
}

/**
 * 解析工作流文件对象：UI 格式自动扁平化，API 格式直接校验。 *
 * @param opts.mapping 传了就用它覆盖自动推断的节点映射（summary.mappingSource ）'saved'。 */
export function parseWorkflowJson(rawJson: string | unknown, opts?: { mapping?: WorkflowMapping }): ParseResult {
  const empty = emptySummary();
  const mappingOverride = opts?.mapping;
  let obj: unknown = rawJson;
  if (typeof rawJson === 'string') {
    try {
      obj = JSON.parse(rawJson);
    } catch (e) {
      return { ok: false, error: `invalid_json:${(e as Error).message}`, format: 'ui', api: {}, summary: empty };
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'not_an_object', format: 'ui', api: {}, summary: empty };
  }

  /** 未知节点/子图都要进warnings（human 里也点名），但仍算ok ——未知不代表跑不了 */
  const unknownWarnings = (summary: WorkflowSummary): string[] => {
    const out: string[] = [];
    for (const u of summary.unknownNodes) {
      out.push(
        SUBGRAPH_TYPE_RE.test(u.class_type)
          ? `unsupported_subgraph_node:${u.id}（子图需在前端展开后才能导出API 格式）`
          : `unknown_node:${u.class_type}#${u.id}`,
      );
    }
    return out;
  };

  if (isUiWorkflow(obj)) {
    const { api, warnings, subgraphs } = flattenUiWorkflow(obj as Record<string, any>);
    if (!Object.keys(api).length) {
      return {
        ok: false,
        error: 'ui_workflow_empty',
        format: 'ui',
        api: {},
        summary: empty,
        warnings,
      };
    }
    const summary = summarizeWorkflow(api, mappingOverride, subgraphs);
    const all = Array.from(new Set([...warnings, ...unknownWarnings(summary)]));
    return {
      ok: true,
      format: 'ui',
      api,
      summary,
      warnings: all.length ? all : undefined,
    };
  }

  if (isApiWorkflow(obj)) {
    const api = stripMetaKeys(obj as ApiWorkflow);
    const summary = summarizeWorkflow(api, mappingOverride);
    const all = unknownWarnings(summary);
    return { ok: true, format: 'api', api, summary, warnings: all.length ? all : undefined };
  }

  return { ok: false, error: 'unknown_workflow_format', format: 'api', api: {}, summary: empty };
}

// ── 4. 工作流存取（data/comfy-workflows）────────────────────────────────────

export interface SavedWorkflowMeta {
  name: string;
  savedAt: number;
  summary: WorkflowSummary;
  /** 工作流需要的模型家族（summary.modelFamily 的便捷副本，UI/选择器直接用。*/
  family: ModelFamily;
}

function pickArgs(
  a: unknown,
  b: unknown,
  c: unknown,
): { engine: RootLike | undefined; name: string; api: ApiWorkflow | undefined } {
  // 支持两种调用姿势：saveWorkflow(engine, name, api) 。saveWorkflow(name, api, engine)
  const looksEngine = (x: unknown): boolean =>
    typeof x === 'string' || (Boolean(x) && typeof x === 'object' && ('store' in (x as object) || 'memoryRoot' in (x as object)));
  if (looksEngine(a) && typeof b === 'string') {
    return { engine: a as RootLike, name: b, api: c as ApiWorkflow | undefined };
  }
  return { engine: c as RootLike | undefined, name: String(a ?? ''), api: b as ApiWorkflow | undefined };
}

export async function saveWorkflow(a: unknown, b: unknown, c?: unknown): Promise<{ ok: boolean; name?: string; file?: string; error?: string }> {
  const { engine, name, api } = pickArgs(a, b, c);
  const root = rootOf(engine);
  if (!root) return { ok: false, error: 'memory_root_unknown' };
  const slug = slugify(name);
  if (!slug || !/^[a-z0-9-_]+$/.test(slug)) return { ok: false, error: 'bad_workflow_name' };
  if (!api || !isApiWorkflow(api)) return { ok: false, error: 'api_workflow_required' };
  const dir = comfyWorkflowDir(root);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${slug}.json`);
  await writeFile(file, JSON.stringify(api, null, 2), 'utf8');
  return { ok: true, name: slug, file };
}

export async function listWorkflows(engine: RootLike): Promise<SavedWorkflowMeta[]> {
  const dir = comfyWorkflowDir(engine);
  if (!existsSync(dir)) return [];
  // *.mapping.json 是映射sidecar，不是工作流本身
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.endsWith('.mapping.json'));
  const out: SavedWorkflowMeta[] = [];
  for (const f of files) {
    try {
      const st = await stat(join(dir, f));
      const name = f.replace(/\.json$/, '');
      const parsed = parseWorkflowJson(await readFile(join(dir, f), 'utf8'), { mapping: await getWorkflowMapping(engine, name) ?? undefined });
      if (!parsed.ok) continue;
      out.push({ name, savedAt: st.mtimeMs, summary: parsed.summary, family: parsed.summary.modelFamily });
    } catch {
      /* 单个坏文件不影响列表 */
    }
  }
  return out.sort((x, y) => y.savedAt - x.savedAt);
}

export async function deleteWorkflow(engine: RootLike, name: string): Promise<{ ok: boolean; error?: string }> {
  const slug = slugify(name);
  if (!slug) return { ok: false, error: 'bad_workflow_name' };
  const dir = comfyWorkflowDir(engine);
  const file = join(dir, `${slug}.json`);
  if (!existsSync(file)) return { ok: false, error: 'not_found' };
  await unlink(file);
  // 连带删掉同名映射
  const mapFile = join(dir, `${slug}.mapping.json`);
  if (existsSync(mapFile)) await unlink(mapFile).catch(() => undefined);
  return { ok: true };
}

// ── 节点映射持久化（<memoryRoot>/data/comfy-workflows/<slug>.mapping.json）────

/** 映射 sidecar 的绝对路。*/
export function workflowMappingPath(engine: RootLike, name: string): string {
  return join(comfyWorkflowDir(engine), `${slugify(name)}.mapping.json`);
}

/** 保存节点映射（不碰工作流本体；已有映射会整份替换。*/
export async function saveWorkflowMapping(
  engine: RootLike,
  name: string,
  mapping: WorkflowMapping,
): Promise<{ ok: boolean; name?: string; file?: string; error?: string }> {
  const root = rootOf(engine);
  if (!root) return { ok: false, error: 'memory_root_unknown' };
  const slug = slugify(name);
  if (!slug) return { ok: false, error: 'bad_workflow_name' };
  if (!mapping || typeof mapping !== 'object') return { ok: false, error: 'mapping_required' };
  const dir = comfyWorkflowDir(root);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${slug}.mapping.json`);
  const body = { name: slug, savedAt: Date.now(), mapping: dropUndefined(mapping) };
  await writeFile(file, JSON.stringify(body, null, 2), 'utf8');
  return { ok: true, name: slug, file };
}

/** 读节点映射；没有/坏文件返回null */
export async function getWorkflowMapping(engine: RootLike, name: string): Promise<WorkflowMapping | null> {
  const slug = slugify(name);
  if (!slug) return null;
  const file = join(comfyWorkflowDir(engine), `${slug}.mapping.json`);
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const raw = (j['mapping'] ?? j) as WorkflowMapping;
    const out = dropUndefined(raw);
    return Object.keys(out).length ? out : {};
  } catch {
    return null;
  }
}

/** 读内置模板/ 已保存工作流；返回解析结果+ 来源说明 */
/**
 * 读工作流：显式workflowName →已保存；否则按source 读内置模板。 * @param source 'saved' | 'builtin' | 'fallback'（由 pickWorkflowFor 决定。 */
async function loadWorkflowFor(
  engine: RootLike,
  opts: GenerateOpts,
  picked?: { name?: string; source?: 'saved' | 'builtin' | 'fallback' },
): Promise<{ ok: boolean; reason?: string; api?: ApiWorkflow; source?: string; parse?: ParseResult }> {
  const wanted = opts.workflowName || (picked?.source === 'saved' ? picked.name : undefined);
  if (wanted) {
    const slug = slugify(wanted);
    const file = join(comfyWorkflowDir(engine), `${slug}.json`);
    if (!existsSync(file)) return { ok: false, reason: `workflow_not_found:${slug}` };
    const parsed = parseWorkflowJson(await readFile(file, 'utf8'));
    if (!parsed.ok) return { ok: false, reason: `workflow_unparsable:${parsed.error ?? 'unknown'}` };
    return { ok: true, api: parsed.api, source: `saved:${slug}`, parse: parsed };
  }
  // 内置模板：由选择器给出（可能是SD 通用版，也可能是架构兜底版）
  const builtinName =
    picked && picked.source && picked.source !== 'saved'
      ? String(picked.name ?? '')
      : opts.mode === 'img2img'
        ? 'img2img'
        : 'text2img';
  const file = comfyAssetPath(`${builtinName}.json`);
  if (!existsSync(file)) return { ok: false, reason: `builtin_template_missing:${builtinName}` };
  const parsed = parseWorkflowJson(await readFile(file, 'utf8'));
  if (!parsed.ok) return { ok: false, reason: `builtin_template_unparsable:${parsed.error ?? 'unknown'}` };
  return { ok: true, api: parsed.api, source: `builtin:${builtinName}`, parse: parsed };
}

// ── 三层默认值：engine 设置 > data/comfy-defaults.json > 内置 ────────────────

const DEFAULT_SETTING_KEYS: Record<keyof ComfyDefaults, string> = {
  width: 'comfy.defaultWidth',
  height: 'comfy.defaultHeight',
  steps: 'comfy.defaultSteps',
  cfg: 'comfy.defaultCfg',
  sampler: 'comfy.defaultSampler',
  denoise: 'comfy.defaultDenoise',
};

/** 默认值文件绝对路径：<memoryRoot>/data/comfy-defaults.json */
export function comfyDefaultsPath(engine: RootLike | undefined): string {
  const root = rootOf(engine);
  return root ? join(root, COMFY_DEFAULTS_FILE) : '';
}

function usableNumber(v: unknown, min: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) return undefined;
  return n;
}

function usableSampler(v: unknown): string | undefined {
  const s = String(v ?? '').trim();
  return s || undefined;
}

/** 从data/comfy-defaults.json（不存在/坏文件都返回空对象，不报错） */
async function readDefaultsFile(engine: RootLike | undefined): Promise<Partial<ComfyDefaults>> {
  const file = comfyDefaultsPath(engine);
  if (!file || !existsSync(file)) return {};
  try {
    const j = (await readFile(file, 'utf8')).trim();
    if (!j) return {};
    const obj = JSON.parse(j) as Record<string, unknown>;
    const src = (obj['defaults'] ?? obj) as Record<string, unknown>;
    const out: Partial<ComfyDefaults> = {};
    const w = usableNumber(src['width'], 16);
    const h = usableNumber(src['height'], 16);
    const st = usableNumber(src['steps'], 1);
    const cfg = usableNumber(src['cfg'], 0);
    const dn = usableNumber(src['denoise'], 0);
    const sm = usableSampler(src['sampler']);
    if (w !== undefined) out.width = Math.round(w);
    if (h !== undefined) out.height = Math.round(h);
    if (st !== undefined) out.steps = Math.round(st);
    if (cfg !== undefined) out.cfg = cfg;
    if (dn !== undefined) out.denoise = dn;
    if (sm !== undefined) out.sampler = sm;
    return out;
  } catch {
    return {};
  }
}

/**
 * 按三层优先级解析默认值，并告诉调用方每个字段最终来自哪一层。 * @param values 已加载的 engine 设置（省一次settings.load。 */
export async function loadComfyDefaults(
  engine: EngineLike | undefined,
  values?: Record<string, unknown>,
): Promise<ResolvedDefaults> {
  let v = values;
  if (!v && engine && engine.settings) {
    try {
      v = (await engine.settings.load()).values as Record<string, unknown>;
    } catch {
      v = {};
    }
  }
  v = v ?? {};
  const file = await readDefaultsFile(engine);
  const sources = {} as Record<keyof ComfyDefaults, DefaultsSource>;
  const pickNum = (k: 'width' | 'height' | 'steps' | 'cfg' | 'denoise', min: number): number => {
    const fromSettings = usableNumber(v![DEFAULT_SETTING_KEYS[k]], min);
    if (fromSettings !== undefined) {
      sources[k] = 'settings';
      return k === 'cfg' || k === 'denoise' ? fromSettings : Math.round(fromSettings);
    }
    const fromFile = file[k];
    if (fromFile !== undefined) {
      sources[k] = 'file';
      return fromFile;
    }
    sources[k] = 'builtin';
    return BUILTIN_COMFY_DEFAULTS[k];
  };
  const samplerFromSettings = usableSampler(v['comfy.defaultSampler'] ?? v[DEFAULT_SETTING_KEYS.sampler]);
  let sampler: string;
  if (samplerFromSettings) {
    sampler = samplerFromSettings;
    sources.sampler = 'settings';
  } else if (file.sampler) {
    sampler = file.sampler;
    sources.sampler = 'file';
  } else {
    sampler = BUILTIN_COMFY_DEFAULTS.sampler;
    sources.sampler = 'builtin';
  }
  return {
    defaults: {
      width: pickNum('width', 16),
      height: pickNum('height', 16),
      steps: pickNum('steps', 1),
      cfg: pickNum('cfg', 0),
      sampler,
      denoise: pickNum('denoise', 0),
    },
    sources,
  };
}

/**
 * 从data/comfy-defaults.json（UI 保存时调）。patch 与文件里已有值合并，
 * 只写合法字段；settings 里的同名字段仍然优先，所以这里相当于"文件层默认。 */
export async function saveComfyDefaults(
  engine: RootLike,
  patch: Partial<ComfyDefaults>,
): Promise<{ ok: boolean; file?: string; defaults?: ComfyDefaults; error?: string }> {
  const file = comfyDefaultsPath(engine);
  if (!file) return { ok: false, error: 'memory_root_unknown' };
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'patch_required' };
  const cur = await readDefaultsFile(engine);
  // 只写「显式设过的键」：没动的字段继续回落到内置层，来源标注才不会失。
  const next: Partial<ComfyDefaults> = { ...cur };
  if (patch.width !== undefined) {
    const n = usableNumber(patch.width, 16);
    if (n === undefined) return { ok: false, error: 'bad_width' };
    next.width = Math.round(n);
  }
  if (patch.height !== undefined) {
    const n = usableNumber(patch.height, 16);
    if (n === undefined) return { ok: false, error: 'bad_height' };
    next.height = Math.round(n);
  }
  if (patch.steps !== undefined) {
    const n = usableNumber(patch.steps, 1);
    if (n === undefined) return { ok: false, error: 'bad_steps' };
    next.steps = Math.round(n);
  }
  if (patch.cfg !== undefined) {
    const n = usableNumber(patch.cfg, 0);
    if (n === undefined) return { ok: false, error: 'bad_cfg' };
    next.cfg = n;
  }
  if (patch.denoise !== undefined) {
    const n = usableNumber(patch.denoise, 0);
    if (n === undefined) return { ok: false, error: 'bad_denoise' };
    next.denoise = n;
  }
  if (patch.sampler !== undefined) {
    const s = usableSampler(patch.sampler);
    if (!s) return { ok: false, error: 'bad_sampler' };
    next.sampler = s;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...next, savedAt: Date.now() }, null, 2), 'utf8');
  // 返回给UI 的仍是一份「完整生效值」，方便直接显示
  return { ok: true, file, defaults: { ...BUILTIN_COMFY_DEFAULTS, ...next } };
}

// ── 工作流选择器（按用途+ 模型家族）────────────────────────────────────────

const FAMILY_ORDER: ModelFamily[] = ['qwen', 'minimax', 'sd', 'wan', 'svd', 'ltxv', 'other'];

/** 把外部传进来的家族名归一化；不认识返回undefined */
export function normalizeFamily(family?: string): ModelFamily | undefined {
  const s = String(family ?? '').trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'qwen' || s === 'qwen-image' || s === 'qwenimage') return 'qwen';
  if (s === 'minimax' || s === 'h3' || s === 'minimaxh3') return 'minimax';
  if (s === 'sd' || s === 'sdxl' || s === 'sd15' || s === 'stable-diffusion') return 'sd';
  if (s === 'wan' || s === 'wan2' || s === 'wan2.2') return 'wan';
  if (s === 'svd') return 'svd';
  if (s === 'ltxv' || s === 'ltx') return 'ltxv';
  if (s === 'other') return 'other';
  return undefined;
}

interface WorkflowCandidate {
  name: string;
  source: 'saved' | 'builtin' | 'fallback';
  family: ModelFamily;
  purpose: WorkflowSummary['purpose'];
  hasVideo: boolean;
  /** 含 LoadImage：没有输入图时不能选（否则 ComfyUI 会报图片不存在） */
  hasLoadImage?: boolean;
  savedAt: number;
  /** 内置模板里模型名还是空串：要用live object_info 填；后端没起来时不能选它 */
  incomplete?: boolean;
}

/** 内置模板清单（source: builtin=SD 通用版，fallback=架构兜底版） */
const BUILTIN_TEMPLATES: Array<{ file: string; source: 'builtin' | 'fallback'; mode: 'text2img' | 'img2img' | 'video' }> = [
  { file: 'text2img.json', source: 'builtin', mode: 'text2img' },
  { file: 'img2img.json', source: 'builtin', mode: 'img2img' },
  { file: 'text2img-qwen.json', source: 'fallback', mode: 'text2img' },
  { file: 'img2img-qwen.json', source: 'fallback', mode: 'img2img' },
  { file: 'video_minimax_h3_r2v.json', source: 'fallback', mode: 'video' },
  // 2026-11-27：r2v 的 LoadImage 写死了 ref-persona.png，而这个文件不随包分发；
  // 干净装机（没上传形象图）跑视频时，ComfyUI 会报"图片不存在"。t2v 版没有 LoadImage，做无图兜底。
  { file: 'video_minimax_h3_t2v.json', source: 'fallback', mode: 'video' },
];

/** 已安装的扩散模型家族（ComfyUI 不可达时返回 []，不抛） */
async function installedModelFamilies(url: string): Promise<ModelFamily[]> {
  const fams = new Set<ModelFamily>();
  try {
    const pairs: Array<[string, string]> = [
      ['CheckpointLoaderSimple', 'ckpt_name'],
      ['UNETLoader', 'unet_name'],
    ];
    for (const [cls, input] of pairs) {
      for (const name of await comboOptions(url, cls, input)) {
        const f = familyOfModelName(name);
        if (f !== 'other') fams.add(f);
      }
    }
  } catch {
    /* 连不上：没有已装信息，不影响选择（只是少了同家族优先的依据） */
  }
  return [...fams];
}

/** 枚举候选：已保存工作流 + 内置模板 */
async function listCandidates(engine: EngineLike | undefined): Promise<WorkflowCandidate[]> {
  const out: WorkflowCandidate[] = [];
  if (engine) {
    try {
      const wfDir = comfyWorkflowDir(engine);
      for (const w of await listWorkflows(engine)) {
        // 带未知节点的已存工作流（比如用户拖进来做解析测试的 FooCustomNode）不参与自动选型；
        // 否则它 savedAt 最新、source 排最前，会把真正能跑的模板顶掉。
        if (w.summary.unknownNodes?.length) continue;
        // 早期 verify 模板的模型名是空串（如 CheckpointLoaderSimple.ckpt_name=""），
        // ComfyUI 校验必报 Value not in list；这类也绝不能自动选中。
        try {
          const raw = JSON.parse(await readFile(join(wfDir, `${w.name}.json`), 'utf8')) as Record<
            string,
            { inputs?: Record<string, unknown> }
          >;
          const emptyModel = Object.values(raw).some((n) =>
            Object.entries(n?.inputs ?? {}).some(
              ([k, v]) => k.endsWith('_name') && typeof v === 'string' && !v.trim(),
            ),
          );
          if (emptyModel) continue;
        } catch {
          /* 读不动就按旧行为保留候。*/
        }
        out.push({
          name: w.name,
          source: 'saved',
          family: w.summary.modelFamily,
          purpose: w.summary.purpose,
          hasVideo: w.summary.videoNodes.length > 0,
          savedAt: w.savedAt,
        });
      }
    } catch {
      /* 列表失败只影响saved 候。*/
    }
  }
  for (const t of BUILTIN_TEMPLATES) {
    const file = comfyAssetPath(t.file);
    if (!existsSync(file)) continue;
    try {
      const parsed = parseWorkflowJson(await readFile(file, 'utf8'));
      if (!parsed.ok) continue;
      const incomplete = Object.values(parsed.api).some((n) =>
        Object.entries(n?.inputs ?? {}).some(
          ([k, v]) => k.endsWith('_name') && typeof v === 'string' && !v.trim(),
        ),
      );
      out.push({
        name: t.file.replace(/\.json$/, ''),
        source: t.source,
        family: parsed.summary.modelFamily,
        purpose: parsed.summary.purpose,
        hasVideo: parsed.summary.videoNodes.length > 0,
        hasLoadImage: parsed.summary.hasLoadImage === true,
        savedAt: 0,
        incomplete,
      });
    } catch {
      /* 单个模板坏了不影响其它候选 */
    }
  }
  return out;
}

function candidateMatchesMode(c: WorkflowCandidate, mode: PickWorkflowOpts['mode']): boolean {
  if (mode === 'video') return c.hasVideo;
  if (mode === 'img2img') return c.purpose === 'img2img';
  return c.purpose === 'text2img';
}

const SOURCE_RANK: Record<WorkflowCandidate['source'], number> = { saved: 0, builtin: 1, fallback: 2 };

/**
 * 按「用途+ 模型家族」挑工作流。 *
 * - 传了 family：只认这个家族，找不到就 `model_missing:<family>`。*绝不静默跨家族回。*。 * - 没传 family：`comfy.preferSameFamily` 为真时优先选已安装模型的家族，其次 saved > builtin > fallback
 * - 该用途一个候选都没有：`model_missing`
 */
export async function pickWorkflowFor(engine: EngineLike, opts: PickWorkflowOpts): Promise<PickWorkflowResult> {
  let values: Record<string, unknown> = {};
  try {
    values = (await engine.settings.load()).values as Record<string, unknown>;
  } catch {
    values = {};
  }
  const all = await listCandidates(engine);
  let candidates = all.filter((c) => candidateMatchesMode(c, opts.mode));
  if (!candidates.length) return { ok: false, reason: 'model_missing', candidates: 0 };

  // 这次没有输入图：能避开 LoadImage 就避开（r2v 那种"没图就报图片不存在"的模板不该被自动选中）
  if (opts.imageFree) {
    const imageFreeOnes = candidates.filter((c) => c.hasLoadImage !== true);
    if (imageFreeOnes.length) candidates = imageFreeOnes;
  }

  const requested = opts.family ? normalizeFamily(opts.family) : undefined;
  if (opts.family && !requested) {
    return { ok: false, reason: `model_missing:${String(opts.family)}`, candidates: candidates.length };
  }
  if (requested) {
    const hit = candidates.filter((c) => c.family === requested);
    if (!hit.length) {
      // 只有别的家族 才明确拒绝，不拿千问冒充MiniMax
      return { ok: false, reason: `model_missing:${requested}`, candidates: candidates.length };
    }
    const best = hit.sort(
      (a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || b.savedAt - a.savedAt,
    )[0];
    return { ok: true, name: best.name, family: best.family, source: best.source, candidates: candidates.length };
  }

  const preferSame = values['comfy.preferSameFamily'] !== false;
  const installed = preferSame ? await installedModelFamilies(baseUrlOf(values)) : [];
  const score = (c: WorkflowCandidate): number[] => [
    installed.length ? (installed.includes(c.family) ? 0 : 1) : c.incomplete ? 2 : 0,
    SOURCE_RANK[c.source],
    -c.savedAt,
  ];
  const best = candidates
    .map((c) => ({ c, k: score(c) }))
    .sort((a, b) => {
      for (let i = 0; i < a.k.length; i += 1) if (a.k[i] !== b.k[i]) return a.k[i] - b.k[i];
      return 0;
    })[0].c;
  return { ok: true, name: best.name, family: best.family, source: best.source, candidates: candidates.length };
}

/** 家族可用性总览：AI 选型 / UI 展示。*/
export async function describeWorkflowAvailability(engine: EngineLike): Promise<WorkflowAvailability> {
  let values: Record<string, unknown> = {};
  try {
    values = (await engine.settings.load()).values as Record<string, unknown>;
  } catch {
    values = {};
  }
  const installed = await installedModelFamilies(baseUrlOf(values));
  const candidates = await listCandidates(engine);
  const map = new Map<ModelFamily, FamilyAvailability>();
  const ensure = (fam: ModelFamily): FamilyAvailability => {
    let a = map.get(fam);
    if (!a) {
      a = { family: fam, text2img: false, img2img: false, video: false, instances: 0 };
      map.set(fam, a);
    }
    return a;
  };
  for (const fam of installed) ensure(fam);
  for (const c of candidates) {
    const a = ensure(c.family);
    if (c.purpose === 'text2img') a.text2img = true;
    if (c.purpose === 'img2img') a.img2img = true;
    if (c.hasVideo) a.video = true;
    a.instances += 1;
  }
  const families = [...map.values()].sort(
    (a, b) => FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family),
  );
  return { families, checkpointFamilies: installed };
}

// ── 出图后处理：meta.json / 图库入库 / 审计 ─────────────────────────────────

/** 产物元信息（写.meta.json 与审计用；不含正文以外的东西。*/
export interface ComfyProductMeta {
  promptId: string;
  prompt: string;
  negative?: string;
  workflow: string;
  family: ModelFamily;
  purpose: WorkflowSummary['purpose'];
  seed?: number;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  denoise?: number;
  ms: number;
  createdAt: number;
  title?: string;
  galleryId?: string;
}

/** `<name>.meta.json` 路径（去掉扩展名。*/
function metaPathFor(file: string): string {
  const base = basename(file);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return join(dirname(file), `${stem}.meta.json`);
}

/** 写一张产物的 .meta.json */
async function writeProductMeta(file: string, meta: ComfyProductMeta): Promise<string> {
  const p = metaPathFor(file);
  await writeFile(p, JSON.stringify({ ...meta, file: basename(file) }, null, 2), 'utf8');
  return p;
}

/** 并入图库：调 gallery.ingestLocalImage（失败只记warning，不影响出图结果。*/
async function ingestToGallery(
  engine: EngineLike,
  file: string,
  meta: ComfyProductMeta,
  warnings: string[],
): Promise<string | undefined> {
  try {
    const store = (engine as unknown as { store?: Record<string, unknown> }).store;
    if (!store || typeof store['loadStickers'] !== 'function' || typeof store['saveStickers'] !== 'function') {
      warnings.push('gallery_ingest_skipped: store 没有图库接口（loadStickers/saveStickers）');
      return undefined;
    }
    const mod = await import('./gallery.ts');
    if (typeof mod.ingestLocalImage !== 'function') {
      warnings.push('gallery_ingest_skipped: gallery.ingestLocalImage 不可用')
      return undefined;
    }
    const name = basename(file).replace(/\.[^.]+$/, '');
    const ref = `comfy:${name}:${String(meta.prompt ?? '').slice(0, 40)}`;
    const promptTags = String(meta.prompt ?? '')
      .split(/[\s,，。；;：，?！？]+/)
      .map((w) => w.trim())
      .filter((w) => w.length >= 2 && w.length <= 8)
      .slice(0, 6);
    const tags = ['AI绘画', meta.family, meta.purpose, ...promptTags].filter(Boolean);
    const r = await mod.ingestLocalImage(engine as unknown as Parameters<typeof mod.ingestLocalImage>[0], {
      filePath: file,
      platform: 'comfy',
      ref,
      tags,
      visionText: meta.prompt,
      source: 'public',
    });
    if (!r || !r.ok || !r.id) {
      warnings.push('warning');
      return undefined;
    }
    if (r.duplicate) warnings.push('warning');
    return r.id;
  } catch (e) {
    warnings.push('warning');
    return undefined;
  }
}

/** 写审计（不落正文，只落类型计数/参数。*/
async function auditGenerate(engine: EngineLike, meta: ComfyProductMeta, files: number, galleryIds: string[]): Promise<void> {
  try {
    const store = (engine as unknown as { store?: { audit?: (ev: unknown) => Promise<void> } }).store;
    if (!store || typeof store.audit !== 'function') return;
    await store.audit({
      at: Date.now(),
      type: 'config',
      scope: 'comfy',
      detail: {
        action: 'comfy-generate',
        promptId: meta.promptId,
        workflow: meta.workflow,
        family: meta.family,
        purpose: meta.purpose,
        seed: meta.seed,
        width: meta.width,
        height: meta.height,
        steps: meta.steps,
        sampler: meta.sampler,
        ms: meta.ms,
        files,
        galleryIds: galleryIds.length,
        promptChars: String(meta.prompt ?? '').length,
      },
    });
  } catch {
    /* 审计失败不影响生。*/
  }
}

// ── 5. 变量注入 ──────────────────────────────────────────────────────────────

function refIdOf(v: unknown): string | undefined {
  return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
}

/**
 * 注入生成参数，返。*新的** api（原始对象不改）。 * warnings 挂在返回对象的不可枚举属性上：res.warnings 可读，JSON.stringify(res) 不会带warning 带进 /prompt。 *
 * @param mapping 传了就以它为准（正面/负面/采样）latent/LoadImage 全部优先用映射里的节点）
 */
export function injectParams(api: ApiWorkflow, opts: InjectOpts, mapping?: WorkflowMapping): InjectResult {
  const next: ApiWorkflow = JSON.parse(JSON.stringify(api)) as ApiWorkflow;
  const warnings: string[] = [];
  const ids = Object.keys(next).filter((id) => next[id] && typeof next[id].class_type === 'string');
  const byClass = (cls: string) => ids.filter((id) => next[id].class_type === cls);
  const nodeAt = (id?: string): string | undefined => {
    if (!id) return undefined;
    if (!next[id]) {
      warnings.push(`mapping_node_missing:${id}（映射指向的节点不存在，已回退自动推断）`);
      return undefined;
    }
    return id;
  };

  // 閲囨牱鍣細mapping 浼樺厛
  const samplerId =
    nodeAt(mapping?.sampler) ??
    byClass('KSampler')[0] ??
    byClass('KSamplerAdvanced')[0] ??
    ids.find((id) => SAMPLER_CLASS_RE.test(next[id].class_type));
  const sampler = samplerId ? next[samplerId] : undefined;

  // 正负提示词目标：mapping 优先，其次KSampler 连线，最后按 CLIPTextEncode 顺序
  const textIds = ids.filter((id) => TEXT_CLASSES.has(next[id].class_type));
  const autoPos = (sampler ? refIdOf(sampler.inputs['positive']) : undefined) ?? textIds[0];
  const autoNeg = (sampler ? refIdOf(sampler.inputs['negative']) : undefined) ?? textIds.find((id) => id !== autoPos);
  const posId = nodeAt(mapping?.positive) ?? autoPos;
  const negId = nodeAt(mapping?.negative) ?? autoNeg;

  if (typeof opts.positive === 'string') {
    if (posId && next[posId]) {
      const ins = next[posId].inputs;
      if ('text' in ins) ins['text'] = opts.positive;
      else if ('prompt' in ins) ins['prompt'] = opts.positive;
      else {
        ins['text'] = opts.positive;
        warnings.push('positive_input_unknown: text fallback');
      }
    } else {
      warnings.push('positive_text_node_not_found: 正向提示词没写进任何节点');
    }
  }
  if (typeof opts.negative === 'string') {
    if (negId && next[negId]) {
      const ins = next[negId].inputs;
      if ('text' in ins) ins['text'] = opts.negative;
      else if ('negative_prompt' in ins) ins['negative_prompt'] = opts.negative;
      else if (negId === posId && 'text' in ins) ins['text'] = opts.negative;
      else {
        // 单节点同时持有正负（Qwen 系）
        if ('negative_prompt' in next[negId].inputs) next[negId].inputs['negative_prompt'] = opts.negative;
        else warnings.push('negative_text_node_not_found');
      }
    } else {
      warnings.push('negative_text_node_not_found: 负向提示词没写进任何节点');
    }
  }

  // 尺寸：latent 节点，mapping 优先
  const latentId =
    nodeAt(mapping?.latent) ?? ids.find((id) => LATENT_SIZE_CLASSES.has(next[id].class_type));
  if (latentId) {
    const ins = next[latentId].inputs;
    if (typeof opts.width === 'number' && Number.isFinite(opts.width)) {
      if ('width' in ins) ins['width'] = Math.round(opts.width);
      else warnings.push('width_input_missing');
    }
    if (typeof opts.height === 'number' && Number.isFinite(opts.height)) {
      if ('height' in ins) ins['height'] = Math.round(opts.height);
      else warnings.push('height_input_missing');
    }
  } else if (typeof opts.width === 'number' || typeof opts.height === 'number') {
    warnings.push('empty_latent_not_found: 尺寸用模板默认值');
  }

  // 閲囨牱鍙傛暟
  if (sampler) {
    const ins = sampler.inputs;
    if (typeof opts.steps === 'number' && Number.isFinite(opts.steps)) {
      if ('steps' in ins) ins['steps'] = Math.round(opts.steps);
    }
    if (typeof opts.cfg === 'number' && Number.isFinite(opts.cfg)) {
      if ('cfg' in ins) ins['cfg'] = opts.cfg;
    }
    if (typeof opts.seed === 'number' && Number.isFinite(opts.seed)) {
      if ('seed' in ins) ins['seed'] = Math.round(opts.seed);
      else if ('noise_seed' in ins) ins['noise_seed'] = Math.round(opts.seed);
      else warnings.push('warning');
    }
    if (typeof opts.sampler === 'string' && opts.sampler) {
      if ('sampler_name' in ins) ins['sampler_name'] = opts.sampler;
      else warnings.push('warning');
    }
    if (typeof opts.denoise === 'number' && Number.isFinite(opts.denoise)) {
      if ('denoise' in ins) ins['denoise'] = opts.denoise;
      else warnings.push('warning');
    }
  } else if (
    opts.steps !== undefined ||
    opts.cfg !== undefined ||
    opts.seed !== undefined ||
    opts.sampler ||
    opts.denoise !== undefined
  ) {
    warnings.push('ksampler_not_found: 閲囨牱鍙傛暟娌″啓杩涗换浣曡妭鐐?');
  }

  // 图片路径：mapping.loadImages 里的每个节点都写；无映射时写入全部 LoadImage
  if (typeof opts.imagePath === 'string' && opts.imagePath) {
    const abs = resolve(opts.imagePath);
    const mapped = (mapping?.loadImages ?? []).filter((id) => Boolean(next[id]));
    const loaders = mapped.length ? mapped : byClass('LoadImage');
    if (!loaders.length) {
      warnings.push('load_image_not_found: 工作流里没有 LoadImage，图片路径没用上');
    } else {
      for (const id of loaders) next[id].inputs['image'] = abs;
    }
  }

  Object.defineProperty(next, 'warnings', { value: warnings, enumerable: false, configurable: true, writable: false });
  return next as InjectResult;
}

// ── 7. 权限 ──────────────────────────────────────────────────────────────────

export function canUseComfy(
  values: Record<string, unknown>,
  ctx: { mode?: string; platform?: string; sessionId?: string; userId?: string; isOwner?: boolean },
): PermissionResult {
  const isVideo = ctx.mode === 'video';
  const category: 'image' | 'video' = isVideo ? 'video' : 'image';

  if (values['comfy.enabled'] !== true) {
    return { allowed: false, reason: 'comfy_disabled: ComfyUI 总开关关着，先在设置里打开', category };
  }
  if (!isVideo && values['comfy.allowImage'] === false) {
    return { allowed: false, reason: 'image_disabled: 画图能力被单独关掉了（comfy.allowImage）', category };
  }
  if (isVideo && values['comfy.allowVideo'] !== true) {
    return { allowed: false, reason: 'video_disabled: 生成视频还没开放（comfy.allowVideo 未开启）', category };
  }

  if (ctx.isOwner === true) return { allowed: true, reason: 'owner', category };

  const perm = String(values['comfy.permission'] ?? 'owner_only');
  // 2026-11-28：新增「所有人可用」——主人明确要求画图对普通网友开放，只把唱歌留给创建者
  if (perm === 'everyone' || perm === 'all') {
    return { allowed: true, reason: 'everyone', category };
  }
  if (perm === 'allowlist') {
    const raw = String(values['comfy.allowList'] ?? '');
    const entries = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const platform = String(ctx.platform ?? '').trim();
    const candidates = [
      platform && ctx.sessionId ? `${platform}:${ctx.sessionId}` : '',
      platform && ctx.userId ? `${platform}:${ctx.userId}` : '',
      ctx.userId ? String(ctx.userId) : '',
    ].filter(Boolean);
    if (candidates.some((c) => entries.includes(c))) return { allowed: true, reason: 'allowlist_hit', category };
    return { allowed: false, reason: 'not_in_allowlist: 你不在ComfyUI 白名单里', category };
  }

  return { allowed: false, reason: 'owner_only: 画图目前只对主用户开放', category };
}

// ── 主模型卸载恢复（LM Studio）─────────────────────────────────────────────

export interface MainModelInfo {
  local: boolean;
  baseUrl: string;
  model: string;
  contextWindow: number;
}

export async function mainModelInfo(values: Record<string, unknown>): Promise<MainModelInfo> {
  try {
    const mod = await import('./settings.ts');
    const p = mod.activeProvider(values);
    const baseUrl = String(p.baseUrl ?? '');
    const local = /127\.0\.0\.1:1234|localhost:1234|\[::1\]:1234/.test(baseUrl);
    return { local, baseUrl, model: String(p.model ?? ''), contextWindow: Number(p.contextWindow ?? 32768) };
  } catch {
    return { local: false, baseUrl: '', model: '', contextWindow: 32768 };
  }
}

export function runLms(args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolveP) => {
    const tryOnce = (bin: string, next?: () => void) => {
      execFile(bin, args, { timeout: timeoutMs, windowsHide: true, shell: false }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT' && next) {
          next();
          return;
        }
        const text = `${stdout ?? ''}${stderr ?? ''}`.trim();
        resolveP({ ok: !err, out: text || (err ? String(err.message) : '') });
      });
    };
    tryOnce('lms.exe', () => tryOnce('lms', undefined));
  });
}

function runTask(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolveP) => {
    execFile('tasklist.exe', args, { timeout: timeoutMs, windowsHide: true }, (_err, stdout) => resolveP(String(stdout ?? '')));
  });
}

async function killLlamaServer(): Promise<boolean> {
  // lms unload 有时返回成功，但 llama-server 进程还在（LM Studio 的JIT 重载）。  // 生成视频需要30GB+ 的模型常驻，必须确认它真的退出。
  const before = await runTask(['/FI', 'IMAGENAME eq llama-server.exe'], 10_000);
  if (!/llama-server/i.test(before)) return false;
  await new Promise((r) => setTimeout(r, 1200));
  await new Promise<void>((resolveP) => {
    execFile('taskkill.exe', ['/F', '/IM', 'llama-server.exe'], { timeout: 20_000, windowsHide: true }, () => resolveP());
  });
  return true;
}

export async function unloadMainModel(info: MainModelInfo): Promise<{ ok: boolean; detail: string }> {
  if (!info.local) return { ok: false, detail: '主模型不是本地服务，跳过卸载' };
  // 2026-11-21 分发适配：只有 LM Studio 能用 lms CLI 卸；
  // Ollama 用官方 keep_alive=0；llama.cpp / vLLM 的模型跟服务进程绑死，应用没法单独让它让位。
  try {
    const { probeBackend, unloadBackendModel } = await import('./backend.ts');
    const be = await probeBackend(info.baseUrl, info.model);
    if (be.kind === 'ollama') {
      const r = await unloadBackendModel(be, info.model);
      return { ok: r.ok, detail: r.detail };
    }
    if (be.kind !== 'lmstudio' && be.kind !== 'unknown') {
      return {
        ok: false,
        detail: `${be.label}：模型跟服务进程绑死，应用无法单独卸载（要腾显存只能先停掉该服务，或在设置里改用 LM Studio / Ollama）`,
      };
    }
  } catch {
    /* 探测失败就按 LM Studio 的老路径走，至少行为不变 */
  }
  const one = info.model ? await runLms(['unload', info.model], 60_000) : { ok: false, out: 'no_model' };
  let detail: string;
  let ok = false;
  if (one.ok) {
    ok = true;
    detail = `lms unload ${info.model}`;
  } else {
    const all = await runLms(['unload', '--all'], 60_000);
    ok = all.ok;
    detail = all.ok ? 'lms unload --all' : 'lms unload 失败';
  }
  // 兜底：不管 lms 说什么，只要进程还在就杀掉，确保 Comfy 拿到完整显存/内存。
  try {
    if (await killLlamaServer()) detail += ' / 已强制结束 llama-server';
  } catch { /* 忽略 */ }
  return { ok, detail };
}

export async function reloadMainModel(info: MainModelInfo): Promise<{ ok: boolean; detail: string }> {
  if (!info.local || !info.model) return { ok: false, detail: '无需恢复（非本地模型）' };
  // Ollama / vLLM / llama.cpp 都是「请求来了自己装」或「进程常驻」，不需要应用装回。
  try {
    const { probeBackend } = await import('./backend.ts');
    const be = await probeBackend(info.baseUrl, info.model);
    if (be.kind !== 'lmstudio' && be.kind !== 'unknown') {
      return { ok: true, detail: `${be.label} 自己按需加载，应用不装回` };
    }
  } catch {
    /* 探测失败就按原逻辑 */
  }
  const loaded = async (): Promise<boolean> => {
    const ps = await runLms(['ps'], 20_000);
    return ps.ok && ps.out.includes(info.model);
  };
  // 与 provider.ensureModelLoaded 共用机器级单飞锁：唱完重载 / 聊天预加载并发时不能双载。
  return withLmsLoadLock(async () => {
    if (await loaded()) return { ok: true, detail: `已加载：${info.model}` };
    // 单模型原则：重载前卸掉任何别的模型/重复副本，避免两份权重同时占提交内存。
    try {
      const { enforceSingleModel } = await import('./provider.ts');
      await enforceSingleModel(info.model);
    } catch { /* 卸不掉也继续尝试 load，失败会按 allocate 分支重试 */ }
    const r = await runLms(
      ['load', info.model, '--gpu', 'max', '-c', String(Math.max(1024, Math.round(info.contextWindow))), '-y'],
      LMS_LOAD_TIMEOUT_MS,
    );
    // lms load 可能先返回（异步加载）或返回非零但模型仍在加载：轮询 ps 直到模型真的出现
    const t0 = Date.now();
    while (Date.now() - t0 < 180_000) {
      if (await loaded()) return { ok: true, detail: r.ok ? `lms load ${info.model}` : `已加载（lms load 返回非零）：${info.model}` };
      await new Promise((res) => setTimeout(res, 3000));
    }
    return { ok: false, detail: r.out.slice(0, 200) };
  });
}

async function vramFreeMB(url: string): Promise<number | undefined> {
  try {
    const r = await http(`${url}/system_stats`, { timeoutMs: 6000 });
    const j = (r.json ?? {}) as Record<string, any>;
    const devs = Array.isArray(j['devices']) ? (j['devices'] as Array<Record<string, unknown>>) : [];
    const d0 = devs[0];
    if (!d0) return undefined;
    return mb(Number(d0['vram_free'] ?? 0));
  } catch {
    return undefined;
  }
}

async function vramUsedMB(url: string): Promise<number | undefined> {
  try {
    const r = await http(`${url}/system_stats`, { timeoutMs: 6000 });
    const j = (r.json ?? {}) as Record<string, any>;
    const devs = Array.isArray(j['devices']) ? (j['devices'] as Array<Record<string, unknown>>) : [];
    const d0 = devs[0];
    if (!d0) return undefined;
    const total = Number(d0['vram_total'] ?? 0);
    const free = Number(d0['vram_free'] ?? 0);
    return mb(Math.max(0, total - free));
  } catch {
    return undefined;
  }
}

// ── 6. 生成编排 ──────────────────────────────────────────────────────────────

/** 模板里的 checkpoint 缺失/未安装时，用 live object_info 自动补齐或换架构模板 */
async function ensureModelsStrict(
  api: ApiWorkflow,
  url: string,
  warnings: string[],
): Promise<{ ok: boolean; reason?: string; api: ApiWorkflow }> {
  const ids = Object.keys(api);
  const ckptIds = ids.filter((id) => api[id].class_type === 'CheckpointLoaderSimple');
  const ckptInstalled = await comboOptions(url, 'CheckpointLoaderSimple', 'ckpt_name');

  for (const id of ckptIds) {
    const cur = String(api[id].inputs['ckpt_name'] ?? '');
    if (!ckptInstalled.length) {
      return { ok: false, reason: 'no_checkpoint_installed', api };
    }
    if (!cur) {
      api[id].inputs['ckpt_name'] = ckptInstalled[0];
      warnings.push('checkpoint_autofill');
    } else if (!ckptInstalled.includes(cur)) {
      warnings.push('warning');
    }
  }

  // 未走 checkpoint 的架构模板：把 UNET/CLIP/VAE 的占位名换成真实值
  const unetIds = ids.filter((id) => api[id].class_type === 'UNETLoader');
  if (unetIds.length) {
    const unets = await comboOptions(url, 'UNETLoader', 'unet_name');
    for (const id of unetIds) {
      const cur = String(api[id].inputs['unet_name'] ?? '');
      if (cur && unets.includes(cur)) continue;
      const pick = unets.find((u) => cur && u.includes(cur.slice(0, 6))) ?? unets[0];
      if (!pick) return { ok: false, reason: 'no_diffusion_model_installed', api };
      api[id].inputs['unet_name'] = pick;
      warnings.push('warning');
    }
  }
  const clipIds = ids.filter((id) => api[id].class_type === 'CLIPLoader');
  if (clipIds.length) {
    const clips = await comboOptions(url, 'CLIPLoader', 'clip_name');
    for (const id of clipIds) {
      const cur = String(api[id].inputs['clip_name'] ?? '');
      if (cur && clips.includes(cur)) continue;
      const pick = clips.find((c) => cur && c.includes(cur.slice(0, 5))) ?? clips[0];
      if (!pick) return { ok: false, reason: 'no_text_encoder_installed', api };
      api[id].inputs['clip_name'] = pick;
      warnings.push('warning');
    }
  }
  const vaeIds = ids.filter((id) => api[id].class_type === 'VAELoader');
  if (vaeIds.length) {
    const vaes = await comboOptions(url, 'VAELoader', 'vae_name');
    for (const id of vaeIds) {
      const cur = String(api[id].inputs['vae_name'] ?? '');
      if (cur && vaes.includes(cur)) continue;
      const pick = vaes.find((v) => cur && v.includes(cur.slice(0, 8))) ?? vaes[0];
      if (!pick) return { ok: false, reason: 'no_vae_installed', api };
      api[id].inputs['vae_name'] = pick;
      warnings.push('warning');
    }
  }
  return { ok: true, api };
}

/**
 * 模型可用性校验的包装：object_info 拉不到（ComfyUI 没起来/ 地址错）。*不冒充“缺模型。*。 * 跳过校验并留 warning，让后面的POST /prompt 如实报comfy_unreachable。 */
async function ensureModels(
  api: ApiWorkflow,
  url: string,
  warnings: string[],
): Promise<{ ok: boolean; reason?: string; api: ApiWorkflow }> {
  try {
    return await ensureModelsStrict(api, url, warnings);
  } catch (e) {
    warnings.push('object_info_unavailable');
    return { ok: true, api };
  }
}

/** 从history.outputs 收集所有产物引。*/
function collectOutputRefs(outputs: unknown): Array<{ filename: string; subfolder: string; type: string }> {
  const out: Array<{ filename: string; subfolder: string; type: string }> = [];
  const seen = new Set<string>();
  const push = (it: unknown) => {
    if (!it || typeof it !== 'object') return;
    const o = it as Record<string, unknown>;
    const filename = typeof o['filename'] === 'string' ? o['filename'] : '';
    if (!filename) return;
    const subfolder = typeof o['subfolder'] === 'string' ? o['subfolder'] : '';
    const type = typeof o['type'] === 'string' ? o['type'] : 'output';
    const key = `${type}/${subfolder}/${filename}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ filename, subfolder, type });
  };
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || !v) return;
    if (Array.isArray(v)) {
      for (const it of v) {
        if (it && typeof it === 'object' && typeof (it as Record<string, unknown>)['filename'] === 'string') push(it);
        else walk(it, depth + 1);
      }
      return;
    }
    if (typeof v === 'object') {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (k === 'images' || k === 'gifs' || k === 'videos' || k === 'video' || k === 'animated' || k === 'audio' || k === 'files') {
          walk(val, depth + 1);
        } else if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    }
  };
  if (outputs && typeof outputs === 'object') {
    for (const val of Object.values(outputs as Record<string, unknown>)) walk(val, 0);
  }
  return out;
}

/**
 * 给已成型的工作流尾部接一级超分：
 * SaveImage ← ImageScale（拉回目标长边）← ImageUpscaleWithModel ← UpscaleModelLoader
 * 纯后处理，不改采样 latent；放大模型本机没有就跳过并记 warning，不让整张图失败。
 */
async function addUpscaleStage(
  url: string,
  api: ApiWorkflow,
  opts: { model: string; targetLongSide: number; width: number; height: number; warnings: string[] },
): Promise<{ model: string; width: number; height: number } | null> {
  let available: string[] = [];
  try {
    const r = await http(`${url}/models/upscale_models`, { timeoutMs: 8000 });
    if (Array.isArray(r.json)) available = r.json.map((x) => String(x));
  } catch {
    available = [];
  }
  if (!available.includes(opts.model)) {
    opts.warnings.push(`upscale_model_missing:${opts.model}`);
    return null;
  }
  const longSide = Math.max(opts.width, opts.height, 1);
  const scale = opts.targetLongSide / longSide;
  if (scale <= 1.01) return null;
  const outW = Math.max(64, Math.round((opts.width * scale) / 8) * 8);
  const outH = Math.max(64, Math.round((opts.height * scale) / 8) * 8);
  let seq = 900;
  const nextId = (): string => {
    while (api[`${seq}`]) seq += 1;
    const id = `${seq}`;
    seq += 1;
    return id;
  };
  const savers = Object.entries(api).filter(([, n]) => /^SaveImage/.test(n.class_type));
  let touched = 0;
  for (const [, saver] of savers) {
    const link = saver.inputs['images'];
    if (!Array.isArray(link) || link.length < 2) continue;
    const modelId = nextId();
    const applyId = nextId();
    const resizeId = nextId();
    api[modelId] = { class_type: 'UpscaleModelLoader', inputs: { model_name: opts.model }, _meta: { title: 'Load Upscale Model' } };
    api[applyId] = {
      class_type: 'ImageUpscaleWithModel',
      inputs: { upscale_model: [modelId, 0], image: [String(link[0]), Number(link[1])] },
      _meta: { title: 'Upscale' },
    };
    api[resizeId] = {
      class_type: 'ImageScale',
      inputs: { image: [applyId, 0], upscale_method: 'lanczos', width: outW, height: outH, crop: 'disabled' },
      _meta: { title: 'Upscale Resize' },
    };
    saver.inputs['images'] = [resizeId, 0];
    touched += 1;
  }
  if (!touched) return null;
  return { model: opts.model, width: outW, height: outH };
}

/**
 * 二采（detail pass）：在已解码图上再走一次低 denoise 的 KSampler，补细节。
 * 不重排主工作流：VAEDecode → VAEEncode → KSampler(denoise≈0.35) → VAEDecode → SaveImage。
 * 只在文生图、且工作流里有标准 VAEDecode/KSampler 时启用；视频/未知图跳过。
 */
function addDetailPass(
  api: ApiWorkflow,
  opts: { steps: number; cfg: number; sampler: string; seed: number; warnings: string[] },
): { steps: number; denoise: number } | null {
  let seq = 700;
  const nextId = (): string => {
    while (api[`${seq}`]) seq += 1;
    const id = `${seq}`;
    seq += 1;
    return id;
  };
  const samplerEntry = Object.entries(api).find(([, n]) => /^KSampler/.test(n.class_type));
  if (!samplerEntry) {
    opts.warnings.push('detail_pass_skipped:ksampler_not_found');
    return null;
  }
  const sIn = samplerEntry[1].inputs;
  const model = sIn['model'];
  const positive = sIn['positive'];
  const negative = sIn['negative'];
  if (!Array.isArray(model) || !Array.isArray(positive)) {
    opts.warnings.push('detail_pass_skipped:conditioning_not_found');
    return null;
  }
  const savers = Object.entries(api).filter(([, n]) => /^SaveImage/.test(n.class_type));
  let touched = 0;
  for (const [, saver] of savers) {
    const link = saver.inputs['images'];
    if (!Array.isArray(link) || link.length < 2) continue;
    const dec = api[String(link[0])];
    if (!dec || !/^VAEDecode/.test(dec.class_type) || !Array.isArray(dec.inputs['vae'])) continue;
    const vae = dec.inputs['vae'];
    const encodeId = nextId();
    const detailId = nextId();
    const decodeId = nextId();
    api[encodeId] = {
      class_type: 'VAEEncode',
      inputs: { pixels: [String(link[0]), 0], vae },
      _meta: { title: 'Detail Encode' },
    };
    api[detailId] = {
      class_type: 'KSampler',
      inputs: {
        model,
        positive,
        negative: Array.isArray(negative) ? negative : positive,
        latent_image: [encodeId, 0],
        seed: opts.seed + 1,
        control_after_generate: 'fixed',
        steps: Math.max(8, Math.min(24, Math.round(opts.steps / 2))),
        cfg: opts.cfg,
        sampler_name: opts.sampler || 'euler',
        scheduler: String(sIn['scheduler'] ?? 'normal'),
        denoise: 0.35,
      },
      _meta: { title: 'Detail Pass' },
    };
    api[decodeId] = {
      class_type: 'VAEDecode',
      inputs: { samples: [detailId, 0], vae },
      _meta: { title: 'Detail Decode' },
    };
    saver.inputs['images'] = [decodeId, 0];
    touched += 1;
  }
  if (!touched) {
    opts.warnings.push('detail_pass_skipped:vaedecode_not_found');
    return null;
  }
  return { steps: Math.max(8, Math.min(24, Math.round(opts.steps / 2))), denoise: 0.35 };
}

/** 从 history.status 里抽错误文本 */
function errorFromHistory(entry: Record<string, unknown>): string {
  const status = (entry['status'] ?? {}) as Record<string, unknown>;
  const msgs = Array.isArray(status['messages']) ? (status['messages'] as unknown[]) : [];
  for (const m of msgs) {
    if (!Array.isArray(m) || m.length < 2) continue;
    if (String(m[0]) !== 'execution_error') continue;
    const d = (m[1] ?? {}) as Record<string, unknown>;
    const nodeType = String(d['node_type'] ?? d['node_id'] ?? '');
    const msg = String(d['exception_message'] ?? d['exception_type'] ?? 'unknown');
    return `node_error:${nodeType}:${msg}`.slice(0, 400);
  }
  if (status['status_str'] === 'error') return 'execution_error';
  return '';
}

/**
 * 把本地图片送进 ComfyUI 的input 目录，返回可直接写进 LoadImage.image 的引用。 *
 * 注意：新版ComfyUI 的LoadImage 会做 `is_within_directory` 校验。*绝对路径….. 一律拒。*
 * （实测0.40.0 直接 400 Custom validation failed）。所以走官方 /upload/image 拿句柄，
 * 失败时退回绝对路径并留warning（老版的ComfyUI 接受绝对路径）。 */
/** 等 ComfyUI 真正能接请求：ensureComfy 拉起后端口往往还要几秒才 listen，太早上传会 fetch failed。 */
async function waitComfyReady(url: string, budgetMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  let delay = 600;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(3000, Math.round(delay * 1.4));
  }
  return false;
}

async function uploadImageForLoadImage(url: string, imagePath: string, warnings: string[]): Promise<string | null> {
  const abs = resolve(imagePath);
  let lastErr = '';
  try {
    const buf = await readFile(abs);
    const safeName = basename(abs).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'input.png';
    // ComfyUI 可能刚被拉起/正在加载模型，上传接口会短暂 5xx 或连接被拒：重试三次再放弃。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const form = new FormData();
        form.set('image', new Blob([new Uint8Array(buf)]), safeName);
        form.set('overwrite', 'true');
        const res = await fetch(`${url}/upload/image`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(120_000),
        });
        const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.ok && j && typeof j['name'] === 'string' && j['name']) {
          const sub = typeof j['subfolder'] === 'string' ? j['subfolder'] : '';
          return sub ? `${sub}/${String(j['name'])}` : String(j['name']);
        }
        lastErr = `upload ${res.status}`;
      } catch (e) {
        lastErr = (e as Error)?.message ?? String(e);
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
    warnings.push(`image_upload_failed: ${lastErr || 'unknown'}（${basename(abs)}）`);
    return null;
  } catch (e) {
    warnings.push(`image_upload_failed: ${(e as Error)?.message ?? String(e)}（${basename(abs)}）`);
    return null;
  }
}

/** 从/prompt 400 里的第一条节点错。*/
function errorFromPromptResponse(json: unknown): string {
  const j = (json ?? {}) as Record<string, any>;
  const ne = j['node_errors'];
  if (ne && typeof ne === 'object') {
    for (const [nodeId, val] of Object.entries(ne as Record<string, any>)) {
      const errs = Array.isArray(val?.errors) ? val.errors : [];
      const first = errs[0];
      if (first) return `invalid_workflow:${nodeId}:${first.class_type ?? ''}:${first.message ?? ''}`.slice(0, 400);
    }
  }
  const err = j['error'];
  if (err) return `invalid_workflow:${typeof err === 'string' ? err : JSON.stringify(err)}`.slice(0, 400);
  return '';
}

async function generateComfyInner(engine: EngineLike, opts: GenerateOpts): Promise<GenerateResult> {
  const t0 = Date.now();
  const values = (await engine.settings.load()).values as Record<string, unknown>;
  const url = baseUrlOf(values);
  lastComfyUrl = url;
  const isVideo = opts.mode === 'video';
  const category: 'image' | 'video' = isVideo ? 'video' : 'image';
  const warnings: string[] = [];
  const meta: Record<string, unknown> = { mode: opts.mode, url, title: opts.title ?? '', jobTag: opts.jobTag ?? '' };

  // (a) 权限：不放行就立刻返回，绝不碰模型/ ComfyUI
  const perm = canUseComfy(values, {
    mode: opts.mode,
    platform: opts.platform,
    sessionId: opts.sessionId,
    userId: opts.userId,
    isOwner: opts.isOwner,
  });
  meta['permission'] = perm.reason;
  if (!perm.allowed) {
    return {
      ok: false,
      reason: `permission_denied:${perm.reason.split(':')[0]}`,
      ms: Date.now() - t0,
      permission: { allowed: false, reason: perm.reason },
      warnings,
      meta,
    };
  }

  // 权限通过后再做“这条请求本身合理吗”的检。
  if (opts.mode === 'img2img' && !opts.imagePath) {
    return {
      ok: false,
      reason: 'image_path_required',
      ms: Date.now() - t0,
      permission: { allowed: true, reason: perm.reason },
      warnings,
      meta,
    };
  }

  // 冷启动竞态：ComfyUI 被现场拉起时端口要几秒才 listen，而后面选模板(/object_info)、
  // 上传参考图、查放大模型都发生在提交之前——必须先确保后端真的能接请求。
  if (values['comfy.autoStart'] !== false) {
    try {
      const { ensureComfy } = await import('./services.ts');
      const up0 = await ensureComfy(values);
      meta['comfyStart'] = up0.detail;
      if (!up0.ok) {
        return { ok: false, reason: `comfy_start_failed:${up0.detail}`, ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, warnings, meta };
      }
      if (!(await waitComfyReady(url))) {
        return { ok: false, reason: 'comfy_not_ready:端口还没起来，稍后重试', ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, warnings, meta };
      }
    } catch {
      /* 启动器不可用就按原路径继续 */
    }
  }

  // (b) pick and load workflow: explicit name > settings default > auto picker
  let picked: PickWorkflowResult | undefined;
  if (!opts.workflowName) {
    const settingKey = opts.mode === 'img2img' ? 'comfy.workflowImg2Img' : 'comfy.workflowText2Img';
    const wantedName = !isVideo ? String(values[settingKey] ?? '').trim() : '';
    if (wantedName && existsSync(join(comfyWorkflowDir(engine), `${slugify(wantedName)}.json`))) {
      picked = { ok: true, name: slugify(wantedName), source: 'saved', family: undefined, candidates: 1 };
    } else {
      picked = await pickWorkflowFor(engine, {
        mode: opts.mode,
        family: opts.family,
        // 视频没给源图也没给形象图：优先选不需要 LoadImage 的模板（否则必然是"图片不存在"）
        imageFree: isVideo && !opts.imagePath && !opts.identityImage,
      });
      if (!picked.ok) {
        const reason = isVideo && !opts.family ? 'no_video_workflow' : picked.reason ?? 'model_missing';
        meta['pick'] = { ok: false, reason: picked.reason, candidates: picked.candidates };
        return {
          ok: false,
          reason,
          ms: Date.now() - t0,
          permission: { allowed: true, reason: perm.reason },
          warnings,
          meta,
        };
      }
    }
    meta['pick'] = { ok: true, name: picked.name, family: picked.family, source: picked.source };
  }

  const loaded = await loadWorkflowFor(engine, opts, picked);
  if (!loaded.ok || !loaded.api) {
    return {
      ok: false,
      reason: loaded.reason ?? 'workflow_unavailable',
      ms: Date.now() - t0,
      permission: { allowed: true, reason: perm.reason },
      warnings,
      meta,
    };
  }
  let api: ApiWorkflow = loaded.api;
  meta['workflow'] = loaded.source ?? '';
  const effectiveWorkflowName = String(picked?.name ?? opts.workflowName ?? '').replace(/\.json$/, '');
  meta['workflowName'] = effectiveWorkflowName;

  // 节点映射 sidecar：存过就以它为准（用户手工改过的）负提示词节点不能被自动推断覆盖）
  let wfMapping: WorkflowMapping | undefined;
  if (effectiveWorkflowName && (opts.workflowName || picked?.source === 'saved')) {
    const saved = await getWorkflowMapping(engine, effectiveWorkflowName);
    if (saved) wfMapping = saved;
  }
  const mappingSource: MappingSource = wfMapping ? 'saved' : 'auto';
  meta['mappingSource'] = mappingSource;
  if (wfMapping) meta['mapping'] = wfMapping;

  if (isVideo && !summarizeWorkflow(api).videoNodes.length) {
    return {
      ok: false,
      reason: 'no_video_workflow',
      ms: Date.now() - t0,
      permission: { allowed: true, reason: perm.reason },
      warnings,
      meta,
    };
  }

  // 模型可用性：无checkpoint 时（本机常见）退回同架构内置模板，绝不瞎猜模型名
  const insured = await ensureModels(api, url, warnings);
  if (!insured.ok) {
    // 内置模板 + 本机没有 checkpoint 时试架构兜底模板（名字仍然全部取自 live object_info。
    const base = opts.mode === 'img2img' ? 'img2img' : 'text2img';
    const alt = comfyAssetPath(`${base}-qwen.json`);
    if (insured.reason === 'no_checkpoint_installed' && !opts.workflowName && existsSync(alt)) {
      const parsedAlt = parseWorkflowJson(await readFile(alt, 'utf8'));
      if (parsedAlt.ok) {
        const insuredAlt = await ensureModels(parsedAlt.api, url, warnings);
        if (insuredAlt.ok) {
          api = parsedAlt.api;
          meta['workflow'] = `builtin:${base}-qwen(fallback)`;
          meta['workflowName'] = `${base}-qwen`;
          warnings.push('checkpoint_missing_fallback: 本机没有 SD/SDXL checkpoint，改用已安装的扩散模型模型');
        } else {
          return {
            ok: false,
            reason: insuredAlt.reason ?? 'model_unavailable',
            ms: Date.now() - t0,
            permission: { allowed: true, reason: perm.reason },
            warnings,
            meta,
          };
        }
      } else {
        return {
          ok: false,
          reason: insured.reason,
          ms: Date.now() - t0,
          permission: { allowed: true, reason: perm.reason },
          warnings,
          meta,
        };
      }
    } else {
      return {
        ok: false,
        reason: insured.reason ?? 'model_unavailable',
        ms: Date.now() - t0,
        permission: { allowed: true, reason: perm.reason },
        warnings,
        meta,
      };
    }
  } else {
    api = insured.api;
  }
  if (isVideo && !summarizeWorkflow(api).videoNodes.length) {
    return {
      ok: false,
      reason: 'no_video_workflow',
      ms: Date.now() - t0,
      permission: { allowed: true, reason: perm.reason },
      warnings,
      meta,
    };
  }

  // 生效的映射与未知节点（随返回值出去，UI 直接展示。
  const effective = summarizeWorkflow(api, wfMapping);
  meta['mapping'] = effective.mapping;
  meta['mappingSource'] = mappingSource;
  meta['family'] = effective.modelFamily;
  meta['purpose'] = effective.purpose;
  if (effective.unknownNodes.length) meta['unknownNodes'] = effective.unknownNodes;

  // 三层默认值：请求 > engine 设置 > data/comfy-defaults.json > 内置
  const resolvedDefaults = await loadComfyDefaults(engine, values);
  const def = resolvedDefaults.defaults;
  meta['defaults'] = resolvedDefaults.sources;
  const num = (v: unknown, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const rp = {
    width: Math.round(num(opts.width ?? def.width, def.width)),
    height: Math.round(num(opts.height ?? def.height, def.height)),
    steps: Math.round(num(opts.steps ?? def.steps, def.steps)),
    cfg: num(opts.cfg ?? def.cfg, def.cfg),
    sampler: String(opts.sampler ?? def.sampler),
    seed:
      typeof opts.seed === 'number' && Number.isFinite(opts.seed)
        ? Math.round(opts.seed)
        : Math.floor(Math.random() * 2 ** 31),
  };
  // Qwen Image 2.1 官方路径用cfg=1（蒸馏式），硬套 defaultCfg=7 会把画面打坏。  // 调用方没传cfg 且模板自己带 cfg 时，尊重模板值，并把这件事说清楚。
  // Qwen Image 系列走 CFG=1 的蒸馏路径：模板里声明的 cfg 永远优先于全局 defaultCfg。
  // 调用方显式传 cfg（例如设置里的 comfy.defaultCfg=7）时也不采信——实测同一 seed 下
  // cfg=7 细节明显发糊、血肉质感丢失，cfg=3 光影变平，只有模板的 cfg=1 是正常画质。
  if (effective.modelFamily === 'qwen') {
    const cfgFromTemplate = typeof effective.cfg === 'number' && effective.cfg > 0 ? effective.cfg : 1;
    if (Math.abs(rp.cfg - cfgFromTemplate) > 1e-6) {
      warnings.push('cfg_overridden_for_qwen');
      meta['cfg_requested'] = rp.cfg;
    }
    rp.cfg = cfgFromTemplate;
  }
  // Qwen 原生训练分辨率 1024：调用方没给尺寸时不要落回全局 768（768 明显丢细节）。
  if (effective.modelFamily === 'qwen') {
    if (opts.width === undefined && rp.width < 1024) rp.width = Math.max(1024, def.width);
    if (opts.height === undefined && rp.height < 1024) rp.height = Math.max(1024, def.height);
  }
  // denoise 只对图生图有意义：文生图保持模板的1，否则会画成半成。
  const denoiseInject =
    typeof opts.denoise === 'number' && Number.isFinite(opts.denoise)
      ? opts.denoise
      : opts.mode === 'img2img'
        ? def.denoise
        : undefined;
  const denoiseFinal = denoiseInject ?? 1;

  // (c) 娉ㄥ叆鍙橀噺
  const injected = injectParams(
    api,
    {
      positive: opts.prompt,
      negative: opts.negative,
      width: rp.width,
      height: rp.height,
      steps: rp.steps,
      cfg: rp.cfg,
      seed: rp.seed,
      sampler: rp.sampler,
      denoise: denoiseInject,
      imagePath: opts.imagePath,
    },
    wfMapping,
  );
  warnings.push(...injected.warnings);
  const promptApi: ApiWorkflow = injected;

  // 图生图：把图片上传成 ComfyUI 的input 句柄（新版LoadImage 拒绝绝对路径。
  if (opts.imagePath || opts.identityImage) {
    const loaders = Object.entries(promptApi).filter(([, n]) => n.class_type === 'LoadImage');
    const encoders = Object.entries(promptApi).filter(([, n]) => n.class_type === 'TextEncodeQwenImage21');
    if (loaders.length || encoders.length) {
      const handle = opts.imagePath ? await uploadImageForLoadImage(url, opts.imagePath, warnings) : '';
      const idHandle = opts.identityImage ? await uploadImageForLoadImage(url, opts.identityImage, warnings) : '';
      if (handle || idHandle) {
        loaders.forEach(([, node], idx) => {
          node.inputs['image'] = idx === 0 && idHandle ? idHandle : (handle || idHandle);
        });
        if (idHandle) {
          meta['identityHandle'] = idHandle;
          for (const [, node] of encoders) node.inputs['images'] = [idHandle];
        }
        if (handle) meta['imageHandle'] = handle;
        warnings.push('warning');
      } else {
        warnings.push('image_referenced_by_abs_path: 上传失败，已退回绝对路径（仅老版本ComfyUI 可用）');
      }
    }
  }
  if (isVideo && typeof opts.length === 'number' && Number.isFinite(opts.length)) {
    for (const [id, node] of Object.entries(promptApi)) {
      if ('length' in node.inputs && (VIDEO_CLASS_RE.test(node.class_type) || LATENT_SIZE_CLASSES.has(node.class_type))) {
        node.inputs['length'] = Math.round(opts.length);
      } else if (!('length' in node.inputs) && VIDEO_CLASS_RE.test(node.class_type)) {
        warnings.push('warning');
      }
    }
  }
  // 内置 H3 r2v 模板的 LoadImage 写死了 "ref-persona.png"。
  // 2026-11-27 复核发现的真回归：这个文件现在不随包分发，干净装机没上传形象图时，
  // ComfyUI 必然报「图片不存在」；而 README 还写着"不传也能用、不会报错"。
  // 处理：① 有形象图/源图就别覆盖（旧代码会把它盖回占位名，参考图白传）；
  //      ② 只有 r2v 这类真需要图、又一张都没有时，才用随包图（存在的话）；
  //      ③ 连随包图都没有 → 明确报错，绝不把注定失败的作业提交给 ComfyUI。
  if (isVideo && picked?.source === 'fallback' && /r2v/.test(String(picked.name ?? ''))) {
    const loaders = Object.entries(promptApi).filter(([, n]) => n.class_type === 'LoadImage');
    const already = Boolean(meta['identityHandle'] || meta['imageHandle']);
    if (loaders.length && !already) {
      const refAsset = comfyAssetPath('ref-persona.png');
      const handle = existsSync(refAsset) ? await uploadImageForLoadImage(url, refAsset, warnings) : null;
      if (!handle) {
        return {
          ok: false,
          reason:
            'ref_image_required: 这个视频工作流需要一张参考图。请先在「人格」页上传形象参考图，' +
            '或把 ref-persona.png 放进 ComfyUI 的 input 目录后重试（也可以改用不需要参考图的工作流）。',
          ms: Date.now() - t0,
          permission: { allowed: true, reason: perm.reason },
          warnings,
          meta,
        };
      }
      for (const [, node] of loaders) node.inputs['image'] = handle;
      warnings.push('warning');
    }
  }

  // (c2) 二采：Qwen/SDXL 文生图在解码后再做一次低 denoise 细化，补线稿/材质；视频跳过。
  // 默认关闭：先把「基础图 + 4x 放大」跑稳；二采会重绘，容易改脸，只在 comfy.detailPass=true 时做。
  if (!isVideo && values['comfy.detailPass'] === true) {
    const detail = addDetailPass(promptApi, {
      steps: rp.steps,
      cfg: rp.cfg,
      sampler: rp.sampler,
      seed: rp.seed,
      warnings,
    });
    if (detail) meta['detailPass'] = detail;
  }

  // (c2b) 出图后可选接一级超分：交付尺寸更耐看（4x 超分再拉回目标长边，纯像素后处理）
  if (!isVideo) {
    const upModel = String(values['comfy.upscaleModel'] ?? '4x-UltraSharp.pth').trim();
    const upTarget = Math.round(num(values['comfy.upscaleTarget'] ?? 2048, 2048));
    if (values['comfy.upscaleImage'] !== false && upModel) {
      const upApplied = await addUpscaleStage(url, promptApi, {
        model: upModel,
        targetLongSide: upTarget,
        width: rp.width,
        height: rp.height,
        warnings,
      });
      if (upApplied) {
        meta['upscale'] = upApplied;
        meta['delivered'] = { width: upApplied.width, height: upApplied.height };
      }
    }
  }

  // 实际生效的参数（随返回值出去：UI 可显示、审计可追溯、AI 回话可直接引用）
  meta['seed'] = rp.seed;
  meta['width'] = rp.width;
  meta['height'] = rp.height;
  meta['steps'] = rp.steps;
  meta['cfg'] = rp.cfg;
  meta['sampler'] = rp.sampler;
  meta['denoise'] = denoiseFinal;
  meta['prompt'] = opts.prompt;
  meta['negative'] = opts.negative ?? '';

  // (d) 卸载主模型
  const modelInfo = await mainModelInfo(values);
  const shouldSwap = values['comfy.unloadMainModel'] !== false;
  const swap: GenerateResult['swap'] = { model: modelInfo.model || undefined };
  const swapLockFile = join(rootOf(engine), 'runtime', 'comfy-swap.lock');
  if (shouldSwap && modelInfo.local) {
    // 生成期间禁止主模型被任何聊天/主动 tick 重新拉起：LM Studio 会在收到请求时    // 立刻 JIT 重载 27B，把刚腾出的 RAM/VRAM 又吃掉，ComfyUI 随即 bad allocation/abort。
  try {
      await writeFile(swapLockFile, JSON.stringify({ at: Date.now(), pid: process.pid, kind: 'media' }), 'utf8');
    } catch { /* 锁写不了也继续 */ }
    process.env.PERSONA_MAIN_MODEL_SWAPPING = '1';
    const u = await unloadMainModel(modelInfo);
    swap.unloaded = u.ok;
    swap.detail = u.detail;
  } else {
    swap.unloaded = false;
    swap.detail = shouldSwap ? '主模型不是本次LM Studio，未卸载' : 'comfy.unloadMainModel=false，未卸载';
  }

  // (d2) 视频大模型预检：H3 权重 20GB + 文本编码器 15GB，必须把主模型和 Comfy 缓存都腾空再提交。
  // 这一步是 2026-11-16 实测出来的：LM 还占着内存时 UNET 加载会报 HostBuffer.read_file_slice failed。
  if (isVideo) {
    const need = 16 * 1024 ** 3;
    const start = Date.now();
    while (Date.now() - start < 30_000 && freemem() < need) await new Promise((r) => setTimeout(r, 700));
    try {
      await http(`${url}/free`, { method: 'POST', body: { unload_models: true, free_memory: true }, timeoutMs: 20_000 });
    } catch { /* ComfyUI 不可达时交给后面提交报错 */ }
    const freeStart = Date.now();
    while (Date.now() - freeStart < 15_000 && freemem() < need) await new Promise((r) => setTimeout(r, 700));
    const ramMb = Math.round(freemem() / 1024 / 1024);
    meta['ramFreeMB'] = ramMb;
    if (ramMb < 12 * 1024) warnings.push('low_ram_for_video');
  }

  const timeoutMs = timeoutFor(values, category);
  const vramBefore = await vramUsedMB(url);

  let posted = false;
  let promptId = '';
  let ok = false;
  let reason: string | undefined;
  const files: string[] = [];

  try {
    // (e0) 主模型刚卸载，ComfyUI 后端可能已被内存压力挤死；先确认 8188 活着，再提交。
    if (values['comfy.autoStart'] !== false) {
      const { ensureComfy } = await import('./services.ts');
      const up = await ensureComfy(values);
      meta['comfyStart'] = up.detail;
      swap.detail = `${swap.detail ?? ''}${swap.detail ? ' / ' : ''}comfy:${up.detail}`;
      if (!up.ok) {
        return { ok: false, reason: `comfy_start_failed:${up.detail}`, ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
      }
      if (!(await waitComfyReady(url))) {
        return { ok: false, reason: 'comfy_not_ready:端口还没起来，稍后重试', ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
      }
    }
    // (e) 闃熷垪
    const clientId = `persona-${process.pid}-${Date.now().toString(36)}`;
    // SaveVideo 新版本把 filename_prefix / format 变成必填；旧工作流只有 video 输入，提交会被 400 拒绝。
    // 这里在提交前补齐，避免用户重新导工作流才能出视频。
    for (const node of Object.values(promptApi)) {
      const cls = node.class_type;
      const ins = node.inputs as Record<string, unknown>;
      // 老视频工作流里这些节点保存成空 inputs；新版 ComfyUI 会做必填校验，补默认值。
      if (cls === 'KSamplerSelect' && !String(ins.sampler_name ?? '').trim()) ins.sampler_name = String(opts.sampler ?? 'euler');
      if (cls === 'BasicScheduler') {
        if (!String(ins.scheduler ?? '').trim()) ins.scheduler = 'normal';
        if (!('steps' in ins)) ins.steps = Number(opts.steps ?? 20);
        if (opts.steps !== undefined) ins.steps = Math.max(1, Math.round(Number(opts.steps)));
        if (!('denoise' in ins)) ins.denoise = 1;
      }
      if (cls === 'RandomNoise' && !('noise_seed' in ins)) ins.noise_seed = Number(opts.seed ?? Math.floor(Math.random() * 1e9));
      if (cls === 'PrimitiveInt' && !('value' in ins)) ins.value = 20;
      if (cls === 'PrimitiveFloat' && !('value' in ins)) ins.value = Math.max(1, (Number(opts.length ?? 124) - 4) / 24);
      if (cls === 'PrimitiveFloat' && opts.length !== undefined && 'value' in ins) {
        // Duration 节点以秒为单位；工作流里的表达式 max(5, round(a*24)) 决定了最短 5 秒
        const secs = Math.round(Number(opts.length) / 24);
        if (Number.isFinite(secs) && secs >= 5) ins.value = Math.min(15, secs);
      }
      if (cls === 'PrimitiveBoolean' && !('value' in ins)) ins.value = false;
      // 视频模板把提示词存成 PrimitiveStringMultiline 的 widget 值；不覆盖就会一直用模板里那句示例。
      if (cls === 'PrimitiveStringMultiline' && !('value' in ins)) ins.value = String(opts.prompt ?? '');
      else if (isVideo && cls === 'PrimitiveStringMultiline' && String(opts.prompt ?? '').trim()) {
        ins.value = String(opts.prompt);
        meta['textInjected'] = node._meta?.title ?? 'PrimitiveStringMultiline';
      }
      if (cls === 'ComfyMathExpression' && !String(ins.expression ?? '').trim()) ins.expression = 'max(5, round(a * 24))';
      if (cls === 'MiniMaxH3ReferenceToVideo' && !('ref_image_size' in ins)) ins.ref_image_size = 'match';
      if (cls === 'CreateVideo' && !('fps' in ins)) ins.fps = 24;
      if (cls === 'ResolutionSelector') {
        const wantW = Number(opts.width ?? 0);
        const wantH = Number(opts.height ?? 0);
        if (wantW >= 64 && wantH >= 64) {
          // 调用方给了明确尺寸时改 megapixels，避免模板里写死的 0.4MP 把 16:9 长片压成方块
          const ratio = wantW / wantH;
          ins.aspect_ratio = ratio > 1.7 ? '16:9 (Widescreen)' : ratio < 0.6 ? '9:16 (Portrait Widescreen)' : ratio > 1.25 ? '4:3 (Standard)' : ratio < 0.8 ? '3:4 (Portrait Standard)' : '1:1 (Square)';
          ins.megapixels = Math.max(0.1, Math.min(16, Math.round((wantW * wantH) / 1e6 * 10) / 10));
          ins.multiple = 8;
        } else if (!('aspect_ratio' in ins) || !String(ins.aspect_ratio ?? '').trim()) {
          const w = Math.max(64, Number(opts.width ?? 1024));
          const h = Math.max(64, Number(opts.height ?? 1024));
          const ratio = w / h;
          ins.aspect_ratio = ratio > 1.7 ? '16:9 (Widescreen)' : ratio < 0.6 ? '9:16 (Portrait Widescreen)' : ratio > 1.25 ? '4:3 (Standard)' : ratio < 0.8 ? '3:4 (Portrait Standard)' : '1:1 (Square)';
          ins.megapixels = Math.max(0.1, Math.min(16, Math.round((w * h) / 1e6 * 10) / 10));
          ins.multiple = 8;
        }
      }
      if (node.class_type !== 'SaveVideo') continue;
      // 有的旧工作流 SaveVideo 仍指向已删除的中间节点（）168）；自动改接 CreateVideo。
      const ref = ins.video;
      if (Array.isArray(ref) && ref[0] && !promptApi[String(ref[0])]) {
        const create = Object.entries(promptApi).find(([, n]) => n.class_type === 'CreateVideo');
        if (create) ins.video = [create[0], 0];
      }
      if (!('filename_prefix' in ins) || !String(ins.filename_prefix ?? '').trim()) ins.filename_prefix = 'video/persona-agent';
      if (!('format' in ins) || !String(ins.format ?? '').trim()) ins.format = 'auto';
      if (!('codec' in ins) || !String(ins.codec ?? '').trim()) ins.codec = 'auto';
    }
    if (process.env.PERSONA_COMFY_DEBUG === '1') {
      try { await writeFile(join(rootOf(engine), 'runtime', 'comfy-last-prompt.json'), JSON.stringify(promptApi, null, 1), 'utf8'); } catch { /* ignore */ }
    }
    const post = await http(`${url}/prompt`, {
      method: 'POST',
      body: { prompt: promptApi, client_id: clientId },
      timeoutMs: 60_000,
    });
    if (post.status !== 200) {
      reason = errorFromPromptResponse(post.json) || `prompt_http_${post.status}`;
      return { ok: false, reason, ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
    }
    posted = true;
    promptId = String(((post.json ?? {}) as Record<string, unknown>)['prompt_id'] ?? '');
    meta['promptId'] = promptId;
    const nodeErrors = ((post.json ?? {}) as Record<string, unknown>)['node_errors'];
    if (nodeErrors && typeof nodeErrors === 'object' && Object.keys(nodeErrors as object).length) {
      reason = errorFromPromptResponse(post.json);
      return { ok: false, reason, ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
    }
    if (!promptId) {
      return { ok: false, reason: 'no_prompt_id', ms: Date.now() - t0, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
    }

    // (f) 杞
    let done: Record<string, unknown> | null = null;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
    let lostPolls = 0;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        const h = await http(`${url}/history/${promptId}`, { timeoutMs: 15_000 });
        const j = (h.json ?? {}) as Record<string, unknown>;
        const entry = j[promptId] as Record<string, unknown> | undefined;
        if (entry) {
          const err = errorFromHistory(entry);
          if (err) {
            reason = err;
            break;
          }
          const status = (entry['status'] ?? {}) as Record<string, unknown>;
          if (status['status_str'] === 'success' || status['completed'] === true || entry['outputs']) {
            done = entry;
            break;
          }
          lostPolls = 0;
        } else {
          // history 里还没有：看队列。既不在 running 也不在pending 连续 3 次，判队列丢失          // （ComfyUI 中途重启被清空时不用干等到超时）
          const q = await http(`${url}/queue`, { timeoutMs: 10_000 });
          const qj = (q.json ?? {}) as Record<string, any>;
          const inQueue = ['queue_running', 'queue_pending'].some((k) =>
            Array.isArray(qj[k]) && (qj[k] as unknown[]).some((it) => Array.isArray(it) && String(it[1]) === promptId),
          );
          lostPolls = inQueue ? 0 : lostPolls + 1;
          if (lostPolls >= 3) {
            reason = 'queue_lost: ComfyUI 队列里已经没有这个任务（可能被重启清空）';
            break;
          }
        }
      } catch {
        /* 单次轮询失败不判死，等下一。*/
      }
    }
    if (reason) {
      return { ok: false, reason, ms: Date.now() - t0, promptId, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
    }
    if (!done) {
      return { ok: false, reason: 'timeout', ms: Date.now() - t0, promptId, permission: { allowed: true, reason: perm.reason }, swap, warnings, meta };
    }

    // (i) 下载产物
    const refs = collectOutputRefs(done['outputs']);
    if (!refs.length) {
      return {
        ok: false,
        reason: 'no_output_files',
        ms: Date.now() - t0,
        promptId,
        permission: { allowed: true, reason: perm.reason },
        swap,
        warnings,
        meta,
      };
    }
    const dir = join(rootOf(engine), COMFY_MEDIA_DIR);
    await mkdir(dir, { recursive: true });
    for (const ref of refs) {
      const q = new URLSearchParams({ filename: ref.filename, subfolder: ref.subfolder, type: ref.type });
      try {
        const buf = await httpBytes(`${url}/view?${q.toString()}`);
        const safe = ref.filename.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const dest = join(dir, `${promptId}-${safe}`);
        await writeFile(dest, buf);
        files.push(dest);
      } catch (e) {
        warnings.push('warning');
      }
    }
    ok = files.length > 0;
    if (!ok) reason = 'download_empty';

    // (j) 出图后处理：meta.json →图库入库 →审计（都不影响ok/失败语义。
    if (ok) {
      const productMeta: ComfyProductMeta = {
        promptId,
        prompt: String(opts.prompt ?? ''),
        negative: opts.negative ? String(opts.negative) : undefined,
        workflow: String(meta['workflow'] ?? effectiveWorkflowName),
        family: effective.modelFamily,
        purpose: effective.purpose,
        seed: rp.seed,
        width: rp.width,
        height: rp.height,
        steps: rp.steps,
        cfg: rp.cfg,
        sampler: rp.sampler,
        denoise: denoiseFinal,
        ms: Date.now() - t0,
        createdAt: Date.now(),
        title: opts.title,
      };
      const metaFiles: string[] = [];
      for (const f of files) {
        try {
          metaFiles.push(await writeProductMeta(f, productMeta));
        } catch (e) {
          warnings.push('warning');
        }
      }
      const galleryIds: string[] = [];
      const autoSave = values['comfy.autoSaveToGallery'] !== false;
      if (autoSave) {
        for (const f of files) {
          const id = await ingestToGallery(engine, f, productMeta, warnings);
          if (id) galleryIds.push(id);
        }
      }
      await auditGenerate(engine, productMeta, files.length, galleryIds);
      if (metaFiles.length) meta['metaFiles'] = metaFiles;
      if (galleryIds.length) {
        meta['galleryId'] = galleryIds[0];
        meta['galleryIds'] = galleryIds;
      }
    }
  } catch (e) {
    reason = `comfy_unreachable:${(e as Error).message}`;
  } finally {
    // 失败/超时时必须先撤掉 ComfyUI 里的任务：只 /free 不会中断正在跑的采样。    // 队列会被一个卡死的任务堵住，后面每次生成都只能等到超时。    // /interrupt 是全局的：只有确认当前正在跑的就是自己这条才发，避免误杀并发任务。
    if (promptId && !ok) {
      try {
        const q = await http(`${url}/queue`, { timeoutMs: 8000 });
        const running = (q.json as { queue_running?: unknown[] } | undefined)?.queue_running;
        const mine = Array.isArray(running) && running.some((r) => Array.isArray(r) && r[1] === promptId);
        if (mine) await http(`${url}/interrupt`, { method: 'POST', body: {}, timeoutMs: 10_000 });
      } catch { /* ComfyUI 不可达 */ }
      try {
        await http(`${url}/queue`, { method: 'POST', body: { delete: [promptId] }, timeoutMs: 10_000 });
      } catch { /* 任务可能已经结束 */ }
    }
    // (g) 清显存+ (h) 恢复主模型：任何分支都走一。
    if (posted || reason) {
      try {
        await http(`${url}/free`, {
          method: 'POST',
          body: { unload_models: true, free_memory: true },
          timeoutMs: 15_000,
        });
      } catch {
        /* ComfyUI 不可达时无战场可。*/
      }
    }
    // (h) 恢复主模型：默认**不再自动装回**（2026-11-21 用户口径：主模型没必要长期占着显存）。
    // 画完这一张就先让显卡空着，下次聊天再用 ensureModelLoaded 按需装（首字慢几秒，但不会一直压着显存）。
    // 想要旧行为（画完立刻装回）就把 settings 的 comfy.reloadMainModel 打开。
    if (shouldSwap && modelInfo.local && values['comfy.reloadMainModel'] === true) {
      const r = await reloadMainModel(modelInfo);
      swap.reloaded = r.ok;
      swap.detail = `${swap.detail ?? ''}${swap.detail ? ' / ' : ''}${r.detail}`;
    } else {
      swap.reloaded = false;
      if (shouldSwap && modelInfo.local) {
        swap.detail = `${swap.detail ?? ''}${swap.detail ? ' / ' : ''}主模型不装回（comfy.reloadMainModel=false），显存留空`;
      }
    }
    // 无论重载成功与否都要放开主模型：锁留着会让所有聊天一直走离线兜底。
    delete process.env.PERSONA_MAIN_MODEL_SWAPPING;
    try { await unlink(swapLockFile); } catch { /* 已经不在了 */ }
  }

  const vramAfter = await vramUsedMB(url);
  const freeAfter = await vramFreeMB(url);
  const result: GenerateResult = {
    ok,
    reason,
    files: files.length ? files : undefined,
    ms: Date.now() - t0,
    promptId: promptId || undefined,
    permission: { allowed: true, reason: perm.reason },
    swap,
    vram: { beforeMB: vramBefore, afterMB: vramAfter, freeMB: freeAfter },
    warnings: warnings.length ? warnings : undefined,
    meta,
  };
  return result;
}

/** 内层塞进 meta、外层提到顶层的字段 */
const LIFTED_FROM_META = [
  'mapping',
  'family',
  'workflowName',
  'purpose',
  'prompt',
  'negative',
  'seed',
  'width',
  'height',
  'steps',
  'cfg',
  'sampler',
  'denoise',
  'galleryId',
  'galleryIds',
  'metaFiles',
] as const;

/**
 * 生成入口。内层负责编排，这里把「生效参数/ 家族 / 工作流/ 映射 / 图库 id」提到返回值顶层，
 * 保证**任何**分支（早退/失败/超时）都带同一套字段。 */
export async function generateComfy(engine: EngineLike, opts: GenerateOpts): Promise<GenerateResult> {
  // 外部生图后端（没有 ComfyUI 的电脑）：先看设置里选的是哪个后端，选外部就直接走，不碰 ComfyUI/显存租约。
  try {
    const cfgNow = await engine.settings.load();
    const values = cfgNow.values;
    const backend = String(values['image.backend'] ?? 'comfy').trim().toLowerCase();
    if (backend === 'off') {
      return { ok: false, reason: 'image_backend_off', files: [], ms: 0 };
    }
    if (backend === 'a1111' || backend === 'openai') {
      const { generateExternalImage } = await import('./imggen.ts');
      const r = await generateExternalImage(engine, opts, values, (cfgNow.secrets ?? {}) as Record<string, unknown>);
      return { ok: r.ok, reason: r.reason, files: r.files, ms: r.ms, warnings: [] };
    }
  } catch {
    /* 读设置失败就按原来的 ComfyUI 路径走，不让新分支挡住旧用法 */
  }
  // 长任务标记放在最内层入口：手动出图聊天出图/自主出图 都会被标记，忙时入站消息才能规则分流
  let __taskId = '';
  try {
    const dg = (await import('./drawguard.ts')) as unknown as { startLongTask: (k: string) => string; endLongTask: (i: string) => void };
    __taskId = dg.startLongTask(opts.mode === 'video' ? 'video' : 'draw');
  } catch {
    /* drawguard 不可用时不影响出。*/
  }
  try {
    // 2026-11-18 内存水位守卫：今天 Windows 连报 Resource-Exhaustion(2004)，
    // llama-server 20GB + ComfyUI 4~7GB + Edge 1.5GB 把提交内存吃光，控制台被系统掐断。
    // 视频（Minimax 19.5GB 权重）和唱歌（ACE）在内存见底时先不起任务，宁可晚点再画。
    // 注意：这个检查必须放在「拿到租约、把 LLM 卸掉之后」——否则主模型还驻留时
    // 可用内存只有 1GB，明明能被租约腾出来却直接被拒（2026-11-19 起图全被误拒的根因）。
    const ml = (await import('./modellease.ts')) as unknown as {
      withModelLease: <T>(k: 'llm' | 'comfy' | 'voice', fn: () => Promise<T>, ms?: number) => Promise<T>;
    };
    try {
      const sv = (await import('./services.ts')) as unknown as { touchComfyUse?: () => void };
      sv.touchComfyUse?.();
    } catch {
      /* services 不可用时不影响出图 */
    }
    const r = await ml.withModelLease('comfy', async () => {
      const low = await comfyMemoryGuard(engine, opts);
      if (low) return low;
      return generateComfyInner(engine, opts);
    });
    const meta = (r.meta ?? {}) as Record<string, unknown>;
    const mapping = meta['mapping'] as WorkflowMapping | undefined;
    const mappingSource = (meta['mappingSource'] as MappingSource | undefined) ?? 'auto';
    const out: GenerateResult = { ...r, mapping, mappingSource, meta };
    for (const key of LIFTED_FROM_META) {
      if (meta[key] !== undefined) (out as Record<string, unknown>)[key] = meta[key];
      delete meta[key];
    }
    out.mapping = mapping;
    out.mappingSource = mappingSource;
    return out;
  } finally {
    if (__taskId) {
      try {
        const dg = (await import('./drawguard.ts')) as unknown as { endLongTask: (i: string) => void };
        dg.endLongTask(__taskId);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 内存水位守卫：可用内存低于门槛时不起任务（返回拒绝结果，否则 null 继续）。
 *  必须在模型租约之后调用——租约已经先把 LLM 卸掉了，这时看到的才是真实可用值。 */
async function comfyMemoryGuard(engine: EngineLike, opts: GenerateOpts): Promise<GenerateResult | null> {
  try {
    const { freemem } = await import('node:os');
    const freeGB = freemem() / 1024 ** 3;
    const needGB = opts.mode === 'video' ? 6 : 2.5;
    if (freeGB < needGB) {
      const detail = `low_memory: 可用内存只剩 ${freeGB.toFixed(1)}GB（${opts.mode === 'video' ? '视频' : '图片'}至少 ${needGB}GB），这次先不起任务，等内存回落后再重试`;
      await engine.store
        .audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'memory_guard', mode: opts.mode, freeGB: Number(freeGB.toFixed(1)), needGB } })
        .catch(() => undefined);
      return { ok: false, reason: detail, files: [], ms: 0 } as GenerateResult;
    }
  } catch {
    /* 拿不到内存信息就照常走，不要因为守卫本身失败挡住出图 */
  }
  return null;
}
