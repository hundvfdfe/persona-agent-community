/**
 * 创建者绑定（可点选，不靠猜）。
 *
 * 背景（2026-11-28 第三次复发）：平台1发的 `senderUid` 有时是「会话短 id」而不是人，
 * 仅靠自动匹配会把主人判成陌生人（画图被 owner_only 拒绝、回执发不出去）。
 * 所以必须提供一个「看得见、点得中」的入口：列出最近私信过她的人（真实 uid + 昵称 + 最后一句话），
 * 由人点一下「就是这个人」，把 uid 写进 runtime/creator.json（身份只在数据目录，不进 settings/分发物）。
 *
 * 数据来源：
 *  - `platform1-im` 的 SQLite（conversations / messages）：拿到真实 uid（会话 id 0:1:<对端>:<自己>）和最后一句话；
 *  - 昵称：会话 payload 的 name 通常为空，改用运行时记录的 `runtime/platform1-peers.json`（入站时写入）。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { loadCreator, loadCreatorSync, saveCreator, CREATOR_PLATFORMS } from './creator.ts';

export interface Platform1Peer {
  uid: string;
  name: string;
  lastText?: string;
  lastAt?: number;
  conversationId?: string;
  conversationShortId?: string;
  bound?: boolean;
}

function imDataDir(engine: Engine, values: Record<string, unknown>): string {
  const custom = String(values['conn.platform1.imDataDir'] ?? '').trim();
  if (custom) return custom;
  const root = String((engine as unknown as { store?: { memoryRoot?: string } }).store?.memoryRoot ?? '').trim();
  return root ? join(root, 'runtime', 'platform1-im') : '';
}

function selfUidOf(dir: string): string {
  try {
    const accDir = join(dir, 'accounts');
    if (!existsSync(accDir)) return '';
    for (const d of readdirSync(accDir)) {
      if (!/^\d{6,}$/.test(d)) continue;
      try {
        const j = JSON.parse(readFileSync(join(accDir, d, 'account.json'), 'utf8')) as Record<string, unknown>;
        // 账号档案里 uid 通常叫 platformUid（没有 uid 字段）；读不到就用目录名（目录名就是号）
        const uid = String(j.platformUid ?? j.uid ?? j.userId ?? j.uidStr ?? '').trim();
        if (uid) return uid;
      } catch { /* 读不到就用目录名 */ }
      return d;
    }
  } catch { /* ignore */ }
  return '';
}

function peersFile(engine: Engine): string {
  const root = String((engine as unknown as { store?: { memoryRoot?: string } }).store?.memoryRoot ?? '').trim();
  return root ? join(root, 'runtime', 'platform1-peers.json') : '';
}

function readPeers(engine: Engine): Record<string, Platform1Peer> {
  const f = peersFile(engine);
  if (!f || !existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Record<string, Platform1Peer>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** 入站时记一笔「这个人是谁 + 最后一句话」：给绑定面板用，也方便排查 */
export function rememberPlatform1Peer(
  engine: Engine,
  peer: { uid: string; name?: string; conversationId?: string; conversationShortId?: string; text?: string },
): void {
  try {
    const f = peersFile(engine);
    const uid = String(peer.uid ?? '').trim();
    if (!f || !uid) return;
    const all = readPeers(engine);
    const old = all[uid];
    all[uid] = {
      uid,
      name: String(peer.name ?? old?.name ?? '').trim(),
      conversationId: peer.conversationId ?? old?.conversationId,
      conversationShortId: peer.conversationShortId ?? old?.conversationShortId,
      lastText: String(peer.text ?? old?.lastText ?? '').slice(0, 40),
      lastAt: Date.now(),
    };
    // 只保留最近 200 人
    const kept = Object.fromEntries(
      Object.entries(all)
        .sort((a, b) => Number(b[1].lastAt ?? 0) - Number(a[1].lastAt ?? 0))
        .slice(0, 200),
    );
    writeFileSync(f, JSON.stringify(kept, null, 2), 'utf8');
  } catch { /* 记录失败不影响收发 */ }
}

export interface PendingPeer {
  uid: string;
  name?: string;
  conversationId?: string;
  conversationShortId?: string;
  text?: string;
  /** 为什么没认出来：uid_mismatch / name_mismatch / uid_changed … */
  reason?: string;
  at: number;
  count: number;
}

function pendingFile(engine: Engine): string {
  const root = String((engine as unknown as { store?: { memoryRoot?: string } }).store?.memoryRoot ?? '').trim();
  return root ? join(root, 'runtime', 'platform1-pending.json') : '';
}

function dismissedFile(engine: Engine): string {
  const root = String((engine as unknown as { store?: { memoryRoot?: string } }).store?.memoryRoot ?? '').trim();
  return root ? join(root, 'runtime', 'platform1-dismissed.json') : '';
}

function readPending(engine: Engine): Record<string, PendingPeer> {
  const f = pendingFile(engine);
  if (!f || !existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Record<string, PendingPeer>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function readDismissed(engine: Engine): string[] {
  const f = dismissedFile(engine);
  if (!f || !existsSync(f)) return [];
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * 认不出来的人 → 记一条「待确认」，等人点一下。
 * 这是给「平台给的号不可信」兜底的入口：不静默当陌生人，也不自动乱认。
 */
export function recordPendingPeer(
  engine: Engine,
  peer: { uid: string; name?: string; conversationId?: string; conversationShortId?: string; text?: string; reason?: string },
): void {
  try {
    const uid = String(peer.uid ?? '').trim();
    const f = pendingFile(engine);
    if (!uid || !f) return;
    if (readDismissed(engine).includes(uid)) return;
    // 2026-11-28：创建者已锚定就不再收「待确认」——锚定之后再来多少新人都跟他无关，
    // 不该反复弹确认。只有完全没锚定时才需要人工认一次。
    try {
      const bound = String(loadCreatorSync(engine)?.platform1?.uid ?? '').trim();
      if (bound) return;
    } catch { /* 读不到就按未锚定处理 */ }
    const all = readPending(engine);
    const old = all[uid];
    all[uid] = {
      uid,
      name: String(peer.name ?? old?.name ?? '').trim(),
      conversationId: peer.conversationId ?? old?.conversationId,
      conversationShortId: peer.conversationShortId ?? old?.conversationShortId,
      text: String(peer.text ?? old?.text ?? '').slice(0, 40),
      reason: String(peer.reason ?? old?.reason ?? ''),
      at: Date.now(),
      count: Number(old?.count ?? 0) + 1,
    };
    const kept = Object.fromEntries(
      Object.entries(all)
        .sort((a, b) => Number(b[1].at ?? 0) - Number(a[1].at ?? 0))
        .slice(0, 30),
    );
    writeFileSync(f, JSON.stringify(kept, null, 2), 'utf8');
  } catch { /* 记录失败不影响收发 */ }
}

export function listPendingPeers(engine: Engine): PendingPeer[] {
  // 已锚定创建者时一律不返回待确认：旧数据里可能还留着历史条目，但界面不该再打扰。
  try {
    if (String(loadCreatorSync(engine)?.platform1?.uid ?? '').trim()) return [];
  } catch { /* 读不到就按原逻辑返回 */ }
  return Object.values(readPending(engine)).sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0));
}

/** 「不是他」：彻底忽略这个号，之后不再冒出来（除非手动解除） */
export function dismissPendingPeer(engine: Engine, uid: string): void {
  try {
    const id = String(uid ?? '').trim();
    const f = pendingFile(engine);
    if (!id || !f) return;
    const all = readPending(engine);
    delete all[id];
    writeFileSync(f, JSON.stringify(all, null, 2), 'utf8');
    const df = dismissedFile(engine);
    if (df) {
      const list = readDismissed(engine);
      if (!list.includes(id)) list.push(id);
      writeFileSync(df, JSON.stringify(list.slice(-200), null, 2), 'utf8');
    }
  } catch { /* ignore */ }
}

/** 绑定成功后清掉该号的待确认记录 */
function clearPending(engine: Engine, uid: string): void {
  try {
    const all = readPending(engine);
    if (!all[uid]) return;
    delete all[uid];
    const f = pendingFile(engine);
    if (f) writeFileSync(f, JSON.stringify(all, null, 2), 'utf8');
  } catch { /* ignore */ }
}

interface SqliteDb {
  prepare: (sql: string) => { all: () => Array<Record<string, unknown>> };
  close?: () => void;
}

/** 读 platform1-im 的 SQLite：拿真实 uid 和最后一句话（拿不到就返回空数组，不编造） */
async function scanConversations(dir: string): Promise<Platform1Peer[]> {
  const accounts = join(dir, 'accounts');
  if (!existsSync(accounts)) return [];
  const self = selfUidOf(dir);
  let dbFile = '';
  for (const d of readdirSync(accounts)) {
    const f = join(accounts, d, 'im-state.sqlite');
    if (existsSync(f)) { dbFile = f; break; }
  }
  if (!dbFile) return [];
  let db: SqliteDb | null = null;
  try {
    const mod = (await import('node:sqlite')) as unknown as { DatabaseSync: new (p: string) => SqliteDb };
    db = new mod.DatabaseSync(dbFile);
    const convs = db.prepare(
      'select conversation_id, payload from conversations where conversation_type = 1 order by updated_at desc limit 20',
    ).all();
    const out: Platform1Peer[] = [];
    for (const row of convs) {
      const convId = String(row.conversation_id ?? '');
      const parts = convId.split(':');
      if (parts.length < 4) continue;
      const cands = [parts[2], parts[3]].filter((x) => /^\d+$/.test(x) && x !== self);
      const uid = cands[0] ?? '';
      if (!uid) continue;
      let name = '';
      let short = '';
      try {
        const p = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
        name = String(p.name ?? '').trim();
        short = String(p.conversationShortId ?? '').trim();
      } catch { /* ignore */ }
      let lastText = '';
      let lastAt = 0;
      try {
        const m = db.prepare(
          `select payload from messages where conversation_id = '${convId.replace(/'/g, "''")}' order by create_time desc limit 1`,
        ).all();
        const payload = JSON.parse(String((m[0] as Record<string, unknown> | undefined)?.payload ?? '{}')) as Record<string, unknown>;
        const c = JSON.parse(String(payload.content ?? '{}')) as Record<string, unknown>;
        lastText = String(c.text ?? '').slice(0, 40);
        lastAt = Number(payload.createTime ?? 0) || 0;
      } catch { /* ignore */ }
      out.push({ uid, name, lastText, lastAt, conversationId: convId, conversationShortId: short });
    }
    return out;
  } catch (e) {
    try {
      process.stderr.write(`[creatorbind] scan failed: ${String(e instanceof Error ? e.message : e).slice(0, 200)}\n`);
    } catch { /* ignore */ }
    return [];
  } finally {
    try { db?.close?.(); } catch { /* ignore */ }
  }
}

/** 合并：SQLite 里的真实 uid/最后一句 + 运行时记下的昵称 + 当前绑定状态 */
export async function listPlatform1Peers(engine: Engine): Promise<Platform1Peer[]> {
  const values = (await engine.settings.load()).values;
  const dir = imDataDir(engine, values);
  const noted = readPeers(engine);
  const creator = await loadCreator(engine);
  const boundUid = String(creator.platform1?.uid ?? '').trim();
  const rows = dir ? await scanConversations(dir) : [];
  const merged = new Map<string, Platform1Peer>();
  for (const r of rows) {
    const n = noted[r.uid];
    merged.set(r.uid, {
      ...r,
      name: n?.name || r.name || '',
      lastText: r.lastText || n?.lastText || '',
      lastAt: r.lastAt || n?.lastAt || 0,
    });
  }
  for (const [uid, n] of Object.entries(noted)) {
    if (merged.has(uid)) continue;
    merged.set(uid, { uid, name: n.name ?? '', lastText: n.lastText, lastAt: n.lastAt, conversationId: n.conversationId, conversationShortId: n.conversationShortId });
  }
  return Array.from(merged.values())
    .map((p) => ({
      ...p,
      // 已绑定的那位用档案里的昵称兜底显示（会话表里 name 常为空）
      name: p.name || (boundUid && p.uid === boundUid ? String(creator.platform1?.name ?? '') : ''),
      bound: Boolean(boundUid && p.uid === boundUid),
    }))
    .sort((a, b) => Number(b.lastAt ?? 0) - Number(a.lastAt ?? 0))
    .slice(0, 20);
}

/** 绑定：把「这个人」写成创建者（uid + 昵称），后续按 uid 精确匹配，昵称作为兜底锚点 */
export async function bindPlatform1Creator(
  engine: Engine,
  platform: string,
  uid: string,
  name: string,
): Promise<{ ok: boolean; error?: string; info?: unknown }> {
  const p = String(platform || 'platform1').trim();
  if (!(CREATOR_PLATFORMS as readonly string[]).includes(p)) return { ok: false, error: `unsupported_platform:${p}` };
  const id = String(uid ?? '').trim();
  let nick = String(name ?? '').trim();
  // 点选列表里昵称常为空：不许把档案里已有的昵称清掉，否则「按名字锚定」就失效了
  if (!nick) {
    const cur = await loadCreator(engine);
    nick = String((cur as Record<string, { name?: string }>)[p]?.name ?? '').trim();
  }
  if (!id && !nick) return { ok: false, error: 'uid_and_name_empty' };
  const saved = await saveCreator(engine, { [p]: { uid: id, name: nick } });
  if (!saved.ok) return { ok: false, error: saved.error ?? 'save_failed' };
  if (p === 'platform1') clearPending(engine, id);
  await engine.store
    .audit({ at: Date.now(), type: 'config', scope: 'creator', detail: { action: 'bind', platform: p, uid: id, name: nick } })
    .catch(() => undefined);
  return { ok: true, info: saved.info };
}
