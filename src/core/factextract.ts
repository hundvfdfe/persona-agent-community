/**
 * 原子事实抽取（P0）：入库必须走主模型，禁止标点切句当记忆。
 *
 * 输出 JSON：{ facts: [{ text, kind, subject, location }] }
 *  - text：一句带主谓的原子事实（≤60 字），不复述整段对话；
 *  - kind：fact / preference / constraint / commitment / event；
 *  - subject：owner（说的人）| other（别人）；
 *  - location：是否含地点。
 * 模型不可用 / 输出非法 JSON / 没有合格事实 → ok:false，调用方不得用规则切句兜底。
 */
export interface AtomicFact {
  text: string;
  kind: 'fact' | 'preference' | 'constraint' | 'commitment' | 'event';
  subject: 'owner' | 'other';
  location: boolean;
  /** 入库时由模型顺手打的标签（2-5 个短词），用于检索、衰减和冷备还原 */
  tags: string[];
}

const KINDS = new Set(['fact', 'preference', 'constraint', 'commitment', 'event']);

function cleanTags(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[，,、\s]+/) : [];
  const out: string[] = [];
  for (const t of arr) {
    const s = String(t ?? '').trim().replace(/^#/, '').slice(0, 12);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

export function validateAtomicFact(raw: unknown): AtomicFact | null {
  const o = raw as Record<string, unknown>;
  const text = String(o?.text ?? '').trim().replace(/\s+/g, ' ');
  if (text.length < 4 || text.length > 60) return null;
  // 防原文：一句话里不能带换行/过长；至少有一个主语或谓语感（不做中文分词，靠长度与句式）
  if (/[\r\n]/.test(text)) return null;
  const kind = String(o?.kind ?? 'fact') as AtomicFact['kind'];
  return {
    text,
    kind: KINDS.has(kind) ? kind : 'fact',
    subject: String(o?.subject ?? 'owner') === 'other' ? 'other' : 'owner',
    location: o?.location === true,
    tags: cleanTags(o?.tags),
  };
}

/**
 * 给“非对话来源”的记忆（刷到的视频、发呆想法、自己发的东西）补模型标签。
 * 输出 2-4 个短词；模型不可用/超时就用调用方给的兜底标签，保证入库一定有标签。
 */
export async function tagMemory(
  cfg: { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number },
  text: string,
  fallback: string[] = [],
): Promise<string[]> {
  const input = String(text ?? '').trim();
  if (input.length < 4) return cleanTags(fallback);
  try {
    const { chat } = await import('./provider.ts');
    const r = await chat(
      [
        {
          role: 'system',
          content:
            '给下面这条记忆打 2-4 个短标签，用于以后检索和还原。标签是名词或名词短语（主题/对象/场景），每个 ≤8 字，不要整句、不要评论。' +
            '只输出 JSON：{"tags":["标签1","标签2"]}',
        },
        { role: 'user', content: input.slice(0, 500) },
      ],
      { ...cfg, timeoutMs: Math.min(8_000, Number(cfg.timeoutMs ?? 8_000)), maxTokens: 80 },
      { temperature: 0, signal: undefined },
    );
    if (r.offline) return cleanTags(fallback);
    const raw = String(r.text ?? '').replace(/```(?:json)?/gi, '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s < 0 || e <= s) return cleanTags(fallback);
    const j = JSON.parse(raw.slice(s, e + 1)) as { tags?: unknown };
    const tags = cleanTags(j.tags);
    return tags.length ? tags : cleanTags(fallback);
  } catch {
    return cleanTags(fallback);
  }
}

export async function extractAtomicFacts(  cfg: { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number },
  text: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ok: boolean; facts: AtomicFact[]; error?: string; ms: number }> {
  const t0 = Date.now();
  const input = String(text ?? '').trim();
  if (input.length < 6) return { ok: true, facts: [], ms: 0 };
  try {
    const { chat } = await import('./provider.ts');
    const r = await chat(
      [
        {
          role: 'system',
          content:
            '你是记忆抽取器。把用户这段话提炼成 0-4 条**原子事实**：每条必须自带主语和谓语，能脱离上下文独立成立，≤60 字。' +
            '只输出 JSON：{"facts":[{"text":"用户喜欢深蓝色","kind":"preference","subject":"owner","location":false,"tags":["颜色","偏好"]}]}。' +
            'kind 只能是 fact/preference/constraint/commitment/event；subject 只能是 owner/other；' +
            'tags 给 2-5 个短标签（主题/对象/场景，别写整句、别写空话）；不编造、不复述整段、不写猜测。',
        },
        { role: 'user', content: input.slice(0, 2000) },
      ],
      { ...cfg, timeoutMs: Math.min(20_000, Number(cfg.timeoutMs ?? 20_000)), maxTokens: 400 },
      { temperature: 0, signal: opts.signal },
    );
    if (r.offline) return { ok: false, facts: [], error: r.error ?? 'offline', ms: Date.now() - t0 };
    const raw = String(r.text ?? '').replace(/```(?:json)?/gi, '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s < 0 || e <= s) return { ok: false, facts: [], error: 'extract_invalid_json', ms: Date.now() - t0 };
    const j = JSON.parse(raw.slice(s, e + 1)) as { facts?: unknown };
    const arr = Array.isArray(j.facts) ? j.facts : [];
    const facts = arr.map(validateAtomicFact).filter((x): x is AtomicFact => x !== null).slice(0, 4);
    return { ok: true, facts, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, facts: [], error: err instanceof Error ? err.message.slice(0, 120) : 'extract_failed', ms: Date.now() - t0 };
  }
}
