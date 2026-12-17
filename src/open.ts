/**
 * 打开浏览器（跨平台，零依赖）。
 * - Windows: rundll32 url.dll,FileProtocolHandler（最稳）；失败再退回 cmd /c start ""
 *   注意不能用 `cmd /c start "" <url>` 当唯一手段：cmd 会把 `?token=...` 之后的部分
 *   当成要执行的文件，弹「Windows 找不到文件」的报错框（现场复现过）。
 * - macOS: open
 * - Linux: xdg-open
 * 失败不抛错（无头/服务器环境下只是不弹）。
 */

import { spawn } from 'node:child_process';

function launch(cmd: string, args: string[]): boolean {
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => undefined);
    p.unref();
    return true;
  } catch {
    return false;
  }
}

export function openBrowser(url: string): { ok: boolean; detail: string } {
  const platform = process.platform;
  if (platform === 'win32') {
    if (launch('rundll32.exe', ['url.dll,FileProtocolHandler', url])) return { ok: true, detail: 'rundll32 url.dll,FileProtocolHandler' };
    if (launch('cmd', ['/c', 'start', '', url])) return { ok: true, detail: `cmd /c start "" ${url}` };
    return { ok: false, detail: 'rundll32 与 cmd start 都不可用' };
  }
  const cmd = platform === 'darwin' ? 'open' : 'xdg-open';
  return launch(cmd, [url]) ? { ok: true, detail: `${cmd} ${url}` } : { ok: false, detail: `${cmd} 启动失败` };
}
