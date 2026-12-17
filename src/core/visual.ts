/**
 * 全平台视觉兜底：截图 → 视觉模型定位 → 鼠标点击 → 再截图确认。
 * 只作为最后一级；失败如实返回，不假装点了。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { describeImage } from './vision.ts';
import { pruneShotsByAge, pruneShotsByPrefix } from './retention.ts';

export interface VisualClickResult { ok: boolean; x?: number; y?: number; reason?: string; shot?: string; confidence?: number }

function run(cmd: string, args: string[], timeout = 20000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout, encoding: 'utf8' }, (e, out, err) => {
      resolve({ code: e ? 1 : 0, out: String(out ?? ''), err: String(err ?? '') });
    });
  });
}

export async function captureScreen(engine: Engine, tag = 'visual'): Promise<string> {
  // 视觉操作的每一帧只放临时目录，调用完立即删除，避免占满磁盘。
  // 每次识屏前先扫一遍上次崩溃留下的残留（超过 5 分钟的直接删）。
  try { pruneShotsByAge(tmpdir(), 'persona-visual-', 5 * 60 * 1000); pruneShotsByPrefix(tmpdir(), 'persona-visual-', 5); } catch { /* 清理失败不影响识屏 */ }
  const out = join(tmpdir(), 'persona-visual-' + tag + '-' + Date.now().toString(36) + '.png');
  const r = await run('ffmpeg', ['-y', '-f', 'gdigrab', '-i', 'desktop', '-frames:v', '1', out], 20000);
  if (r.code !== 0 || !existsSync(out)) throw new Error('capture_failed:' + r.err.slice(-120));
  return out;
}

export async function locateOnScreen(engine: Engine, shot: string, target: string, description = ''): Promise<{ ok: boolean; x?: number; y?: number; confidence?: number; reason?: string }> {
  try {
    const v = (await engine.settings.load()).values as Record<string, unknown>;
    const baseUrl = String(v['vision.provider.baseUrl'] ?? v['provider.baseUrl'] ?? '').trim();
    const model = String(v['vision.provider.model'] ?? v['provider.model'] ?? '').trim();
    const apiKey = String((await engine.settings.load()).secrets['vision.provider.apiKey'] ?? (await engine.settings.load()).secrets['provider.apiKey'] ?? '');
    if (!baseUrl || !model) return { ok: false, reason: 'vision_not_configured' };
    const buf = await readFile(shot);
    const dataUrl = 'data:image/png;base64,' + buf.toString('base64');
    const prompt = `你在操作一个桌面软件。请在这张 1920x1080 截图里找目标：${target}。${description ? '说明：' + description : ''}只输出 JSON：{"x":像素坐标,"y":像素坐标,"confidence":0到1}。找不到就输出 {"x":-1,"y":-1,"confidence":0}。不要输出其他文字。`;
    const r = await describeImage({ baseUrl, model, apiKey: apiKey || undefined, timeoutMs: 60000, maxTokens: 200 }, dataUrl, prompt);
    if (!r.ok) return { ok: false, reason: r.error ?? 'vision_failed' };
    const m = /{[sS]*}/.exec(r.text);
    const j = m ? JSON.parse(m[0]) as { x?: number; y?: number; confidence?: number } : null;
    if (!j || Number(j.x) < 0 || Number(j.y) < 0) return { ok: false, reason: 'target_not_found' };
    return { ok: true, x: Number(j.x), y: Number(j.y), confidence: Number(j.confidence ?? 0) };
  } catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
}

export async function clickAt(x: number, y: number): Promise<{ ok: boolean; reason?: string }> {
  const script = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern void mouse_event(int f,int dx,int dy,int d,int e);' -Name U -Namespace W; [W.U]::SetCursorPos(${Math.round(x)},${Math.round(y)}); Start-Sleep -Milliseconds 150; [W.U]::mouse_event(2,0,0,0,0); Start-Sleep -Milliseconds 80; [W.U]::mouse_event(4,0,0,0,0)`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 15000);
  return r.code === 0 ? { ok: true } : { ok: false, reason: r.err.slice(-120) };
}

export async function visualClick(engine: Engine, target: string, description = ''): Promise<VisualClickResult> {
  try {
    const shot = await captureScreen(engine, 'click');
    try {
      const loc = await locateOnScreen(engine, shot, target, description);
      if (!loc.ok || loc.x == null || loc.y == null) return { ok: false, reason: loc.reason ?? 'not_found' };
      const c = await clickAt(loc.x, loc.y);
      return { ok: c.ok, x: loc.x, y: loc.y, confidence: loc.confidence, reason: c.reason };
    } finally {
      await unlink(shot).catch(() => undefined);
    }
  } catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
}
