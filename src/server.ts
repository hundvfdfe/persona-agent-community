/**
 * 独立运行入口（不装 dsh 也能跑）：把控制台挂在一个本地 HTTP 端口上。
 * 作为 dsh bundle 安装时不需要它——那时由 plugin.ts 挂到宿主 webServer。
 *
 * 2026-11-20 启动体验改造（解决"双击启动应用不弹页面 / 启动很慢没反馈"）：
 *  - 端口**先监听**，引擎再初始化。初始化期间访问 `/` 拿到的是内置启动页（动效 + 阶段文案）。
 *  - 浏览器由这里**主动打开**，不等就绪：用户双击后 1~2 秒就能看到"正在启动"，不是干等一个黑窗口。
 *  - 引擎就绪后同一端口自动切到真控制台；启动页自己轮询 `/api/health` 后跳转（带 token）。
 *  - 关闭自动打开：`--no-open`（cli 传 open:false）或环境变量 `PERSONA_NO_OPEN=1`。
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from './core/pipeline.ts';
import { handleConsole } from './console.ts';
import { resolveToken } from './core/auth.ts';
import { startChannels, stopChannels } from './core/channels.ts';
import { openBrowser } from './open.ts';

export interface ServerOptions {
  memoryRoot: string;
  port: number;
  host?: string;
  /** 就绪前自动打开浏览器（双击启动时为 true；后台/自动化拉起时 false） */
  open?: boolean;
}

export async function serve(opts: ServerOptions): Promise<{
  url: string;
  openUrl: string;
  token: string;
  channels: { platform3: { ok: boolean; port?: number; error?: string; hint?: string } };
  close: () => Promise<void>;
}> {
  const host = opts.host ?? '127.0.0.1';
  const token = await resolveToken(opts.memoryRoot);
  const consoleOpts = { pagePath: '/', apiPrefix: '/api', token };

  // 启动阶段：boot（引擎初始化）→ ready（交给真控制台）→ failed
  let phase: 'boot' | 'ready' | 'failed' = 'boot';
  let bootNote = '正在唤醒记忆与人格';
  const bootStarted = Date.now();
  let engineRef: Engine | null = null;

  const server = createServer(async (req, res) => {
    // 还没就绪：只认启动页与健康检查，其余一律 503（前端据此继续等）
    if (phase !== 'ready' || !engineRef) {
      try {
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (path === '/api/health') {
          res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ok: false, booting: true, phase, note: bootNote, startedAt: bootStarted, elapsedMs: Date.now() - bootStarted }));
          return;
        }
        if (path === '/' || path === '/index.html' || path === '/console') {
          const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token') ?? '';
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(renderSplash({ token, matched: q === token, phase, note: bootNote, startedAt: bootStarted, port: opts.port, name: splashName }));
          return;
        }
        if (path === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (path === '/api/boot') {
          const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token') ?? '';
          const okTok = q === token || req.headers['x-persona-token'] === token;
          res.writeHead(okTok ? 200 : 401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(okTok ? { ok: true, phase, note: bootNote, startedAt: bootStarted } : { ok: false, error: 'unauthorized' }));
          return;
        }
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, booting: true, phase, note: bootNote }));
        return;
      } catch {
        res.writeHead(500);
        res.end();
        return;
      }
    }

    try {
      const handled = await handleConsole(engineRef, req, res, consoleOpts);
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: 'internal', message: msg }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => resolve());
  });
  const base = `http://${host}:${opts.port}`;
  const openUrl = `${base}/?token=${encodeURIComponent(token)}`;

  // 就绪前先开浏览器：双击启动时 1~2 秒内就能看到启动动效，而不是黑窗口干等。
  // 不重复弹标签的两道闸：
  //   1) 浏览器里的控制台每 10 秒写 runtime/console-heartbeat.json —— 2 分钟内有心跳说明页面已经开着；
  //   2) 10 分钟内已经开过（supervisor 崩溃自动重启时）也不再弹。
  // 实测背景：旧版每次重启都新开一个标签，一晚上攒到 8 个控制台页面，浏览器直接被拖到「无响应」。
  const stampFile = join(opts.memoryRoot, 'runtime', 'console-opened.stamp');
  const heartbeatFile = join(opts.memoryRoot, 'runtime', 'console-heartbeat.json');
  let openedRecently = false;
  let pageAlive = false;
  try {
    const at = Number(readFileSync(stampFile, 'utf8').trim() || 0);
    openedRecently = Number.isFinite(at) && Date.now() - at >= 0 && Date.now() - at < 10 * 60_000;
  } catch {
    openedRecently = false;
  }
  try {
    const beat = JSON.parse(readFileSync(heartbeatFile, 'utf8')) as { at?: number };
    const at = Number(beat?.at ?? 0);
    pageAlive = Number.isFinite(at) && Date.now() - at >= 0 && Date.now() - at < 2 * 60_000;
  } catch {
    pageAlive = false;
  }
  // 2026-11-28 主人反馈：双击后"很久没反应"，既没有加载动效、浏览器也不弹，不知道在启动还是死了。
  // 根因不止一个，两道闸都会挡：
  //   · 10 分钟 stamp 闸挡住了「用户手动双击」；
  //   · 2 分钟心跳闸更狠——主人刚关掉面板，心跳文件还是新的，这时双击就"检测到已有页面在运行"、
  //     一个标签都不开，同时守护进程那边的 opener 看到 stamp 也以为 serve 已经开过了，双双沉默。
  // 所以：PERSONA_SUP_BOOT=1（本次双击后的第一次启动）时两道闸全部忽略，明确的人工意图优先。
  const manualBoot = process.env.PERSONA_SUP_BOOT === '1';
  if (opts.open !== false && process.env.PERSONA_NO_OPEN !== '1' && (manualBoot || (!pageAlive && !openedRecently))) {
    const opened = openBrowser(openUrl);
    console.log(opened.ok ? `  已打开启动页（就绪后自动进入控制台）：${openUrl}` : `  自动打开浏览器失败（${opened.detail}），请手动访问：${openUrl}`);
    // 标记：supervisor 的独立 opener 看到新标记就不再开第二个标签页
    try {
      writeFileSync(stampFile, String(Date.now()), 'utf8');
    } catch {
      /* 标记写不进只是可能多开一个标签，不影响启动 */
    }
  } else if (pageAlive) {
    console.log('  检测到已有控制台页面在运行（心跳 2 分钟内），这次不再重复打开：' + openUrl);
  } else if (openedRecently) {
    console.log('  10 分钟内已经打开过页面，这次不重复弹窗（地址：' + openUrl + '）');
  }

  try {
    engineRef = await Engine.create(opts.memoryRoot);
  } catch (err) {
    phase = 'failed';
    bootNote = err instanceof Error ? err.message : String(err);
    console.error('[persona-agent] 引擎初始化失败：' + bootNote);
    throw err;
  }
  const engine = engineRef as Engine;

  try {
    bootNote = '正在整理运行日志';
    const { rotateJsonl } = await import('./core/retention.ts');
    const rt = engine.store.runtimeDir;
    for (const name of ['console-supervisor.log', 'platform3bridge-boot.log', 'platform3bridge-boot.stdout.log', 'chattts-server.log', 'tts-server.log']) {
      rotateJsonl(`${rt}/${name}`, 1_500_000, 600);
    }
    rotateJsonl(`${rt}/link-heartbeat.jsonl`, 2 * 1024 * 1024, 800);
    rotateJsonl(`${rt}/proactive-run.jsonl`, 2 * 1024 * 1024, 800);
    // 平台1浏览器 profile 的纯缓存/遥测目录（Cache/Code Cache/component_crx_cache/ProvenanceData…）
    // 会攒到 800MB+ 且可再生成：每 7 天清一次，登录态（Cookies/Local Storage/IndexedDB）不碰。
    const marker = `${rt}/.cache-prune-at`;
    let last = 0;
    try {
      last = Number((await import('node:fs')).readFileSync(marker, 'utf8').trim() || 0) || 0;
    } catch {
      last = 0;
    }
    if (Date.now() - last > 7 * 24 * 60 * 60_000) {
      const { pruneProfileCaches } = await import('./core/retention.ts');
      const profile = `${rt}/platform1-bot-profile`;
      if (existsSync(profile)) {
        const removed = pruneProfileCaches(profile);
        console.log(`[retention] 清理浏览器缓存目录 ${removed} 个`);
      }
      try {
        writeFileSync(marker, String(Date.now()), 'utf8');
      } catch {
        /* 记不下时间就下次再试 */
      }
    }
  } catch {
    /* 滚动失败不影响启动 */
  }

  // 收掉上个进程遗留的可见平台1窗口：空闲关窗定时器随进程退出而丢失，窗口会一直挂着，
  // 既占着 Cookies 库（状态显示「连接不上」），又会被后续任务复用、抢鼠标。
  try {
    const { closeOrphanVisibleWindow } = await import('./core/platform1web.ts');
    const r = await closeOrphanVisibleWindow(engine);
    if (r.closed) console.log('[platform1] closed orphan visible window');
  } catch {
    /* 关不掉不影响启动 */
  }

  // 原始存档自动压缩：热区分片超过阈值就把最旧的天压成 .gz（只压缩、不删除，仍可查看/导出）
  try {
    bootNote = '正在压缩历史存档';
    const values = (await engine.settings.load()).values;
    const mb = Math.max(8, Number(values['archive.compressMB'] ?? 64) || 64);
    const keepDays = Math.max(1, Number(values['archive.keepHotDays'] ?? 14) || 14);
    const r = await engine.store.compressArchiveBySize(mb * 1024 * 1024, keepDays);
    if (r.moved > 0) console.log(`[retention] 原始存档压缩 ${r.moved} 天（热区剩 ${(r.total / 1048576).toFixed(1)}MB / 上限 ${mb}MB）`);
  } catch {
    /* 压缩失败不影响启动 */
  }

  // 平台1内容通道：内置插件 + 用户目录数据目录，第一次启动就自动接好（向导只负责建 venv / 装依赖）
  try {
    bootNote = '正在接线平台1内容通道';
    const { ensureToolkitConfig } = await import('./core/platform1Setup.ts');
    const cfg = await ensureToolkitConfig(engine.store.memoryRoot);
    // 2026-12-15：社区版 ensureToolkitConfig 是 async 的桩（返回 Promise），原来没 await，
    // 于是首启必打一行「平台1通道配置写入失败：undefined」。这里 await 并把「平台未内置」
    // 当成正常状态（社区版本来就没有平台连接器），不再吓用户。
    if (!cfg.ok && cfg.error !== 'bundled_toolkit_missing' && cfg.error !== 'platform_not_available') {
      console.warn('[persona-agent] 平台1通道配置写入失败：' + String(cfg.error ?? cfg.message ?? 'unknown'));
    }
  } catch {
    /* 向导模块不可用不影响主控制台 */
  }

  // 首次运行：人格为空时套用内置默认人格（默认人格只是示例；想换可在控制台「人格核心」里换）。
  // 2026-11-22 修：启动页标题/名字改为跟随当前人格——换人格后重启，启动页显示的是她的新名字，不再写死。
  try {
    bootNote = '正在点亮人格';
    const k = await engine.persona.load();
    const cur = String(k?.name ?? '').trim();
    if (!cur) {
      const { listPresets, applyPreset } = await import('./core/persona-presets.ts');
      const presets = listPresets(engine);
      // 首次运行只套用中性默认人格；不把任何具体角色写死成“必须先用她”。
      const pick = presets.find((p) => p.id === 'default') ?? presets[0];
      if (pick) await applyPreset(engine, pick.id).catch(() => undefined);
      const after = await engine.persona.load().catch(() => null);
      splashName = String(after?.name ?? '').trim() || splashName;
    } else {
      splashName = cur;
    }
  } catch {
    /* 自动应用失败不影响启动，用户可在控制台手选 */
  }

  // 首次运行自检：只检测与记录，缺依赖时由控制台弹窗询问；不阻塞启动
  try {
    bootNote = '正在做首次自检';
    const { initSetup, degradeFor } = await import('./core/setup.ts');
    const values = (await engine.settings.load()).values;
    const st = await initSetup(engine.store.memoryRoot, values);
    if (st.declined && !st.ok) {
      await degradeFor(engine.store.memoryRoot, st, engine.settings as never, (d) => void engine.store.audit({ at: Date.now(), type: 'config', scope: 'setup', detail: d }).catch(() => undefined));
    }
  } catch {
    /* 自检失败不影响启动 */
  }

  // 平台通道（平台3/平台4已剥离，这里是平台1等内置通道）
  try {
    bootNote = '正在接管平台通道';
  } catch {
    /* ignore */
  }
  const ch = await startChannels(engine);

  // 连接器收消息中枢：有连接器声明 receive 且实现了 inbound，就在这里接进管线（社区版的主通道）
  let bridges = { started: [], problems: [], stop: async () => {} };
  try {
    bootNote = '正在接连接器';
    const { startConnectorBridges } = await import('./core/connectors/bridge.ts');
    bridges = await startConnectorBridges(engine, (detail) => engine.store.audit(detail).catch(() => undefined));
    if (bridges.started.length) {
      console.log('[connectors] 收消息已接管：' + bridges.started.map((x) => x.connector + (x.canSend ? '(收发)' : '(只收)')).join(', '));
    }
  } catch (err) {
    console.warn('[connectors] 收消息中枢启动失败：' + (err instanceof Error ? err.message : String(err)));
  }

  phase = 'ready';
  bootNote = '就绪';

  return {
    url: base,
    openUrl,
    token,
    channels: ch,
    close: () =>
      new Promise<void>((resolve, reject) => {
        void Promise.resolve(bridges.stop())
          .catch(() => undefined)
          .then(() => stopChannels())
          .finally(() => server.close((e) => (e ? reject(e) : resolve())));
      }),
  };
}

/** 应用对外名（软件叫天枢；陪伴人格名不占启动页标题）。 */
const APP_NAME = '天枢';

/** 启动页当前显示的人格名：启动时从 persona 读，读不到用中性名（不写死任何角色）。 */
let splashName = 'persona-agent';

/** 内置启动页：无外部资源、无外部字体，断网也能显示；就绪后自己跳控制台 */
function renderSplash(o: { token: string; matched: boolean; phase: string; note: string; startedAt: number; port: number; name?: string }): string {
  const label = escapeHtml(String(o.name ?? '').trim() || 'persona-agent');
  const next = `/?token=${encodeURIComponent(o.token)}`;
  const failed = o.phase === 'failed';
  /* 启动页：2026-11-28 主人反馈「点开后一点动静都没有，不知道在启动还是死了」——
     以前为了省显卡把动画全删了，只剩一行字，慢机器上就像卡死。现在加回轻量动效：
     纯 CSS 的流光进度条 + 呼吸点，不占显卡、不跑动画帧循环；阶段文字仍由 /api/boot 轮询更新。 */
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${APP_NAME} · 正在启动</title>
<style>
  :root{--ink:#dbe7ff;--dim:#7f8db3}
  *{box-sizing:border-box}
  html,body{height:100%;margin:0}
  body{background:radial-gradient(120% 90% at 50% 10%,#0b1730 0%,#04070f 60%,#02030a 100%);color:var(--ink);
       font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;display:grid;place-items:center}
  .wrap{display:flex;flex-direction:column;align-items:center;gap:14px;padding:32px;text-align:center}
  h1{margin:0;font-size:20px;font-weight:600;letter-spacing:.14em}
  .sub{margin:0;color:var(--dim);font-size:13px;letter-spacing:.05em}
  .meta{font-size:12px;color:var(--dim);letter-spacing:.03em}
  .tips{margin-top:4px;font-size:12px;color:#93a2c9;line-height:1.7;max-width:320px}
  .err{color:#ffb4b4;max-width:460px;font-size:13px;line-height:1.6;word-break:break-all}
  .bar{width:200px;height:4px;border-radius:3px;background:#101d38;overflow:hidden;position:relative}
  .bar i{position:absolute;top:0;height:100%;width:42%;border-radius:3px;
         background:linear-gradient(90deg,#2c5cff,#7fd6ff,#2c5cff);animation:slide 1.5s ease-in-out infinite}
  .dots{display:inline-flex;gap:6px;margin-top:2px}
  .dots i{width:6px;height:6px;border-radius:50%;background:#6ea8ff;animation:blink 1.2s infinite}
  .dots i:nth-child(2){animation-delay:.2s}
  .dots i:nth-child(3){animation-delay:.4s}
  @keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(250%)}}
  @keyframes blink{0%,100%{opacity:.2;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}
  @media (prefers-reduced-motion:reduce){.bar i,.dots i{animation:none}.bar i{width:100%}}
</style></head>
<body>
<div class="wrap">
  <h1>${APP_NAME}</h1>
  <div class="bar"><i></i></div>
  <p class="sub">${failed ? '启动遇到问题' : o.matched ? `${label} · 正在启动，请稍候` : '这个地址缺少 token'}</p>
  <div class="meta"><span id="stage">${escapeHtml(o.note)}</span> · <span id="elapsed">0.0s</span></div>
  <div class="dots"><i></i><i></i><i></i></div>
  ${failed ? `<div class="err">${escapeHtml(o.note)}<br>窗口里有完整报错，修复后会自动重启。</div>` : !o.matched ? `<div class="tips">这不是启动器打开的链接，所以没有访问凭证。<br>请用启动器自动打开的页面，或打开数据目录上一级的 <code>控制台地址.txt</code>（里面是带 token 的完整地址）。</div>` : `<div class="tips">首次启动要初始化记忆库，可能慢一点；<br>就绪后这个页面会自动进入控制台，不用手动刷新。</div>`}
</div>
<script>
(function(){
  var NEXT = ${JSON.stringify(o.matched ? next : '')};
  var started = ${o.startedAt};
  var stageEl = document.getElementById('stage'), elEl = document.getElementById('elapsed');
  function tick(){ var ms = Date.now() - started; if (elEl) elEl.textContent = (ms / 1000).toFixed(1) + 's'; }
  tick(); setInterval(tick, 500);
  var tries = 0;
  function poll(){
    tries++;
    fetch('/api/health', { headers: { 'x-persona-token': ${JSON.stringify(o.token)} }, cache: 'no-store' })
      .then(function(r){ if (r.ok) { if (NEXT) location.replace(NEXT); return null; } return r.json().catch(function(){ return null; }); })
      .then(function(j){ if (j && stageEl && j.note) stageEl.textContent = j.note; if (tries > 600 && NEXT) location.replace(NEXT); })
      .catch(function(){ if (tries > 900 && NEXT) location.replace(NEXT); });
  }
  setInterval(poll, 1000); setTimeout(poll, 300);
})();
</script>
</body></html>`;
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
