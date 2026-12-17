/**
 * 会话备份保护（自研，零第三方依赖）
 *
 * 硬规则：
 *  1. 任何删除会话的操作（UI / API / CLI / Agent）都必须先写出一份完整副本；备份失败 → 拒绝删除并返回错误。
 *  2. 备份目录：memoryRoot/backups/sessions/<sessionId>/<timestamp>/{session.jsonl, memory.json, manifest.json}
 *  3. 热备份 + 完整性校验：写锁内取一致快照；每个文件算 sha256 并回读校验；
 *     若存在 SQLite 库，用 VACUUM INTO 做一致性快照并跑 PRAGMA integrity_check（绝不直接复制运行中的库文件）。
 *  4. 恢复前自动对当前会话再快照一次，防“恢复本身造成二次丢失”。
 *  5. 默认永久保留，不自动清理；清理必须显式确认并写审计（含备份哈希）。
 *  6. 备份内含人格快照指针与记忆索引元数据（不含隐私原文）；恢复时校验 Kernel 哈希，不一致要用户确认。
 */

import { mkdir, readFile, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store, sessionOf, type ArchiveRecord, type MemoryItem, type ScopeType, type SessionMeta } from './store.ts';

export type OpSource = 'ui' | 'api' | 'cli' | 'agent';

export interface BackupFileEntry {
  name: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  schema: 1;
  backupId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  /** 删除时间：只有“删除前备份”才有 */
  deletedAt: number | null;
  /** 删除来源：ui / api / cli / agent / manual */
  source: string;
  reason: string;
  scope_type: ScopeType;
  scope_id: string;
  files: BackupFileEntry[];
  integrity: { ok: boolean; checkedAt: number; method: string; detail: string };
  persona: { kernelPath: string; kernelSha256: string | null; kernelVersion: number };
  memory: { itemCount: number; indexPath: string; indexSha256: string | null };
  counts: { messages: number };
}

export interface BackupResult {
  ok: boolean;
  backupId?: string;
  dir?: string;
  manifest?: BackupManifest;
  error?: string;
}

export interface ListEntry extends BackupManifest {
  dir: string;
  sizeBytes: number;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

export class BackupManager {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  /* ---------------- 备份 ---------------- */

  /**
   * 为一个会话写完整副本。source 表示这次备份由谁触发。
   * 关键：**任何一步失败都返回 ok:false**，调用方必须据此拒绝删除。
   */
  async backupSession(
    sessionId: string,
    opts: { source: OpSource | 'manual'; reason?: string; title?: string; deletedAt?: number | null },
  ): Promise<BackupResult> {
    try {
      return await this.store.withLock(async () => {
        const records = await this.store.readArchiveBySession(sessionId);
        if (records.length === 0) {
          return { ok: false, error: 'empty_session' };
        }
        const scope = { type: records[0].scope_type, id: records[0].scope_id };
        const now = Date.now();
        const dir = join(this.store.sessionBackupsDir, safeName(sessionId), stamp(now));
        await mkdir(dir, { recursive: true });

        // 会话正文（完整，不裁剪）
        const sessionText = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
        const sessionPath = join(dir, 'session.jsonl');
        await writeFile(sessionPath, sessionText, 'utf8');

        // 该作用域的派生记忆（恢复时原样写回）
        const allMemory = await this.store.scanAllMemory();
        const scopeMemory = allMemory.filter((m) => m.scope_type === scope.type && m.scope_id === scope.id);
        const memoryPath = join(dir, 'memory.json');
        await writeFile(memoryPath, JSON.stringify(scopeMemory, null, 2), 'utf8');

        // 人格快照指针（只记路径与哈希，不复制人格内容，避免人格备份与人格本体两处漂移）
        const kernel = await this.store.loadKernel();
        const kernelPath = join(this.store.personaRoot, 'kernel.json');
        let kernelSha: string | null = null;
        if (existsSync(kernelPath)) kernelSha = sha256(await readFile(kernelPath));

        // SQLite 库若已存在，做一致性快照 + integrity_check（当前实现为 JSON 仓储时跳过并注明）
        const sqlite = await this.sqliteHotBackup(dir);

        const files: BackupFileEntry[] = [];
        for (const name of ['session.jsonl', 'memory.json', ...(sqlite.fileName ? [sqlite.fileName] : [])]) {
          const buf = await readFile(join(dir, name));
          files.push({ name, bytes: buf.byteLength, sha256: sha256(buf) });
        }

        // 完整性校验：回读 + 哈希比对（+ SQLite integrity_check 结果）
        const checks: string[] = [];
        let ok = true;
        for (const f of files) {
          const buf = await readFile(join(dir, f.name));
          if (sha256(buf) !== f.sha256) {
            ok = false;
            checks.push(`${f.name}:hash_mismatch`);
          } else {
            checks.push(`${f.name}:ok`);
          }
        }
        if (sqlite.checked) {
          checks.push(`sqlite:${sqlite.ok ? 'ok' : 'FAILED'}`);
          if (!sqlite.ok) ok = false;
        }

        const sessions = await this.store.loadSessions();
        const meta = sessions.find((s) => s.id === sessionId);
        const title = opts.title ?? meta?.title ?? records.find((r) => r.role === 'user')?.text.slice(0, 24) ?? sessionId;

        const manifest: BackupManifest = {
          schema: 1,
          backupId: `${safeName(sessionId)}__${now}`,
          sessionId,
          title,
          createdAt: now,
          deletedAt: opts.deletedAt ?? null,
          source: opts.source,
          reason: opts.reason ?? '',
          scope_type: scope.type,
          scope_id: scope.id,
          files,
          integrity: {
            ok,
            checkedAt: Date.now(),
            method: sqlite.checked ? 'sha256+sqlite-integrity-check' : 'sha256+consistent-json-snapshot',
            detail: checks.join(', '),
          },
          persona: { kernelPath, kernelSha256: kernelSha, kernelVersion: Number((kernel as { version?: number }).version ?? 0) },
          memory: {
            itemCount: scopeMemory.length,
            indexPath: join(this.store.memoryDir, 'l1.json'),
            indexSha256: null,
          },
          counts: { messages: records.length },
        };

        await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

        if (!ok) {
          return { ok: false, error: 'integrity_check_failed', dir, manifest };
        }
        return { ok: true, backupId: manifest.backupId, dir, manifest };
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 存在 SQLite 库时：VACUUM INTO 一致性快照 + integrity_check；否则跳过并说明 */
  private async sqliteHotBackup(dir: string): Promise<{ checked: boolean; ok: boolean; fileName?: string; detail: string }> {
    const candidates = [join(this.store.memoryDir, 'memory.db'), join(this.store.memoryRoot, 'db', 'memory.db')];
    const dbPath = candidates.find((p) => existsSync(p));
    if (!dbPath) return { checked: false, ok: true, detail: 'no-sqlite-db' };
    const fileName = 'memory.snapshot.db';
    const dest = join(dir, fileName);
    try {
      const mod = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => {
          exec(sql: string): void;
          prepare(sql: string): { get(): Record<string, unknown> };
          close(): void;
        };
      };
      const db = new mod.DatabaseSync(dbPath);
      try {
        db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      } finally {
        db.close();
      }
      // integrity_check 在快照副本上跑，不碰运行中的库
      const snap = new mod.DatabaseSync(dest);
      try {
        const row = snap.prepare('PRAGMA integrity_check').get();
        const value = String(Object.values(row ?? {})[0] ?? 'unknown');
        return { checked: true, ok: value === 'ok', fileName, detail: value };
      } finally {
        snap.close();
      }
    } catch (err) {
      return { checked: true, ok: false, fileName, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  /* ---------------- 删除会话（强制先备份） ---------------- */

  async deleteSession(
    sessionId: string,
    opts: { source: OpSource; actor?: string } = { source: 'api' },
  ): Promise<{ ok: boolean; error?: string; backupId?: string; frozenItems?: number }> {
    const bk = await this.backupSession(sessionId, { source: opts.source, reason: 'delete-session', deletedAt: Date.now() });
    if (!bk.ok) {
      // 备份失败 → 拒绝删除（不静默删）
      await this.store.audit({
        at: Date.now(),
        type: 'session_delete',
        scope: sessionId,
        detail: { result: 'refused', source: opts.source, reason: bk.error ?? 'unknown' },
      });
      return { ok: false, error: `backup_failed:${bk.error ?? 'unknown'}` };
    }

    const records = await this.store.readArchiveBySession(sessionId);
    const scope = { type: records[0].scope_type, id: records[0].scope_id };
    const frozen = await this.store.coldMemoryByScope(scope.type, scope.id);

    // 只追加墓碑，不物理改写历史
    await this.store.appendArchive({
      at: Date.now(),
      role: 'system_event',
      text: '<SESSION_DELETED>',
      gated: 'allow',
      scope_type: scope.type,
      scope_id: scope.id,
      session_id: sessionId,
      event: 'session_deleted',
      covers: records.map((r) => (r.file ?? '') + '#' + r.seq),
    });

    const sessions = await this.store.loadSessions();
    const i = sessions.findIndex((s) => s.id === sessionId);
    if (i >= 0) {
      sessions[i] = { ...sessions[i], deleted_at: Date.now() };
      await this.store.saveSessions(sessions);
    }

    await this.store.audit({
      at: Date.now(),
      type: 'session_delete',
      scope: sessionId,
      detail: { result: 'deleted', source: opts.source, backupId: bk.backupId, frozenItems: frozen.length },
    });
    await this.store.audit({
      at: Date.now(),
      type: 'backup',
      scope: sessionId,
      detail: { backupId: bk.backupId, source: opts.source, bytes: bk.manifest?.files.reduce((a, f) => a + f.bytes, 0) ?? 0 },
    });

    return { ok: true, backupId: bk.backupId, frozenItems: frozen.length };
  }

  /* ---------------- 列备份 ---------------- */

  async list(): Promise<ListEntry[]> {
    const root = this.store.sessionBackupsDir;
    if (!existsSync(root)) return [];
    const out: ListEntry[] = [];
    for (const sid of await readdir(root)) {
      const sdir = join(root, sid);
      for (const ts of await readdir(sdir).catch(() => [])) {
        const dir = join(sdir, ts);
        const mf = join(dir, 'manifest.json');
        if (!existsSync(mf)) continue;
        try {
          const m = JSON.parse(await readFile(mf, 'utf8')) as BackupManifest;
          let size = 0;
          for (const f of m.files) size += f.bytes;
          out.push({ ...m, dir, sizeBytes: size });
        } catch {
          // 损坏的 manifest 不隐藏，标记出来
          out.push({
            schema: 1,
            backupId: `${sid}__${ts}`,
            sessionId: sid,
            title: '(manifest 损坏)',
            createdAt: 0,
            deletedAt: null,
            source: 'unknown',
            reason: 'corrupt-manifest',
            scope_type: 'owner',
            scope_id: '',
            files: [],
            integrity: { ok: false, checkedAt: Date.now(), method: 'none', detail: 'manifest unparsable' },
            persona: { kernelPath: '', kernelSha256: null, kernelVersion: 0 },
            memory: { itemCount: 0, indexPath: '', indexSha256: null },
            counts: { messages: 0 },
            dir,
            sizeBytes: 0,
          });
        }
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /* ---------------- 预览 ---------------- */

  async preview(backupId: string, limit = 20): Promise<{ ok: boolean; messages?: Array<{ at: number; role: string; text: string }>; error?: string }> {
    const entry = (await this.list()).find((b) => b.backupId === backupId);
    if (!entry) return { ok: false, error: 'backup_not_found' };
    try {
      const lines = (await readFile(join(entry.dir, 'session.jsonl'), 'utf8')).split('\n').filter(Boolean);
      const picked = lines.slice(-Math.max(1, limit)).map((l) => {
        const r = JSON.parse(l) as ArchiveRecord;
        return { at: r.at, role: r.role, text: r.text };
      });
      return { ok: true, messages: picked };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /* ---------------- 恢复 ---------------- */

  async restore(
    backupId: string,
    mode: 'current' | 'new',
    opts: { source: OpSource; isOwner: boolean; confirmPersonaMismatch?: boolean },
  ): Promise<{
    ok: boolean;
    error?: string;
    needsPersonaConfirm?: boolean;
    warning?: string;
    newSessionId?: string;
    restoredMessages?: number;
    restoredMemory?: number;
    preSnapshotId?: string;
  }> {
    if (!opts.isOwner) return { ok: false, error: 'owner_only' };
    const entry = (await this.list()).find((b) => b.backupId === backupId);
    if (!entry) return { ok: false, error: 'backup_not_found' };

    // 人格联动：Kernel 哈希不一致要确认
    const kernelPath = join(this.store.personaRoot, 'kernel.json');
    let currentSha: string | null = null;
    if (existsSync(kernelPath)) currentSha = sha256(await readFile(kernelPath));
    const mismatch = entry.persona.kernelSha256 !== currentSha;
    if (mismatch && !opts.confirmPersonaMismatch) {
      return {
        ok: false,
        needsPersonaConfirm: true,
        warning: '人格文件已变更，恢复会话可能导致人格不一致',
        error: 'persona_hash_mismatch',
      };
    }

    // 恢复前先给当前会话做快照（防二次丢失）
    const pre = await this.backupSession(entry.sessionId, { source: opts.source, reason: 'restore-pre-snapshot' });

    const lines = (await readFile(join(entry.dir, 'session.jsonl'), 'utf8')).split('\n').filter(Boolean);
    const records = lines.map((l) => JSON.parse(l) as ArchiveRecord);
    const memory = JSON.parse(await readFile(join(entry.dir, 'memory.json'), 'utf8')) as MemoryItem[];

    const targetSessionId = mode === 'new' ? `${entry.scope_type}:${entry.scope_id}#restored-${Date.now()}` : entry.sessionId;
    const targetScopeId = mode === 'new' ? targetSessionId : entry.scope_id;

    // 恢复到当前会话 = “覆盖”：先追加一条结构性事件，之后的读取只认新内容；
    // 源层仍然 append-only，旧证据不被物理改写。
    if (mode === 'current') {
      const existing = await this.store.readSessionMessages(entry.sessionId);
      if (existing.length) {
        await this.store.appendArchive({
          at: Date.now(),
          role: 'system_event',
          text: '<SESSION_REPLACED_BY_RESTORE>',
          gated: 'allow',
          scope_type: entry.scope_type,
          scope_id: entry.scope_id,
          session_id: entry.sessionId,
          event: 'session_replaced',
          covers: existing.map((r) => (r.file ?? '') + '#' + r.seq),
        });
      }
    }

    const appended: Array<Omit<ArchiveRecord, 'seq' | 'file'>> = records.map((r) => ({
      at: Date.now(),
      role: r.role,
      text: r.text,
      gated: r.gated,
      scope_type: r.scope_type,
      scope_id: targetScopeId,
      subject_id: r.subject_id ?? null,
      emotion: r.emotion,
      session_id: targetSessionId,
    }));
    await this.store.appendArchiveMany(appended);

    const restoredMemory = await this.store.restoreMemoryItems(
      memory.map((m) => ({ ...m, scope_id: targetScopeId, cold: false, superseded_by: null })),
    );

    // 会话注册表：恢复为新会话时登记一条
    if (mode === 'new') {
      const sessions = await this.store.loadSessions();
      const meta: SessionMeta = {
        id: targetSessionId,
        title: `${entry.title}（恢复）`,
        scope_type: entry.scope_type,
        scope_id: targetScopeId,
        created_at: Date.now(),
        updated_at: Date.now(),
        deleted_at: null,
        message_count: appended.length,
      };
      sessions.push(meta);
      await this.store.saveSessions(sessions);
    } else {
      const sessions = await this.store.loadSessions();
      const i = sessions.findIndex((s) => s.id === entry.sessionId);
      if (i >= 0) sessions[i] = { ...sessions[i], deleted_at: null, updated_at: Date.now() };
      await this.store.saveSessions(sessions);
    }

    await this.store.audit({
      at: Date.now(),
      type: 'restore',
      scope: entry.sessionId,
      detail: {
        result: 'ok',
        source: opts.source,
        mode,
        backupId,
        newSessionId: mode === 'new' ? targetSessionId : undefined,
        personaMismatchAcknowledged: mismatch && !!opts.confirmPersonaMismatch,
        preSnapshotId: pre.backupId ?? null,
        restoredMessages: appended.length,
      },
    });

    return {
      ok: true,
      newSessionId: mode === 'new' ? targetSessionId : undefined,
      restoredMessages: appended.length,
      restoredMemory,
      preSnapshotId: pre.backupId,
    };
  }

  /* ---------------- 永久删除备份 / 清理 ---------------- */

  async purge(backupId: string, opts: { source: OpSource; confirmText: string }): Promise<{ ok: boolean; error?: string }> {
    const entry = (await this.list()).find((b) => b.backupId === backupId);
    if (!entry) return { ok: false, error: 'backup_not_found' };
    if (opts.confirmText !== entry.sessionId) return { ok: false, error: 'confirm_text_mismatch' };
    const hashes = entry.files.map((f) => `${f.name}:${f.sha256}`).join(',');
    await rm(entry.dir, { recursive: true, force: true });
    await this.store.audit({
      at: Date.now(),
      type: 'purge',
      scope: entry.sessionId,
      detail: { result: 'purged', source: opts.source, backupId, hashes },
    });
    return { ok: true };
  }

  async cleanup(opts: { beforeMs?: number; sessionIds?: string[]; source: OpSource; confirm: boolean }): Promise<{
    ok: boolean;
    error?: string;
    removed: Array<{ backupId: string; sessionId: string; hashes: string }>;
  }> {
    if (!opts.confirm) return { ok: false, error: 'confirm_required', removed: [] };
    const all = await this.list();
    const targets = all.filter((b) => {
      const beforeOk = opts.beforeMs ? b.createdAt > 0 && b.createdAt < opts.beforeMs : false;
      const sessionOk = opts.sessionIds?.length ? opts.sessionIds.includes(b.sessionId) : false;
      return beforeOk || sessionOk;
    });
    const removed: Array<{ backupId: string; sessionId: string; hashes: string }> = [];
    for (const t of targets) {
      const hashes = t.files.map((f) => `${f.name}:${f.sha256}`).join(',');
      await rm(t.dir, { recursive: true, force: true });
      removed.push({ backupId: t.backupId, sessionId: t.sessionId, hashes });
    }
    await this.store.audit({
      at: Date.now(),
      type: 'purge',
      scope: 'cleanup',
      detail: { result: 'ok', source: opts.source, count: removed.length, backups: removed.map((r) => r.backupId) },
    });
    return { ok: true, removed };
  }

  /** 目录占用（UI 显示） */
  async usage(): Promise<{ backups: number; bytes: number }> {
    const list = await this.list();
    let bytes = 0;
    for (const b of list) {
      try {
        for (const f of await readdir(b.dir)) {
          const st = await stat(join(b.dir, f));
          bytes += st.size;
        }
      } catch {
        /* ignore */
      }
    }
    return { backups: list.length, bytes };
  }
}

/** 会话 id 归一（外部传 scope 形式时兼容） */
export function normalizeSessionId(input: string): string {
  return input.trim();
}

export { sessionOf };
