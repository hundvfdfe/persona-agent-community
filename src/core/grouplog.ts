// 群聊最近对话缓存。
//
// 之前群聊插话只把「当前这一条」送进引擎：她看不到前几句在聊什么，
// 于是只能对着单句硬接，经常答非所问。这里给每个群维护一个很小的
// 环形文本缓存（最近 60 条、最多保留 7 天），只用于给提示词补「刚才在聊什么」。
//
// 只存群聊短句，不落 L0 归档、不进检索；由 grouplog 自己的文件管理。
//
// 2026-11-19 修复（审计 P0-12）：
//  1) **进缓存前必须过隐私闸**：与私聊同一套 `inspect()` 语义 `allow|redact|block`。
//     旧实现直接把群消息原文 append 进缓存，手机号/身份证/住址会绕过闸落盘 7 天。
//     block 的行整条不落盘；redact 的行存占位符替换后的文本。
//  2) **7 天裁剪此前形同虚设**：旧代码只在「有效行数 >= 60」时才整体重写文件，
//     于是行数不足 60 的群（绝大多数）过期行永远不会被物理删除，只是读的时候被过滤。
//     现在只要有一次过滤掉了东西就重写，并额外用 MAX_BYTES 兜底（防单群刷屏）。
//  3) 重写改原子写（tmp → rename），避免裁剪时进程被杀留下半截 jsonl。
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from './privacy.ts';
import { writeTextAtomicSync } from './store.ts';

export interface GroupLine {
  at: number;
  name: string;
  text: string;
}

export interface AppendGroupLineResult {
  /** 是否真的写进了缓存（被隐私闸 block 时为 false） */
  stored: boolean;
  /** 是否经过脱敏（存进去的是占位符版本） */
  redacted: boolean;
  /** 是否被隐私闸整条拦下 */
  blocked: boolean;
}

const MAX_LINES = 60;
const MAX_AGE_MS = 7 * 86_400_000;
const MAX_BYTES = 256 * 1024;
const MAX_TEXT = 160;

function safe(id: string): string {
  return String(id).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
}

function fileOf(runtimeDir: string, groupId: string): string {
  return path.join(runtimeDir, 'group-log', `${safe(groupId)}.jsonl`);
}

/**
 * 追加一条群聊缓存。
 *
 * @param opts.skipGate 只有「调用方已经过完闸、传进来的是脱敏文本」时才可置 true（默认 false，
 *                      即本函数自己过闸 —— 宁可行李重一点，也别让未过闸的原文落盘）。
 */
export function appendGroupLine(
  runtimeDir: string,
  groupId: string,
  name: string,
  text: string,
  opts: { skipGate?: boolean } = {},
): AppendGroupLineResult {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (!raw || !groupId) return { stored: false, redacted: false, blocked: false };

  // 隐私闸：与私聊落盘同一套判定（privacy.ts 的 storage: allow | redact | block）
  let payload = raw;
  let redacted = false;
  let blocked = false;
  if (!opts.skipGate) {
    const gate = inspect(raw, `group:${groupId}`);
    if (gate.storage === 'block') blocked = true;
    if (gate.storage === 'redact') {
      payload = String(gate.redacted ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
      redacted = true;
    }
  }
  if (blocked || !payload) return { stored: false, redacted: false, blocked };

  const file = fileOf(runtimeDir, groupId);
  const now = Date.now();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: now, name: String(name ?? '').slice(0, 40), text: payload }) + '\n', 'utf8');
    const all = readLines(file);
    const fresh = all.filter((l) => now - l.at <= MAX_AGE_MS);
    const kept = fresh.slice(-MAX_LINES);
    let bytes = 0;
    try {
      bytes = fs.statSync(file).size;
    } catch {
      bytes = 0;
    }
    // 关键：只要「有东西被过滤掉」就重写（旧实现写成 `kept.length >= MAX_LINES`，
    // 结果行数少的群过期行永远删不掉），另外字节超预算也重写。
    if (fresh.length !== all.length || all.length > MAX_LINES || bytes > MAX_BYTES) {
      writeTextAtomicSync(file, kept.map((l) => JSON.stringify(l)).join('\n') + (kept.length ? '\n' : ''));
    }
  } catch {
    /* 群聊缓存失败不影响回复 */
    return { stored: false, redacted, blocked };
  }
  return { stored: true, redacted, blocked };
}

function readLines(file: string): GroupLine[] {
  try {
    if (!fs.existsSync(file)) return [];
    const out: GroupLine[] = [];
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const o = JSON.parse(line) as GroupLine;
        if (o && Number.isFinite(Number(o.at)) && o.text) out.push({ at: Number(o.at), name: String(o.name ?? ''), text: String(o.text) });
      } catch {
        /* 跳过坏行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 取最近 n 条（时间正序），用于 prompt 里的「群里刚才在聊」。 */
export function readGroupLines(runtimeDir: string, groupId: string, limit = 10): GroupLine[] {
  const lines = readLines(fileOf(runtimeDir, groupId)).filter((l) => Date.now() - l.at <= MAX_AGE_MS);
  return lines.slice(-Math.max(0, limit));
}
