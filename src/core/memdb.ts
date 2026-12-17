/**
 * 2b：派生记忆层的 SQLite 仓储（WAL + FTS5 中文 unigram+bigram + 事务）。
 * L0 归档仍是 JSONL append-only；这里只替换“检索记忆库”。
 *
 * 2026-11-19 修复（审计 §3.4 #5）：
 *  1) 回填不再每次启动全表重跑：用 `PRAGMA user_version` 记录 schema 版本，只在版本落后时跑一次。
 *     旧库（user_version=0）仍会自动升一次，不会漏数据。
 *  2) FTS5 建表失败不再让整个记忆层崩：某些 SQLite 构建不带 fts5，此时检索退化为 LIKE。
 */

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tokenize } from './retrieval.ts';

/** 查询列回填/schema 的版本号：只在 user_version 落后时跑回填 */
const SCHEMA_VERSION = 3;

export class MemoryDB {
  private db: DatabaseSync;
  private ftsOk = false;
  readonly path: string;

  constructor(dbPath: string) {
    this.path = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS memory (id TEXT PRIMARY KEY, j TEXT NOT NULL, scope TEXT, cold INTEGER DEFAULT 0, t INTEGER)',
    );
    try {
      this.db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(tokens, id UNINDEXED)');
      this.ftsOk = true;
    } catch {
      // 该 SQLite 构建没编 fts5：检索退化为 LIKE，但记忆层必须还能起来
      this.ftsOk = false;
    }
    this.ensureColumns();
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory(scope, cold)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_memory_layer ON memory(layer, persona)');
    this.migrateColumnsOnce();
    this.ensureFtsPopulated();
  }

  /**
   * FTS 索引空了但 memory 有行时补建一次（迁移/异常退出后 search 会静默返回空）。
   * 成本一次全表读，只在「fts 行数=0 且 memory 有行」时触发。
   */
  private ensureFtsPopulated(): void {
    if (!this.ftsOk) return;
    try {
      const n = Number((this.db.prepare('SELECT COUNT(*) AS n FROM mem_fts').get() as { n: number })?.n ?? 0);
      if (n > 0) return;
      const rows = this.db.prepare('SELECT id, j FROM memory').all() as Array<{ id: string; j: string }>;
      if (!rows.length) return;
      const ins = this.db.prepare('INSERT INTO mem_fts (tokens, id) VALUES (?, ?)');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) {
          let text = '';
          try {
            text = String((JSON.parse(r.j) as Record<string, unknown>)?.text ?? '');
          } catch {
            continue;
          }
          ins.run(tokensOf(text), r.id);
        }
        this.db.exec('COMMIT');
      } catch {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 索引补建失败不影响主流程：检索会退化返回空，但库本身可用 */
    }
  }

  /** 查询列（老库自动补列，不重建；补完再做一次回填） */
  private ensureColumns(): void {
    const have = new Set(
      (this.db.prepare('PRAGMA table_info(memory)').all() as Array<{ name: string }>).map((r) => String(r.name)),
    );
    for (const [name, type] of [
      ['kind', 'TEXT'],
      ['subject', 'TEXT'],
      ['created', 'INTEGER'],
      ['sup', 'TEXT'],
      ['layer', 'TEXT'],
      ['persona', 'TEXT'],
    ] as Array<[string, string]>) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE memory ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * 只在 schema 版本落后时回填一次。
   * 旧实现无条件跑两条 `UPDATE ... WHERE subject IS NULL` 全表语句 —— 1800+ 条也不贵，
   * 但每条都要 json_extract，库一大就是每次启动白烧一轮 CPU/IO。
   */
  private migrateColumnsOnce(): void {
    let version = 0;
    try {
      const row = this.db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
      version = Number(row?.user_version ?? 0);
    } catch {
      version = 0;
    }
    if (version >= SCHEMA_VERSION) return;
    this.backfillColumns();
    try {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    } catch {
      /* 设不进去下次再跑，不影响正确性 */
    }
  }

  /** 是否可以用 FTS5（false 时检索走 LIKE 兜底） */
  get hasFts(): boolean {
    return this.ftsOk;
  }

  /** 从 JSON 回填查询列，只跑增量行（WHERE subject IS NULL） */
  private backfillColumns(): void {
    try {
      this.db.exec(
        `UPDATE memory SET
           kind = COALESCE(kind, json_extract(j,'$.kind')),
           subject = COALESCE(subject, json_extract(j,'$.subject_id')),
           created = COALESCE(created, json_extract(j,'$.created_at'), t),
           sup = COALESCE(sup, json_extract(j,'$.superseded_by')),
           layer = COALESCE(layer, json_extract(j,'$.layer')),
           persona = COALESCE(persona, json_extract(j,'$.persona_id'))
         WHERE subject IS NULL OR created IS NULL`,
      );
      this.db.exec(
        `UPDATE memory SET layer = COALESCE(NULLIF(layer,''), json_extract(j,'$.layer'), CASE WHEN kind = 'event' THEN 'L2' ELSE 'L1' END)
         WHERE layer IS NULL OR layer = ''`,
      );
      // 2026-11-18：把列里的层级回写进 JSON。
      // 之前只有查询列有 layer，j 里没有，导致 memorySince/recent 读出来的条目 layer=undefined，
      // L3 归纳（只认 layer==='L2'）和分层统计会和 SQL 侧完全对不上。回写后两边同源。
      this.db.exec(
        `UPDATE memory SET j = json_set(j,'$.layer', layer)
         WHERE layer IS NOT NULL AND layer <> ''
           AND (json_extract(j,'$.layer') IS NULL OR json_extract(j,'$.layer') = '')`,
      );
    } catch {
      /* JSON1 不可用时退回旧行为，查询会退化为 scope/cold 过滤 */
    }
  }

  get journalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>;
    return String(Object.values(row ?? {})[0] ?? '');
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM memory').get() as { n: number };
    return Number(row?.n ?? 0);
  }

  /**
   * 管理用途的全量扫描（导出/备份/重建/星云图）。
   * 【禁止】放进每轮对话热路径：它会把整个记忆库反序列化进内存。
   * 热路径请用 idsByFts / byIds / recent / bySubject / byScope。
   */
  scanAll(limit = 0, offset = 0): Array<Record<string, unknown>> {
    const sql = limit > 0
      ? 'SELECT j FROM memory ORDER BY t ASC LIMIT ? OFFSET ?'
      : 'SELECT j FROM memory ORDER BY t ASC';
    const rows = (limit > 0
      ? this.db.prepare(sql).all(limit, offset)
      : this.db.prepare(sql).all()) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  /** 兼容旧名（内部只给迁移/备份用）；新代码请用 scanAll */
  loadAll(): Array<Record<string, unknown>> {
    return this.scanAll();
  }

  /** 整库替换：只用于“从 L0 重建 / 迁移”，单事务，中途失败整体回滚 */
  replaceAll(items: Array<Record<string, unknown>>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memory');
      if (this.ftsOk) this.db.exec('DELETE FROM mem_fts');
      const ins = this.db.prepare(
        'INSERT INTO memory (id, j, scope, cold, t, kind, subject, created, sup, layer, persona) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const fts = this.ftsOk ? this.db.prepare('INSERT INTO mem_fts (tokens, id) VALUES (?, ?)') : null;
      for (const it of items) {
        const id = String(it.id ?? '');
        if (!id) throw new Error('missing_id');
        const scope = `${it.scope_type ?? ''}:${it.scope_id ?? ''}`;
        ins.run(
          id,
          JSON.stringify(it),
          scope,
          it.cold ? 1 : 0,
          Number(it.mention_time ?? 0),
          String(it.kind ?? ''),
          String(it.subject_id ?? ''),
          Number(it.created_at ?? 0),
          it.superseded_by ? String(it.superseded_by) : '',
          String(it.layer ?? ''),
          String(it.persona_id ?? ''),
        );
        fts?.run(tokensOf(String(it.text ?? '')), id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 兼容旧名：只允许重建/迁移调用 */
  saveAll(items: Array<Record<string, unknown>>): void {
    this.replaceAll(items);
  }

  get(id: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT j FROM memory WHERE id = ?').get(id) as { j: string } | undefined;
    return row ? (JSON.parse(row.j) as Record<string, unknown>) : null;
  }

  upsert(item: Record<string, unknown>): void {
    const id = String(item.id ?? '');
    if (!id) throw new Error('missing_id');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        'INSERT OR REPLACE INTO memory (id, j, scope, cold, t, kind, subject, created, sup, layer, persona) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        JSON.stringify(item),
        `${item.scope_type ?? ''}:${item.scope_id ?? ''}`,
        item.cold ? 1 : 0,
        Number(item.mention_time ?? 0),
        String(item.kind ?? ''),
        String(item.subject_id ?? ''),
        Number(item.created_at ?? 0),
        item.superseded_by ? String(item.superseded_by) : '',
        String(item.layer ?? ''),
        String(item.persona_id ?? ''),
      );
      if (this.ftsOk) {
        this.db.prepare('DELETE FROM mem_fts WHERE id = ?').run(id);
        this.db.prepare('INSERT INTO mem_fts (tokens, id) VALUES (?, ?)').run(tokensOf(String(item.text ?? '')), id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 批量 upsert（单事务）；用于重建/导入 */
  bulkUpsert(items: Array<Record<string, unknown>>): void {
    if (!items.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const up = this.db.prepare(
        'INSERT OR REPLACE INTO memory (id, j, scope, cold, t, kind, subject, created, sup, layer, persona) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const del = this.ftsOk ? this.db.prepare('DELETE FROM mem_fts WHERE id = ?') : null;
      const fts = this.ftsOk ? this.db.prepare('INSERT INTO mem_fts (tokens, id) VALUES (?, ?)') : null;
      for (const item of items) {
        const id = String(item.id ?? '');
        if (!id) continue;
        up.run(
          id,
          JSON.stringify(item),
          `${item.scope_type ?? ''}:${item.scope_id ?? ''}`,
          item.cold ? 1 : 0,
          Number(item.mention_time ?? 0),
          String(item.kind ?? ''),
          String(item.subject_id ?? ''),
          Number(item.created_at ?? 0),
          item.superseded_by ? String(item.superseded_by) : '',
        String(item.layer ?? ''),
        String(item.persona_id ?? ''),
      );
        del?.run(id);
        fts?.run(tokensOf(String(item.text ?? '')), id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  remove(id: string): boolean {
    const r = this.db.prepare('DELETE FROM memory WHERE id = ?').run(id);
    if (this.ftsOk) this.db.prepare('DELETE FROM mem_fts WHERE id = ?').run(id);
    return Number(r.changes ?? 0) > 0;
  }

  /** 压缩/删除后回收 SQLite 空闲页；否则旧原文虽然逻辑删了，文件仍会越涨越大。 */
  vacuum(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.db.exec('VACUUM');
    } catch {
      /* VACUUM 失败不影响检索 */
    }
  }

  /** 按 id 批量取（上限保护：默认最多 200 条） */
  byIds(ids: string[], cap = 200): Array<Record<string, unknown>> {
    const uniq = [...new Set(ids.filter(Boolean))].slice(0, cap);
    if (!uniq.length) return [];
    const q = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT j FROM memory WHERE id IN (${q})`)
      .all(...uniq) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  /** 最近写入的 N 条（热路径候选池用，不随库增长） */
  recent(limit = 60, includeCold = false): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(
        `SELECT j FROM memory ${includeCold ? '' : 'WHERE cold = 0'} ORDER BY COALESCE(created, t) DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(500, limit))) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  bySubject(subject: string, limit = 30): Array<Record<string, unknown>> {
    if (!subject) return [];
    const rows = this.db
      .prepare('SELECT j FROM memory WHERE subject = ? ORDER BY COALESCE(created, t) DESC LIMIT ?')
      .all(subject, Math.max(1, Math.min(500, limit))) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  byScope(scopeType: string, scopeId: string, limit = 40): Array<Record<string, unknown>> {
    if (!scopeType) return [];
    const rows = this.db
      .prepare(
        'SELECT j FROM memory WHERE scope = ? ORDER BY COALESCE(created, t) DESC LIMIT ?',
      )
      .all(`${scopeType}:${scopeId ?? ''}`, Math.max(1, Math.min(500, limit))) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  /**
   * 巩固用：某时间之后新写入的条目（LIMIT 保护）。
   * order='asc' 取窗口内**最老**的 N 条（会永远看不到新记忆）；
   * order='desc' 取**最新**的 N 条——巩固要追上增量必须用这个。
   */
  since(ts: number, limit = 500, order: 'asc' | 'desc' = 'asc'): Array<Record<string, unknown>> {
    const dir = order === 'desc' ? 'DESC' : 'ASC';
    const rows = this.db
      .prepare(`SELECT j FROM memory WHERE COALESCE(created, t) >= ? ORDER BY COALESCE(created, t) ${dir} LIMIT ?`)
      .all(ts, Math.max(1, Math.min(2000, limit))) as Array<{ j: string }>;
    return rows.map((r) => JSON.parse(r.j) as Record<string, unknown>);
  }

  clear(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memory');
      if (this.ftsOk) this.db.exec('DELETE FROM mem_fts');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** FTS5 中文检索：把查询切成 unigram+bigram 后用 OR 连接 */
  search(query: string, limit = 30): string[] {
    const toks = tokenize(query).filter((t) => t.trim().length > 0).slice(0, 24);
    if (!toks.length) return [];
    if (!this.ftsOk) return this.searchLike(toks, limit);
    const expr = toks.map((t) => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
    try {
      const rows = this.db
        .prepare('SELECT id FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rank LIMIT ?')
        .all(expr, limit) as Array<{ id: string }>;
      return rows.map((r) => String(r.id));
    } catch {
      return [];
    }
  }

  /** 无 FTS5 时的 LIKE 兜底：取最长的几个 token 做 OR，够用且不会全表扫太多次 */
  private searchLike(toks: string[], limit: number): string[] {
    try {
      const picked = [...new Set(toks)].sort((a, b) => b.length - a.length).slice(0, 4);
      const where = picked.map(() => 'j LIKE ?').join(' OR ');
      const rows = this.db
        .prepare(`SELECT id FROM memory WHERE ${where} ORDER BY t DESC LIMIT ?`)
        .all(...picked.map((t) => `%${t}%`), limit) as Array<{ id: string }>;
      return rows.map((r) => String(r.id));
    } catch {
      return [];
    }
  }

  /** 从旧 JSON 仓储迁入；成功后把源文件改名，防重复导入 */
  migrateFromJson(l1Path: string): { migrated: number; skipped: boolean } {
    if (this.count() > 0) return { migrated: 0, skipped: true };
    if (!existsSync(l1Path)) return { migrated: 0, skipped: true };
    const items = JSON.parse(readFileSync(l1Path, 'utf8')) as Array<Record<string, unknown>>;
    this.saveAll(items);
    try {
      renameSync(l1Path, l1Path + '.migrated');
    } catch {
      /* 改名失败不影响数据已在库里 */
    }
    return { migrated: items.length, skipped: false };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

export function tokensOf(text: string): string {
  return tokenize(text).join(' ');
}

export function dbPathFor(memoryRoot: string): string {
  return join(memoryRoot, 'db', 'memory.db');
}
