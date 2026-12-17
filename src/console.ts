/**
 * 控制台（后台终端）的 HTTP 处理逻辑，与具体挂载方式解耦：
 *  - 独立运行时：server.ts 用 node:http 挂它；
 *  - 作为 dsh bundle 时：plugin.ts 把它挂到宿主的 webServer 路由上。
 *
 * 控制台只做后台管理：改配置、看记忆、看状态、看审计、配平台账号。
 * 真正的聊天发生在 平台3 / 平台4 / 平台1，由平台适配层把消息送进同一条 turn 管线。
 */

import { join, basename } from 'node:path';
import { AGENDA_MAX, addAgendaItem, agendaAllSorted, agendaDueNow, agendaFile, agendaLogLine, agendaSoon, agendaToday, buildAgendaItem, dayKeyOf, formatAgendaItem, loadAgendaItems, parseAgendaTime, pruneAgenda, reminderText, removeAgendaItem, saveAgendaItems } from './core/agenda.ts';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, readdir, stat, rm, appendFile } from 'node:fs/promises';
                                                                 
import { Engine } from './core/pipeline.ts';
import { FIELDS, GROUPS, maskSecret } from './core/settings.ts';
import { KERNEL_FIELDS, SAFETY_INVARIANTS, validateKernel } from './core/persona.ts';
import { probe } from './core/provider.ts';
import { renderHtml } from './ui.ts';
import { appendTrace, readTraces } from './core/traces.ts';
import { isAuthorized, tokenFrom, authCookie } from './core/auth.ts';
import { platformOn, platformEnabledMap } from './core/platgate.ts';
import { redactText, refreshSecrets, secretGuardState } from './core/secretguard.ts';
import { probeCapabilities } from './core/capabilities.ts';
import Net from 'node:net';

/** 免责声明的版本号：条款有实质变化时改这里，所有人下次启动会重新阅读确认。 */
const LEGAL_VERSION = '1.1';
const LEGAL_ACCEPT_FILE = 'legal-acceptance.json';
const LEGAL_HOLD_FILE = 'serve-hold.flag';
/** 读接受记录的短缓存：每个请求都读盘没必要，也不能让「刚点确认」被缓存挡住。 */
const legalCache = { at: 0, ok: false, root: '' };

async function isLegalAccepted(engine): Promise<boolean> {
  const root = String(engine?.store?.runtimeDir ?? '');
  if (!root) return false;
  if (legalCache.root === root && Date.now() - legalCache.at < 1500) return legalCache.ok;
  let ok = false;
  try {
    const j = JSON.parse(await readFile(join(root, LEGAL_ACCEPT_FILE), 'utf8')) as { version?: string };
    ok = String(j.version ?? '') === LEGAL_VERSION;
  } catch { /* 没接受过 */ }
  legalCache.root = root; legalCache.at = Date.now(); legalCache.ok = ok;
  return ok;
}

/**
 * 平台1私聊收件人（不写死任何人）：
 *  1. 请求里显式给了 `to` → 用它；
 *  2. 使用者填过创建者档案（数据目录 `runtime/creator.json` 的 platform1.name）→ 自动用它；
 *  3. 只填了 uid → 用 uid 兜底（会话列表按昵称匹配不到时至少留痕）；
 *  4. 全都没有 → 空串，页面按会话列表第一行（= 最近聊过的那位）处理。
 * 返回 source 只用于日志/回显，方便排障时知道是谁决定的。
 */
export async function resolvePlatform1Peer(
  engine: { store?: { memoryRoot?: string } },
  want: unknown,
): Promise<{ to: string; source: 'request' | 'creator' | 'creator-uid' | 'recent' }> {
  const explicit = String(want ?? '').trim();
  if (explicit) return { to: explicit, source: 'request' };
  try {
    const { loadCreatorSync } = await import('./core/creator.ts');
    const d = (loadCreatorSync(engine) as { platform1?: { uid?: string; name?: string } }).platform1;
    const name = String(d?.name ?? '').trim();
    if (name) return { to: name, source: 'creator' };
    const uid = String(d?.uid ?? '').trim();
    if (uid) return { to: uid, source: 'creator-uid' };
  } catch {
    /* creator.json 不存在/坏了：按最近会话走，不阻断 */
  }
  return { to: '', source: 'recent' };
}

/** 只探「端口有没有人在监听」（1 秒超时）。比 HTTP 探活快，也不会因为路径写错/鉴权失败误判成服务没起来。 */
function portOpen(url: string, fallbackPort: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let host = '127.0.0.1';
    let port = fallbackPort;
    try {
      const u = new URL(url);
      host = u.hostname || host;
      port = Number(u.port || fallbackPort);
    } catch { /* URL 不合法就用兜底端口 */ }
    const s = new Net.Socket();
    let done = false;
    const fin = (v: boolean) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    s.setTimeout(timeoutMs);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
    try { s.connect(port, host); } catch { fin(false); }
  });
}


async function readConnState(runtimeDir        )                                   {
  try {
    return JSON.parse(await readFile(join(runtimeDir, 'connect-state.json'), 'utf8'))                           ;
  } catch {
    return {};
  }
}

async function writeConnState(runtimeDir        , patch                         )                                   {
  const cur = await readConnState(runtimeDir);
  const next = { ...cur, ...patch };
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(join(runtimeDir, 'connect-state.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** 平台1环境自动准备的节流：同一个进程里最多 10 分钟尝试一次（避免每次打开连接页都去 pip show） */
let lastDyAutoPrepareAt = 0;

/** 「首次打开自动下载」的落地标记：写过就不再自动装，避免用户明确不装平台1却被反复下载 */
const DY_AUTO_MARK = 'platform1-auto-prepare.json';
async function dyAutoPrepareMarked(memoryRoot        )         {
  try {
    const st = await stat(join(memoryRoot, 'runtime', DY_AUTO_MARK));
    return Date.now() - st.mtimeMs < 24 * 3600_000; // 24 小时内试过就不再自动重来
  } catch {
    return false;
  }
}
async function dyAutoPrepareMark(memoryRoot        , patch                    )       {
  try {
    await mkdir(join(memoryRoot, 'runtime'), { recursive: true });
    await writeFile(join(memoryRoot, 'runtime', DY_AUTO_MARK), JSON.stringify(patch), 'utf8');
  } catch {
    /* 标记写不进去也不影响准备动作本身 */
  }
}

                                 
                              
                   
                                  
                    
                                                           
                
                                                                 
                              
 

/**
 * voice.ts 契约返回（voice-core 实现）。这里只声明控制台用到的字段，
 * 不直接 import 其类型：voice.ts 正在重写，避免把中间态类型耦合进控制台。
 */
                                 
                   
                
               
              
                
                 
 
                             
               
                
              
                   
                                     
                 
 

/**
 * 输出脱敏：任何 /api/* 响应里出现的 token / secret / cookie 一律只露前后 4 位。
 * 例外：
 *  - 值本身是文件路径（含 \\ 或 /）时不脱敏，否则前端拿不到路径；
 *  - key 以 File/Dir/Path/Url 结尾时视为路径；
 *  - 已含 * 的值（settings.view 已脱敏）原样返回，避免二次脱敏；
 *  - 显式 opts.raw = true 的响应不脱敏（只给 /secret/read 这种需要用户确认后读取完整值的接口用）。
 */
const REDACT_KEY_RE = /(token|secret|cookie|authorization|password|apikey|api_key)/i;
const REDACT_KEY_SKIP_RE = /(file|dir|path|url)$/i;
function maskOut(v        )         {
  if (!v) return '';
  if (v.indexOf('*') >= 0) return v;
  if (v.length <= 8) return '****';
  return v.slice(0, 4) + '****' + v.slice(-4);
}
function redactDeep(v        , key = '', depth = 0)         {
  if (depth > 8 || v === null || v === undefined) return v;
  if (typeof v === 'string') {
    if (key && REDACT_KEY_RE.test(key) && !REDACT_KEY_SKIP_RE.test(key) && !/[\\/]/.test(v)) return maskOut(v);
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, key, depth + 1));
  if (typeof v === 'object') {
    const o               = {};
    for (const k of Object.keys(v             )) o[k] = redactDeep(v[k], k, depth + 1);
    return o;
  }
  return v;
}

function json(res                , code        , body         , opts                           = {})       {
  const out = opts && opts.raw ? body : redactDeep(body);
  // 字段名脱敏只挡「key 叫 apiKey」的情况；这里再按**值**扫一遍，
  // 防的是「密钥被拼进某个不叫 key 的字段里」（比如错误详情、url、日志行）。
  const s = opts && opts.raw ? JSON.stringify(out) : redactText(JSON.stringify(out));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(s);
}

async function readBody(req                 , limit = 2 * 1024 * 1024)                   {
  const chunks           = [];
  let size = 0;
  for await (const c of req) {
    size += (c          ).length;
    if (size > limit) throw new Error('body_too_large');
    chunks.push(c          );
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('bad_json');
  }
}

/**
 * 控制台扩展方法（实现在 core 侧，控制台只做薄调用、可选调用）。
 * 方法缺失时给前端一个可读错误码，前端据此显示「读取中」/错误文案，不会白屏。
 */
                     
                                               
                                                     
                               
                     
                        
                         
                                                                    
                                                          
 

/** 返回 true 表示这个请求已被控制台处理 */
const platform3VisualActAt: number[] = [];

export async function handleConsole(
  engine        ,
  req                 ,
  res                ,
  opts                ,
)                   {
  // 密钥护栏预热：进控制台前把 settings.json 里的密钥收进内存（只用于脱敏，不参与任何返回）
  try {
    if (engine?.store?.memoryRoot) refreshSecrets(engine.store.memoryRoot);
  } catch {
    /* 护栏预热失败不该影响控制台 */
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  const isPage =
    (req.method === 'GET' || req.method === 'HEAD') &&
    (path === opts.pagePath || path === opts.pagePath + '/' || path === opts.pagePath + '/index.html');
  const isApi = path.startsWith(opts.apiPrefix);
  // 对接协议 HTTP 上报通道自带 token 校验（用 conn.platform3.accessToken），不套控制台的 x-persona-token
  const is对接协议Push = path === opts.apiPrefix + '/platform3bridge/event';

  // 鉴权：未认证一律 401，不泄露任何内容
  if ((isPage || isApi) && !is对接协议Push && !opts.hostAuthenticated && !isAuthorized(req, opts.token)) {
    if (isApi) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized', hint: '需要 x-persona-token 头或 ?token=' }));
    } else {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><meta charset="utf-8"><h1>401 需要认证</h1><p>请从启动器自动打开的链接进入（带 token），或使用形如 ' +
          '<code>/persona-agent?token=...</code> 的地址。token 在 <code>&lt;memoryRoot&gt;/runtime/console-token.txt</code>。',
      );
    }
    return true;
  }

  // 页面
  if (isPage && path === opts.pagePath) {
    const headers                         = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    // 带 query token 打开页面时【总是】刷新 cookie（2026-12-12 修）。
    // 旧逻辑是「浏览器已有 cookie 就不下发」，一旦浏览器里残留了别的本地服务写进来的同名
    // persona_token（cookie 不分端口），就会变成：服务端不下发新的、也不认旧的 → 页面能打开
    // 但所有接口 401，只显示使用须知，点确认报 unauthorized。
    const qToken = url.searchParams.get('token');
    if (qToken && qToken === opts.token) headers['set-cookie'] = authCookie(opts.token);
    res.writeHead(200, headers);
    res.end(renderHtml(opts.apiPrefix));
    return true;
  }
  if (path === opts.pagePath + '/' || path === opts.pagePath + '/index.html') {
    res.writeHead(302, { location: opts.pagePath });
    res.end();
    return true;
  }

  if (!path.startsWith(opts.apiPrefix)) return false;
  const route = path.slice(opts.apiPrefix.length) || '/';

  // 2026-11-28：使用须知是硬门槛。没接受之前除 /legal/* 之外全部 403，
  // 页面本身照常返回（そこで确认弹窗），但任何功能都用不了 —— 不是「弹一下还能继续用」。
  if (!(await isLegalAccepted(engine)) && !/^\/legal(\/|$)/.test(route)) {
    json(res, 403, { ok: false, error: 'legal_required', hint: '请先在页面上完整阅读并确认使用须知' });
    return true;
  }

  // ── 平台通道相关路由（社区版统一兜底）────────────────────────────────────────
  // 社区版不含任何平台的登录/发布/私信/发现实现；所有旧平台路由统一回一份结构化 JSON：
  // { ok:false, error:'extension_not_installed' }，并带齐前端渲染需要的空字段，避免旧界面取字段时报错。
  // 要用某个平台：在 connectors/ 里放一个声明 capabilities().platforms 的连接器即可，见 docs/CONNECTORS.md。
  if (
    /^\/(platform1|platform2|platform3|platform4|platform3bridge)(\/|$)|^\/(ingest|publish)(\/|$)|^\/connect\/(platform1|platform2|platform3|platform3bridge|platform3-config|platform4|guide|detect|install|qr|mark|shortcuts|pick-dir)(\/|$)/.test(route)
  ) {
    json(res, 200, {
      ok: false,
      error: 'extension_not_installed',
      reason: '本发行版（社区版）不含任何平台的登录/发布/私信/发现实现；请使用 connectors/ 通用连接器（见 docs/CONNECTORS.md）',
      hint: '在 connectors/ 放一个连接器，并在 capabilities().platforms 里写明要接管的平台（platform1/2/3/4），控制台对应卡片与按钮才会出现',
      installs: [],
      current: '',
      info: null,
      items: [],
      shortcuts: { items: [] },
      jobs: [],
      connectors: [],
      platforms: {},
      log: [],
      phase: 'unavailable',
      running: false,
      clients: 0,
      port: null,
      connected: false,
      loggedIn: false,
      enabled: false,
      configured: false,
      steps: [],
    });
    return true;
  }

  // 前端第三方库（离线随包）：Pixi.js / d3。只允许白名单文件，防目录穿越。
  if (route.startsWith('/vendor/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const name = route.slice('/vendor/'.length);
    if (!/^[a-z0-9.-]+\.js$/i.test(name)) {
      json(res, 400, { error: 'bad_vendor_name' });
      return true;
    }
    const file = join(import.meta.dirname, 'vendor', name);
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' });
      res.end(body);
    } catch {
      json(res, 404, { error: 'vendor_missing', name });
    }
    return true;
  }

  try {
    if (route === '/health') {
      json(res, 200, {
        ok: true,
        memoryRoot: engine.store.memoryRoot,
        personaRoot: engine.store.personaRoot,
        mode: 'dsh-bundle',
      });
      return true;
    }

    /* 使用须知/免责声明：首启必须滚到底 + 勾选 + 确认才进得去；只记录"是否接受过"，不收集任何个人信息 */
    if (route === '/legal/status' && req.method === 'GET') {
      const f = join(engine.store.runtimeDir, 'legal-acceptance.json');
      let version = '';
      let acceptedAt = 0;
      try {
        const j = JSON.parse(await readFile(f, 'utf8')) as { version?: string; acceptedAt?: number };
        version = String(j.version ?? '');
        acceptedAt = Number(j.acceptedAt ?? 0);
      } catch {
        /* 从没接受过 */
      }
      json(res, 200, { ok: true, required: LEGAL_VERSION, accepted: version === LEGAL_VERSION, version, acceptedAt });
      return true;
    }
    if (route === '/legal/accept' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({}))) as { version?: string };
      const dir = engine.store.runtimeDir;
      await mkdir(dir, { recursive: true });
      const at = Date.now();
      await writeFile(
        join(dir, 'legal-acceptance.json'),
        JSON.stringify({ version: LEGAL_VERSION, acceptedAt: at, claimed: String(b?.version ?? ''), ua: String(req.headers['user-agent'] ?? '').slice(0, 160) }, null, 1),
        'utf8',
      );
      await engine.store
        .audit({ at, type: 'config', scope: 'legal', detail: { action: 'accept', version: LEGAL_VERSION } })
        .catch(() => undefined);
      // 接受后清掉「停止服务」标记，看门狗恢复守护
      await rm(join(dir, LEGAL_HOLD_FILE), { force: true }).catch(() => undefined);
      legalCache.at = 0;
      json(res, 200, { ok: true, version: LEGAL_VERSION, acceptedAt: at });
      return true;
    }
    /* 不同意：写 hold 标记让看门狗别再拉起来，然后真退出进程 */
    if (route === '/legal/decline' && req.method === 'POST') {
      const dir = engine.store.runtimeDir;
      await mkdir(dir, { recursive: true });
      const at = Date.now();
      await writeFile(join(dir, LEGAL_HOLD_FILE), JSON.stringify({ at, reason: 'legal_declined' }), 'utf8').catch(() => undefined);
      await engine.store
        .audit({ at, type: 'config', scope: 'legal', detail: { action: 'decline', version: LEGAL_VERSION } })
        .catch(() => undefined);
      json(res, 200, { ok: true, exited: true });
      setTimeout(() => { try { process.exit(0); } catch { /* ignore */ } }, 350);
      return true;
    }

    /* 高峰时段当前状态（设置页摘要行 + 排障用；不改任何配置） */
    if (route === '/peak/status' && req.method === 'GET') {
      try {
        const { peakState, describePeak, untilText } = await import('./core/peak.ts');
        const values = (await engine.settings.load()).values;
        const st = peakState(values, Date.now());
        json(res, 200, {
          ok: true,
          enabled: st.enabled,
          active: st.active,
          day: st.day,
          label: st.label,
          until: st.until,
          untilText: untilText(st.until),
          errors: st.errors,
          local: st.local,
          endpoint: st.endpoint,
          skipped: st.skipped,
          describe: describePeak(values),
        });
      } catch (e) {
        json(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    /* 页面心跳：浏览器里的控制台每隔 10 秒打一次，serve 启动时据此判断"已经有页面开着"，避免重复弹标签。
       只写一个时间戳，不读 body；体积小、失败也不报错（心跳不是功能）。 */
    if (route === '/console/heartbeat') {
      try {
        const { mkdir, writeFile } = await import('node:fs/promises');
        const dir = join(engine.store.memoryRoot, 'runtime');
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'console-heartbeat.json'), JSON.stringify({ at: Date.now(), tab: url.searchParams.get('tab') ?? '' }), 'utf8');
      } catch {
        /* 心跳写失败不影响任何功能 */
      }
      json(res, 200, { ok: true });
      return true;
    }

    /* ---------------- 完整密钥读取：只在用户二次确认后由前端调用，响应不脱敏 ---------------- */
    if (route === '/secret/read' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      const key = String((b && b.key) || '');
      if (!key) { json(res, 400, { ok: false, reason: 'missing_key' }); return true; }
      if (!REDACT_KEY_RE.test(key) || REDACT_KEY_SKIP_RE.test(key)) {
        json(res, 400, { ok: false, reason: 'not_a_secret_key', message: '这个键不是密钥类，不需要走完整读取' });
        return true;
      }
      if (b && b.confirm !== true) { json(res, 403, { ok: false, reason: 'need_confirm', message: '读取完整密钥需要二次确认' }); return true; }
      const cur = await engine.settings.load();
      let value = '';
      try { value = String((cur.secrets               )[key] ?? ''); } catch { value = ''; }
      if (!value) value = String((cur.values               )[key] ?? '');
      json(res, 200, { ok: true, key, value, secret: true }, { raw: true });
      return true;
    }

    /* ---------------- 本机服务启动：ComfyUI / LM Studio（真探测：可执行文件存在 → 拉起 → 轮询端口） ---------------- */
    if (route === '/svc/start' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      const which = String((b && b.which) || '');
      if (which !== 'comfy' && which !== 'lmstudio') {
        json(res, 400, { ok: false, reason: 'bad_which', message: 'which 只能是 comfy / lmstudio' });
        return true;
      }
      const fs = await import('node:fs');
      const v = (await engine.settings.load()).values;
      const raw = String((which === 'comfy' ? v['services.comfyExe'] : v['services.lmstudioPath']) ?? '').trim();
      if (!raw) {
        // 2026-11-22：没配「启动器」不该让按钮点不动。独立安装（带 .venv）直接后台拉起内核，
        // 不需要为了唱歌/画图去装 Comfy Desktop 或手动开窗口（用户实测过这条路行不通）。
        try {
          const { ensureComfy } = await import('./core/services.ts');
          if (which === 'comfy') {
            void ensureComfy(v).catch(() => undefined);
            json(res, 200, { ok: true, starting: true, via: 'autodetect', message: '正在后台启动 ComfyUI（首次约 1 分钟），不用开窗口' });
          } else {
            json(res, 200, { ok: false, reason: 'path_missing', message: '还没配置 LM Studio 路径：设置 → 服务 → services.lmstudioPath' });
          }
        } catch {
          json(res, 200, {
            ok: false,
            reason: 'path_missing',
            message: which === 'comfy' ? '还没配置 ComfyUI 路径：设置 → 服务 → services.comfyExe 或 comfy.dir' : '还没配置 LM Studio 路径：设置 → 服务 → services.lmstudioPath',
          });
        }
        return true;
      }
      if (!fs.existsSync(raw)) {
        json(res, 200, { ok: false, reason: 'path_not_found', message: '路径不存在：' + raw });
        return true;
      }
      const port = which === 'comfy' ? 8188 : 1234;
      const tcpUp = async (p        , timeoutMs = 800)                => {
        const net = await import('node:net');
        return await new Promise((resolve) => {
          const s = net.connect({ host: '127.0.0.1', port: p });
          let done = false;
          const fin = (ok        ) => { if (done) return; done = true; try { s.destroy(); } catch { /* noop */ } resolve(ok); };
          s.setTimeout(timeoutMs);
          s.once('connect', () => fin(true));
          s.once('timeout', () => fin(false));
          s.once('error', () => fin(false));
        });
      };
      if (await tcpUp(port)) {
        json(res, 200, { ok: true, already: true, port, message: `端口 ${port} 已经在监听，服务已就绪` });
        return true;
      }
      let cmd = raw;
      let args               = [];
      let cwd = '';
      const st = fs.statSync(raw);
      if (st.isDirectory()) {
        const cands = which === 'comfy'
          ? ['run_nvidia_gpu.bat', 'run_cpu.bat', 'run_nvidia_gpu_fast_fp16_accumulation.bat']
          : ['LM Studio.exe', 'LM-Studio.exe'];
        const hit = cands.map((n) => join(raw, n)).find((p) => fs.existsSync(p)) ?? '';
        if (!hit) {
          json(res, 200, { ok: false, reason: 'launcher_not_found', message: '目录里没找到启动文件：' + raw + '（期望 ' + cands.join(' / ') + '）' });
          return true;
        }
        cmd = hit;
        cwd = raw;
      } else {
        cwd = String(raw).replace(/[\\/][^\\/]+$/, '');
      }
      const lower = cmd.toLowerCase();
      if (lower.endsWith('.py')) { args = []; }
      try {
        const { spawn: sp } = await import('node:child_process');
        const child = sp(cmd, args, { cwd: cwd || undefined, detached: true, stdio: 'ignore', windowsHide: true, shell: true });
        child.unref();
        const timeoutSec = Math.max(10, Math.min(300, Number(v['services.startTimeoutSec'] ?? 60) || 60));
        const deadline = Date.now() + timeoutSec * 1000;
        let up = false;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
          if (await tcpUp(port)) { up = true; break; }
        }
        if (!up) {
          json(res, 200, { ok: false, reason: 'start_timeout', message: `已拉起但 ${timeoutSec} 秒内端口 ${port} 还没监听：服务可能启动失败或端口不对，看服务自己的日志`, pid: child.pid, port, path: cmd });
          return true;
        }
        json(res, 200, { ok: true, pid: child.pid, port, path: cmd, message: `已启动，端口 ${port} 正在监听` });
      } catch (e) {
        json(res, 200, { ok: false, reason: 'spawn_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    /* ---------------- Provider 自检：一次性返回「配置 + 真实可达性 + 错误分类」 ---------------- */
    if (route === '/security/secret-guard' && req.method === 'GET') {
      // 只读自检：护栏在看什么、拦了几次。**不返回任何密钥值**。
      const guard = secretGuardState(engine.store.memoryRoot);
      const stats = (await import('./core/secretguard.ts')).guardStats();
      json(res, 200, {
        ok: true,
        guard,
        stats,
        note: '已知密钥按值替换；未登记的 key 按前缀形态（sk-/gsk_/AIza/hf_/ark-）兜底遮蔽；审计、记忆(L0)、调试 trace、模型输出、API 响应都过这道闸。',
      });
      return true;
    }

    if (route === '/provider/diagnose' && req.method === 'GET') {
      const { activeProvider } = await import('./core/settings.ts');
      const v = (await engine.settings.load()).values;
      const p = activeProvider(v);
      const secrets = (await engine.settings.load()).secrets;
      let apiKey = secrets['provider.apiKey'] || '';
      try {
        const map = JSON.parse(secrets['providers.keys'] ?? '{}')                          ;
        apiKey = map[p.id] || apiKey;
      } catch {
        /* ignore */
      }
      const t0 = Date.now();
      let result                         ;
      try {
        const { chat } = await import('./core/provider.ts');
        const r = await chat([{ role: 'user', content: 'ping' }], { baseUrl: p.baseUrl, model: p.model, apiKey: apiKey || undefined, timeoutMs: 30000, maxTokens: 64 }, { temperature: 0 });
        result = { ok: !r.offline, latencyMs: Date.now() - t0, attempts: r.attempts ?? 1, error: r.offline ? r.error ?? 'offline' : '' };
      } catch (e) {
        result = { ok: false, latencyMs: Date.now() - t0, attempts: 0, error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
      }
      const err = String(result.error ?? '');
      // 2026-11-21 分发适配：先认出「对面到底是哪种后端」，再决定提示什么。
      // 别人电脑上最常见的错误不是模型坏了，而是端口/模型名/软件对不上（尤其不是 LM Studio 的时候）。
      let backend: Record<string, unknown> = {};
      let beHint = '';
      try {
        const { probeBackend } = await import('./core/backend.ts');
        const be = await probeBackend(p.baseUrl, p.model);
        backend = { kind: be.kind, label: be.label, reachable: be.reachable, models: be.models.slice(0, 20), modelPresent: be.modelPresent, canUnload: be.canUnload, canLoad: be.canLoad };
        beHint = be.hint;
      } catch {
        /* 探测失败不影响诊断本身 */
      }
      const hint = beHint || (/ECONNREFUSED/i.test(err) ? '端点没监听：确认推理服务已启动并开启了本地服务器（LM Studio 默认 1234、Ollama 默认 11434）'
        : /timeout|ETIMEDOUT|abort/i.test(err) ? '超时：检查 baseUrl 是否是本机端口、模型是否在加载中（可调大 provider.timeoutMs）'
        : /ENOTFOUND|EAI_AGAIN/i.test(err) ? '域名解析失败：baseUrl 写错了'
        : /429/.test(err) ? '被限流：换 provider 或稍后再试'
        : /empty_completion/.test(err) ? '模型返回空：推理型模型在输出上限太小时只出思考不出正文，把 provider.maxTokens 调大（≥256）再试'
        : /unknown_field|readonly|below_min/.test(err) ? '配置被校验拒绝：去掉不存在的字段名再保存' : '');
      json(res, 200, { ok: result.ok, provider: { id: p.id, label: p.label, model: p.model, baseUrl: p.baseUrl, contextWindow: p.contextWindow }, backend, latencyMs: result.latencyMs, attempts: result.attempts, error: err, hint });
      return true;
    }

    /* 目标池 + 能力缺口（2026-11-23）：只读查看与人工批准，不提供「让她自己装」的入口 */
    if (route === '/self/goals' && req.method === 'GET') {
      const dir = engine.store.runtimeDir;
      let goals                                                                                                      = [];
      let requests                                                                                              = [];
      try { goals = JSON.parse(await readFile(join(dir, 'goals.json'), 'utf8'))                                                 ; } catch { goals = []; }
      try { requests = JSON.parse(await readFile(join(dir, 'capability-requests.json'), 'utf8'))                                              ; } catch { requests = []; }
      let capabilities                                                                                                   = [];
      try {
        const vals = (await engine.settings.load()).values                                                         ;
        // 真实探活（2026-11-23 修）：原来只看「设置里填了没」，结果 9880 明明在监听却报「TTS 没起来」、
        // ComfyUI 没跑却报「image 可用」。改成 TCP 直连判断（1 秒超时，不发 HTTP，避免路径/鉴权误判）。
        // ChatTTS/CosyVoice/Qwen3-TTS 是本机按需拉起的服务：空闲时 9880 没监听是正常的，
        // 不能据此判“语音不可用”，否则她（和控制台）会反复说“想装语音模块”。
        // GPT-SoVITS/远端服务才需要端口真的开着。
        const backend = String(vals['voice.backend'] ?? '').trim();
        const inlineTts = ['chattts', 'cosyvoice', 'qwen3tts'].includes(backend);
        const [comfyPortUp, ttsPortUp] = await Promise.all([
          portOpen(String(vals['comfy.url'] ?? '').trim() || 'http://127.0.0.1:8188', 8188),
          portOpen(String(vals['voice.endpoint'] ?? vals['voice.ttsBaseUrl'] ?? '').trim() || 'http://127.0.0.1:9880', 9880),
        ]);
        const ttsUp = inlineTts ? Boolean(vals['voice.enabled'] !== false) : ttsPortUp;
        // ComfyUI 同样会空闲回收：装了、开了自动拉起，就不算“没有出图后端”。
        // 否则控制台/她会把“现在没跑”误读成“缺能力”，又去提安装。
        const comfyConfigured = vals['comfy.enabled'] === true && Boolean(
          String(vals['comfy.url'] ?? '').trim() || String(vals['comfy.dir'] ?? '').trim() || String(vals['services.comfyExe'] ?? '').trim(),
        );
        const comfyUp = comfyPortUp || (comfyConfigured && vals['comfy.autoStart'] !== false);
        capabilities = probeCapabilities(vals                                                     , { comfyUp, ttsUp })                                             ;
        // 能用的能力不该再挂着「卡在哪」的文案（前端/她自己读到会误判成做不到）
        capabilities = (capabilities as Array<Record<string, unknown>>).map((c) => (c.ok ? { ...c, blocked: '' } : c)) as never;
      } catch { capabilities = []; }
      json(res, 200, {
        ok: true,
        goals: Array.isArray(goals) ? goals : [],
        requests: Array.isArray(requests) ? requests : [],
        capabilities,
      });
      return true;
    }
    /* 她自己的「挂心事」——和待办一个性质，但都是她自己的事：
       谁没回她、什么让她憋着、什么拖着没办完。出现在对话/表达里当由头，也能在这里手动增删。 */
    if (route === '/pending' && req.method === 'GET') {
      const { listPending } = await import('./core/pending.ts');
      const items = listPending(engine.store.runtimeDir, { withinDays: 30, limit: 40 });
      json(res, 200, { ok: true, items });
      return true;
    }
    if (route === '/pending/add' && req.method === 'POST') {
      const b = (await readBody(req)) as { text?: string; kind?: string };
      const text = String(b?.text ?? '').trim();
      if (!text) { json(res, 400, { ok: false, error: 'text_required' }); return true; }
      const { recordPending, listPending } = await import('./core/pending.ts');
      const kind = b?.kind === 'social' || b?.kind === 'task' || b?.kind === 'mood' ? b.kind : 'mood';
      const added = recordPending(engine.store.runtimeDir, text);
      // 规则抽取没命中（比如用户只写「记得问问他」）也照样收下，kind 用传进来的
      if (!added) {
        const { createHash } = await import('node:crypto');
        const f = join(engine.store.runtimeDir, 'pending.json');
        let items: Array<Record<string, unknown>> = [];
        try { items = JSON.parse(await readFile(f, 'utf8')); } catch { items = []; }
        const id = 'pd-' + createHash('sha1').update(text + '|' + Date.now()).digest('hex').slice(0, 12);
        items.unshift({ id, at: Date.now(), text, kind, touched: Date.now(), hits: 0 });
        await writeFile(f, JSON.stringify(items.slice(0, 40)), 'utf8');
      }
      json(res, 200, { ok: true, items: listPending(engine.store.runtimeDir, { withinDays: 30, limit: 40 }) });
      return true;
    }
    if (route === '/pending/resolve' && req.method === 'POST') {
      const b = (await readBody(req)) as { id?: string };
      const id = String(b?.id ?? '').trim();
      if (!id) { json(res, 400, { ok: false, error: 'id_required' }); return true; }
      const { clearPending, listPending } = await import('./core/pending.ts');
      const removed = clearPending(engine.store.runtimeDir, id);
      json(res, 200, { ok: removed > 0, removed, items: listPending(engine.store.runtimeDir, { withinDays: 30, limit: 40 }) });
      return true;
    }
    if (route === '/pending/clear' && req.method === 'POST') {
      const { clearPending } = await import('./core/pending.ts');
      const removed = clearPending(engine.store.runtimeDir);
      json(res, 200, { ok: true, removed });
      return true;
    }
    if (route === '/self/goals/resolve' && req.method === 'POST') {
      const body = (await readBody(req))                                   ;
      const id = String(body?.id ?? '').trim();
      const act = String(body?.action ?? '').trim();
      if (!id || (act !== 'done' && act !== 'dismissed')) {
        json(res, 400, { ok: false, error: 'bad_request' });
        return true;
      }
      const dir = engine.store.runtimeDir;
      let requests                                                                                              = [];
      try { requests = JSON.parse(await readFile(join(dir, 'capability-requests.json'), 'utf8'))                                              ; } catch { requests = []; }
      let goals                                                                                                      = [];
      try { goals = JSON.parse(await readFile(join(dir, 'goals.json'), 'utf8'))                                                 ; } catch { goals = []; }
      const arr = Array.isArray(requests) ? requests                                       : [];
      const hit = arr.find((x) => String(x?.id ?? '') === id);
      if (!hit) {
        json(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      hit.status = act;
      hit.note = String(body?.note ?? '').slice(0, 120);
      await writeFile(join(dir, 'capability-requests.json'), JSON.stringify(arr.slice(-80), null, 2), 'utf8');
      // 批准=能力已补上：把关联目标标成 done，避免它一直在办
      if (act === 'done' && Array.isArray(goals)) {
        const g = goals.find((x) => String(x?.id ?? '') === String(hit.goalId ?? ''));
        if (g && (g.status === 'open' || g.status === 'doing')) {
          g.status = 'done';
          g.note = '装好了';
          g.touchedAt = Date.now();
          await writeFile(join(dir, 'goals.json'), JSON.stringify(goals, null, 2), 'utf8');
        }
      }
      json(res, 200, { ok: true, id, status: act });
      return true;
    }

    /* 手动「想一次」：不跑空闲决策也能触发自省，方便验收与调提示词 */
    if (route === '/self/plan/run' && req.method === 'POST') {
      const st = await engine.snapshot().catch(() => null                              );
      const drives = (st?.drive ?? {}) as Record<string, number>;
      const name = String((st?.kernel?.name ?? '') || '');
      const r = await engine.selfPlan({ drives, mood: '手动触发一次自省', name, now: Date.now(), manual: true });
      json(res, 200, { ok: true, result: r });
      return true;
    }

    if (route === '/settings' && req.method === 'GET') {
      const view = await engine.settings.view();
      // 2026-11-20 修复：设置页与首页同源。creator.* 的真值只在 runtime/creator.json，
      // settings.json 里恒为空串（启动迁移会清掉这些键）。这里把文件里的值叠回视图，
      // 否则设置页永远显示「未填写」，而底层判定读的是另一个文件 —— 真机事故的根因。
      try {
        const { withCreatorFile } = await import('./core/creator.ts');
        const merged = withCreatorFile(engine, (await engine.settings.load()).values);
        for (const g of view.groups) {
          for (const f of g.fields) {
            if (String(f.key).startsWith('creator.') && merged[f.key] !== undefined) f.value = merged[f.key];
          }
        }
      } catch {
        /* creator 模块不可用 → 退回 settings 原值，不阻断设置页 */
      }
      // 2026-11-21：概览里显示的是旧键 proactive.quietHours（单段、且默认值已经不再生效），
      // 用户改了多段静默 quiet.hours 之后概览还写 22:00-06:00 —— 看着像没保存。
      // 统一由 quiet.ts 给出人话（多段/跨天/回退来源都会说清楚）。
      let quietText = '';
      try {
        const { describeQuiet } = await import('./core/quiet.ts');
        quietText = describeQuiet((await engine.settings.load()).values);
      } catch {
        /* quiet 模块不可用 → 前端退回旧键 */
      }
      json(res, 200, { ...view, quietText });
      return true;
    }

    if (route === '/settings' && (req.method === 'PATCH' || req.method === 'POST')) {
      const body = (await readBody(req))                                                                             ;
      const patch = body.patch ?? {};
      // 0) creator.* 单一数据源（2026-11-20 修复）：身份只能落 runtime/creator.json。
      //    settings.json 会被导出/备份/贴给别人排障，带身份就是泄露；启动迁移也会把这些键清空。
      //    旧客户端若仍按「设置表单」提交 creator.platform3.uid 这类键，这里转存到 creator.json
      //    并把它们从 settings patch 里摘掉（settings 里保持空串）。
      const creatorPatch                                                                                        = {};
      for (const key of Object.keys(patch)) {
        const m = /^creator\.([a-z0-9_]{2,24})\.(uid|name)$/.exec(key);
        if (!m) continue;
        const plat = m[1];
        const field = m[2]                                  ;
        creatorPatch[plat] = creatorPatch[plat] ?? {};
        creatorPatch[plat][field] = String(patch[key] ?? '').trim();
        delete patch[key];
      }
      // 1) 静默时段格式校验：非法直接 400，前端红字提示（不写进设置）
      if (Object.prototype.hasOwnProperty.call(patch, 'quiet.hours')) {
        try {
          const { parseQuietRanges } = await import('./core/quiet.ts');
          const parsed = parseQuietRanges(patch['quiet.hours']);
          if (parsed.errors.length) {
            json(res, 400, { ok: false, error: 'bad_quiet_hours', message: parsed.errors.join('；'), errors: parsed.errors });
            return true;
          }
        } catch {
          /* quiet 模块不可用时不阻断（兼容旧构建） */
        }
      }
      // 2) 「工作日/周末静默时段」与 quiet.hours 同样校验格式：非法直接 400，
      //    避免用户写了坏值落盘后又被静默悄悄关掉（这种"看着开了其实没开"最坑）。
      for (const k of ['quiet.weekdayHours', 'quiet.weekendHours']) {
        if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
        try {
          const raw = patch[k];
          const isEmpty = raw === undefined || raw === null || String(raw).trim() === '';
          if (isEmpty) continue;
          const { parseQuietRanges } = await import('./core/quiet.ts');
          const parsed = parseQuietRanges(raw);
          if (parsed.errors.length) {
            json(res, 400, { ok: false, error: 'bad_quiet_hours', message: `${k}：${parsed.errors.join('；')}`, errors: parsed.errors, field: k });
            return true;
          }
        } catch {
          /* quiet 模块不可用时不阻断（兼容旧构建） */
        }
      }
      const safetyKeys = Object.keys(patch).filter((k) => k.startsWith('safety.'));
      if (safetyKeys.length && body.confirm !== true) {
        json(res, 400, { ok: false, error: 'needs_confirm', message: '修改内容安全阈值需要二次确认', fields: safetyKeys });
        return true;
      }
      const before = (await engine.settings.load()).values;
      const r = await engine.settings.patch(patch, body.revision);
      if (r.ok) {
        // 密钥改了 → 护栏缓存立刻重建，否则新 key 在最长 60 秒内不算"已知密钥"，拦不住
        try {
          if (Object.keys(patch).some((k) => /apikey|api_key|token|secret|password|cookie|providers\.keys/i.test(k))) {
            refreshSecrets(engine.store.memoryRoot);
          }
        } catch {
          /* 刷新失败不影响保存 */
        }
        // 换了模型服务地址/模型名 → 后端探测缓存失效，诊断与排他立刻按新配置执行（不必等 45 秒）
        try {
          if (Object.keys(patch).some((k) => /^provider\.(baseUrl|model|active|providers)/i.test(k)) || Object.keys(patch).some((k) => k.startsWith('providers.'))) {
            const { invalidateBackendProbe } = await import('./core/backend.ts');
            invalidateBackendProbe();
          }
        } catch {
          /* 清缓存失败不影响保存 */
        }
        try {
          const { auditConfigChanges } = await import('./core/cfgio.ts');
          await auditConfigChanges(engine, before, { ...before, ...patch }, safetyKeys.length ? 'settings:confirmed' : 'settings');
        } catch {
          await engine.store.audit({
            at: Date.now(),
            type: 'config',
            scope: 'settings',
            detail: { fields: Object.keys(patch), revision: r.revision },
          });
        }
      }
      if (!r.ok) {
        await engine.store
          .audit({ at: Date.now(), type: 'config', scope: 'settings', detail: { action: 'settings-rejected', error: r.error, fields: Object.keys(patch) } })
          .catch(() => undefined);
      }
      if (r.ok && Object.keys(creatorPatch).length) {
        try {
          const { saveCreator } = await import('./core/creator.ts');
          const saved = await saveCreator(engine, creatorPatch);
          if (!saved.ok) {
            json(res, 500, { ok: false, error: 'creator_save_failed', message: saved.error });
            return true;
          }
          await engine.store
            .audit({ at: Date.now(), type: 'config', scope: 'creator', detail: { action: 'settings-patch', platforms: Object.keys(creatorPatch) } })
            .catch(() => undefined);
        } catch (e) {
          json(res, 500, { ok: false, error: 'creator_module_missing', message: e instanceof Error ? e.message : String(e) });
          return true;
        }
      }
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    // 配置导出 / 导入（导出脱敏、导入只认已知 key 且类型校验、写审计）
    if (route === '/settings/export' && req.method === 'GET') {
      const { exportSettings } = await import('./core/cfgio.ts');
      const cur = await engine.settings.load();
      const out = exportSettings(cur.values);
      json(res, 200, { ok: true, count: out.count, json: out.json });
      return true;
    }

    if (route === '/settings/import' && req.method === 'POST') {
      const body = (await readBody(req))                                       ;
      const { importSettings } = await import('./core/cfgio.ts');
      const r = await importSettings(engine, String(body.json ?? ''), { dryRun: body.dryRun === true });
      json(res, 200, r);
      return true;
    }

    if (route === '/schema') {
      json(res, 200, {
        groups: GROUPS,
        fields: FIELDS.map((f) => ({ ...f, default: f.type === 'secret' ? undefined : f.default })),
        kernelFields: KERNEL_FIELDS,
        safetyInvariants: SAFETY_INVARIANTS,
      });
      return true;
    }

    if (route === '/state') {
      json(res, 200, await engine.snapshot());
      return true;
    }

    // 创建者绑定：列出最近私信过她的人（真实 uid + 昵称 + 最后一句话），由人点选，
    // 避免再出现「平台给的 senderUid 是会话 id → 主人被当成陌生人」的老问题。
    if (route === '/creator/candidates' && req.method === 'GET') {
      const { listPlatform1Peers } = await import('./core/creatorbind.ts');
      const creator = await import('./core/creator.ts');
      const info = await creator.loadCreator(engine);
      const peers = await listPlatform1Peers(engine).catch(() => []);
      json(res, 200, { ok: true, platform: 'platform1', current: info.platform1 ?? {}, peers });
      return true;
    }

    if (route === '/creator/bind' && req.method === 'POST') {
      const body = (await readBody(req))
                       ;
      const { bindPlatform1Creator } = await import('./core/creatorbind.ts');
      const r = await bindPlatform1Creator(engine, String(body.platform ?? 'platform1'), String(body.uid ?? ''), String(body.name ?? ''));
      json(res, r.ok ? 200 : 400, r);
      return true;
    }

    // 没认出来的私信：列成「待确认」，由人点「这是创建者 / 不是他」，绝不静默放过
    if (route === '/creator/pending' && req.method === 'GET') {
      const { listPendingPeers } = await import('./core/creatorbind.ts');
      json(res, 200, { ok: true, pending: listPendingPeers(engine) });
      return true;
    }

    if (route === '/creator/dismiss' && req.method === 'POST') {
      const body = (await readBody(req))
                       ;
      const { dismissPendingPeer } = await import('./core/creatorbind.ts');
      dismissPendingPeer(engine, String(body.uid ?? ''));
      json(res, 200, { ok: true });
      return true;
    }

    if (route === '/chat' && req.method === 'POST') {
      const body = (await readBody(req))     
                      
                            
                          
                          
                          
                            
       ;
      const text = String(body.text ?? '').trim();
      if (!text) {
        json(res, 400, { error: 'empty_text' });
        return true;
      }
      const rawScope = (body.scope_type                                                         ) ?? 'owner';
      // 评论区统一落 comment_temp 临时作用域（48h）：只生成回复，不写长期记忆/不归档
      const scope_type = rawScope === 'comment' ? 'comment_temp' : rawScope;
      const ephemeral = scope_type === 'comment_temp';
      const result = await engine.enqueueInbound({
        text,
        scope_type,
        scope_id: body.scope_id ?? 'main',
        isOwner: body.isOwner ?? scope_type === 'owner',
        platform: body.platform,
        subject_id: body.subject_id,
        ephemeral,
      });
      if (ephemeral) {
        await engine.store
          .addCommentTemp({
            kind: 'comment_message',
            at: Date.now(),
            platform: String(body.platform ?? 'console'),
            chat_id: String(body.scope_id ?? 'main'),
            uid: String(body.subject_id ?? 'unknown'),
            text: text.slice(0, 500),
            ttl_hours: 48,
          })
          .catch(() => undefined);
      }

      try {
        const r = result                                  ;
        await appendTrace(engine.store.runtimeDir, {
          at: Date.now(),
          query: String((body                     ).text ?? '').slice(0, 120),
          gate: { storage: r.gate?.storage, categories: r.gate?.categories ?? [], notice: r.gate?.notice ?? null },
          redacted: String(r.gate?.redacted ?? '').slice(0, 200),
          written: r.memory?.ids ?? [],
          writtenCount: r.memory?.written ?? 0,
          retrieval: { gate: r.retrieval?.gate, picked: r.retrieval?.picked, confidence: r.retrieval?.confidence, trace: r.retrieval?.trace },
          prompt: { estTokens: r.prompt?.estTokens ?? 0, system: String(r.prompt?.system ?? '').slice(0, 1500), memory: String(r.prompt?.memoryBlock ?? '').slice(0, 800) },
          reply: String(r.reply ?? '').slice(0, 300),
        });
      } catch { /* 不影响对话 */ }
      json(res, 200, {
        reply: result.reply,
        offline: result.offline,
        gate: result.gate,
        retrieval: result.retrieval,
        memory: result.memory,
        budget: { estTokens: result.prompt.estTokens, limit: result.prompt.budget, trimmed: result.prompt.trimmed, track: result.prompt.track, sections: result.prompt.sections },
        state: { emotion: result.state.emotion, drive: result.state.drive, fatigue: result.state.fatigue },
        errors: result.errors,
        latencyMs: result.latencyMs,
        // 逐句情绪分段：前端拿到后调 /api/voice/speak 播放（voice-envelope 由 pipeline 产出）
        voiceSegments: (result.voice?.segments ?? []).map((s) => ({ emotion: s.emotion, text: s.text })),
        voiceEnabled: result.voice?.enabled ?? false,
      });
      return true;
    }

    if (route === '/song' && req.method === 'POST') {
      const body = (await readBody(req)) as Record<string, unknown>;
      const lyrics = String(body['lyrics'] ?? '').trim();
      if (!lyrics) {
        json(res, 400, { error: 'empty_lyrics' });
        return true;
      }
      const { composeSong, sendSong } = await import('./core/song.ts');
      const r = await composeSong(engine, {
        lyrics,
        style: body['style'] ? String(body['style']) : undefined,
        title: body['title'] ? String(body['title']) : undefined,
        durationSec: body['durationSec'] != null ? Number(body['durationSec']) : undefined,
        bpm: body['bpm'] != null ? Number(body['bpm']) : undefined,
        language: body['language'] ? String(body['language']) : undefined,
        keyscale: body['keyscale'] ? String(body['keyscale']) : undefined,
        seed: body['seed'] != null ? Number(body['seed']) : undefined,
      });
      let sent: { ok: boolean; via?: string; error?: string } | undefined;
      if (r.ok && r.file && body['send'] !== false) {
        try { sent = await sendSong(engine, r.file); } catch (e) { sent = { ok: false, error: String((e as Error)?.message ?? e).slice(0, 160) }; }
      }
      json(res, r.ok ? 200 : 500, { ...r, sent });
      return true;
    }

    if (route === '/song/auto' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const text = String(body['text'] ?? '').trim();
      if (!text) {
        json(res, 400, { error: 'empty_text' });
        return true;
      }
      const { autoSing } = await import('./core/song.ts');
      const r = await autoSing(engine, {
        seed: text,
        durationSec: body['durationSec'] != null ? Number(body['durationSec']) : 30,
        deliver: {
          platform: String(body['platform'] ?? 'platform1'),
          scope_type: body['scope_type'] != null ? String(body['scope_type']) : undefined,
          scope_id: body['scope_id'] != null ? String(body['scope_id']) : undefined,
          requester: body['requester'] != null ? String(body['requester']) : undefined,
          requester_name: body['requester_name'] != null ? String(body['requester_name']) : undefined,
          group_name: body['group_name'] != null ? String(body['group_name']) : undefined,
          conversationId: body['conversationId'] != null ? String(body['conversationId']) : undefined,
          conversationShortId: body['conversationShortId'] != null ? String(body['conversationShortId']) : undefined,
        },
      });
      json(res, 200, r);
      return true;
    }

    if (route === '/persona/kernel' && req.method === 'POST') {
      const body = (await readBody(req))                                                           ;
      if (!body.confirm) {
        json(res, 428, { error: 'confirm_required', hint: 'Kernel 修改需要二次确认' });
        return true;
      }
      const prev = await engine.persona.load();
      const vr = validateKernel(body.kernel ?? {}, prev.version);
      if (!vr.ok) {
        json(res, 400, { error: 'invalid', details: vr.errors });
        return true;
      }
      await engine.persona.save(vr.clean);
      await engine.store.audit({
        at: Date.now(),
        type: 'evolve',
        scope: 'persona',
        detail: { kernelVersion: vr.clean.version, fields: Object.keys(body.kernel ?? {}) },
      });
      json(res, 200, { ok: true, version: vr.clean.version });
      return true;
    }

    if (route === '/persona/proposals' && req.method === 'GET') {
      json(res, 200, await engine.persona.proposals());
      return true;
    }

    if (route === '/persona/propose' && req.method === 'POST') {
      const body = (await readBody(req))                                                                            ;
      json(
        res,
        200,
        await engine.persona.propose({
          patch: body.patch ?? {},
          reason: String(body.reason ?? ''),
          evidence: body.evidence ?? [],
        }),
      );
      return true;
    }

    if (route === '/memory/forget' && req.method === 'POST') {
      const body = (await readBody(req))                                                                         ;
      if (!body.id) {
        json(res, 400, { error: 'missing_id' });
        return true;
      }
      if (body.hard) {
        if (!body.isOwner || !body.confirm) {
          json(res, 403, { error: 'hard_delete_requires_owner_and_confirm' });
          return true;
        }
        json(res, 200, { ok: await engine.store.hardForget(body.id), mode: 'hard' });
        return true;
      }
      json(res, 200, { ok: await engine.store.softForget(body.id), mode: 'soft' });
      return true;
    }

    if (route === '/audit') {
      const limit = Number(url.searchParams.get('limit') ?? 100);
      json(res, 200, await engine.store.readAudit(Math.min(500, Math.max(1, limit))));
      return true;
    }

    if (route === '/privacy/rules' && req.method === 'GET') {
      const { ruleTable, ruleVersion } = await import('./core/privacy.ts');
      const rows = ruleTable();
      const byCat = new Map                                          ();
      for (const r of rows) {
        const cur = byCat.get(r.category) ?? { label: r.label, rules: 0 };
        cur.rules++;
        byCat.set(r.category, cur);
      }
      json(res, 200, {
        ok: true,
        ruleVersion: ruleVersion(),
        failClosed: true,
        total: rows.length,
        categories: [...byCat.entries()].map(([category, v]) => ({ category, ...v })),
        rules: rows,
      });
      return true;
    }

    if (route === '/perception' && req.method === 'GET') {
      json(res, 200, { ok: true, cards: await engine.perceptionCards() });
      return true;
    }

    if (route === '/persona/adaptive' && req.method === 'GET') {
      const current = await engine.store.loadAdaptive();
      json(res, 200, { ok: true, current, versions: await engine.adaptiveVersionList() });
      return true;
    }

    // 每个人格的形象参考图：前端把图片转成 dataURL 传上来，落盘到 <memoryRoot>/runtime/avatars/<presetId>.<ext>
    if (route === '/persona/avatar' && (req.method === 'POST' || req.method === 'GET')) {
      if (req.method === 'GET') {
        const pid = String(url.searchParams.get('presetId') ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
        const v0 = (await engine.settings.load()).values;
        const av = v0['persona.avatars'];
        const map0 = av && typeof av === 'object' ? (av as Record<string, unknown>) : {};
        const p = pid ? String(map0[pid] ?? '').trim() : '';
        if (!p) {
          json(res, 404, { ok: false, error: 'no_avatar' });
          return true;
        }
        try {
          const buf = await readFile(p);
          const lower = p.toLowerCase();
          const mime = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg' : lower.endsWith('.webp') ? 'image/webp' : 'image/png';
          res.writeHead(200, { 'content-type': mime, 'content-length': String(buf.length), 'cache-control': 'no-store' });
          res.end(buf);
        } catch {
          json(res, 404, { ok: false, error: 'file_read_failed' });
        }
        return true;
      }
      const b = (await readBody(req, 12 * 1024 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const presetId = String(b.presetId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
      const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl ?? ''));
      if (!presetId || !m) {
        json(res, 400, { ok: false, error: 'bad_input', message: '需要一个 presetId 和 png/jpg/webp 图片' });
        return true;
      }
      try {
        const dir = join(engine.store.memoryRoot, 'runtime', 'avatars');
        await mkdir(dir, { recursive: true });
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
        const file = join(dir, `${presetId}.${ext}`);
        const buf = Buffer.from(m[2], 'base64');
        await writeFile(file, buf);
        const v = (await engine.settings.load()).values;
        const avatars = { ...(v['persona.avatars'] && typeof v['persona.avatars'] === 'object' ? (v['persona.avatars'] as Record<string, unknown>) : {}) };
        avatars[presetId] = file;
        await engine.settings.patch({ 'persona.avatars': avatars });
        json(res, 200, { ok: true, presetId, path: file, bytes: buf.length });
      } catch (e) {
        json(res, 500, { ok: false, error: 'avatar_write_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/persona/presets/create' && req.method === 'POST') {
      // 表单创建自定义人格（控制台「➕ 创建新人格」提交到这里）：落用户级预设并启用
      const body = (await readBody(req))                           ;
      try {
        const { createUserPreset } = await import('./core/persona-presets.ts');
        const r = await createUserPreset(engine, body         );
        await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'create-preset', id: r.id, ok: r.ok } });
        json(res, r.ok ? 200 : 400, r);
      } catch (e) {
        json(res, 500, { ok: false, error: 'create_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
    if (route === '/creator' && req.method === 'GET') {
      try {
        const { loadCreator } = await import('./core/creator.ts');
        const info = await loadCreator(engine);
        json(res, 200, { ok: true, info });
      } catch {
        json(res, 200, { ok: false, error: 'creator_module_missing', info: {} });
      }
      return true;
    }

    if (route === '/creator' && req.method === 'POST') {
      const body = (await readBody(req))                                       ;
      try {
        const { saveCreator } = await import('./core/creator.ts');
        const r = await saveCreator(engine, (body.patch ?? {})         );
        await engine.store.audit({ at: Date.now(), type: 'config', scope: 'creator', detail: { action: 'save', ok: r.ok } });
        json(res, 200, r);
      } catch (e) {
        json(res, 500, { ok: false, error: 'creator_save_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    // 模型三模板：本地 / 在线 API / DSH 内部网关
    if (route === '/model/presets' && req.method === 'GET') {
      try {
        const { modelPresets, detectLocalModels } = await import('./core/providers.ts');
        const v = (await engine.settings.load()).values;
        const presets = typeof modelPresets === 'function' ? modelPresets(engine, v) : [];
        const local = typeof detectLocalModels === 'function' ? await detectLocalModels(engine, v).catch(() => null) : null;
        json(res, 200, { ok: true, presets, local });
      } catch (e) {
        json(res, 200, { ok: false, error: 'presets_unavailable', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/model/apply-preset' && req.method === 'POST') {
      const body = (await readBody(req))                                                                      ;
      try {
        const { presetPatch } = await import('./core/providers.ts');
        const patch = presetPatch((body.id ?? 'local')         , { baseUrl: body.baseUrl, model: body.model, apiKey: body.apiKey });
        const r = await engine.settings.patch(patch, undefined);
        await engine.store.audit({ at: Date.now(), type: 'config', scope: 'model', detail: { action: 'apply-preset', preset: body.id, ok: r.ok } });
        json(res, 200, { ...r, patchKeys: Object.keys(patch) });
      } catch (e) {
        json(res, 500, { ok: false, error: 'apply_preset_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    // 图库净化：preview 只算不删；execute 才真删
    if (route === '/gallery/purge' && (req.method === 'POST' || req.method === 'GET')) {
      const qs = url.searchParams;
      const mode = req.method === 'GET' ? 'preview' : String(qs.get('mode') ?? 'preview');
      try {
        const { purgePreview, enforceGalleryCap } = await import('./core/gallery.ts');
        if (mode === 'execute') {
          const v = (await engine.settings.load()).values;
          const r = await enforceGalleryCap(engine, { values: v, now: Date.now() });
          json(res, 200, r);
        } else {
          const v = (await engine.settings.load()).values;
          const r = await (purgePreview                                                )(engine, { values: v, now: Date.now() });
          json(res, 200, { ok: true, preview: r });
        }
      } catch (e) {
        json(res, 200, { ok: false, error: 'purge_unavailable', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/persona/rollback' && req.method === 'POST') {
      const body = (await readBody(req))                                           ;
      if (!body.confirm) {
        json(res, 428, { ok: false, error: 'confirm_required', hint: '回滚人格可调维度需要二次确认' });
        return true;
      }
      const r = await engine.rollbackAdaptive(Number(body.version ?? 0));
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'rollback', version: body.version, ok: r.ok } });
      json(res, 200, r);
      return true;
    }

    if (route === '/emotion/history' && req.method === 'GET') {
      const hours = Math.min(168, Math.max(1, Number(url.searchParams.get('hours') ?? 24)));
      json(res, 200, { ok: true, hours, rows: await engine.emotionHistory(Date.now() - hours * 3600_000) });
      return true;
    }

    if (route === '/providers' && req.method === 'GET') {
      const cfg = await engine.settings.load();
      const { activeProvider, watermarkFor, trackFor } = await import('./core/settings.ts');
      const active = activeProvider(cfg.values);
      const keys = (() => {
        try {
          return Object.keys(JSON.parse(cfg.secrets['providers.keys'] ?? '{}')                          );
        } catch {
          return [];
        }
      })();
      json(res, 200, {
        ok: true,
        active: active.id,
        list: Array.isArray(cfg.values['providers.list']) ? cfg.values['providers.list'] : [],
        resolved: active,
        keysSet: keys,
        derived: {
          watermark: watermarkFor(active.contextWindow),
          track: trackFor(active.baseUrl),
          contextWindow: active.contextWindow,
        },
      });
      return true;
    }

    // 拉取 OpenAI 兼容 /models：只填 BaseURL+Key，服务端请求（避免浏览器 CORS/密钥暴露）
    if (route === '/providers/models' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({})))                                                              ;
      const base = String(body.baseUrl ?? '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//.test(base)) {
        json(res, 200, { ok: false, error: 'bad_base_url', message: 'API 地址必须以 http:// 或 https:// 开头' });
        return true;
      }
      const cfg = await engine.settings.load();
      let key = String(body.apiKey ?? '').trim();
      if (!key) {
        try {
          const map = JSON.parse(cfg.secrets['providers.keys'] ?? '{}')                          ;
          key = map[String(body.providerId ?? '')] || cfg.secrets['provider.apiKey'] || '';
        } catch {
          key = cfg.secrets['provider.apiKey'] || '';
        }
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15000);
      const t0 = Date.now();
      try {
        const r = await fetch(base + '/models', {
          headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          signal: ac.signal,
        });
        clearTimeout(timer);
        const text = await r.text();
        if (r.status === 401 || r.status === 403) {
          json(res, 200, { ok: false, code: 401, error: 'unauthorized', message: '密钥无效或没有权限（401）', raw: text.slice(0, 300) });
          return true;
        }
        let j          = null;
        try {
          j = JSON.parse(text);
        } catch {
          j = null;
        }
        const arr = Array.isArray((j                      )?.data)
          ? ((j                                            ).data)
          : Array.isArray(j)
            ? (j                                  )
            : [];
        const models = arr
          .map((x) => String(x.id ?? x.name ?? x.model ?? '').trim())
          .filter(Boolean)
          .slice(0, 200);
        if (!r.ok) {
          json(res, 200, { ok: false, code: r.status, error: `http_${r.status}`, message: `接口返回 ${r.status}`, raw: text.slice(0, 300) });
          return true;
        }
        json(res, 200, { ok: true, models, count: models.length, elapsedMs: Date.now() - t0 });
        return true;
      } catch (e) {
        clearTimeout(timer);
        const msg = e instanceof Error ? e.message : String(e);
        const timeout = /abort|timeout/i.test(msg);
        json(res, 200, {
          ok: false,
          code: timeout ? 'timeout' : 'network',
          error: timeout ? 'timeout' : 'network_error',
          message: timeout ? '连接超时：检查地址/网络/模型服务是否启动' : `连不上这个地址：${msg}`,
        });
        return true;
      }
    }

    if (route === '/providers/save' && req.method === 'POST') {
      const body = (await readBody(req))                                                                                             ;
      const { watermarkFor, activeProvider } = await import('./core/settings.ts');
      const cur = await engine.settings.load();
      let keyMap                         = {};
      try {
        keyMap = JSON.parse(cur.secrets['providers.keys'] ?? '{}')                          ;
      } catch {
        keyMap = {};
      }
      for (const [id, k] of Object.entries(body.keys ?? {})) {
        if (String(k ?? '').trim()) keyMap[id] = String(k).trim();
      }
      const list = Array.isArray(body.list) ? body.list : [];
      const activeId = String(body.active ?? '');
      const patch                          = {
        'providers.list': list,
        'providers.active': activeId,
        'providers.keys': JSON.stringify(keyMap),
      };
      // 切换 provider 后：折叠水位线按新上下文窗口重算
      const meta = activeProvider({ ...cur.values, 'providers.list': list, 'providers.active': activeId });
      patch['memory.foldWatermark'] = watermarkFor(meta.contextWindow);
      const r = await engine.settings.patch(patch, Number(body.revision ?? cur.revision));
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'providers', detail: { action: 'save', active: activeId, count: list.length, watermark: patch['memory.foldWatermark'] } });
      json(res, r.ok ? 200 : 409, { ...r, active: activeId, watermark: patch['memory.foldWatermark'] });
      return true;
    }

    if (route === '/persona/proposals/decide' && req.method === 'POST') {
      const body = (await readBody(req))                                                                             ;
      if (!body.id || !body.action) {
        json(res, 400, { ok: false, error: 'missing_fields' });
        return true;
      }
      const r = await engine.persona.decide(body.id, body.action, body.reason);
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persona', detail: { action: 'proposal-' + body.action, id: body.id, ok: r.ok, version: r.version } });
      json(res, 200, r);
      return true;
    }

    if (route === '/provider/probe' && req.method === 'POST') {
      const cfg = await engine.settings.load();
      const { activeProvider } = await import('./core/settings.ts');
      const act = activeProvider(cfg.values);
      let apiKey = cfg.secrets['provider.apiKey'];
      if (act.id !== 'default') {
        try {
          const map = JSON.parse(cfg.secrets['providers.keys'] ?? '{}')                          ;
          apiKey = map[act.id] || apiKey;
        } catch {
          /* 用默认 key */
        }
      }
      const r = await probe({
        baseUrl: act.baseUrl,
        model: act.model,
        apiKey,
        timeoutMs: Number(cfg.values['provider.timeoutMs'] ?? 30000),
        maxTokens: 16,
      });
      json(res, 200, { ...r, provider: act.id, label: act.label, model: act.model });
      return true;
    }

    if (route === '/rebuild' && req.method === 'POST') {
      json(res, 200, await engine.store.rebuildFromArchive());
      return true;
    }

    /* ---------------- 会话 ---------------- */

    if (route === '/sessions' && req.method === 'GET') {
      json(res, 200, { sessions: await engine.listSessions() });
      return true;
    }

    if (route === '/sessions' && req.method === 'DELETE') {
      const id = url.searchParams.get('id') ?? '';
      const source = (url.searchParams.get('source')                                         ) ?? 'api';
      if (!id) {
        json(res, 400, { error: 'missing_id' });
        return true;
      }
      const r = await engine.backups.deleteSession(id, { source });
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    if (route === '/toggles' && req.method === 'GET') {
      const [toggles, sessions] = await Promise.all([engine.sessionToggles(), engine.listSessions()]);
      const v = (await engine.settings.load()).values;
      json(res, 200, {
        session: toggles,
        app: {
          platform3: Boolean(v['proactive.app.platform3']),
          platform4: Boolean(v['proactive.app.platform4']),
          platform1: Boolean(v['proactive.app.platform1']),
          platform2: Boolean(v['proactive.app.platform2']),
        },
        type: {
          dm: Boolean(v['proactive.type.dm']),
          groupSpeak: Boolean(v['proactive.type.groupSpeak']),
          mentionReply: Boolean(v['proactive.type.mentionReply']),
          comment: Boolean(v['proactive.type.comment']),
        },
        sessions: sessions.map((s) => ({ id: s.id, title: s.title, platform: s.platform ?? 'console', deleted: !!s.deleted_at })),
      });
      return true;
    }

    if (route === '/toggles' && req.method === 'POST') {
      const body = (await readBody(req))                                             ;
      if (!body.sessionId) {
        json(res, 400, { error: 'missing_sessionId' });
        return true;
      }
      json(res, 200, await engine.setSessionToggle(body.sessionId, !!body.enabled));
      return true;
    }

    if (route === '/proactive/can' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const platform = url.searchParams.get('platform') ?? 'platform3';
      const type = url.searchParams.get('type') ?? 'dm';
      json(res, 200, await engine.canProactive(sessionId, platform, type));
      return true;
    }

    // 模块二：外部记忆导入（原始文件永久存档 + 提炼 L1/L2 + 可选人格卡）
    if (route === '/memory/import/template' && req.method === 'GET') {
      const { PERSONA_CARD_PROMPT } = await import('./core/memimport.ts');
      json(res, 200, { ok: true, template: PERSONA_CARD_PROMPT });
      return true;
    }

    if (route === '/memory/import/persona' && req.method === 'POST') {
      const body = (await readBody(req))                                                                    ;
      try {
        const { importMemory } = await import('./core/memimport.ts');
        const card = body.card && String(body.card.name ?? '').trim() ? body.card          : undefined;
        const r = await importMemory(engine         , { text: String(body.text ?? ''), name: body.name, mode: 'branch', personaCard: card });
        json(res, r.ok ? 200 : 400, r);
      } catch (e) {
        json(res, 500, { ok: false, error: 'persona_import_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/memory/import' && req.method === 'POST') {
      const body = (await readBody(req))                                                   ;
      try {
        const { importMemory } = await import('./core/memimport.ts');
        const r = await importMemory(engine         , { text: String(body.text ?? ''), name: body.name, mode: body.mode === 'branch' ? 'branch' : 'brain' });
        json(res, r.ok ? 200 : 400, r);
      } catch (e) {
        json(res, 500, { ok: false, error: 'import_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/memory/tree' && req.method === 'GET') {
      json(res, 200, await engine.memoryTree());
      return true;
    }

    /* ---------------- 记忆星云：真实节点 + 真实边 ---------------- */

    if (route === '/memory/graph' && req.method === 'GET') {
      const items = await engine.store.scanAllMemory();
      const now = Date.now();
      const { visibleWeight } = await import('./core/retrieval.ts');
      const nodes = items.map((m) => {
        const ref = m.source_refs?.[0] ?? '';
        const [file, seq] = ref.split('#');
        return {
          id: m.id,
          text: String(m.text).slice(0, 240),
          at: m.mention_time,
          day: new Date(m.mention_time).toISOString().slice(0, 10),
          kind: m.kind,
          subject: m.subject_id ?? 'unknown',
          scope: `${m.scope_type}:${m.scope_id}`,
          valence: m.emotion?.valence ?? 'neu',
          arousal: Number(m.emotion?.arousal ?? 0),
          w: Math.round(visibleWeight(m, now) * 1000) / 1000,
          load: Number(m.load_bearing ?? 1),
          cold: !!m.cold,
          flash: !!m.flash,
          evidence: Math.max(1, Number(m.evidence_count ?? 1)),
          recall: Math.max(0, Number(m.recall_count ?? 0)),
          srcFile: file || '',
          srcSeq: seq ? Number(seq) : null,
        };
      });
      // 边：同主体（实线）/ 共激活（虚线）/ 同一天（极淡）
      const edges                                                                              = [];
      const bySubject = new Map                  ();
      for (const n of nodes) {
        if (!bySubject.has(n.subject)) bySubject.set(n.subject, []);
        bySubject.get(n.subject)?.push(n.id);
      }
      for (const [subject, ids] of bySubject) {
        // 同主体：按时间顺序连成链，避免 N² 稠密
        const sorted = ids
          .map((id) => nodes.find((n) => n.id === id))
          .filter(Boolean)
          .sort((x, y) => Number(x.at) - Number(y.at));
        for (let i = 1; i < sorted.length; i++) {
          edges.push({ a: String(sorted[i - 1].id), b: String(sorted[i].id), kind: 'subject', why: `同主体（${subject}）` });
        }
      }
      try {
        const co = JSON.parse(await readFile(join(engine.store.runtimeDir, 'co-activation.json'), 'utf8'))                          ;
        const idSet = new Set(nodes.map((n) => n.id));
        for (const [k, v] of Object.entries(co)) {
          const [a, b] = k.split('|');
          if (a && b && idSet.has(a) && idSet.has(b)) {
            edges.push({ a, b, kind: 'coact', why: `共激活 ${v} 次`, weight: v });
          }
        }
      } catch {
        /* 还没有共激活记录 */
      }
      const byDay = new Map                  ();
      for (const n of nodes) {
        if (!byDay.has(n.day)) byDay.set(n.day, []);
        byDay.get(n.day)?.push(n.id);
      }
      for (const [day, ids] of byDay) {
        for (let i = 1; i < ids.length; i++) {
          edges.push({ a: ids[i - 1], b: ids[i], kind: 'day', why: `同一天（${day}）` });
        }
      }
      // 向量相似度：读真实的 embedding 索引，取权重最高的 300 个节点算 cosine≥0.85 的边
      let vector: Record<string, unknown> = { enabled: false, why: '未开启向量库' };
      try {
        const { embeddingStatus, embeddingVectors } = await import('./core/embedding.ts');
        const st = await embeddingStatus(engine);
        // 2026-12-15：索引已改成二进制分片（.f32 + .meta.json），不能再整份 JSON.parse。
        // 这里按 id 批量取（同一块只读一次盘），只取权重最高的 300 个节点。
        const candidates = [...nodes].sort((a, b) => b.w - a.w).slice(0, 300);
        const vectorMap = await embeddingVectors(engine, candidates.map((n) => n.id));
        const top = candidates.filter((n) => vectorMap.has(n.id));
        let pairs = 0;
        const vec = (id: string) => vectorMap.get(id);
        for (let i = 0; i < top.length; i++) {
          for (let j = i + 1; j < top.length; j++) {
            const a = vec(top[i].id), b = vec(top[j].id);
            if (!a || !b || a.length !== b.length) continue;
            let dot = 0, na = 0, nb = 0;
            for (let k = 0; k < a.length; k++) { dot += a[k] * b[k]; na += a[k] * a[k]; nb += b[k] * b[k]; }
            const cos = na && nb ? dot / Math.sqrt(na * nb) : 0;
            if (cos >= 0.85) {
              edges.push({ a: top[i].id, b: top[j].id, kind: 'vector', why: `语义相似 ${cos.toFixed(2)}`, weight: Math.round(cos * 1000) / 1000 });
              pairs++;
              if (pairs >= 150) break;
            }
          }
          if (pairs >= 150) break;
        }
        const total = Number(st.entries ?? top.length);
        vector = { enabled: !!st.enabled, ready: !!st.ready, model: st.model ?? '', entries: total, dim: Number(st.dim ?? 0), edges: pairs, why: st.enabled ? (total ? `已开启（${total} 条向量，${pairs} 条相似边）` : '已开启但还没有向量') : '未开启向量库' };
      } catch (e) {
        vector = { enabled: false, why: `向量索引读取失败：${String((e as Error)?.message ?? e).slice(0, 80)}` };
      }
      json(res, 200, {
        ok: true,
        nodes,
        edges,
        stats: { db: items.length, drawn: nodes.length, edges: edges.length, subjectGroups: bySubject.size },
        vector,
      });
      return true;
    }

    if (route === '/memory/source' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const items = await engine.store.scanAllMemory();
      const m = items.find((x) => x.id === id);
      const ref = m?.source_refs?.[0] ?? '';
      const [file, seq] = ref.split('#');
      if (!file) {
        json(res, 200, { ok: false, exists: false, reason: 'no_source_ref', hint: '这条记忆没有源文件指针' });
        return true;
      }
      const full = join(engine.store.archiveDir, file);
      const exists = existsSync(full);
      json(res, 200, { ok: true, exists, path: full, seq: seq ? Number(seq) : null, file });
      return true;
    }

    if (route === '/memory/reveal' && req.method === 'POST') {
      const body = (await readBody(req))                   ;
      const items = await engine.store.scanAllMemory();
      const m = items.find((x) => x.id === body.id);
      const [file] = (m?.source_refs?.[0] ?? '').split('#');
      if (!file) {
        json(res, 200, { ok: false, reason: 'no_source_ref' });
        return true;
      }
      const full = join(engine.store.archiveDir, file);
      if (!existsSync(full)) {
        json(res, 200, { ok: false, reason: 'source_missing', path: full, hint: '源文件已不存在，可能是被手动删除或迁移' });
        return true;
      }
      const { spawn } = await import('node:child_process');
      try {
        // /select 让资源管理器打开所在文件夹并选中该文件
        spawn('explorer.exe', ['/select,' + full], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        json(res, 200, { ok: true, path: full });
      } catch (e) {
        json(res, 200, { ok: false, reason: 'spawn_failed', detail: String(e), path: full });
      }
      return true;
    }

    /* ---------------- 知识库 ---------------- */

    if (route === '/kb' && req.method === 'GET') {
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      const idx = await kb.load();
      json(res, 200, { ok: true, docs: idx.docs, cutOff: idx.cutOff, stats: await kb.stats() });
      return true;
    }

    if (route === '/kb/add' && req.method === 'POST') {
      const body = (await readBody(req, 30 * 1024 * 1024))     
                      
                      
                        
                      
                                          
       ;
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      const r = await kb.add({
        name: String(body.name ?? '未命名'),
        text: body.text,
        base64: body.base64,
        path: body.path,
        visibility: body.visibility,
      });
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'knowledge', detail: { action: 'add', ok: r.ok, id: r.doc?.id, visibility: r.doc?.visibility } });
      json(res, r.ok ? 200 : 200, r);
      return true;
    }

    if (route === '/kb/visibility' && req.method === 'POST') {
      const body = (await readBody(req))                                                      ;
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      const r = await kb.setVisibility(String(body.id ?? ''), body.visibility === 'public' ? 'public' : 'private');
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'knowledge', detail: { action: 'visibility', id: body.id, to: body.visibility } });
      json(res, 200, r);
      return true;
    }

    if (route === '/kb/remove' && req.method === 'POST') {
      const body = (await readBody(req))                   ;
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      json(res, 200, await kb.remove(String(body.id ?? '')));
      return true;
    }

    if (route === '/kb/cutoff' && req.method === 'POST') {
      const body = (await readBody(req))                        ;
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      const idx = await kb.setCutOff(!!body.cutOff);
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'knowledge', detail: { action: 'cutoff', cutOff: idx.cutOff } });
      json(res, 200, { ok: true, cutOff: idx.cutOff });
      return true;
    }

    if (route === '/kb/file' && req.method === 'POST') {
      const body = (await readBody(req))                                                        ;
      const p = String(body.path ?? '');
      if (!p || !existsSync(p)) {
        json(res, 200, { ok: false, error: 'file_not_found', path: p });
        return true;
      }
      const buf = await readFile(p);
      const { KnowledgeBase } = await import('./core/kb.ts');
      const kb = new KnowledgeBase(engine.store.memoryRoot);
      const r = await kb.add({ name: p.split(/[\\/]/).pop() ?? 'file', path: p, base64: buf.toString('base64'), visibility: body.visibility });
      json(res, 200, r);
      return true;
    }

    /* ---------------- 身份卡 / 感知 / 灯 ---------------- */

    if (route === '/persons' && req.method === 'GET') {
      const { PersonBook, scorePersonRetention } = await import('./core/persons.ts');
      const { GroupBook } = await import('./core/groups.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      const [cards, cards5, groups] = await Promise.all([book.cards(), book.cards5(), new GroupBook(engine.store.memoryRoot).cards()]);
      const items = await engine.store.scanAllMemory();
      const withStats = cards.map((c) => {
        // 群聊里的发言不算进个人私聊卡：人物卡只由一对一/陌生人会话养成，群卡单独统计。
        const mine = items.filter((m) => m.subject_id === c.uid && !m.superseded_by && m.scope_type !== 'group');
        return {
          ...c,
          memoryCount: mine.length,
          prefs: PersonBook.prefsFrom(mine.map((m) => m.text)),
          card5: cards5.find((x) => x.personId === c.personId) ?? null,
          retention: c.retention ?? scorePersonRetention(c),
        };
      });
      const groupStats = groups.map((g) => {
        const mine = items.filter(
          (m) =>
            !m.superseded_by &&
            m.scope_type === 'group' &&
            (String(m.scope_id) === g.groupId || String(m.scope_id) === `${g.platform}:${g.groupId}`),
        );
        return { ...g, memoryCount: mine.length, hasProfile: false as const };
      });
      json(res, 200, { ok: true, cards: withStats, groups: groupStats });
      return true;
    }

    if (route === '/persons/merge' && req.method === 'POST') {
      const body = (await readBody(req))                                    ;
      const { PersonBook } = await import('./core/persons.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      const r = await book.merge(String(body.from ?? ''), String(body.into ?? ''));
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persons', detail: { action: 'merge', from: body.from, into: body.into, ok: r.ok } });
      json(res, 200, r);
      return true;
    }

    if (route === '/persons/mark-creator' && req.method === 'POST') {
      const body = (await readBody(req))                                                      ;
      const plat = String(body.platform ?? '');
      if (!['platform3', 'platform1', 'platform2', 'platform4'].includes(plat) || !body.uid) {
        json(res, 400, { ok: false, error: 'bad_args' });
        return true;
      }
      const { PersonBook } = await import('./core/persons.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      const r = await book.markCreator(plat         , String(body.uid), String(body.name ?? ''));
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persons', detail: { action: 'mark-creator', platform: plat, upgraded: r.upgraded } });
      json(res, 200, r);
      return true;
    }

    if (route === '/persons/address' && req.method === 'POST') {
      const body = (await readBody(req))                                                                                          ;
      const { PersonBook } = await import('./core/persons.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      const plat = String(body.platform ?? 'platform3')         ;
      const uid = String(body.uid ?? '');
      let r                                                 ;
      if (body.action === 'propose') {
        // 依据：该用户最近记忆里真实出现过的词（不能编昵称）
        const mem = await engine.store.scanAllMemory();
        const mine = mem.filter((m) => m.subject_id === uid && !m.superseded_by).slice(-5);
        const basis = (body.basis ?? mine.map((m) => m.text.slice(0, 10))).slice(0, 3);
        r = await book.proposeAddress(plat, uid, basis);
      } else {
        r = await book.decideAddress(plat, uid, (body.action                                  ) ?? 'clear', body.value);
      }
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'persons', detail: { action: 'address:' + body.action, platform: plat, uid, ok: r.ok, error: r.error } });
      json(res, 200, r);
      return true;
    }

    if (route === '/persons/perception' && req.method === 'GET') {
      const { PersonBook } = await import('./core/persons.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      json(res, 200, { ok: true, entries: await book.perception(Math.min(200, Number(url.searchParams.get('limit') ?? 60))) });
      return true;
    }

    if (route === '/identity/signals' && req.method === 'POST') {
      const body = (await readBody(req))                           ;
      const { scoreSixSignals } = await import('./core/persons.ts');
      json(res, 200, { ok: true, ...scoreSixSignals(body         ) });
      return true;
    }

    if (route === '/lights' && req.method === 'GET') {
      const { listChannels } = await import('./core/channels.ts');
      const caps = await listChannels(engine);
      json(res, 200, {
        ok: true,
        platforms: caps.map((c) => ({
          id: c.id,
          label: c.label,
          state: c.available ? 'ok' : 'off',
          detail: c.available ? '已接入连接器：' + String(c.detail ?? '') : '未接入连接器（社区版不含平台通道；在 connectors/ 里接入）',
        })),
      });
      return true;
    }

    if (route === '/debug/write-log' && req.method === 'GET') {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 10)));
      try {
        const raw = await readFile(join(engine.store.runtimeDir, 'write-log.jsonl'), 'utf8');
        const rows = raw
          .trim()
          .split('\n')
          .filter(Boolean)
          .slice(-limit)
          .map((l) => {
            try {
              return JSON.parse(l)           ;
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        json(res, 200, { ok: true, rows });
      } catch {
        json(res, 200, { ok: true, rows: [] });
      }
      return true;
    }

    if (route === '/logs/list' && req.method === 'GET') {
      // 运行日志清单：只列白名单扩展名、只扫根目录与 runtime 目录（不递归、不跟路径），供「高级运维」按文件 tail
      const roots = [process.cwd(), engine.store.runtimeDir].filter(Boolean);
      const seen = new Set<string>();
      const files: Array<{ name: string; path: string; size: number; mtime: number }> = [];
      for (const dir of roots) {
        try {
          for (const name of await readdir(dir)) {
            if (!/^[A-Za-z0-9._-]+\.(log|jsonl|txt)$/i.test(name)) continue;
            const full = join(dir, name);
            if (seen.has(full)) continue;
            seen.add(full);
            try {
              const st = await stat(full);
              if (!st.isFile()) continue;
              files.push({ name, path: full, size: st.size, mtime: Math.round(st.mtimeMs) });
            } catch { /* 单个文件失败不影响清单 */ }
          }
        } catch { /* 目录不存在就跳过 */ }
      }
      files.sort((a, b) => b.mtime - a.mtime);
      json(res, 200, { ok: true, files: files.slice(0, 50) });
      return true;
    }

    if (route === '/logs/tail' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') ?? '').trim();
      const lines = Math.min(2000, Math.max(1, Number(url.searchParams.get('lines') ?? 200)));
      if (!/^[A-Za-z0-9._-]+\.(log|jsonl|txt)$/i.test(name)) {
        json(res, 400, { ok: false, reason: 'bad_name', message: '文件名不合法（只允许字母数字点横线，扩展名 log/jsonl/txt）' });
        return true;
      }
      const candidates = [join(process.cwd(), name), join(engine.store.runtimeDir, name)];
      const hit = candidates.find((p) => existsSync(p));
      if (!hit) {
        json(res, 404, { ok: false, reason: 'not_found', message: '日志不存在：' + name });
        return true;
      }
      try {
        const st = await stat(hit);
        if (!st.isFile()) { json(res, 400, { ok: false, reason: 'not_a_file', message: '不是文件：' + name }); return true; }
        if (st.size > 32 * 1024 * 1024) { json(res, 413, { ok: false, reason: 'too_large', message: '日志超过 32MB，请先用编辑器打开' }); return true; }
        const raw = await readFile(hit, 'utf8');
        const all = raw.split(/\r?\n/);
        const tail = all.slice(Math.max(0, all.length - lines));
        json(res, 200, { ok: true, name, path: hit, size: st.size, lines: tail.length, text: tail.join('\n') });
      } catch (e) {
        json(res, 500, { ok: false, reason: 'read_failed', message: String((e as Error)?.message ?? e) });
      }
      return true;
    }

    if (route === '/pick-folder' && req.method === 'POST') {
      // 原生文件夹选择器：只返回路径，不写任何配置（写配置由调用方决定）
      const body = (await readBody(req))                                            ;
      const { execFile } = await import('node:child_process');
      const title = String(body.title ?? '选择文件夹').replace(/"/g, '');
      const dp = String(body.defaultPath ?? '').replace(/"/g, '');
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        `$d.Description = "${title}";`,
        dp ? `$d.SelectedPath = "${dp}";` : '',
        'if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }',
      ]
        .filter(Boolean)
        .join(' ');
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, timeout: 120000 }, async (err, stdout) => {
        const dir = String(stdout ?? '').trim();
        if (err || !dir) {
          json(res, 200, { ok: false, reason: 'cancelled' });
          return;
        }
        // 可写性校验：试写一个临时文件
        let writable = false;
        try {
          const probe = join(dir, `.persona-write-test-${Date.now()}`);
          await writeFile(probe, 'ok', 'utf8');
          const { unlink } = await import('node:fs/promises');
          await unlink(probe);
          writable = true;
        } catch {
          writable = false;
        }
        json(res, 200, { ok: true, dir, writable, error: writable ? undefined : '目录不可写（权限或只读）' });
      });
      return true;
    }

    /* ---------------- 会话备份（带说明与统计） ---------------- */

    if (route === '/backups' && req.method === 'GET') {
      const [list, usage] = await Promise.all([engine.backups.list(), engine.backups.usage()]);
      const mem = await engine.store.scanAllMemory();
      const enriched = await Promise.all(
        list.map(async (b) => {
          const rec = b                                     ;
          let messages = 0;
          try {
            messages = rec.sessionId ? (await engine.store.readSessionMessages(rec.sessionId)).length : 0;
          } catch {
            messages = 0;
          }
          const memories = mem.filter((m) => !m.superseded_by && (!rec.sessionId || m.scope_id === rec.sessionId.split(':').pop())).length;
          return { ...b, messages, memories };
        }),
      );
      json(res, 200, {
        backups: enriched,
        usage,
        explain: {
          what: '把当前会话的对话记录 + 记忆索引 + 人格快照打包成一份本地文件。',
          why: '防误删、防程序崩溃、可回滚；不是“找人聊天”，也不会上传。',
          when: '大改人格/迁移存储/删除会话之前，或定期留一份。',
          how: '点「立即备份」生成；出问题时在列表里点「恢复」。',
        },
      });
      return true;
    }

    if (route === '/backups/create' && req.method === 'POST') {
      const body = (await readBody(req))                                                                   ;
      if (!body.sessionId) {
        json(res, 400, { error: 'missing_sessionId' });
        return true;
      }
      const r = await engine.backups.backupSession(body.sessionId, { source: body.source ?? 'api', reason: 'manual' });
      if (r.ok) {
        await engine.store.audit({
          at: Date.now(),
          type: 'backup',
          scope: body.sessionId,
          detail: { backupId: r.backupId, source: body.source ?? 'api', reason: 'manual' },
        });
      }
      json(res, r.ok ? 200 : 500, r);
      return true;
    }

    if (route === '/backups/preview' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? 20);
      json(res, 200, await engine.backups.preview(id, Math.min(200, Math.max(1, limit))));
      return true;
    }

    if (route === '/backups/restore' && req.method === 'POST') {
      const body = (await readBody(req))     
                    
                                 
                          
                                         
                                                
       ;
      if (!body.id) {
        json(res, 400, { error: 'missing_id' });
        return true;
      }
      const r = await engine.backups.restore(body.id, body.mode ?? 'current', {
        source: body.source ?? 'ui',
        isOwner: body.isOwner ?? true,
        confirmPersonaMismatch: body.confirmPersonaMismatch,
      });
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    if (route === '/backups/purge' && req.method === 'POST') {
      const body = (await readBody(req))                                                                ;
      if (!body.id) {
        json(res, 400, { error: 'missing_id' });
        return true;
      }
      const r = await engine.backups.purge(body.id, { source: body.source ?? 'ui', confirmText: body.confirmText ?? '' });
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    if (route === '/backups/cleanup' && req.method === 'POST') {
      const body = (await readBody(req))     
                            
                              
                          
                              
       ;
      const beforeMs = body.beforeDays ? Date.now() - body.beforeDays * 86_400_000 : undefined;
      const r = await engine.backups.cleanup({
        beforeMs,
        sessionIds: body.sessionIds,
        confirm: !!body.confirm,
        source: body.source ?? 'ui',
      });
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    if (route === '/audit/export' && req.method === 'GET') {
      const rows = await engine.store.readAudit(5000);
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="persona-agent-audit-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      });
      res.end(rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return true;
    }

    if (route === '/stickers' && req.method === 'GET') {
      const list = await engine.store.loadStickers();
      const cfg = await engine.settings.load();
      json(res, 200, { items: list, cap: Number(cfg.values['proactive.stickerCap'] ?? 500) });
      return true;
    }

    if (route === '/stickers' && req.method === 'POST') {
      const body = (await readBody(req))                                                                         ;
      if (!body.ref) {
        json(res, 400, { error: 'missing_ref' });
        return true;
      }
      const list = await engine.store.loadStickers();
      const cfg = await engine.settings.load();
      const cap = Number(cfg.values['proactive.stickerCap'] ?? 500);
      if (list.length >= cap) {
        // 淘汰：最近使用时间最旧且使用次数最少的优先
        list.sort((a, b) => a.last_used_at - b.last_used_at || a.used_count - b.used_count);
        list.shift();
      }
      const item = {
        id: `stk-${Date.now().toString(36)}`,
        platform: body.platform ?? 'unknown',
        ref: body.ref,
        tags: body.tags ?? [],
        source: (body.source                                          ) ?? 'owner_manual',
        used_count: 0,
        last_used_at: Date.now(),
        created_at: Date.now(),
      };
      list.push(item);
      await engine.store.saveStickers(list);
      json(res, 200, item);
      return true;
    }

    if (route === '/media') {
      json(res, 200, await engine.store.loadMediaEntries());
      return true;
    }

    /* ---------------- 图库（本地资产库：列表 / 看图 / 批量物理删除 / 内置包导入） ---------------- */
    let gallerySeeded                                       = null;

    if (route === '/sticker/search' && req.method === 'GET') {
      // 在线搜表情（调试/验收用）：先本地，本地没有才在线；save=0 只搜不入库
      const q = String(url.searchParams.get('q') ?? '').trim();
      const emotion = String(url.searchParams.get('emotion') ?? '').trim();
      const save = url.searchParams.get('save') !== '0';
      if (!q && !emotion) {
        json(res, 400, { ok: false, error: 'missing_query' });
        return true;
      }
      // 静默期：在线搜图默认不发起（quiet.applyToOnlineSearch）；本地命中仍可用
      const { pickStickerForRequest, searchStickerOnline } = await import('./core/stickersearch.ts');
      let quietSearch = false;
      try {
        const { isQuietNow } = await import('./core/quiet.ts');
        quietSearch = isQuietNow((await engine.settings.load()).values, Date.now(), 'search');
      } catch {
        quietSearch = false;
      }
      const picked = await pickStickerForRequest(engine, q || emotion, { emotion: emotion || undefined, save: quietSearch ? false : save });
      if (quietSearch && picked.from === 'online') {
        json(res, 200, { ok: false, from: 'none', reason: 'quiet_hours', quiet: true, note: '静默时段不发起在线搜图（本地命中不受影响）' });
        return true;
      }
      const out                          = { ok: picked.from !== 'none', ...picked, ...(quietSearch ? { quiet: true } : {}) };
      if (url.searchParams.get('raw') === '1') out.raw = await searchStickerOnline(engine, q || emotion, { limit: 5, save });
      json(res, 200, out);
      return true;
    }

    if (route === '/gallery/list' && req.method === 'GET') {
      const g = await import('./core/gallery.ts');
      // 首次访问时把包内置的梗图导入本地库（幂等，跑过一次就不再扫）
      if (!gallerySeeded) {
        try {
          const st = await g.galleryStats(engine);
          if (!st.builtinSeeded) {
            const r = await g.seedBuiltinPack(engine);
            gallerySeeded = { at: Date.now(), added: r.added ?? 0 };
          } else gallerySeeded = { at: Date.now(), added: 0 };
        } catch {
          gallerySeeded = { at: Date.now(), added: 0 };
        }
      }
      const q = url.searchParams;
      const r = await g.listGallery(engine, {
        platform: q.get('platform') ?? undefined,
        source: q.get('source') ?? undefined,
        q: q.get('q') ?? undefined,
        withFileOnly: q.get('withFileOnly') === '1',
      });
      json(res, 200, { ok: true, ...r, stats: await g.galleryStats(engine) });
      return true;
    }

    if (route === '/gallery/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = String(url.searchParams.get('id') ?? '');
      const g = await import('./core/gallery.ts');
      const r = await g.readGalleryFile(engine, id);
      if (!r.ok || !r.path) {
        json(res, 404, { ok: false, error: r.error ?? 'not_found' });
        return true;
      }
      try {
        const buf = await readFile(r.path);
        res.writeHead(200, { 'content-type': r.mime ?? 'image/png', 'content-length': String(buf.length), 'cache-control': 'private, max-age=86400' });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch {
        json(res, 404, { ok: false, error: 'file_read_failed' });
      }
      return true;
    }

    if (route === '/gallery/delete' && req.method === 'POST') {
      const body = (await readBody(req))                      ;
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x)).filter(Boolean) : [];
      if (!ids.length) {
        json(res, 400, { ok: false, error: 'missing_ids' });
        return true;
      }
      const g = await import('./core/gallery.ts');
      const r = await g.deleteGallery(engine, ids);
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'gallery', detail: { action: 'delete', ids: ids.slice(0, 50), count: ids.length, ...r } }).catch(() => undefined);
      json(res, 200, r);
      return true;
    }

    if (route === '/gallery/seed' && req.method === 'POST') {
      const g = await import('./core/gallery.ts');
      json(res, 200, await g.seedBuiltinPack(engine));
      return true;
    }

    if (route === '/gallery/stats' && req.method === 'GET') {
      const g = await import('./core/gallery.ts');
      json(res, 200, { ok: true, ...(await g.galleryStats(engine)) });
      return true;
    }

    /* ---------------- ComfyUI 外挂（地址/测试/工作流拖拽/出图） ---------------- */
    if (route === '/comfy/status' && req.method === 'GET') {
      const v = (await engine.settings.load()).values;
      const { comfyStatus } = await import('./core/comfy.ts');
      json(res, 200, { ok: true, ...(await comfyStatus(v)) });
      return true;
    }

    if (route === '/comfy/test' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({})))                    ;
      const cfg = await engine.settings.load();
      const v = { ...cfg.values };
      if (body.url) v['comfy.url'] = String(body.url);
      const { comfyTest } = await import('./core/comfy.ts');
      json(res, 200, { ok: true, ...(await comfyTest(v)) });
      return true;
    }

    if (route === '/comfy/workflows' && req.method === 'GET') {
      const { listWorkflows } = await import('./core/comfy.ts');
      json(res, 200, { ok: true, items: await listWorkflows(engine) });
      return true;
    }

    // 单个工作流详情（人话摘要 + 自动识别到的节点 + 已保存的映射），给「节点映射」面板用
    if (route === '/comfy/workflow' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') ?? '');
      const { listWorkflows, getWorkflowMapping, parseWorkflowJson } = await import('./core/comfy.ts');
      const items = await listWorkflows(engine);
      const meta = items.find((x) => x.name === name);
      let saved                                 = null;
      try {
        const p = join(engine.store.memoryRoot, 'data', 'comfy-workflows', `${name}.json`);
        if (existsSync(p)) {
          const parsed = parseWorkflowJson(await readFile(p, 'utf8'));
          if (parsed.ok) saved = { summary: parsed.summary, detected: parsed.summary?.detected ?? [] };
        }
      } catch {
        saved = null;
      }
      json(res, 200, {
        ok: true,
        name,
        exists: Boolean(meta),
        summary: (saved && saved.summary) || meta?.summary || null,
        detected: (saved && saved.detected) || meta?.summary?.detected || [],
        mapping: await getWorkflowMapping(engine, name),
      });
      return true;
    }

    if (route === '/comfy/workflow/mapping' && req.method === 'POST') {
      const body = (await readBody(req))                                                        ;
      const name = String(body.name ?? '').trim();
      if (!name) {
        json(res, 400, { ok: false, error: 'missing_name' });
        return true;
      }
      const { saveWorkflowMapping, getWorkflowMapping } = await import('./core/comfy.ts');
      const r = await saveWorkflowMapping(engine, name, (body.mapping ?? {})         );
      json(res, 200, { ...r, mapping: await getWorkflowMapping(engine, name) });
      return true;
    }

    if (route === '/comfy/workflows' && req.method === 'POST') {
      const body = (await readBody(req))                                                              ;
      const { parseWorkflowJson, saveWorkflow } = await import('./core/comfy.ts');
      const raw = typeof body.json === 'string' ? body.json : JSON.stringify(body.json ?? {});
      const parsed = parseWorkflowJson(raw);
      if (!parsed.ok) {
        json(res, 200, { ok: false, error: parsed.error ?? 'bad_workflow', summary: parsed.summary });
        return true;
      }
      const saved = await saveWorkflow(engine, String(body.name ?? '').trim() || `wf-${Date.now().toString(36)}`, parsed.api);
      json(res, 200, { ...saved, summary: parsed.summary, format: parsed.format });
      return true;
    }

    if (route === '/comfy/workflows' && req.method === 'DELETE') {
      const name = String(url.searchParams.get('name') ?? '');
      const { deleteWorkflow } = await import('./core/comfy.ts');
      json(res, 200, await deleteWorkflow(engine, name));
      return true;
    }

    if (route === '/comfy/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      // 只允许读 <memoryRoot>/media_library/comfy 下的产物（按文件名，防穿越）
      const name = basename(String(url.searchParams.get('name') ?? ''));
      const dir = join(engine.store.memoryRoot, 'media_library', 'comfy');
      const p = join(dir, name);
      if (!name || !existsSync(p)) {
        json(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      try {
        const buf = await readFile(p);
        // 产物扩展名不一定可信（有的工作流把 webp 存成 .png）：按文件头判 mime
        const head = buf.subarray(0, 12);
        const mime =
          head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG'
            ? 'image/png'
            : head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP'
              ? 'image/webp'
              : head.toString('latin1', 0, 3) === 'GIF'
                ? 'image/gif'
                : head.toString('latin1', 4, 8) === 'ftyp'
                  ? 'video/mp4'
                  : 'image/jpeg';
        res.writeHead(200, { 'content-type': mime, 'content-length': String(buf.length), 'cache-control': 'private, max-age=86400' });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch {
        json(res, 404, { ok: false, error: 'read_failed' });
      }
      return true;
    }

    if (route === '/comfy/upload-image' && req.method === 'POST') {
      // 图生图的入参图：前端传 dataURL，这里落临时文件，把绝对路径交给 ComfyUI 的 LoadImage
      const body = (await readBody(req))                                       ;
      const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body.dataUrl ?? ''));
      if (!m) {
        json(res, 400, { ok: false, error: 'bad_data_url' });
        return true;
      }
      const ext = m[1].includes('png') ? 'png' : m[1].includes('webp') ? 'webp' : 'jpg';
      const dir = join(engine.store.runtimeDir, 'comfy-in');
      await mkdir(dir, { recursive: true });
      const p = join(dir, `in-${Date.now().toString(36)}.${ext}`);
      await writeFile(p, Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
      json(res, 200, { ok: true, path: p, bytes: (await readFile(p)).length });
      return true;
    }

    if (route === '/comfy/generate' && req.method === 'POST') {
      const body = (await readBody(req))     
                                                                                    
                                                                                     
                                                                    
                                                               
       ;
      const mode = (body.mode ?? 'text2img')                                    ;
      let imagePath = String(body.imagePath ?? '').trim();
      if (!imagePath && body.dataUrl) {
        const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body.dataUrl));
        if (!m) {
          json(res, 400, { ok: false, error: 'bad_data_url' });
          return true;
        }
        const ext = m[1].includes('png') ? 'png' : m[1].includes('webp') ? 'webp' : 'jpg';
        const dir = join(engine.store.runtimeDir, 'comfy-in');
        await mkdir(dir, { recursive: true });
        imagePath = join(dir, `in-${Date.now().toString(36)}.${ext}`);
        await writeFile(imagePath, Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
      }
      const { generateComfy, comfyAssetPath } = await import('./core/comfy.ts');
      // 视频模式必须带一张身份参考图：内置 r2v 模板靠它锁角色；没图时不要静默掉到
      // 纯文本 t2v（那条模板在当前 ComfyUI 上会校验失败，且会忽略用户提示词）。
      let identityImage: string | undefined;
      if (mode === 'video') {
        const cfg = await engine.settings.load();
        const avatar = String(cfg.values['persona.avatarImage'] ?? '').trim();
        if (avatar && existsSync(avatar)) identityImage = avatar;
        else {
          const ref = comfyAssetPath('ref-persona.png');
          if (existsSync(ref)) identityImage = ref;
        }
      }
      // 控制台发起的请求就是主用户：isOwner=true（权限矩阵里 owner_only 也能用）
      const r = await engine.withLongTask(String(body.mode === 'video' ? 'video' : 'draw')         , () => generateComfy(engine, {
        prompt: String(body.prompt ?? ''),
        negative: body.negative,
        mode,
        width: body.width,
        height: body.height,
        steps: body.steps,
        cfg: body.cfg,
        seed: body.seed,
        workflowName: body.workflowName,
        imagePath: imagePath || undefined,
        identityImage,
        platform: String(body.platform ?? 'console'),
        sessionId: String(body.sessionId ?? 'main'),
        userId: String(body.userId ?? 'owner'),
        isOwner: true,
      }));
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'comfy', detail: { action: 'generate', mode, prompt: String(body.prompt ?? '').slice(0, 120), ok: r.ok, reason: r.reason, files: r.files, ms: r.ms, swap: r.swap } }).catch(() => undefined);
      json(res, 200, r);
      return true;
    }

    if (route === '/comment-temp/purge' && req.method === 'POST') {
      const cfg = await engine.settings.load();
      const ttl = Number(cfg.values['bg.commentTempTtlH'] ?? 48);
      json(res, 200, { purged: await engine.store.purgeExpiredCommentTemp(ttl) });
      return true;
    }

    /* ---------------- 里程碑 B：折叠 / 巩固 / 身份 / 语料 ---------------- */

    if (route === '/fold' && req.method === 'POST') {
      const body = (await readBody(req))                          ;
      if (!body.sessionId) {
        json(res, 400, { error: 'missing_sessionId' });
        return true;
      }
      const cfg = await engine.settings.load();
      const { foldSession } = await import('./core/fold.ts');
      const r = await foldSession(engine.store, body.sessionId, {
        budget: Number(cfg.values['bg.tokenBudget'] ?? 6144),
        watermark: Number(cfg.values['memory.foldWatermark'] ?? 0.72),
        keepRecent: Number(cfg.values['memory.retainTurns'] ?? 12),
        batch: Number(cfg.values['memory.foldBatchTurns'] ?? 20),
      });
      json(res, 200, r);
      return true;
    }

    if (route === '/consolidate' && req.method === 'POST') {
      json(res, 200, await engine.consolidate());
      return true;
    }

    if (route === '/consolidation' && req.method === 'GET') {
      json(res, 200, (await engine.consolidationInfo()) ?? { never: true });
      return true;
    }

    if (route === '/persons' && req.method === 'GET') {
      json(res, 200, { persons: await engine.listPersons() });
      return true;
    }

    if (route === '/identity/verify' && req.method === 'POST') {
      const body = (await readBody(req))     
                          
                           
                            
                             
                               
                              
                       
       ;
      const r = await engine.verifyIdentity({
        platform: body.platform ?? 'console',
        senderUid: body.senderUid,
        claimedUid: body.claimedUid,
        claimedName: body.claimedName,
        behaviorScore: body.behaviorScore,
        historyFacts: body.historyFacts,
        scope: body.scope ?? 'console',
      });
      json(res, 200, r);
      return true;
    }

    if (route === '/corpus/export' && req.method === 'GET') {
      const format = (url.searchParams.get('format')                          ) ?? 'jsonl';
      const since = url.searchParams.get('since');
      const until = url.searchParams.get('until');
      const sessions = url.searchParams.get('sessions');
      const body = await engine.exportCorpus({
        format,
        since: since ? Number(since) : undefined,
        until: until ? Number(until) : undefined,
        sessionIds: sessions ? sessions.split(',').filter(Boolean) : undefined,
      });
      res.writeHead(200, {
        'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="persona-agent-corpus-${new Date().toISOString().slice(0, 10)}.${format}"`,
      });
      res.end(body);
      return true;
    }

    if (route === '/connect/status' && req.method === 'GET') {
      const { connectStatus } = await import('./core/connect.ts');
      const v = (await engine.settings.load()).values;
      const out = await connectStatus(v, { engine });
      json(res, 200, out);
      return true;
    }

    if (route === '/debug/budget' && req.method === 'GET') {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 10)));
      try {
        const raw = await readFile(join(engine.store.runtimeDir, 'prompt-budget.jsonl'), 'utf8');
        const rows = raw
          .trim()
          .split('\n')
          .filter(Boolean)
          .slice(-limit)
          .map((l) => {
            try {
              return JSON.parse(l)           ;
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        json(res, 200, { ok: true, rows });
      } catch {
        json(res, 200, { ok: true, rows: [] });
      }
      return true;
    }

    if (route === '/debug/writes' && req.method === 'GET') {
      const all = await readTraces(engine.store.runtimeDir, 20);
      json(res, 200, all.map((x) => ({ at: x.at, query: x.query, gate: x.gate, written: x.written, layer: 'L1', redacted: x.redacted })));
      return true;
    }

    if (route === '/debug/items' && req.method === 'GET') {
      const layer = (url.searchParams.get('layer') ?? 'L1')                             ;
      if (layer === 'L0') {
        const recs = await engine.store.readArchive();
        json(res, 200, recs.slice(-60).reverse().map((r) => ({ id: 'L0:' + r.seq, text: String(r.text).slice(0, 200), at: r.at, gated: r.gated, scope: r.scope_type + ':' + r.scope_id, role: r.role })));
        return true;
      }
      const items = await engine.store.scanAllMemory();
      const pick = items.filter((m) => (layer === 'L1' ? !m.derived && !m.cold : layer === 'L2' ? !!m.derived : !!m.cold));
      json(res, 200, pick.slice(-60).reverse().map((m) => ({ id: m.id, text: String(m.text).slice(0, 200), kind: m.kind, scope: m.scope_type + ':' + m.scope_id, at: m.mention_time, source_refs: m.source_refs, emotion: m.emotion, load_bearing: m.load_bearing, cold: !!m.cold, derived: !!m.derived })));
      return true;
      return true;
    }

    if (route === '/debug/retrievals' && req.method === 'GET') {
      const all = await readTraces(engine.store.runtimeDir, 20);
      json(res, 200, all.map((x) => ({ at: x.at, query: x.query, retrieval: x.retrieval })));
      return true;
    }

    if (route === '/debug/context' && req.method === 'GET') {
      const all = await readTraces(engine.store.runtimeDir, 1);
      json(res, 200, all[0]?.prompt ?? null);
      return true;
    }

    if (route === '/selftest' && req.method === 'POST') {
      const steps                                                       = [];
      const text = '自检消息：我最喜欢的颜色是深蓝色';
      const w = await engine.runTurn({ text, isOwner: true });
      steps.push({ step: '过闸', ok: w.gate.turn !== 'block', detail: `storage=${w.gate.storage} 类别=${w.gate.categories.join(',') || '-'}` });
      await engine.store.addMemory({
        text: '我最喜欢的颜色是深蓝色', kind: 'preference', scope_type: 'owner', scope_id: 'main',
        visibility: 'owner_only', subject_id: 'owner', source_refs: ['selftest#1'], mention_time: Date.now(),
        event_time: null, valid_range: null, w0: 4, load_bearing: 1.5, flash: false,
        emotion: { valence: 'pos', arousal: 0.4, label: '亲近', source: 'rule' }, location: false,
      }         );
      const memNow = await engine.store.scanAllMemory();
      steps.push({ step: '写入', ok: memNow.length >= 1, detail: `L1 条目=${memNow.length}（含自检样本）` });
      const total = (await engine.store.scanAllMemory()).length;
      steps.push({ step: '存储', ok: total >= 1, detail: `L1 条目=${total}` });
      const q = await engine.runTurn({ text: '你还记得我最喜欢什么颜色吗？', isOwner: true });
      steps.push({ step: '检索', ok: q.retrieval.gate !== 'G0' || String(q.reply).includes('深蓝'), detail: `gate=${q.retrieval.gate} 命中=${q.retrieval.picked}` });
      steps.push({ step: '回答', ok: String(q.reply).includes('深蓝'), detail: String(q.reply).slice(0, 50) });
      json(res, 200, { ok: steps.every((s) => s.ok), steps });
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/proactive/platform2-card' && req.method === 'GET') {
      try {
        const raw = await readFile(join(engine.store.runtimeDir, 'platform2-card.json'), 'utf8');
        json(res, 200, JSON.parse(raw));
      } catch {
        json(res, 200, null);
      }
      return true;
    }

    if (route === '/proactive/ai-share' && req.method === 'POST') {
      json(res, 200, await engine.aiPlatform2Pick());
      return true;
    }

    if (route === '/sticker/maybe' && req.method === 'GET') {
      const platform = url.searchParams.get('platform') ?? 'platform3';
      json(res, 200, { sticker: await engine.maybeSticker(platform) });
      return true;
    }

    if (route === '/proactive/proposals' && req.method === 'GET') {
      json(res, 200, await engine.listProposals());
      return true;
    }

    if (route === '/proactive/propose' && req.method === 'POST') {
      const b = (await readBody(req))                           ;
      json(res, 200, await engine.propose({
        trigger: (b.trigger            ) ?? 'manual',
        reason: String(b.reason ?? ''),
        citations: (b.citations            ) ?? [],
        platform: String(b.platform ?? 'platform3'),
        sessionId: String(b.sessionId ?? 'owner:main'),
        type: String(b.type ?? 'dm'),
        text: String(b.text ?? ''),
        score: Number(b.score ?? 0.5),
      }));
      return true;
    }

    if (route === '/proactive/send' && req.method === 'POST') {
      const b = (await readBody(req))                   ;
      if (!b.id) { json(res, 400, { error: 'missing_id' }); return true; }
      json(res, 200, await engine.sendProposal(b.id));
      return true;
    }

    if (route === '/stickers/add' && req.method === 'POST') {
      const b = (await readBody(req))                                                                       ;
      if (!b.ref) { json(res, 400, { error: 'missing_ref' }); return true; }
      const list = await engine.store.loadStickers();
      if (list.some((s) => s.ref === b.ref)) { json(res, 409, { error: 'duplicate' }); return true; }
      const cap = Number(((await engine.settings.load()).values['proactive.stickerCap'] ?? 500));
      const st = {
        id: 'stk-' + Date.now().toString(36),
        platform: String(b.platform ?? 'platform3'),
        ref: String(b.ref),
        tags: Array.isArray(b.tags) ? b.tags : String(b.tags ?? '').split(/[,\s]+/).filter(Boolean),
        source: 'manual',
        used_count: 0,
        last_used_at: Date.now(),
        created_at: Date.now(),
      };
      list.push(st         );
      while (list.length > cap) list.shift();
      await engine.store.saveStickers(list);
      json(res, 200, { ok: true, count: list.length, sticker: st });
      return true;
    }

    if (route === '/stickers/remove' && req.method === 'POST') {
      const b = (await readBody(req))                   ;
      const list = await engine.store.loadStickers();
      const next = list.filter((s) => s.id !== b.id);
      await engine.store.saveStickers(next);
      json(res, 200, { ok: true, count: next.length });
      return true;
    }

    // 本地上传表情：dataURL → 落盘 media_library/uploads → 入素材库（只存本地引用）
    if (route === '/sticker/upload' && req.method === 'POST') {
      const b = (await readBody(req))                                       ;
      const dataUrl = String(b.dataUrl ?? '');
      const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
      if (!m) {
        json(res, 200, { ok: false, error: 'bad_data_url', message: '只支持 png/jpeg/webp/gif 图片' });
        return true;
      }
      const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
      if (!buf.length) {
        json(res, 200, { ok: false, error: 'empty_file' });
        return true;
      }
      if (buf.length > 8 * 1024 * 1024) {
        json(res, 200, { ok: false, error: 'too_large', message: '图片超过 8MB' });
        return true;
      }
      // 人工上传走同一套入库链路（类型嗅探 + 隐私闸 + sha256 去重 + 落本地文件）
      const safeName = String(b.name ?? 'upload').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 40) || 'upload';
      const { EMOTION_TAGS, extractTagsFromText } = await import('./core/stickers.ts');
      // 标签来源三层：用户手填（最准）→ 视觉描述（能读图时）→ 文件名规则（"开心.png"这种）
      const askEmotion = String(b.emotion ?? '').trim();
      const emotion = (EMOTION_TAGS as readonly string[]).includes(askEmotion) ? askEmotion : '';
      const askTags = Array.isArray(b.tags) ? (b.tags as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean) : [];
      const nameTags = extractTagsFromText(String(b.name ?? 'upload').replace(/\.[a-z0-9]+$/i, ''));
      let visionText = String(b.desc ?? '').slice(0, 200).trim();
      let taggedBy: 'manual' | 'vision' | 'rule' = visionText || emotion || askTags.length ? 'manual' : 'rule';
      if (!visionText) {
        try {
          // 上传是「人在等」的交互场景：只试主模型（最多 30s），失败不触发换模型（换模型要 1 分钟以上，不如让用户手填情绪）
          const { shrinkImageDataUrl } = await import('./core/vision.ts');
          const shrunk = await shrinkImageDataUrl(dataUrl, 512);
          const img = shrunk.ok && shrunk.dataUrl ? shrunk.dataUrl : dataUrl;
          const { describeImageSmart } = await import('./core/visionfallback.ts');
          const d = await describeImageSmart(engine, img, undefined, { allowFallback: false });
          if (d.ok && d.text) {
            visionText = d.text.slice(0, 200);
            taggedBy = 'vision';
          }
        } catch {
          /* 视觉不可用：标签走规则，不影响入库 */
        }
      }
      const tagsOut = [...new Set(['上传', '表情包', ...(emotion ? [emotion] : []), ...askTags, ...nameTags])];
      const { ingestFromBytes } = await import('./core/gallery.ts');
      const up = await ingestFromBytes(engine, {
        bytes: buf,
        name: safeName,
        platform: 'platform3',
        tags: tagsOut,
        visionText: visionText || undefined,
        source: 'owner_manual',
      });
      const recTags = Array.isArray((up.record as { tags?: unknown } | undefined)?.tags)
        ? ((up.record as { tags: string[] }).tags)
        : tagsOut;
      json(
        res,
        200,
        up.ok
          ? { ok: true, id: up.id, duplicate: up.duplicate, sticker: up.record, taggedBy, tags: recTags, desc: visionText }
          : { ok: false, error: up.reason },
      );
      return true;
    }

    // 清理纯色测试图：只删 id 以 stk-gen- 开头且 source=generated 的（用户明确要求废弃）
    if (route === '/sticker/prune-test' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                        ;
      const list = await engine.store.loadStickers();
      const drop = list.filter((s) => String(s.id).startsWith('stk-gen-') && s.source === 'generated');
      if (b.dryRun) {
        json(res, 200, { ok: true, dryRun: true, willRemove: drop.length, ids: drop.map((s) => s.id) });
        return true;
      }
      const keep = list.filter((s) => !drop.includes(s));
      await engine.store.saveStickers(keep);
      const { rmSync } = await import('node:fs');
      const { join } = await import('node:path');
      rmSync(join(engine.store.memoryRoot, 'media_library', 'generated'), { recursive: true, force: true });
      json(res, 200, { ok: true, removed: drop.length, left: keep.length });
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/switches' && req.method === 'GET') {
      const sw = await engine.switches();
      // 以 settings 为准补齐/纠正（旧 switches.json 可能留着已废弃平台的 true）
      try {
        const v = (await engine.settings.load()).values;
        const app: Record<string, boolean> = { ...(sw.app ?? {}) };
        const type: Record<string, boolean> = { ...(sw.type ?? {}) };
        for (const k of ['platform3', 'platform1', 'platform2']) {
          const key = `proactive.app.${k}`;
          if (v[key] !== undefined) app[k] = v[key] === true;
        }
        for (const k of ['dm', 'comment', 'mentionReply', 'groupSpeak']) {
          const key = `proactive.type.${k}`;
          if (v[key] !== undefined) type[k] = v[key] === true;
        }
        sw.app = app;
        sw.type = type;
      } catch { /* 读不到设置就返回原值 */ }
      json(res, 200, sw);
      return true;
    }

    /* ---------------- 平台3 通道（对接协议）：事件、状态、自检 ---------------- */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* 全局状态聚合：顶部徽章每 2 秒轮询一次。
       只做「读现有状态并拼成一份」，不重复实现任何平台逻辑：
       平台3 走 channelStatus()，平台1内容走 platform1LoginState()，私信走 platform1ImStatus()，
       平台2沿用 /ingest/status 的 cookie 判定（runtime/platform2-cookie.txt，退而取设置里手动填的 cookie）。 */
    /* ---------------- 首次运行自检 / 缺依赖下载 ---------------- */
    if (route === '/setup/status' && req.method === 'GET') {
      const { checkSetup } = await import('./core/setup.ts');
      const v = (await engine.settings.load()).values;
      json(res, 200, await checkSetup(engine.store.memoryRoot, v));
      return true;
    }

    if (route === '/setup/install' && req.method === 'POST') {
      const body = (await readBody(req))                   ;
      const { installComponent } = await import('./core/setup.ts');
      const r = await installComponent(engine.store.memoryRoot, String(body.id ?? ''), engine.settings         );
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'setup', detail: { action: 'install', id: body.id, ok: r.ok, error: r.error ?? '' } }).catch(() => undefined);
      json(res, r.ok ? 200 : 500, r);
      return true;
    }

    if (route === '/setup/decline' && req.method === 'POST') {
      const { declineSetup } = await import('./core/setup.ts');
      const st = await declineSetup(engine.store.memoryRoot, engine.settings         , (d) => void engine.store.audit({ at: Date.now(), type: 'config', scope: 'setup', detail: d }).catch(() => undefined));
      json(res, 200, st);
      return true;
    }

    if (route === '/links/status' && req.method === 'GET') {
      try {
        const { linksStatus } = await import('./core/channels.ts');
        json(res, 200, { ok: true, links: linksStatus(), at: Date.now() });
      } catch (e) {
        json(res, 200, { ok: false, links: [], message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/status/all' && req.method === 'GET') {
      const { listChannels } = await import('./core/channels.ts');
      const v = (await engine.settings.load()).values;
      const caps = await listChannels(engine);
      const c3 = caps.find((c) => c.id === 'platform3');
      const c1 = caps.find((c) => c.id === 'platform1');
      const c2 = caps.find((c) => c.id === 'platform2');
      const c4 = caps.find((c) => c.id === 'platform4');
      const ownerText = (c: { available: boolean; detail?: string } | undefined) => (c?.available ? String(c.detail ?? '由连接器接管') : '未接入连接器（见 docs/CONNECTORS.md）');
      json(res, 200, {
        platform3: { connected: Boolean(c3?.available), clients: c3?.available ? 1 : 0, botUid: null, loggedIn: Boolean(c3?.available), risk: false, riskHint: '', enabled: platformOn(v, 'platform3'), note: ownerText(c3) },
        platform1: { content: { loggedIn: false, phase: c1?.available ? 'connector' : 'connector_missing', nickname: null }, im: { phase: c1?.available ? 'connector' : 'connector_missing', online: Boolean(c1?.available), account: null }, enabled: platformOn(v, 'platform1'), note: ownerText(c1) },
        platform2: { loggedIn: Boolean(c2?.available), account: null, code: null, note: ownerText(c2), enabled: platformOn(v, 'platform2') },
        platform4: { online: Boolean(c4?.available), installed: Boolean(c4?.available), adapter: 'connector', note: ownerText(c4), enabled: platformOn(v, 'platform4') },
        platforms: platformEnabledMap(v),
        at: Date.now(),
      });
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    // 证据接口：跑一次 平台3桥 get_cookies（默认 user.qzone.platform3.com），原始响应原样返回。
    // 只读，不发任何东西；用来核对「空间凭证到底有没有、长什么样」。
    /* [community] platform-channel route removed */

    if (route === '/vision/probe' && req.method === 'GET') {
      const cfg = await engine.settings.load();
      const v = cfg.values;
      const { probeMainVision, videoFramesSupported } = await import('./core/vision.ts');
      const r = await probeMainVision(
        {
          baseUrl: String(v['provider.baseUrl'] ?? ''),
          model: String(v['provider.model'] ?? ''),
          apiKey: cfg.secrets['provider.apiKey'] || undefined,
          timeoutMs: Number(v['provider.timeoutMs'] ?? 60000),
          maxTokens: 32,
        },
        join(engine.store.runtimeDir, 'vision-probe.json'),
      );
      const vid = await videoFramesSupported();
      json(res, 200, {
        ok: true,
        main: r,
        override: String(v['vision.mainOverride'] ?? 'auto'),
        visionProvider: {
          configured: Boolean(v['vision.provider.baseUrl'] && v['vision.provider.model']),
          baseUrl: String(v['vision.provider.baseUrl'] ?? ''),
          model: String(v['vision.provider.model'] ?? ''),
        },
        video: vid,
      });
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* ---------------- 平台3桥 启动路径（查到底） ---------------- */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    // 冷启动：后台跑 scripts/platform3bridge-boot.ps1（校验→修反连配置→拉起→等端口），**立刻返回**，
    // 之后客户端轮询 /connect/platform3bridge/boot-status。旧的 /connect/platform3bridge/launch 保留成同一个入口。
    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* ---------------- 平台1环境向导（内置插件自检 + 一键准备 + 状态轮询） ---------------- */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* 平台1环境 · Python 一键下载 + 启动官方安装（装完回页面点「重新检测」） */
    /* [community] platform-channel route removed */

    /* ---------------- 平台1扫码登录（接 platform1-toolkit 状态机） ---------------- */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* ==== 平台1 IM（platform1-im 私信通道） ==== */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    // 自检用：把一条「假入站」投进事件总线，验证身份判定/表情/画图整条链路（不碰真实推送）
    // 生产/正常使用默认关闭：不能让“模拟用户发来一条消息再让她回”成为可用功能。
    // 只有显式设置 DSH_ALLOW_PLATFORM1_SELFCHECK=1 的开发排查环境才放行。
    /* [community] platform-channel route removed */

    // 手动发一张图（走网页 /chat 上传 + 服务端落地校验）；也能给「发图到底通没通」做确定性自检
    /* [community] platform-channel route removed */

    // 手动发一个平台1收藏表情（原生收藏表情记录来自 media_library/stickers.json）
    /* [community] platform-channel route removed */

    // 排查用：直接发一条私信，回答「引擎生成了但发送失败」到底是哪一环（不做任何重试）
    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* 平台1网页通道自检：
       - 默认（GET /platform1/web-selftest）只读：起一个无窗口浏览器打开「发布」页读状态，不发任何东西。
       - ?upload=1：把本机一张成品图真正上传、填好文案，然后**停手不点发布**（发布不可逆，测试绝不该发出去）。
         跑两轮（?rounds=2）时第二轮会遇到「草稿里已有图」，正好覆盖「清空并重新上传」那条换图链路。 */
    /* [community] platform-channel route removed */

    /* ---------------- 原始存档（L0） ---------------- */

    if (route === '/archive' && req.method === 'GET') {
      const { readdir, stat } = await import('node:fs/promises');
      let files           = [];
      try {
        files = (await readdir(engine.store.archiveDir)).filter((f) => f.endsWith('.jsonl')).sort().reverse();
      } catch {
        files = [];
      }
      const days = await Promise.all(
        files.slice(0, 60).map(async (f) => {
          const full = join(engine.store.archiveDir, f);
          let size = 0;
          try {
            size = (await stat(full)).size;
          } catch {
            size = 0;
          }
          let lines = 0;
          try {
            lines = (await readFile(full, 'utf8')).split('\n').filter(Boolean).length;
          } catch {
            lines = 0;
          }
          return { day: f.replace('.jsonl', ''), file: full, bytes: size, records: lines };
        }),
      );
      json(res, 200, {
        ok: true,
        dir: engine.store.archiveDir,
        days,
        note: 'L0 只追加：每轮用户/助手原文（过闸后）按天写在这里，永不改写；检索不读它，只用于追溯与导出。',
      });
      return true;
    }

    if (route === '/archive/read' && req.method === 'GET') {
      const day = String(url.searchParams.get('day') ?? '').replace(/[^\d-]/g, '');
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 100)));
      if (!day) {
        json(res, 400, { ok: false, error: 'missing_day' });
        return true;
      }
      try {
        const raw = await readFile(join(engine.store.archiveDir, `${day}.jsonl`), 'utf8');
        const rows = raw
          .split('\n')
          .filter(Boolean)
          .slice(-limit)
          .map((l) => {
            try {
              return JSON.parse(l)           ;
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        json(res, 200, { ok: true, day, rows });
      } catch {
        json(res, 200, { ok: false, error: 'not_found' });
      }
      return true;
    }

    if (route === '/archive/export' && req.method === 'GET') {
      const day = String(url.searchParams.get('day') ?? '').replace(/[^\d-]/g, '');
      try {
        const raw = day
          ? await readFile(join(engine.store.archiveDir, `${day}.jsonl`), 'utf8')
          : (await Promise.all(
              (await import('node:fs/promises')).readdir(engine.store.archiveDir).then((fs) => fs.filter((f) => f.endsWith('.jsonl')).sort()).then((fs) => fs.map((f) => readFile(join(engine.store.archiveDir, f), 'utf8'))),
            )).join('');
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="persona-archive-${day || 'all'}.jsonl"`,
        });
        res.end(raw);
      } catch {
        json(res, 404, { ok: false, error: 'not_found' });
      }
      return true;
    }

    if (route === '/archive/clean' && req.method === 'POST') {
      const body = (await readBody(req))                                                 ;
      if (String(body.confirmText ?? '') !== '确认清理') {
        json(res, 400, { ok: false, error: 'confirm_required', hint: '需要输入「确认清理」四个字' });
        return true;
      }
      const days = Math.max(1, Number(body.beforeDays ?? 30));
      const cutoff = Date.now() - days * 86_400_000;
      const { readdir, unlink } = await import('node:fs/promises');
      let removed = 0;
      try {
        for (const f of await readdir(engine.store.archiveDir)) {
          if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
          const t = new Date(f.replace('.jsonl', '') + 'T00:00:00').getTime();
          if (t < cutoff) {
            await unlink(join(engine.store.archiveDir, f));
            removed++;
          }
        }
      } catch {
        /* ignore */
      }
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'archive', detail: { action: 'clean', beforeDays: days, removed } });
      json(res, 200, { ok: true, removed, beforeDays: days });
      return true;
    }

    /* ---------------- 主动行为 / 发布 / 报障 ---------------- */

    if (route === '/proactive/talk' && req.method === 'POST') {
      const { draftTalk } = await import('./core/outreach.ts');
      json(res, 200, await draftTalk(engine));
      return true;
    }

    if (route === '/proactive/dynamic' && req.method === 'POST') {
      const { draftDynamic } = await import('./core/outreach.ts');
      json(res, 200, await draftDynamic(engine));
      return true;
    }

    if (route === '/proactive/video-comment' && req.method === 'POST') {
      const body = (await readBody(req))                                        ;
      const { draftVideoComment } = await import('./core/outreach.ts');
      json(res, 200, await draftVideoComment(engine, body.platform === 'platform1' ? 'platform1' : 'platform2'));
      return true;
    }

    // 主动分享视频（真实发送：平台3 走 share 卡片，失败降级文本）；用于控制台自测与主动 tick
    /* [community] platform-channel route removed */

    // 手动触发一次主动 tick（自测社交直觉用：堵着/连发两条/创建者优先都能看日志）
    if (route === '/proactive/tick' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({})))                               ;
      json(res, 200, await engine.proactiveTick(Date.now(), { quietOverride: Boolean(body.quietOverride) }));
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/health/alerts' && req.method === 'GET') {
      const { healthSnapshot } = await import('./core/outreach.ts');
      const states = await healthSnapshot(engine);
      json(res, 200, { ok: true, states, allDown: states.every((s) => s.status !== 'ok') });
      return true;
    }

    if (route === '/health/alert' && req.method === 'POST') {
      const body = (await readBody(req))                                          ;
      // 该平台已被用户停用 → 不再为它发任何告警（防打扰的硬要求）
      const { platformOn, offReason } = await import('./core/platgate.ts');
      const plat = String(body.platform ?? 'unknown');
      if (!platformOn((await engine.settings.load()).values, plat)) {
        json(res, 200, { ok: false, skipped: offReason(plat) });
        return true;
      }
      const { raiseAlert } = await import('./core/outreach.ts');
      json(res, 200, await raiseAlert(engine, plat, String(body.detail ?? '')));
      return true;
    }

    if (route === '/sticker/stats' && req.method === 'GET') {
      const { stickerStats } = await import('./core/stickers.ts');
      json(res, 200, { ok: true, ...(await stickerStats(engine)) });
      return true;
    }

    // 表情包为什么没发出去：把素材库分布、概率、人设偏好、闸门、一次真实决策全摊开
    if (route === '/sticker/diagnose' && req.method === 'GET') {
      const v = (await engine.settings.load()).values;
      const list = await engine.store.loadStickers();
      const byPlatform                         = {};
      for (const s of list) byPlatform[s.platform] = (byPlatform[s.platform] ?? 0) + 1;
      const persona = await (await import('./core/persona-presets.ts')).appliedStickerPreference(engine);
      const plan = await engine.decideReplySticker({ platform: 'platform3', replyText: '这个我真有点无语', contextText: '今天好累', scope: 'private', attachProb: 1 });
      json(res, 200, {
        ok: true,
        library: { total: list.length, byPlatform, withUrl: list.filter((s) => String(s.url || s.ref || '').startsWith('http')).length },
        prob: {
          attachMin: Number(v['proactive.stickerProbMin'] ?? 0.25),
          attachMax: Number(v['proactive.stickerProbMax'] ?? 0.35),
          emojiOnly: Number(v['sticker.emojiOnlyProb'] ?? 0.15),
          requireEmotionMatch: v['sticker.requireEmotionMatch'] !== false,
        },
        persona,
        gates: {
          privacyNoticeBlockSticker: true,
          autoSendPlatforms: ['platform3', 'platform1', 'platform2'],
          note: '平台3 走 对接协议 图片消息段；平台1优先发原生收藏表情、否则走 IM 图片；平台2走图床上传后私信图片。三端都能真发，不再"只做决策"',
        },
        samplePlan: plan ? { sticker: plan.sticker?.id ?? null, emojiOnly: plan.emojiOnly, emotion: plan.emotion, why: plan.why, score: plan.score, candidates: plan.candidates } : null,
      });
      return true;
    }

    // 强制测试：绕开概率，直接发一张图（真发），把投递结果带回来
    if (route === '/sticker/send-test' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({})))                                                      ;
      const platform = String(body.platform ?? 'platform3');
      const uid = String(body.uid ?? '').trim();
      const v = (await engine.settings.load()).values;
      const targetUid = uid || String(v['creator.platform3.uid'] ?? '');
      if (!targetUid) {
        json(res, 200, { ok: false, reason: '缺少 uid（也没配 creator.platform3.uid）' });
        return true;
      }
      const plan = await engine.decideReplySticker({ platform, replyText: String(body.text ?? '这个我真有点无语'), contextText: '哈哈哈', scope: 'private', attachProb: 1 });
      if (!plan?.sticker) {
        json(res, 200, { ok: false, reason: '决策没选中任何素材（看 why）', plan: plan ? { why: plan.why, emotion: plan.emotion, candidates: plan.candidates } : null });
        return true;
      }
      const delivered = await engine.sendReplySticker({ uid: targetUid, scope: 'private' }, platform, plan.sticker);
      await engine.store.audit({ at: Date.now(), type: 'evolve', scope: 'sticker', detail: { action: 'force-test', platform, uid: targetUid, sticker: plan.sticker.id, ok: delivered.ok, error: delivered.error ?? null } });
      json(res, 200, { ok: Boolean(delivered.ok), sticker: plan.sticker.id, why: plan.why, delivered });
      return true;
    }

    if (route === '/sticker/ingest' && req.method === 'POST') {
      const body = (await readBody(req))                                                                                               ;
      const { ingestSticker } = await import('./core/stickers.ts');
      json(res, 200, await ingestSticker(engine, {
        platform: String(body.platform ?? 'platform3'),
        ref: String(body.ref ?? ''),
        tags: Array.isArray(body.tags) ? body.tags : [],
        fromScope: body.fromScope,
        fromUser: body.fromUser,
      }));
      return true;
    }

    if (route === '/sticker/retag' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({})))                                           ;
      const { retagStickers } = await import('./core/stickers.ts');
      json(res, 200, await retagStickers(engine, { limit: Number(body?.limit ?? 50), useVision: body?.useVision !== false }));
      return true;
    }

    if (route === '/sticker/send' && req.method === 'POST') {
      const body = (await readBody(req))                                                                                     ;
      const { pickSticker, providerFor, shouldSticker } = await import('./core/stickers.ts');
      const list = await engine.store.loadStickers();
      if (!list.length) {
        json(res, 200, { ok: false, error: 'empty_library', note: '素材库为空不发，不临时生成' });
        return true;
      }
      if (!shouldSticker(false)) {
        json(res, 200, { ok: false, error: 'probability_skip' });
        return true;
      }
      const st = pickSticker(list, body.lastId);
      if (!st) {
        json(res, 200, { ok: false, error: 'no_candidate' });
        return true;
      }
      const r = await providerFor(String(body.platform ?? 'platform3')).send(engine, { uid: String(body.uid ?? ''), scope: body.scope }, st);
      json(res, 200, { ...r, sticker: st.id, ref: st.ref });
      return true;
    }

    if (route === '/influence' && req.method === 'GET') {
      const { influenceSummary } = await import('./core/influence.ts');
      json(res, 200, { ok: true, ...(await influenceSummary(engine.store.memoryRoot)) });
      return true;
    }

    if (route === '/influence/reset' && req.method === 'POST') {
      const { InfluenceBook } = await import('./core/influence.ts');
      const r = await new InfluenceBook(engine.store.memoryRoot).resetNonCreator();
      await engine.store.audit({ at: Date.now(), type: 'config', scope: 'influence', detail: { action: 'reset-non-creator', ...r } });
      json(res, 200, { ok: true, ...r });
      return true;
    }

    /* ---------------- 人格预设 ---------------- */

    if (route === '/presets' && req.method === 'GET') {
      const { listPresets } = await import('./core/persona-presets.ts');
      const kernel = await engine.persona.load();
      // engine 传入后才合并用户自建人格（无 engine = 仅内置，兼容旧调用）
      json(res, 200, { ok: true, presets: listPresets(engine), current: kernel.name || '', kernelVersion: kernel.version });
      return true;
    }

    if (route === '/presets/apply' && req.method === 'POST') {
      const body = (await readBody(req))                   ;
      const { applyPreset } = await import('./core/persona-presets.ts');
      const applied = await applyPreset(engine, String(body.id ?? ''));
      // 模块四：切人格立刻切换情绪/疲劳（状态按 persona 拆分，不继承上一个角色）
      try {
        await (engine                                                           ).reloadPersonaState?.();
      } catch {
        /* 状态重载失败不影响切换 */
      }
      json(res, 200, applied);
      return true;
    }

    // 每个人格的形象参考图：前端把图片转成 dataURL 传上来，落盘到 <memoryRoot>/runtime/avatars/<presetId>.<ext>
    if (route === '/persona/avatar' && (req.method === 'POST' || req.method === 'GET')) {
      if (req.method === 'GET') {
        const pid = String(url.searchParams.get('presetId') ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
        const v0 = (await engine.settings.load()).values;
        const av = v0['persona.avatars'];
        const map0 = av && typeof av === 'object' ? (av as Record<string, unknown>) : {};
        const p = pid ? String(map0[pid] ?? '').trim() : '';
        if (!p) {
          json(res, 404, { ok: false, error: 'no_avatar' });
          return true;
        }
        try {
          const buf = await readFile(p);
          const lower = p.toLowerCase();
          const mime = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg' : lower.endsWith('.webp') ? 'image/webp' : 'image/png';
          res.writeHead(200, { 'content-type': mime, 'content-length': String(buf.length), 'cache-control': 'no-store' });
          res.end(buf);
        } catch {
          json(res, 404, { ok: false, error: 'file_read_failed' });
        }
        return true;
      }
      const b = (await readBody(req, 12 * 1024 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const presetId = String(b.presetId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
      const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl ?? ''));
      if (!presetId || !m) {
        json(res, 400, { ok: false, error: 'bad_input', message: '需要一个 presetId 和 png/jpg/webp 图片' });
        return true;
      }
      try {
        const dir = join(engine.store.memoryRoot, 'runtime', 'avatars');
        await mkdir(dir, { recursive: true });
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
        const file = join(dir, `${presetId}.${ext}`);
        const buf = Buffer.from(m[2], 'base64');
        await writeFile(file, buf);
        const v = (await engine.settings.load()).values;
        const avatars = { ...(v['persona.avatars'] && typeof v['persona.avatars'] === 'object' ? (v['persona.avatars'] as Record<string, unknown>) : {}) };
        avatars[presetId] = file;
        await engine.settings.patch({ 'persona.avatars': avatars });
        json(res, 200, { ok: true, presetId, path: file, bytes: buf.length });
      } catch (e) {
        json(res, 500, { ok: false, error: 'avatar_write_failed', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    // 用户自建人格：校验长度 → 落 <memoryRoot>/persona-presets → 绑定音色/模型 → 立刻生效
    if (route === '/persona/presets/create' && req.method === 'POST') {
      const b = (await readBody(req, 1024 * 1024).catch(() => ({})))                           ;
      try {
        const { createUserPreset } = await import('./core/persona-presets.ts');
        const r = await createUserPreset(engine, {
          name: String(b.name ?? ''),
          identity: String(b.identity ?? ''),
          personality: String(b.personality ?? ''),
          traits: b.traits,
          speech: String(b.speech ?? ''),
          creatorAddress: String(b.creatorAddress ?? ''),
          interests: b.interests,
          boundaries: b.boundaries,
          providerId: String(b.providerId ?? ''),
          voiceId: String(b.voiceId ?? ''),
          sourceText: String(b.sourceText ?? ''),
        });
        json(res, r.ok ? 200 : 400, r);
      } catch (err) {
        json(res, 500, { ok: false, error: 'create_preset_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    // 编辑既有预设（内置 4 个也能改）：写 <memoryRoot>/persona-presets/<id>.json 覆盖文件，
    // 内置 src/presets/*.json 不动；保存后可选择立即 apply。
    if (route === '/persona/presets/update' && req.method === 'POST') {
      const b = (await readBody(req, 1024 * 1024).catch(() => ({})))                           ;
      try {
        const { updatePreset } = await import('./core/persona-presets.ts');
        const r = await updatePreset(engine, String(b.id ?? ''), {
          name: String(b.name ?? ''),
          identity: String(b.identity ?? ''),
          personality: String(b.personality ?? ''),
          traits: b.traits,
          speech: String(b.speech ?? ''),
          creatorAddress: String(b.creatorAddress ?? ''),
          interests: b.interests,
          boundaries: b.boundaries,
          providerId: String(b.providerId ?? ''),
          voiceId: String(b.voiceId ?? ''),
          sourceText: String(b.sourceText ?? ''),
        });
        json(res, r.ok ? 200 : 400, r);
      } catch (err) {
        json(res, 500, { ok: false, error: 'update_preset_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    // AI 一键提取人格：交给主模型（engine.draftPersonaFromText），失败如实回「请手动填写」
    if (route === '/persona/extract' && req.method === 'POST') {
      const b = (await readBody(req, 64 * 1024).catch(() => ({})))                     ;
      const text = String(b.text ?? '').trim();
      if (text.length < 10) {
        json(res, 400, { ok: false, error: 'text_too_short', message: '先粘贴一段人设描述（至少 10 个字）' });
        return true;
      }
      try {
        const r = await engine.draftPersonaFromText(text.slice(0, 4000));
        const good = r?.ok === true;
        json(res, 200, {
          ok: good,
          source: r?.source ?? (good ? 'model' : undefined),
          fields: r?.fields,
          warnings: r?.warnings ?? [],
          error: good ? undefined : (r?.error ?? 'extract_failed'),
          message: good ? undefined : (r?.message || '自动提取失败，请手动填写'),
        });
      } catch (err) {
        json(res, 200, {
          ok: false,
          error: 'extract_failed',
          message: '自动提取失败，请手动填写',
          warnings: [],
          detail: (err         )?.message ?? String(err),
        });
      }
      return true;
    }

    /* ---------------- 实时监控（dashboard） ----------------
       只读转发：数值全部由 core 的 dashboard() 给，控制台不合成任何指标。 */
    const ext = engine                        ;

    // 全局悬浮说明：唯一事实来源 src/assets/ui-tooltips.json（前端不硬编码文案）
    // 2026-11-27：原来读 ../docs/…，而 docs/ 不在 npm 发布白名单 —— 装完包所有悬浮说明变空。
    if (route === '/ui/tooltips' && req.method === 'GET') {
      try {
        const { readFile } = await import('node:fs/promises');
        const f = new URL('../src/assets/ui-tooltips.json', import.meta.url);
        const raw = await readFile(f, 'utf8');
        json(res, 200, JSON.parse(raw));
      } catch (err) {
        json(res, 200, { version: 1, tips: {}, error: (err         )?.message ?? 'tooltips_unavailable' });
      }
      return true;
    }

    // 3D 星云数据：只读 store/runtime，不调用任何模型
    if (route === '/graph' && req.method === 'GET') {
      try {
        const url = new URL(req.url ?? '/', 'http://x');
        const limit = Math.max(40, Math.min(300, Number(url.searchParams.get('limit') ?? 220)));
        const mem = (await engine.store.scanAllMemory()).filter((m) => !m.cold && !m.superseded_by);
        const topMem = mem.sort((a, b) => Number(b.w0 ?? 0) - Number(a.w0 ?? 0) || Number(b.mention_time ?? 0) - Number(a.mention_time ?? 0)).slice(0, limit);
        const { PersonBook } = await import('./core/persons.ts');
        const persons = await new PersonBook(engine.store.memoryRoot).cards();
        const nodes                                 = [{ id: 'core', type: 'core', label: '中枢' }];
        const links                                 = [];
        const platforms = ['platform3', 'platform1', 'platform2'];
        for (const p of platforms) nodes.push({ id: `platform:${p}`, type: 'platform', label: p.toUpperCase(), platform: p });
        const personNodes                                                       = [];
        for (const p of persons) {
          if (String(p.status ?? '') === 'merged') continue;
          const id = `person:${p.personId}`;
          nodes.push({ id, type: 'person', label: String(p.displayAlias ?? p.uid ?? p.personId).slice(0, 24), platform: String(p.platform ?? 'platform3'), status: String(p.status ?? '') });
          personNodes.push({ id, uid: String(p.uid ?? ''), platform: String(p.platform ?? 'platform3') });
          links.push({ source: id, target: 'core', kind: 'person', weight: 1 });
        }
        for (const m of topMem) {
          nodes.push({
            id: m.id,
            type: 'memory',
            label: String(m.text).slice(0, 46),
            kind: m.kind,
            weight: Number(m.w0 ?? 0),
            recall: Number(m.recall_count ?? 0),
            at: Number(m.mention_time ?? 0),
            platform: String(m.scope_id ?? '').split(':')[0] || 'platform3',
          });
        }
        const ids = new Set(topMem.map((m) => m.id));
        // 共激活边（runtime/co-activation.json）
        try {
          const { readFile } = await import('node:fs/promises');
          const raw = JSON.parse(await readFile(join(engine.store.runtimeDir, 'co-activation.json'), 'utf8'))                          ;
          for (const [k, w] of Object.entries(raw)) {
            const [a, b] = k.split('|');
            if (a && b && ids.has(a) && ids.has(b)) links.push({ source: a, target: b, kind: 'coact', weight: Number(w) || 1 });
          }
        } catch {
          /* 还没有共激活 */
        }
        // 记忆 ↔ 人物/平台
        for (const m of topMem) {
          const hit = personNodes.find((p) => p.uid && String(m.subject_id ?? '') === p.uid);
          if (hit) links.push({ source: m.id, target: hit.id, kind: 'mention', weight: 1 });
          const plat = String(m.scope_id ?? '').split(':')[0];
          if (platforms.includes(plat)) links.push({ source: m.id, target: `platform:${plat}`, kind: 'platform', weight: 1 });
        }
        json(res, 200, { ok: true, at: Date.now(), nodes, links, stats: { memories: topMem.length, persons: personNodes.length, platforms: platforms.length, edges: links.length } });
      } catch (err) {
        json(res, 200, { ok: false, error: 'graph_failed', message: (err         )?.message ?? String(err), nodes: [], links: [] });
      }
      return true;
    }

    if (route === '/dashboard' && req.method === 'GET') {
      if (typeof ext.dashboard !== 'function') {
        json(res, 200, { ok: false, error: 'dashboard_unavailable', message: '后端还没有 dashboard()' });
        return true;
      }
      try {
        const d = await ext.dashboard();
        json(res, 200, d && typeof d === 'object' ? d : { ok: false, error: 'dashboard_empty', message: 'dashboard 返回空' });
      } catch (err) {
        json(res, 200, {
          ok: false,
          error: 'dashboard_failed',
          message: (err         )?.message ?? String(err),
        });
      }
      return true;
    }

    /* ---------------- 自主能动性（idle / 视频理解） ---------------- */
    /* [community] platform-channel route removed */
    /* [community] platform-channel route removed */
    /* [community] platform-channel route removed */
    /* [community] platform-channel route removed */
    /* [community] platform-channel route removed */

    if (route === '/proactive/unlock' && req.method === 'POST') {
      try {
        const r = await (engine                                                          ).proactiveUnlock();
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'unlock_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/proactive/manual' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                                              ;
      const platform = b.platform ?? 'platform3';
      try {
        const r = await (engine                                                                               ).proactiveManual(platform, b.text);
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'manual_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }
    if (route === '/idle/think' && req.method === 'POST') {
      // 手动触发一次「发呆思考」：用来验证主模型在线时她真的会想事，也给排查用
      if (typeof (ext as unknown as { idleThink?: unknown }).idleThink !== 'function') {
        json(res, 200, { ok: false, error: 'idle_think_unavailable' });
        return true;
      }
      try {
        const r = await (ext as unknown as { idleThink: (o?: { force?: boolean }) => Promise<Record<string, unknown>> }).idleThink({ force: true });
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'idle_think_failed', message: (err as Error)?.message ?? String(err) });
      }
      return true;
    }
    if (route === '/idle/tick' && req.method === 'POST') {
      if (typeof (ext                                     ).idleTick !== 'function') {
        json(res, 200, { ok: false, error: 'idle_unavailable' });
        return true;
      }
      const b = (await readBody(req).catch(() => ({})))                                         ;
      try {
        const r = await (ext                                                                                      ).idleTick(b.force !== false, { dryRun: b.dryRun === true });
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'idle_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/idle/status' && req.method === 'GET') {
      const fn = (ext                                             ).idleStatus;
      json(res, 200, typeof fn === 'function' ? (fn.call(ext)                           ) : { ok: false, error: 'idle_unavailable' });
      return true;
    }

    // 表达欲打分 / 发动态 dry-run（验收：不再有写死次数，只看 PAD × 驱力 × 人格）
    if (route === '/expression/desire' && req.method === 'GET') {
      const fn = (ext                                                                    ).evaluateExpressionDesire;
      json(res, 200, typeof fn === 'function' ? await fn.call(ext) : { ok: false, error: 'expression_unavailable' });
      return true;
    }
    if (route === '/expression/dry-run' && req.method === 'POST') {
      const fn = (ext                                                                                 ).expressDynamic;
      const b = (await readBody(req).catch(() => ({})))                        ;
      json(res, 200, typeof fn === 'function' ? await fn.call(ext, { dryRun: b.dryRun !== false }) : { ok: false, error: 'expression_unavailable' });
      return true;
    }
    if (route === '/expression/card' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                     ;
      const { renderTextCardPng } = await import('./core/outreach.ts');
      json(res, 200, await renderTextCardPng(engine, String(b.text ?? '今天心情不错，随便记一笔。')));
      return true;
    }
    if (route === '/inbound/status' && req.method === 'GET') {
      const fn = (ext                                                ).inboundStatus;
      json(res, 200, typeof fn === 'function' ? (fn.call(ext)                           ) : { ok: false, error: 'queue_unavailable' });
      return true;
    }

    // 手动触发一次「刷视频」：真拉 平台2/平台1内容 → 人格写观后感 → 写记忆（真机验证入口）
    if (route === '/watch/now' && req.method === 'POST') {
      if (typeof (ext                                             ).watchRandomVideo !== 'function') {
        json(res, 200, { ok: false, error: 'watch_unavailable' });
        return true;
      }
      try {
        const b = (await readBody(req).catch(() => ({})))                         ;
        const plat = b.platform === 'platform1' ? 'platform1' : 'platform2';
        const r = await (ext                                                                                   ).watchRandomVideo(plat);
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'watch_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    // 手动触发一次白日复盘（真机验证入口）
    if (route === '/review/now' && req.method === 'POST') {
      if (typeof (ext                                          ).daytimeReview !== 'function') {
        json(res, 200, { ok: false, error: 'review_unavailable' });
        return true;
      }
      try {
        const r = await (ext                                                        ).daytimeReview();
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'review_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    /* ---------------- 语音：总开关 + 动态显存调度 ---------------- */
    if (route === '/voice/asr-test' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                     ;
      try {
        const { transcribeAudio } = await import('./core/asr.ts');
        json(res, 200, await transcribeAudio(engine, String(b.path ?? '')));
      } catch (err) {
        json(res, 200, { ok: false, error: 'asr_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/voices' && req.method === 'GET') {
      const { listVoices } = await import('./core/voices.ts');
      json(res, 200, { ok: true, voices: listVoices(engine) });
      return true;
    }

    // 合成产物（wav/mp3）：只从 media_library/voice 读，文件名白名单，支持 HEAD 与 Range
    if (route.startsWith('/voice/audio/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let name = '';
      try {
        name = decodeURIComponent(route.slice('/voice/audio/'.length));
      } catch {
        name = '';
      }
      if (!/^[A-Za-z0-9._-]+\.(wav|mp3)$/.test(name)) {
        json(res, 400, { ok: false, error: 'bad_audio_name', message: '只允许 media_library/voice 下的 wav/mp3 文件名' });
        return true;
      }
      const file = join(engine.store.memoryRoot, 'media_library', 'voice', name);
      try {
        const body = await readFile(file);
        const total = body.length;
        const type = /\.mp3$/i.test(name) ? 'audio/mpeg' : 'audio/wav';
        const rangeM = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers?.range ?? ''));
        if (rangeM && (rangeM[1] || rangeM[2])) {
          // Range：浏览器 <audio> 拖动进度用；不合法就退回整段
          let start = rangeM[1] ? Number(rangeM[1]) : total - Number(rangeM[2]);
          let end = rangeM[1] && rangeM[2] ? Number(rangeM[2]) : total - 1;
          start = Math.max(0, Math.min(start, total - 1));
          end = Math.max(start, Math.min(end, total - 1));
          res.writeHead(206, {
            'content-type': type,
            'content-length': String(end - start + 1),
            'content-range': `bytes ${start}-${end}/${total}`,
            'accept-ranges': 'bytes',
            'cache-control': 'no-store',
          });
          res.end(req.method === 'HEAD' ? undefined : body.subarray(start, end + 1));
          return true;
        }
        res.writeHead(200, {
          'content-type': type,
          'content-length': String(total),
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      } catch {
        json(res, 404, { ok: false, error: 'audio_not_found', name });
      }
      return true;
    }

    // 单句试听（固定音色）：{voiceId,text?,emotion?} → voicePreview
    if (route === '/voice/preview' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                                         ;
      const voiceId = String(b.voiceId ?? '').trim();
      if (!voiceId) {
        json(res, 400, { ok: false, error: 'missing_voiceId', message: '缺少 voiceId' });
        return true;
      }
      try {
        const mod = (await import('./core/voice.ts'))                
                                                                                                                                             
         ;
        if (typeof mod.voicePreview !== 'function') {
          json(res, 200, { ok: false, error: 'voice_preview_unavailable', message: 'voice.ts 还没有 voicePreview()', voiceId, segments: [] });
          return true;
        }
        const r = await mod.voicePreview(engine, {
          voiceId,
          text: b.text ? String(b.text) : undefined,
          emotion: b.emotion ? String(b.emotion) : undefined,
          // 用户主动试听：即使语音总开关关闭也合成（force 只对显式试听/克隆生效）
          force: true,
        });
        json(res, 200, {
          ok: r?.ok === true,
          url: r?.ok && r?.file ? '/api/voice/audio/' + basename(r.file) : undefined,
          file: r?.file,
          ms: r?.ms ?? 0,
          voiceId,
          segments: r?.segments ?? [],
          error: r?.error,
        });
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_preview_failed', message: (err         )?.message ?? String(err), voiceId, segments: [] });
      }
      return true;
    }

    // 逐句合成（真人对话式）：{voiceId?, segments:[{emotion,text}]}；≤12 段、≤400 字，超限截断
    if (route === '/voice/speak' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                            ;
      const { clampSpeakSegments } = await import('./core/voice-clone.ts');
      const { segments, warnings } = clampSpeakSegments(b.segments);
      if (!segments.length) {
        json(res, 400, { ok: false, error: 'no_segments', message: 'segments 为空', segments: [], warnings });
        return true;
      }
      try {
        const mod = (await import('./core/voice.ts'))                
                                
                      
                                                        
                                     
                                          
         ;
        if (typeof mod.voiceSpeakSegments !== 'function') {
          json(res, 200, { ok: false, error: 'voice_speak_unavailable', message: 'voice.ts 还没有 voiceSpeakSegments()', segments: [], warnings });
          return true;
        }
        const r = await mod.voiceSpeakSegments(engine, segments, { voiceId: String(b.voiceId ?? '').trim() || undefined });
        const errText = String(r?.error ?? '');
        const timeoutMsg = /timeout/i.test(errText) || /abort/i.test(errText) ? '嗓子哑了，先打字吧' : undefined;
        json(res, 200, {
          ok: r?.ok === true,
          url: r?.ok && r?.file ? '/api/voice/audio/' + basename(r.file) : undefined,
          file: r?.file,
          ms: r?.ms ?? 0,
          segments: r?.segments ?? [],
          error: r?.error,
          message: timeoutMsg,
          warnings,
        });
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_speak_failed', message: (err         )?.message ?? String(err), segments: [], warnings });
      }
      return true;
    }

    // 克隆：起 job（后台串行推进 4 个阶段），状态由 /voice/clone/status 轮询
    if (route === '/voice/clone/start' && req.method === 'POST') {
      // 12MB 音频 base64 后 ~16MB，默认 2MB 上限不够
      const b = (await readBody(req, 20 * 1024 * 1024).catch(() => ({})))                                       ;
      const { startCloneJob } = await import('./core/voice-clone.ts');
      try {
        json(res, 200, startCloneJob(engine, { name: String(b.name ?? ''), dataUrl: String(b.dataUrl ?? '') }));
      } catch (err) {
        json(res, 200, { ok: false, error: 'clone_start_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/clone/status' && req.method === 'GET') {
      const { getCloneJob } = await import('./core/voice-clone.ts');
      const id = String(url.searchParams.get('id') ?? '');
      const v = getCloneJob(id);
      if (!v) {
        json(res, 404, { ok: false, jobId: id, stage: 'error', percent: 0, message: '任务不存在或已过期（10 分钟）', error: 'job_not_found' });
        return true;
      }
      json(res, 200, v);
      return true;
    }

    // 保存克隆出来的音色（pending → 正式条目）
    if (route === '/voice/voices/save' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                   ;
      const id = String(b.id ?? '').trim();
      if (!id) {
        json(res, 400, { ok: false, error: 'missing_id' });
        return true;
      }
      try {
        const mod = (await import('./core/voices.ts'))                
                                                               
         ;
        if (typeof mod.savePendingVoice !== 'function') {
          json(res, 200, { ok: false, error: 'voice_save_unavailable', message: 'voices.ts 还没有 savePendingVoice()' });
          return true;
        }
        const v = await Promise.resolve(mod.savePendingVoice(engine, id));
        if (!v) {
          json(res, 404, { ok: false, error: 'voice_not_found', id });
          return true;
        }
        json(res, 200, { ok: true, voice: v });
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_save_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/voices/upload' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                       ;
      const m = /^data:(audio\/(?:wav|mpeg|mp3|mp4|ogg|webm|x-m4a));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(b.dataUrl ?? ''));
      if (!m) {
        json(res, 200, { ok: false, error: 'bad_audio_data', message: '只支持 wav/mp3/m4a/ogg/webm 音频' });
        return true;
      }
      const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
      if (buf.length < 1000 || buf.length > 12 * 1024 * 1024) {
        json(res, 200, { ok: false, error: 'audio_size', message: '音频需在 1KB–12MB 之间' });
        return true;
      }
      const ext = m[1].includes('wav') ? 'wav' : m[1].includes('mpeg') || m[1].includes('mp3') ? 'mp3' : m[1].includes('ogg') ? 'ogg' : 'm4a';
      try {
        const { registerVoice } = await import('./core/voices.ts');
        const r = await registerVoice(engine, String(b.name ?? '新音色'), buf, ext);
        json(res, 200, { ok: true, voice: r });
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_upload_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/persona/voice' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                           ;
      const presetId = String(b.presetId ?? '').trim();
      if (!presetId) {
        json(res, 400, { ok: false, error: 'missing_presetId' });
        return true;
      }
      const cur = await engine.settings.load();
      let map                         = {};
      try {
        map = typeof cur.values['persona.voiceBindings'] === 'string' ? JSON.parse(String(cur.values['persona.voiceBindings'])) : ((cur.values['persona.voiceBindings']                          ) ?? {});
      } catch {
        map = {};
      }
      map[presetId] = String(b.voiceId ?? '');
      const r = await engine.settings.patch({ 'persona.voiceBindings': map }, cur.revision);
      json(res, 200, { ...r, voiceBindings: map });
      return true;
    }

    if (route === '/voice/status' && req.method === 'GET') {
      try {
        const { voiceStatus } = await import('./core/voice.ts');
        json(res, 200, await voiceStatus(engine));
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_status_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    /* ---------------- ChatTTS 一键部署（AGPL 隔离安装器） ---------------- */
    if (route === '/voice/chattts/setup-status' && req.method === 'GET') {
      try {
        const { chatttsSetupStatus } = await import('./core/voice-chattts-setup.ts');
        json(res, 200, await chatttsSetupStatus(engine));
      } catch (err) {
        json(res, 200, { ok: false, error: 'chattts_setup_status_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/chattts/setup/start' && req.method === 'POST') {
      try {
        const { startChatttsInstall } = await import('./core/voice-chattts-setup.ts');
        const r = await startChatttsInstall(engine);
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'chattts_setup_start_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/test' && req.method === 'POST') {
      const b = (await readBody(req).catch(() => ({})))                                                                       ;
      try {
        const { voiceSpeak } = await import('./core/voice.ts');
        const r = await voiceSpeak(engine, String(b.text ?? '你好，这是一条语音测试。'), { emotion: b.emotion });
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/voice/idle-tick' && req.method === 'POST') {
      try {
        const { voiceIdleTick } = await import('./core/voice.ts');
        json(res, 200, await voiceIdleTick(engine));
      } catch (err) {
        json(res, 200, { ok: false, error: 'voice_idle_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    /* ---------------- 人格绑定：每个预设一个大模型 + 记忆深度绑定 ---------------- */

    if (route === '/persona/bindings' && req.method === 'GET') {
      if (typeof ext.personaBindings !== 'function') {
        json(res, 200, { ok: false, error: 'bindings_unavailable', message: '后端还没有 personaBindings()', bindings: {} });
        return true;
      }
      try {
        const b = await ext.personaBindings();
        // 兼容两种返回：{ok,bindings:{...}} 或直接 {presetId:{...}}
        const bag = b && typeof b === 'object' ? (b                          ) : {};
        const bindings =
          bag.bindings && typeof bag.bindings === 'object'
            ? bag.bindings
            : b && typeof b === 'object'
              ? (b                           )
              : {};
        json(res, 200, { ok: true, bindings });
      } catch (err) {
        json(res, 200, {
          ok: false,
          error: 'bindings_failed',
          message: (err         )?.message ?? String(err),
          bindings: {},
        });
      }
      return true;
    }

    if (route === '/persona/provider' && req.method === 'POST') {
      const body = (await readBody(req))                                              ;
      const presetId = String(body.presetId ?? '');
      const providerId = String(body.providerId ?? ''); // 空串 = 解绑，用全局默认
      if (!presetId) {
        json(res, 400, { ok: false, error: 'missing_presetId', message: '缺少 presetId' });
        return true;
      }
      if (typeof ext.setPersonaBinding !== 'function') {
        json(res, 200, { ok: false, error: 'binding_unavailable', message: '后端还没有 setPersonaBinding()' });
        return true;
      }
      try {
        const r = await ext.setPersonaBinding({ presetId, providerId });
        const ok = !!(r && r.ok);
        json(res, ok ? 200 : 400, {
          ok,
          error: ok ? undefined : (r?.error ?? 'binding_failed'),
          message: ok ? undefined : (r?.message ?? '绑定保存失败'),
          presetId,
          providerId,
        });
      } catch (err) {
        json(res, 500, { ok: false, error: 'binding_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/persona/memory-bind' && req.method === 'POST') {
      const body = (await readBody(req))                                         ;
      const presetId = String(body.presetId ?? '');
      if (!presetId) {
        json(res, 400, { ok: false, error: 'missing_presetId', message: '缺少 presetId' });
        return true;
      }
      const memoryBind = body.bind === true; // 只认明确的 true
      if (typeof ext.setPersonaBinding !== 'function') {
        json(res, 200, { ok: false, error: 'binding_unavailable', message: '后端还没有 setPersonaBinding()' });
        return true;
      }
      try {
        const r = await ext.setPersonaBinding({ presetId, memoryBind });
        const ok = !!(r && r.ok);
        json(res, ok ? 200 : 400, {
          ok,
          error: ok ? undefined : (r?.error ?? 'binding_failed'),
          message: ok ? undefined : (r?.message ?? '绑定保存失败'),
          presetId,
          memoryBind,
        });
      } catch (err) {
        json(res, 500, { ok: false, error: 'binding_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    /* 唤醒本地模型：core 侧一次调用内部最多等 60s，返回即加载完（UI 侧自己限 15s） */
    if (route === '/provider/warm' && req.method === 'POST') {
      const body = (await readBody(req))                           ;
      const providerId = String(body.providerId ?? '');
      if (!providerId) {
        json(res, 400, { ok: false, error: 'missing_providerId', message: '缺少 providerId' });
        return true;
      }
      if (typeof ext.warmProvider !== 'function') {
        json(res, 200, { ok: false, error: 'warm_unavailable', message: '后端还没有 warmProvider()' });
        return true;
      }
      try {
        const r = await ext.warmProvider(providerId);
        json(res, 200, r && typeof r === 'object' ? r : { ok: false, error: 'warm_empty', message: '唤醒返回空' });
      } catch (err) {
        json(res, 500, { ok: false, error: 'warm_failed', message: (err         )?.message ?? String(err) });
      }
      return true;
    }

    /* ---------------- 主动自动开关状态 ---------------- */

    if (route === '/proactive/state' && req.method === 'GET') {
      const props = await engine.listProposals();
      const v = (await engine.settings.load()).values;
      const { proactiveStatus } = await import('./core/channels.ts');
      let runs            = [];
      try {
        const raw = await readFile(join(engine.store.runtimeDir, 'proactive-run.jsonl'), 'utf8');
        runs = raw.trim().split('\n').filter(Boolean).slice(-10).map((l) => {
          try {
            return JSON.parse(l)           ;
          } catch {
            return null;
          }
        }).filter(Boolean);
      } catch {
        runs = [];
      }
      json(res, 200, {
        ok: true,
        mode: String(v['proactive.mode'] ?? 'propose_only'),
        auto: v['proactive.auto'] === true,
        intervalMin: Number(v['proactive.intervalMin'] ?? 30),
        threshold: Number(v['proactive.scoreThreshold'] ?? 0.35),
        quietHours: String(v['proactive.quietHours'] ?? '22:00-06:00'),
        dailyCap: Number(v['proactive.dailyCap'] ?? 3),
        switches: { app: v['proactive.app.platform3'] === true, dm: v['proactive.type.dm'] === true },
        scheduler: proactiveStatus(),
        queue: {
          total: props.length,
          byState: props.reduce                        ((a, p) => ((a[p.state] = (a[p.state] ?? 0) + 1), a), {}),
          items: props.slice(0, 10).map((p) => ({ id: p.id, state: p.state, text: p.text, planAt: p.planAt, citations: p.citationView })),
        },
        recentRuns: runs,
      });
      return true;
    }

    if (route === '/proactive/tick' && req.method === 'POST') {
      const body = (await readBody(req))                               ;
      json(res, 200, await engine.proactiveTick(Date.now(), { quietOverride: Boolean(body.quietOverride) }));
      return true;
    }

    if (route === '/proactive/test' && req.method === 'POST') {
      // 设置页「立即测试」：临时打开 auto + 三层开关跑一次，跑完恢复原值（不长期改用户配置）
      const body = (await readBody(req))                               ;
      const cfg = await engine.settings.load();
      const prev = {
        auto: cfg.values['proactive.auto'] === true,
        app: cfg.values['proactive.app.platform3'] === true,
        dm: cfg.values['proactive.type.dm'] === true,
        mode: String(cfg.values['proactive.mode'] ?? 'propose_only'),
      };
      await engine.settings.patch({ 'proactive.auto': true, 'proactive.app.platform3': true, 'proactive.type.dm': true });
      let result                          = {};
      try {
        result = await engine.proactiveTick(Date.now(), { quietOverride: Boolean(body.quietOverride) });
      } finally {
        await engine.settings.patch({
          'proactive.auto': prev.auto,
          'proactive.app.platform3': prev.app,
          'proactive.type.dm': prev.dm,
        });
      }
      json(res, 200, { ...result, restored: prev });
      return true;
    }

    if (route === '/proc/ports' && req.method === 'GET') {
      const { describePort, readPidFile } = await import('./core/procmgr.ts');
      const v = (await engine.settings.load()).values;
      const platform3Port = Number(v['conn.platform3.port'] ?? 8643);
      const [platform3Owner, consoleOwner, pidf] = await Promise.all([describePort(platform3Port), describePort(7434), readPidFile(engine.store.memoryRoot)]);
      json(res, 200, { platform3: platform3Owner, consoleOwner, pidFile: pidf });
      return true;
    }

    if (route === '/proc/stop-console' && req.method === 'POST') {
      const { stopOwnConsole } = await import('./core/procmgr.ts');
      const tok = opts.token;
      json(
        res,
        200,
        await stopOwnConsole(engine.store.memoryRoot, async (port) => {
          try {
            const r = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-persona-token': tok } });
            if (!r.ok) return false;
            const j = (await r.json())                    ;
            return !!j.ok;
          } catch {
            return false;
          }
        }),
      );
      return true;
    }

    if (route === '/switches' && req.method === 'POST') {
      const b = (await readBody(req))                                                                     ;
      const next = await engine.setSwitches(b);
      // 2026-11-28：开关原先只写 runtime\\switches.json，设置页只写 settings，两者会长期不一致
      // （看板显示 app.platform3=true，实际 proactive.app.platform3=false）。这里把矩阵同步回 settings，让设置成为唯一事实源。
      try {
        const patch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(next.app ?? {})) patch[`proactive.app.${k}`] = Boolean(v);
        for (const [k, v] of Object.entries(next.type ?? {})) patch[`proactive.type.${k}`] = Boolean(v);
        if (Object.keys(patch).length) await engine.settings.patch(patch);
      } catch { /* 同步失败不影响开关本身 */ }
      json(res, 200, next);
      return true;
    }

    /* [community] platform-channel route removed */


    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/identity/classify' && req.method === 'GET') {
      const uid = url.searchParams.get('uid') ?? '';
      const platform = url.searchParams.get('platform') ?? 'platform3';
      json(res, 200, await engine.classifyUid(uid, platform));
      return true;
    }

    /* ---------------- C-1 平台适配器（HTTP 桥） ---------------- */

    if (route.startsWith('/adapter/') && route.endsWith('/inbound') && req.method === 'POST') {
      const platform = route.slice('/adapter/'.length, -'/inbound'.length);
      const cfg = await engine.settings.load();
      /* 第三方接入（分发版主路径）：一个中性总开关 + 一个桥地址，不出现任何具体聊天工具的名字。
         平台名由适配器自取（telegram/discord/myim…），第一次出现即登记；出站统一走 conn.ext.bridge。
         也兼容老形态：某平台自己配了 conn.<平台>.bridge 或 conn.<平台>.enabled 时照旧放行（platform3/platform4 用它）。 */
      const ownBridge = String(cfg.values[`conn.${platform}.bridge`] ?? '').trim();
      const extBridge = String(cfg.values['conn.ext.bridge'] ?? '').trim();
      const extOn = cfg.values['conn.ext.enabled'] === true;
      const enabled = extOn || Boolean(cfg.values[`conn.${platform}.enabled`]) || Boolean(ownBridge);
      if (!enabled) {
        json(res, 403, { error: 'adapter_disabled', platform, hint: '先在「第三方接入」页打开总开关，并把适配器的地址填进去' });
        return true;
      }
      const { BridgeAdapter, normalizeBridge } = await import('./adapters/bridge.ts');
      const adapter = new BridgeAdapter({
        platform,
        sendUrl: ownBridge || extBridge,
        account: String(cfg.values[`conn.${platform}.account`] ?? ''),
      });
      await adapter.connect({});
      const raw = (await readBody(req))                           ;
      const msg = normalizeBridge(platform, raw         );
      if (!msg) {
        json(res, 400, { error: 'missing_uid' });
        return true;
      }
      const owners = (cfg.values['basic.ownerUids'] ?? {})                            ;
      const isOwner = (owners[platform] ?? []).includes(msg.sender_uid);
      const turn = await engine.enqueueInbound({
        text: msg.text ?? '',
        scope_type: msg.scope_type,
        scope_id: msg.chat_id,
        requester: msg.sender_uid,
        isOwner,
        platform,
        subject_id: msg.sender_uid,
        session_id: `${msg.scope_type}:${msg.chat_id}`,
      });
      const sent = await adapter.send({
        platform,
        chat_id: msg.chat_id,
        target_uid: msg.sender_uid,
        kind: 'text',
        text: turn.reply,
        reply_to: msg.msg_id,
      });
      json(res, 200, { ok: true, sent, reply: turn.reply, gate: turn.gate.storage, retrieval: turn.retrieval.gate });
      return true;
    }

    /* ---------------- 存储路径（即时生效 + 迁移） ---------------- */

    if (route === '/storage' && req.method === 'GET') {
      json(res, 200, await engine.storageInfo());
      return true;
    }

    /* ComfyUI 自己的 output 目录：路径随机器变，这里把「实际会清理哪些目录、现在多大」摊给用户看，
       再给一个「立即清理」按钮（开源分发后别人家路径不同，靠 limits.comfyOutputDir 手填或自动定位）。 */
    if (route === '/storage/comfy-outputs' && req.method === 'GET') {
      const { comfyOutputDirs } = await import('./core/services.ts');
      const { readdirSync, statSync } = await import('node:fs');
      const { join } = await import('node:path');
      const values = (await engine.settings.load()).values;
      const dirs = comfyOutputDirs(String(values['limits.comfyOutputDir'] ?? ''), String(values['comfy.dir'] ?? ''));
      const rows = dirs.map((dir) => {
        let files = 0;
        let bytes = 0;
        try {
          for (const name of readdirSync(dir)) {
            try {
              const st = statSync(join(dir, name));
              if (st.isFile()) {
                files += 1;
                bytes += st.size;
              }
            } catch {
              /* ignore */
            }
          }
        } catch {
          /* ignore */
        }
        return { dir, files, bytes };
      });
      json(res, 200, {
        ok: true,
        manual: String(values['limits.comfyOutputDir'] ?? ''),
        installDir: String(values['comfy.dir'] ?? ''),
        keep: Number(values['limits.comfyUiKeep'] ?? 120),
        maxBytes: Number(values['limits.comfyUiMB'] ?? 1200) * 1024 * 1024,
        videoKeep: Number(values['limits.comfyUiVideoKeep'] ?? 20),
        dirs: rows,
      });
      return true;
    }

    if (route === '/storage/prune-now' && req.method === 'POST') {
      const { enforceCaps } = await import('./core/channels.ts');
      await enforceCaps(engine);
      json(res, 200, { ok: true });
      return true;
    }

    /* 目录浏览器：给设置页的「选择文件夹…」用。
       为什么要有：开源分发后别人电脑上 ComfyUI / SD 装在哪完全未知，手打绝对路径容易错，
       所以给一个能一层层点进去的目录列表（path 为空＝先选盘符）。只读，不建目录、不删东西。 */
    if (route === '/storage/dirs' && req.method === 'GET') {
      const { readdirSync, statSync } = await import('node:fs');
      const { dirname, join: pjoin } = await import('node:path');
      const raw = String(url.searchParams.get('path') ?? '').trim();
      const isWin = process.platform === 'win32';
      const out: Array<{ name: string; path: string }> = [];
      if (!raw) {
        if (isWin) {
          for (let c = 65; c <= 90; c += 1) {
            const d = `${String.fromCharCode(c)}:\\`;
            if (existsSync(d)) out.push({ name: d, path: d });
          }
        } else {
          out.push({ name: '/', path: '/' });
        }
        json(res, 200, { ok: true, path: '', parent: '', dirs: out });
        return true;
      }
      if (!existsSync(raw)) {
        json(res, 200, { ok: false, error: 'not_found', path: raw });
        return true;
      }
      let names: string[] = [];
      try {
        names = readdirSync(raw);
      } catch (e) {
        json(res, 200, { ok: false, error: 'unreadable', message: e instanceof Error ? e.message : String(e), path: raw });
        return true;
      }
      for (const name of names) {
        try {
          if (statSync(pjoin(raw, name)).isDirectory()) out.push({ name, path: pjoin(raw, name) });
        } catch {
          /* 权限不足/坏链接就跳过 */
        }
      }
      out.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      const parent = dirname(raw) === raw ? '' : dirname(raw);
      json(res, 200, { ok: true, path: raw, parent, dirs: out.slice(0, 600) });
      return true;
    }

    if (route === '/storage/validate' && req.method === 'POST') {
      const body = (await readBody(req))                     ;
      const { validateDir } = await import('./core/storage.ts');
      // 空路径不该报 mkdir ''：控制台「存储自检」按钮不带参数，默认校验当前记忆根
      const target = String(body.path ?? '').trim() || engine.store.memoryRoot;
      json(res, 200, await validateDir(target));
      return true;
    }

    if (route === '/storage/switch' && req.method === 'POST') {
      const body = (await readBody(req))                                                                           ;
      if (!body.target) {
        json(res, 400, { error: 'missing_target' });
        return true;
      }
      const { jobId } = engine.startStorageSwitch({
        target: body.target,
        personaTarget: body.personaTarget,
        mode: body.mode === 'empty' ? 'empty' : 'migrate',
      });
      json(res, 200, { jobId });
      return true;
    }

    if (route === '/storage/switch' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const st = engine.storageSwitchStatus(id);
      json(res, st ? 200 : 404, st ?? { error: 'unknown_job' });
      return true;
    }

    if (route === '/storage/rollback' && req.method === 'POST') {
      const body = (await readBody(req))                       ;
      if (!body.target) {
        json(res, 400, { error: 'missing_target' });
        return true;
      }
      const r = await engine.revertStorage(body.target);
      json(res, r.ok ? 200 : 409, r);
      return true;
    }

    // 平台账号（后台配置：用户在控制台里填桥接地址与账号标识）
    if (route === '/accounts') {
      const cfg = await engine.settings.load();
      const keys = ['conn.platform3.enabled', 'conn.platform3.bridge', 'conn.platform3.account', 'conn.platform4.enabled', 'conn.platform4.bridge', 'conn.platform4.account', 'conn.platform1.enabled', 'conn.platform1.bridge', 'conn.platform1.account'];
      const out                          = {};
      for (const k of keys) out[k] = cfg.values[k] ?? null;
      if (req.method === 'POST') {
        const body = (await readBody(req))                           ;
        const patch                          = {};
        for (const k of keys) if (k in body) patch[k] = body[k];
        const r = await engine.settings.patch(patch);
        json(res, r.ok ? 200 : 409, r);
        return true;
      }
      json(res, 200, out);
      return true;
    }

    /* ==== 社交白名单 / 主动加好友 路由（social 流在此处插入，标记勿删） ==== */

    // 创建者称呼（applyPreset 写到 runtime/creator-address.json）：身份卡页「称呼」列要显示它
    if (route === '/persons/creator-address' && req.method === 'GET') {
      let address = '';
      let preset = '';
      let at = 0;
      try {
        const raw = JSON.parse(await readFile(join(engine.store.runtimeDir, 'creator-address.json'), 'utf8'))     
                           
                          
                      
         ;
        address = String(raw.address ?? '').trim();
        preset = String(raw.preset ?? '');
        at = Number(raw.at ?? 0);
      } catch {
        /* 没有预设称呼就回空 */
      }
      json(res, 200, { ok: true, address, preset, at });
      return true;
    }

    // 社交页总览：开关状态 + 白名单 + 提议卡 + 平台加好友能力（只读）
    if (route === '/friend/status' && req.method === 'GET') {
      const { FriendReqBook, addFriendCapability } = await import('./core/friendreq.ts');
      const book = new FriendReqBook(engine.store.memoryRoot);
      const [cfg, todayUsed, whitelist, reqs] = await Promise.all([book.config(), book.todayUsed(), book.whitelist(), book.requests()]);
      const requests = reqs.slice().sort((a, b) => b.createdAt - a.createdAt);
      const rejectedOut = requests.filter((r) => r.status === 'rejected' && Number(r.consecutiveRejects ?? 0) >= cfg.rejectLimit);
      const capabilities                          = {};
      for (const p of ['platform3', 'platform4', 'platform1', 'platform2']) capabilities[p] = addFriendCapability(p);
      json(res, 200, {
        ok: true,
        settings: cfg,
        todayUsed,
        whitelist,
        requests,
        capabilities,
        rejectedOut: rejectedOut.map((r) => ({ id: r.id, platform: r.platform, accountId: r.accountId, displayName: r.displayName, consecutiveRejects: r.consecutiveRejects })),
        autoDisabledHint:
          !cfg.autoAdd && rejectedOut.length
            ? `「主动加好友」已关闭：${rejectedOut.map((r) => r.displayName).join('、')} 连续被拒 ${rejectedOut[0].consecutiveRejects} 次（上限 ${cfg.rejectLimit}），已自动写回 false。确认要再试就到设置页重新打开。`
            : null,
        risk: '有平台风控风险，建议小号测试；平台无主动加好友 API 时会明确返回不支持，不会假装成功。',
      });
      return true;
    }

    // 白名单手工增删
    if (route === '/friend/whitelist' && req.method === 'POST') {
      const body = (await readBody(req))                                                                                                ;
      const { FriendReqBook } = await import('./core/friendreq.ts');
      const book = new FriendReqBook(engine.store.memoryRoot);
      const action = String(body.action ?? 'add');
      const r =
        action === 'remove'
          ? await book.removeWhitelist(String(body.platform ?? ''), String(body.accountId ?? ''))
          : await book.addWhitelist({ platform: body.platform, accountId: body.accountId, note: body.note, evidence: body.evidence });
      await engine.store.audit({
        at: Date.now(),
        type: 'config',
        scope: 'friend',
        detail: { action: 'whitelist:' + action, platform: body.platform ?? '', accountId: body.accountId ?? '', ok: r.ok, error: r.error },
      });
      json(res, 200, r);
      return true;
    }

    // 生成一条加好友提议卡（任一前提不满足就返回明确 error 码，不假装）
    if (route === '/friend/propose' && req.method === 'POST') {
      const body = (await readBody(req))                                             ;
      const { FriendReqBook } = await import('./core/friendreq.ts');
      const book = new FriendReqBook(engine.store.memoryRoot);
      const platform = String(body.platform ?? '');
      const accountId = String(body.accountId ?? '');
      // 额外依据：该账号名下真实记忆原文（只取原文，不编）
      let extra           = [];
      try {
        const mem = await engine.store.scanAllMemory();
        extra = mem
          .filter((m) => m.subject_id === accountId && !m.superseded_by && String(m.text ?? '').trim())
          .slice(-3)
          .map((m) => String(m.text).slice(0, 60));
      } catch {
        extra = [];
      }
      const r = await book.propose(platform, accountId, extra);
      json(res, 200, r);
      return true;
    }

    // 审批：同意才会尝试真正执行；适配层没能力就明确 supported:false
    if (route === '/friend/decide' && req.method === 'POST') {
      const body = (await readBody(req))                                                   ;
      const { FriendReqBook } = await import('./core/friendreq.ts');
      const book = new FriendReqBook(engine.store.memoryRoot);
      const action = String(body.action ?? '');
      if (!['approve', 'reject', 'later'].includes(action)) {
        json(res, 400, { ok: false, error: 'bad_action' });
        return true;
      }
      const r = await book.decide(String(body.id ?? ''), action                                  , body.note);
      json(res, 200, r);
      return true;
    }

    // 尝试记录（含原始响应 / 不支持原因）
    if (route === '/friend/sends' && req.method === 'GET') {
      const { FriendReqBook } = await import('./core/friendreq.ts');
      const book = new FriendReqBook(engine.store.memoryRoot);
      json(res, 200, { ok: true, rows: await book.sends(Math.min(200, Number(url.searchParams.get('limit') ?? 20))) });
      return true;
    }

    /* ==== 进化沙盒 路由（evolve 流在此处插入，标记勿删） ==== */
    if (route === '/safety/check' && req.method === 'POST') {
      const body = (await readBody(req))                                     ;
      try {
        const { checkText } = await import('./core/contentguard.ts');
        json(res, 200, { ok: true, ...checkText(String(body.text ?? ''), { scene: (body.scene         ) ?? 'draw' }) });
      } catch (e) {
        json(res, 200, { ok: false, error: 'guard_unavailable', message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/comfy/defaults' && req.method === 'GET') {
      const v = (await engine.settings.load()).values;
      const keys = [
        'comfy.defaultWidth', 'comfy.defaultHeight', 'comfy.defaultSteps', 'comfy.defaultCfg', 'comfy.defaultSampler',
        'comfy.defaultDenoise', 'comfy.autoSaveToGallery', 'comfy.autoSendBack', 'comfy.preferSameFamily',
        'comfy.timeoutImageMin', 'comfy.timeoutVideoMin', 'comfy.enabled', 'comfy.allowImage', 'comfy.allowVideo',
        'comfy.allowAutonomous', 'comfy.permission', 'comfy.allowList', 'comfy.unloadMainModel', 'comfy.url',
      ];
      const defaults                          = {};
      for (const k of keys) defaults[k] = v[k];
      let availability          = null;
      try {
        const mod = (await import('./core/comfy.ts'))                                      ;
        if (typeof mod.describeWorkflowAvailability === 'function') {
          availability = await (mod.describeWorkflowAvailability                                    )(engine);
        }
      } catch {
        /* 可选能力 */
      }
      json(res, 200, { ok: true, defaults, availability });
      return true;
    }

    if (route === '/agenda' && req.method === 'GET') {
      const v = (await engine.settings.load()).values;
      const now = Date.now();
      const max = Number(v['agenda.max'] ?? AGENDA_MAX);
      const leadHours = Number(v['agenda.leadHours'] ?? 48);
      const root = engine.store.memoryRoot;
      const items = agendaAllSorted(pruneAgenda(loadAgendaItems(root), now, max), now);
      const dueIds = new Set(agendaDueNow(items, now).map((x) => x.id));
      const todayIds = new Set(agendaToday(items, now).map((x) => x.id));
      const soonIds = new Set(agendaSoon(items, now, leadHours).map((x) => x.id));
      const todayKey = dayKeyOf(now);
      json(res, 200, {
        ok: true,
        now,
        file: agendaFile(root),
        enabled: v['agenda.enabled'] !== false,
        max,
        leadHours,
        counts: { total: items.length, due: dueIds.size, today: todayIds.size, soon: soonIds.size },
        items: items.map((it) => ({
          id: it.id,
          kind: it.kind,
          title: it.title,
          label: formatAgendaItem(it, now),
          due: it.due,
          dueISO: new Date(it.due).toISOString(),
          dayKey: it.dayKey,
          hasTime: it.hasTime,
          state: dueIds.has(it.id) ? 'due' : todayIds.has(it.id) ? 'today' : soonIds.has(it.id) ? 'soon' : 'future',
          notifiedAt: it.notifiedAt ?? null,
          lastAskedAt: it.lastAskedAt ?? null,
          askedToday: Boolean(it.lastAskedAt && dayKeyOf(it.lastAskedAt) === todayKey),
          askedCount: it.askedCount ?? 0,
          source: it.source,
          raw: it.raw ?? '',
          expireAt: it.expireAt,
        })),
      });
      return true;
    }

    if (route === '/agenda/add' && req.method === 'POST') {
      const body = (await readBody(req)) as { text?: string; when?: string; kind?: string };
      const root = engine.store.memoryRoot;
      const now = Date.now();
      const v = (await engine.settings.load()).values;
      const max = Number(v['agenda.max'] ?? AGENDA_MAX);
      const text = String(body.text ?? '').trim().slice(0, 120);
      const when = String(body.when ?? '').trim().slice(0, 60);
      if (!text) {
        json(res, 400, { ok: false, error: 'empty_text', message: '事情本身不能为空' });
        return true;
      }
      const parsed = parseAgendaTime(when || text, now);
      if (!parsed) {
        json(res, 400, {
          ok: false,
          error: 'time_not_parsed',
          message: '时间没看懂：可以写「明天早上5点」「下周三」「11月20号下午3点」「2026-11-15 14:30」',
        });
        return true;
      }
      const kind = body.kind === 'event' ? ('event' as const) : body.kind === 'reminder' ? ('reminder' as const) : undefined;
      const item = buildAgendaItem(when ? `${when}${text}` : text, parsed, { now, source: 'console', kind });
      if (!item) {
        json(res, 400, { ok: false, error: 'time_in_past', message: '这个时间已经过去了' });
        return true;
      }
      const r = addAgendaItem(loadAgendaItems(root), item, now, max);
      if (!r.added) {
        json(res, 400, { ok: false, error: r.reason ?? 'not_added', message: r.reason === 'duplicate' ? '同样的日程已经记过了' : '没记下' });
        return true;
      }
      saveAgendaItems(root, r.items);
      try {
        await appendFile(join(engine.store.runtimeDir, 'agenda-log.jsonl'), agendaLogLine('added_from_console', item) + '\n', 'utf8');
      } catch {
        /* 日志失败不影响已记下的事实 */
      }
      json(res, 200, {
        ok: true,
        item: {
          id: item.id,
          title: item.title,
          kind: item.kind,
          label: formatAgendaItem(item, now),
          due: item.due,
          dueISO: new Date(item.due).toISOString(),
        },
      });
      return true;
    }

    if (route === '/agenda/remove' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: string };
      const id = String(body.id ?? '').trim();
      if (!id) {
        json(res, 400, { ok: false, error: 'empty_id' });
        return true;
      }
      const root = engine.store.memoryRoot;
      const before = loadAgendaItems(root);
      const after = removeAgendaItem(before, id);
      if (after.length === before.length) {
        json(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      saveAgendaItems(root, after);
      json(res, 200, { ok: true, removed: id });
      return true;
    }

    if (route === '/agenda/test' && req.method === 'POST') {
      // 立即测试提醒：只发一条，看链路通不通；不删条目、不改 notifiedAt
      const body = (await readBody(req)) as { id?: string };
      const root = engine.store.memoryRoot;
      const now = Date.now();
      const v = (await engine.settings.load()).values;
      const max = Number(v['agenda.max'] ?? AGENDA_MAX);
      const items = pruneAgenda(loadAgendaItems(root), now, max);
      const id = String(body.id ?? '').trim();
      const target = id ? items.find((x) => x.id === id) : (agendaDueNow(items, now)[0] ?? agendaAllSorted(items, now)[0]);
      if (!target) {
        json(res, 400, { ok: false, error: 'agenda_empty', message: '日程本是空的，先加一条再测试' });
        return true;
      }
      const text = reminderText(target, now);
      const sent = await engine.sendAgendaToCreator(text);
      json(res, 200, { ok: sent.ok, via: sent.via ?? '', error: sent.error ?? '', text, itemId: target.id });
      return true;
    }

    if (route === '/body/reset' && req.method === 'POST') {
      try {
        const r = await (engine as unknown as { bodyReset: () => Promise<unknown> }).bodyReset();
        json(res, 200, r);
      } catch (err) {
        json(res, 200, { ok: false, error: 'body_reset_failed', message: (err as Error)?.message ?? String(err) });
      }
      return true;
    }

    if (route === '/creator/candidates' && req.method === 'GET') {
      const { PersonBook } = await import('./core/persons.ts');
      const book = new PersonBook(engine.store.memoryRoot);
      const qName = String(url.searchParams.get('name') ?? '').trim();
      const qPlat = String(url.searchParams.get('platform') ?? '').trim();
      const cards = (await book.cards()).filter((c) => c.status !== 'creator' && c.status !== 'merged' && c.interactionCount > 0 && (!qPlat || c.platform === qPlat) && (!qName || String(c.displayAlias ?? '').trim() === qName)).sort((a, b) => Number(b.lastSeenAt||0)-Number(a.lastSeenAt||0)).slice(0, 20);
      json(res, 200, { ok: true, cards });
      return true;
    }

    /* [community] platform-channel route removed */

    // 手动真发一条视频（测试/补发用）。作者声明走 conn.platform1.aiDeclaration。
    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* ---- 平台1自动化测试面（0.25.0 包恢复后补回，控制台页面不直接调用） ---- */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* 真·生产链路的手动触发口：走 runCommentPass（先刷到一条视频、再发顶层评论），
       和空闲时 action==='comment' 是同一条代码，方便主人自查「它到底会不会主动评论」。 */
    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* 只读式自测口：手动跑一次平台1刷视频，验证「视频页真的播了多久」。 */
    /* [community] platform-channel route removed */

    /* 真·生产链路的手动触发口：走 runCommentReplyPass（人格自己写回复、过限流、去重），
       和空闲时 action==='comment' 走的是同一条代码，方便主人自查「它到底会不会回」。 */
    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/draw/test' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({}))) as { video?: boolean; dryRun?: boolean };
      const r = await engine.autonomousComfy({ video: body?.video === true, force: true, dryRun: body?.dryRun === true });
      json(res, 200, r);
      return true;
    }

    // ===== 连接器（社区版唯一的外部发布通路，内核不含任何平台知识）=====
    if (route === '/connector/list' && req.method === 'GET') {
      const { describeConnectors, connectorsDir, readBindings } = await import('./core/connectors/registry.ts');
      const connectors = await describeConnectors();
      const bindings = readBindings();
      // 每个体裁最终会落到哪个连接器：让"我装了俩，到底谁发"变成可读的一行
      const routes = {};
      for (const kind of ['video', 'image', 'text']) {
        const bound = bindings.data[kind];
        const boundOk = bound ? connectors.some((c) => c.id === bound && Array.isArray(c?.capabilities?.publish) && c.capabilities.publish.includes(kind)) : false;
        const auto = connectors
          .filter((c) => Array.isArray(c?.capabilities?.publish) && c.capabilities.publish.includes(kind))
          .sort((a, b) => (a.health && a.health.ok === false ? 1 : 0) - (b.health && b.health.ok === false ? 1 : 0))
          .map((c) => c.id);
        routes[kind] = boundOk ? bound : (auto.find((x) => x !== 'local-folder') ?? auto[0] ?? null);
      }
      json(res, 200, { ok: true, dir: connectorsDir(), connectors, bindings: bindings.data, bindingsFile: bindings.file, routes });
      return true;
    }
    if (route === '/connector/doctor' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({}))) as { id?: string };
      const { doctor } = await import('./core/connectors/registry.ts');
      json(res, 200, await doctor(body?.id ? String(body.id) : undefined));
      return true;
    }
    if (route === '/connector/publish' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const { publishViaConnector } = await import('./core/connectors/registry.ts');
      const job = {
        kind: String(body.kind ?? 'text') as 'video' | 'image' | 'text',
        file: body.file ? String(body.file) : undefined,
        files: Array.isArray(body.files) ? body.files.map((x) => String(x)) : undefined,
        text: String(body.text ?? ''),
        title: body.title ? String(body.title) : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map((x) => String(x)) : undefined,
        scheduleAt: body.scheduleAt ? Number(body.scheduleAt) : undefined,
        dryRun: body.dryRun === true,
      };
      json(res, 200, await publishViaConnector(job, body.id ? String(body.id) : undefined));
      return true;
    }
    if (route === '/connector/jobs' && req.method === 'GET') {
      const { listJobs } = await import('./core/connectors/registry.ts');
      json(res, 200, { ok: true, jobs: listJobs(Number(url.searchParams.get('limit') ?? 20)) });
      return true;
    }
    // 平台界面的显隐由「有没有连接器声明这个平台」决定：没声明就整块隐藏，声明了才出现。
    if (route === '/connector/platforms' && req.method === 'GET') {
      const { describeConnectors } = await import('./core/connectors/registry.ts');
      const list = await describeConnectors();
      const platforms = {};
      // 汇总「有没有人能收消息 / 有没有人能提供内容」：界面按这个决定私信、素材面板显不显示
      const caps = { publish: [], receive: false, feed: false, receivers: [], feeders: [] };
      for (const c of list) {
        const cap = c?.capabilities ?? {};
        for (const k of Array.isArray(cap.publish) ? cap.publish : []) {
          if (!caps.publish.includes(k)) caps.publish.push(k);
        }
        if (cap.receive === true) {
          caps.receive = true;
          caps.receivers.push(c.id);
        }
        if (cap.feed === true) {
          caps.feed = true;
          caps.feeders.push(c.id);
        }
        for (const p of Array.isArray(cap.platforms) ? cap.platforms : []) {
          const key = String(p);
          const ok = c?.health ? c.health.ok !== false : true;
          // 同一个平台多个连接器：只要有一个就绪就算就绪，否则保留未就绪的那条原因
          const prev = platforms[key];
          if (!prev || (ok && !prev.ready)) {
            platforms[key] = {
              ready: ok,
              connector: c.id,
              detail: c?.health?.detail ?? '',
            };
          }
        }
      }
      json(res, 200, { ok: true, platforms, caps, connectors: list.map((c) => c.id) });
      return true;
    }

    if (route === '/dynamic/test' && req.method === 'POST') {
      // 用户验收用：临时解除最小间隔与日上限，真实发一条（仍走主模型与媒体链）
      // body.dryRun=true 时只生成文案、不发布（用来检查「会不会又编一个楼下电钻」）
      const body = (await readBody(req).catch(() => ({}))) as { dryRun?: boolean };
      const dryRun = body?.dryRun === true;
      const v = (await engine.settings.load()).values;
      const prev = { minGapMin: v['dynamic.minGapMin'], dailyCap: v['dynamic.dailyCap'] };
      await engine.settings.patch({ 'dynamic.minGapMin': 0, 'dynamic.dailyCap': 99 });
      try {
        const r = await engine.expressDynamic({ force: true, dryRun });
        json(res, 200, r);
      } finally {
        await engine.settings.patch({ 'dynamic.minGapMin': prev.minGapMin ?? 240, 'dynamic.dailyCap': prev.dailyCap ?? 2 }).catch(() => undefined);
      }
      return true;
    }

    if (route === '/feedback' && req.method === 'POST') {
      const body = (await readBody(req)) as { platform?: string; uid?: string; kind?: string; note?: string };
      const kind = String(body.kind ?? '') as 'correction' | 'like' | 'block' | 'outcome';
      if (!['correction', 'like', 'block', 'outcome'].includes(kind)) {
        json(res, 400, { ok: false, error: 'bad_feedback_kind' });
        return true;
      }
      const { PersonBook } = await import('./core/persons.ts');
      const platform = String(body.platform ?? '') as 'platform3' | 'platform1' | 'platform2' | 'platform4';
      const uid = String(body.uid ?? '');
      const out = uid ? await new PersonBook(engine.store.memoryRoot).recordFeedback(platform, uid, kind, String(body.note ?? '')) : { ok: false, error: 'uid_required' };
      try {
        await mkdir(engine.store.runtimeDir, { recursive: true });
        await appendFile(join(engine.store.runtimeDir, 'feedback.jsonl'), JSON.stringify({ at: Date.now(), platform, uid, kind, note: String(body.note ?? '').slice(0, 240), applied: out.ok }) + '\n', 'utf8');
      } catch { /* 反馈流水失败不影响主流程 */ }
      json(res, out.ok ? 200 : 400, out);
      return true;
    }

    if (route === '/memory/archive-folder' && req.method === 'POST') {
      const dir = engine.store.archiveDir;
      try {
        const { spawn } = await import('node:child_process');
        spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        json(res, 200, { ok: true, path: dir });
      } catch (e) {
        json(res, 200, { ok: false, reason: 'spawn_failed', detail: String(e), path: dir });
      }
      return true;
    }

    if (route === '/persons/graph' && req.method === 'GET') {
      const { PersonBook } = await import('./core/persons.ts');
      const cards = (await new PersonBook(engine.store.memoryRoot).cards()).filter((c) => c.status !== 'merged');
      const nodes = cards.map((c) => ({
        id: c.personId,
        uid: c.uid,
        platform: c.platform,
        label: c.displayAlias || c.uid,
        status: c.status,
        relationship: c.relationshipType,
        interactions: Number(c.interactionCount ?? 0),
        trust: Number(c.trust ?? 0.5),
        styleHint: c.styleHint ?? '',
        lastSeenAt: c.lastSeenAt,
      }));
      const roots = cards.filter((c) => c.status === 'creator');
      const edges = cards
        .filter((c) => c.status !== 'creator')
        .map((c) => {
          const root = roots.find((r) => r.platform === c.platform) ?? roots[0];
          return root ? { from: root.personId, to: c.personId, type: c.relationshipType, weight: Number(c.interactionCount ?? 0) } : null;
        })
        .filter(Boolean);
      json(res, 200, { ok: true, nodes, edges });
      return true;
    }

    /* [community] platform-channel route removed */

    if (route === '/self/model' && req.method === 'GET') {
      try {
        const { recentSelfMemories } = await import('./core/selfnarrative.ts');
        const kernel = await engine.persona.load();
        const selfItems = await recentSelfMemories(engine, { days: 30, limit: 8 }).catch(() => []);
        const st = engine.agencyState();
        let proactive: unknown[] = [];
        try {
          const rows = (await readFile(join(engine.store.runtimeDir, 'proactive-run.jsonl'), 'utf8')).split('\n').filter(Boolean).slice(-8);
          proactive = rows.map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
        } catch { /* 没有主动记录 */ }
        const feedback = await readFile(join(engine.store.runtimeDir, 'feedback.jsonl'), 'utf8').catch(() => '');
        let sins: { profile: Record<string, number>; summary: string } | null = null;
        let virtues: { profile: Record<string, number>; summary: string; pulseNote: string } | null = null;
        try {
          const [{ deriveSpectrum, sinSummary, virtueSummary }, adaptive] = await Promise.all([
            import('./core/sins.ts'),
            engine.store.loadAdaptive(),
          ]);
          const pad = (st.pad ?? {}) as unknown as { p?: number; a?: number; d?: number };
          const drive = (st.drive ?? {}) as unknown as Record<string, number>;
          const sp = deriveSpectrum(kernel, adaptive as unknown as Record<string, number>, {
            pulse: { p: Number(pad.p ?? 0), a: Number(pad.a ?? 0), d: Number(pad.d ?? 0), fatigue: Number(drive.rest ?? 0.5) },
          });
          sins = { profile: sp.sins as unknown as Record<string, number>, summary: sinSummary(sp.sins) };
          virtues = {
            profile: sp.virtues as unknown as Record<string, number>,
            summary: virtueSummary(sp.virtues),
            pulseNote: sp.pulseNote,
          };
        } catch { /* ignore */ }
        json(res, 200, {
          ok: true,
          persona: { name: kernel.name, version: (kernel as unknown as { version?: number }).version ?? null, identity: kernel.identity, speech: kernel.speech },
          selfMemories: selfItems.map((m) => ({ text: String(m.text ?? '').slice(0, 240), at: m.mention_time ?? m.created_at ?? null })),
          drives: { pad: st.pad, drive: st.drive, emotion: engine.emotion.label, idle: engine.idleState ?? null },
          sins,
          virtues,
          proactive,
          feedback: feedback.trim() ? feedback.trim().split('\n').slice(-8).map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean) : [],
        });
      } catch (e) {
        json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/sys/dedupe' && (req.method === 'GET' || req.method === 'POST')) {
      const { dedupeManagedServices } = await import('./core/dedupe.ts');
      const dryRun = req.method === 'GET' && String(req.url ?? '').includes('dry=1');
      try {
        const r = await dedupeManagedServices({ dryRun });
        json(res, 200, { ok: true, dryRun, ...r });
      } catch (e) {
        json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/provider/reset-circuit' && (req.method === 'GET' || req.method === 'POST')) {
      const pr = await import('./core/provider.ts');
      const cleared = pr.clearProviderCircuit();
      const baseUrl = String((await engine.settings.load()).values['provider.baseUrl'] ?? '');
      json(res, 200, { ok: true, cleared, circuit: pr.circuitState(baseUrl) });
      return true;
    }

    /* 2026-11-21 开源分发：扫描本机到底有哪种推理服务（LM Studio / Ollama / llama.cpp / vLLM / OpenAI 兼容），
       并把可用模型列出来。控制台「模型服务」里点一下就能把地址+模型填好，不用自己猜端口。 */
    if (route === '/provider/detect' && (req.method === 'POST' || req.method === 'GET')) {
      try {
        const { detectLocalModel } = await import('./core/firstrun.ts');
        const hits = await detectLocalModel();
        const cur = (await engine.settings.load()).values;
        const curBase = String(cur['provider.baseUrl'] ?? '');
        json(res, 200, {
          ok: true,
          found: hits.length,
          hits,
          current: { baseUrl: curBase, model: String(cur['provider.model'] ?? '') },
          hint: hits.length ? '' : '这个端口段上没有活着的推理服务（试过 1234 / 11434 / 8080 / 8000 / 5000）。先启动 LM Studio 或 Ollama 再点一次；也可以用在线 API。',
        });
      } catch (e) {
        json(res, 200, { ok: false, found: 0, hits: [], error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    /* ── 社区音色包：打包不带、用户自己拖进来装 ── */
    if (route === '/voicepack/list' && req.method === 'GET') {
      try {
        const vp = await import('./core/voicepack.ts');
        const r = await vp.listVoicePacks(engine);
        json(res, 200, { ok: true, packs: r.packs, refs: r.refs, refsDir: r.refsDir });
      } catch (e) {
        json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/voicepack/install' && req.method === 'POST') {
      const body = (await readBody(req)) as { path?: string };
      try {
        const vp = await import('./core/voicepack.ts');
        const r = await vp.installVoicePackPath(engine, String(body.path ?? ''));
        json(res, 200, { ok: true, pack: r });
      } catch (e) {
        json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/voicepack/upload' && req.method === 'POST') {
      let body;
      try {
        body = (await readBody(req, 80 * 1024 * 1024)) as { name?: string; data?: string };
      } catch (e) {
        json(res, 413, { ok: false, error: '音色包太大（上限约 60MB）：' + (e instanceof Error ? e.message : String(e)) });
        return true;
      }
      try {
        const b64 = String(body.data ?? '');
        if (!b64) { json(res, 400, { ok: false, error: 'data_required' }); return true; }
        const buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64');
        if (!buf.length) { json(res, 400, { ok: false, error: 'empty_file' }); return true; }
        const vp = await import('./core/voicepack.ts');
        const r = await vp.installVoicePackFile(engine, String(body.name ?? 'voicepack.zip'), buf);
        json(res, 200, { ok: true, pack: r });
      } catch (e) {
        json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route === '/voicepack/remove' && req.method === 'POST') {
      const body = (await readBody(req)) as { name?: string };
      try {
        const vp = await import('./core/voicepack.ts');
        const r = await vp.removeVoicePack(engine, String(body.name ?? ''));
        json(res, r.ok ? 200 : 404, { ok: r.ok, removed: r.removed, error: r.ok ? undefined : 'pack_not_found' });
      } catch (e) {
        json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    /* [community] platform-channel route removed */

    /* [community] platform-channel route removed */

    if (route === '/kb/files' && req.method === 'GET') {
      try {
        const { KnowledgeBase } = await import('./core/kb.ts');
        const kb = new KnowledgeBase(engine.store.memoryRoot);
        const idx = await kb.load();
        const files = (idx.docs ?? []).map((d) => ({ id: d.id, name: d.name, path: d.path, size: d.size, chars: d.chars, parser: d.parser, visibility: d.visibility, uploadedAt: d.uploadedAt, preview: d.preview ?? '' }));
        json(res, 200, { ok: true, cutOff: idx.cutOff === true, files, stats: await kb.stats() });
      } catch (e) {
        json(res, 500, { ok: false, files: [], error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (route.startsWith('/evolve/')) {
      const { evolveState, runSandbox, decideProposal, rollbackProposal, onlineRun, sandboxInfo } = await import('./core/evolve.ts');
      const ectx = { store: engine.store, settings: engine.settings };

      if (route === '/evolve/state' && req.method === 'GET') {
        const base = await evolveState(ectx);
        const v = (await engine.settings.load()).values;
        let auto                          = {};
        let cons                          = {};
        let autoError = '';
        try {
          const { evolveAutoState } = await import('./core/evolve.ts');
          auto = (await evolveAutoState(ectx         , v))                           ;
        } catch (e) {
          autoError = e instanceof Error ? e.message : String(e);
        }
        try {
          const { consolidateStatus } = await import('./core/channels.ts');
          cons = consolidateStatus(engine, v)                           ;
        } catch {
          /* 通道没起时没有巩固状态 */
        }
        json(res, 200, { ...base, ...auto, consolidate: cons, keepTerminalDays: Number(v['evolve.keepTerminalDays'] ?? 90) || 90, ...(autoError ? { autoError } : {}) });
        return true;
      }

      // 清理已结束（rejected / degraded / rolled_back）的旧提议；adopted/stable 与待审不动。
      if (route === '/evolve/prune' && req.method === 'POST') {
        const body = (await readBody(req)) as { keepDays?: unknown; dryRun?: unknown };
        const v = (await engine.settings.load()).values;
        const keepDays = Math.max(1, Math.min(3650, Math.round(Number(body.keepDays ?? v['evolve.keepTerminalDays'] ?? 90) || 90)));
        const { loadProposals, saveProposals, pruneTerminalProposals } = await import('./core/evolve.ts');
        const list = await loadProposals(ectx);
        const { kept, removed } = pruneTerminalProposals(list, keepDays);
        if (body.dryRun === true) {
          json(res, 200, { ok: true, dryRun: true, keepDays, total: list.length, removed });
          return true;
        }
        if (removed > 0) await saveProposals(ectx, kept);
        await engine.store.audit({
          at: Date.now(),
          type: 'evolve',
          scope: 'persona',
          detail: { action: 'prune-proposals', keepDays, total: list.length, removed },
        });
        json(res, 200, { ok: true, keepDays, total: list.length, removed, kept: kept.length });
        return true;
      }

      if (route === '/evolve/sandbox' && req.method === 'GET') {
        json(res, 200, await sandboxInfo(ectx));
        return true;
      }

      // 手动触发：不受每周上限约束（上限只约束自动触发）
      if (route === '/evolve/run' && req.method === 'POST') {
        const body = (await readBody(req))                     ;
        const k = body.kind;
        const kind = k === 'memory_params' || k === 'template' || k === 'skill' ? k : undefined;
        const r = await runSandbox(ectx, { trigger: 'manual', kind });
        json(res, r.ok ? 200 : 409, r);
        return true;
      }

      if (route === '/evolve/decide' && req.method === 'POST') {
        const body = (await readBody(req))                                                                        ;
        if (!body.id) {
          json(res, 400, { error: 'missing_id' });
          return true;
        }
        if (body.action !== 'adopt' && body.action !== 'reject' && body.action !== 'later') {
          json(res, 400, { error: 'bad_action' });
          return true;
        }
        // 采纳会写生产配置/模板/技能：必须显式 confirm（前端按钮已带）
        if (body.action === 'adopt' && body.confirm !== true) {
          json(res, 400, { error: 'missing_confirm' });
          return true;
        }
        const r = await decideProposal(ectx, body.id, body.action, { reason: body.reason });
        json(res, r.ok ? 200 : 409, r);
        return true;
      }

      if (route === '/evolve/rollback' && req.method === 'POST') {
        const body = (await readBody(req))                                                       ;
        if (!body.id) {
          json(res, 400, { error: 'missing_id' });
          return true;
        }
        if (body.confirm !== true) {
          json(res, 400, { error: 'missing_confirm' });
          return true;
        }
        const r = await rollbackProposal(ectx, body.id, { reason: body.reason });
        json(res, r.ok ? 200 : 409, r);
        return true;
      }

      // 线上评估一次：给已采纳/已稳定的提议记一条线上分数（连续 N 次无退化才 stable）
      if (route === '/evolve/online-run' && req.method === 'POST') {
        const body = (await readBody(req))                   ;
        const r = await onlineRun(ectx, body.id ? { id: body.id } : {});
        json(res, r.ok ? 200 : 409, r);
        return true;
      }

      json(res, 404, { error: 'not_found', route });
      return true;
    }

    json(res, 404, { error: 'not_found', route });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    json(res, 500, { error: 'internal', message: msg });
    return true;
  }
}

export { maskSecret };
