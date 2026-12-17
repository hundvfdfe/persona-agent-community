#!/usr/bin/env node
/**
 * 连接器自检 CLI（不用开控制台、不用 curl）
 *
 *   node scripts/connector-check.mjs                 列出所有连接器 + 跑一次 doctor
 *   node scripts/connector-check.mjs --publish text  真发一条 text 到默认连接器
 *   node scripts/connector-check.mjs --publish video --file D:\a.mp4
 *
 * 注意：脚本读的是构建产物 lib/，改了 src 请先 npm run build。
 */
import { existsSync, readdirSync, statSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d = '') => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const DIR = resolve(process.env.PERSONA_CONNECTORS_DIR || join(process.cwd(), 'connectors'));
const OUTBOX = resolve(process.env.PERSONA_OUTBOX_DIR || join(process.cwd(), 'outbox'));

const C = { ok: '\x1b[32m', bad: '\x1b[31m', dim: '\x1b[2m', off: '\x1b[0m' };
const mark = (b) => (b ? C.ok + '✔' + C.off : C.bad + '✘' + C.off);

/** 能力等级：让「这个连接器够不够用」变成一行字 */
function levelOf(cap) {
  const pub = Array.isArray(cap?.publish) ? cap.publish : [];
  let lv = 0;
  if (pub.includes('text')) lv = 1;
  if (lv >= 1 && pub.includes('image')) lv = 2;
  if (lv >= 2 && pub.includes('video')) lv = 3;
  if (lv === 3 && (cap?.receive === true || cap?.feed === true)) lv = 4;
  const label = ['L0 只能落本地文件夹', 'L1 只能发文字', 'L2 文字+图文', 'L3 加视频', 'L4 加私信/内容发现'][lv];
  const missing = [];
  if (!pub.length) missing.push('发布');
  if (cap?.receive !== true) missing.push('私信收发');
  if (cap?.feed !== true) missing.push('内容发现');
  return { lv, label, missing };
}

async function load() {
  if (!existsSync(DIR)) return [];
  const out = [];
  for (const name of readdirSync(DIR).sort()) {
    if (name.startsWith('.') || name.startsWith('_')) continue;
    const dir = join(DIR, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const entry = ['index.js', 'index.mjs'].map((f) => join(dir, f)).find((p) => existsSync(p));
    if (!entry) continue;
    try {
      const mod = await import(pathToFileURL(entry).href);
      const c = mod.default ?? mod.connector;
      if (c && typeof c.publish === 'function') out.push({ ...c, id: String(c.id ?? name) });
    } catch (err) {
      console.log(`${mark(false)} ${name} 加载失败：${err?.message ?? err}`);
    }
  }
  return out;
}

const list = await load();
console.log(`\n连接器目录：${DIR}`);
if (!list.length) {
  console.log(`${mark(false)} 一个连接器都没有。复制 connectors/_template 改一个，或用内置的 local-folder。\n`);
  process.exit(0);
}

for (const c of list) {
  let cap = {};
  let h = {};
  try { cap = await c.capabilities(); } catch (e) { cap = { error: String(e?.message ?? e) }; }
  if (c.health) { try { h = await c.health(); } catch (e) { h = { ok: false, detail: String(e?.message ?? e) }; } }
  console.log(`\n${mark(h.ok !== false)} ${c.id}${c.default ? '（默认）' : ''}  ${c.name ?? ''}`);
  const lv = levelOf(cap);
  console.log(`   ${C.dim}收：${cap.receive ? '是' : '否'} ｜ 发：${(cap.publish ?? []).join(', ') || '—'} ｜ 内容发现：${cap.feed ? '是' : '否'} ｜ 平台：${(cap.platforms ?? []).join(', ') || '—'}${C.off}`);
  console.log(`   ${C.dim}等级：${lv.label}${lv.missing.length ? ' ｜ 缺：' + lv.missing.join('、') : ''}${C.off}`);
  console.log(`   ${C.dim}${h.detail ?? '（无健康信息）'}${C.off}`);
}

const pubKind = val('--publish', '');
if (pubKind) {
  const file = val('--file', '');
  const target = list.find((c) => c.default === true) ?? list[0];
  const job = {
    kind: pubKind,
    file: file || undefined,
    text: val('--text', `connector-check 自检（${new Date().toISOString()}）`),
    title: val('--title', 'connector-check'),
    dryRun: !has('--real'),
    meta: { jobId: 'cli-' + Date.now().toString(36) },
  };
  let cap = {};
  try { cap = await target.capabilities(); } catch { /* ignore */ }
  if (!(cap.publish ?? []).includes(pubKind)) {
    console.log(`\n${mark(false)} ${target.id} 不支持 ${pubKind}\n`);
    process.exit(1);
  }
  const r = await target.publish(job);
  console.log(`\n发布结果 ${mark(r.ok)}  connector=${r.connector}  reason=${r.reason ?? ''}`);
  if (r.url) console.log(`   产物：${r.url}`);
  if (r.error) console.log(`   错误：${r.error}`);
  process.exit(r.ok ? 0 : 1);
}

// 默认也跑一次 doctor：用默认连接器发一条 dryRun 的 text
const target = list.find((c) => c.default === true) ?? list[0];
let cap = {};
try { cap = await target.capabilities(); } catch { /* ignore */ }
const kinds = cap.publish ?? [];
const probeKind = kinds.includes('text') ? 'text' : kinds[0];
if (!probeKind) {
  console.log(`\n${mark(false)} 默认连接器 ${target.id} 没有声明任何可发布的体裁\n`);
  process.exit(1);
}
const r = await target.publish({
  kind: probeKind,
  text: 'connector-check doctor：这条不应该真的发出去。',
  title: 'doctor',
  dryRun: true,
  meta: { jobId: 'doctor-' + Date.now().toString(36), doctor: true },
});
const shapeOk = r && typeof r === 'object' && 'ok' in r && 'jobId' in r;
console.log(`\n${mark(shapeOk)} doctor：默认连接器 ${target.id}，回执形状 ${shapeOk ? '正常' : '不符合契约'}，结果 ${r.ok ? 'ok' : (r.reason ?? 'failed')}\n`);
process.exit(shapeOk ? 0 : 1);
