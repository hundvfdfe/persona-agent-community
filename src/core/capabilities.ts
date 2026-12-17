/**
 * 能力清单 + 能力缺口（她会「知道自己不会什么」，并把这个缺口说给人听）。
 *
 * 为什么要有这一层：在线模型能动性高的一半原因是它知道自己的工具边界，
 * 撞墙时会说「我需要 X」。本地模型不会主动说，除非把边界写给它看。
 *
 * 原则：
 *  - 只登记**能通过配置解决**的能力（缺开关/缺路径/缺模型），不登记「需要装什么破解」。
 *  - 缺口只写成请求，永不自动安装：安装权在主人手里（这也是开源分发最安全的分界）。
 *  - 纯逻辑，不碰 Engine：探测由 pipeline 收集状态位后传进来。
 */

export interface CapabilityBit {
  /** 能力 key，如 voice / comfy / platform1 / platform2 / search / music */
  key: string;
  label: string;
  ok: boolean;
  /** 卡在哪（人话） */
  blocked?: string;
  /** 怎么解（设置路径，指向控制台里的真实位置） */
  fix?: string;
  /** 这类缺口值不值得提给主人（true=值得，比如语音；false=纯内部） */
  worthAsking?: boolean;
}

export interface CapabilityRequest {
  id: string;
  at: number;
  /** 关联目标 id（可能为空：随手撞墙） */
  goalId: string;
  /** 想要什么能力 */
  need: string;
  /** 卡在哪 */
  blocked: string;
  /** 她自己怎么说的（一句话，≤60 字） */
  why: string;
  status: 'pending' | 'done' | 'dismissed';
  note?: string;
}

const MAX_PENDING = 5;

/** 从设置值 + 运行时状态位推出能力表。没有状态位的能力按「配置齐了就算能用」判。 */
export function probeCapabilities(v: Record<string, unknown>, bits: Record<string, boolean | undefined> = {}): CapabilityBit[] {
  const b = (x: unknown) => x === true || x === 'true' || x === 1 || x === '1';
  const s = (x: unknown) => String(x ?? '').trim();
  // ComfyUI 空闲会被回收：只要它启用、装了路径、又允许自动拉起，就算“有”，不按当前端口是否监听判。
  const comfyConfigured = v['comfy.enabled'] !== false && Boolean(
    s(v['comfy.url']) || s(v['comfy.baseUrl']) || s(v['comfy.dir']) || s(v['services.comfyExe']),
  );
  const comfyUp = bits.comfyUp ?? (comfyConfigured && v['comfy.autoStart'] !== false);
  // 语音后端可能是 GPT-SoVITS（voice.endpoint）或 ChatTTS/CosyVoice/Qwen3-TTS（backend 自动起本地服务）。
  // 只看旧的 voice.ttsBaseUrl 会误判：ChatTTS 明明能合成，却被当成“做不到”，于是她反复提“装语音模块”。
  const ttsUp = bits.ttsUp ?? Boolean(
    s(v['voice.endpoint']) || s(v['voice.ttsBaseUrl']) || s(v['voice.selectedVoice']) || s(v['voice.backend']),
  );
  const items: CapabilityBit[] = [
    {
      key: 'voice',
      label: '发语音消息',
      ok: b(v['voice.enabled']) && ttsUp,
      blocked: !b(v['voice.enabled'])
        ? '语音输出总开关没开'
        // 不写死「9880 没监听」：本机 9880 常常是开着的，真正缺的是没填地址。
        : (s(v['voice.endpoint']) || s(v['voice.ttsBaseUrl']) ? 'TTS 地址连不上（服务没启动或端口不对）' : '没填 TTS 服务地址（本机 9880 有服务就填 http://127.0.0.1:9880）'),
      fix: '设置 → 语音输出：打开总开关，选一个音色；TTS 服务用设置页的「启动」按钮',
      worthAsking: true,
    },
    {
      key: 'music',
      label: '唱歌',
      ok: comfyUp && b(v['song.enabled'] ?? true),
      blocked: 'ComfyUI 没起来，或 ACE-Step 模型没装',
      fix: '设置 → 唱歌：填 ComfyUI 安装目录；模型放 ComfyUI-Shared\\models',
      worthAsking: true,
    },
    {
      key: 'image',
      label: '自己画图',
      ok: comfyUp || bits.sdUp === true,
      blocked: '没有可用的出图后端',
      fix: '设置 → 连接 → ComfyUI 或 Stable Diffusion 地址',
      worthAsking: false,
    },
    {
      key: 'video',
      label: '生成视频',
      ok: comfyUp && (bits.videoModel ?? Boolean(v['comfy.allowVideo'] ?? true)),
      blocked: 'ComfyUI 在，但没有 i2v/video 模型',
      fix: '把视频模型放进 ComfyUI 的 diffusion_models，或关掉「自动生成视频」',
      worthAsking: false,
    },
    {
      key: 'publish',
      label: '把内容发到自己的外部账号',
      ok: bits.connectorOk === true,
      blocked: '还没有接入外部连接器（默认只把成品写到 outbox/ 让你手动发）',
      fix: '在 connectors/ 下放一个连接器，或用「命令模板连接器」填一条你自己本机的命令，再跑一次 doctor',
      worthAsking: false,
    },
    {
      key: 'search',
      label: '上网查东西',
      ok: b(v['net.enabled']),
      blocked: '联网开关是关的',
      fix: '设置 → 后台：打开「联网」',
      worthAsking: false,
    },
    {
      key: 'memory',
      label: '检索自己的记忆',
      ok: b(v['memory.embedding.enabled'] ?? true) || b(v['memory.embedding.llmFallback'] ?? true),
      blocked: '向量端点和主模型兼任都关了，只剩关键词',
      fix: '设置 → 记忆：打开「语义检索」',
      worthAsking: false,
    },
  ];
  return items;
}

/** 能力的中文别名：她说「语音模块」也要能对上「发语音消息」 */
const CAP_ALIAS: Record<string, string[]> = {
  voice: ['语音', '声音', '说话', '嗓子', '开口'],
  music: ['唱歌', '唱一首', '歌'],
  image: ['画图', '画画', '出图', '图片'],
  video: ['视频', '动态画面'],
  platform1: ['平台1'],
  platform2: ['平台2'],
  search: ['上网', '联网', '查资料', '搜索'],
  memory: ['记忆', '想起'],
};

/** 把目标池里的 fix 类目标对上「卡住的能力」，生成待批请求（去重、限流） */
export function gapsFromGoals(
  goals: Array<{ id: string; text: string; kind: string; next: string; status: string }>,
  caps: CapabilityBit[],
  existing: CapabilityRequest[],
  now: number,
): CapabilityRequest[] {
  const pending = (Array.isArray(existing) ? existing : []).filter((r) => r.status === 'pending');
  const out: CapabilityRequest[] = [];
  const taken = new Set(pending.map((r) => `${r.need}`.slice(0, 20)));
  for (const g of Array.isArray(goals) ? goals : []) {
    if (g.status !== 'open' && g.status !== 'doing') continue;
    // fix/social 是明确「做不到」；want 只有在下一步明确是「装/接/开/配置/用上」时才算能力申请，
    // 避免把「想去看那部片子」这种普通兴趣误报成安装请求。
    const fixish = g.kind === 'fix' || g.kind === 'social' ||
      (g.kind === 'want' && /(装|安装|接上|接通|开启|配置|用上|插件|模型|工具|功能)/.test(`${g.text} ${g.next}`));
    if (!fixish) continue;
    // 只在目标里出现「这个能力的中文名/别名」时才对上，避免瞎匹配
    const hit = caps.find((c) => !c.ok && c.worthAsking && (
      g.text.includes(c.label) || g.next.includes(c.label) || g.text.includes(c.key) ||
      (CAP_ALIAS[c.key] ?? []).some((w) => g.text.includes(w) || g.next.includes(w))
    ));
    if (!hit) continue;
    if (taken.has(hit.label.slice(0, 20))) continue;
    if (pending.length + out.length >= MAX_PENDING) break;
    taken.add(hit.label.slice(0, 20));
    out.push({
      id: `c-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: now,
      goalId: g.id,
      need: hit.label,
      blocked: String(hit.blocked ?? ''),
      why: String(g.text).slice(0, 60),
      status: 'pending',
    });
  }
  return out;
}

/** 这个目标是不是在要一项「现在已经能用」的能力（按能力名/别名匹配） */
export function goalSatisfiedByCap(text: string, caps: CapabilityBit[]): CapabilityBit | null {
  const t = String(text ?? '');
  if (!t) return null;
  for (const c of Array.isArray(caps) ? caps : []) {
    if (!c.ok) continue;
    const words = [c.label, c.key, ...(CAP_ALIAS[c.key] ?? [])].filter(Boolean);
    // 至少命中一个 2 字以上的词；「语音模块」「装个语音」都能对上 voice
    if (words.some((w) => String(w).length >= 2 && t.includes(String(w)))) return c;
  }
  return null;
}

/** 自省时把「已经能做到」的旧目标收口，别让同一句“想装语音”挂十几天反复说 */
export function closeSatisfiedGoals<T extends { text?: string; kind?: string; status?: string; note?: string; touchedAt?: number }>(
  goals: T[],
  caps: CapabilityBit[],
  now: number,
): { goals: T[]; closed: number } {
  let closed = 0;
  const out = (Array.isArray(goals) ? goals : []).map((g) => {
    if (g.status !== 'doing' && g.status !== 'open') return g;
    if (g.kind !== 'fix' && g.kind !== 'want') return g;
    const hit = goalSatisfiedByCap(String(g.text ?? ''), caps);
    if (!hit) return g;
    closed += 1;
    return { ...g, status: 'done', touchedAt: now, note: `已经能做了：${hit.label}（${new Date(now).toLocaleDateString('sv-SE')} 自动核对）` };
  });
  return { goals: out, closed };
}

/** 能力已经可用时，把旧的待批请求标成 done，控制台不再挂着“等人装” */
export function resolveSatisfiedRequests<T extends { need?: string; status?: string; note?: string }>(reqs: T[], caps: CapabilityBit[]): { reqs: T[]; resolved: number } {
  let resolved = 0;
  const out = (Array.isArray(reqs) ? reqs : []).map((r) => {
    if (r.status !== 'pending') return r;
    const hit = goalSatisfiedByCap(String(r.need ?? ''), caps);
    if (!hit) return r;
    resolved += 1;
    return { ...r, status: 'done', note: `能力已可用：${hit.label}` };
  });
  return { reqs: out, resolved };
}

/** 给对话注入的一句「我有什么」：只列真能用的，防止她把已经会的说成“想装” */
export function capabilityInventory(caps: CapabilityBit[]): string {
  const ok = (Array.isArray(caps) ? caps : []).filter((c) => c.ok).map((c) => c.label);
  if (!ok.length) return '';
  return `你现在真能做：${ok.join('、')}。这些是你已经有的能力，不要把它们说成“还没装”；想用就直接用。`;
}

/** 给对话注入的一句能力自述：只提值得开口的缺口 */
export function capabilityBrief(caps: CapabilityBit[]): string {
  const miss = (Array.isArray(caps) ? caps : []).filter((c) => !c.ok && c.worthAsking).map((c) => c.label);
  if (!miss.length) return '';
  return `你现在还做不到：${miss.join('、')}。想让人帮忙时可以直接说，不要假装能做。`;
}
