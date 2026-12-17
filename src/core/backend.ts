/**
 * 本地推理后端适配层（2026-11-21）。
 *
 * 背景：这套代码最初是围着「LM Studio + 127.0.0.1:1234 + lms 命令行」写的。开源分发到别人电脑上必然失灵：
 *  - 有人用 Ollama（默认 11434）、llama.cpp server（8080）、vLLM（8000）、KoboldCpp/LM Studio 的别的端口；
 *  - 模型名也完全不同（qwen3:8b / Qwen3-8B-GGUF / 自己的量化名）；
 *  - 只有 LM Studio 能用 CLI 装卸模型；Ollama 用 keep_alive 让模型退出显存；
 *    llama.cpp / vLLM 的模型跟服务进程绑死，想让位只能停服务。
 * 所以这里统一回答四个问题：**这是什么后端、端口通不通、配的模型在不在、能不能卸载**，
 * 供 provider / comfy / 诊断页共用，避免到处硬编码 lms。
 *
 * 纯 fetch + 超时，不依赖任何命令行工具，跨 Windows/macOS/Linux 都能跑。
 */

export type BackendKind = 'lmstudio' | 'ollama' | 'llamacpp' | 'vllm' | 'openai' | 'cloud' | 'unknown';

export interface BackendProbe {
  kind: BackendKind;
  /** 给人看的名字（设置页/诊断页直接显示） */
  label: string;
  /** 是否本机/局域网（在线 API 返回 false） */
  local: boolean;
  reachable: boolean;
  baseUrl: string;
  /** 去掉 /v1 的根地址（Ollama 的 /api/* 挂在根上） */
  rootUrl: string;
  /** /v1/models 里列出的模型 id（拿不到就是空数组） */
  models: string[];
  /** 配置里写的模型名是否在列表里（列表拿不到时按“未知”算 true，避免误报） */
  modelPresent: boolean;
  /** 能不能让它把模型退出显存（排他前提） */
  canUnload: boolean;
  /** 能不能替它装模型（只有 LM Studio 的 CLI 可以） */
  canLoad: boolean;
  /** 一句人话建议（不可用/型号对不上时最有价值） */
  hint: string;
}

type CacheEntry = { key: string; at: number; probe: BackendProbe };

let cache: CacheEntry | null = null;

function normalizeBase(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.replace(/\/+$/, '');
}

/** 去掉结尾的 /v1、/v1/chat/completions 之类，拿到服务根地址。 */
export function backendRoot(raw: string): string {
  const base = normalizeBase(raw);
  if (!base) return '';
  try {
    const u = new URL(base);
    u.pathname = u.pathname.replace(/\/(v\d+|api)(\/.*)?$/i, '');
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return base.replace(/\/v\d+$/i, '');
  }
}

/** 是不是本机/局域网端点（在线 API 返回 false）。 */
export function isLocalEndpoint(raw: string): boolean {
  const base = normalizeBase(raw);
  if (!base) return true;
  let host = '';
  try {
    host = new URL(base).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function getJson(url: string, ms = 3000): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text.slice(0, 400);
    }
    return { ok: r.ok, status: r.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

/** 从 OpenAI 兼容的 /v1/models 响应里抽模型 id。 */
function idsFromModels(body: unknown): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data
    .map((x) => String((x as { id?: unknown })?.id ?? '').trim())
    .filter(Boolean);
}

/** 模型名宽松匹配：忽略大小写、:latest 后缀、路径前缀与量化后缀（-Q4_K_M 之类）。 */
export function modelNameMatches(configured: string, listed: string): boolean {
  const norm = (s: string): string =>
    String(s ?? '')
      .toLowerCase()
      .replace(/\.gguf$/i, '')
      .replace(/[-_.]?q\d+(_k(_[msp])?)?$/i, '')
      .replace(/:latest$/, '')
      .trim();
  const a = norm(configured);
  const b = norm(listed);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * 探测当前配置的后端。结果缓存 45 秒（不可达只缓存 10 秒），
 * 避免每句话都要等一轮 3 秒超时。
 */
export async function probeBackend(baseUrl: string, configuredModel = ''): Promise<BackendProbe> {
  const base = normalizeBase(baseUrl);
  const key = `${base}|${String(configuredModel ?? '')}`;
  if (cache && cache.key === key && Date.now() - cache.at < (cache.probe.reachable ? 45_000 : 10_000)) {
    return cache.probe;
  }
  const probe = await probeUncached(base, configuredModel);
  cache = { key, at: Date.now(), probe };
  return probe;
}

/** 手动清缓存（设置页改完 baseUrl / 模型后调用，立刻生效）。 */
export function invalidateBackendProbe(): void {
  cache = null;
}

async function probeUncached(base: string, configuredModel: string): Promise<BackendProbe> {
  const local = isLocalEndpoint(base);
  const root = backendRoot(base);
  const empty = (kind: BackendKind, label: string, hint: string): BackendProbe => ({
    kind,
    label,
    local,
    reachable: false,
    baseUrl: base,
    rootUrl: root,
    models: [],
    modelPresent: true,
    canUnload: false,
    canLoad: false,
    hint,
  });

  if (!base) {
    return empty('unknown', '未配置', '设置 → 连接 → 模型服务地址 还空着。本机 LM Studio 默认 http://127.0.0.1:1234/v1，Ollama 默认 http://127.0.0.1:11434/v1');
  }
  if (!local) {
    return {
      kind: 'cloud',
      label: '在线 API',
      local: false,
      reachable: true,
      baseUrl: base,
      rootUrl: root,
      models: [],
      modelPresent: true,
      canUnload: false,
      canLoad: false,
      hint: '',
    };
  }

  // 先试 /v1/models（所有 OpenAI 兼容后端都有），失败再看根上的 /v1
  const candidates = /\/v\d+$/i.test(base) ? [base] : [base, `${base}/v1`];
  let modelsUrl = '';
  let models: string[] = [];
  let reachable = false;
  for (const c of candidates) {
    const r = await getJson(`${c}/models`, 3000);
    if (r.status) {
      reachable = true;
      modelsUrl = c;
      models = idsFromModels(r.body);
      if (models.length) break;
    }
  }

  // 用各家的「私有端点」定性：Ollama /api/tags、llama.cpp /props、vLLM /version、LM Studio /api/v0/models
  const [tags, props, version, v0] = await Promise.all([
    getJson(`${root}/api/tags`, 2000),
    getJson(`${root}/props`, 2000),
    getJson(`${root}/version`, 2000),
    getJson(`${root}/api/v0/models`, 2000),
  ]);

  let kind: BackendKind = 'unknown';
  let label = '未知本地服务';
  // 判定顺序按「端点专有性」从强到弱：LM Studio 的 REST v0、Ollama 的 tags、llama.cpp 的 props、vLLM 的 version。
  // 反过来判会让同时暴露 /version 的服务被误认成 vLLM。
  // 2026-11-22：不能只看「这个路径回了 2xx」——很多代理/桩服务对任何路径都回 200，
  // 于是任意本地端点都被认成 LM Studio，接着去 `lms ps`/`lms load` 白等 60 秒（自测里表现为脚本超时）。
  // 所以要求响应体真的是那个形状：LM Studio 的 /api/v0/models 有 data[] 或 models[]。
  const v0Body = (v0.body ?? {}) as { data?: unknown; models?: unknown };
  if (v0.ok && (Array.isArray(v0Body.data) || Array.isArray(v0Body.models))) {
    kind = 'lmstudio';
    label = 'LM Studio';
  } else if (tags.ok && (tags.body as { models?: unknown })?.models) {
    kind = 'ollama';
    label = 'Ollama';
  } else if (props.ok) {
    kind = 'llamacpp';
    label = 'llama.cpp server';
  } else if (version.ok) {
    kind = 'vllm';
    label = 'vLLM';
  } else if (reachable) {
    kind = 'openai';
    label = 'OpenAI 兼容本地服务';
  }

  // Ollama 的模型清单在 /api/tags，比 /v1/models 更全；顺手补上
  if (kind === 'ollama') {
    const rows = (tags.body as { models?: Array<{ name?: string }> })?.models ?? [];
    const names = rows.map((m) => String(m?.name ?? '').trim()).filter(Boolean);
    if (names.length) models = names;
  }

  const want = String(configuredModel ?? '').trim();
  const modelPresent = !want || !models.length ? true : models.some((m) => modelNameMatches(want, m));

  const canUnload = kind === 'lmstudio' || kind === 'ollama';
  const canLoad = kind === 'lmstudio';

  let hint = '';
  if (!reachable) {
    hint =
      kind === 'unknown'
        ? '这个地址连不上。确认推理服务已经启动、端口对不对（LM Studio 默认 1234，Ollama 默认 11434，llama.cpp 常见 8080）。'
        : '服务端口连不上。';
  } else if (!modelPresent) {
    hint = `这个后端里找不到模型「${want}」。现有模型：${models.slice(0, 5).join('、') || '（列不出来）'}${models.length > 5 ? ' …' : ''}。把设置里的模型名改成其中一个。`;
  } else if (kind === 'llamacpp' || kind === 'vllm') {
    hint = `注意：${label} 的模型跟服务进程绑死，应用没法单独让它退出显存。画图/唱歌前想腾显存，需要你自己停掉这个服务（或用 LM Studio / Ollama 这类可卸载的后端）。`;
  } else if (kind === 'openai') {
    hint = '能对话，但这个服务没有标准接口让应用判断/卸载模型；显存排他会退化成「先聊天、后画图」，不会强卸。';
  }

  return {
    kind,
    label,
    local,
    reachable,
    baseUrl: modelsUrl || base,
    rootUrl: root,
    models,
    modelPresent,
    canUnload,
    canLoad,
    hint,
  };
}

/**
 * 让后端把某个模型退出显存（只做「不用命令行也能做」的那部分）。
 *  - Ollama：POST /api/generate { model, keep_alive: 0 } —— 官方卸载姿势；
 *  - LM Studio：由调用方走 lms CLI（这里返回 not_needed，免得两套逻辑打架）；
 *  - 其它：返回 unsupported，让调用方决定是否只能停服务。
 */
export async function unloadBackendModel(probe: BackendProbe, model: string): Promise<{ ok: boolean; detail: string }> {
  if (!probe.reachable) return { ok: false, detail: 'backend_unreachable' };
  if (probe.kind === 'ollama') {
    const name = String(model ?? '').trim();
    try {
      const r = await fetch(`${probe.rootUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, keep_alive: 0, prompt: '' }),
        signal: AbortSignal.timeout(25_000),
      });
      if (r.ok) return { ok: true, detail: `ollama keep_alive=0 (${name})` };
      return { ok: false, detail: `ollama_unload_http_${r.status}` };
    } catch (e) {
      return { ok: false, detail: `ollama_unload_error:${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (probe.kind === 'lmstudio') return { ok: false, detail: 'lmstudio_uses_lms_cli' };
  return { ok: false, detail: `backend_${probe.kind}_keeps_model_in_process` };
}
