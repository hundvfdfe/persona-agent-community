/**
 * 向量索引自验（2026-12-15 索引改二进制后新增）：
 *  1) 旧 memory-embeddings.json 能自动迁移成 .f32 + .meta.json（旧文件留 .bak）
 *  2) Float32 存储与原 JSON 向量算出的余弦一致（差异 < 1e-5）
 *  3) 文本变了要重算、新记忆要追加、没变的不重算
 *  4) 剪枝只保留存活 id，并重写文件
 *  5) 空候选池不触发任何检索
 * 全部离线：embedding 端点用 fetch 桩替代，不碰 LM Studio。
 */
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { embeddingStatus, semanticScores, pruneEmbeddingIndex } from '../src/core/embedding.ts';
import { cleanupDir } from './_util.ts';
import type { Engine } from '../src/core/pipeline.ts';

const cases: Array<{ name: string; ok: boolean; detail?: string }> = [];
const add = (name: string, ok: boolean, detail?: string) => cases.push({ name, ok, detail });
const report = (title: string) => {
  for (const c of cases) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? '  ⟵ ' + c.detail : ''}`);
  const bad = cases.filter((c) => !c.ok);
  console.log(`\n${title}：${cases.length - bad.length}/${cases.length} 通过`);
  if (bad.length) process.exitCode = 1;
};

const DIM = 768;
const MODEL = 'text-embedding-nomic-embed-text-v1.5';
const N = 300;

/** 和 embedding.ts 里 textHash 同算法：指纹决定「要不要重算」。 */
const textHash = (t: string) => createHash('sha1').update(String(t).slice(0, 900)).digest('base64url').slice(0, 16);
const cos = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / Math.sqrt(na * nb);
};
const rnd = (seed: number) => { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; };

const r = rnd(20261215);
const QV = Array.from({ length: DIM }, () => r() * 2 - 1);
// 端点桩：要几条给几条，全部返回同一个查询向量（断言只看「向量怎么存/怎么取」）
(globalThis as unknown as { fetch: unknown }).fetch = async (_u: string, opts: { body: string }) => {
  const body = JSON.parse(opts.body) as { input: string[] };
  return { ok: true, json: async () => ({ data: body.input.map(() => ({ embedding: QV })) }) };
};

const items: Array<{ id: string; text: string }> = [];
const vectors: Record<string, number[]> = {};
const hashes: Record<string, string> = {};
for (let i = 0; i < N; i++) {
  const id = `mem-${i}`;
  const text = `这是第 ${i} 条记忆，用于向量索引自验。`;
  items.push({ id, text });
  vectors[id] = Array.from({ length: DIM }, () => r() * 2 - 1);
  hashes[id] = textHash(text);
}

const root = await mkdtemp(join(tmpdir(), 'p-emb-'));
const runtime = join(root, 'runtime');
await mkdir(runtime, { recursive: true });
const legacy = join(runtime, 'memory-embeddings.json');
await writeFile(legacy, JSON.stringify({ model: MODEL, dim: DIM, updatedAt: Date.now(), vectors, hashes }));

const engine = {
  store: { runtimeDir: runtime, scanAllMemory: async () => items },
  settings: { load: async () => ({ values: { 'memory.embedding.model': MODEL, 'memory.embedding.baseUrl': 'http://127.0.0.1:1234/v1' }, secrets: {} }) },
} as unknown as Engine;

try {
  /* 1. 迁移 */
  const st1 = await embeddingStatus(engine);
  add('旧 JSON 自动迁移成二进制索引', st1.entries === N && st1.dim === DIM, JSON.stringify(st1));
  add('旧 JSON 改名 .json.bak 保留（可回退）', existsSync(legacy + '.bak') && !existsSync(legacy));
  const f32 = (await stat(join(runtime, 'memory-embeddings.f32'))).size;
  const meta = (await stat(join(runtime, 'memory-embeddings.meta.json'))).size;
  add('文件体积比旧 JSON 小一个量级', f32 > 0 && f32 + meta < (await stat(legacy + '.bak')).size * 0.4, `f32=${(f32 / 1024).toFixed(0)}KB`);

  /* 2. 打分一致性 */
  const got = await semanticScores(engine, '随手一测', items);
  add('全部条目都能算出语义分', got.size === N, `got=${got.size}`);
  let worst = 0;
  for (const m of items) worst = Math.max(worst, Math.abs(cos(QV, vectors[m.id]) - (got.get(m.id) ?? NaN)));
  add('Float32 存储与原向量余弦一致', worst < 1e-5, `maxDiff=${worst.toExponential(2)}`);

  /* 3. 改文本重算 + 新增追加 */
  const mutated = items.map((m, i) => (i === 0 ? { ...m, text: '这条文本被改过，向量必须重算。' } : m));
  mutated.push({ id: 'mem-new', text: '全新的一条记忆。' });
  const before = got.get('mem-1');
  const got2 = await semanticScores(engine, '随手一测', mutated);
  const st2 = await embeddingStatus(engine);
  add('文本变了重算、新记忆追加', st2.entries === N + 1 && got2.size === N + 1, `entries=${st2.entries}`);
  add('没改动的条目分数不变（不重算）', Math.abs((before ?? 0) - (got2.get('mem-1') ?? 0)) < 1e-9);

  /* 4. 剪枝 */
  const keep = new Set(items.filter((_, i) => i % 2 === 0).map((m) => m.id));
  const dropped = await pruneEmbeddingIndex(engine, keep);
  const st3 = await embeddingStatus(engine);
  add('剪枝只保留存活 id', dropped > 0 && st3.entries === keep.size, `dropped=${dropped} entries=${st3.entries}`);
  const kept = items.filter((m) => keep.has(m.id));
  add('剪枝后检索仍完整', (await semanticScores(engine, '随手一测', kept)).size === keep.size);

  /* 5. 空池不触发 */
  add('空候选池直接返回空', (await semanticScores(engine, '随手一测', [])).size === 0);

  /* 6. 二进制文件头部可读性（不是 JSON 文本，避免又被整份 parse） */
  const head = (await readFile(join(runtime, 'memory-embeddings.f32'))).subarray(0, 1).toString('utf8');
  add('索引是二进制而不是 JSON 文本', head !== '{', `首字节=${JSON.stringify(head)}`);
} finally {
  await cleanupDir(root);
}

report('向量索引');