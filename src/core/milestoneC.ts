/**
 * 里程碑 C：C-2 三层开关生效 / C-3 评论区临时库 / C-4 媒体文字化 / C-5 休眠清理 /
 * C-6 素材库引用 / C-7 语音挂钩。全部不依赖第三方库。
 */

import { Store, type MemoryItem, type Sticker, type ScopeType } from './store.ts';
import type { InboundMessage } from '../adapters/base.ts';
import { mediaToTextEntry } from '../adapters/base.ts';
import { classifyEmotion } from './state.ts';

/* ---------- C-2 三层开关生效（发送前） ---------- */
export interface GateLike {
  canProactive(sessionId: string, platform: string, type: string): Promise<{ ok: boolean; by: string }>;
}

export async function proactiveSend(
  gate: GateLike,
  input: { sessionId: string; platform: string; type: string; text: string },
): Promise<{ ok: boolean; blockedBy?: string; reason?: string }> {
  if (!input.text.trim()) return { ok: false, reason: 'empty_text' };
  const g = await gate.canProactive(input.sessionId, input.platform, input.type);
  if (!g.ok) return { ok: false, blockedBy: g.by };
  return { ok: true };
}

/* ---------- C-3 评论区临时库 ---------- */
/** 非创建者的评论区消息进临时库（不进归档、不建 Person），到期物理删除 */
export async function ingestComment(store: Store, msg: InboundMessage, isOwner: boolean): Promise<{ stored: boolean; where: 'comment_temp' | 'archive' | 'skipped' }> {
  if (isOwner) return { stored: false, where: 'archive' }; // 创建者评论走正常管线
  if (msg.scope_type !== 'comment') return { stored: false, where: 'archive' };
  await store.addCommentTemp({
    kind: 'comment_message',
    at: msg.at || Date.now(),
    platform: msg.platform,
    chat_id: msg.chat_id,
    uid: msg.sender_uid,
    text: (msg.text ?? '').slice(0, 500),
    ttl_hours: 48,
  });
  return { stored: true, where: 'comment_temp' };
}

/* ---------- C-4 媒体文字化（原件永不落盘） ---------- */
export async function ingestMedia(store: Store, msg: InboundMessage): Promise<{ recorded: boolean; summary?: string }> {
  if (msg.kind === 'text' || msg.kind === 'sticker') return { recorded: false };
  const emotion = classifyEmotion(msg.text ?? '');
  const entry = mediaToTextEntry(msg, {
    valence: emotion.valence,
    arousal: emotion.arousal,
    label: emotion.label,
    source: emotion.source,
  });
  await store.addMediaEntry({
    kind: entry.kind,
    scope_id: `${msg.scope_type}:${msg.chat_id}`,
    subject_id: msg.sender_uid,
    at: msg.at || Date.now(),
    summary: entry.summary,
    emotion: { valence: emotion.valence, arousal: emotion.arousal, label: emotion.label, source: emotion.source },
    filename: entry.filename,
    size: entry.size,
    original_stored: false,
  });
  return { recorded: true, summary: entry.summary };
}

/* ---------- C-5 休眠清理（只清检索库，不动 L0） ---------- */
export async function hibernate(store: Store, settings: { groupDays: number; privateDays: number }): Promise<{ coldSessions: number; coldItems: number }> {
  const sessions = await store.loadSessions();
  const now = Date.now();
  let coldSessions = 0;
  let coldItems = 0;
  for (const s of sessions) {
    if (s.deleted_at) continue;
    if (s.scope_type === 'owner') continue; // 创建者私聊永不休眠
    const limit = s.scope_type === 'group' ? settings.groupDays : settings.privateDays;
    const idleDays = (now - s.updated_at) / 86_400_000;
    if (idleDays < limit) continue;
    const cooled = await store.coldMemoryByScope(s.scope_type as ScopeType, s.scope_id);
    if (cooled.length) {
      coldSessions++;
      coldItems += cooled.length;
    }
  }
  if (coldSessions) {
    await store.audit({ at: now, type: 'delete', scope: 'hibernate', detail: { coldSessions, coldItems, mode: 'soft-cold' } });
  }
  return { coldSessions, coldItems };
}

/* ---------- C-6 素材库（只存平台引用） ---------- */
export async function collectSticker(
  store: Store,
  msg: InboundMessage,
  cap = 500,
): Promise<{ added: boolean; reason?: string; sticker?: Sticker }> {
  const ref = msg.media_meta?.sticker_id ? String(msg.media_meta.sticker_id) : msg.media_ref;
  if (msg.kind !== 'sticker' || !ref) return { added: false, reason: 'not_sticker' };
  const list = await store.loadStickers();
  if (list.some((s) => s.ref === ref && s.platform === msg.platform)) return { added: false, reason: 'duplicate' };
  if (list.length >= cap) {
    // 淘汰：最近使用最旧、次数最少
    list.sort((a, b) => a.last_used_at - b.last_used_at || a.used_count - b.used_count);
    list.shift();
  }
  const st: Sticker = {
    id: `stk-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`,
    platform: msg.platform,
    ref: String(ref),
    tags: [],
    source: 'received',
    from_scope: `${msg.scope_type}:${msg.chat_id}`,
    from_user: msg.scope_type === 'group' ? undefined : msg.sender_uid, // 群内不记录来源用户
    used_count: 0,
    last_used_at: Date.now(),
    created_at: Date.now(),
  };
  list.push(st);
  await store.saveStickers(list);
  return { added: true, sticker: st };
}

/* ---------- C-7 语音挂钩（ASR/TTS 由用户注入，不内置模型） ---------- */
export type Asr = (audioRef: string) => Promise<string | null>;
export type Tts = (text: string) => Promise<{ audioRef: string } | null>;

let asr: Asr | null = null;
let tts: Tts | null = null;
export function registerSpeech(hooks: { asr?: Asr | null; tts?: Tts | null }): void {
  if (hooks.asr !== undefined) asr = hooks.asr;
  if (hooks.tts !== undefined) tts = hooks.tts;
}
export function speechReady(): { asr: boolean; tts: boolean } {
  return { asr: !!asr, tts: !!tts };
}

/** 语音入站：有 ASR 就转写后走文本管线，没有就只记文字条目（原件不落盘） */
export async function ingestVoice(store: Store, msg: InboundMessage): Promise<{ transcribed: boolean; text?: string }> {
  if (msg.kind !== 'voice') return { transcribed: false };
  if (asr && msg.media_ref) {
    try {
      const text = await asr(msg.media_ref);
      if (text) {
        await store.addMediaEntry({
          kind: 'voice',
          scope_id: `${msg.scope_type}:${msg.chat_id}`,
          subject_id: msg.sender_uid,
          at: msg.at || Date.now(),
          summary: `语音已转写：${text.slice(0, 60)}`,
          emotion: { valence: 'neu', arousal: 0.4, label: '平静', source: 'rule' },
          original_stored: false,
        });
        return { transcribed: true, text };
      }
    } catch {
      /* ASR 失败退回文字条目 */
    }
  }
  await ingestMedia(store, msg);
  return { transcribed: false };
}

/** 语音出站：只有用户配了 TTS 才允许 */
export async function speak(text: string): Promise<{ ok: boolean; audioRef?: string; error?: string }> {
  if (!tts) return { ok: false, error: 'tts_not_configured' };
  const r = await tts(text);
  if (!r?.audioRef) return { ok: false, error: 'tts_failed' };
  return { ok: true, audioRef: r.audioRef };
}

export type { MemoryItem };
