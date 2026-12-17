/**

 * 首次启动体检（开源分发最关键的一步）。
 *
 * 背景：这套东西在本机是「LM Studio + 1234 + 一个长模型名」跑起来的，但开源之后别人可能：
 *   · 装的是 Ollama（11434），llama.cpp（8080），vLLM（8000），或者某个 OpenAI 兼容网关；
 *   · 根本没装推理服务，只想先看看界面；
 *   · 装了但一个模型都没 pull / 名字对不上。
 * 以前的默认配置写死 http://127.0.0.1:1234/v1 + 空模型名 → 新用户打开只会看到「连不上大脑」。
 *
 * 这里做的事：按常见端口挨个探（用的是 backend.ts 的端点特征识别），探到就把 baseUrl + 模型名
 * 预填进 settings.json（只填空位，不改用户已经填过的），探不到就返回一句人话让界面提示。
 * 全程不 spawn 任何进程、不下载模型，纯粹读接口。

 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeBackend } from './backend.ts';

/** 常见本地推理服务默认端口（按使用频率排） */
export const LOCAL_PROBE_CANDIDATES = [
  'http://127.0.0.1:1234/v1', // LM Studio
  'http://127.0.0.1:11434/v1', // Ollama
  'http://127.0.0.1:8080/v1', // llama.cpp / llama-server
  'http://127.0.0.1:8000/v1', // vLLM
  'http://127.0.0.1:5000/v1', // 其它常见兼容网关
];

export interface DetectHit {
  baseUrl: string;
  model: string;
  kind: string;
  label: string;
  models: string[];
}

/** 只看「能聊天的模型」：embedding / rerank 之类不算 */
function chattyModels(list: string[]): string[] {
  return (list ?? []).filter((m) => {
    const s = String(m ?? '').trim();
    if (!s) return false;
    if (/^(text-)?embed|bge|e5|rerank|nomic-embed/i.test(s)) return false;
    return true;
  });
}

/**
 * 挨个探本机常见端口，返回所有「活着且有可用模型」的后端。
 * 每个端口最多等 1.5 秒，所以最坏情况也只是几秒钟，不会拖慢启动。
 */
export async function detectLocalModel(candidates: string[] = LOCAL_PROBE_CANDIDATES): Promise<DetectHit[]> {
  const hits: DetectHit[] = [];
  for (const baseUrl of candidates) {
    try {
      const be = await probeBackend(baseUrl, '');
      if (!be.reachable) continue;
      const models = chattyModels(be.models ?? []);
      if (!models.length) continue;
      hits.push({ baseUrl, model: models[0], kind: be.kind, label: be.label, models: models.slice(0, 12) });
    } catch {
      /* 探不通就换下一个，绝不因为一个端口挂了就中断 */
    }
  }
  return hits;
}

export interface AutofillResult {
  changed: boolean;
  detail: string;
  baseUrl?: string;
  model?: string;
}

/**
 * 启动时调用：settings.json 里 provider.model 为空 → 探本机后端并填空。
 * 只改空位：用户已经填过 model 的一律不动（避免把人家自己的配置覆盖掉）。
 */
export async function autofillProvider(root: string): Promise<AutofillResult> {
  const file = join(root, 'settings.json');
  if (!existsSync(file)) {
    // 第一次跑：settings.json 还没生成 → 交给 SettingsStore 落一份带默认值的，再继续填
    try {
      const { SettingsStore } = await import('./settings.ts');
      await new SettingsStore(root).load();
    } catch {
      return { changed: false, detail: 'no_settings' };
    }
    if (!existsSync(file)) return { changed: false, detail: 'no_settings' };
  }
  let doc: { values?: Record<string, unknown>; revision?: number; updatedAt?: number } | null = null;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { changed: false, detail: 'bad_settings_json' };
  }
  const values = (doc?.values ?? {}) as Record<string, unknown>;
  const configuredModel = String(values['provider.model'] ?? '').trim();
  if (configuredModel) return { changed: false, detail: 'already_configured' };

  const configuredBase = String(values['provider.baseUrl'] ?? '').trim();
  // 用户自己填过非默认地址 → 只探这一个，别去别的端口乱猜
  const custom = configuredBase && !/^(http:\/\/)?127\.0\.0\.1:1234\/?v?1?$/i.test(configuredBase.replace(/\/+$/, ''));
  const hits = await detectLocalModel(custom ? [configuredBase] : LOCAL_PROBE_CANDIDATES);
  if (!hits.length) return { changed: false, detail: 'no_local_backend' };

  const hit = hits[0];
  values['provider.baseUrl'] = hit.baseUrl;
  values['provider.model'] = hit.model;
  doc!.values = values;
  doc!.revision = Number(doc?.revision ?? 0) + 1;
  doc!.updatedAt = Date.now();
  try {
    writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  } catch (e) {
    return { changed: false, detail: `write_failed:${(e as Error)?.message ?? e}` };
  }
  return { changed: true, detail: `${hit.label} · ${hit.model}`, baseUrl: hit.baseUrl, model: hit.model };
}
