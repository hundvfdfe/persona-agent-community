/**
 * 感知哈希（pHash）——纯 Node、零依赖、只做 PNG。
 *
 * 为什么只做 PNG：
 *  - PNG 是唯一能用 zlib + 反滤波在几十行内**真解码**的格式（IDAT 是 zlib 流，滤波器是确定性的）；
 *  - JPEG 要走完整 DCT/Huffman 解码、WebP 有 VP8/VP8L 两套编码、GIF 要 LZW——
 *    在纯 Node 里写这些是「自造解码器」，成本和出错面都远超收益。
 *  - **所以 JPEG/WebP/GIF 明确返回 `{ok:false, reason:'unsupported_format'}`，调用方退回 sha256**，
 *    绝不假装支持（假设按扩展名糊一个 hash 出来的东西只会制造假重复）。
 *
 * 算法（8×8 均值哈希 aHash 的稳健版）：
 *  1. 解码 PNG → 每像素 RGB（或灰度）→ 亮度 Y = 0.299R + 0.587G + 0.114B；
 *  2. 把整图**按面积平均**采样成 8×8 亮度块（大图不会因为缩放丢掉结构）；
 *  3. 取 64 个亮度值的均值，逐点 `> mean` 记 1 → 64 bit → 16 hex。
 *
 * 已知边界：纯色/极低方差图（max-min < 8）**不给指纹**（`reason:'low_variance'`），
 * 因为任何均值哈希对纯色图都会得到同一个全 0 指纹，那会把「红底」和「蓝底」判成近似重复。
 */

import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';

export interface PHashResult {
  /** 16 个 hex 字符（ok=false 时为空串） */
  hash: string;
  ok: boolean;
  reason?: 'not_png' | 'unsupported_format' | 'unsupported_png' | 'corrupt_png' | 'image_too_large' | 'low_variance' | 'read_failed';
}

/** 单张图最多解码多少像素（防止 20000×20000 的 PNG 把内存打爆） */
export const PHASH_MAX_PIXELS = 16_000_000;

/** 极低方差阈值：64 个采样值的 max-min 小于它就认为「整图一个颜色」，指纹无意义 */
export const PHASH_MIN_CONTRAST = 8;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(b: Uint8Array): boolean {
  if (!b || b.length < 8) return false;
  for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return false;
  return true;
}

/** 解 PNG → 8×8 亮度块（失败返回原因，不抛） */
function pngLumaBlocks(buf: Uint8Array): { ok: true; blocks: number[] } | { ok: false; reason: PHashResult['reason'] } {
  if (!isPng(buf)) {
    // 能认出是别的图片格式时给 unsupported_format（更准确），否则 not_png
    const otherImage =
      (buf?.[0] === 0xff && buf?.[1] === 0xd8) || // jpeg
      (buf?.[0] === 0x47 && buf?.[1] === 0x49 && buf?.[2] === 0x46) || // gif
      (buf?.[0] === 0x52 && buf?.[1] === 0x49 && buf?.[2] === 0x46 && buf?.[3] === 0x46); // webp/riff
    return { ok: false, reason: otherImage ? 'unsupported_format' : 'not_png' };
  }

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  const idat: Uint8Array[] = [];

  while (off + 8 <= buf.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return { ok: false, reason: 'corrupt_png' };
    if (type === 'IHDR') {
      if (len < 13) return { ok: false, reason: 'corrupt_png' };
      width = dv.getUint32(dataStart);
      height = dv.getUint32(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4; // 跳过 CRC
  }

  if (!sawIhdr || !width || !height) return { ok: false, reason: 'corrupt_png' };
  if (width * height > PHASH_MAX_PIXELS) return { ok: false, reason: 'image_too_large' };
  // 只支持 8bit、非隔行、非调色板（调色板要 PLTE + 索引查表，收益低）
  if (bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) return { ok: false, reason: 'unsupported_png' };
  if (!idat.length) return { ok: false, reason: 'corrupt_png' };

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c))));
  } catch {
    return { ok: false, reason: 'corrupt_png' };
  }

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const bpp = channels; // 8bit/通道
  const stride = width * channels;
  if (raw.length < height * (1 + stride)) return { ok: false, reason: 'corrupt_png' };

  // 反滤波（filter 0..4），逐行重建
  const out = new Uint8Array(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos];
    pos += 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const cur = raw[pos + x];
      const a = x >= bpp ? out[rowStart + x - bpp] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = x >= bpp && y > 0 ? out[prevStart + x - bpp] : 0;
      let val: number;
      switch (filter) {
        case 0:
          val = cur;
          break;
        case 1:
          val = cur + a;
          break;
        case 2:
          val = cur + b;
          break;
        case 3:
          val = cur + ((a + b) >> 1);
          break;
        case 4: {
          val = cur + paeth(a, b, c);
          break;
        }
        default:
          return { ok: false, reason: 'corrupt_png' };
      }
      out[rowStart + x] = val & 0xff;
    }
    pos += stride;
  }

  // 面积平均到 8×8
  const blocks: number[] = [];
  for (let gy = 0; gy < 8; gy++) {
    const y0 = Math.floor((gy * height) / 8);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / 8));
    for (let gx = 0; gx < 8; gx++) {
      const x0 = Math.floor((gx * width) / 8);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / 8));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          const i = y * stride + x * channels;
          const r = out[i];
          const g = channels >= 3 ? out[i + 1] : r;
          const bl = channels >= 3 ? out[i + 2] : r;
          sum += 0.299 * r + 0.587 * g + 0.114 * bl;
          n += 1;
        }
      }
      blocks.push(n ? sum / n : 0);
    }
  }
  return { ok: true, blocks };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 64 个亮度块 → 16 hex（均值哈希） */
function blocksToHash(blocks: number[]): { hash: string } | { reason: 'low_variance' } {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const v of blocks) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  if (max - min < PHASH_MIN_CONTRAST) return { reason: 'low_variance' };
  const mean = sum / blocks.length;
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    let nibble = 0;
    for (let k = 0; k < 4; k++) if (blocks[i + k] > mean) nibble |= 1 << (3 - k);
    hex += nibble.toString(16);
  }
  return { hash: hex };
}

/** 字节 → pHash（纯函数，不碰磁盘） */
export function phashFromBytes(buf: Uint8Array): PHashResult {
  const got = pngLumaBlocks(buf);
  if (!got.ok) return { ok: false, hash: '', reason: got.reason };
  const h = blocksToHash(got.blocks);
  if (!('hash' in h)) return { ok: false, hash: '', reason: h.reason };
  return { ok: true, hash: h.hash };
}

/** 文件 → pHash（读不了 → read_failed，不抛） */
export async function phashFromFile(path: string): Promise<PHashResult> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch {
    return { ok: false, hash: '', reason: 'read_failed' };
  }
  return phashFromBytes(buf);
}

/**
 * 汉明距离（两个 16 hex）。
 * 长度不一致 / 非 hex / 空 → 返回 64（等于「完全不相似」，调用方不会被误判成重复）。
 */
export function hammingDistance(a: string, b: string): number {
  const x = String(a ?? '').trim().toLowerCase();
  const y = String(b ?? '').trim().toLowerCase();
  if (!x || !y || x.length !== y.length || !/^[0-9a-f]+$/.test(x) || !/^[0-9a-f]+$/.test(y)) return 64;
  let d = 0;
  for (let i = 0; i < x.length; i++) {
    let v = parseInt(x[i], 16) ^ parseInt(y[i], 16);
    while (v) {
      d += v & 1;
      v >>= 1;
    }
  }
  return d;
}
