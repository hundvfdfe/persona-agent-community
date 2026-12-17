/**
 * 可选的语义索引：调用 OpenAI 兼容 /v1/embeddings。
 * 设计原则：
 *  - 端点不可用、超时、返回维度异常 → 直接返回空结果，检索退回原有关键词路径；
 *  - 向量只做副作用缓存，不写进 L0 / 记忆正文；
 *  - 失败不删除旧索引，下一次重试。
 *
 * 2026-11-19 修复（审计 §3.4 #19）：
 *  1) 默认端点指向本机 LM Studio(127.0.0.1:1234)，没装时每轮都要白等一次超时。现在失败
 *     指数退避（10min → 20min → … → 2h 封顶），不再固定「每 10 分钟赌一次」。
 *  2) baseUrl 指向非 loopback 时，记忆正文会外发到第三方：必须显式打开
 *     `memory.embedding.allowRemote=true` 才发送，否则只告警一次并跳过。
 */
import { existsSync, openSync, readSync, writeSync, closeSync, statSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './store.ts';
import { currentModelEndpoint } from './peak.ts';
import { chat } from './provider.ts';
import type { Engine } from './pipeline.ts';

type Vec = number[];

/**
 * 向量索引的落盘格式（2026-12-15 重做，两边发行版同源）：
 *
 *   旧：memory-embeddings.json —— 一整坨 { id: [768 个十进制小数] }。
 *       34MB 文本 / 2213 条时就要全量 JSON.parse，解析出的 number[] 比二进制大 4–8 倍；
 *       记忆一旦到十万级，光这一个文件就是几百 MB 常驻 + 秒级解析，属于「越用越重」的定时炸弹。
 *
 *   新：<file>.f32  +  <file>.meta.json
 *       · .f32 是按 ids 顺序紧密排列的 Float32 数组（768 维 = 3KB/条），二进制、无解析开销；
 *       · meta 只放 ids / hashes / dim / model，量级是「几条字符串」，十万条也就几 MB；
 *       · 检索按 256 条一块顺序读（约 780KB/块），算完即弃，只留最近一块做缓存。
 *         于是常驻内存不再随记忆条数线性堆高，峰值 = 一块，与总量无关。
 *
 * 兼容：首次启动发现旧 JSON 就自动迁移成新格式，旧文件改名 .json.bak（不删，可回退）。
 */
interface IndexMeta {
  model: string;
  dim: number;
  count: number;
  updatedAt: number;
  ids: string[];
  /** 向量对应的记忆文本指纹：文本被压缩/去重/迁移后，旧向量必须失效重算。 */
  hashes: Record<string, string>;
}

const READ_BLOCK = 256; // 一次读多少条向量（256 × 768 × 4B ≈ 780KB）

class VecIndex {
  readonly file: string;      // .f32 路径
  readonly metaFile: string;  // .meta.json 路径
  meta: IndexMeta;
  private pos = new Map<string, number>();
  private fd = -1;
  private cacheBuf: Buffer | null = null;
  private cacheStart = -1;
  private cacheCount = 0;
  private dirty = false;

  constructor(file: string, model: string) {
    this.file = file.replace(/\.json$/i, '') + '.f32';
    this.metaFile = file.replace(/\.json$/i, '') + '.meta.json';
    this.meta = { model, dim: 0, count: 0, updatedAt: 0, ids: [], hashes: {} };
  }

  get count(): number {
    return this.meta.count;
  }

  get dim(): number {
    return this.meta.dim;
  }

  /** 落盘占用（字节），诊断用。 */
  bytes(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  private closeFd(): void {
    if (this.fd >= 0) {
      try {
        closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = -1;
    }
  }

  private openFd(): number {
    if (this.fd >= 0) return this.fd;
    this.fd = existsSync(this.file) ? openSync(this.file, 'r+') : openSync(this.file, 'a+');
    return this.fd;
  }

  private reindex(): void {
    this.pos.clear();
    for (let i = 0; i < this.meta.ids.length; i++) this.pos.set(this.meta.ids[i], i);
  }

  /** 载入 meta；必要时从旧 JSON 迁移；顺带把「文件比 meta 短」的破损自愈掉。 */
  async load(): Promise<void> {
    let meta: IndexMeta | null = null;
    try {
      const raw = await readFile(this.metaFile, 'utf8');
      const j = JSON.parse(raw) as IndexMeta;
      if (j && Array.isArray(j.ids) && j.ids.length >= 0 && typeof j.dim === 'number') meta = j;
    } catch {
      meta = null;
    }
    if (meta && meta.model !== this.meta.model) {
      // 换了向量模型：维度/语义都不同，整份作废重算（和旧逻辑一致）
      meta = null;
    }
    if (!meta) {
      meta = await this.migrateFromJson();
    }
    if (!meta) meta = { model: this.meta.model, dim: 0, count: 0, updatedAt: 0, ids: [], hashes: {} };
    // ids 与 count 必须一致：对不上时以 ids 为准，否则 pos 里会留下没有数据的 id，
    // 读到别人的向量还算出个「看起来正常」的错分。
    if (meta.ids.length !== meta.count) {
      meta.ids = meta.ids.slice(0, meta.count);
      meta.count = meta.ids.length;
    }
    this.meta = meta;
    this.reindex();
    // 文件长度必须恰好等于 ids×dim×4：短了（写一半断电）就按文件实际长度截断 ids，
    // 长了（meta 写失败留下的孤儿尾巴）就下次 rewrite 时清掉，不让它污染检索。
    if (meta.count && meta.dim) {
      let size = 0;
      try {
        size = statSync(this.file).size;
      } catch {
        size = 0;
      }
      const fit = Math.floor(size / (meta.dim * 4));
      if (meta.count > fit) {
        this.meta.ids = this.meta.ids.slice(0, fit);
        this.meta.count = fit;
        this.reindex();
        for (const id of Object.keys(this.meta.hashes)) if (!this.pos.has(id)) delete this.meta.hashes[id];
      }
    }
  }

  /** 换模型/下线时归还句柄（否则长时间跑会攒 fd）。 */
  dispose(): void {
    this.closeFd();
    this.cacheBuf = null;
    this.cacheStart = -1;
    this.cacheCount = 0;
  }

  /** 旧 JSON → 新二进制。只做一次；旧文件保留为 .json.bak。 */
  private async migrateFromJson(): Promise<IndexMeta | null> {
    const legacy = this.file.replace(/\.f32$/i, '.json');
    if (!existsSync(legacy)) return null;
    try {
      const j = JSON.parse(await readFile(legacy, 'utf8')) as {
        model?: string;
        dim?: number;
        vectors?: Record<string, Vec>;
        hashes?: Record<string, string>;
      };
      if (!j?.vectors || typeof j.vectors !== 'object') return null;
      if (j.model && j.model !== this.meta.model) return null;
      const ids = Object.keys(j.vectors);
      if (!ids.length) return null;
      let dim = Number(j.dim ?? 0);
      if (!dim) dim = j.vectors[ids[0]]?.length ?? 0;
      if (!dim) return null;
      const buf = Buffer.allocUnsafe(ids.length * dim * 4);
      let w = 0;
      for (const id of ids) {
        const v = j.vectors[id];
        if (!Array.isArray(v) || v.length !== dim) continue;
        for (let k = 0; k < dim; k++) buf.writeFloatLE(Number(v[k]) || 0, w + k * 4);
        w += dim * 4;
      }
      await writeFile(this.file, buf.subarray(0, w));
      const hashes: Record<string, string> = {};
      for (const id of ids) {
        const h = j.hashes?.[id];
        if (h) hashes[id] = h;
      }
      const meta: IndexMeta = {
        model: this.meta.model,
        dim,
        count: w / (dim * 4),
        updatedAt: Date.now(),
        ids: ids.slice(0, w / (dim * 4)),
        hashes,
      };
      await this.writeMeta(meta);
      await rename(legacy, legacy + '.bak').catch(() => undefined);
      process.stderr.write(`[embedding] 索引已升级为二进制：${meta.count} 条 / ${dim} 维，旧文件留作 ${basename(legacy)}.bak\n`);
      return meta;
    } catch {
      return null;
    }
  }

  private async writeMeta(meta: IndexMeta): Promise<void> {
    meta.updatedAt = Date.now();
    await writeJsonAtomic(this.metaFile, meta, { pretty: false });
  }

  has(id: string, hash?: string): boolean {
    if (!this.pos.has(id)) return false;
    if (hash && this.meta.hashes[id] !== hash) return false;
    return true;
  }

  /** 读一段连续向量进 Buffer（带最近一块缓存，避免同一轮里同一块反复读盘）。 */
  private readBlock(start: number, count: number): Buffer {
    const dim = this.meta.dim;
    if (!dim || count <= 0) return Buffer.alloc(0);
    if (this.cacheBuf && this.cacheStart === start && this.cacheCount === count) return this.cacheBuf;
    const buf = Buffer.allocUnsafe(count * dim * 4);
    const fd = this.openFd();
    let got = 0;
    try {
      got = readSync(fd, buf, 0, buf.length, start * dim * 4);
    } catch {
      got = 0;
    }
    if (got < buf.length) return buf.subarray(0, got);
    this.cacheBuf = buf;
    this.cacheStart = start;
    this.cacheCount = count;
    return buf;
  }

  /** 取单条向量（按块读，命中缓存时几乎零成本）。 */
  get(id: string): Float32Array | null {
    const i = this.pos.get(id);
    if (i === undefined || !this.meta.dim) return null;
    const blockStart = Math.floor(i / READ_BLOCK) * READ_BLOCK;
    const blockCount = Math.min(READ_BLOCK, this.meta.count - blockStart);
    const buf = this.readBlock(blockStart, blockCount);
    const dim = this.meta.dim;
    const off = (i - blockStart) * dim * 4;
    if (off + dim * 4 > buf.length) return null;
    // 复制一份，别把缓存块的可变视图交给调用方
    return new Float32Array(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + dim * 4));
  }

  /** 批量打分：把要算的 id 按块分组，一块只读一次盘。 */
  scores(query: Float32Array): Map<string, number> {
    const out = new Map<string, number>();
    const dim = this.meta.dim;
    if (!dim || !query || query.length !== dim || !this.meta.count) return out;
    // 反查：块号 → 该块内需要算的（序号 → id）
    const byBlock = new Map<number, Array<{ idx: number; id: string }>>();
    for (const [id, i] of this.pos) {
      const b = Math.floor(i / READ_BLOCK) * READ_BLOCK;
      const arr = byBlock.get(b);
      if (arr) arr.push({ idx: i, id });
      else byBlock.set(b, [{ idx: i, id }]);
    }
    const blocks = [...byBlock.keys()].sort((a, b) => a - b);
    for (const blockStart of blocks) {
      const blockCount = Math.min(READ_BLOCK, this.meta.count - blockStart);
      const buf = this.readBlock(blockStart, blockCount);
      if (!buf.length) continue;
      for (const { idx, id } of byBlock.get(blockStart) ?? []) {
        const off = (idx - blockStart) * dim * 4;
        if (off + dim * 4 > buf.length) continue;
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let k = 0; k < dim; k++) {
          const b2 = buf.readFloatLE(off + k * 4);
          const a2 = query[k];
          dot += a2 * b2;
          na += a2 * a2;
          nb += b2 * b2;
        }
        if (!na || !nb) continue;
        out.set(id, dot / Math.sqrt(na * nb));
      }
    }
    return out;
  }

  /** 批量取向量：同一块的只读一次盘（记忆星云按 id 批量取时用）。 */
  many(ids: string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    const dim = this.meta.dim;
    if (!dim || !this.meta.count) return out;
    const byBlock = new Map<number, Array<{ idx: number; id: string }>>();
    for (const id of ids) {
      const i = this.pos.get(id);
      if (i === undefined) continue;
      const b = Math.floor(i / READ_BLOCK) * READ_BLOCK;
      const arr = byBlock.get(b);
      if (arr) arr.push({ idx: i, id });
      else byBlock.set(b, [{ idx: i, id }]);
    }
    for (const b of [...byBlock.keys()].sort((x, y) => x - y)) {
      const blockCount = Math.min(READ_BLOCK, this.meta.count - b);
      const buf = this.readBlock(b, blockCount);
      if (!buf.length) continue;
      for (const { idx, id } of byBlock.get(b) ?? []) {
        const off = (idx - b) * dim * 4;
        if (off + dim * 4 > buf.length) continue;
        const v = new Float32Array(dim);
        for (let k = 0; k < dim; k++) v[k] = buf.readFloatLE(off + k * 4);
        out.set(id, v);
      }
    }
    return out;
  }

  /** 追加一条（先写数据，最后原子写 meta；中途断电最多丢这条，不会把索引写坏）。 */
  async put(id: string, vec: Vec | Float32Array, hash: string): Promise<void> {
    if (!vec?.length) return;
    if (!this.meta.dim) this.meta.dim = vec.length;
    if (vec.length !== this.meta.dim) return;
    const dim = this.meta.dim;
    const buf = Buffer.allocUnsafe(dim * 4);
    for (let k = 0; k < dim; k++) buf.writeFloatLE(Number(vec[k]) || 0, k * 4);
    const existing = this.pos.get(id);
    if (existing !== undefined) {
      const fd = this.openFd();
      writeSync(fd, buf, 0, buf.length, existing * dim * 4);
      this.cacheBuf = null;
      this.meta.hashes[id] = hash;
      this.dirty = true;
      return;
    }
    const fd = this.openFd();
    const at = this.meta.count * dim * 4;
    writeSync(fd, buf, 0, buf.length, at);
    this.meta.ids.push(id);
    this.meta.count += 1;
    this.pos.set(id, this.meta.count - 1);
    this.meta.hashes[id] = hash;
    this.cacheBuf = null;
    this.dirty = true;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.closeFd();
    await this.writeMeta(this.meta);
    this.dirty = false;
  }

  /** 只保留存活记忆：整份重写（20 分钟才一次），顺便清掉孤儿尾巴。 */
  async prune(validIds: Set<string>): Promise<number> {
    const dim = this.meta.dim;
    if (!dim || !this.meta.count) return 0;
    const keep: string[] = [];
    for (const id of this.meta.ids) if (validIds.has(id)) keep.push(id);
    const dropped = this.meta.ids.length - keep.length;
    if (!dropped) return 0;
    const tmp = this.file + '.tmp';
    const buf = Buffer.allocUnsafe(READ_BLOCK * dim * 4);
    const out = openSync(tmp, 'w');
    try {
      let n = 0;
      let at = 0; // 已写入字节数（有取不到向量的 id 时不能按 n 推算偏移）
      while (n < keep.length) {
        const ids = keep.slice(n, n + READ_BLOCK);
        let w = 0;
        for (const id of ids) {
          const v = this.get(id);
          if (!v) continue;
          for (let k = 0; k < dim; k++) buf.writeFloatLE(v[k], w + k * 4);
          w += dim * 4;
        }
        if (w) {
          writeSync(out, buf, 0, w, at);
          at += w;
        }
        n += ids.length;
      }
    } finally {
      closeSync(out);
    }
    // 按实际写入条数校正 meta（理论上相等，写坏了也不会出现「ids 指向空气」）
    const written = Math.floor((await stat(this.file + '.tmp').catch(() => ({ size: 0 }))).size / (dim * 4));
    if (written && written < keep.length) keep.length = written;
    this.closeFd();
    this.cacheBuf = null;
    try {
      await rename(tmp, this.file);
    } catch {
      // 文件被占用（并发写）或杀软锁文件：放弃这次剪枝，保持原状，下次再试
      await rm(tmp, { force: true }).catch(() => undefined);
      return 0;
    }
    const hashes: Record<string, string> = {};
    for (const id of keep) if (this.meta.hashes[id]) hashes[id] = this.meta.hashes[id];
    this.meta = { ...this.meta, ids: keep, count: keep.length, hashes };
    this.reindex();
    await this.writeMeta(this.meta);
    return dropped;
  }
}

const indexCache = new Map<string, VecIndex>();
const inflightIndex = new Map<string, Promise<VecIndex>>();

async function openIndex(file: string, model: string): Promise<VecIndex> {
  const hit = indexCache.get(file);
  if (hit && hit.meta.model === model) return hit;
  if (hit) {
    // 换模型了：旧索引句柄归还，别攒 fd
    hit.dispose();
    indexCache.delete(file);
  }
  const busy = inflightIndex.get(file);
  if (busy) return busy;
  const p = (async () => {
    const idx = new VecIndex(file, model);
    await idx.load();
    indexCache.set(file, idx);
    return idx;
  })().finally(() => inflightIndex.delete(file));
  inflightIndex.set(file, p);
  return p;
}

function textHash(raw: string): string {
  return createHash('sha1').update(String(raw).slice(0, 900)).digest('base64url').slice(0, 16);
}

/** 正在进行的「补向量 + 落盘」任务：同一索引同一时刻只写一次，避免并发重写。 */
const inflight = new Map<string, Promise<VecIndex>>();
let failUntil = 0;
/** 连续失败次数：用来做指数退避（审计 #19：避免没装 embedding 服务时每 10 分钟白等一次） */
let failCount = 0;
const FAIL_COOLDOWN_MS = 10 * 60_000;
const LOOPBACK_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i;
let warnedRemote = false;

/** 非本机端点 = 记忆正文会离开这台机器，必须显式授权。 */
function isRemoteEndpoint(baseUrl: string): boolean {
  return /^https?:\/\//i.test(baseUrl) && !LOOPBACK_RE.test(baseUrl);
}

function nextFailUntil(): number {
  failCount = Math.min(8, failCount + 1);
  return Date.now() + Math.min(2 * 3_600_000, FAIL_COOLDOWN_MS * Math.pow(2, failCount - 1));
}

function noteSuccess(): void {
  failCount = 0;
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a?.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

async function embedBatch(baseUrl: string, apiKey: string, model: string, texts: string[], timeoutMs = 5_000): Promise<Vec[]> {
  if (!texts.length) return [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(baseUrl.replace(/\/+$/, '') + '/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, input: texts }),
      signal: ac.signal,
    });
    if (!r.ok) return [];
    const j = (await r.json()) as { data?: Array<{ embedding?: number[] }> };
    const out = (j.data ?? []).map((x) => Array.isArray(x.embedding) ? x.embedding.map(Number) : []);
    return out.length === texts.length && out.every((v) => v.length > 0) ? out : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export interface EmbeddingHit { id: string; score: number }

/**
 * 为查询与候选记忆算语义相似度；返回 Map<memoryId, cosine>。
 * 只有启用且端点成功时才返回非空 Map。
 */
/**
 * 索引只保留「还存在的记忆 id」的向量。
 * 否则删掉的记忆会永远占着向量，索引只增不减（旧 JSON 里已涨到 12.6MB）。
 * 返回删掉的条目数；上限 20 分钟一次，避免每轮检索都重写文件。
 */
let lastPruneAt = 0;
export async function pruneEmbeddingIndex(engine: Engine, validIds: Set<string>): Promise<number> {
  const now = Date.now();
  if (now - lastPruneAt < 20 * 60_000) return 0;
  lastPruneAt = now;
  try {
    const v = (await engine.settings.load()).values;
    if (v['memory.embedding.enabled'] === false) return 0;
    const model = String(v['memory.embedding.model'] ?? 'text-embedding-nomic-embed-text-v1.5').trim();
    const file = join(engine.store.runtimeDir, 'memory-embeddings.json');
    const idx = await openIndex(file, model);
    return await idx.prune(validIds);
  } catch {
    return 0;
  }
}

export async function semanticScores(
  engine: Engine,
  query: string,
  items: Array<{ id?: string; text?: string }>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const v = (await engine.settings.load()).values;
    if (v['memory.embedding.enabled'] === false) return out;
    if (Date.now() < failUntil) return out;
    const model = String(v['memory.embedding.model'] ?? 'text-embedding-nomic-embed-text-v1.5').trim();
    const baseUrl = String(v['memory.embedding.baseUrl'] ?? 'http://127.0.0.1:1234/v1').trim();
    if (!model || !baseUrl || !items.length) return out;
    const apiKey = String((await engine.settings.load()).secrets['memory.embedding.apiKey'] ?? '');
    const file = join(engine.store.runtimeDir, 'memory-embeddings.json');
    const idx = await openIndex(file, model);
    const missing = items.filter((m) => {
      if (!m.id || !m.text) return false;
      // 文本变了（压缩/去重/迁移）→ 旧向量失效，必须按新文本重算，否则语义分会一直指向旧内容。
      return !idx.has(m.id, textHash(String(m.text)));
    });
    if (missing.length) {
      let busy = inflight.get(file);
      if (!busy) {
        busy = (async () => {
          // 分批，避免本地 embedding 服务一次吃太多；失败就保留旧索引。
          for (let i = 0; i < missing.length; i += 32) {
            const batch = missing.slice(i, i + 32);
            const vecs = await embedBatch(baseUrl, apiKey, model, batch.map((m) => String(m.text).slice(0, 900)));
            if (!vecs.length) { failUntil = Date.now() + FAIL_COOLDOWN_MS; break; }
            for (let k = 0; k < batch.length; k++) {
              const m = batch[k];
              if (!m.id || !vecs[k]?.length) continue;
              await idx.put(m.id, vecs[k], textHash(String(m.text)));
            }
          }
          await idx.flush();
          return idx;
        })().finally(() => inflight.delete(file));
        inflight.set(file, busy);
      }
      await busy;
    }
    const qv = (await embedBatch(baseUrl, apiKey, model, [String(query).slice(0, 900)]))[0];
    if (!qv?.length) { failUntil = Date.now() + FAIL_COOLDOWN_MS; return out; }
    // 整库按块算分（块内读一次盘），只为 items 里的 id 取结果
    const scored = idx.scores(Float32Array.from(qv));
    for (const m of items) {
      if (!m.id) continue;
      const s = scored.get(m.id);
      if (s !== undefined) out.set(m.id, s);
    }
    return out;
  } catch {
    return out;
  }
}

/**
 * 语义补召回用的全库快照（5 分钟缓存）。
 * 2026-11-18：旧实现每轮都 scanAllMemory()（整库反序列化），和 store 自己
 * “禁止放进每轮对话热路径”的注释直接冲突；库越大首字延迟越高。缓存后每 5 分钟才真扫一次。
 */
let allMemCache: { at: number; items: Array<Record<string, unknown>> } = { at: 0, items: [] };

async function allMemoryForSemantic(engine: Engine): Promise<Array<Record<string, unknown>>> {
  if (allMemCache.items.length && Date.now() - allMemCache.at < 5 * 60_000) return allMemCache.items;
  const items = await engine.store.scanAllMemory().catch(() => []);
  allMemCache = { at: Date.now(), items };
  return items;
}

/**
 * 主模型兼任语义召回（无向量模型时）。
 * 用户定调：宁可慢一点，也不能把能力砍掉。开源分发时别人的机器上通常只装了聊天模型，
 * 这里让聊天模型从粗筛候选里挑语义相关的旧事，替代 cosine 相似度。
 */
const llmSemCache = new Map<string, { at: number; hits: Array<{ id: string; score: number }> }>();
let llmSemFailUntil = 0;
let llmSemFailCount = 0;
let llmSemLastRunAt = 0;

function roughTokens(s: string): Set<string> {
  const t = String(s ?? '').replace(/\s+/g, '').toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < t.length; i++) {
    out.add(t[i]);
    if (i + 1 < t.length) out.add(t[i] + t[i + 1]);
  }
  return out;
}

/** 粗筛：字面重叠优先，全无重叠时退回最近写入的记忆（语义相关往往就是最近聊的事）。 */
function roughRank(query: string, items: Array<Record<string, unknown>>, n: number): Array<Record<string, unknown>> {
  const q = roughTokens(query);
  const rows = items
    .filter((m) => m && m.id && m.text)
    .map((m) => {
      const t = roughTokens(String(m.text).slice(0, 400));
      let hit = 0;
      for (const g of q) if (t.has(g)) hit++;
      return { m, s: q.size ? hit / q.size : 0, at: Number(m.t ?? 0) };
    });
  rows.sort((a, b) => (b.s - a.s) || (b.at - a.at));
  const anyHit = rows.some((r) => r.s > 0);
  const picked = anyHit ? rows.filter((r) => r.s > 0) : [...rows].sort((a, b) => b.at - a.at);
  return picked.slice(0, Math.max(1, n)).map((r) => r.m);
}

/** 当前主模型端点/模型（providers.active 优先，回落 provider.*）。 */
function activeChatTarget(v: Record<string, unknown>, secrets: Record<string, string>): { baseUrl: string; model: string; apiKey: string } | null {
  const baseUrl = currentModelEndpoint(v);
  let model = String(v['provider.model'] ?? '').trim();
  if (!model) {
    const active = String(v['providers.active'] ?? '').trim();
    let list: unknown = v['providers.list'];
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
    if (Array.isArray(list)) {
      const hit = list.find((x) => Boolean(x) && typeof x === 'object' && String((x as Record<string, unknown>).id ?? '') === active);
      model = String((hit as Record<string, unknown> | undefined)?.model ?? '').trim();
    }
  }
  if (!baseUrl || !model) return null;
  return { baseUrl, model, apiKey: String(secrets['provider.apiKey'] ?? '') };
}

export async function llmSemanticNeighbors(
  engine: Engine,
  query: string,
  limit = 12,
  allow?: (m: { id?: string; text?: string }) => boolean,
): Promise<Array<{ id: string; score: number }>> {
  try {
    const cfg = await engine.settings.load();
    const v = cfg.values;
    if (v['memory.embedding.llmFallback'] === false) return [];
    if (Date.now() < llmSemFailUntil) return [];
    const q = String(query ?? '').trim();
    if (q.length < 2) return [];
    // 本地 27B 跑一次约 6–9 秒：15 秒内只让它跑一次，连发的消息不至于每条都等
    if (Date.now() - llmSemLastRunAt < 15_000) {
      const prev = llmSemCache.get(textHash(q) + '|' + limit);
      return prev && Date.now() - prev.at < 10 * 60_000 ? prev.hits : [];
    }
    const cacheKey = textHash(q) + '|' + limit;
    const hit = llmSemCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.hits;
    const all = await allMemoryForSemantic(engine);
    if (!all.length) return [];
    const pool = allow ? all.filter((m) => allow(m)) : all;
    if (pool.length < 3) return [];
    const topN = Math.max(8, Math.min(60, Number(v['memory.embedding.llmFallbackTopN'] ?? 24)));
    const cands = roughRank(q, pool, topN);
    if (!cands.length) return [];
    const target = activeChatTarget(v, cfg.secrets);
    if (!target) return [];
    llmSemLastRunAt = Date.now();
    const lines = cands
      .map((m, i) => `${i + 1}. ${String(m.text).replace(/\s+/g, ' ').slice(0, 40)}`)
      .join('\n');
    const r = await chat(
      [
        { role: 'system', content: '你在做记忆检索。判断下面编号的记忆里，哪些与用户当前这句话语义上相关（同义、指同一件事、或能解释它）。只回相关编号，用英文逗号分隔，最多 5 个；全都不相关就只回 none。不要解释，不要多余文字。' },
        { role: 'user', content: `用户的话：${q.slice(0, 200)}\n候选：\n${lines}` },
      ],
      {
        baseUrl: target.baseUrl,
        model: target.model,
        ...(target.apiKey ? { apiKey: target.apiKey } : {}),
        timeoutMs: 15_000,
        maxTokens: 32,
      },
      { temperature: 0 },
    );
    if (r.offline) return [];
    const raw = String(r.text ?? '').trim();
    const nums = [...raw.matchAll(/\d{1,3}/g)]
      .map((m) => Number(m[0]))
      .filter((n) => n >= 1 && n <= cands.length);
    const uniq = [...new Set(nums)].slice(0, Math.max(1, limit));
    const out = uniq.map((n, i) => ({ id: String(cands[n - 1].id), score: Math.max(0.15, 0.95 - i * 0.12) }));
    llmSemFailCount = 0;
    if (llmSemCache.size > 200) llmSemCache.clear();
    llmSemCache.set(cacheKey, { at: Date.now(), hits: out });
    return out;
  } catch {
    // 主模型暂时不可用（显存被画图占着等）→ 60 秒后再试，别每轮都等超时
    llmSemFailCount = Math.min(6, llmSemFailCount + 1);
    llmSemFailUntil = Date.now() + Math.min(30 * 60_000, 60_000 * Math.pow(2, llmSemFailCount - 1));
    return [];
  }
}

/** 用语义索引补召回：把全库里语义最近的若干条返回，供检索三层过滤前并池。 */
export async function semanticNeighbors(
  engine: Engine,
  query: string,
  limit = 12,
  allow?: (m: { id?: string; text?: string }) => boolean,
): Promise<Array<{ id: string; score: number }>> {
  try {
    const v = (await engine.settings.load()).values;
    // 没装向量模型不等于放弃语义：交给主模型兼任（能力不打折，代价是慢 1–3 秒）
    if (v['memory.embedding.enabled'] === false) return await llmSemanticNeighbors(engine, query, limit, allow);
    const all = await allMemoryForSemantic(engine);
    if (!all.length) return [];
    // 作用域过滤必须在算分/补向量之前：否则别人的私聊正文会被送到 embedding 端点。
    const pool = allow ? all.filter((m) => allow(m)) : all;
    if (!pool.length) return [];
    // 顺手把已删除记忆的向量清掉（节流 20 分钟一次），避免索引只增不减。
    void pruneEmbeddingIndex(engine, new Set(all.map((m) => String(m.id ?? '')).filter(Boolean))).catch(() => undefined);
    const scores = await semanticScores(engine, query, pool);
    if (!scores.size) {
      // 向量端点没起来（没装模型/超时）→ 主模型顶上，仍然给语义召回
      const llm = await llmSemanticNeighbors(engine, query, limit, allow);
      if (llm.length) return llm;
      return [];
    }
    return [...scores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}

/** 给记忆星云这类展示用：按 id 取向量（按块读盘，不整份解析）。 */
export async function embeddingVectors(engine: Engine, ids: string[]): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  try {
    if (!ids.length) return out;
    const v = (await engine.settings.load()).values;
    const model = String(v['memory.embedding.model'] ?? 'text-embedding-nomic-embed-text-v1.5').trim();
    const file = join(engine.store.runtimeDir, 'memory-embeddings.json');
    const idx = await openIndex(file, model);
    return idx.many(ids);
  } catch {
    /* 没索引就当没有向量 */
  }
  return out;
}

/** 只读诊断：索引是否存在、条目数、模型。 */
export async function embeddingStatus(engine: Engine): Promise<Record<string, unknown>> {
  try {
    const v = (await engine.settings.load()).values;
    const model = String(v['memory.embedding.model'] ?? 'text-embedding-nomic-embed-text-v1.5');
    const file = join(engine.store.runtimeDir, 'memory-embeddings.json');
    const llmOn = v['memory.embedding.llmFallback'] !== false;
    const mode = v['memory.embedding.enabled'] !== false ? 'vector' : llmOn ? 'llm-fallback' : 'off';
    const idx = await openIndex(file, model);
    const entries = idx.count;
    if (!entries) return { enabled: v['memory.embedding.enabled'] !== false, model, mode, entries: 0, ready: false };
    return { enabled: v['memory.embedding.enabled'] !== false, model, mode, entries, dim: idx.dim, bytes: idx.bytes(), ready: true };
  } catch {
    return { ready: false };
  }
}
