/**
 * dsh bundle 入口（host 半）
 *
 * 安装方式：dsh plugin --profile <name> add ./persona-agent-0.1.0.tgz
 * 装载方式：cordis.patch.yml 里 `- insert: [{ id: persona-agent, name: persona-agent }]`
 *
 * 只依赖宿主已核实的服务（settings / systemPrompt / tools / webServer），全部按可选处理：
 * 缺任何一个都只降级对应功能，不让插件加载失败。
 */

import { Engine } from './core/pipeline.ts';
import { openBrowser } from './open.ts';
import { assertOutbound } from './core/privacy.ts';
import { resolveToken, injectTokenIntoHtml } from './core/auth.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const name = 'persona-agent';

/** 宿主 Web 服务的路由契约（已核实）：kind 只有 exact / prefix，重复 (kind,path) 会抛错 */
export const inject = ['webServer'];

export interface PluginConfig {
  memoryRoot?: string;
  personaRoot?: string;
  exposeTools?: boolean;
  /** 工具冲突时的命名空间前缀（默认 persona_；被占用会自动加前缀重注册） */
  toolPrefix?: string;
  consolePath?: string;
  /** 聊天发生在平台里；控制台仅后台终端 */
  apiPrefix?: string;
}

type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: unknown) => Promise<unknown>;
};

/**
 * 工具注册的命名空间隔离 / 冲突检测。
 * 宿主 tools.register 遇到同名工具可能抛错或覆盖；这里先探测，冲突时自动加 `persona_` 前缀重注册，
 * 并返回实际注册名，避免“新插件注册了同名 platform1_search 就把整个插件加载搞崩”。
 */
export function registerToolSafe(
  tools: {
    register: (def: ToolDef) => () => void;
    list?: () => Array<{ name?: string }> | Record<string, unknown>;
    has?: (name: string) => boolean;
  },
  def: ToolDef,
  prefix = 'persona_',
): (() => void) & { registeredName?: string } {
  const taken = new Set<string>();
  try {
    if (typeof tools.has === 'function') {
      // 探测式：names 未知时逐个 try 由调用方 register 抛错兜底
    } else if (typeof tools.list === 'function') {
      const l = tools.list();
      const arr = Array.isArray(l) ? l : Object.values(l ?? {});
      for (const t of arr) if (t && typeof t === 'object' && typeof (t as { name?: string }).name === 'string') taken.add(String((t as { name?: string }).name));
    }
  } catch {
    /* 探测失败不阻断注册 */
  }
  const exists = (name: string) => {
    try {
      if (typeof tools.has === 'function') return tools.has(name);
    } catch {
      /* ignore */
    }
    return taken.has(name);
  };
  const pickName = (name: string): string => {
    if (!exists(name)) return name;
    const ns = name.startsWith(prefix) ? name : prefix + name;
    if (!exists(ns)) return ns;
    let i = 2;
    while (exists(`${ns}_${i}`)) i++;
    return `${ns}_${i}`;
  };
  let name = pickName(def.name);
  try {
    const d = tools.register({ ...def, name });
    (d as (() => void) & { registeredName?: string }).registeredName = name;
    return d as (() => void) & { registeredName?: string };
  } catch (e) {
    // 宿主没提供 list/has 且同名冲突 → 直接加命名空间重试一次
    const ns = def.name.startsWith(prefix) ? `${def.name}_2` : prefix + def.name;
    const d = tools.register({ ...def, name: ns });
    (d as (() => void) & { registeredName?: string }).registeredName = ns;
    try {
      console.warn(`[persona-agent] 工具名冲突：${def.name} → 已用命名空间 ${ns}（${String(e)}）`);
    } catch {
      /* ignore */
    }
    return d as (() => void) & { registeredName?: string };
  }
}

type AnyFn = (...args: any[]) => any;
export interface HostContext {
  get?: (key: string) => unknown;
  logger?: (msg: string) => void;
  [k: string]: unknown;
}

interface WebRouteLike {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: any, res: any) => void | Promise<void>;
}

let engineRef: Engine | null = null;

export function engine(): Engine | null {
  return engineRef;
}

export async function apply(ctx: HostContext, config: PluginConfig = {}): Promise<() => Promise<void>> {
  const warn = (m: string) => (ctx.logger ? ctx.logger(`[persona-agent] ${m}`) : console.warn(`[persona-agent] ${m}`));
  const disposers: Array<() => void> = [];

  const dshHome = process.env.DSH_HOME ?? `${process.env.USERPROFILE ?? process.env.HOME ?? '.'}/.dsh`;
  const root = config.memoryRoot || process.env.PERSONA_ROOT || `${dshHome}/persona-agent`;
  const consolePath = config.consolePath || '/persona-agent';
  const apiPrefix = config.apiPrefix || '/api/persona-agent';

  const engine = await Engine.create(root, config.personaRoot);
  engineRef = engine;
  // 平台通道：懒加载（平台3/平台4适配器缺失时整块跳过，不影响插件加载；也便于后期整块摘掉）
  let channelInfo: { platform3: { ok: boolean; port?: number; error?: string; hint?: string } } | null = null;
  try {
    const { startChannels } = await import('./core/channels.ts');
    channelInfo = await startChannels(engine);
    warn(`平台3 通道：${channelInfo.platform3.ok ? `已监听 ${channelInfo.platform3.port}` : `未就绪（${channelInfo.platform3.error}）`}`);
  } catch (e) {
    warn(`平台3 通道启动失败：${String(e)}`);
  }
  const token = await resolveToken(engine.store.memoryRoot);
  const connection = ctx.get?.('connection') as
    | {
        requestRejection?: (request: { headers: Record<string, unknown> }) => 401 | 403 | undefined;
        authenticatedUrl?: (baseUrl: string) => string;
      }
    | undefined;
  const fence = (req: { headers?: Record<string, unknown> }): 401 | 403 | undefined => {
    try {
      return connection?.requestRejection ? connection.requestRejection({ headers: req.headers ?? {} }) : undefined;
    } catch {
      // 围栏自身异常 → 拒绝（fail-closed）
      return 401;
    }
  };
  const openUrlFor = (path: string): string => {
    const base = originBase + path;
    return connection?.authenticatedUrl ? connection.authenticatedUrl(base) : base + '?token=' + encodeURIComponent(token);
  };

  /* 1) 控制台 + 接口挂到宿主 webServer（kind 必须是 exact / prefix） */
  const webServer = ctx.get?.('webServer') as
    | { register?: (route: WebRouteLike) => () => void; registerFallback?: AnyFn }
    | undefined;
  if (webServer?.register) {
    try {
      // 页面：精确路径
      disposers.push(
        webServer.register({
          kind: 'exact',
          path: consolePath,
          handler: async (req: any, res: any) => {
            const rej = fence(req);
            if (rej) {
              res.writeHead(rej, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'unauthorized', by: 'host-fence' }));
              return;
            }
            const { handleConsole } = await import('./console.ts');
            const handled = await handleConsole(engine, req, res, {
              pagePath: consolePath,
              apiPrefix,
              token,
              hostAuthenticated: !!connection?.requestRejection,
            });
            if (!handled) {
              res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'not_found' }));
            }
          },
        }),
      );
      // 接口：前缀匹配
      disposers.push(
        webServer.register({
          kind: 'prefix',
          path: apiPrefix,
          handler: async (req: any, res: any) => {
            const rej = fence(req);
            if (rej) {
              res.writeHead(rej, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'unauthorized', by: 'host-fence' }));
              return;
            }
            const { handleConsole } = await import('./console.ts');
            await handleConsole(engine, req, res, {
              pagePath: consolePath,
              apiPrefix,
              token,
              hostAuthenticated: !!connection?.requestRejection,
            });
          },
        }),
      );
    } catch (e) {
      warn(`webServer.register 失败，控制台不可用：${String(e)}`);
    }
  } else {
    warn('未取到 webServer 服务：控制台路由未挂载（引擎与工具仍工作，可改用独立模式启动）');
  }

  /* 2) 人格地基 → systemPrompt 的 stable 段 */
  let kernelCache = await engine.persona.load();
  const sp = ctx.get?.('systemPrompt') as
    | {
        section?: (s: { name: string; order?: number; text: string | (() => string) }) => () => void;
      }
    | undefined;
  if (sp?.section) {
    try {
      disposers.push(
        sp.section({
          name: 'persona-agent.kernel',
          order: 10,
          text: () => {
            const k = kernelCache;
            return [
              '[人格地基 · 不可协商]',
              k.name ? `名字：${k.name}` : '',
              k.identity ? `身份：${k.identity}` : '',
              k.relation ? `与用户的关系：${k.relation}` : '',
              k.speech ? `说话方式：${k.speech}` : '',
              k.boundaries.length ? `硬边界：${k.boundaries.join('；')}` : '',
              '安全不变量：不声称真实意识；不擅自改核心身份；不为情绪编造事实；不用情绪绑架用户。',
            ]
              .filter(Boolean)
              .join('\n');
          },
        }),
      );
    } catch (e) {
      warn(`systemPrompt.section 注册失败：${String(e)}`);
    }
  }

  // 定时刷新 Kernel 缓存，让控制台保存后下一轮即可生效
  const refreshKernel = async () => {
    kernelCache = await engine.persona.load();
  };
  const kernelTimer = setInterval(() => {
    void refreshKernel();
  }, 5_000);
  disposers.push(() => clearInterval(kernelTimer));

  /* 3) 只读记忆工具 */
  const tools = ctx.get?.('tools') as
    | {
        register?: (def: {
          name: string;
          description: string;
          parameters: Record<string, unknown>;
          execute: (args: unknown) => Promise<unknown>;
        }) => () => void;
        list?: () => Array<{ name?: string }> | Record<string, unknown>;
        has?: (name: string) => boolean;
      }
    | undefined;
  if (tools?.register && config.exposeTools !== false) {
    try {
      disposers.push(
        registerToolSafe(tools, {
          name: 'memory_search',
          description: '在本地记忆库中检索相关记忆（只读，返回摘要与追溯指针；不会返回被隐私闸拦截的内容）。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: '检索词或问题' } },
            required: ['query'],
          },
          execute: async (args: unknown) => {
            const q = String((args as { query?: string })?.query ?? '');
            const { retrieve } = await import('./core/retrieval.ts');
            const items = engine.store.memoryCandidatesForTurn(q, { scopeType: 'owner', scopeId: 'main', subject: 'owner' });
            const r = retrieve(
              items,
              q,
              { scope_type: 'owner', scope_id: 'main', requester: 'owner', isOwner: true },
              { g1MinScore: 0.35, g1MinMargin: 0.1, confHigh: 0.8, confMid: 0.55, injectCount: 4 },
            );
            return { block: r.block, confidence: r.confidence, trace: r.trace };
          },
        }, config.toolPrefix),
      );
    } catch (e) {
      warn(`tools.register 失败：${String(e)}`);
    }
  }

  /* 2.5) 宿主双闸口：agent/pre-step 可写（可拒绝），llm/stream 只读终检（不通过则不调 next） */
  const bus = ctx as unknown as { on?: (name: string, fn: (...args: unknown[]) => unknown) => () => void };
  const payloadSafe = (payload: unknown): boolean => {
    try {
      return assertOutbound(JSON.stringify(payload ?? '')).ok;
    } catch {
      return false; // fail-closed
    }
  };
  if (ctx.effect && bus.on) {
    try {
      disposers.push(
        ctx.effect(
          () =>
            bus.on!('agent/pre-step', (payload: unknown) => {
              if (!payloadSafe(payload)) return { kind: 'reject' };
              return undefined;
            }),
          'persona-agent: pre-step gate',
        ),
      );
      disposers.push(
        ctx.effect(
          () =>
            bus.on!('llm/stream', (options: unknown, next: () => unknown) => {
              if (!payloadSafe(options)) throw new Error('persona-agent: outbound gate blocked');
              return next();
            }),
          'persona-agent: llm/stream gate',
        ),
      );
    } catch (e) {
      warn('双闸口事件挂载失败：' + String(e));
    }
  }

  /* 3.5) 把 token 注入受信任页面（宿主的 index 渲染），供客户端面板带请求头 */
  try {
    (webServer as { tapIndex?: (fn: (html: string) => string) => () => void } | undefined)?.tapIndex?.((html) =>
      injectTokenIntoHtml(html, token),
    );
  } catch (e) {
    warn(`tapIndex 注入 token 失败：${String(e)}`);
  }

  /* 4) 启动后自动弹出控制台（每实例最多 6 小时弹一次，避免重载时反复弹窗） */
  const origin = () => (webServer as { getOrigin?: () => string } | undefined)?.getOrigin?.() ?? 'http://127.0.0.1:49404';
  const originBase = origin();
  try {
    const marker = join(engine.store.runtimeDir, 'console-opened.json');
    let last = 0;
    if (existsSync(marker)) {
      try {
        last = Number((JSON.parse(await readFile(marker, 'utf8')) as { at?: number }).at ?? 0);
      } catch {
        last = 0;
      }
    }
    if (Date.now() - last > 6 * 3600_000) {
      const url = openUrlFor(consolePath);
      await mkdir(engine.store.runtimeDir, { recursive: true });
      await writeFile(marker, JSON.stringify({ at: Date.now(), url }), 'utf8');
      const r = openBrowser(url);
      warn(`控制台已尝试自动打开：${url}${r.ok ? '' : '（弹出失败：' + r.detail + '，可手动访问）'}`);
    }
  } catch (e) {
    warn(`自动打开控制台失败：${String(e)}`);
  }

  /* 5) 工具：让 Agent 或用户从 dsh 里直接取出/打开控制台 */
  if (tools?.register) {
    try {
      disposers.push(
        registerToolSafe(tools, {
          name: 'persona_console',
          description:
            '返回并打开陪伴 Agent 的后台控制台地址（控制台只做后台管理：配置模型、看记忆/状态、配平台账号；聊天发生在 平台3/平台4/平台1里）。',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            const url = openUrlFor(consolePath);
            const r = openBrowser(url);
            return { url, opened: r.ok, detail: r.detail };
          },
        }, config.toolPrefix),
      );
    } catch (e) {
      warn(`persona_console 工具注册失败：${String(e)}`);
    }
  }

  warn(`已就绪：控制台 ${consolePath}，记忆根目录 ${engine.store.memoryRoot}`);

  return async () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* 卸载异常忽略 */
      }
    }
    try {
      const { stopChannels } = await import('./core/channels.ts');
      await stopChannels();
    } catch {
      /* ignore */
    }
    engineRef = null;
  };
}
