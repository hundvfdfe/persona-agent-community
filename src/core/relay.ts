/**
 * 带话 / 找人的「承诺」队列。
 *
 * 用户口径（2026-11-12 m03708）：别人让她带话问主人，她有时答应有时不答应；
 * 关键不是「答不答应」，而是**答应之后必须真的去说**，不答应就不落承诺。
 *
 * 这里只负责记录与到期查询；真正的发送由 proactiveTick 用 deliverText 完成。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type RelayStatus = 'accepted' | 'done' | 'declined' | 'failed';

export interface RelayItem {
  id: string;
  at: number;
  dueAt: number;
  fromUid: string;
  fromPlatform: string;
  fromName?: string;
  targetUid: string;
  targetPlatform: string;
  targetName?: string;
  kind: 'ask' | 'contact';
  ask: string;
  status: RelayStatus;
  attempts: number;
  lastError?: string;
  doneAt?: number;
}

export function relayFile(runtimeDir: string): string {
  return join(runtimeDir, 'relay-queue.json');
}

export function loadRelays(runtimeDir: string): RelayItem[] {
  try {
    const raw = JSON.parse(readFileSync(relayFile(runtimeDir), 'utf8')) as { items?: RelayItem[] } | RelayItem[];
    const list = Array.isArray(raw) ? raw : raw.items ?? [];
    return list.filter((x) => x && typeof x.id === 'string');
  } catch {
    return [];
  }
}

export function saveRelays(runtimeDir: string, items: RelayItem[]): void {
  const file = relayFile(runtimeDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    // 只保留未完成和最近 7 天完成的，避免文件无限长
    const keep = items.filter((x) => x.status === 'accepted' || x.at > Date.now() - 7 * 86_400_000);
    writeFileSync(file, JSON.stringify({ items: keep.slice(-200) }, null, 1), 'utf8');
  } catch {
    /* 写失败不影响对话 */
  }
}

export function addRelay(
  runtimeDir: string,
  input: Omit<RelayItem, 'id' | 'at' | 'status' | 'attempts'> & { at?: number },
): RelayItem {
  const items = loadRelays(runtimeDir);
  const ask = String(input.ask ?? '').trim();
  const dup = items.find((x) => x.status === 'accepted' && x.fromUid === input.fromUid && x.ask.trim() === ask);
  if (dup) {
    if (input.dueAt < dup.dueAt) dup.dueAt = input.dueAt;
    saveRelays(runtimeDir, items);
    return dup;
  }
  const item: RelayItem = {
    ...input,
    id: `relay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    at: input.at ?? Date.now(),
    status: 'accepted',
    attempts: 0,
  };
  items.push(item);
  saveRelays(runtimeDir, items);
  return item;
}

export function updateRelay(runtimeDir: string, id: string, patch: Partial<RelayItem>): void {
  const items = loadRelays(runtimeDir);
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return;
  items[i] = { ...items[i], ...patch };
  saveRelays(runtimeDir, items);
}

export function dueRelays(runtimeDir: string, now = Date.now()): RelayItem[] {
  return loadRelays(runtimeDir)
    .filter((x) => x.status === 'accepted' && x.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** 把「帮我问问主人今晚有空吗」清洗成可转述的一句。 */
export function cleanAsk(text: string): string {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^(?:你)?(?:帮我|替我|帮忙|帮个忙|能不能|可以|麻烦你?)\s*/g, '');
    s = s.replace(/^给\s*(?:你)?主人\s*[，,、:：]?\s*/g, '');
    s = s.replace(
      /^(?:带(?:句|个)?话|捎(?:句|个)?话|转告|告诉|问问|问一下|问|打听一下)\s*(?:他|她|你主人|主人)?\s*[，,、:：]?\s*/g,
      '',
    );
    s = s.replace(/^[，,、:：。；;\s]+/g, '').trim();
    if (s === before) break;
  }
  return (s || String(text ?? '').trim()).slice(0, 160);
}

export function detectRelayIntent(text: string): { kind: 'ask' | 'contact'; ask: string } | null {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const contact = /(?:找|联系|约)\s*(?:他|她|你主人|主人)\s*(?:聊聊|聊天|说话|说说话)/.test(t)
    || /(?:让|叫)\s*(?:他|她|你主人|主人)\s*(?:来找我|加我|回我)/.test(t);
  const ask = /(?:带|捎)(?:句|个)?话|转告/.test(t)
    || /(?:帮我|替我|帮忙)\s*(?:问|说|告诉|联系|找)/.test(t)
    || /(?:你)?(?:问问|问一下|打听一下)\s*(?:他|她|你主人|主人)/.test(t)
    || /跟\s*(?:他|她|你主人|主人)\s*.{0,6}(?:说|讲|问)/.test(t);
  if (!ask && !contact) return null;
  const pureContact = contact && !/(?:带|捎)(?:句|个)?话|转告|帮我|替我/.test(t);
  return { kind: pureContact ? 'contact' : 'ask', ask: cleanAsk(t) };
}

const REFUSE = /(不行|不帮|不想|不愿意|不方便|没法|凭什么|你自己|懒得|没空|不管|别找我|少来|不可能|做不到)/;
const AGREE =
  /(行|好|可以|没问题|我帮|我替你|我转告|我告诉他|我告诉她|我提醒他|我提醒她|会提醒|提醒他|提醒她|我记着|我问|我去问|包在我身上|记下了|知道了|收到|这就去|我这就|会转告|会告诉他|会告诉她)/;

export function replyRefuses(reply: string): boolean {
  return REFUSE.test(String(reply ?? ''));
}

/** 只有明确答应才落承诺；含糊/沉默都算没答应。 */
export function replyAgrees(reply: string): boolean {
  const r = String(reply ?? '');
  if (!r || REFUSE.test(r)) return false;
  return AGREE.test(r);
}
