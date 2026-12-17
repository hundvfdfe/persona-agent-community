/**
 * 外部记忆导入（模块二）：批量导入历史对话/文本 → 永久存档 + 提炼 L1/L2 + 可选人格卡。
 *
 * 约定：
 *  - 原始文件永久存 `<memoryRoot>/archive/imports/<ts>-<name>.txt`（只追加，不删）；
 *  - 提炼走主模型（JSON 输出）；模型不可用时退回规则抽取，绝不假填充；
 *  - 人格卡由导入内容提炼，文案里**不出现**「导入/重生」字样；
 *  - mode: 'brain' = 并入主记忆（owner 作用域）；'branch' = 只写入独立分支备注，不污染主检索。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface PersonaCardInput {
  name: string;
  identity: string;
  personality?: string;
  speech?: string;
  traits?: string[];
  interests?: string[];
}

export type ImportKind = 'fact' | 'preference' | 'constraint' | 'commitment' | 'relationship' | 'event' | 'perception';

export const IMPORT_KINDS: ImportKind[] = ['fact', 'preference', 'constraint', 'commitment', 'relationship', 'event', 'perception'];

export interface ImportItem {
  kind: ImportKind;
  text: string;
  /** self=这个角色自己的事；user=对话对方说过的事；other=第三方。公开回忆时不能把 user/other 冒认成自己。 */
  perspective?: 'self' | 'user' | 'other';
  /** 只接受原文里明确出现的时间，不猜 */
  event_time?: number | null;
  emotion?: string;
  confidence?: number;
}

export interface ImportInput {
  text: string;
  name?: string;
  mode?: 'brain' | 'branch';
  /** 外部生成的人格卡：给了就「用这张卡建人格 + 记忆写进这个人格的独立作用域」 */
  personaCard?: PersonaCardInput;
}

/** 给外部模型（如 DeepSeek）用的人格卡提示词：让它输出可直接被本系统解析的 JSON */
export const PERSONA_CARD_PROMPT = [
  '你是一位角色设定师。请根据下面这段「我在别处养过的一段关系记录」，为这个角色写一张**人格角色卡**。',
  '要求：',
  '1. 只输出一个 JSON 对象，不要解释、不要 markdown 代码块；',
  '2. 字段：name（名字，≤12字）、identity（身份与背景，≤300字）、personality（性格，≤200字）、speech（说话方式，≤200字）、traits（3-6 个性格词）、interests（0-6 个兴趣词）；',
  '3. 用记录里的名字/口吻/关系事实，不要编造记录里没有的设定；',
  '4. 只写这个角色本身，不要提任何来源、搬运或复制痕迹。',
  '记录如下：',
  '<<<<',
  '（把导出的记忆文本或聊天记录粘贴到这里）',
  '>>>>',
].join('\n');

export interface ImportResult {
  ok: boolean;
  stored: string;
  facts: number;
  scenes: number;
  /** 分类后的条目（kind/text/perspective/time/emotion） */
  items: ImportItem[];
  byKind: Record<string, number>;
  summary: string;
  persona?: { name: string; oneLiner: string; traits: string[]; speech: string };
  branch?: { personaId: string; scopeId: string; name: string };
  mode: 'brain' | 'branch';
  source: 'model' | 'rules';
  warnings: string[];
  error?: string;
}

/** 把「导出的记忆/聊天 JSON」压成纯文本：递归找 role/content 或 text 字段，保留说话顺序 */
export function flattenImport(raw: string): string {
  const t = String(raw ?? '');
  const head = t.trim()[0];
  if (head !== '{' && head !== '[') return t;
  try {
    const j = JSON.parse(t) as unknown;
    const out: string[] = [];
    const walk = (node: unknown, depth = 0): void => {
      if (depth > 12 || node === null || node === undefined) return;
      if (typeof node === 'string') {
        const s = node.trim();
        if (s.length >= 2 && s.length < 4000) out.push(s);
        return;
      }
      if (Array.isArray(node)) {
        for (const x of node) walk(x, depth + 1);
        return;
      }
      if (typeof node === 'object') {
        const o = node as Record<string, unknown>;
        const role = String(o.role ?? o.sender ?? o.author ?? '').toLowerCase();
        const content = o.content ?? o.text ?? o.message ?? o.value;
        if (role && (typeof content === 'string' || Array.isArray(content))) {
          const who = /user|human|我|用户/.test(role) ? '用户' : '我';
          const body = typeof content === 'string' ? content : JSON.stringify(content);
          const clean = body.replace(/\s+/g, ' ').trim();
          if (clean) out.push(`${who}: ${clean.slice(0, 2000)}`);
          return;
        }
        for (const k of ['messages', 'chat_messages', 'history', 'conversations', 'chats', 'memory', 'memories', 'data', 'items']) {
          if (k in o) walk(o[k], depth + 1);
        }
        // 兜底：只收文本型字段，避免把 id/时间戳当内容
        for (const [k, v] of Object.entries(o)) {
          if (['messages', 'chat_messages', 'history', 'conversations', 'chats', 'memory', 'memories', 'data', 'items'].includes(k)) continue;
          if (typeof v === 'string' && v.length >= 8 && !/^https?:\/\//.test(v)) out.push(v.trim().slice(0, 2000));
        }
      }
    };
    walk(j);
    const flat = out.join('\n').trim();
    return flat.length >= 20 ? flat : t;
  } catch {
    return t;
  }
}

function chunks(text: string, size = 1500): string[] {
  const t = String(text ?? '');
  const out: string[] = [];
  for (let i = 0; i < t.length; i += size) out.push(t.slice(i, i + size));
  return out.slice(0, 40);
}

/**
 * 规则分类兜底：模型超时/引擎掉线时，至少按明显的语言标记分到七类里，
 * 不再把「我答应过你」「我不吃香菜」「我怕黑」全部写成 fact。
 * 只做关键词级别判断，不改写原文。
 */
function ruleKind(text: string): ImportKind {
  const t = String(text ?? '');
  if (/(不能|不可以|必须|不许|禁止|底线|禁忌|规则|只能|绝对不要)/.test(t)) return 'constraint';
  if (/(答应|承诺|约好|说好|保证|欠你|欠着|回头带你去)/.test(t)) return 'commitment';
  if (/(喜欢|不喜欢|讨厌|爱吃|不吃|口味|习惯|最爱|受不了|闻到.*难受)/.test(t)) return 'preference';
  if (/(妈妈|爸爸|奶奶|爷爷|哥哥|姐姐|弟弟|妹妹|老婆|老公|对象|朋友|同事|老师|称呼)/.test(t)) return 'relationship';
  if (/(怕|害怕|担心|难过|开心|生气|焦虑|尴尬|印象|觉得|感觉|后悔|委屈)/.test(t)) return 'perception';
  if (/(\d{4}\s*[-/年.]\s*\d{1,2}|昨天|今天|上次|那天|小时候|去过|出差|住院|掉进|吃了|发生|后来)/.test(t)) return 'event';
  return 'fact';
}

function ruleEmotion(text: string): string | undefined {
  const t = String(text ?? '');
  if (/(难过|哭|伤心|委屈)/.test(t)) return '难过';
  if (/(开心|高兴|快乐|笑)/.test(t)) return '开心';
  if (/(生气|愤怒|烦|恼火)/.test(t)) return '生气';
  if (/(怕|害怕|担心|焦虑|紧张)/.test(t)) return '焦虑';
  if (/(尴尬|不好意思)/.test(t)) return '尴尬';
  if (/(喜欢|爱|亲密|抱|亲)/.test(t)) return '亲密';
  return undefined;
}

function rulePerspective(text: string): ImportItem['perspective'] {
  const t = String(text ?? '').trim();
  if (/^(用户|对方|你)\s*[:：]/.test(t)) return 'user';
  if (/^(他|她|第三方)\s*[:：]/.test(t)) return 'other';
  return 'self';
}

/**
 * 规则提炼兜底：模型不可用时的最后一道网。
 * 只做「挑出原文里的短句」，绝不改写、不补全、不编场景；宁可少，也不要假记忆。
 */
function ruleExtract(text: string): { facts: string[]; scenes: string[] } {
  const lines = String(text ?? '')
    .split(/\r?\n|[。！？!?]/)
    .map((s) => s.replace(/\s+/g, ' ').trim());
  const facts: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (l.length < 6 || l.length > 60) continue;
    if (/^https?:\/\//i.test(l)) continue;
    if (/^[\d\s\-:./]+$/.test(l)) continue;
    if (/^(用户|我|assistant|user)\s*[:：]\s*$/.test(l)) continue;
    const key = l.slice(0, 24);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(l.slice(0, 40));
    if (facts.length >= 12) break;
  }
  // 一句摘要只由抽到的事实拼成（不是模型叙事），并且明确标出来源是规则
  const scenes = facts.length >= 2 ? [facts.slice(0, 3).join('；').slice(0, 100)] : [];
  return { facts, scenes };
}

export async function importMemory(engine: {
  store: {
    memoryRoot: string;
    addMemory: (m: Record<string, unknown>) => Promise<{ id: string }>;
    audit: (e: Record<string, unknown>) => Promise<void>;
  };
  settings: { load(): Promise<{ values: Record<string, unknown> }> };
}, input: ImportInput): Promise<ImportResult> {
  const text = flattenImport(String(input.text ?? '')).trim();
  const mode = input.mode === 'branch' ? 'branch' : 'brain';
  const card = input.personaCard && String(input.personaCard.name ?? '').trim() ? input.personaCard : null;
  const warnings: string[] = [];
  const stored = '';
  if (text.length < 20) return { ok: false, stored, facts: 0, scenes: 0, items: [], byKind: {}, summary: '', mode, source: 'rules', warnings, error: 'text_too_short' };

  const slug = String(input.name ?? 'branch').replace(/[^\w.-]+/g, '_').slice(0, 20) || 'branch';
  const branchId = `${slug}-${Date.now().toString(36)}`;
  const useBranch = mode === 'branch' || Boolean(card);
  const scopeId = useBranch ? `branch:${branchId}` : (String((engine as { branchScope?: string }).branchScope ?? '') || 'main');
  const dir = join(engine.store.memoryRoot, 'archive', 'imports');
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = String(input.name ?? 'import').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 40) || 'import';
  const file = join(dir, `${stamp}-${safeName}.txt`);
  await writeFile(file, text, 'utf8');

  // 提炼：优先主模型（2 路并发，别一次把 16G 显存压满）；模型不可用/输出不合法时退回规则提炼。
  // 2026-11-28：长文本只取前 6 块、每块 20 秒超时，本地主模型经常没分完就被判失败。
  // 现在按「记忆迁移」的标准做：分类型、分视角、保留可确定的时间/情绪，且给模型足够的出字时间。
  let items: ImportItem[] = [];
  let scenes: string[] = [];
  let summary = '';
  let persona: ImportResult['persona'];
  let source: 'model' | 'rules' = 'rules';
  try {
    const { chat } = await import('./provider.ts');
    const v = (await engine.settings.load()).values;
    const { activeProvider } = await import('./settings.ts');
    const active = activeProvider(v);
    const parts = chunks(text, 1200);
    const maxChunks = 12;
    const covered = 1200 * maxChunks;
    if (text.length > covered) {
      warnings.push(`truncated: 只提炼了前 ${covered} 字（全文 ${text.length} 字，原文已完整存到 ${file}）`);
    }
    const itemMap = new Map<string, ImportItem>();
    const sceneSet = new Set<string>();
    const parseEventTime = (raw: unknown): number | null => {
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
      const s = String(raw ?? '').trim();
      if (!s) return null;
      // 只认原文里能落到具体日期的写法；相对时间（“昨天/上周”）没有锚点，不猜。
      const m = /(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/.exec(s);
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return Number.isFinite(d.getTime()) ? d.getTime() : null;
    };
    const askOne = async (part: string) => {
      try {
        const r = await chat(
          [
            {
              role: 'system',
              content:
                '你是记忆迁移整理器。把输入文本拆成可独立检索的记忆条目，并分类；只输出 JSON，不要解释、不要 markdown。\n' +
                'kind 只能是：fact（客观事实/身份/地点/数量/经过）、preference（喜欢/讨厌/习惯/口味）、constraint（不能/必须/禁忌/边界/规则）、commitment（答应/承诺/约定/欠着的事）、relationship（称呼/关系/互动模式/对某人的态度）、event（发生过的具体事件）、perception（角色自己的主观感受/印象/判断）。\n' +
                'perspective：self=这个角色自己；user=对话对方；other=第三方。用户说的话不要写成角色的自传。\n' +
                '规则：1) 只提取原文明确出现的内容，不补全、不推测；2) text≤60字，保留关键的人/地点/时间/数量，去掉语气词；3) 同一件事合并，每块最多16条，重要的优先；4) 用户/对方明确说过的状态、计划、事件也要单独成条（perspective=user），不能只写角色的感受；同一句里事实/事件与情绪要分开保留，不要用感受替代事实；5) 覆盖每个说话人的关键信息，不能只挑角色自己的；6) event_time 只在原文有明确日期（含年份）时填 YYYY-MM-DD，只有“下个月/上次/那天”等相对时间就留空；7) emotion 只在原文明显时填一个词（开心/难过/生气/焦虑/亲密/尴尬/平静），否则空；8) summary≤80字，summary 不能替代 items；persona 可选。\n' +
                '输出：{"items":[{"kind":"fact","text":"...","perspective":"self","event_time":"","emotion":"","confidence":0.8}],"summary":"","scenes":[],"persona":null}',
            },
            { role: 'user', content: part },
          ],
          // 本地 27B 约 7–8 tok/s：20 秒根本写不完一条分类 JSON。导入是一次性迁移，给它 120 秒。
          { ...active, timeoutMs: 120_000, maxTokens: 700 } as never,
          { temperature: 0.2 },
        );
        if (r.offline) return null;
        const raw = String(r.text ?? '').replace(/```(?:json)?/gi, '').trim();
        const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as {
          items?: Array<{ kind?: string; text?: string; perspective?: string; event_time?: unknown; emotion?: string; confidence?: number }>;
          facts?: string[];
          scenes?: string[];
          summary?: string;
          persona?: { name?: string; oneLiner?: string; traits?: string[]; speech?: string } | null;
        };
        return j;
      } catch {
        return null;
      }
    };
    const pick = parts.slice(0, maxChunks);
    let okAny = false;
    for (let i = 0; i < pick.length; i += 2) {
      const batch = await Promise.all(pick.slice(i, i + 2).map(askOne));
      for (const j of batch) {
        if (!j) continue;
        okAny = true;
        const pushItem = (it: ImportItem) => {
          const text0 = String(it.text ?? '').replace(/^(?:用户|我|assistant|user)\s*[:：]\s*/i, '').replace(/\s+/g, ' ').trim();
          if (text0.length < 2 || text0.length > 90 || text0.includes('\n')) return;
          const kind = (IMPORT_KINDS as string[]).includes(it.kind) ? it.kind : 'fact';
          // 文本自己带“用户：”时以文本为准，避免模型把对方的话标成 self。
          const prefixPerspective = /^(用户|对方)\s*[:：]/.test(String(it.text ?? '')) ? 'user' : (/^(他|她|第三方)\s*[:：]/.test(String(it.text ?? '')) ? 'other' : '');
          // 模型常把“角色怕黑（用户转述）”写成 perspective=user；但文本主语是“角色”，事实归属仍是 self。
          // 反过来“用户告知角色……”主语是用户，保持 user。这里只按明确主语纠正，不按“我”猜。
          const subjectPerspective = /^角色/.test(text0) ? 'self' : (/^(用户|对方)/.test(text0) ? 'user' : '');
          const perspective = subjectPerspective || prefixPerspective || (it.perspective === 'user' || it.perspective === 'other' ? it.perspective : 'self');
          const normalized: ImportItem = {
            kind: kind as ImportKind,
            text: text0.slice(0, 90),
            perspective,
            event_time: parseEventTime(it.event_time),
            emotion: String(it.emotion ?? '').trim().slice(0, 12) || undefined,
            confidence: Math.max(0, Math.min(1, Number(it.confidence ?? 0.75))),
          };
          const key = `${normalized.kind}|${normalized.perspective}|${normalized.text}`;
          if (!itemMap.has(key) && itemMap.size < 80) itemMap.set(key, normalized);
        };
        for (const it of j.items ?? []) {
          pushItem({
            kind: String(it?.kind ?? 'fact') as ImportKind,
            text: String(it?.text ?? ''),
            perspective: it?.perspective as ImportItem['perspective'],
            event_time: it?.event_time as number | null,
            emotion: String(it?.emotion ?? ''),
            confidence: Number(it?.confidence ?? 0.75),
          });
        }
        // 兼容旧格式：模型仍可能只给 facts/scenes。
        for (const f of j.facts ?? []) pushItem({ kind: 'fact', text: String(f ?? ''), perspective: 'self' });
        for (const sc of j.scenes ?? []) {
          const t = String(sc ?? '').trim();
          if (t && t.length >= 2) sceneSet.add(t.slice(0, 120));
        }
        if (String(j.summary ?? '').trim() && !summary) summary = String(j.summary).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (j.persona && !persona) {
          persona = {
            name: String(j.persona.name ?? '').slice(0, 24),
            oneLiner: String(j.persona.oneLiner ?? '').slice(0, 40),
            traits: (j.persona.traits ?? []).map(String).slice(0, 5),
            speech: String(j.persona.speech ?? '').slice(0, 120),
          };
        }
      }
    }
    if (okAny) source = 'model';
    items = [...itemMap.values()].slice(0, 60);
    scenes = [...sceneSet].slice(0, 8);
  } catch (e) {
    warnings.push('model_extract_failed: ' + (e instanceof Error ? e.message.slice(0, 80) : 'error'));
  }
  // 规则兜底（注释承诺过的、之前缺失的那一步）：模型不可用/全部超时/输出不合法时，
  // 直接从原文里抽短句当事实，宁可少而准，也不要让整单导入失败。
  if (!items.length && !scenes.length) {
    const r = ruleExtract(text);
    if (r.facts.length || r.scenes.length) {
      items = r.facts.map((t) => {
        const text0 = String(t ?? '').replace(/^(?:用户|我|assistant|user)\s*[:：]\s*/i, '').replace(/\s+/g, ' ').trim();
        return {
          kind: ruleKind(text0),
          text: text0,
          perspective: rulePerspective(t),
          event_time: null,
          emotion: ruleEmotion(text0),
          confidence: 0.55,
        };
      }).filter((it) => it.text.length >= 2 && it.text.length <= 60);
      scenes = r.scenes;
      source = 'rules';
      if (!warnings.some((w) => w.startsWith('model_extract_failed'))) {
        warnings.push('model_unavailable_fallback_rules');
      }
    }
  }
  // 防污染：模型没有给出合法 JSON（或空结果）就拒绝入库，绝不把原文/废话塞进 L1
  const byKind: Record<string, number> = {};
  for (const it of items) byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;
  if (!items.length && !scenes.length) {
    return {
      ok: false,
      stored: file,
      facts: 0,
      scenes: 0,
      items: [],
      byKind,
      summary,
      mode,
      source,
      warnings,
      error: 'extract_invalid',
    };
  }
  // 独立分支 / 人格卡：先建人格（可选），再绑定专属 scope；之后它只看得见自己的记忆 + 全局事实
  let branchPersonaId = '';
  if (useBranch) {
    try {
      const { createUserPreset, applyPreset } = await import('./persona-presets.ts');
      const restoreTo = card ? '' : String(await (engine as unknown as { store: { currentPersona(): Promise<string> } }).store.currentPersona()).trim();
      const pname = String(card?.name ?? persona?.name ?? input.name ?? '分支记忆').replace(/\.(txt|md|json)$/i, '').slice(0, 24) || '分支记忆';
      const pid = await createUserPreset(engine as never, {
        name: pname,
        identity: String(card?.identity ?? persona?.oneLiner ?? ('来自「' + pname + '」的一段独立记忆')).slice(0, 300),
        personality: String(card?.personality ?? (persona?.traits ?? []).join('、') ?? '').slice(0, 200) || '安静、念旧、说话直接',
        speech: String(card?.speech ?? persona?.speech ?? '').slice(0, 300),
        traits: card?.traits,
        interests: card?.interests,
      });
      if (pid.ok && pid.id) {
        branchPersonaId = pid.id;
        const cur = (await engine.settings.load()).values;
        const bindings = (cur['persona.bindings'] && typeof cur['persona.bindings'] === 'object' ? cur['persona.bindings'] : {}) as Record<string, Record<string, unknown>>;
        bindings[branchPersonaId] = { ...(bindings[branchPersonaId] ?? {}), memoryBind: true, scopeId };
        await engine.settings.patch({ 'persona.bindings': bindings } as never).catch(() => undefined);
        if (restoreTo) await applyPreset(engine as never, restoreTo).catch(() => undefined);
      } else {
        warnings.push('persona_card_failed: ' + String(pid.error ?? 'unknown'));
      }
    } catch (e) {
      warnings.push('persona_card_failed: ' + (e instanceof Error ? e.message.slice(0, 80) : 'error'));
    }
  }

  // 写入记忆：每条按分类落 kind，按视角加前缀，避免“对方说过的话”被冒认成角色自己的经历。
  // 公开检索仍然走 owner_only；独立人格/分支由 scopeId + persona_id 隔离。
  let nItems = 0;
  const kindWeight: Record<string, number> = {
    constraint: 0.8,
    commitment: 0.75,
    relationship: 0.68,
    preference: 0.64,
    fact: 0.62,
    event: 0.58,
    perception: 0.5,
  };
  const kindLoad: Record<string, number> = {
    constraint: 0.7,
    commitment: 0.65,
    relationship: 0.6,
    preference: 0.55,
    fact: 0.5,
    event: 0.45,
    perception: 0.4,
  };
  for (const it of items) {
    try {
      const prefix = it.perspective === 'user' ? '[对方] ' : it.perspective === 'other' ? '[第三方] ' : '';
      const finalText = `${prefix}${it.text}`.slice(0, 120);
      await engine.store.addMemory({
        text: finalText,
        kind: it.kind,
        layer: it.kind === 'event' ? 'L2' : 'L1',
        scope_type: 'owner',
        scope_id: scopeId,
        subject_id: 'owner',
        subject_name: null,
        visibility: 'owner_only',
        mention_time: Date.now(),
        event_time: it.event_time ?? null,
        valid_range: null,
        w0: kindWeight[it.kind] ?? 0.6,
        load_bearing: kindLoad[it.kind] ?? 0.5,
        flash: false,
        emotion: it.emotion || '平静',
        location: false,
        evidence_count: 1,
        recall_count: 0,
        derived: true,
        origin: mode === 'branch' ? 'import_branch' : 'import',
        source_refs: [`file://${file}`],
        persona_id: branchPersonaId || null,
        // 仅供追溯/展示：这条是角色自己的事，还是对方说过/第三方的事
        import_perspective: it.perspective ?? 'self',
        import_confidence: it.confidence ?? 0.75,
      });
      nItems++;
    } catch {
      /* 单条失败不影响其它 */
    }
  }
  const summaries = scenes.length ? scenes : (summary ? [summary] : []);
  for (const s of summaries) {
    try {
      await engine.store.addMemory({
        text: `[导入摘要] ${s}`,
        kind: 'event',
        layer: 'L2',
        scope_type: 'owner',
        scope_id: scopeId,
        subject_id: 'owner',
        subject_name: null,
        visibility: 'owner_only',
        mention_time: Date.now(),
        event_time: null,
        valid_range: null,
        w0: 0.5,
        load_bearing: 0.4,
        flash: false,
        emotion: '平静',
        location: false,
        evidence_count: 1,
        recall_count: 0,
        derived: true,
        origin: mode === 'branch' ? 'import_branch' : 'import',
        source_refs: [`file://${file}`],
        persona_id: branchPersonaId || null,
      });
    } catch {
      /* ignore */
    }
  }

  await engine.store.audit({
    at: Date.now(),
    type: 'config',
    scope: 'memory',
    detail: { action: 'import', bytes: text.length, mode, facts: nItems, scenes: summaries.length, byKind, source, persona: Boolean(persona), file },
  });
  return { ok: true, stored: file, facts: nItems, scenes: summaries.length, items, byKind, summary, persona, mode, source, warnings, ...(useBranch ? { branch: { personaId: branchPersonaId, scopeId, name: String(card?.name ?? persona?.name ?? input.name ?? '分支记忆') } } : {}) };
}
