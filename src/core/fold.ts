/**
 * 会话折叠（里程碑 B）
 *
 * 目标：token 到 context_window × foldWatermark 时，把最早 N 条压成“摘要 + 指针 + 关键状态”，
 * 保留最近 M 条原文；**会话 id 与编号不变**（永不开新会话）。
 *
 * 约束（来自文档）：
 *  - 人格锚点、关键状态、Flash 记忆、最近 M 条原文豁免压缩；
 *  - 完整细节卸载到外部，只留一行摘要 + 指针；
 *  - 摘要同步写派生层，L0 永久保留；压缩失败不丢数据（只可能影响体验）；
 *  - 摘要不得作为唯一依据：派生条目带 derived=true 与指向 L0 的指针。
 */

import type { ArchiveRecord, MemoryItem } from './store.ts';
import { Store } from './store.ts';
import { estTokens } from './persona.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface FoldConfig {
  budget: number;
  watermark: number;
  keepRecent: number;
  batch: number;
}

export interface FoldResult {
  folded: boolean;
  reason: string;
  keptMessages: number;
  foldedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  summary?: string;
  keyStates?: string[];
  pointer?: { file: string; byteOffset: number; length: number; shard: string };
  derivedId?: string;
}

const KEY_RULES: Array<{ label: string; re: RegExp }> = [
  { label: '承诺', re: /(答应|保证|说好|承诺|我会|我打算|待办|别忘了|提醒我)/ },
  { label: '情绪基调', re: /(难过|生气|开心|焦虑|累|崩溃|失望|害怕|太好了)/ },
  { label: '未解决', re: /(没解决|还没|回头再说|先这样|吵|矛盾|误会)/ },
  { label: '人格相关', re: /(我(?:最)?(?:喜欢|讨厌|习惯)|我的原则|我不接受|别这么对我)/ },
  { label: '人物', re: /(我妈|我爸|朋友|同事|对象|老婆|老公|孩子|老师|老板)/ },
];

/** 从被折叠的消息里抽“关键状态”（不压缩、原样保留） */
export function extractKeyStates(msgs: ArchiveRecord[]): string[] {
  const out: string[] = [];
  for (const m of msgs) {
    if (m.role === 'system_event') continue;
    for (const r of KEY_RULES) {
      if (r.re.test(m.text)) {
        out.push(`[${r.label}] ${m.text.slice(0, 40)}`);
        break;
      }
    }
  }
  // 去重、限长：关键状态是“给上下文看一眼”，不是复制全文
  return [...new Set(out)].slice(0, 5);
}

/**
 * 规则层摘要：不做语义编造，只陈述覆盖范围与主题词。
 * 2026-11 增强：把「她说过的承诺/心里话」也收进摘要——此前摘要只看用户侧，
 * 折叠之后她答应过的事就彻底消失了（"我明天提醒你" 12 轮后与自己无关）。
 */
export function buildSummary(msgs: ArchiveRecord[], keyStates: string[]): string {
  const users = msgs.filter((m) => m.role === 'user');
  const mine = msgs.filter((m) => m.role === 'assistant');
  const first = users[0]?.text.slice(0, 30) ?? '';
  const last = msgs[msgs.length - 1]?.text.slice(0, 30) ?? '';
  const topics = [...new Set(keyStates.map((k) => k.replace(/^\[[^\]]+\]\s*/, '').slice(0, 12)))].slice(0, 5);
  const promises = mine
    .filter((m) => /(答应|保证|说好|约好|我会|我陪你|明天|后天|下次|回头|记得|别忘了)/.test(m.text))
    .map((m) => m.text.replace(/\s+/g, ' ').slice(0, 40))
    .slice(-2);
  const head = `折叠了 ${msgs.length} 条早期对话（对方 ${users.length} 条 / 我 ${mine.length} 条；首条「${first}」…末条「${last}」）`;
  const tail = promises.length ? `；我说过的话：${promises.join(' / ')}` : '';
  return `${head}；要点：${topics.join('、') || '以日常闲聊为主'}${tail}`;
}

export async function foldSession(store: Store, sessionId: string, cfg: FoldConfig): Promise<FoldResult> {
  // P0：折叠只读「最近窗口 + 余量」，绝不 readArchive 全量（历史会话也只扫最近若干天分片）
  // 读的是**折叠后的当前视图**：否则第二次折叠会把已经折过的内容再折一遍，永不收敛。
  const msgs = await store.readSessionMessages(sessionId, cfg.keepRecent + 400);
  const tokensBefore = msgs.reduce((a, m) => a + estTokens(m.text), 0);

  if (msgs.length <= cfg.keepRecent + 1) {
    return { folded: false, reason: 'too_few_messages', keptMessages: msgs.length, foldedMessages: 0, tokensBefore, tokensAfter: tokensBefore };
  }
  const limit = Math.floor(cfg.budget * cfg.watermark);
  if (tokensBefore <= limit) {
    return {
      folded: false,
      reason: 'below_watermark',
      keptMessages: msgs.length,
      foldedMessages: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  const maxFold = msgs.length - cfg.keepRecent;
  const foldCount = Math.max(1, Math.min(cfg.batch, maxFold));
  const foldSet = msgs.slice(0, foldCount);
  const keep = msgs.slice(foldCount);

  const keyStates = extractKeyStates(foldSet);
  const summary = buildSummary(foldSet, keyStates);

  // 指针：指向被折叠区间的第一条在 L0 分片里的字节位置
  const pointer = await store.locate(foldSet[0]);

  // 3.10 journal：动数据之前先记“打算做什么”，崩了能续跑/补偿
  const journalId = `fold-${Date.now().toString(36)}`;
  await writeJournal(store, {
    id: journalId,
    sessionId,
    at: Date.now(),
    stage: 'begin',
    summary,
    covers: foldSet.map((r) => (r.file ?? '') + '#' + r.seq),
    pointer: pointer ? `${pointer.file}#off=${pointer.byteOffset},len=${pointer.length}` : null,
  });

  // 结构事件：记录折叠区间与指针（源层只追加，不改历史）
  await store.appendArchive({
    at: Date.now(),
    role: 'system_event',
    text: summary,
    gated: 'allow',
    scope_type: foldSet[0].scope_type,
    scope_id: foldSet[0].scope_id,
    session_id: sessionId,
    event: 'session_folded',
    covers: foldSet.map((r) => (r.file ?? '') + '#' + r.seq),
  });
  await updateJournal(store, journalId, { stage: 'archived' });

  // 派生层：摘要条目（derived=true，必须带 L0 指针；检索不得只用它）
  const derived = await store.addMemory({
    text: summary,
    kind: 'event',
    scope_type: foldSet[0].scope_type,
    scope_id: foldSet[0].scope_id,
    visibility: 'owner_only',
    subject_id: foldSet[0].subject_id ?? 'owner',
    source_refs: pointer ? [`${pointer.file}#off=${pointer.byteOffset},len=${pointer.length}`] : [],
    mention_time: Date.now(),
    event_time: null,
    valid_range: null,
    w0: 1.2,
    load_bearing: 1.5,
    flash: false,
    emotion: { valence: 'neu', arousal: 0.2, label: '平静', source: 'rule' },
    location: false,
    derived: true,
  });
  await updateJournal(store, journalId, { stage: 'done', derivedId: derived.id });
  await clearJournal(store, journalId);

  // 折叠后真正留在上下文里的只有 keep + summary（keyStates 只是 FoldResult 的诊断字段，
  // 不进 prompt）——计入它会把"折叠省了多少"算歪。
  const tokensAfter = keep.reduce((a, m) => a + estTokens(m.text), 0) + estTokens(summary);

  await store.audit({
    at: Date.now(),
    type: 'config',
    scope: sessionId,
    detail: {
      action: 'fold',
      folded: foldSet.length,
      kept: keep.length,
      tokensBefore,
      tokensAfter,
      pointer: pointer ? `${pointer.file}@${pointer.byteOffset}` : null,
      derivedId: derived.id,
    },
  });

  return {
    folded: true,
    reason: 'folded',
    keptMessages: keep.length,
    foldedMessages: foldSet.length,
    tokensBefore,
    tokensAfter,
    summary,
    keyStates,
    pointer: pointer ?? undefined,
    derivedId: derived.id,
  };
}

/** 最近一次折叠留下的上下文（摘要 + 指针），供提示词注入 */
export async function foldContext(store: Store, sessionId: string): Promise<{ summary: string; pointer: string | null } | null> {
  const ev = await store.lastStructuralEvent(sessionId, 'session_folded');
  if (!ev) return null;
  const derived = findDerivedByText(store, ev.text);
  return { summary: ev.text, pointer: derived?.source_refs[0] ?? null };
}

/** 用 FTS 精确定位派生摘要（不扫全库） */
function findDerivedByText(store: Store, text: string): MemoryItem | null {
  const ids = store.searchMemory(String(text ?? '').slice(0, 40), 20);
  const hit = store.memoryByIds(ids, 20).find((m) => m.derived === true && m.text === text);
  if (hit) return hit;
  return store.recentMemory(120).find((m) => m.derived === true && m.text === text) ?? null;
}

/* ---------------- 3.10 折叠 journal + 重入补偿 ---------------- */

interface FoldJournalEntry {
  id: string;
  sessionId: string;
  at: number;
  /** begin → archived（结构事件已写）→ done（派生条目已写） */
  stage: 'begin' | 'archived' | 'done';
  summary: string;
  covers: string[];
  pointer: string | null;
  derivedId?: string;
}

function journalPath(store: Store): string {
  return join(store.runtimeDir, 'fold-journal.json');
}

/**
 * 会话 id → 记忆作用域。会话 id 形如 `platform3:private:<uid>` / `platform3:group:<gid>` / `console:main`。
 * 解析不出来才退回 owner/main（控制台单用户）。
 */
export function scopeFromSessionId(sessionId: string): { scope_type: 'owner' | 'private' | 'group' | 'comment'; scope_id: string } {
  const parts = String(sessionId || '').split(':');
  if (parts.length >= 3) {
    const kind = parts[1];
    const id = parts.slice(2).join(':');
    if (id) {
      if (kind === 'group') return { scope_type: 'group', scope_id: id };
      if (kind === 'private') return { scope_type: 'private', scope_id: id };
      if (kind === 'comment') return { scope_type: 'comment', scope_id: id };
    }
  }
  return { scope_type: 'owner', scope_id: 'main' };
}

async function readJournalFile(store: Store): Promise<FoldJournalEntry[]> {
  const p = journalPath(store);
  if (!existsSync(p)) return [];
  try {
    const j = JSON.parse(await readFile(p, 'utf8')) as { entries?: FoldJournalEntry[] };
    return Array.isArray(j.entries) ? j.entries : [];
  } catch {
    return [];
  }
}

async function writeJournalFile(store: Store, entries: FoldJournalEntry[]): Promise<void> {
  await mkdir(store.runtimeDir, { recursive: true });
  await writeFile(journalPath(store), JSON.stringify({ entries }, null, 2), 'utf8');
}

async function writeJournal(store: Store, entry: FoldJournalEntry): Promise<void> {
  const entries = await readJournalFile(store);
  entries.push(entry);
  await writeJournalFile(store, entries);
}

async function updateJournal(store: Store, id: string, patch: Partial<FoldJournalEntry>): Promise<void> {
  const entries = await readJournalFile(store);
  const i = entries.findIndex((e) => e.id === id);
  if (i < 0) return;
  entries[i] = { ...entries[i], ...patch };
  await writeJournalFile(store, entries);
}

async function clearJournal(store: Store, id: string): Promise<void> {
  const entries = (await readJournalFile(store)).filter((e) => e.id !== id);
  await writeJournalFile(store, entries);
}

/**
 * 重入补偿：启动时（以及每轮开头）扫 journal。
 *  - begin：多半是写到一半崩了。看 L0 里有没有同样的结构事件：
 *      没写 → 什么都没发生，直接丢掉 journal；
 *      写了但派生条目缺 → 补写派生条目（幂等，文本相同则不重复插）；
 *  - archived：同上，只补派生；
 *  - done：收尾清理。
 * 全程只做“补齐”，不做删除；L0 永远只追加。
 */
export async function recoverFolds(store: Store): Promise<{ recovered: number; cleaned: number; details: string[] }> {
  const entries = await readJournalFile(store);
  if (!entries.length) return { recovered: 0, cleaned: 0, details: [] };
  const details: string[] = [];
  let recovered = 0;
  let cleaned = 0;
  const archive = await store.readArchive();
  for (const e of entries) {
    if (e.stage === 'done') {
      await clearJournal(store, e.id);
      cleaned++;
      details.push(`${e.id} 已完成，清理`);
      continue;
    }
    const ev = archive.find((r) => r.role === 'system_event' && r.text === e.summary && r.session_id === e.sessionId);
    if (!ev) {
      await clearJournal(store, e.id);
      cleaned++;
      details.push(`${e.id} 结构事件未写入（没造成半截状态），清理`);
      continue;
    }
    const found = findDerivedByText(store, e.summary);
    if (found) {
      await clearJournal(store, e.id);
      cleaned++;
      details.push(`${e.id} 派生条目已在，清理`);
      continue;
    }
    // 补偿：把缺的派生摘要补上（带 L0 指针）
    // 作用域必须跟着会话走：以前这里写死 owner:main，等于把任意群/私聊的摘要
    // 塞进创建者主作用域（跨场景泄漏，审计 V3）。
    const sc = scopeFromSessionId(e.sessionId);
    await store.addMemory({
      text: e.summary,
      kind: 'event',
      scope_type: sc.scope_type,
      scope_id: sc.scope_id,
      visibility: sc.scope_type === 'owner' ? 'owner_only' : 'scope',
      subject_id: sc.scope_type === 'owner' ? 'owner' : null,
      source_refs: e.pointer ? [e.pointer] : [],
      mention_time: Date.now(),
      event_time: null,
      valid_range: null,
      w0: 1.2,
      load_bearing: 1.5,
      flash: false,
      emotion: { valence: 'neu', arousal: 0.2, label: '平静', source: 'rule' },
      location: false,
      derived: true,
    });
    await clearJournal(store, e.id);
    recovered++;
    details.push(`${e.id} 已补写派生摘要（重入补偿）`);
  }
  if (recovered || cleaned) {
    await store.audit({ at: Date.now(), type: 'config', scope: 'fold-journal', detail: { action: 'recover', recovered, cleaned, details } });
  }
  return { recovered, cleaned, details };
}

