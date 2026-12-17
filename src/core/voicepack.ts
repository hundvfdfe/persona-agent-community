/**
 * 社区音色包：安装 / 列举 / 卸载。
 *
 * 设计口径（用户要求）：
 * - 程序打包分发**不带**任何社区音色，只列仓库地址；
 * - 用户自己把包（zip，或单个 wav/mp3 + 同名 txt）拖进设置页，自动装进音色库；
 * - 装好之后不需要重启，音色库刷新即可见（refs 目录自动扫描）。
 *
 * 落盘位置：
 * - 参考音频 → `voice.refsDir`（默认 gpt-sovits/refs）
 * - 安装记录 → `<runtime>/voicepacks/installed.json`
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, statSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Engine } from './pipeline.ts';

const execFileP = promisify(execFile);
const AUDIO_RE = /\.(wav|mp3|m4a|flac|ogg)$/i;
const TEXT_RE = /\.(txt|lrc)$/i;

export type InstalledVoicePack = { name: string; files: string[]; at: number; source?: string };

function packsRoot(engine: Engine): string {
  const rd = String((engine.store as unknown as { runtimeDir?: string }).runtimeDir ?? '');
  return join(rd, 'voicepacks');
}

function manifestPath(engine: Engine): string {
  return join(packsRoot(engine), 'installed.json');
}

export function loadInstalledPacks(engine: Engine): InstalledVoicePack[] {
  try {
    const j = JSON.parse(readFileSync(manifestPath(engine), 'utf8')) as { packs?: InstalledVoicePack[] };
    return Array.isArray(j.packs) ? j.packs : [];
  } catch {
    return [];
  }
}

function saveInstalledPacks(engine: Engine, packs: InstalledVoicePack[]): void {
  mkdirSync(packsRoot(engine), { recursive: true });
  writeFileSync(manifestPath(engine), JSON.stringify({ v: 1, packs }, null, 1), 'utf8');
}

/**
 * 音色库目录（参考音频放这里；语音模块会自动扫描）。
 * P1-19：以前默认猜「<memoryRoot>/../gpt-sovits/refs」——只有当 GPT-SoVITS 仓库恰好
 * 摊在数据目录旁边时才存在，新机/别的部署方式直接读到空目录。现在默认落在数据目录自带
 * 的 `<memoryRoot>/media_library/voice-refs`，用户显式配了 voice.refsDir 才用它。
 */
export async function voiceRefsDir(engine: Engine): Promise<string> {
  let raw = '';
  let root = '';
  try {
    const values = (await engine.settings.load()).values;
    raw = String(values['voice.refsDir'] ?? '').trim();
    root = String(values['memoryRoot'] ?? '').trim();
  } catch {
    /* 设置读不出来也要给个能用的默认目录，不能把安装/列举整条链路带崩 */
  }
  if (raw) return raw;
  const base = root || String((engine.store as unknown as { memoryRoot?: string }).memoryRoot ?? '').trim();
  if (base) return join(base, 'media_library', 'voice-refs');
  return join(process.cwd(), 'media_library', 'voice-refs');
}

function sanitize(name: string): string {
  return String(name || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40) || 'voice';
}

function walk(dir: string, out: string[] = []): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** 把已解压目录里的音频 + 同名 txt 复制进音色库 */
async function installFromDir(engine: Engine, dir: string, packName: string, source: string): Promise<InstalledVoicePack> {
  const refs = await voiceRefsDir(engine);
  try {
    mkdirSync(refs, { recursive: true });
  } catch (e) {
    throw new Error('音色库目录不可写：' + refs + '（' + (e instanceof Error ? e.message : String(e)) + '）');
  }
  const files = walk(dir);
  const audios = files.filter((f) => AUDIO_RE.test(f));
  if (!audios.length) throw new Error('这个包里没有音频文件（需要 wav/mp3/m4a/flac/ogg）');
  const copied: string[] = [];
  for (const a of audios) {
    const stem = sanitize(basename(a).replace(AUDIO_RE, ''));
    const target = join(refs, stem + extname(a).toLowerCase());
    try {
      copyFileSync(a, target);
    } catch (e) {
      // 单个文件复制失败（源在解压目录里被占用/权限不足）不整包失败，最后如实报告装了几个
      if (!copied.length) throw new Error('参考音频复制失败：' + basename(a) + '（' + (e instanceof Error ? e.message : String(e)) + '）');
      continue;
    }
    copied.push(basename(target));
    const txt = files.find((f) => TEXT_RE.test(f) && sanitize(basename(f).replace(TEXT_RE, '')) === stem)
      ?? (audioCount(files) === 1 ? files.find((f) => TEXT_RE.test(f)) : undefined);
    if (txt) {
      try {
        copyFileSync(txt, join(refs, stem + '.txt'));
      } catch {
        /* 文本丢了只影响参考文本，不影响音频入库 */
      }
    }
  }
  const packs = loadInstalledPacks(engine).filter((p) => p.name !== packName);
  const entry: InstalledVoicePack = { name: packName, files: copied, at: Date.now(), source };
  packs.push(entry);
  saveInstalledPacks(engine, packs);
  return entry;
}

function audioCount(files: string[]): number {
  return files.filter((f) => AUDIO_RE.test(f)).length;
}

/** 从 zip 安装（用系统 tar，Windows 10+ 自带 bsdtar 支持 zip） */
export async function installVoicePackZip(engine: Engine, zipPath: string, nameOverride?: string): Promise<InstalledVoicePack> {
  const tmp = join(packsRoot(engine), 'tmp-' + Date.now().toString(36));
  mkdirSync(tmp, { recursive: true });
  try {
    await execFileP('tar', ['-xf', zipPath, '-C', tmp], { windowsHide: true, timeout: 120000 });
  } catch (e) {
    throw new Error('解压失败（需要 zip 包）：' + (e instanceof Error ? e.message : String(e)));
  }
  const name = sanitize(String(nameOverride || basename(zipPath)).replace(/\.zip$/i, ''));
  try {
    return await installFromDir(engine, tmp, name, basename(zipPath));
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 清不掉就算了，下次启动由 retention 收拾 */
    }
  }
}

/** 单个文件上传（zip 或一段音频） */
export async function installVoicePackFile(engine: Engine, filename: string, bytes: Buffer): Promise<InstalledVoicePack> {
  const root = packsRoot(engine);
  mkdirSync(root, { recursive: true });
  const safe = sanitize(basename(filename).replace(/\.(zip|wav|mp3|m4a|flac|ogg)$/i, '')) + (extname(filename).toLowerCase() || '.bin');
  const tmpFile = join(root, 'upload-' + Date.now().toString(36) + '-' + safe);
  writeFileSync(tmpFile, bytes);
  try {
    if (/\.zip$/i.test(filename)) return await installVoicePackZip(engine, tmpFile, filename);
    if (!AUDIO_RE.test(filename)) throw new Error('只接受 .zip 音色包，或 wav/mp3/m4a/flac/ogg 音频');
    const refs = await voiceRefsDir(engine);
    mkdirSync(refs, { recursive: true });
    const stem = sanitize(basename(filename).replace(AUDIO_RE, ''));
    const target = join(refs, stem + extname(filename).toLowerCase());
    copyFileSync(tmpFile, target);
    const packs = loadInstalledPacks(engine).filter((p) => p.name !== stem);
    const entry: InstalledVoicePack = { name: stem, files: [basename(target)], at: Date.now(), source: basename(filename) };
    packs.push(entry);
    saveInstalledPacks(engine, packs);
    return entry;
  } finally {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 从磁碟路径安装（拖进来的是路径时用） */
export async function installVoicePackPath(engine: Engine, p: string): Promise<InstalledVoicePack> {
  const abs = String(p || '').trim();
  if (!abs || !existsSync(abs)) throw new Error('路径不存在：' + abs);
  let st;
  try {
    st = statSync(abs);
  } catch (e) {
    // 权限/竞态（拖进来的文件刚好被移走）不要抛裸异常，给可读原因
    throw new Error('读不到这个路径：' + abs + '（' + (e instanceof Error ? e.message : String(e)) + '）');
  }
  if (st.isDirectory()) return installFromDir(engine, abs, sanitize(basename(abs)), 'dir');
  if (/\.zip$/i.test(abs)) return installVoicePackZip(engine, abs);
  if (AUDIO_RE.test(abs)) {
    const refs = await voiceRefsDir(engine);
    mkdirSync(refs, { recursive: true });
    const stem = sanitize(basename(abs).replace(AUDIO_RE, ''));
    const target = join(refs, stem + extname(abs).toLowerCase());
    copyFileSync(abs, target);
    const txt = abs.replace(AUDIO_RE, '.txt');
    if (existsSync(txt)) copyFileSync(txt, join(refs, stem + '.txt'));
    const packs = loadInstalledPacks(engine).filter((x) => x.name !== stem);
    const entry: InstalledVoicePack = { name: stem, files: [basename(target)], at: Date.now(), source: basename(abs) };
    packs.push(entry);
    saveInstalledPacks(engine, packs);
    return entry;
  }
  throw new Error('只接受目录、.zip 或音频文件');
}

/** 卸载：删掉 manifest 里登记的参考音频（同名 .txt 一并删） */
export async function removeVoicePack(engine: Engine, name: string): Promise<{ ok: boolean; removed: string[] }> {
  const refs = await voiceRefsDir(engine);
  const packs = loadInstalledPacks(engine);
  const hit = packs.find((p) => p.name === name);
  if (!hit) return { ok: false, removed: [] };
  const removed: string[] = [];
  for (const f of hit.files) {
    const p = join(refs, f);
    try {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(f);
      }
      const txt = join(refs, f.replace(AUDIO_RE, '.txt'));
      if (existsSync(txt)) rmSync(txt, { force: true });
    } catch {
      /* 单个文件删不掉不影响其它 */
    }
  }
  saveInstalledPacks(engine, packs.filter((p) => p.name !== name));
  return { ok: true, removed };
}

/** 列出：已安装的包 + 音色库里所有参考音频 */
export async function listVoicePacks(engine: Engine): Promise<{ packs: InstalledVoicePack[]; refs: string[]; refsDir: string }> {
  const refs = await voiceRefsDir(engine);
  let files: string[] = [];
  try {
    files = readdirSync(refs).filter((f) => AUDIO_RE.test(f)).map((f) => f.replace(AUDIO_RE, ''));
  } catch {
    files = [];
  }
  return { packs: loadInstalledPacks(engine), refs: Array.from(new Set(files)).sort(), refsDir: refs };
}
