/**
 * 群聊卡（GroupCard）+ 群聊册（GroupBook）。
 *
 * 群聊是独立的一种「会话实体」，不是人物：
 *  - 每个群一张卡，按 platform + groupId 唯一；群 A / 群 B 即使成员重叠也不合并；
 *  - 群卡只记群名、别名、消息/回复计数、最近活跃、留存分；
 *  - 群卡**不写人物侧写**，也不把群成员的私聊印象搬进群卡；
 *  - 群卡有留存衰减，但卡本身不物理删除；群记忆按 scope_id 隔离，另有 hibernate 衰减。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CardPlatform } from './persons.ts';

export type GroupRetentionTier = 'core' | 'warm' | 'cold' | 'archive';

export interface GroupRetention {
  /** 0–1；群本身活跃度/留存价值，不是好感 */
  score: number;
  tier: GroupRetentionTier;
  lastDecayAt: number;
  /** 距最后一次群消息多少天 */
  idleDays: number;
  memoryDecay: 'hold' | 'slow' | 'normal' | 'fast';
}

export interface GroupCard {
  groupId: string;
  platform: CardPlatform;
  name: string;
  aliases: string[];
  firstSeenAt: number;
  lastSeenAt: number;
  messageCount: number;
  replyCount: number;
  status: 'active' | 'cold' | 'archive';
  retention: GroupRetention;
  /** 读时聚合：该群 scope 下的记忆条数 */
  memoryCount?: number;
  /** 明确标记：群卡没有人物侧写 */
  hasProfile: false;
}

const DAY = 86_400_000;

/** 单进程写串行：多个群同时进出时，cards.json 不会互相覆盖。 */
let writeChain: Promise<unknown> = Promise.resolve();

function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function groupRetention(score: number, idleDays: number): GroupRetention {
  const s = Math.max(0, Math.min(1, score));
  const tier: GroupRetentionTier = s >= 0.65 ? 'core' : s >= 0.4 ? 'warm' : s >= 0.2 ? 'cold' : 'archive';
  const memoryDecay: GroupRetention['memoryDecay'] = tier === 'core' ? 'hold' : tier === 'warm' ? 'slow' : tier === 'cold' ? 'normal' : 'fast';
  return {
    score: Math.round(s * 100) / 100,
    tier,
    lastDecayAt: Date.now(),
    idleDays: Math.max(0, Math.round(idleDays * 10) / 10),
    memoryDecay,
  };
}

export function scoreGroupRetention(card: Pick<GroupCard, 'lastSeenAt' | 'messageCount' | 'replyCount'>): GroupRetention {
  const now = Date.now();
  const idleDays = Math.max(0, (now - Number(card.lastSeenAt || now)) / DAY);
  const volume = Math.min(1, (Number(card.messageCount || 0) + Number(card.replyCount || 0) * 2) / 120);
  const recency = Math.max(0, 1 - idleDays / 45);
  // 群不比私聊亲：基础只取活跃度 + 最近度，避免“群多=重要”。
  const raw = (0.25 + volume * 0.45 + recency * 0.3) * Math.pow(0.995, Math.max(0, idleDays));
  return groupRetention(raw, idleDays);
}

export class GroupBook {
  readonly root: string;
  private groupsFile: string;

  constructor(memoryRoot: string) {
    this.root = join(memoryRoot, 'groups');
    this.groupsFile = join(this.root, 'cards.json');
  }

  async cards(): Promise<GroupCard[]> {
    try {
      const raw = JSON.parse(await readFile(this.groupsFile, 'utf8')) as { groups?: GroupCard[] };
      return Array.isArray(raw.groups) ? raw.groups : [];
    } catch {
      return [];
    }
  }

  private async saveCards(groups: GroupCard[]): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.groupsFile, JSON.stringify({ groups, updatedAt: Date.now() }, null, 2), 'utf8');
  }

  /** 每个群一条：消息 +1；回复由 replied 单独 +1。绝不写侧写。 */
  async touch(
    platform: CardPlatform,
    groupId: string,
    name = '',
    opts: { replied?: boolean; countMessage?: boolean } = {},
  ): Promise<GroupCard> {
    return withWriteLock(async () => {
      const groups = await this.cards();
      const now = Date.now();
      const countMessage = opts.countMessage !== false;
      let card = groups.find((g) => g.platform === platform && g.groupId === groupId);
      const display = String(name || '').trim();
      if (!card) {
        card = {
          groupId,
          platform,
          name: display || `群 ${groupId}`,
          aliases: display ? [display] : [],
          firstSeenAt: now,
          lastSeenAt: now,
          messageCount: countMessage ? 1 : 0,
          replyCount: opts.replied ? 1 : 0,
          status: 'active',
          retention: groupRetention(0.25, 0),
          hasProfile: false,
        };
        groups.push(card);
      } else {
        if (countMessage) card.messageCount += 1;
        if (opts.replied) card.replyCount += 1;
        card.lastSeenAt = now;
        card.status = 'active';
        if (display && !card.aliases.includes(display)) card.aliases.push(display);
        if (display) card.name = display;
      }
      card.retention = scoreGroupRetention(card);
      await this.saveCards(groups);
      return card;
    });
  }

  /** 夜间衰减：群 A/B 各算各的；只压低留存分，不删卡、不碰人物侧写。 */
  async decayCards(): Promise<number> {
    return withWriteLock(async () => {
      const groups = await this.cards();
      let changed = 0;
      const now = Date.now();
      for (const g of groups) {
        const next = scoreGroupRetention(g);
        if (next.tier !== g.retention?.tier || next.score !== g.retention?.score) changed++;
        g.retention = next;
        g.status = next.tier === 'archive' ? 'archive' : next.tier === 'cold' ? 'cold' : 'active';
      }
      if (changed || groups.length) await this.saveCards(groups);
      return changed;
    });
  }
}

/** 群聊 @ 文本兜底：平台 isMentionMe 缺失时，认「@人格名 / @绰号」。 */
export function groupMentioned(text: string, names: string[]): boolean {
  const t = String(text ?? '').replace(/\s+/g, '');
  if (!t) return false;
  const allow = names.map((x) => String(x ?? '').trim()).filter(Boolean);
  // 2026-12-06：群里有人写「@Starlight」而不是平台 @，以前别名表里只有中文名，一律判成没叫她。
  // 只认带 @ 的称呼：不把正文里随口提到的「大肥鱼」也算成点名，避免每条群聊都插嘴。
  return allow.some((n) => t.includes(`@${n}`) || t.includes(`＠${n}`));
}
