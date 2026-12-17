/**
 * 连接器注册表：从 connectors/ 目录动态加载，内核不关心实现细节。
 *
 * 目录约定：connectors/<id>/index.js （ESM，default export 一个连接器对象）
 * 加载优先级：环境变量 PERSONA_CONNECTORS_DIR → <工作目录>/connectors
 * 一个都没有时，publish 明确返回 no_connector，不假装成功。
 */
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const jobs = new Map();
let cache = null;
let seq = 0;

export function connectorsDir() {
  const env = String(process.env.PERSONA_CONNECTORS_DIR ?? '').trim();
  if (env) return resolve(env);
  return resolve(process.cwd(), 'connectors');
}

/**
 * 显式绑定：connectors/bindings.json
 *   { "video": "my-video-tool", "image": "my-image-tool", "text": "local-folder" }
 * 用来解决"两个连接器各管一种体裁"时的可预测路由；不写就走自动顺序。
 * 该文件是本机配置，已在 .gitignore 里。
 */
export function readBindings() {
  const file = join(connectorsDir(), 'bindings.json');
  try {
    if (!existsSync(file)) return { file, data: {} };
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const data = {};
    for (const kind of ['video', 'image', 'text']) {
      if (raw && typeof raw[kind] === 'string' && raw[kind].trim()) data[kind] = raw[kind].trim();
    }
    return { file, data };
  } catch {
    return { file, data: {}, error: 'bindings.json 解析失败，已忽略' };
  }
}

async function loadOne(id, dir) {
  const entry = ['index.js', 'index.mjs'].map((f) => join(dir, f)).find((p) => existsSync(p));
  if (!entry) return null;
  try {
    const mod = await import(pathToFileURL(entry).href);
    const c = mod.default ?? mod.connector;
    if (!c || typeof c.publish !== 'function') return null;
    return { ...c, id: String(c.id ?? id), name: String(c.name ?? id) };
  } catch (err) {
    try {
      const logDir = join(connectorsDir(), '.logs');
      mkdirSync(logDir, { recursive: true });
      appendFileSync(join(logDir, 'load-errors.log'), new Date().toISOString() + ' ' + id + ' ' + String(err?.message ?? err) + '\n', 'utf8');
    } catch {
      /* 连日志都写不了就算了，不能拖垮内核 */
    }
    return null;
  }
}

export async function listConnectors(force = false) {
  const dir = connectorsDir();
  if (!force && cache && cache.dir === dir && Date.now() - cache.at < 10000) return cache.list;
  const list = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.') || name.startsWith('_')) continue;
      const p = join(dir, name);
      try {
        if (!statSync(p).isDirectory()) continue;
      } catch {
        continue;
      }
      const c = await loadOne(name, p);
      if (c) list.push(c);
    }
  }
  cache = { dir, at: Date.now(), list };
  return list;
}

export async function describeConnectors() {
  const out = [];
  for (const c of await listConnectors()) {
    let cap = null;
    let health = null;
    try {
      cap = await Promise.resolve(c.capabilities());
    } catch (e) {
      cap = { error: String(e?.message ?? e) };
    }
    if (c.health) {
      try {
        health = await c.health();
      } catch (e) {
        health = { ok: false, detail: String(e?.message ?? e) };
      }
    }
    out.push({ id: c.id, name: c.name, capabilities: cap, health });
  }
  return out;
}

/** 排序：指定了 id 就只留它；否则把 default:true 的（本地文件夹）排最前，剩下的按目录序。 */
/**
 * 路由顺序：
 *   - 指定了 id → 只用它；
 *   - 没指定 → 「显式配置过的连接器」优先，default 的兜底排最后。
 *     理由：local-folder 是 default（永远可用），但它只是"落盘给人发"；
 *     用户一旦配了别的连接器（比如填了命令模板），说明他真想发出去，应该先走那个。
 */
function ordered(list, id) {
  if (id) return list.filter((c) => c.id === id);
  // priority 大的先（可选字段），default 的永远兜底
  return [...list].sort((a, b) => {
    if (a.default === true !== (b.default === true)) return a.default === true ? 1 : -1;
    const pa = Number(a.priority ?? 0);
    const pb = Number(b.priority ?? 0);
    return pb - pa;
  });
}

/** 把一条发布任务交给连接器；不指定 id 时按 binding → 顺序取第一个声明支持该体裁的。 */
export async function publishViaConnector(job, id) {
  const t0 = Date.now();
  const list = await listConnectors();
  if (!list.length) {
    return {
      ok: false, connector: 'none', jobId: '', reason: 'no_connector',
      error: '没有找到任何连接器。请在 ' + connectorsDir() + ' 下放置 connectors/<id>/index.js，或用 PERSONA_CONNECTORS_DIR 指定目录。',
      ms: Date.now() - t0,
    };
  }
  const boundId = id ? undefined : readBindings().data[job.kind];
  let picked;
  let boundMissed = '';
  const candidates = boundId ? list.filter((c) => c.id === boundId) : ordered(list, id);
  for (const c of boundId ? [...candidates, ...ordered(list, id)] : candidates) {
    if (id && c.id !== id) continue;
    let cap = null;
    try {
      cap = await Promise.resolve(c.capabilities());
    } catch {
      cap = null;
    }
    if (cap && Array.isArray(cap.publish) && cap.publish.includes(job.kind)) {
      picked = c;
      if (boundId && c.id !== boundId) boundMissed = 'bindings 里 ' + job.kind + ' 指定了 ' + boundId + '，但它不存在或不支持该体裁，已回退到 ' + c.id;
      break;
    }
  }
  if (!picked) {
    return {
      ok: false, connector: boundId ?? id ?? 'none', jobId: '', reason: 'no_capable_connector',
      error: '没有连接器声明支持 ' + job.kind + (id ? '（指定的是 ' + id + '）' : '') + (boundId ? '（bindings 指定的是 ' + boundId + '）' : '') + '。',
      ms: Date.now() - t0,
    };
  }
  const jobId = 'job-' + Date.now().toString(36) + '-' + (++seq).toString(36);
  let result;
  try {
    const r = await picked.publish({ ...job, meta: { ...(job.meta ?? {}), jobId } });
    result = { connector: picked.id, jobId, ...r, ms: r.ms ?? Date.now() - t0 };
  } catch (err) {
    result = { ok: false, connector: picked.id, jobId, reason: 'connector_threw', error: String(err?.message ?? err), ms: Date.now() - t0 };
  }
  jobs.set(jobId, { jobId, connector: picked.id, kind: job.kind, at: Date.now(), state: result.ok ? 'done' : 'failed', result });
  if (jobs.size > 200) {
    const oldest = [...jobs.values()].sort((a, b) => a.at - b.at).slice(0, jobs.size - 200);
    for (const j of oldest) jobs.delete(j.jobId);
  }
  if (boundMissed) result = { ...result, note: boundMissed };
  return result;
}

export function getJob(jobId) {
  return jobs.get(jobId);
}

/**
 * 内容发现（刷视频 / 素材采集）：把活交给声明了 feed 的连接器。
 * 没有连接器时明确返回 no_feed_connector，不假装刷到了内容。
 */
export async function fetchFeed(opts = {}) {
  const t0 = Date.now();
  const list = await listConnectors();
  const bind = readBindings().data;
  const wantId = bind.feed || bind.watch || '';
  const candidates = [];
  for (const c of ordered(list)) {
    let cap = null;
    try {
      cap = await Promise.resolve(c.capabilities());
    } catch {
      cap = null;
    }
    if (!cap || cap.feed !== true || typeof c.feed !== 'function') continue;
    candidates.push(c);
  }
  if (wantId) {
    const bound = candidates.find((c) => c.id === wantId);
    if (bound) {
      candidates.length = 0;
      candidates.push(bound);
    }
  }
  if (!candidates.length) {
    return {
      ok: false,
      reason: 'no_feed_connector',
      error: '没有连接器声明内容发现能力（capabilities().feed = true）。刷视频/素材采集需要接一个这样的连接器。',
      tried: list.map((c) => c.id),
      ms: Date.now() - t0,
    };
  }
  const errors = [];
  for (const c of candidates) {
    try {
      const r = await c.feed({ limit: Number(opts.limit ?? 5), avoid: opts.avoid ?? [], platform: opts.platform ?? '', interests: opts.interests ?? [] });
      if (r && r.ok !== false && Array.isArray(r.items) && r.items.length) {
        return { ok: true, connector: c.id, items: r.items, ms: Date.now() - t0 };
      }
      errors.push({ connector: c.id, reason: r?.reason ?? 'empty_items', error: r?.error ?? '' });
    } catch (err) {
      errors.push({ connector: c.id, reason: 'feed_threw', error: String(err?.message ?? err) });
    }
  }
  return { ok: false, reason: 'feed_failed', error: '连接器都没能返回内容', errors, ms: Date.now() - t0 };
}

export function listJobs(limit = 20) {
  return [...jobs.values()].sort((a, b) => b.at - a.at).slice(0, limit);
}

/** doctor：连得上吗、回执照约定吗、有没有真产物。 */
export async function doctor(id) {
  const list = await listConnectors(true);
  const target = id
    ? list.find((c) => c.id === id)
    : list.find((c) => c.default === true) ?? list.find((c) => c.id === 'local-folder') ?? list[0];
  const names = list.map((c) => c.id);
  if (!target) return { ok: false, step: 'load', reason: 'no_connector', dir: connectorsDir(), connectors: names };
  let cap = null;
  try {
    cap = await Promise.resolve(target.capabilities());
  } catch (e) {
    return { ok: false, step: 'capabilities', reason: 'capabilities_threw', detail: String(e?.message ?? e), connector: target.id };
  }
  let health = null;
  if (target.health) {
    try {
      health = await target.health();
    } catch (e) {
      health = { ok: false, detail: String(e?.message ?? e) };
    }
  }
  const probe = await publishViaConnector(
    { kind: 'text', text: 'connector doctor：这条是自检，不应该真的发出去。', title: 'doctor', dryRun: true, meta: { doctor: true } },
    target.id,
  );
  const shapeOk = typeof probe === 'object' && probe !== null && 'ok' in probe && 'jobId' in probe;
  // 能力等级：L0 只能落本地 → L4 加私信/内容发现；让「够不够用」一眼可见
  const pub = Array.isArray(cap?.publish) ? cap.publish : [];
  let level = 0;
  if (pub.includes('text')) level = 1;
  if (level >= 1 && pub.includes('image')) level = 2;
  if (level >= 2 && pub.includes('video')) level = 3;
  if (level === 3 && (cap?.receive === true || cap?.feed === true)) level = 4;
  const levelLabel = ['L0 只能落本地文件夹', 'L1 只能发文字', 'L2 文字+图文', 'L3 加视频', 'L4 加私信/内容发现'][level];
  const missing = [];
  if (!pub.length) missing.push('发布');
  if (cap?.receive !== true) missing.push('私信收发');
  if (cap?.feed !== true) missing.push('内容发现');
  return {
    ok: shapeOk && (health ? health.ok !== false : true),
    connector: target.id,
    dir: connectorsDir(),
    connectors: names,
    capabilities: cap,
    health,
    level,
    levelLabel,
    missing,
    receipt: probe,
    checks: {
      loaded: true,
      capabilities: true,
      health: health ? health.ok !== false : 'unchecked',
      receiptShape: shapeOk,
      published: probe.ok,
      publishedDetail: probe.error ?? probe.reason ?? '',
    },
  };
}
