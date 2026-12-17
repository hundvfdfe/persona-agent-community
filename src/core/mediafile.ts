/**
 * 出站媒体本地化：把 http(s) URL / base64:// / data: / 本地绝对路径 统一变成「平台能吃的本地文件」。
 * 平台1 platform1-im 的 segment.image/video 只认本地绝对路径或 URL；平台2图床 multipart 也只收文件。
 * 统一在这里落临时文件（调用方负责清理时机：随 runtime 目录自然老化）。
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

export interface LocalMedia {
  ok: boolean;
  path?: string;
  bytes?: number;
  temp?: boolean;
  error?: string;
}

/** 判断本地图片是否「几乎纯色」（压缩后字节数相对像素极小）：纯色块不配当表情包发出去 */
export async function looksLikeFlatImage(path: string): Promise<{ flat: boolean; ratio: number; width: number; height: number; bytes: number }> {
  try {
    const buf = await readFile(path);
    let width = 0;
    let height = 0;
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
      width = buf.readUInt32BE(16);
      height = buf.readUInt32BE(20);
    } else if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'GIF') {
      width = buf.readUInt16LE(6);
      height = buf.readUInt16LE(8);
    } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      // JPEG：宽高未知时不判断，避免误杀
      return { flat: false, ratio: 1, width: 0, height: 0, bytes: buf.length };
    }
    if (!width || !height) return { flat: false, ratio: 1, width, height, bytes: buf.length };
    const ratio = buf.length / Math.max(1, width * height);
    return { flat: ratio < 0.02, ratio, width, height, bytes: buf.length };
  } catch {
    return { flat: false, ratio: 1, width: 0, height: 0, bytes: 0 };
  }
}

/** 从响应 content-type / 文件头猜扩展名 */
export function sniffMediaExt(buf: Buffer, contentType = ''): string {
  const t = String(contentType).toLowerCase();
  if (t.includes('png')) return '.png';
  if (t.includes('jpeg') || t.includes('jpg')) return '.jpg';
  if (t.includes('gif')) return '.gif';
  if (t.includes('webp')) return '.webp';
  if (t.includes('mp4')) return '.mp4';
  if (t.includes('mpeg') && t.includes('audio')) return '.mp3';
  if (t.includes('wav')) return '.wav';
  if (t.includes('ogg')) return '.ogg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'GIF') return '.gif';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') return '.mp4';
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'RIFF') return '.wav';
  if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3') return '.mp3';
  return '';
}

export async function resolveLocalMediaFile(
  input: string,
  opts: { dir: string; fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> },
): Promise<LocalMedia> {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: 'empty_media' };
  const dir = opts.dir;
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  // 1) http(s) → 下载
  if (/^https?:\/\//i.test(raw)) {
    const f = opts.fetchImpl ?? fetch;
    try {
      const r = await f(raw, { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), headers: opts.headers ?? {} });
      if (!r.ok) return { ok: false, error: `media_http_${r.status}` };
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) return { ok: false, error: 'media_empty' };
      if (opts.maxBytes && buf.length > opts.maxBytes) return { ok: false, error: `media_too_large:${buf.length}` };
      const ext = sniffMediaExt(buf, r.headers?.get?.('content-type') ?? '') || extname(new URL(raw).pathname) || '.bin';
      const path = join(dir, `out-${stamp}${ext}`);
      await writeFile(path, buf);
      return { ok: true, path, bytes: buf.length, temp: true };
    } catch (e) {
      return { ok: false, error: `media_fetch:${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // 2) base64:// / data: → 解码
  const m = /^base64:\/\/(.*)$/is.exec(raw) ?? /^data:[^;]+;base64,(.*)$/is.exec(raw);
  if (m) {
    try {
      const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
      if (!buf.length) return { ok: false, error: 'media_empty' };
      const ext = sniffMediaExt(buf) || '.bin';
      const path = join(dir, `out-${stamp}${ext}`);
      await writeFile(path, buf);
      return { ok: true, path, bytes: buf.length, temp: true };
    } catch (e) {
      return { ok: false, error: `media_base64:${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // 3) file:// / 本地绝对路径
  const local = raw.replace(/^file:\/\//i, '');
  if (existsSync(local)) {
    const buf = await readFile(local).catch(() => null);
    return { ok: true, path: local, bytes: buf?.length, temp: false };
  }
  return { ok: false, error: `media_not_found:${raw.slice(0, 160)}` };
}
