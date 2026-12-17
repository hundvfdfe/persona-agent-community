/**
 * ReAct 工具调用：模型先决定调用工具，执行结果回填，再给最终回答。
 * 工具全部复用现有闸：隐私（contentguard/pii 在具体实现里）、平台开关（platformEnabled）、
 * 安全（draw 走 ComfyUI 的内容审核），发送只允许发给创建者，避免被诱导群发。
 */
import type { Engine } from './pipeline.ts';
import { chatWithTools, type ChatMessage, type ProviderConfig } from './provider.ts';

export interface ReactToolLog {
  step: number;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: string;
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'recall',
      description: '从长期记忆里检索与当前话题相关的条目（只读）。',
      parameters: { type: 'object', properties: { query: { type: 'string', description: '检索关键词/问题' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember',
      description: '把用户明确要求记住的一件事写进长期记忆（不要用来记录寒暄）。',
      parameters: { type: 'object', properties: { text: { type: 'string', description: '要记住的陈述，第三人称或原话均可' } }, required: ['text'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'agenda_add',
      description:
        '把创建者交代的时间约定记进日程本（独立于长期记忆，到点会主动提醒、过了就删）。' +
        '用于「明天早上5点叫我起床」「下周三下午2点面试」这类；寒暄、没有时间的话不要调用。' +
        'when 原话照抄时间说法（明天/后天/下周三/11月20号/下午三点…），不要自己换算成日期；解析不出来会安全失败，不会乱记。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '事情本身，如「叫我起床」「去面试」' },
          when: { type: 'string', description: '时间说法（原话），如「明天早上5点」「下周三」「11月20号」' },
        },
        required: ['text', 'when'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: '联网检索实时信息（天气/新闻/价格等）。返回标题、URL、摘要。',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'draw',
      description: '按描述生成一张图片，返回本地文件路径。',
      parameters: { type: 'object', properties: { prompt: { type: 'string', description: '画面描述（中文/英文均可）' } }, required: ['prompt'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_to',
      description: '把一条消息发给创建者（仅限创建者本人，不能发给陌生人）。',
      parameters: {
        type: 'object',
        properties: { platform: { type: 'string', enum: ['platform3', 'platform1', 'platform2'] }, text: { type: 'string' } },
        required: ['platform', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sing',
      description:
        '用 ACE-Step 唱一首歌（本地生成 mp3，约 30-120 秒）。只在她确实愿意唱、且创建者点名要听时调用；' +
        '歌词要自己写（4-8 句，贴合当前情绪与对话），不要抄用户原话；style 用英文风格词。',
      parameters: {
        type: 'object',
        properties: {
          lyrics: { type: 'string', description: '完整歌词，换行分隔，4-8 句' },
          title: { type: 'string', description: '歌名（短）' },
          style: { type: 'string', description: '曲风，如 Chinese pop ballad, soft female vocal, warm piano' },
          durationSec: { type: 'number', description: '时长秒数，默认 30，最多 60' },
        },
        required: ['lyrics'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'platform1_replay_unread',
      description: '重放平台1离线期间未读的陌生人私信，并逐条生成回复发送（需要 platform1.strangerReplyEnabled=true）。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'platform1_comments',
      description: '读取自己平台1视频下的最新评论（含 @ 提及）。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'platform1_reply_comment',
      description: '回复自己平台1视频下的某条评论。commentText 必须是 platform1_comments 返回的原文。',
      parameters: { type: 'object', properties: { commentText: { type: 'string' }, text: { type: 'string' } }, required: ['commentText', 'text'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'visual_click',
      description: '视觉兜底：截屏、让视觉模型找目标、鼠标点击。用于页面选择器失效时。',
      parameters: { type: 'object', properties: { target: { type: 'string' }, description: { type: 'string' } }, required: ['target'] },
    },
  },
] as const;

function parseArgs(s: string): Record<string, unknown> {
  try {
    const j = JSON.parse(String(s || '{}')) as unknown;
    return j && typeof j === 'object' ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function runReAct(
  engine: Engine,
  opts: {
    system: string;
    user: string;
    cfg: ProviderConfig;
    scope?: { type: string; id: string; subject?: string };
    maxSteps?: number;
    temperature?: number;
    timeoutMs?: number;
    tools?: Array<'recall' | 'remember' | 'agenda_add' | 'search_web' | 'draw' | 'send_to' | 'sing' | 'platform1_replay_unread' | 'platform1_comments' | 'platform1_reply_comment' | 'visual_click'>;
    chatFn?: typeof chatWithTools;
  },
): Promise<{ ok: boolean; text: string; steps: number; toolLogs: ReactToolLog[]; offline: boolean; error?: string }> {
  const maxSteps = Math.max(1, Math.min(4, Number(opts.maxSteps ?? 3)));
  const allow = new Set(opts.tools ?? ['recall', 'remember', 'search_web', 'draw', 'send_to']);
  const tools = TOOLS.filter((t) => allow.has(t.function.name as never));
  const call = opts.chatFn ?? chatWithTools;
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: opts.system },
    { role: 'user', content: opts.user },
  ];
  const logs: ReactToolLog[] = [];
  let offline = false;
  for (let step = 1; step <= maxSteps; step++) {
    const r = await call(messages as unknown as ChatMessage[], opts.cfg, {
      tools,
      temperature: opts.temperature ?? 0.6,
      timeoutMs: opts.timeoutMs,
      fallbackName: '她',
      priority: 0,
    });
    offline = r.offline;
    if (r.offline && !r.text) return { ok: false, text: '', steps: step, toolLogs: logs, offline: true, error: r.error };
    if (!r.toolCalls.length) {
      return { ok: true, text: r.text, steps: step, toolLogs: logs, offline };
    }
    messages.push({ role: 'assistant', content: r.text || null, tool_calls: r.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } })) });
    for (const tc of r.toolCalls) {
      const args = parseArgs(tc.args);
      let out: { ok: boolean; result: string };
      try {
        out = await execTool(engine, tc.name, args, opts.scope);
      } catch (e) {
        out = { ok: false, result: 'tool_error: ' + (e instanceof Error ? e.message : String(e)) };
      }
      logs.push({ step, name: tc.name, args, ok: out.ok, result: out.result.slice(0, 500) });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: out.result.slice(0, 4000) });
    }
  }
  return { ok: false, text: '', steps: maxSteps, toolLogs: logs, offline, error: 'max_steps_without_answer' };
}

async function execTool(
  engine: Engine,
  name: string,
  args: Record<string, unknown>,
  scope?: { type: string; id: string; subject?: string },
): Promise<{ ok: boolean; result: string }> {
  if (name === 'recall') {
    const q = String(args.query ?? '').trim();
    if (!q) return { ok: false, result: 'empty_query' };
    const items = engine.store
      .memoryCandidatesForTurn(q, {
        scopeType: (scope?.type ?? 'owner') as never,
        scopeId: scope?.id ?? 'main',
        subject: scope?.subject as never,
      })
      .slice(0, 6)
      .map((m) => ({ id: m.id, text: String(m.text).slice(0, 160), at: m.mention_time, scope: `${m.scope_type}:${m.scope_id}` }));
    return { ok: true, result: JSON.stringify(items) };
  }
  if (name === 'remember') {
    const text = String(args.text ?? '').trim().slice(0, 500);
    if (text.length < 2) return { ok: false, result: 'text_too_short' };
    const item = await engine.store.addMemory({
      text,
      kind: 'fact' as never,
      scope_type: (scope?.type ?? 'owner') as never,
      scope_id: scope?.id ?? 'main',
      visibility: 'owner_only' as never,
      subject_id: scope?.subject ?? 'owner',
      source_refs: ['react#' + Date.now()],
      mention_time: Date.now(),
      event_time: null,
      valid_range: null,
      w0: 5,
      load_bearing: 1,
      flash: false,
      emotion: { valence: 'neu', arousal: 0.3, label: '平静', source: 'rule' } as never,
      location: false,
    } as never);
    return { ok: true, result: JSON.stringify({ ok: true, id: String((item as { id?: string })?.id ?? '') }) };
  }
  if (name === 'agenda_add') {
    const text = String(args.text ?? '').trim().slice(0, 120);
    const when = String(args.when ?? '').trim().slice(0, 60);
    if (text.length < 1) return { ok: false, result: 'text_too_short' };
    const v = (await engine.settings.load()).values;
    if (v['agenda.enabled'] === false) return { ok: false, result: 'agenda_disabled' };
    const {
      parseAgendaTime,
      buildAgendaItem,
      addAgendaItem,
      loadAgendaItems,
      saveAgendaItems,
      agendaLogLine,
      AGENDA_MAX,
    } = await import('./agenda.ts');
    const now = Date.now();
    // 时间解析失败 / 已经过去 → 明确失败，让模型自己换一种说法或跟人确认，绝不瞎记一条
    const parsed = parseAgendaTime(when || text, now);
    if (!parsed) return { ok: false, result: 'time_not_parsed' };
    const item = buildAgendaItem(when ? `${when}${text}` : text, parsed, { now, source: 'tool' });
    if (!item) return { ok: false, result: 'time_in_past_or_empty' };
    const root = engine.store.memoryRoot;
    const res = addAgendaItem(loadAgendaItems(root), item, now, Number(v['agenda.max'] ?? AGENDA_MAX));
    if (!res.added) return { ok: false, result: res.reason === 'duplicate' ? 'already_recorded' : (res.reason ?? 'not_added') };
    try {
      saveAgendaItems(root, res.items);
      const { appendFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      appendFileSync(join(engine.store.runtimeDir, 'agenda-log.jsonl'), agendaLogLine('added_from_tool', item) + '\n', 'utf8');
    } catch (e) {
      return { ok: false, result: 'save_failed: ' + (e instanceof Error ? e.message : String(e)) };
    }
    return { ok: true, result: JSON.stringify({ ok: true, id: item.id, title: item.title, due: new Date(item.due).toISOString() }) };
  }
  if (name === 'search_web') {
    const q = String(args.query ?? '').trim();
    if (!q) return { ok: false, result: 'empty_query' };
    const v = (await engine.settings.load()).values;
    if (v['net.enabled'] === false) return { ok: false, result: 'net_disabled' };
    const { webAnswer, formatWebBlock } = await import('./web.ts');
    const a = await webAnswer(q, { limit: 5, fetchTop: true, baseUrl: String(v['net.searxngUrl'] ?? ''), apiKey: String(v['net.apiKey'] ?? '') });
    if (!a.ok) return { ok: false, result: a.error ?? 'search_failed' };
    return { ok: true, result: formatWebBlock(a) };
  }
  if (name === 'draw') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { ok: false, result: 'empty_prompt' };
    const { checkText } = await import('./contentguard.ts');
    const g = checkText(prompt, { scene: 'draw' });
    if (g.level === 'block') return { ok: false, result: 'blocked_by_safety' };
    const r = await engine.drawImage(prompt);
    return { ok: r.ok, result: r.ok ? JSON.stringify({ path: r.path }) : 'draw_failed: ' + (r.error ?? 'unknown') };
  }
  if (name === 'send_to') {
    const platform = String(args.platform ?? '');
    const text = String(args.text ?? '').trim().slice(0, 500);
    if (!['platform3', 'platform1', 'platform2'].includes(platform)) return { ok: false, result: 'platform_not_allowed' };
    if (!text) return { ok: false, result: 'empty_text' };
    if (!(await engine.platformEnabled(platform))) return { ok: false, result: 'platform_disabled' };
    const { loadCreatorSync } = (await import('./creator.ts')) as unknown as {
      loadCreatorSync?: (e: unknown) => Record<string, { uid?: string; name?: string } | undefined>;
    };
    const info = loadCreatorSync?.(engine) ?? {};
    const uid = String((info as Record<string, { uid?: string } | undefined>)[platform]?.uid ?? '');
    if (!uid) return { ok: false, result: 'creator_uid_missing' };
    const r = await engine.deliverText({ platform, chatId: uid, uid, nameHint: '', text });
    return { ok: r.ok, result: r.ok ? 'sent' : 'send_failed: ' + (r.error ?? '') };
  }
  if (name === 'sing') {
    const lyrics = String(args.lyrics ?? '').trim().slice(0, 800);
    if (lyrics.length < 8) return { ok: false, result: 'lyrics_too_short' };
    const { composeSong, sendSong } = await import('./song.ts');
    const eng = engine as unknown as { __singBusy?: boolean };
    // 唱歌要 100~140 秒（ACE-Step + SVC 换声），同步插在对话里会把整轮拖到上层超时（私信 16 秒就回完），
    // 结果就是「她说在唱，但永远收不到」。改成后台任务：本轮立刻回「在唱」，生成完直接发出去。
    if (eng.__singBusy) return { ok: true, result: JSON.stringify({ queued: false, note: '上一首还在生成，先不重复开' }) };
    eng.__singBusy = true;
    void (async () => {
      try {
        const r = await composeSong(engine, {
          lyrics,
          title: String(args.title ?? '给你唱一首').slice(0, 40),
          style: String(args.style ?? 'Chinese pop ballad, soft female vocal, warm piano').slice(0, 200),
          durationSec: Math.max(10, Math.min(60, Number(args.durationSec ?? 30))),
        });
        const sent = r.ok ? await sendSong(engine, r.file) : { ok: false, error: String(r.reason ?? 'unknown') };
        await engine.store
          .audit({
            at: Date.now(),
            type: 'idle',
            scope: 'express',
            detail: {
              action: 'sing_bg',
              ok: r.ok,
              ms: r.ms,
              file: r.ok ? r.file : undefined,
              sent: sent.ok,
              via: (sent as { via?: string }).via,
              error: r.ok ? (sent as { error?: string }).error : String(r.reason ?? 'unknown'),
            },
          })
          .catch(() => undefined);
      } catch (e) {
        await engine.store
          .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { action: 'sing_bg', ok: false, error: e instanceof Error ? e.message.slice(0, 120) : 'error' } })
          .catch(() => undefined);
      } finally {
        eng.__singBusy = false;
      }
    })();
    return { ok: true, result: JSON.stringify({ ok: true, queued: true, note: '已在后台唱，唱完会直接把音频发过去；先别承诺具体秒数' }) };
  }
  if (name === 'platform1_replay_unread') {
    const { replayPlatform1StrangerUnread } = await import('./platform1im.ts');
    const r = await replayPlatform1StrangerUnread(engine);
    return { ok: r.ok, result: JSON.stringify(r) };
  }
  if (name === 'platform1_comments') {
    const { listPlatform1Comments } = await import('./platform1web.ts');
    const r = await listPlatform1Comments(engine, { limit: 10 });
    return { ok: r.ok, result: JSON.stringify({ ok: r.ok, reason: r.reason, rows: r.rows }) };
  }
  if (name === 'platform1_reply_comment') {
    const payload = await import('./platform1web.ts');
    const r = await payload.replyPlatform1Comment(engine, { commentText: String(args.commentText ?? ''), text: String(args.text ?? '') });
    return { ok: r.ok, result: JSON.stringify(r) };
  }
  if (name === 'visual_click') {
    const { visualClick } = await import('./visual.ts');
    const r = await visualClick(engine, String(args.target ?? ''), String(args.description ?? ''));
    return { ok: r.ok, result: JSON.stringify(r) };
  }
  return { ok: false, result: 'unknown_tool' };
}

export { TOOLS };
