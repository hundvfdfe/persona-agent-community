/**
 * 人物卡「自动印象」：让模型自己写「我对这个人的印象」。
 *
 * 用户口径（2026-11-11）：人物卡要真的起作用——每次跟某人说话时，
 * 都要自动带上「我对这个人的印象」（很短、像自己写的），再配最近对话，
 * 这样才能接得住对方的习惯。印象不许写长，80 字以内。
 *
 * 这里只负责「生成/更新印象」；注入在 pipeline 里本来就有
 * （`[我对这个人的印象] …（据此调整语气，别直接说出来）`）。
 */
import { chat } from './provider.ts';
import { PersonBook } from './persons.ts';
import type { Engine } from './pipeline.ts';

const STALE_MS = 6 * 60 * 60 * 1000;
const MIN_EVIDENCE = 3;

function cfgOf(v: Record<string, unknown>) {
  const baseUrl = String(v['provider.baseUrl'] ?? '');
  const model = String(v['provider.model'] ?? '');
  const timeoutSec = Number(v['timing.llmTimeoutSec'] ?? v['provider.timeoutMs'] ?? 90);
  return {
    baseUrl,
    model,
    apiKey: String(v['provider.apiKey'] ?? ''),
    timeoutMs: Math.max(5000, (Number.isFinite(timeoutSec) ? timeoutSec : 90) * 1000),
    maxTokens: 160,
    temperature: 0.6,
    retries: 1,
  } as never;
}

/** 生成一个人的印象（模型写，失败就不写，绝不覆盖已有印象）。 */
export async function refreshImpressionFor(engine: Engine, platform: string, uid: string, nameHint = ''): Promise<{ ok: boolean; reason: string; impression?: string }> {
  const values = (await engine.settings.load()).values as Record<string, unknown>;
  const book = new PersonBook(engine.store.memoryRoot);
  const all = await engine.store.scanAllMemory();
  const mine = all
    .filter((m) => String(m.subject_id ?? '') === uid || (uid && String(m.subject_id ?? '').includes(uid)))
    .sort((a, b) => Number(b.last_seen_at ?? 0) - Number(a.last_seen_at ?? 0))
    .slice(0, 18)
    .map((m) => String(m.text ?? '').replace(/\s+/g, ' ').slice(0, 120))
    .filter(Boolean);
  if (mine.length < MIN_EVIDENCE) return { ok: false, reason: `not_enough_material:${mine.length}` };
  const cards = await book.cards().catch(() => [] as Awaited<ReturnType<PersonBook['cards']>>);
  const card = cards.find((c) => c.uid === uid && c.platform === platform);
  const name = nameHint || String(card?.name ?? '').trim() || '这个人';
  const messages = [
    {
      role: 'system' as const,
      content: '你在给自己写「对某个人的印象」，只写一句，不超过 80 字，中文，像日记里的一句真心话：他/她是什么样的人、在意什么、说话习惯、你们的关系。不要分点、不要引号、不要复述原话。',
    },
    {
      role: 'user' as const,
      content: `这个人是「${name}」。关于他/她，你记得这些：\n${mine.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\n只输出那一句印象。`,
    },
  ];
  const r = await chat(messages, cfgOf(values), { temperature: 0.6, retries: 1 });
  const text = String(r.text ?? '').replace(/^["“「\s]+|["”」\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (r.offline || !text) return { ok: false, reason: `model_unavailable:${String(r.error ?? '').slice(0, 60)}` };
  const impression = text.slice(0, 80);
  await book.setImpression(platform, uid, impression);
  await engine.store.audit({ at: Date.now(), type: 'config', scope: 'person', detail: { action: 'impression', platform, uid, impression } }).catch(() => undefined);
  return { ok: true, reason: 'written', impression };
}

/**
 * 空闲时刷新一张最该更新的人物卡（默认一次只写一张，避免和主对话抢模型）。
 */
export async function refreshImpressions(engine: Engine, opts: { limit?: number } = {}): Promise<{ checked: number; written: number; skipped: string[] }> {
  const limit = Math.max(1, Math.min(4, Number(opts.limit ?? 1)));
  const book = new PersonBook(engine.store.memoryRoot);
  const [cards, cards5] = await Promise.all([book.cards(), book.cards5()]);
  const now = Date.now();
  const candidates = cards
    .filter((c) => c.status !== 'merged')
    .map((c) => {
      const five = cards5.find((x) => x.uid === c.uid && x.platform === c.platform);
      const at = Number(five?.updatedAt ?? 0);
      return { card: c, stale: !five?.impression || now - at > STALE_MS, at };
    })
    .filter((x) => x.stale)
    .sort((a, b) => b.card.interactionCount - a.card.interactionCount || a.at - b.at)
    .slice(0, limit * 3);
  const skipped: string[] = [];
  let written = 0;
  for (const c of candidates) {
    if (written >= limit) break;
    const r = await refreshImpressionFor(engine, String(c.card.platform), String(c.card.uid), String(c.card.name ?? ''));
    if (r.ok) written += 1;
    else skipped.push(`${c.card.platform}:${c.card.uid}:${r.reason}`);
  }
  return { checked: candidates.length, written, skipped };
}
