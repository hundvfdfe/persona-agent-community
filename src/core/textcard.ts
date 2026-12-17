/**
 * 纯文字动态卡片：拼一页 UTF-8 HTML（深色背景 + 居中大字）→ 本机 Edge 无头截图 → PNG。
 *
 * 为什么不用画布库：项目没有 sharp / canvas / jimp，也不许为这张图引入 npm 依赖；
 * Edge 是 Windows 自带（也可能是 Chrome），--headless=new --screenshot 是最省事的确定性落图方式。
 *
 * 约束（调用方依赖的契约）：
 *  - 找不到浏览器 → ok:false + 明确 error（调用方要能降级成纯文字发布，不能假装有图）；
 *  - 深色满幅：html/body 必须是 #0f1115，且窗口尺寸 = 目标尺寸，不留白框；
 *  - 中文折行按「每行宽度单位」算：中文/全角 = 1，ASCII = 0.55，逐段（\n）折行；
 *  - 文本过长自动缩字号；缩到最小还放不下就截断加省略号并在结果里标 truncated；
 *  - HTML 是临时文件，落图后清掉；PNG 保留在 outDir（缺省系统临时目录）。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { pruneDirBudget } from './retention.ts';

export interface TextCardInput {
  text: string;
  title?: string;
  /** 目标宽（缺省 1080） */
  width?: number;
  /** 目标高（缺省 1440，3:4 竖图，适合平台1图文） */
  height?: number;
  footer?: string;
  /** PNG 输出目录（缺省系统临时目录；调用方通常传 runtime/textcard，路径可复现） */
  outDir?: string;
  /** 配色变体：避免每条动态都是同一张深色模板 */
  variant?: TextCardVariant;
}

export interface TextCardResult {
  ok: boolean;
  path?: string;
  width?: number;
  height?: number;
  error?: string;
  /** 诊断：实际字号 / 行数 / 是否截断（调用方写审计用） */
  fontSize?: number;
  lines?: number;
  truncated?: boolean;
}

/** Edge 缺省路径（本机实测存在）；PERSONA_TEXTCARD_EDGE 仅用于无 Edge 环境/验证降级路径 */
const DEFAULT_EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

export function resolveEdgePath(): string {
  const fromEnv = String(process.env.PERSONA_TEXTCARD_EDGE ?? '').trim();
  return fromEnv || DEFAULT_EDGE;
}

/** 单个码点的宽度（单位：一个中文字宽 = 1） */
function charUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code < 0x2e80 ? 0.55 : 1;
}

/** 不能出现在行首的标点（中文禁则）：宁可让上一个字悬挂，也不让标点开头 */
const NO_LINE_START = '，。、；：！？）】》」』”’%…·,.;:!?)]}';

/**
 * 按「每行单位宽」折行：中文按 1、ASCII 按 0.55；显式 \n 强制换行。
 * 返回折好的行数组（不带换行符）。
 */
export function wrapText(text: string, maxUnits: number): string[] {
  const limit = Math.max(1, maxUnits);
  const out: string[] = [];
  for (const para of String(text ?? '').replace(/\r/g, '').split('\n')) {
    if (!para) {
      out.push('');
      continue;
    }
    let cur = '';
    let w = 0;
    for (const ch of para) {
      const cu = charUnits(ch);
      if (cur && w + cu > limit) {
        // 禁则：标点不许顶到下一行行首，允许在本行末尾轻微溢出
        if (!NO_LINE_START.includes(ch)) {
          out.push(cur);
          cur = ch;
          w = cu;
          continue;
        }
      }
      cur += ch;
      w += cu;
    }
    if (cur) out.push(cur);
  }
  return out.length ? out : [''];
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 读 PNG 头里的真实像素尺寸（IHDR），用来核对网页窗口是否真的落成了目标尺寸 */
function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

interface Layout {
  fontSize: number;
  lineHeight: number;
  lines: number;
  truncated: boolean;
  titlePx: number;
  footerPx: number;
  pad: number;
}

/** 折行时留的安全余量：字体实际 advance + 抗锯齿会让「刚好等于容器宽」的行被浏览器二次折行 */
const WRAP_SAFETY = 0.98;

/** 该字号下一行最多几个「宽度单位」（1 单位 ≈ 一个中文字宽） */
function unitsForWidth(availW: number, fontSize: number): number {
  return Math.floor((availW / fontSize) * WRAP_SAFETY);
}

/** 选字号：从最大候选往下试，第一个「行数 × 行高 + 标题/页脚 + 内边距」放得下的就采用 */
function pickLayout(text: string, W: number, H: number, hasTitle: boolean, hasFooter: boolean): Layout {
  const pad = Math.round(Math.min(W, H) * 0.09);
  const availW = W - pad * 2;
  const availH = H - pad * 2;
  const maxLines = 12;
  const scale = Math.min(1, W / 1080);
  const candidates = [78, 70, 62, 54, 46, 40, 34, 29].map((n) => Math.max(18, Math.round(n * scale)));
  const unitsFor = (fontSize: number) => unitsForWidth(availW, fontSize);
  for (const fontSize of candidates) {
    const lineHeight = Math.round(fontSize * 1.72);
    const titlePx = hasTitle ? Math.round(fontSize * 0.52) : 0;
    const footerPx = hasFooter ? Math.round(fontSize * 0.42) : 0;
    const titleBlock = hasTitle ? titlePx + Math.round(fontSize * 1.1) : 0;
    const footerBlock = hasFooter ? footerPx + Math.round(fontSize * 1.0) : 0;
    const lines = wrapText(text, unitsFor(fontSize));
    if (lines.length <= maxLines && titleBlock + lines.length * lineHeight + footerBlock <= availH) {
      return { fontSize, lineHeight, lines: lines.length, truncated: false, titlePx, footerPx, pad };
    }
  }
  // 最小字号也放不下 → 截断，明确标记（不静默丢字）
  const fontSize = candidates[candidates.length - 1];
  const lineHeight = Math.round(fontSize * 1.72);
  const titlePx = hasTitle ? Math.round(fontSize * 0.52) : 0;
  const footerPx = hasFooter ? Math.round(fontSize * 0.42) : 0;
  const titleBlock = hasTitle ? titlePx + Math.round(fontSize * 1.1) : 0;
  const footerBlock = hasFooter ? footerPx + Math.round(fontSize * 1.0) : 0;
  const all = wrapText(text, unitsFor(fontSize));
  const keep = Math.max(1, Math.min(maxLines, all.length));
  const kept = all.slice(0, keep);
  if (kept.length) kept[kept.length - 1] = kept[kept.length - 1].replace(/[，。,.、；;：:!?！？]?$/, '') + '…';
  return {
    fontSize,
    lineHeight,
    lines: kept.length,
    truncated: all.length > keep,
    titlePx,
    footerPx,
    pad,
  };
}

export type TextCardVariant = 'dark' | 'ocean' | 'sunset' | 'paper' | 'forest';
const CARD_PALETTES: Record<TextCardVariant, { bg: string; fg: string; title: string; foot: string }> = {
  dark: { bg: '#0f1115', fg: '#EEEBE5', title: '#8D93A1', foot: '#6C7280' },
  ocean: { bg: '#0d2233', fg: '#E8F4FF', title: '#7FB3D5', foot: '#5D8AA8' },
  sunset: { bg: '#2a1420', fg: '#FFEDE4', title: '#D98E73', foot: '#A86A57' },
  paper: { bg: '#F2EBDD', fg: '#2B2622', title: '#8A7C68', foot: '#A2927B' },
  forest: { bg: '#122219', fg: '#E9F5EC', title: '#7FA88B', foot: '#5C8067' },
};

function buildHtml(input: { text: string; title?: string; footer?: string; variant?: TextCardVariant }, W: number, H: number): { html: string; layout: Layout } {
  const palette = CARD_PALETTES[(input.variant ?? 'dark') as TextCardVariant] ?? CARD_PALETTES.dark;
  const text = String(input.text ?? '').trim() || '（空白）';
  const hasTitle = !!input.title;
  const hasFooter = !!input.footer;
  const layout = pickLayout(text, W, H, hasTitle, hasFooter);
  // 与 pickLayout 用同一套单位宽（含安全余量），否则浏览器会把「刚好塞满」的行二次折行
  const maxUnits = unitsForWidth(W - layout.pad * 2, layout.fontSize);
  let lines = wrapText(text, maxUnits);
  if (layout.truncated) {
    lines = lines.slice(0, layout.lines);
    if (lines.length) lines[lines.length - 1] = lines[lines.length - 1].replace(/[，。,.、；;：:!?！？]?$/, '') + '…';
  }
  const body = lines.map((l) => `<div class="ln">${esc(l) || '&nbsp;'}</div>`).join('');
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>textcard</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:${W}px;height:${H}px;background:${palette.bg};overflow:hidden}
  body{color:${palette.fg};font-family:"Microsoft YaHei","微软雅黑","PingFang SC","Noto Sans CJK SC","Source Han Sans SC",sans-serif;
       display:flex;align-items:center;justify-content:center;-webkit-font-smoothing:antialiased}
  .card{width:100%;height:100%;padding:${layout.pad}px;display:flex;flex-direction:column;
        align-items:center;justify-content:center;text-align:center}
  .title{font-size:${layout.titlePx || 0}px;line-height:1.4;color:${palette.title};letter-spacing:.22em;
         margin-bottom:${hasTitle ? Math.round(layout.fontSize * 1.1) : 0}px;font-weight:600}
  .body{font-size:${layout.fontSize}px;line-height:${(layout.lineHeight / layout.fontSize).toFixed(3)};
        font-weight:500;max-width:100%}
  /* 折行由我们算好：white-space:pre 让浏览器别再自作主张二次折行 */
  .ln{white-space:pre}
  .footer{position:absolute;bottom:${Math.round(H * 0.055)}px;left:0;right:0;text-align:center;
          font-size:${layout.footerPx || 0}px;color:${palette.foot};letter-spacing:.12em}
</style></head>
<body><div class="card">
${hasTitle ? `<div class="title">${esc(input.title!)}</div>` : ''}
<div class="body">${body}</div>
${hasFooter ? `<div class="footer">${esc(input.footer!)}</div>` : ''}
</div></body></html>`;
  return { html, layout };
}

function runEdge(edge: string, args: string[], timeoutMs: number): Promise<{ code: number; err: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | null = null;
    const done = (code: number, err: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, err });
    };
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
      done(-2, 'edge_timeout');
    }, timeoutMs);
    try {
      // stdio: 'ignore' —— 无头截图不需要读 stdout/stderr，也不依赖管道
      child = spawn(edge, args, { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      done(-1, e instanceof Error ? e.message : String(e));
      return;
    }
    child.on('error', (e: Error) => done(-1, e.message));
    child.on('close', (code: number | null) => done(code ?? 0, ''));
  });
}

/**
 * 生成一张「深色背景 + 居中文字」卡片 PNG。
 * 返回 ok:false 时调用方必须降级为纯文字（不要假装有图）。
 */
export async function renderTextCard(input: TextCardInput): Promise<TextCardResult> {
  const W = Math.max(320, Math.round(Number(input.width ?? 1080)));
  const H = Math.max(320, Math.round(Number(input.height ?? 1440)));
  const edge = resolveEdgePath();
  if (!existsSync(edge)) {
    return { ok: false, error: `edge_not_found:${edge}（没有可用浏览器，降级为纯文字）`, width: W, height: H };
  }
  const label = String(input.text ?? '').trim();
  if (!label) return { ok: false, error: 'empty_text', width: W, height: H };

  const outDir = String(input.outDir ?? '').trim() || join(tmpdir(), 'persona-textcard');
  await mkdir(outDir, { recursive: true }).catch(() => undefined);
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const htmlPath = join(outDir, `card-${stamp}.html`);
  const pngPath = join(outDir, `card-${stamp}.png`);
  // 独立 profile：本机已有 Edge 在跑时，复用默认 profile 会让 --screenshot 直接退出（落不出图）
  const profileDir = join(outDir, `.edge-profile-${stamp}`);

  const { html, layout } = buildHtml({ text: label, title: input.title, footer: input.footer, variant: input.variant }, W, H);
  await writeFile(htmlPath, html, 'utf8');

  const fileUrl = pathToFileURL(htmlPath).href;
  const baseArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--virtual-time-budget=1500',
    `--user-data-dir=${profileDir}`,
    `--window-size=${W},${H}`,
  ];
  let lastErr = '';
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await rm(pngPath, { force: true }).catch(() => undefined);
      const shot = join(pngPath);
      const r = await runEdge(edge, [...baseArgs, `--screenshot=${shot}`, fileUrl], 45_000);
      if (r.code === 0 && existsSync(pngPath)) {
        const st = await stat(pngPath);
        if (st.size > 0) {
          let w = W;
          let h = H;
          try {
            const size = pngSize(await readFile(pngPath));
            if (size) {
              w = size.width;
              h = size.height;
            }
          } catch {
            /* 尺寸读不出来不影响出图 */
          }
          // 卡片每渲染一张就多一个文件：只留最近 30 张（约 3~4MB），否则长期只增不减。
          try {
            pruneDirBudget(outDir, { keep: 30, maxBytes: 40 * 1024 * 1024 });
          } catch {
            /* 清理失败不影响出图 */
          }
          return { ok: true, path: pngPath, width: w, height: h, fontSize: layout.fontSize, lines: layout.lines, truncated: layout.truncated };
        }
        lastErr = 'png_empty';
      } else {
        lastErr = r.err || `edge_exit_${r.code}`;
      }
    }
    return { ok: false, error: `screenshot_failed:${lastErr}`, width: W, height: H, fontSize: layout.fontSize, lines: layout.lines, truncated: layout.truncated };
  } finally {
    // HTML 是临时的，落图后清掉；PNG 保留
    await rm(htmlPath, { force: true }).catch(() => undefined);
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
