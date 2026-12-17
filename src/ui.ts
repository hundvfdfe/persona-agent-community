/**
 * 控制台单页 UI。
 *
 * 页面本体放在 src/console.html（构建时原样拷到 lib/console.html）：
 *  - 避免把整页 HTML/CSS/JS 塞进 TS 模板字符串（反引号与 ${} 会互相打架）；
 *  - 页面本身不依赖任何外链 CDN，断网也能打开。
 * 这里只做一件事：读文件 + 注入 API 前缀。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let cached: string | null = null;

export function renderHtml(apiBase = '/api'): string {
  if (cached === null) {
    try {
      cached = readFileSync(join(import.meta.dirname, 'console.html'), 'utf8');
    } catch (e) {
      cached = `<!doctype html><meta charset="utf-8"><title>UI 缺失</title>
<h1>控制台页面资源缺失</h1><p>lib/console.html 没有随包安装：${String(e)}</p>`;
    }
  }
  return cached.split('__API_BASE__').join(apiBase);
}
