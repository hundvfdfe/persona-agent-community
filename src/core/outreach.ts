/**
 * 主动行为扩展 + 跨平台报障 + 动态发布（社区版，propose_only 优先）。
 *
 * 原则：
 *  - 默认 propose_only：只生成候选，用户点「发」才真发；
 *  - 任何一条主动内容都必须带 grounding（引用记忆 id / 内容来源），没有引用不进队列；
 *  - 内容发现（刷内容/选片）走 connectors 里声明 feed 的连接器；
 *  - 发布（文字/图文/视频）走 connectors 里声明 publish 的连接器（publishViaConnector）；
 *  - 分享/告警的文字发送走 ingest.send（连接器 send → 通用 webhook 桥）；
 *  - 没有连接器就明确报不支持，不假装。
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { PersonBook } from './persons.ts';
import { inQuietHours } from './proactive.ts';

/** 动态卡片图（纯文字动态的图文载体）：委托 src/core/textcard.ts。 */
export async function renderTextCardPng(
  engine: Engine,
  text: string,
  opts: { title?: string; footer?: string; variant?: 'dark' | 'ocean' | 'sunset' | 'paper' | 'forest' } = {},
): Promise<{ ok: boolean; path?: string; error?: string; width?: number; height?: number }> {
  const { renderTextCard } = await import('./textcard.ts');
  return renderTextCard({ text, title: opts.title, footer: opts.footer, variant: opts.variant, outDir: join(engine.store.runtimeDir, 'textcard') });
}

export interface OutreachResult {
  ok: boolean;
  proposalId?: string;
  text?: string;
  grounding?: string[];
  reason?: string;
  mode?: string;
  error?: string;
}

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** 每日配额：按 key 记在 runtime/quota-<key>.json */
export async function takeQuota(root: string, key: string, cap: number): Promise<{ ok: boolean; used: number }> {
  const day = new Date().toISOString().slice(0, 10);
  const p = join(root, 'runtime', `quota-${key}.json`);
  const q = await readJson<{ day: string; used: number }>(p, { day, used: 0 });
  const used = q.day === day ? q.used : 0;
  if (used >= cap) return { ok: false, used };
  await mkdir(join(root, 'runtime'), { recursive: true });
  await writeFile(p, JSON.stringify({ day, used: used + 1 }), 'utf8');
  return { ok: true, used: used + 1 };
}

/* ---------------- 主动社交评分 ---------------- */

export interface ActivePulse { at: number; kind: 'watch' | 'organize' | 'think'; title?: string; text?: string }

export function readActivePulse(runtimeDir: string, now = Date.now()): ActivePulse[] {
  try {
    const raw = readFileSync(join(runtimeDir, 'active-pulse.jsonl'), 'utf8');
    const rows = String(raw).split('\n').filter(Boolean).slice(-40);
    const out: ActivePulse[] = [];
    for (const line of rows) {
      try {
        const j = JSON.parse(line) as ActivePulse;
        if (now - Number(j.at ?? 0) <= 6 * 3600_000) out.push(j);
      } catch {
        /* skip */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function appendActivePulse(runtimeDir: string, p: Omit<ActivePulse, 'at'> & { at?: number }): void {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    appendFileSync(join(runtimeDir, 'active-pulse.jsonl'), JSON.stringify({ at: Date.now(), ...p }) + '\n', 'utf8');
  } catch {
    /* 脉冲写不进去不影响主流程 */
  }
}

export function outreachScore(input: { isCreator: boolean; interactionCount: number; driveScore: number; freshness?: number; pulse?: ActivePulse[] }): {
  score: number;
  parts: { driveScore: number; fam: number; freshness: number; creatorBonus: number; familiarBonus: number; pulseBonus: number };
} {
  const driveScore = Math.min(1, Math.max(0, Number(input.driveScore) || 0.5));
  const fam = Math.min(1, Math.max(0, Number(input.interactionCount) || 0) / 20);
  const freshness = Math.min(1, Math.max(0, Number(input.freshness) || 0));
  const creatorBonus = input.isCreator ? 0.12 : 0;
  const familiarBonus = !input.isCreator && Number(input.interactionCount) >= 20 ? 0.08 : 0;
  const pulseBonus = Math.min(0.15, (input.pulse?.length ?? 0) * 0.06);
  const raw = 0.5 * driveScore + 0.22 * fam + 0.18 * freshness + 0.12 + creatorBonus + familiarBonus + pulseBonus;
  return { score: Math.round(Math.min(1, Math.max(0, raw)) * 1000) / 1000, parts: { driveScore, fam, freshness, creatorBonus, familiarBonus, pulseBonus } };
}

/** 选主动对象：创建者权重 70% / 其他人 30%（只读人物卡，本地） */
export async function pickOutreachTarget(
  engine: Engine,
  opts: { creatorShare?: number; now?: number; allowedPlatforms?: string[] } = {},
): Promise<{ card: { personId: string; platform: 'platform3' | 'platform1' | 'platform2' | 'platform4'; uid: string; displayAlias: string; status: string; lastSeenAt: number; interactionCount: number }; isCreator: boolean } | null> {
  const book = new PersonBook(engine.store.memoryRoot);
  const allowed = opts.allowedPlatforms && opts.allowedPlatforms.length ? new Set(opts.allowedPlatforms) : null;
  const cards = (await book.cards()).filter((c) => c.status !== 'merged' && (!allowed || allowed.has(String(c.platform))));
  if (!cards.length) return null;
  const share = Number(opts.creatorShare ?? 0.7);
  let comfort = false;
  try {
    const cj = JSON.parse(await readFile(join(engine.store.runtimeDir, 'comfort.json'), 'utf8')) as { until?: number; at?: number };
    comfort = Number(cj.until ?? 0) > (opts.now ?? Date.now());
  } catch {
    comfort = false;
  }
  const creator = cards.filter((c) => c.status === 'creator');
  const others = cards.filter((c) => c.status !== 'creator');
  const wantCreator = creator.length > 0 && (comfort || others.length === 0 || Math.random() < share);
  const pool = wantCreator ? creator : others.length ? others : creator;
  if (!pool.length) return null;
  const now = opts.now ?? Date.now();
  let quiet = false;
  try {
    const values = (await engine.settings.load()).values;
    quiet = inQuietHours(String(values['proactive.quietHours'] ?? '22:00-06:00'), now);
  } catch {
    quiet = false;
  }
  const quietFactor = quiet ? 0.2 : 1;
  const scored = pool.map((c) => {
    const hoursSince = (now - c.lastSeenAt) / 3_600_000;
    const r = outreachScore({ isCreator: c.status === 'creator', interactionCount: c.interactionCount, driveScore: 0.5, freshness: Math.min(1, hoursSince / 12) });
    return { card: c, score: Math.round(r.score * quietFactor * 1000) / 1000 };
  });
  scored.sort((a, b) => b.score - a.score);
  const pick = scored[0];
  return { card: pick.card, isCreator: pick.card.status === 'creator' };
}

/** 主动找人聊天：先读该对象的历史记忆，再生成候选（propose_only） */
export async function draftTalk(engine: Engine, opts: { platform?: string } = {}): Promise<OutreachResult> {
  const target = await pickOutreachTarget(engine);
  if (!target) return { ok: false, error: 'no_person_card' };
  const v = (await engine.settings.load()).values;
  if (v['proactive.app.platform3'] !== true && v['proactive.type.dm'] !== true) {
    return { ok: false, error: 'switches_off', reason: '三层开关未全开（应用/行为类型）' };
  }
  const mem = engine.store.memoryBySubject(target.card.uid, 30);
  const mine = mem.filter((m) => m.subject_id === target.card.uid && !m.superseded_by).slice(-5);
  const citations = mine.map((m) => m.id);
  const grounding = mine.map((m) => `记忆 ${m.id.slice(0, 8)}：${m.text.slice(0, 30)}`);
  const { fallbackOpener } = await import('./grounding.ts');
  const { cleanOutbound } = await import('./outbound.ts');
  const opener = cleanOutbound(fallbackOpener(Date.now()));
  const freshness = Math.min(1, (Date.now() - target.card.lastSeenAt) / 3_600_000 / 12);
  const scored = outreachScore({ isCreator: target.isCreator, interactionCount: target.card.interactionCount, driveScore: engine.proactiveDriveScore(), freshness });
  const prop = await engine.propose({
    trigger: 'drive',
    reason: `主动找人：${target.card.displayAlias}（${target.card.platform}）${target.isCreator ? '· 创建者' : '· 普通网友'}；引用 ${citations.length} 条记忆；评分 ${scored.score}`,
    citations: citations.length ? citations : [`person:${target.card.personId}`],
    platform: opts.platform ?? target.card.platform,
    sessionId: `${target.card.platform}:${target.card.uid}`,
    type: 'dm',
    text: opener,
    score: scored.score,
  });
  try {
    await mkdir(join(engine.store.runtimeDir), { recursive: true });
    const { appendFile } = await import('node:fs/promises');
    await appendFile(join(engine.store.runtimeDir, 'proactive-memory.log.jsonl'), JSON.stringify({ at: Date.now(), person: target.card.personId, used: citations, grounding, ok: prop.ok }) + '\n', 'utf8');
  } catch {
    /* ignore */
  }
  return prop.ok ? { ok: true, proposalId: prop.id, text: opener, grounding, mode: String(v['proactive.mode'] ?? 'propose_only') } : { ok: false, error: prop.error };
}

/* ---------------- 内容发现（连接器 feed） ---------------- */

export interface FeedPickItem {
  id: string;
  title: string;
  owner: string;
  url: string;
  cover?: string;
  tname?: string;
}

/** 让声明了 feed 的连接器交一批内容；没有连接器 → [] */
async function fetchFeedItems(limit = 20): Promise<{ ok: boolean; reason?: string; items: FeedPickItem[] }> {
  try {
    const { fetchFeed } = await import('./connectors/registry.ts');
    const r = await fetchFeed({ limit });
    if (!r || r.ok === false || !Array.isArray(r.items)) return { ok: false, reason: String(r?.reason ?? 'feed_failed'), items: [] };
    const items: FeedPickItem[] = r.items.map((x: Record<string, unknown>, i: number) => ({
      id: String(x.id ?? `item-${i}`),
      title: String(x.title ?? ''),
      owner: String(x.author ?? ''),
      url: String(x.url ?? ''),
      cover: x.cover ? String(x.cover) : '',
      tname: Array.isArray(x.tags) ? String((x.tags as unknown[])[0] ?? '') : '',
    }));
    return { ok: items.length > 0, reason: items.length ? undefined : 'feed_empty', items };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), items: [] };
  }
}

/** 视频评论候选：经连接器发现内容 → 按兴趣选片 → 带 grounding 的评论草稿 */
export async function draftVideoComment(engine: Engine, platform: 'platform2' | 'platform1' = 'platform2'): Promise<OutreachResult> {
  try {
    const feed = await fetchFeedItems(20);
    if (!feed.items.length) return { ok: false, error: feed.reason ?? 'no_feed_connector', reason: '没有声明内容发现能力（capabilities().feed=true）的连接器' };
    const mem = engine.store.recentMemory(200);
    const words = mem.flatMap((m) => m.text.split(/[\s，。,.!！?？]/)).filter((w) => w.length >= 2);
    const pick = feed.items.map((x) => ({ ...x, s: words.filter((w) => x.title.includes(w)).length })).sort((a, b) => b.s - a.s)[0];
    const grounding = [`内容《${pick.title}》`, `作者 ${pick.owner || '未知'}`, pick.tname ? `标签「${pick.tname}」` : ''].filter(Boolean);
    if (!grounding.length) return { ok: false, error: 'no_grounding' };
    const text = `看了《${pick.title}》（作者 ${pick.owner || '未知'}），${pick.s > 0 ? '正好对上我一直在意的点' : '讲得挺清楚'}。${pick.tname ? `「${pick.tname}」这一类里，` : ''}我觉得这类内容值得多来点。`;
    const prop = await engine.propose({
      trigger: 'content',
      reason: `视频评论候选：${pick.id}（grounding ${grounding.length} 项）`,
      citations: [`feed:${pick.id}`, ...grounding],
      platform,
      sessionId: 'owner:main',
      type: 'comment',
      text,
      score: 0.6,
    });
    return prop.ok ? { ok: true, proposalId: prop.id, text, grounding, mode: 'propose_only', reason: '按兴趣匹配生成' } : { ok: false, error: prop.error };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 160) };
  }
}

export interface ShareVideo {
  itemId: string;
  title: string;
  owner: string;
  url: string;
  cover?: string;
  tname?: string;
  why: string;
}

/** 主动分享：从连接器 feed 里挑一条「跟记忆/人格兴趣对得上」的内容 */
export async function pickVideoForShare(engine: Engine): Promise<ShareVideo | null> {
  try {
    const feed = await fetchFeedItems(20);
    if (!feed.items.length) return null;
    const mem = engine.store.recentMemory(200);
    const words = mem.filter((m) => !m.superseded_by).flatMap((m) => m.text.split(/[\s，。,.!！?？、]/)).filter((w) => w.length >= 2);
    try {
      const kernel = await (engine as unknown as { persona?: { load: () => Promise<Record<string, unknown>> } }).persona?.load();
      for (const list of [kernel?.interests, kernel?.stickerPreference]) {
        if (Array.isArray(list)) words.push(...list.map((x) => String(x)).filter((w) => w.length >= 2));
      }
    } catch {
      /* 人格不可用：只用记忆词 */
    }
    const scored = feed.items
      .map((x) => {
        const hits = [...new Set(words.filter((w) => x.title.includes(w) || (x.tname && x.tname.includes(w))))];
        return { ...x, hits, score: hits.length };
      })
      .sort((a, b) => b.score - a.score || Math.random() - 0.5);
    const pick = scored[0];
    return { ...pick, url: pick.url || `feed://${pick.id}`, why: pick.hits.length ? `标题/标签对上记忆里的「${pick.hits.slice(0, 3).join('、')}」` : '推荐流里挑的，先当个话题' };
  } catch {
    return null;
  }
}

export interface ShareJudgment {
  ok: boolean;
  selfScore: number;
  targetScore: number;
  selfHits: string[];
  targetHits: string[];
  prob: number;
  why: string;
}

/** 分享前的双向匹配：人格兴趣 × 对方记忆兴趣 */
export async function judgeShare(engine: Engine, target: { uid: string; name?: string }, video: ShareVideo): Promise<ShareJudgment> {
  const text = `${video.title} ${video.tname ?? ''}`;
  const tokenize = (s: string) => String(s ?? '').split(/[\s，。,.!！?？、;；:：/|()（）\[\]【】]+/).filter((w) => w.length >= 2);
  let selfHits: string[] = [];
  try {
    const kernel = await (engine as unknown as { persona?: { load: () => Promise<Record<string, unknown>> } }).persona?.load();
    const interests = [kernel?.interests, kernel?.stickerPreference].flatMap((x) => (Array.isArray(x) ? x : [])).map((x) => String(x));
    selfHits = [...new Set(interests.filter((w) => text.includes(w)))];
  } catch {
    selfHits = [];
  }
  let targetHits: string[] = [];
  try {
    const mem = engine.store.memoryBySubject(target.uid, 40);
    const mine = mem.filter((m) => String(m.subject_id ?? '') === target.uid || String(m.scope_id ?? '').includes(target.uid));
    const videoWords = tokenize(text);
    targetHits = [...new Set(videoWords.filter((w) => mine.some((m) => !m.cold && !m.superseded_by && String(m.text).includes(w))))].slice(0, 8);
  } catch {
    targetHits = [];
  }
  const selfScore = Math.min(1, selfHits.length / 2);
  const targetScore = Math.min(1, targetHits.length / 2);
  const both = selfHits.length > 0 && targetHits.length > 0;
  const prob = both ? Math.min(0.9, 0.32 + 0.32 * selfScore + 0.26 * targetScore) : selfHits.length ? Math.min(0.6, 0.2 + 0.3 * selfScore) : targetHits.length ? Math.min(0.45, 0.14 + 0.26 * targetScore) : 0;
  return {
    ok: prob > 0,
    selfScore,
    targetScore,
    selfHits,
    targetHits,
    prob,
    why: both
      ? `人格兴趣命中 ${selfHits.slice(0, 3).join('/')}；对方兴趣命中 ${targetHits.slice(0, 3).join('/')}`
      : selfHits.length
        ? `人格兴趣命中 ${selfHits.slice(0, 3).join('/')}，对方暂无证据`
        : targetHits.length
          ? `对方兴趣命中 ${targetHits.slice(0, 3).join('/')}，人格侧无直接命中`
          : '两边都没命中，跳过',
  };
}

/** 把内容分享给一个人：文案由模型生成（离线退回模板），发送走 ingest（连接器 send → 通用 webhook 桥） */
export async function shareVideoToTarget(
  engine: Engine,
  target: { card: { platform: 'platform3' | 'platform1' | 'platform2' | 'platform4'; uid: string }; isCreator: boolean },
  video: ShareVideo,
  opts: { selfToday?: string[] } = {},
): Promise<{ ok: boolean; via?: string; error?: string; text: string }> {
  const { cleanOutbound } = await import('./outbound.ts');
  const selfToday = (opts.selfToday ?? []).map((t) => String(t || '').replace(/\s+/g, ' ').trim()).filter((t) => t.length >= 4).slice(0, 3);
  const hasSelf = selfToday.length > 0;
  const fallbackText = cleanOutbound(`看到这个，想到你：《${video.title}》（作者 ${video.owner || '未知'}）\n${video.url}`);
  let text = fallbackText;
  try {
    const kernel = await (engine as unknown as { persona?: { load: () => Promise<Record<string, unknown>> } }).persona?.load();
    const { chat } = await import('./provider.ts');
    const cfg = await engine.providerCfgForTools();
    const style = [
      kernel?.name ? `你是「${String(kernel.name)}」` : '',
      kernel?.oneLiner ? `一句话人设：${String(kernel.oneLiner).slice(0, 120)}` : '',
      kernel?.personality ? `性格内核：${String(kernel.personality).slice(0, 300)}` : '',
      kernel?.speech ? `说话方式：${String(kernel.speech)}` : '',
      Array.isArray(kernel?.traits) && kernel?.traits.length ? `性格：${(kernel.traits as string[]).slice(0, 4).join('、')}` : '',
    ]
      .filter(Boolean)
      .join('；');
    const r = await chat(
      [
        {
          role: 'system',
          content: `${style ? style + '。' : ''}你在给${target.isCreator ? '主人' : '一个熟人'}分享一个内容。写 1–2 句自然的话：说清你为什么看它、为什么觉得对方会喜欢，可以带一点你的语气。禁止用「刷到一个视频，觉得你会喜欢」这种模板句，禁止复述标题，禁止提 AI/记忆/推荐算法。只输出分享语，不要贴链接。30–70 字。${hasSelf ? '另可顺带一句你自己今天在干嘛，别写成日记。' : ''}`,
        },
        { role: 'user', content: `内容：《${video.title}》\n作者：${video.owner || '未知'}\n标签：${video.tname ?? '未知'}\n匹配理由：${video.why ?? '（无）'}${hasSelf ? `\n我自己今天的事：${selfToday.join(' / ')}` : ''}` },
      ],
      cfg,
      { temperature: 0.9 },
    );
    const line = cleanOutbound(String(r.text ?? '').split('\n')[0]).trim().slice(0, 120);
    if (!r.offline && line && !/刷到一个视频|觉得你会喜欢/.test(line)) text = `${line}\n${video.url}`;
  } catch {
    /* 模型不可用：保留兜底文案 */
  }
  const { getIngest } = await import('./channels.ts');
  const ing = getIngest();
  if (!ing) return { ok: false, error: 'ingest_down', text };
  const r = await ing.send(target.card.platform as never, target.card.uid, target.card.uid, text);
  return { ok: r.ok, via: target.card.platform, error: r.error, text };
}

/** 动态草稿：有 grounding 才生成（只产候选，不直接发） */
export async function draftDynamic(engine: Engine): Promise<OutreachResult> {
  try {
    const pending = (await engine.listProposals()).find((p) => p.platform === 'platform2' && p.type === 'post' && (p.state === 'queued' || p.state === 'revalidated'));
    if (pending) return { ok: true, proposalId: pending.id, text: pending.text, mode: 'propose_only', reason: '已有待审草稿，未重复生成' };
  } catch {
    /* 队列读不到就继续生成，不让草稿功能整体挂掉 */
  }
  const mem = engine.store.memorySince(Date.now() - 7 * 86_400_000, 200);
  const recent = mem
    .filter((m) => !m.superseded_by && Date.now() - m.mention_time < 7 * 86_400_000)
    .map((m) => ({ ...m, text: String(m.text ?? '').replace(/^\[[^\]]{1,12}\]/, '').replace(/\s+/g, ' ').trim() }))
    .filter((m) => m.text.length >= 6);
  if (!recent.length) return { ok: false, error: 'no_grounding', reason: '最近 7 天没有可用记忆作引用，不生成' };

  const stale = /(刷(?:视频|平台1|平台2)|观后感|刷了?\s*\d*\s*条视频|好累|累死|累得|困了|困得|躺平|装死|发呆|冰箱)/;
  const own = recent.filter((m) => !stale.test(m.text)).slice(-8);
  const anchors = (own.length ? own : recent).slice(-6);

  let history: Array<{ text?: string }> = [];
  try {
    history = await readJson<Array<{ text?: string }>>(join(engine.store.runtimeDir, 'dynamic-history.json'), []);
  } catch {
    history = [];
  }
  const recentTexts = history.slice(-6).map((x) => String(x.text ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);

  const kernel = await engine.persona.load();
  const system = [
    kernel.name ? `你是「${kernel.name}」。` : '',
    kernel.oneLiner ? `一句话人设：${String(kernel.oneLiner).slice(0, 120)}` : '',
    kernel.personality ? `性格内核：${String(kernel.personality).slice(0, 260)}` : '',
    kernel.speech ? `说话方式：${kernel.speech}` : '',
    '你现在要发一条自己的动态。要求：',
    '· 1–3 句短句，像人随手在手机上写的；可以有小情绪、小得意、小犹豫，不要端着。',
    '· 第一句先写你自己今天在做什么 / 在想什么 / 决定了什么 / 在意谁。',
    '· 写出来的必须像一个有自己生活的人：有自己的判断、偏好或一点点小发现。',
    '· 材料里没有的地点、人物、天气、外卖、购物一律不许编；数字只能用材料里真实出现的。',
    '· 不要写成固定任务总结、运营复盘、打卡或“今天也要加油”；不要每篇同一个模板。',
    '· 不要提 AI/模型/提示词/生成。只输出这条动态的正文，不要解释。',
  ]
    .filter(Boolean)
    .join('\n');
  const user = [`今天/最近真实发生、可以拿来当锚点的：${anchors.map((m) => m.text.slice(0, 70)).join(' | ') || '（无）'}`, `最近发过的动态（禁止复用、禁止同一种开头）：${recentTexts.map((t) => t.slice(0, 80)).join(' | ') || '（无）'}`].join('\n');

  let text = await engine.generateText(system, user, { maxTokens: 320, temperature: 0.95, timeoutMs: 40_000 });
  text = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length < 8) {
    const anchor = anchors[0]?.text?.slice(0, 40) || '今天的事';
    text = `今天在想「${anchor}」这件事。先这样，明天再看看。`;
  }
  text = text.slice(0, 220);

  const prop = await engine.propose({
    trigger: 'content',
    reason: `动态草稿：引用 ${anchors.length} 条记忆`,
    citations: anchors.map((m) => m.id),
    platform: 'platform2',
    sessionId: 'owner:main',
    type: 'post',
    text,
    score: 0.5,
  });
  return prop.ok ? { ok: true, proposalId: prop.id, text, grounding: anchors.map((m) => m.text.slice(0, 24)), mode: 'propose_only' } : { ok: false, error: prop.error };
}

/* ---------------- 跨平台报障（连接器健康） ---------------- */

export interface HealthState {
  platform: string;
  status: 'ok' | 'degraded' | 'down';
  reason: string;
  at: number;
}

export async function healthSnapshot(engine: Engine): Promise<HealthState[]> {
  void engine;
  const now = Date.now();
  const out: HealthState[] = [];
  try {
    const { describeConnectors } = await import('./connectors/registry.ts');
    for (const c of await describeConnectors()) {
      const h = c.health as { ok?: boolean; detail?: string } | null;
      out.push({
        platform: String(c.id),
        status: !h ? 'ok' : h.ok === false ? 'down' : 'ok',
        reason: !h ? '未提供健康检查' : String(h.detail ?? (h.ok === false ? '异常' : '正常')),
        at: now,
      });
    }
  } catch {
    /* 连接器目录不可读 */
  }
  return out;
}

/** 某链路异常时，用连接器给创建者发告警；去重窗口与渠道都由设置决定 */
export async function raiseAlert(engine: Engine, failed: string, detail: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; via?: string; skipped?: string }> {
  const v = (await engine.settings.load()).values;
  const dedupeMs = Math.max(1, Number(v['alert.dedupeHours'] ?? 24)) * 3_600_000;
  const file = join(engine.store.runtimeDir, 'alert-sent.json');
  const sent = await readJson<Record<string, number>>(file, {});
  if (!opts.force && sent[failed] && Date.now() - sent[failed] < dedupeMs) return { ok: false, skipped: 'already_sent_recently' };
  const text = `【异常告警】${failed} 出问题了：${detail}。请到控制台处理。`;
  const markSent = async (via: string) => {
    sent[failed] = Date.now();
    await writeFile(file, JSON.stringify(sent), 'utf8');
    await engine.store.audit({ at: Date.now(), type: 'config', scope: 'alert', detail: { failed, via, ok: true } });
  };
  try {
    const cards = (await new PersonBook(engine.store.memoryRoot).cards()).filter((c) => c.status === 'creator');
    const dc = cards[0];
    if (dc) {
      const { getIngest } = await import('./channels.ts');
      const ing = getIngest();
      if (ing) {
        const r = await ing.send(dc.platform as never, dc.uid, dc.uid, text);
        if (r.ok) {
          await markSent(String(dc.platform));
          return { ok: true, via: String(dc.platform) };
        }
      }
    }
  } catch {
    /* 连接器不可用：如实返回 */
  }
  return { ok: false, skipped: 'no_channel_or_owner' };
}

/* ---------------- 动态发布（统一走 connectors.publishViaConnector） ---------------- */

export interface PublishResultShape {
  ok: boolean;
  supported: boolean;
  reason: string;
  via?: string;
  connector?: string;
  jobId?: string;
  url?: string;
  images?: number;
  evidence?: string;
  ms?: number;
  [k: string]: unknown;
}

/** 发布一条动态：按体裁交给声明 publish 的连接器（text / image / video） */
export async function publishQzone(engine: Engine, text: string, images: string[] = [], opts: { manual?: boolean } = {}): Promise<PublishResultShape> {
  if (opts.manual !== true) {
    try {
      if (await engine.isAsleep(Date.now())) return { ok: false, supported: true, reason: 'sleeping: 正在睡觉，不自动发布（手动触发不受限）' };
    } catch {
      /* 判睡不可用就不拦 */
    }
    try {
      const { solemnInfo } = await import('./calendar.ts');
      const s = solemnInfo(new Date());
      if (s.solemn) return { ok: false, supported: true, reason: `solemn_day: 今天是${s.label}，不自动发布` };
    } catch {
      /* 日历不可用就不拦 */
    }
  }
  const files = images.filter(Boolean);
  const kind = files.length ? 'image' : 'text';
  try {
    const { publishViaConnector } = await import('./connectors/registry.ts');
    const r = await publishViaConnector({ kind, file: files[0], files, text, title: text.slice(0, 40) });
    return { ok: Boolean(r.ok), supported: true, reason: r.ok ? 'published' : String(r.reason ?? r.error ?? 'publish_failed'), via: `connector:${r.connector}`, connector: r.connector, jobId: r.jobId, url: r.url, images: files.length, evidence: r.evidence, ms: r.ms, raw: r };
  } catch (e) {
    return { ok: false, supported: true, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** 从素材库（media_library）随机抽一张图；没有就返回空串 */
export async function pickRandomMomentImage(engine: Engine): Promise<string> {
  try {
    const base = join(engine.store.memoryRoot, 'media_library');
    const out: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p, depth + 1);
          continue;
        }
        if (/\.(png|jpe?g|webp)$/i.test(name)) out.push(p);
      }
    };
    walk(base, 0);
    const usable = out.filter((p) => {
      try {
        return statSync(p).size > 8 * 1024;
      } catch {
        return false;
      }
    });
    if (!usable.length) return '';
    return usable[Math.floor(Math.random() * usable.length)];
  } catch {
    return '';
  }
}

/**
 * 图文/视频动态发布（统一走连接器）：
 *  - publishPlatform1Moment(engine, text)                     纯文字：现生成一张文字卡作图文载体
 *  - publishPlatform1Moment(engine, text, [cardPath])         图文
 *  - publishPlatform1Moment(engine, text, { images })         图文
 *  - publishPlatform1Moment(engine, text, { videoPath })      视频
 */
export async function publishPlatform1Moment(
  engine: Engine,
  text: string,
  imagesOrOpts: string[] | { images?: string[]; videoPath?: string; fast?: boolean; noLocalBgm?: boolean; music?: boolean; manual?: boolean; hasVoice?: boolean } = [],
): Promise<PublishResultShape> {
  const opts = Array.isArray(imagesOrOpts) ? { images: imagesOrOpts } : imagesOrOpts || {};
  // 睡眠闸：睡着时只拦自主发布，手动触发（manual=true）不受限
  if (opts.manual !== true) {
    try {
      if (await engine.isAsleep(Date.now())) return { ok: false, supported: true, reason: 'sleeping: 正在睡觉，不自动发布（手动触发不受限）' };
    } catch {
      /* 判睡不可用就不拦 */
    }
  }
  let files = (Array.isArray(opts.images) ? opts.images : []).filter(Boolean);
  let kind: 'text' | 'image' | 'video' = 'text';
  if (opts.videoPath) {
    files = [String(opts.videoPath)];
    kind = 'video';
  } else if (files.length) {
    kind = 'image';
  } else {
    // 纯文字：现生成一张文字卡当图文载体；生成失败就按纯文字发
    try {
      const card = await renderTextCardPng(engine, text);
      if (card.ok && card.path) {
        files = [card.path];
        kind = 'image';
      }
    } catch {
      /* 退回纯文字 */
    }
  }
  try {
    const { publishViaConnector } = await import('./connectors/registry.ts');
    const r = await publishViaConnector({ kind, file: files[0], files, text, title: text.slice(0, 40) });
    return { ok: Boolean(r.ok), supported: true, reason: r.ok ? 'published' : String(r.reason ?? r.error ?? 'publish_failed'), via: `connector:${r.connector}`, connector: r.connector, jobId: r.jobId, url: r.url, images: files.length, evidence: r.evidence, ms: r.ms, raw: r };
  } catch (e) {
    return { ok: false, supported: true, reason: e instanceof Error ? e.message : String(e) };
  }
}