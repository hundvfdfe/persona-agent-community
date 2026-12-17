/**
 * 音色库：内置音色（soft/cool/warm/genki/calm）+ 上传/克隆音色（runtime/voices.json）。
 *
 * 原则：
 * - 音色只决定「声音底子」（参考音频恒定）；happy/sad/happy2/sad2 是旧的情绪参考，不再作为音色展示。
 * - 新克隆的音色先以 pending:true 出现（待试听），用户点「保存音色」才 savePendingVoice 转正。
 * - 内置音色的显示名/参考台词从 runtime/refs-builtin.json 读（缺失用兜底文案）。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { probeDurationSec, readWavInfo } from './voice-audio.ts';

export interface VoiceEntry {
  id: string;
  name: string;
  ref: string;
  promptText: string;
  lang: string;
  createdAt: number;
  source: 'default' | 'upload';
  /** 内置音色（固定展示顺序，不可删除） */
  builtin?: boolean;
  /** 克隆/上传后待试听保存 */
  pending?: boolean;
  durationSec?: number;
}

/** 内置音色（id → 兜底展示名），顺序即 UI 展示顺序 */
const BUILTIN_VOICES: Array<{ id: string; name: string }> = [
  { id: 'soft', name: '软萌音' },
  { id: 'cool', name: '清冷音' },
  { id: 'warm', name: '温柔音' },
  { id: 'genki', name: '元气音' },
  { id: 'calm', name: '沉稳音' },
];

/** 旧的情绪参考音：合成参考音频恒定后不再属于音色库 */
const HIDDEN_IDS = new Set(['happy', 'sad', 'happy2', 'sad2']);

/** 内置音色缺失 refs-builtin.json 时的参考台词兜底 */
const FALLBACK_REF_TEXT = '这是音色参考音频。';

function settingOf(engine: Engine, key: string): string {
  try {
    const j = JSON.parse(readFileSync(join(engine.store.memoryRoot, 'settings.json'), 'utf8')) as { values?: Record<string, unknown> };
    return String(j.values?.[key] ?? '');
  } catch {
    return '';
  }
}

function refsDir(engine: Engine): string {
  return settingOf(engine, 'voice.refsDir') || '';
}

function ttsRootOf(engine: Engine): string {
  return settingOf(engine, 'voice.ttsRoot') || '';
}

function registryFile(engine: Engine): string {
  return join(engine.store.runtimeDir, 'voices.json');
}

/** 内置音色的展示名/参考台词（verify 生成的 {"soft":{"name":"软萌音","text":"..."}}） */
function builtinMeta(engine: Engine): Record<string, { name?: string; text?: string }> {
  try {
    const raw = JSON.parse(readFileSync(join(engine.store.runtimeDir, 'refs-builtin.json'), 'utf8')) as Record<string, unknown>;
    const out: Record<string, { name?: string; text?: string }> = {};
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (!v || typeof v !== 'object') {
        // 也兼容 {"soft":"软萌音"} 这种简写
        if (typeof v === 'string') out[k] = { name: v };
        continue;
      }
      const o = v as { name?: unknown; text?: unknown };
      out[k] = { name: typeof o.name === 'string' ? o.name : undefined, text: typeof o.text === 'string' ? o.text : undefined };
    }
    return out;
  } catch {
    return {};
  }
}

/** wav 头直接算时长（同步、便宜）；非 wav 返回 undefined */
function wavDurationSec(file: string): number | undefined {
  const w = readWavInfo(file);
  if (w && w.byteRate > 0 && w.dataBytes > 0) return Math.round((w.dataBytes / w.byteRate) * 1000) / 1000;
  return undefined;
}

/** 在 refs 目录里找某 id 的参考音频（wav 优先，其次 mp3/m4a/flac） */
function findRefFile(dir: string, id: string): string | null {
  for (const ext of ['wav', 'mp3', 'm4a', 'flac']) {
    const f = join(dir, `${id}.${ext}`);
    if (existsSync(f)) return f;
  }
  return null;
}

function readRegistry(engine: Engine): VoiceEntry[] {
  try {
    const reg = JSON.parse(readFileSync(registryFile(engine), 'utf8')) as VoiceEntry[];
    return Array.isArray(reg) ? reg : [];
  } catch {
    return [];
  }
}

function writeRegistry(engine: Engine, reg: VoiceEntry[]): void {
  mkdirSync(engine.store.runtimeDir, { recursive: true });
  writeFileSync(registryFile(engine), JSON.stringify(reg, null, 2), 'utf8');
}

/**
 * 音色列表：内置（固定顺序，仅存在的参考音频）在前，上传音色在后（非 pending 先、pending 排后）。
 * 隐藏 happy/sad/happy2/sad2（旧情绪参考）。
 */
export function listVoices(engine: Engine): VoiceEntry[] {
  const dir = refsDir(engine);
  const meta = builtinMeta(engine);
  const builtins: VoiceEntry[] = [];
  for (const b of BUILTIN_VOICES) {
    const ref = findRefFile(dir, b.id);
    if (!ref) continue;
    const m = meta[b.id] ?? {};
    builtins.push({
      id: b.id,
      name: m.name || b.name,
      ref,
      promptText: m.text || FALLBACK_REF_TEXT,
      lang: 'zh',
      createdAt: 0,
      source: 'default',
      builtin: true,
      durationSec: wavDurationSec(ref),
    });
  }
  const uploads: VoiceEntry[] = [];
  for (const e of readRegistry(engine)) {
    if (!e || typeof e.id !== 'string' || !e.id) continue;
    if (HIDDEN_IDS.has(e.id)) continue;
    if (!e.ref || !existsSync(e.ref)) continue;
    uploads.push({ ...e, source: 'upload', builtin: false, pending: e.pending === true, durationSec: e.durationSec ?? wavDurationSec(e.ref) });
  }
  // 社区音色包：用户把 ref.wav/ref.mp3 + 同名 .txt 放进 voice.refsDir，无需点上传即可出现。
  try {
    const dir = refsDir(engine);
    if (dir && existsSync(dir)) {
      const known = new Set(uploads.map((x) => String(x.ref).replace(/\\/g, '/')));
      for (const f of readdirSync(dir)) {
        const ext = extname(f).toLowerCase();
        if (!['.wav', '.mp3', '.m4a', '.flac'].includes(ext)) continue;
        const full = join(dir, f);
        if (known.has(full.replace(/\\/g, '/'))) continue;
        const id = basename(f, ext);
        if (BUILTIN_VOICES.some((b) => b.id === id)) continue;
        let promptText = FALLBACK_REF_TEXT;
        try { promptText = readFileSync(join(dir, id + '.txt'), 'utf8').trim() || promptText; } catch { /* ignore */ }
        let createdAt = Date.now();
        try { createdAt = statSync(full).mtimeMs; } catch { /* ignore */ }
        uploads.push({ id, name: id, ref: full, promptText, lang: 'zh', createdAt, source: 'upload', builtin: false, pending: false, durationSec: wavDurationSec(full) });
      }
    }
  } catch { /* 目录不可读不影响内置音色 */ }
  uploads.sort((a, b) => Number(a.pending === true) - Number(b.pending === true) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return [...builtins, ...uploads];
}

/** 单个音色（含 pending） */
export function getVoice(engine: Engine, id: string): VoiceEntry | null {
  const key = String(id ?? '').trim();
  if (!key) return null;
  return listVoices(engine).find((v) => v.id === key) ?? null;
}

/** 克隆完成 → 待试听音色转正 */
export function savePendingVoice(engine: Engine, id: string): VoiceEntry | null {
  const key = String(id ?? '').trim();
  if (!key) return null;
  const reg = readRegistry(engine);
  const i = reg.findIndex((e) => e?.id === key);
  if (i < 0) return null;
  reg[i] = { ...reg[i], pending: false };
  writeRegistry(engine, reg);
  return getVoice(engine, key) ?? { ...reg[i], source: 'upload' };
}

/** 注册新音色（上传/克隆）：默认 pending:true（待试听保存），并探测时长 */
export async function registerVoice(engine: Engine, name: string, audio: Buffer, ext: string, promptText = ''): Promise<VoiceEntry> {
  const dir = refsDir(engine);
  mkdirSync(dir, { recursive: true });
  const id = 'voice-' + Date.now().toString(36);
  const out = join(dir, `${id}.${ext}`);
  writeFileSync(out, audio);
  let text = promptText.trim();
  if (!text) {
    try {
      const { transcribeAudio } = await import('./asr.ts');
      const asr = await transcribeAudio(engine, out);
      text = asr.ok ? String(asr.text ?? '') : '';
    } catch {
      text = '';
    }
  }
  let durationSec: number | undefined;
  try {
    const d = await probeDurationSec(out, ttsRootOf(engine));
    if (d && d > 0) durationSec = d;
  } catch {
    durationSec = undefined;
  }
  const entry: VoiceEntry = { id, name: name.trim() || id, ref: out, promptText: text || FALLBACK_REF_TEXT, lang: 'zh', createdAt: Date.now(), source: 'upload', pending: true, durationSec };
  const reg = readRegistry(engine);
  reg.push(entry);
  writeRegistry(engine, reg);
  return entry;
}

export function resolveVoiceForPersona(engine: Engine, values: Record<string, unknown>, personaId: string): VoiceEntry | null {
  const bind = values['persona.voiceBindings'];
  let map: Record<string, string> = {};
  try {
    map = typeof bind === 'string' ? (JSON.parse(bind) as Record<string, string>) : ((bind as Record<string, string>) ?? {});
  } catch {
    map = {};
  }
  const id = map[personaId] || String(values['voice.selectedVoice'] ?? '');
  return getVoice(engine, id);
}
