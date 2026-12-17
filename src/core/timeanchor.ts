/**
 * 3.2 跨轮时间锚。
 *
 * 问题：用户说「那次」「那天」时，时间信息往往不在这一句里，而在**前几轮**说过。
 * 做法：回溯最近 N 轮（默认 6 轮 = 12 条消息），把每条消息里的时间表达按**它自己的发生时间**
 * 解析（不是按现在解析，否则「昨天」会算错一天），取最近一个命中作为锚点区间。
 */

import { parseRelativeTime } from './memory3.ts';

export interface AnchorHit {
  start: number;
  end: number;
  /** 命中时那句话（截断，便于日志说明“为什么这么理解”） */
  quote: string;
  /** 那句话发生的时间 */
  turnAt: number;
  /** 距离当前多少条消息（1 = 上一句） */
  back: number;
  /** 命中的时间词（今天/昨天/上周…） */
  matched?: string;
}

export interface TurnLike {
  text: string;
  at: number;
  role?: string;
}

const ANAPHORA = /那次|那天|那时候|那会儿|当时|上次|上回|之前那|前面说|刚才说|我说的那/;

/** 查询里有没有需要回溯的指代 */
export function needsAnchor(query: string): boolean {
  return ANAPHORA.test(String(query ?? ''));
}

/**
 * 回溯最近 turns 轮（一条用户消息 + 一条助手回复算一轮），找时间锚。
 * 只认“用户说过的时间”，助手复述不算（避免把模型的措辞当依据）。
 */
export function crossTurnAnchor(history: TurnLike[], query: string, turns = 6): AnchorHit | null {
  if (!needsAnchor(query)) return null;
  const window = history.slice(-Math.max(2, turns * 2));
  const hits: AnchorHit[] = [];
  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i];
    if (m.role && m.role !== 'user') continue;
    const r = parseRelativeTime(m.text, m.at);
    if (!r) continue;
    hits.push({
      start: r.start,
      end: r.end,
      quote: String(m.text).slice(0, 60),
      turnAt: m.at,
      back: window.length - i,
      matched: r.matched ?? '',
    });
  }
  if (!hits.length) return null;
  // 「那次/那天/上次」指的多半不是今天：优先取非当天的表达（昨天/前天/上周/具体日期），
  // 只有找不到别的才退回最近的「今天」。
  const notToday = hits.find((h) => !/今天|今日|现在|刚才/.test(h.matched));
  return notToday ?? hits[0];
}

/** 人类可读说明（写进日志/审计，便于验证“为什么这次检索锁定了这段时间”） */
export function explainAnchor(hit: AnchorHit): string {
  const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false });
  return `回溯 ${hit.back} 条消息命中「${hit.quote}」，按该消息时间 ${fmt(hit.turnAt)} 解析为 ${fmt(hit.start)} ~ ${fmt(hit.end)}`;
}
