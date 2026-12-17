#!/usr/bin/env node
/**
 * 连接器安装器（本地安装，不联网、不下载任何东西）
 *
 * 它能做四件事：
 *   1. 把一个连接器目录复制进 connectors/<id>
 *   2. 加载它、读 capabilities()，不通过就拒绝安装
 *   3. 跑一遍 doctor（含只读自检），打印能力等级 L0–L4 与缺什么
 *   4. 可选写 connectors/bindings.json，把某个体裁绑定给它
 *
 * 用法：
 *   node scripts/install-connector.mjs --list
 *   node scripts/install-connector.mjs --from <目录> [--id <id>] [--bind video:id,text:id] [--force]
 *   node scripts/install-connector.mjs --verify <id>
 *
 * 说明：本脚本不提供、不推荐任何具体平台工具；你放什么它装什么。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function unlinkSyncSafe(p) {
  try {
    unlinkSync(p);
  } catch {
    /* 删不掉就留着，覆盖写会覆盖同名文件 */
  }
}

/** 逐文件复制：不用 cpSync(recursive)，在某些机器上会被安全软件拦到进程崩溃 */
function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dst, name);
    const st = statSync(s);
    if (st.isDirectory()) copyDir(s, d);
    else if (st.isFile()) copyFileSync(s, d);
  }
}

const ROOT = resolve(process.cwd());
const CONNECTORS = join(ROOT, 'connectors');
const BINDINGS = join(CONNECTORS, 'bindings.json');

const args = process.argv.slice(2);
const flag = (name, fallback = '') => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : fallback;
};
const has = (name) => args.includes('--' + name);

const LEVELS = [
  { level: 0, label: 'L0 只能落到本地文件夹（人工发）' },
  { level: 1, label: 'L1 能发文字' },
  { level: 2, label: 'L2 文字 + 图文' },
  { level: 3, label: 'L3 加视频' },
  { level: 4, label: 'L4 再加私信收发 / 内容发现' },
];

function levelOf(cap) {
  const pub = Array.isArray(cap?.publish) ? cap.publish : [];
  let lv = 0;
  if (pub.includes('text')) lv = 1;
  if (lv >= 1 && pub.includes('image')) lv = 2;
  if (lv >= 2 && pub.includes('video')) lv = 3;
  if (lv === 3 && (cap?.receive === true || cap?.feed === true)) lv = 4;
  return lv;
}

function describe(cap) {
  const pub = Array.isArray(cap?.publish) && cap.publish.length ? cap.publish.join('/') : '—';
  return {
    publish: pub,
    receive: cap?.receive === true ? '是' : '否',
    feed: cap?.feed === true ? '是' : '否',
    platforms: Array.isArray(cap?.platforms) && cap.platforms.length ? cap.platforms.join('/') : '—',
  };
}

async function loadConnector(dir) {
  const entry = ['index.js', 'index.mjs'].map((f) => join(dir, f)).find((p) => existsSync(p));
  if (!entry) throw new Error('目录里没有 index.js / index.mjs');
  const mod = await import(pathToFileURL(entry).href + '?t=' + Date.now());
  const c = mod.default ?? mod.connector;
  if (!c || typeof c.capabilities !== 'function') throw new Error('没有 default export，或缺少 capabilities()');
  if (typeof c.publish !== 'function') throw new Error('缺少 publish()（没有它这个连接器收不到任何任务）');
  return c;
}

function list() {
  if (!existsSync(CONNECTORS)) return console.log('没有 connectors/ 目录：' + CONNECTORS);
  const rows = readdirSync(CONNECTORS).sort().filter((n) => !n.startsWith('.') && !n.startsWith('_'));
  console.log('连接器目录：' + CONNECTORS + '\n');
  if (!rows.length) return console.log('（空）');
  for (const name of rows) {
    const p = join(CONNECTORS, name);
    if (!statSync(p).isDirectory()) continue;
    console.log('- ' + name);
  }
  console.log('\nbinding 文件：' + (existsSync(BINDINGS) ? BINDINGS : '（没有，走自动顺序）'));
}

async function verify(id) {
  const dir = join(CONNECTORS, id);
  if (!existsSync(dir)) throw new Error('没这个连接器：' + dir);
  const c = await loadConnector(dir);
  const cap = await c.capabilities();
  const health = typeof c.health === 'function' ? await c.health().catch((e) => ({ ok: false, detail: String(e?.message ?? e) })) : null;
  const d = describe(cap);
  const lv = levelOf(cap);
  console.log('连接器：' + c.id + '（' + c.name + '）');
  if (String(c.id) !== String(id)) {
    console.log('  ⚠ 注意：目录名是 ' + id + '，但 index.js 里 id 写的是 ' + c.id + ' —— 建议改成一致，否则排查时容易对不上。');
  }
  console.log('  发布：' + d.publish + ' ｜ 私信收发：' + d.receive + ' ｜ 内容发现：' + d.feed + ' ｜ 平台：' + d.platforms);
  console.log('  健康：' + (health ? (health.ok ? 'OK · ' : '未就绪 · ') + (health.detail ?? '') : '未提供 health()'));
  console.log('  等级：' + LEVELS[lv].label);
  const missing = [];
  if (!Array.isArray(cap?.publish) || !cap.publish.length) missing.push('不能发布任何体裁');
  if (cap?.receive !== true) missing.push('不能收私信');
  if (cap?.feed !== true) missing.push('不能提供内容（刷视频）');
  console.log('  缺：' + (missing.length ? missing.join('、') : '无'));
  return { c, cap, lv, health };
}

function install() {
  const from = flag('from', '');
  if (!from || from === true) throw new Error('用法：--from <连接器目录> [--id <id>]');
  const srcDir = resolve(String(from));
  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) throw new Error('源目录不存在：' + srcDir);
  const id = String(flag('id', basename(srcDir))).trim();
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id)) throw new Error('id 只能用字母数字下划线短横线：' + id);
  const dst = join(CONNECTORS, id);
  if (existsSync(dst) && !has('force')) throw new Error('已存在：' + dst + '（要覆盖加 --force）');
  mkdirSync(CONNECTORS, { recursive: true });
  if (existsSync(dst) && has('force')) {
    for (const name of readdirSync(dst)) {
      const p = join(dst, name);
      try {
        if (statSync(p).isDirectory()) continue; // 已有子目录不递归清，避免误删
        unlinkSyncSafe(p);
      } catch {
        /* ignore */
      }
    }
  }
  copyDir(srcDir, dst);
  return { id, dst };
}

function bind(spec) {
  const pairs = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
  const data = existsSync(BINDINGS) ? JSON.parse(readFileSync(BINDINGS, 'utf8')) : {};
  for (const p of pairs) {
    const [kind, id] = p.split(':').map((x) => String(x ?? '').trim());
    if (!['video', 'image', 'text', 'feed'].includes(kind)) throw new Error('bind 的体裁只能是 video/image/text/feed：' + kind);
    if (!id) throw new Error('bind 缺少连接器 id：' + p);
    data[kind] = id;
  }
  writeFileSync(BINDINGS, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return data;
}

async function main() {
  if (has('list') || args.length === 0) return list();
  if (has('verify')) return void (await verify(String(flag('verify'))));
  if (!has('from')) throw new Error('未知用法，看文件头注释');
  const { id, dst } = install();
  console.log('已复制到：' + dst);
  const r = await verify(id);
  if (has('bind')) {
    const b = bind(String(flag('bind')));
    console.log('已写 bindings.json：' + JSON.stringify(b));
  }
  console.log('\n下一步：重启控制台，或直接 node scripts\\connector-check.mjs 再看一遍。');
  if (r.lv < 3) console.log('提示：当前等级低于 L3，视频/图文类任务会自动回落 local-folder。');
}

main().catch((err) => {
  console.error('✘ ' + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
