/**
 * 控制台鉴权（一次性 token）
 *
 * 背景（实测）：dsh 的 browser-trust fence 会拦 `/` 和 `/api/*`（401），但**不会拦插件自己注册的路由**，
 * 于是 `/persona-agent` 与 `/api/persona-agent/*` 当时是裸奔的：同机任何进程都能读记忆和配置。
 *
 * 方案（不依赖宿主内部实现）：
 *  - 每个安装生成一个随机 token，落在 `<memoryRoot>/runtime/console-token.txt`（仅本机可读）。
 *  - 所有控制台页面与接口都要求 token：`?token=`、`x-persona-token` 头、或 cookie `persona_token`。
 *  - 页面首次带 `?token=` 打开时下发 cookie，之后的 fetch（同源带 cookie）无需再带。
 *  - 宿主里（bundle 模式）额外用 `tapIndex` 把 token 注入到受信任页面，客户端面板据此加请求头。
 *  - 未认证一律 401，且不泄露任何记忆/配置内容。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const TOKEN_COOKIE = 'persona_token';
export const TOKEN_HEADER = 'x-persona-token';

export async function resolveToken(memoryRoot: string): Promise<string> {
  const dir = join(memoryRoot, 'runtime');
  const file = join(dir, 'console-token.txt');
  if (existsSync(file)) {
    const t = (await readFile(file, 'utf8')).trim();
    if (t.length >= 24) return t;
  }
  const token = randomBytes(24).toString('hex');
  await mkdir(dir, { recursive: true });
  await writeFile(file, token, 'utf8');
  await chmod(file, 0o600).catch(() => undefined);
  return token;
}

/** 从请求里取 token：query > header > cookie */
export function tokenFrom(req: { headers?: Record<string, unknown>; url?: string }): string | null {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const q = url.searchParams.get('token');
  if (q) return q;
  const h = req.headers?.[TOKEN_HEADER];
  if (typeof h === 'string' && h) return h;
  if (Array.isArray(h) && typeof h[0] === 'string') return h[0];
  const cookie = req.headers?.cookie;
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === TOKEN_COOKIE) return rest.join('=');
    }
  }
  return null;
}

export function isAuthorized(req: { headers?: Record<string, unknown>; url?: string }, expected: string): boolean {
  const got = tokenFrom(req);
  if (!got || got.length !== expected.length) return false;
  // 常数时间比较，避免时序侧信道
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** 页面首次带 token 打开时下发 cookie（后续同源请求自动带上） */
export function authCookie(token: string): string {
  return `${TOKEN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
}

/** 把 token 注入受信任页面，供客户端面板读取（只在宿主 index 渲染时调用） */
export function injectTokenIntoHtml(html: string, token: string): string {
  const snippet = `<script>window.__PERSONA_TOKEN__=${JSON.stringify(token)};</script>`;
  return html.includes('</head>') ? html.replace('</head>', `${snippet}</head>`) : snippet + html;
}
