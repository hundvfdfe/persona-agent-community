/**
 * Provider 配置面（第四支柱 4.1 / 第五支柱 5.3）：三种模型来源的**模板预设**。
 *
 *   local  → 本机 LM Studio / Ollama（OpenAI 兼容 /v1）
 *   online → 任意 OpenAI 兼容云端端点
 *   dsh    → DSH 桌面端内置网关（不需要自己装模型）
 *
 * 本文件只做「配置面」的事：探测、模板、可直接 PATCH /api/settings 的 patch。
 * 对话/解析逻辑仍在 provider.ts（那边不动）。设置键名以 settings.ts 的 FIELDS 为准，
 * 这里**不新增**任何设置键 —— 只用已存在的 `provider.baseUrl` / `provider.model` / `provider.apiKey`。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type ModelPresetId = 'local' | 'online' | 'dsh';

export interface ModelPreset {
  id: ModelPresetId;
  label: string;
  desc: string;
  baseUrl: string;
  model: string;
  /** 是否还需要用户自己填密钥（能把密钥自动读到的，就是 false） */
  needsKey: boolean;
  /** 密钥通常来自哪个环境变量（提示用，不是必填项） */
  apiKeyEnv?: string;
  notes?: string[];
}

/** 可直接 PATCH /api/settings 的 patch；附加信息挂在不可枚举属性上，不会被当成未知字段 */
export type PresetPatch = Record<string, unknown> & { notes?: string[]; id?: ModelPresetId };

export const LOCAL_DEFAULT_BASE = 'http://127.0.0.1:1234/v1';
export const ONLINE_DEFAULT_BASE = 'https://api.openai.com/v1';
export const DSH_DEFAULT_BASE = 'http://127.0.0.1:8791/v1';
/** DSH 网关里 Persona Agent 用的模型命名（deepseek-account/<model>） */
export const DSH_DEFAULT_MODEL = 'deepseek-account/deepseek-flash';

const MODEL_PROBE_TIMEOUT_MS = 4000;

// ── 小工具 ───────────────────────────────────────────────────────────────────

type Values = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim();
}

/** 只读地取设置值（engine 可省略；values 优先，省一次 IO） */
async function resolveValues(
  engine?: { settings?: { load?: () => Promise<{ values?: Values }> } } | null,
  values?: Values,
): Promise<Values> {
  if (values) return values;
  try {
    const loaded = await engine?.settings?.load?.();
    return (loaded?.values ?? {}) as Values;
  } catch {
    return {};
  }
}

function isLocalUrl(url: string): boolean {
  return /127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[01])\./.test(url);
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

// ── DSH 网关 token ───────────────────────────────────────────────────────────

/** DSH 家目录：优先 DSH_HOME，其次 ~/.dsh */
export function dshHome(): string {
  const env = str(process.env['DSH_HOME']);
  return env || join(homedir(), '.dsh');
}

/** token 可能的位置（按优先级；只用于读取与提示，不会打印内容） */
export function dshTokenFiles(): string[] {
  const home = dshHome();
  return [join(home, 'model-bridge', 'key'), join(home, 'gateway', 'token.txt'), join(home, 'gateway', 'token')];
}

/**
 * 读 DSH 网关 token。顺序：环境变量 → DSH model-bridge 的 key → gateway/token.txt。
 * 读不到就返回 { token: '' } —— **绝不猜、绝不编造占位密钥**。
 */
export function readDshToken(): { token: string; source?: string } {
  for (const envName of ['DSH_GATEWAY_TOKEN', 'DSH_MODEL_BRIDGE_KEY']) {
    const v = str(process.env[envName]);
    if (v) return { token: v, source: `env:${envName}` };
  }
  for (const file of dshTokenFiles()) {
    try {
      if (!existsSync(file)) continue;
      const raw = readFileSync(file, 'utf8').trim();
      if (!raw) continue;
      if (raw.startsWith('{')) {
        const j = JSON.parse(raw) as Record<string, unknown>;
        const tok = str(j['token'] ?? j['key'] ?? j['apiKey'] ?? j['api_key']);
        if (tok) return { token: tok, source: file };
        continue;
      }
      const first = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] ?? '';
      if (first) return { token: first, source: file };
    } catch {
      /* 权限/坏文件：继续找下一个 */
    }
  }
  return { token: '' };
}

/** DSH 网关地址：设置里若有（历史上可能的键名）就用，其次环境变量，最后默认 */
function dshBaseUrl(values: Values): string {
  const fromValues =
    str(values['dsh.gatewayUrl']) ||
    str(values['provider.dsh.baseUrl']) ||
    str(values['dsh.baseUrl']) ||
    str(values['dsh.url']);
  const fromEnv = str(process.env['DSH_GATEWAY_URL']);
  return trimSlash(fromValues || fromEnv || DSH_DEFAULT_BASE);
}

// ── 本地模型探测 ─────────────────────────────────────────────────────────────

let lastLocalProbe: { baseUrl: string; models: Array<{ id: string; label?: string }>; at: number } | null = null;

/** 最近一次探测结果（同步模板用它填 model；没有就是 null） */
export function lastLocalModels(): { baseUrl: string; models: Array<{ id: string; label?: string }>; at: number } | null {
  return lastLocalProbe ? { ...lastLocalProbe, models: lastLocalProbe.models.map((m) => ({ ...m })) } : null;
}

/** 候选 baseUrl：设置里的当前 provider → provider.baseUrl → 列表里的本地项 → 常见默认 */
function localBaseCandidates(values: Values): string[] {
  const out: string[] = [];
  const push = (u: string) => {
    const v = trimSlash(str(u));
    if (v && !out.includes(v)) out.push(v);
  };
  const activeId = str(values['providers.active']);
  const list = Array.isArray(values['providers.list']) ? (values['providers.list'] as Array<Values>) : [];
  const active = list.find((p) => str(p?.['id']) === activeId);
  if (active && isLocalUrl(str(active['baseUrl']))) push(str(active['baseUrl']));
  if (isLocalUrl(str(values['provider.baseUrl']))) push(str(values['provider.baseUrl']));
  for (const p of list) if (isLocalUrl(str(p?.['baseUrl']))) push(str(p?.['baseUrl']));
  push(LOCAL_DEFAULT_BASE);
  return out;
}

interface ModelsResponse {
  data?: Array<Record<string, unknown>>;
  models?: Array<Record<string, unknown>>;
}

/**
 * 探测本地 OpenAI 兼容端点（默认 LM Studio）的可用模型。
 * 任何失败都返回 { ok:false, error }，**不抛异常**。
 */
export async function detectLocalModels(
  engine?: { settings?: { load?: () => Promise<{ values?: Values }> } } | null,
  values?: Values,
): Promise<{ ok: boolean; baseUrl: string; models: Array<{ id: string; label?: string }>; source: 'lmstudio' | 'none'; error?: string }> {
  const v = await resolveValues(engine, values);
  const candidates = localBaseCandidates(v);
  let lastBase = candidates[0] ?? LOCAL_DEFAULT_BASE;
  let lastError = '';

  for (const base of candidates) {
    lastBase = base;
    try {
      const res = await fetch(`${base}/models`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
      });
      if (!res.ok) {
        lastError = `http_${res.status}`;
        continue;
      }
      const j = (await res.json()) as ModelsResponse;
      const rawList = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
      const models = rawList
        .map((m) => {
          const id = str(m?.['id'] ?? m?.['name'] ?? m?.['model']);
          const label = str(m?.['label'] ?? m?.['display_name']);
          return id ? { id, ...(label ? { label } : {}) } : null;
        })
        .filter((m): m is { id: string; label?: string } => Boolean(m));
      if (!models.length) {
        lastError = 'empty_model_list';
        continue;
      }
      lastLocalProbe = { baseUrl: base, models, at: Date.now() };
      return { ok: true, baseUrl: base, models, source: 'lmstudio' };
    } catch (e) {
      lastError = (e as Error).message || 'fetch_failed';
    }
  }
  return { ok: false, baseUrl: lastBase, models: [], source: 'none', error: lastError || 'unreachable' };
}

// ── 三模板 ───────────────────────────────────────────────────────────────────

/**
 * 返回三种模型来源模板（同步）。
 *
 * local 的 baseUrl/model 来自最近一次 detectLocalModels 的探测结果；
 * 没探测过就用设置里的本地端点，再不行用 LM Studio 常见默认（model 留空，让用户选）。
 */
export function modelPresets(
  engine?: { settings?: { load?: () => Promise<{ values?: Values }> } } | null,
  values?: Values,
): ModelPreset[] {
  const v = (values ?? {}) as Values;
  const probe = lastLocalProbe;
  const settingBase = str(v['provider.baseUrl']);
  const localBase = probe?.baseUrl ?? (isLocalUrl(settingBase) ? trimSlash(settingBase) : LOCAL_DEFAULT_BASE);
  const localModel = probe?.models?.[0]?.id ?? (isLocalUrl(settingBase) ? str(v['provider.model']) : '');
  const localNotes: string[] = [];
  if (!probe) localNotes.push('还没探测到本机模型；点「探测」或启动 LM Studio 后重试');
  else if (probe.models.length > 1) localNotes.push(`本机可选 ${probe.models.length} 个模型`);

  const dsh = readDshToken();
  const dshNotes: string[] = [];
  if (!dsh.token) {
    dshNotes.push('需要在 DSH 桌面端启动后获取 token（自动读 DSH_GATEWAY_TOKEN 或 ~/.dsh/model-bridge/key）');
  } else {
    dshNotes.push(`密钥已从 ${dsh.source} 自动读到`);
  }
  dshNotes.push('DSH 网关地址若不同，填 DSH_GATEWAY_URL 或在设置里改 dsh.gatewayUrl');

  const onlineBase = settingBase && !isLocalUrl(settingBase) ? trimSlash(settingBase) : ONLINE_DEFAULT_BASE;

  return [
    {
      id: 'local',
      label: '本地模型',
      desc: '跑在本机（LM Studio / Ollama），不联网、不花钱、断线也能用',
      baseUrl: localBase,
      model: localModel,
      needsKey: false,
      notes: localNotes,
    },
    {
      id: 'online',
      label: '在线 API',
      desc: '任意 OpenAI 兼容云端端点，质量高、要网络和密钥',
      baseUrl: onlineBase,
      model: '',
      needsKey: true,
      apiKeyEnv: 'OPENAI_API_KEY',
      notes: ['把 baseUrl 换成你的服务商地址，模型名按服务商填（如 gpt-4o-mini / deepseek-chat）'],
    },
    {
      id: 'dsh',
      label: 'DSH 内部模型',
      desc: '走 DSH 桌面端内置网关，不用自己装模型',
      baseUrl: dshBaseUrl(v),
      model: DSH_DEFAULT_MODEL,
      needsKey: !dsh.token,
      apiKeyEnv: 'DSH_GATEWAY_TOKEN',
      notes: dshNotes,
    },
  ];
}

/**
 * 生成可直接 `PATCH /api/settings` 的 patch（键名全部取自 settings.ts 的 FIELDS）：
 *   provider.baseUrl / provider.model / provider.apiKey（secret）
 *
 * 不塞任何假密钥：dsh 读不到 token 时**不写 apiKey**（保留用户已填的），
 * 并把原因挂在不可枚举的 `patch.notes` 上，UI 可以提示但不会把它当设置字段提交。
 */
export function presetPatch(
  id: ModelPresetId,
  extra?: { baseUrl?: string; model?: string; apiKey?: string },
): PresetPatch {
  const notes: string[] = [];
  const patch: Record<string, unknown> = {};

  let presetId: ModelPresetId = id;
  let baseUrl = '';
  let model = '';
  let apiKey: string | undefined;

  if (presetId === 'local') {
    const probe = lastLocalProbe;
    baseUrl = trimSlash(str(extra?.baseUrl) || probe?.baseUrl || LOCAL_DEFAULT_BASE);
    model = str(extra?.model) || probe?.models?.[0]?.id || '';
    // 本地端点不需要密钥：显式清空，避免把云端 key 发到本机
    apiKey = str(extra?.apiKey) || '';
    if (!model) notes.push('没探测到本机模型，先在 UI 里点「探测」再选模型');
  } else if (presetId === 'online') {
    baseUrl = trimSlash(str(extra?.baseUrl) || ONLINE_DEFAULT_BASE);
    model = str(extra?.model) || '';
    apiKey = str(extra?.apiKey) || '';
    if (!model) notes.push('在线模板需要填模型名');
    if (!apiKey) notes.push('在线模板需要填 API Key');
  } else {
    presetId = 'dsh';
    const dsh = readDshToken();
    baseUrl = trimSlash(str(extra?.baseUrl) || dshBaseUrl({}));
    model = str(extra?.model) || DSH_DEFAULT_MODEL;
    if (str(extra?.apiKey)) {
      apiKey = str(extra?.apiKey);
    } else if (dsh.token) {
      apiKey = dsh.token;
      notes.push(`密钥已从 ${dsh.source} 自动填入`);
    } else {
      // 读不到就**不写这个键**：不覆盖用户手填的，也不编造假值
      notes.push('需要在 DSH 桌面端启动后获取 token：设 DSH_GATEWAY_TOKEN，或让 ~/.dsh/model-bridge/key 就位');
    }
  }

  patch['provider.baseUrl'] = baseUrl;
  patch['provider.model'] = model;
  if (apiKey !== undefined) patch['provider.apiKey'] = apiKey;

  Object.defineProperty(patch, 'notes', { value: notes, enumerable: false, configurable: true });
  Object.defineProperty(patch, 'id', { value: presetId, enumerable: false, configurable: true });
  return patch as PresetPatch;
}
