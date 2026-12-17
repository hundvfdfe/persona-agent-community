/**
 * 主动联系的 grounding 选择（防串台 / 防越权）
 *
 * 真实事故：主动私聊创建者时，把「测试号 / 群里别人」的记忆原话发给了创建者。
 * 根因有三类：
 *   1. 测试/模拟轮次（simulate）也写进了生产记忆，subject_id 恰好是创建者 UID；
 *   2. 群聊记忆的 subject_id 是发言人，但旧筛选只看 subject 相等、没排除 group 作用域；
 *   3. 兜底文案直接把记忆原文塞进「」里发出去，别人说的话就原样转发了。
 *
 * 这里的锚定顺序是硬约束（由近及远、由本人及他人）：
 *   ① 决策卡（目标人物本人）→ ② 与该人物的私聊作用域 → ③ 绝不使用群聊/他人作用域的记忆。
 * 群聊上下文只允许在「回复群消息」时使用，绝不进入私聊主动消息。
 */
export interface GroundingMemory {
  id: string;
  text: string;
  subject_id?: string | null;
  subject_name?: string | null;
  scope_type?: string | null;
  scope_id?: string | null;
  session_id?: string | null;
  mention_time?: number;
  last_recalled_at?: number;
  cold?: boolean;
  superseded_by?: string | null;
}

export interface GroundingCard {
  uid: string;
  platform: string;
  isCreator: boolean;
}

export interface GroundingPick {
  picked: GroundingMemory[];
  rejected: Array<{ id: string; reason: string }>;
  /**
   * 她自己的近况（刷到的视频观后感 / 她自己说过的话 / 承诺）。
   * 与 picked 分开：picked 是「对方说过的话」（可以拿来关心对方），
   * selfTopics 是「我自己的事」（可以拿来当开场由头，但绝不能说成"你说过"）。
   */
  selfTopics?: GroundingMemory[];
}

/** 自我条目标记：她自己说过/答应过（见 selfnarrative.ts） */
export const SELF_SUBJECT_ID = 'self';
const SELF_TEXT = /^\[(我|刷平台2|刷平台1)\]/;

/** 测试/模拟轮次写进来的记忆一律不参与主动联系（不删数据，只在读取时排除） */
const SIM_SESSION = /^sim[:_-]|^sim$/i;
/** 自产记忆标记：刷视频/画图/复盘/感知，不是「对方说过的话」 */
const SELF_MARKERS = /^\[(刷平台2|刷平台1|画图|复盘|感知|自检|测试)[^\]]*\]/;
/** 明显是技术残渣或占位符的文本 */
const TECH = /\[CQ:|CQ:image|base64:\/\/|\bfile=|\[object Object\]|^\[发了一张图片\]$/;

export function isSelfGenerated(text: string): boolean {
  return SELF_MARKERS.test(String(text ?? '').trim());
}

export function isTestMemory(m: GroundingMemory): boolean {
  if (m.session_id && SIM_SESSION.test(String(m.session_id))) return true;
  const t = String(m.text ?? '');
  if (TECH.test(t)) return true;
  return false;
}

/** 关键词：只在兜底文案里用，绝不回传整句原文 */
export function keywordOf(text: string, max = 8): string {
  const t = String(text ?? '')
    .replace(/^\[[^\]]{1,12}\]/, '')
    .replace(/[「『【】」』“”"'`]/g, '')
    .replace(/^[我你他她它]+/, '');
  const parts = t.split(/[\s，。,.!！?？；;、：:（）()]+/).filter((x) => x.length >= 2);
  const pick = parts.find((x) => x.length >= 2 && x.length <= 12) ?? parts[0] ?? '';
  return pick.slice(0, max);
}

/**
 * 锚定选择：
 * - 目标是创建者：只接受「创建者本人」在 owner 或该平台私聊里说过的话；
 * - 目标是普通网友：只接受该 uid 在**与本人的私聊**里说过的话；
 * - 任何 group 作用域、任何别人的 subject_id、任何测试/模拟轮次 → 一律拒绝。
 */
export function pickGroundingMemories(
  mem: GroundingMemory[],
  card: GroundingCard,
  opts: { now?: number; freshDays?: number; limit?: number; excludeTexts?: Set<string>; includeSelf?: boolean } = {},
): GroundingPick {
  const now = opts.now ?? Date.now();
  const freshMs = (opts.freshDays ?? 3) * 86_400_000;
  const limit = opts.limit ?? 6;
  const uid = String(card.uid ?? '').trim();
  const picked: GroundingMemory[] = [];
  const selfTopics: GroundingMemory[] = [];
  const rejected: Array<{ id: string; reason: string }> = [];
  if (!uid) return { picked, rejected: [{ id: '*', reason: 'card_uid_missing' }], selfTopics };

  // 承诺的有效期比"新鲜话题"长得多：答应过的事不能因为过了三天就当没说过
  const promiseMs = 30 * 86_400_000;

  for (const m of mem) {
    const id = String(m.id ?? '');
    if (!id) continue;
    if (m.superseded_by) {
      rejected.push({ id, reason: 'superseded' });
      continue;
    }
    if (m.cold) {
      rejected.push({ id, reason: 'cold' });
      continue;
    }
    const text = String(m.text ?? '').trim();
    if (!text) {
      rejected.push({ id, reason: 'empty' });
      continue;
    }
    if (isTestMemory(m)) {
      rejected.push({ id, reason: 'test_or_technical' });
      continue;
    }
    const scopeType = String(m.scope_type ?? '');
    if (scopeType === 'group') {
      // 群聊里的任何话都不进私聊主动消息（哪怕发言人就是创建者）
      rejected.push({ id, reason: 'group_scope' });
      continue;
    }
    const isSelf = String(m.subject_id ?? '') === SELF_SUBJECT_ID || SELF_TEXT.test(text);
    if (isSelf) {
      // 她自己的近况：只用于「我最近看到/我在想」的由头，绝不冒充对方说过的话
      if (!opts.includeSelf) {
        rejected.push({ id, reason: 'self_topic_off' });
        continue;
      }
      const at = Number(m.mention_time ?? 0);
      const keepMs = /承诺|答应|说好|我会|我陪你|明天|下次/.test(text) ? promiseMs : freshMs;
      if (at && now - at > keepMs) {
        rejected.push({ id, reason: 'self_stale' });
        continue;
      }
      if (opts.excludeTexts && opts.excludeTexts.has(text.slice(0, 24))) {
        rejected.push({ id, reason: 'already_said' });
        continue;
      }
      selfTopics.push(m);
      continue;
    }
    const subject = String(m.subject_id ?? '').trim();
    const ownerOwned = card.isCreator && (subject === uid || subject === 'owner');
    const samePerson = subject === uid;
    if (!ownerOwned && !samePerson) {
      rejected.push({ id, reason: `other_subject:${subject ? 'other' : 'null'}` });
      continue;
    }
    const scopeId = String(m.scope_id ?? '').trim();
    if (scopeId && scopeType === 'private' && scopeId !== uid && !(card.isCreator && scopeId === 'main')) {
      rejected.push({ id, reason: 'other_session' });
      continue;
    }
    if (opts.excludeTexts && opts.excludeTexts.has(text.slice(0, 24))) {
      rejected.push({ id, reason: 'already_said' });
      continue;
    }
    const at = Number(m.mention_time ?? 0);
    const recalled = Number(m.last_recalled_at ?? 0);
    if (at && now - Math.max(at, recalled) > freshMs) {
      rejected.push({ id, reason: 'stale' });
      continue;
    }
    picked.push(m);
  }
  picked.sort((a, b) => Number(b.mention_time ?? 0) - Number(a.mention_time ?? 0));
  selfTopics.sort((a, b) => Number(b.mention_time ?? 0) - Number(a.mention_time ?? 0));
  return { picked: picked.slice(0, limit), rejected, selfTopics: selfTopics.slice(0, Math.max(0, Math.min(4, limit))) };
}

/** 兜底开场白：不引用原文、不转述别人的话，只说自己的状态 + 一个开放问题 */
export function fallbackOpener(seed: number = Date.now()): string {
  const list = [
    '在忙吗？突然想找你聊两句。',
    '刚走了会儿神，想起你了，最近怎么样？',
    '今天过得还顺利吗？我这边一切照旧。',
    '忽然有点想说话，你那边现在方便吗？',
  ];
  return list[Math.abs(Math.floor(seed / 60000)) % list.length];
}
