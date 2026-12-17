/** 关系阶段：只描述“已经发生了什么”，不伪造平台好友关系。 */
import type { PersonCard } from './persons.ts';

export type RelationStage = 'creator' | 'stranger' | 'acquaintance' | 'friend' | 'close';

export interface RelationInfo {
  stage: RelationStage;
  label: string;
  progress: number;
  nextAt: number;
  nextHint: string;
  reason: string;
}

const STAGE_LABEL: Record<RelationStage, string> = {
  creator: '创建者',
  stranger: '初识',
  acquaintance: '熟人',
  friend: '朋友',
  close: '挚友',
};

export function relationOf(card: Partial<PersonCard>): RelationInfo {
  if (card.relationshipType === 'creator') {
    return { stage: 'creator', label: STAGE_LABEL.creator, progress: 1, nextAt: 0, nextHint: '已是最亲近的创建者', reason: '身份卡标记为创建者' };
  }
  // 主模型已有判定时以模型为准；规则只负责首次/模型不可用时兜底。
  const modelStage = card.relationshipStage;
  if (modelStage && ['stranger', 'acquaintance', 'friend', 'close'].includes(modelStage)) {
    const progressMap: Record<Exclude<RelationStage, 'creator'>, number> = { stranger: 0.2, acquaintance: 0.45, friend: 0.72, close: 1 };
    const nextHintMap: Record<Exclude<RelationStage, 'creator'>, string> = {
      stranger: '先建立稳定互动',
      acquaintance: '继续自然相处，别急着装熟',
      friend: '稳定互动、记住对方的事，可能发展成挚友',
      close: '已在最高阶段',
    };
    return {
      stage: modelStage,
      label: STAGE_LABEL[modelStage],
      progress: progressMap[modelStage],
      nextAt: 0,
      nextHint: nextHintMap[modelStage],
      reason: String(card.relationshipReason || '主模型最近一次关系判定').slice(0, 160),
    };
  }
  const interactions = Math.max(0, Number(card.interactionCount ?? 0));
  const trust = Math.max(0, Math.min(1, Number(card.trust ?? 0.35)));
  const streak = Math.max(0, Number(card.chatStreakDays ?? 0));
  const score = interactions + trust * 30 + streak * 3;
  if (score >= 90) return { stage: 'close', label: STAGE_LABEL.close, progress: 1, nextAt: 0, nextHint: '已在最高阶段', reason: `互动 ${interactions} 轮、信任 ${trust.toFixed(2)}` };
  if (score >= 45) return { stage: 'friend', label: STAGE_LABEL.friend, progress: Math.min(1, (score - 45) / 45), nextAt: 90, nextHint: '继续稳定互动可到挚友', reason: `互动 ${interactions} 轮、连续 ${streak} 天` };
  if (score >= 15) return { stage: 'acquaintance', label: STAGE_LABEL.acquaintance, progress: Math.min(1, (score - 15) / 30), nextAt: 45, nextHint: '多聊几次、记住对方的事可到朋友', reason: `互动 ${interactions} 轮` };
  return { stage: 'stranger', label: STAGE_LABEL.stranger, progress: Math.min(1, score / 15), nextAt: 15, nextHint: '先建立稳定互动', reason: `互动 ${interactions} 轮` };
}

export function relationLine(card: Partial<PersonCard>): string {
  const r = relationOf(card);
  return `${r.label}（${r.reason}）`;
}
