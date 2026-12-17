/**
 * 屏幕级操作（Windows）：截取指定窗口、把鼠标点到坐标、把中文文本打进焦点控件。
 *
 * 用途：平台3 这类没有稳定协议的客户端只能「像人一样」操作时，这里提供最小可用的
 * 截图 / 点击 / 输入原语。刻意不内置任何业务动作——怎么找目标、点哪里，由调用方
 * （或视觉模型）决定，避免把不可逆动作藏进底层。
 *
 * 依赖：Windows PowerShell + System.Drawing + user32 P/Invoke（无需额外安装）。
 * 注意：本环境不允许用管道抓子进程输出，所以 PowerShell 的 stdout/stderr 是
 * 重定向到临时文件再读回来的（直接 pipe 会 EPERM）。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pruneShots } from './retention.ts';

export interface ScreenWindow {
  title: string;
  hwnd: string;
  pid: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

const POWERSHELL = process.env.PERSONA_POWERSHELL || 'powershell.exe';

/** 最近一次 PowerShell 的原始输出/错误，排查用。 */
export const screenActDebug: { lastErr: string; lastOut: string } = { lastErr: '', lastOut: '' };

function tmpBase(name: string): string {
  const dir = join(tmpdir(), 'persona-screenact');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}-${process.pid}-${Date.now().toString(36)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPs(script: string, timeoutMs = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
  const base = tmpBase('run');
  const file = `${base}.ps1`;
  const outFile = `${base}.out`;
  const errFile = `${base}.err`;
  // PowerShell 默认按 GBK 往管道里写中文，node 端按 UTF-8 读会变乱码，先强制 UTF-8。
  const body =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n' +
    '$OutputEncoding = [System.Text.Encoding]::UTF8\n' +
    script;
  try {
    writeFileSync(file, '\ufeff' + body, 'utf8');
  } catch {
    return { ok: false, out: '', err: 'write_script_failed' };
  }
  let outFd = -1;
  let errFd = -1;
  try {
    outFd = openSync(outFile, 'w');
    errFd = openSync(errFile, 'w');
  } catch {
    return { ok: false, out: '', err: 'open_out_failed' };
  }
  return new Promise((resolve) => {
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      try { closeSync(outFd); } catch { /* ignore */ }
      try { closeSync(errFd); } catch { /* ignore */ }
      let out = '';
      let err = '';
      try { out = readFileSync(outFile, 'utf8'); } catch { /* ignore */ }
      try { err = readFileSync(errFile, 'utf8'); } catch { /* ignore */ }
      try { unlinkSync(file); } catch { /* ignore */ }
      try { unlinkSync(outFile); } catch { /* ignore */ }
      try { unlinkSync(errFile); } catch { /* ignore */ }
      screenActDebug.lastErr = err.trim().slice(0, 600);
      screenActDebug.lastOut = out.slice(0, 600);
      resolve({ ok: code === 0, out: out.trim(), err: err.trim() });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      try { closeSync(outFd); } catch { /* ignore */ }
      try { closeSync(errFd); } catch { /* ignore */ }
      resolve({ ok: false, out: '', err: e.message });
    });
  });
}

/** 列出所有带标题的可见窗口（标题、句柄、pid、屏幕矩形）。 */
export async function listWindows(): Promise<ScreenWindow[]> {
  const script = String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
}
"@
$rows = @()
foreach ($p in Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' }) {
  $h = [IntPtr]$p.MainWindowHandle
  if (-not [W]::IsWindowVisible($h)) { continue }
  $r = New-Object W+RECT
  if (-not [W]::GetWindowRect($h, [ref]$r)) { continue }
  $rows += [pscustomobject]@{
    title = [string]$p.MainWindowTitle
    hwnd  = [string]$p.MainWindowHandle
    pid   = [int]$p.Id
    x = [int]$r.Left; y = [int]$r.Top
    w = [int]($r.Right - $r.Left); h = [int]($r.Bottom - $r.Top)
  }
}
$rows | ConvertTo-Json -Compress
`;
  const r = await runPs(script, 40_000);
  if (!r.ok || !r.out) return [];
  try {
    const parsed = JSON.parse(r.out) as ScreenWindow | ScreenWindow[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/** 按标题找第一个匹配（不区分大小写，包含即匹配）的窗口。 */
export async function findWindow(titlePart: string): Promise<ScreenWindow | null> {
  const all = await listWindows();
  const key = titlePart.toLowerCase();
  return all.find((w) => w.title.toLowerCase().includes(key)) ?? null;
}

/** 把某个窗口（或整屏）截成 PNG，返回文件路径。 */
export async function captureWindow(
  target: ScreenWindow | { titlePart?: string; hwnd?: string } | null,
  outPath: string,
): Promise<{ ok: boolean; path?: string; reason?: string }> {
  let hwnd = '';
  if (target && 'hwnd' in target && target.hwnd) hwnd = String(target.hwnd);
  else if (target && 'titlePart' in target && target.titlePart) {
    const w = await findWindow(target.titlePart);
    if (!w) return { ok: false, reason: 'window_not_found' };
    hwnd = w.hwnd;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  const outEsc = outPath.replace(/\\/g, '\\\\');
  const script = String.raw`
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class C {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
$hwnd = [IntPtr]([Int64]${hwnd})
if ($hwnd -ne [IntPtr]::Zero) { [void][C]::SetForegroundWindow($hwnd); Start-Sleep -Milliseconds 250 }
$r = New-Object C+RECT
if ($hwnd -ne [IntPtr]::Zero) {
  if (-not [C]::GetWindowRect($hwnd, [ref]$r)) { throw "GetWindowRect failed" }
  $r.Left = $r.Left + 8; $r.Top = $r.Top + 31
} else {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $r.Left = $b.X; $r.Top = $b.Y; $r.Right = $b.X + $b.Width; $r.Bottom = $b.Y + $b.Height
}
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) { throw "empty rect" }
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$bmp.Save("${outEsc}", [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "$w x $h"
`;
  const r = await runPs(script, 40_000);
  if (!r.ok) return { ok: false, reason: `capture_failed: ${r.err.slice(0, 160)}` };
  try {
    readFileSync(outPath);
  } catch {
    return { ok: false, reason: 'png_not_written' };
  }
  return { ok: true, path: outPath };
}

/** 把鼠标移到屏幕坐标并左键点击（真实注入，不是 DOM click）。 */
export async function clickAt(x: number, y: number, opts: { doubleClick?: boolean } = {}): Promise<{ ok: boolean; reason?: string }> {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class M {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
"@
if (-not [M]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})) { throw "SetCursorPos failed" }
Start-Sleep -Milliseconds 120
[M]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 80
[M]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
${opts.doubleClick ? `Start-Sleep -Milliseconds 90
[M]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 80
[M]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)` : ''}
Write-Output "clicked"
`;
  const r = await runPs(script, 20_000);
  return r.ok ? { ok: true } : { ok: false, reason: r.err.slice(0, 160) || 'click_failed' };
}

/** 把文本打进当前焦点控件：先写剪贴板再 Ctrl+V，中文/表情都稳。 */
export async function typeText(text: string): Promise<{ ok: boolean; reason?: string }> {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class K {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
$txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64}"))
Set-Clipboard -Value $txt
Start-Sleep -Milliseconds 180
[K]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 40
[K]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[K]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
[K]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 200
Write-Output "typed"
`;
  const r = await runPs(script, 20_000);
  return r.ok ? { ok: true } : { ok: false, reason: r.err.slice(0, 160) || 'type_failed' };
}

/** 按一个组合键，例如 "ENTER" / "^A"（SendKeys 语法）。 */
export async function pressKey(keys: string): Promise<{ ok: boolean; reason?: string }> {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait("${keys.replace(/"/g, '')}")
Start-Sleep -Milliseconds 150
Write-Output "sent"
`;
  const r = await runPs(script, 20_000);
  return r.ok ? { ok: true } : { ok: false, reason: r.err.slice(0, 160) || 'key_failed' };
}

/** 把窗口拉到前台（后面要点它的时候先激活，避免点到别的窗口）。 */export async function focusWindow(hwnd: string): Promise<{ ok: boolean; reason?: string }> {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class F {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
}
"@
$h = [IntPtr]([Int64]${hwnd})
[void][F]::ShowWindow($h, 9)
Start-Sleep -Milliseconds 200
$ok = [F]::SetForegroundWindow($h)
if (-not $ok) { Write-Output "foreground_refused" } else { Write-Output "focused" }
`;
  const r = await runPs(script, 20_000);
  return r.ok ? { ok: true } : { ok: false, reason: r.err.slice(0, 160) || 'focus_failed' };
}

/**
 * 给截图叠加坐标网格（列 A..、行 1..），便于让视觉模型用「格子名」回答位置：
 * 先问「目标在哪个格子」，再用格子的中心坐标去点。比直接要求模型输出像素坐标稳。
 */
export async function gridOverlay(
  pngPath: string,
  outPath: string,
  opts: { cols?: number; rows?: number } = {},
): Promise<{ ok: boolean; cells?: { name: string; x: number; y: number }[]; reason?: string }> {
  const cols = Math.max(2, Math.min(12, Math.round(opts.cols ?? 8)));
  const rows = Math.max(2, Math.min(12, Math.round(opts.rows ?? 6)));
  mkdirSync(dirname(outPath), { recursive: true });
  const script = String.raw`
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile("${pngPath.replace(/\\/g, '\\\\')}")
$bmp = New-Object System.Drawing.Bitmap $src.Width, $src.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.DrawImage($src, 0, 0, $src.Width, $src.Height)
$cols = ${cols}; $rows = ${rows}
$cw = $src.Width / $cols; $ch = $src.Height / $rows
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(160, 255, 0, 0)), 1
$font = New-Object System.Drawing.Font 'Consolas', 12
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(220, 255, 255, 0))
$bg = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(150, 0, 0, 0))
for ($c = 1; $c -lt $cols; $c++) { $x = [int]($cw * $c); $g.DrawLine($pen, $x, 0, $x, $src.Height) }
for ($r = 1; $r -lt $rows; $r++) { $y = [int]($ch * $r); $g.DrawLine($pen, 0, $y, $src.Width, $y) }
for ($r = 0; $r -lt $rows; $r++) {
  for ($c = 0; $c -lt $cols; $c++) {
    $name = [string][char](65 + $c) + [string]($r + 1)
    $x = [int]($cw * $c) + 3; $y = [int]($ch * $r) + 2
    $g.FillRectangle($bg, $x - 2, $y - 1, 30, 20)
    $g.DrawString($name, $font, $brush, $x, $y)
  }
}
$bmp.Save("${outPath.replace(/\\/g, '\\\\')}", [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $src.Dispose()
$cells = @()
for ($r = 0; $r -lt $rows; $r++) {
  for ($c = 0; $c -lt $cols; $c++) {
    $cells += [pscustomobject]@{ name = [string][char](65 + $c) + [string]($r + 1); x = [int]($cw * $c + $cw / 2); y = [int]($ch * $r + $ch / 2) }
  }
}
$cells | ConvertTo-Json -Compress
`;
  const r = await runPs(script, 40_000);
  if (!r.ok) return { ok: false, reason: `grid_failed: ${r.err.slice(0, 160)}` };
  try {
    const parsed = JSON.parse(r.out) as Array<{ name: string; x: number; y: number }>;
    return { ok: true, cells: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    return { ok: true, cells: [] };
  }
}

/** 截图/网格坐标 → 屏幕绝对坐标。captureWindow 裁掉了窗口左边框 8px、标题栏 31px。 */
export function cellToScreen(win: ScreenWindow, pt: { x: number; y: number }): { x: number; y: number } {
  return { x: win.x + 8 + Math.round(pt.x), y: win.y + 31 + Math.round(pt.y) };
}

export { sleep as screenSleep };

/** 视觉操作截图保留策略：只留最近 keep 张，其余立即删掉（用户要求随用随删）。 */
export function pruneScreenShots(dir: string, keep = 5): number {
  return pruneShots(dir, keep);
}
