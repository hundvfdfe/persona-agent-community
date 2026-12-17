/** 追加：自定义人格创建 + 从一段文字里提取人格字段（供控制台表单/一键提取用） */
import fs from 'node:fs';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface CustomPersonaInput {
  name: string;
  slug?: string;
  speech?: string;
  traits?: string | string[];
  interests?: string | string[];
  style?: string;
  personality?: string;
  oneLiner?: string;
}

const asList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).slice(0, 24);
  return String(v ?? '')
    .split(/[,，、;；\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 24);
};

const slugify = (raw: string): string => {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return s || `persona-${Date.now().toString(36)}`;
};

/**
 * 创建一份**用户级**人格预设：写到 `<personaRoot>/presets/<slug>.json`，
 * 与随包分发的 `src/presets/` 分开存放 —— 系统更新只覆盖包内预设，永远不会碰这里。
 */
export async function createCustomPersona(
  personaRoot: string,
  input: CustomPersonaInput,
): Promise<{ ok: boolean; slug?: string; file?: string; error?: string }> {
  const name = String(input.name ?? '').trim();
  if (!name) return { ok: false, error: 'missing_name' };
  const dir = join(personaRoot, 'presets');
  await mkdir(dir, { recursive: true });
  let base = slugify(input.slug || name);
  const existing = new Set(await readdir(dir).catch(() => [] as string[]));
  let slug = base;
  let n = 2;
  while (existing.has(`${slug}.json`)) slug = `${base}-${n++}`;
  const traits = asList(input.traits);
  const interests = asList(input.interests);
  const speech = String(input.speech ?? '').trim() || '日常口语，短句，不超过 30 字，不总结不升华。';
  const personality = String(input.personality ?? '').trim() || String(input.style ?? '').trim() || traits.join('、');
  const kernel = validateKernel(
    {
      name,
      ageFeel: '年轻',
      identity: `${name}：${personality || '自定义人格'}`,
      relation: '和创建者关系亲近',
      traits,
      interests,
      speech,
      boundaries: [],
      background: '',
    },
    0,
  );
  if (!kernel.ok) return { ok: false, error: 'invalid_kernel:' + kernel.errors.join(';') };
  const preset = {
    id: slug,
    name,
    source: 'user',
    oneLiner: String(input.oneLiner ?? '').trim() || `${name}（自定义）`,
    personality,
    kernel: kernel.clean,
    createdAt: Date.now(),
  };
  const file = join(dir, `${slug}.json`);
  await writeFile(file, JSON.stringify(preset, null, 2), 'utf8');
  return { ok: true, slug, file };
}

export interface ExtractedPersonaFields {
  name: string;
  oneLiner: string;
  personality: string;
  speech: string;
  traits: string[];
  interests: string[];
}

/**
 * 从一段自然语言里提取人格字段：只让模型输出 JSON；解析失败如实报错（不编造字段）。
 */
export async function extractPersonaFields(
  engine: { settings: { load(): Promise<{ values: Record<string, unknown> }> } },
  text: string,
  values: Record<string, unknown>,
): Promise<{ ok: boolean; fields?: ExtractedPersonaFields; error?: string; raw?: string }> {
  try {
    const { chat } = await import('./provider.ts');
    const { activeProvider } = await import('./settings.ts');
    const active = activeProvider(values);
    const secrets = (await engine.settings.load()).secrets ?? {};
    const cfg = {
      baseUrl: active.baseUrl,
      model: active.model,
      apiKey: secrets['provider.apiKey'] || undefined,
      timeoutMs: Number(values['provider.timeoutMs'] ?? 30000),
      maxTokens: Number(values['provider.maxTokens'] ?? 1024),
    };
    const r = await chat(
      [
        {
          role: 'system',
          content:
            '你是一个人格设定抽取器。把用户给的一段描述整理成 JSON，字段：name(名字，没有就起一个贴切的)、oneLiner(一句话人设，<=30字)、personality(性格描述，<=120字)、speech(说话风格，<=80字)、traits(性格关键词数组，3-8个)、interests(兴趣数组，3-8个)。只输出 JSON，不要解释，不要 Markdown 代码块。',
        },
        { role: 'user', content: String(text).slice(0, 4000) },
      ],
      { ...cfg, maxTokens: 700, timeoutMs: Math.min(Number(cfg.timeoutMs ?? 60_000), 60_000) },
      { temperature: 0.3 },
    );
    if (r.offline) return { ok: false, error: 'provider_offline' };
    const raw = String(r.text ?? '').trim();
    const jsonText = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(jsonText) as Record<string, unknown>;
    } catch {
      return { ok: false, error: 'bad_json', raw: raw.slice(0, 400) };
    }
    const fields: ExtractedPersonaFields = {
      name: String(parsed.name ?? '').trim() || '未命名人格',
      oneLiner: String(parsed.oneLiner ?? '').trim(),
      personality: String(parsed.personality ?? '').trim(),
      speech: String(parsed.speech ?? '').trim(),
      traits: asList(parsed.traits),
      interests: asList(parsed.interests),
    };
    return { ok: true, fields };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
