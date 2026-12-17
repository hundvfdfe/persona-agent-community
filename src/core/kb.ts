/**
 * 知识库（创建者上传的文件）+ 公开/隐私分区。
 *
 * 规则（用户写死）：
 *  - 每个文件一条记录：文件名 / 路径 / 大小 / 上传时间 / 可见性（public | private）；
 *  - 默认全部 **隐私**，由用户手动勾成公开；
 *  - 控制台总开关「与非创建者切割」默认开启：开启时非创建者检索完全不查隐私文件；
 *  - 文件解析优先本地，不外传。
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

export type Visibility = 'public' | 'private';

export interface KbDoc {
  id: string;
  name: string;
  /** 原始路径（拖拽进来的文件可能没有原路径） */
  path: string;
  size: number;
  uploadedAt: number;
  visibility: Visibility;
  /** 文本字数（解析后） */
  chars: number;
  /** 解析方式：text / docx / json / unsupported */
  parser: string;
  /** 前 200 字预览 */
  preview: string;
}

interface KbIndex {
  docs: KbDoc[];
  /** 与非创建者切割（默认开） */
  cutOff: boolean;
}

export class KnowledgeBase {
  readonly root: string;
  private file: string;
  private textDir: string;
  private cutFile: string;
  private cache: { at: number; index: KbIndex; texts: Map<string, string> } | null = null;

  constructor(memoryRoot: string) {
    this.root = join(memoryRoot, 'knowledge');
    this.file = join(this.root, 'index.json');
    this.textDir = join(this.root, 'text');
    this.cutFile = join(this.root, 'cutoff.json');
  }

  async load(): Promise<KbIndex> {
    try {
      const j = JSON.parse(await readFile(this.file, 'utf8')) as KbIndex;
      const cut = existsSync(this.cutFile)
        ? Boolean((JSON.parse(await readFile(this.cutFile, 'utf8')) as { cutOff?: boolean }).cutOff)
        : true;
      return { docs: Array.isArray(j.docs) ? j.docs : [], cutOff: cut };
    } catch {
      return { docs: [], cutOff: true };
    }
  }

  async save(index: KbIndex): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.file, JSON.stringify({ docs: index.docs }, null, 2), 'utf8');
    await writeFile(this.cutFile, JSON.stringify({ cutOff: index.cutOff }), 'utf8');
    this.cache = null;
  }

  async setCutOff(cutOff: boolean): Promise<KbIndex> {
    const idx = await this.load();
    idx.cutOff = cutOff;
    await this.save(idx);
    return idx;
  }

  /** 解析：txt/md/json/csv 直读；docx 走 zip+document.xml；pdf 明确不支持 */
  async parse(input: { name: string; text?: string; base64?: string }): Promise<{ ok: boolean; text?: string; parser?: string; error?: string }> {
    const name = input.name ?? '未命名';
    const ext = extname(name).toLowerCase();
    if (typeof input.text === 'string' && input.text.length) {
      return { ok: true, text: input.text, parser: 'text' };
    }
    if (!input.base64) return { ok: false, error: 'empty_content' };
    const buf = Buffer.from(input.base64, 'base64');
    if (['.txt', '.md', '.markdown', '.json', '.csv', '.log', '.yml', '.yaml'].includes(ext)) {
      return { ok: true, text: buf.toString('utf8'), parser: 'text' };
    }
    if (ext === '.docx') {
      try {
        const text = await readDocxText(buf);
        if (!text.trim()) return { ok: false, error: 'docx_empty' };
        return { ok: true, text, parser: 'docx' };
      } catch (e) {
        return { ok: false, error: 'docx_parse_failed: ' + (e instanceof Error ? e.message : String(e)) };
      }
    }
    if (ext === '.pdf') {
      return { ok: false, error: 'pdf_not_supported_locally', parser: 'unsupported' };
    }
    // 未知扩展：按文本试读（能读且像文本就收）
    const asText = buf.toString('utf8');
    const printable = asText.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
    if (printable.length / Math.max(1, asText.length) > 0.9 && printable.length > 20) {
      return { ok: true, text: printable, parser: 'text-guess' };
    }
    return { ok: false, error: 'unsupported_type' };
  }

  async add(input: { name: string; path?: string; text?: string; base64?: string; visibility?: Visibility }): Promise<{ ok: boolean; doc?: KbDoc; error?: string }> {
    const parsed = await this.parse(input);
    if (!parsed.ok || !parsed.text) return { ok: false, error: parsed.error ?? 'parse_failed' };
    const idx = await this.load();
    const id = 'kb-' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36);
    const text = parsed.text;
    await mkdir(this.textDir, { recursive: true });
    await writeFile(join(this.textDir, id + '.txt'), text, 'utf8');
    const doc: KbDoc = {
      id,
      name: basename(input.name || '未命名'),
      path: input.path ?? '',
      size: Buffer.byteLength(text, 'utf8'),
      uploadedAt: Date.now(),
      visibility: input.visibility === 'public' ? 'public' : 'private',
      chars: text.length,
      parser: parsed.parser ?? 'text',
      preview: text.replace(/\s+/g, ' ').slice(0, 200),
    };
    idx.docs.push(doc);
    await this.save(idx);
    return { ok: true, doc };
  }

  async setVisibility(id: string, visibility: Visibility): Promise<{ ok: boolean; doc?: KbDoc }> {
    const idx = await this.load();
    const doc = idx.docs.find((d) => d.id === id);
    if (!doc) return { ok: false };
    doc.visibility = visibility === 'public' ? 'public' : 'private';
    await this.save(idx);
    return { ok: true, doc };
  }

  async remove(id: string): Promise<{ ok: boolean }> {
    const idx = await this.load();
    const i = idx.docs.findIndex((d) => d.id === id);
    if (i < 0) return { ok: false };
    idx.docs.splice(i, 1);
    await this.save(idx);
    await rm(join(this.textDir, id + '.txt'), { force: true }).catch(() => undefined);
    return { ok: true };
  }

  /** 读取正文（按需，带一层缓存） */
  async textOf(id: string): Promise<string> {
    if (!this.cache) this.cache = { at: Date.now(), index: await this.load(), texts: new Map() };
    const hit = this.cache.texts.get(id);
    if (hit !== undefined) return hit;
    try {
      const t = await readFile(join(this.textDir, id + '.txt'), 'utf8');
      this.cache.texts.set(id, t);
      return t;
    } catch {
      return '';
    }
  }

  /**
   * 检索：按查询词命中数打分，取前 N 段（每段 ≤ 600 字）。
   * scope 决定可见范围：ownerOrAllowed=false 且切割开启 → 只查公开。
   */
  async search(
    query: string,
    opts: { isCreator: boolean; limit?: number; cutOff: boolean },
  ): Promise<Array<{ doc: KbDoc; snippet: string; score: number }>> {
    const idx = await this.load();
    const cut = opts.cutOff;
    const allowed = idx.docs.filter((d) => (opts.isCreator ? true : cut ? d.visibility === 'public' : true));
    if (!allowed.length) return [];
    const words = (String(query ?? '').match(/[\u4e00-\u9fa5]{2,4}|[a-zA-Z0-9]{3,}/g) ?? []).slice(0, 12);
    const out: Array<{ doc: KbDoc; snippet: string; score: number }> = [];
    for (const doc of allowed) {
      const text = await this.textOf(doc.id);
      if (!text) continue;
      let score = 0;
      for (const w of words) {
        const c = text.split(w).length - 1;
        if (c) score += Math.min(5, c);
      }
      if (!score) continue;
      out.push({ doc, snippet: bestSnippet(text, words), score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, opts.limit ?? 3);
  }

  /** 给星云/列表用的统计 */
  async stats(): Promise<{ total: number; publicCount: number; privateCount: number; cutOff: boolean; bytes: number }> {
    const idx = await this.load();
    return {
      total: idx.docs.length,
      publicCount: idx.docs.filter((d) => d.visibility === 'public').length,
      privateCount: idx.docs.filter((d) => d.visibility === 'private').length,
      cutOff: idx.cutOff,
      bytes: idx.docs.reduce((a, d) => a + d.size, 0),
    };
  }
}

function bestSnippet(text: string, words: string[]): string {
  const idx = words.map((w) => text.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  const start = Math.max(0, (idx ?? 0) - 120);
  return text.slice(start, start + 600).replace(/\s+/g, ' ').trim();
}

/** docx：zip → word/document.xml → 去标签。只依赖 node:zlib 与手写 zip 目录解析 */
async function readDocxText(buf: Buffer): Promise<string> {
  const { inflateRawSync } = await import('node:zlib');
  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip_eocd_not_found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== 'word/document.xml') continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const xml = method === 0 ? raw : inflateRawSync(raw);
    const text = xml
      .toString('utf8')
      .replace(/<w:p[ >]/g, '\n<w:p ')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n');
    return text;
  }
  throw new Error('document_xml_not_found');
}

/** 目录扫描（给「导入目录」用，暂时只列支持的扩展） */
export function listImportable(dir: string): Array<{ name: string; path: string; size: number }> {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((n) => ['.txt', '.md', '.markdown', '.json', '.csv', '.docx'].includes(extname(n).toLowerCase()))
      .map((n) => {
        const full = join(dir, n);
        return { name: n, path: full, size: statSync(full).size };
      });
  } catch {
    return [];
  }
}
