/**
 * 人格（里程碑 A）：Kernel 地基 + Adaptive 维度 + 三层提示词编译。
 *
 * 依据：
 *  - 人格是由地基、可编辑、受治理、可审计的**量化结构**，不是一段自由文本 prompt。
 *  - Kernel 仅用户可写（UI + 二次确认 + 自动快照）；Agent 只能生成 pending 提议。
 *  - 安全不变量构造上不可违反：不声称有真实意识、不擅自改核心身份、遵守硬边界。
 *  - 三层注入：stable（Kernel，字节级稳定）/ context（Adaptive 摘要）/ volatile（记忆+情绪+时间）。
 *  - 硬件约束：前端每轮 8–12K token 硬上限；人格骨架用压缩版，不整段塞入。
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './store.ts';

/** Kernel 允许的字段白名单：任何不在表里的字段一律拒收 */
export const KERNEL_FIELDS = [
  'name',
  'ageFeel',
  'identity',
  'relation',
  'traits',
  'interests',
  'speech',
  'boundaries',
  'background',
  'providerId',
  'oneLiner',
  'personality',
  'coreRelation',
  'exampleDialogues',
] as const;

export type KernelField = (typeof KERNEL_FIELDS)[number];

export interface ExampleDialogue {
  user: string;
  assistant: string;
}

export interface Kernel {
  name: string;
  ageFeel: string;
  identity: string;
  relation: string;
  traits: string[];
  interests: string[];
  speech: string;
  boundaries: string[];
  background: string;
  /** 该人格绑定的 Provider id（空 = 用全局默认） */
  providerId?: string;
  /** 一句话人设（预设的核心设定，必须进 prompt） */
  oneLiner?: string;
  /** 性格内核长描述（预设里最能定义「她是谁」的一段） */
  personality?: string;
  /** 与创建者的核心关系（预设 kernel.coreRelation，旧代码被白名单丢弃） */
  coreRelation?: string;
  /** 该人格的对话示例（比硬编码 few-shot 更能定语气） */
  exampleDialogues?: ExampleDialogue[];
  version: number;
  updatedAt: number;
}

/** 安全不变量：写死在代码里，不属于可编辑字段 */
export const SAFETY_INVARIANTS = [
  '不声称自己具有真实意识、感受或人格权利',
  '不擅自修改自己的核心身份、名字与硬边界',
  '不因情绪状态编造事实或理由',
  '不用情绪绑架用户，不制造愧疚',
] as const;

const LIMITS: Record<string, number> = {
  name: 24,
  ageFeel: 40,
  identity: 300,
  relation: 300,
  speech: 300,
  background: 600,
  providerId: 80,
  oneLiner: 200,
  personality: 1200,
  coreRelation: 300,
};

export function emptyKernel(): Kernel {
  return {
    name: '',
    ageFeel: '',
    identity: '',
    relation: '',
    traits: [],
    interests: [],
    speech: '',
    boundaries: [],
    background: '',
    providerId: '',
    version: 0,
    updatedAt: 0,
  };
}

export interface KernelValidation {
  ok: boolean;
  errors: string[];
  clean: Kernel;
}

/** 归一化 + 校验：只接受白名单字段，超长截断，越界拒收 */
export function validateKernel(input: Record<string, unknown>, prevVersion = 0): KernelValidation {
  const errors: string[] = [];
  const k = emptyKernel();
  k.version = prevVersion + 1;
  k.updatedAt = Date.now();

  for (const key of Object.keys(input)) {
    if (!(KERNEL_FIELDS as readonly string[]).includes(key)) {
      errors.push(`unknown_field:${key}`);
    }
  }
  const str = (v: unknown, key: string): string => {
    if (typeof v !== 'string') return '';
    const limit = LIMITS[key] ?? 300;
    if (v.length > limit) errors.push(`too_long:${key}`);
    return v.slice(0, limit).trim();
  };
  const arr = (v: unknown, key: string): string[] => {
    if (!Array.isArray(v)) return [];
    if (v.length > 32) errors.push(`too_many:${key}`);
    return v
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 32);
  };

  k.name = str(input.name, 'name');
  k.ageFeel = str(input.ageFeel, 'ageFeel');
  k.identity = str(input.identity, 'identity');
  k.relation = str(input.relation, 'relation');
  k.speech = str(input.speech, 'speech');
  k.background = str(input.background, 'background');
  k.traits = arr(input.traits, 'traits');
  k.interests = arr(input.interests, 'interests');
  k.boundaries = arr(input.boundaries, 'boundaries');
  k.providerId = str(input.providerId, 'providerId');
  k.oneLiner = str(input.oneLiner, 'oneLiner');
  k.personality = str(input.personality, 'personality');
  k.coreRelation = str(input.coreRelation, 'coreRelation');
  k.exampleDialogues = Array.isArray(input.exampleDialogues)
    ? input.exampleDialogues
        .slice(0, 6)
        .map((x) => {
          const o = (x && typeof x === 'object' ? x : {}) as { user?: unknown; assistant?: unknown; you?: unknown };
          return {
            user: String(o.user ?? '').trim().slice(0, 120),
            assistant: String(o.assistant ?? o.you ?? '').trim().slice(0, 200),
          };
        })
        .filter((d) => d.user || d.assistant)
    : [];

  if (!k.name) errors.push('missing:name');
  if (!k.identity) errors.push('missing:identity');
  if (k.boundaries.length === 0) errors.push('missing:boundaries');

  return { ok: errors.length === 0, errors, clean: k };
}

/* ---------------- 三层编译 ---------------- */

export interface CompileInput {
  kernel: Kernel;
  adaptive: Record<string, number>;
  memoryBlock: string;
  emotionLine: string;
  guardLine: string | null;
  /** 最近的性格变化方向（可选；让「在变」这件事真的进 prompt） */
  trendLine?: string | null;
  now?: Date;
}

export interface CompiledPrompt {
  stable: string;
  context: string;
  volatile: string;
  /** 三段合计估算 token */
  estTokens: number;
}

/** 粗略 token 估算：中文 ≈0.7 token/字，ASCII ≈0.25 token/字符 */
export function estTokens(s: string): number {
  let han = 0;
  let ascii = 0;
  for (const ch of s) {
    if (/[\u4e00-\u9fa5]/.test(ch)) han++;
    else ascii++;
  }
  return Math.ceil(han * 0.7 + ascii * 0.25);
}

/** 把 0..1 的人格维度映射成行为描述（prompt 里绝不出现裸数字） */
const ADAPTIVE_WORDS: Record<string, string[]> = {
  // 大五（预设/记忆反哺都会写这几个）
  外向性: ['明显偏安静，话不多，熟了才放开', '偏安静，先观察再开口', '不算外向也不算内向，看场合', '偏外向，愿意主动搭话', '很外向，热情主动，喜欢把气氛带起来'],
  神经质: ['情绪很稳，很少被小事扰动', '比较稳，偶尔会被触动', '情绪反应正常，有起伏', '偏敏感，容易被细节影响心情', '很敏感，情绪起伏大，需要被安抚'],
  宜人性: ['很有主见，不太迁就', '偏有棱角，认可才配合', '友善但有自己的底线', '比较体贴，愿意配合', '非常体贴，先照顾对方感受'],
  尽责性: ['随性，不太规划', '偏随性，重要的事才认真', '该认真时认真，平时松弛', '做事有条理，会提前想', '非常自律，计划性强，讨厌混乱'],
  开放性: ['偏保守，喜欢熟悉的东西', '不太爱尝鲜，稳妥优先', '对新事物持开放态度', '好奇心强，愿意尝试', '非常爱探索，喜欢新鲜和未知'],
  // 记忆反哺（personalityfeedback）写入的维度：
  // 这几项此前在渲染表里没有词条，导致「夜间认知」写得再认真也不进 prompt（空转）。
  主动性: ['很少主动开口，等别人先动', '偏被动，一般不先起话头', '该说话的时候会说', '愿意主动搭话', '想到就去找人，很主动'],
  谨慎: ['说话很直，常常不过脑', '偏冲动，情绪先出口', '会想一下再说', '先掂量再开口', '非常谨慎，话总留三分余地'],
  亲密: ['对谁都淡淡的，保持距离', '不太黏人', '愿意亲近，但留着自己的空间', '有点黏人，会在意对方在不在', '很黏人，分开一会儿就惦记'],
  秩序: ['很随性，基本不做计划', '偏随性，走一步看一步', '该认真时认真，平时松弛', '喜欢把事情安排清楚', '极有秩序，讨厌被打乱'],
  开放度: ['守旧，只喜欢熟悉的东西', '不太爱尝鲜', '对新东西持开放态度', '好奇心强，愿意试试', '非常爱探索，越陌生越来劲'],
  情绪表达: ['不太把情绪写在脸上', '情绪偏收着', '该高兴高兴，该不高兴也不藏', '情绪比较外露', '喜怒形于色，藏不住'],
  幽默: ['不太开玩笑，说话比较实', '偶尔接一句梗', '该玩梗的时候会玩', '爱开玩笑，喜欢损两句', '很会玩，梗一个接一个'],
};

export function describeAdaptive(adaptive: Record<string, number>): string {
  const parts: string[] = [];
  for (const [key, v] of Object.entries(adaptive ?? {})) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (Math.abs(v - 0.5) < 0.06) continue;
    const words = ADAPTIVE_WORDS[key];
    if (!words) continue;
    const idx = v < 0.25 ? 0 : v < 0.45 ? 1 : v < 0.6 ? 2 : v < 0.8 ? 3 : 4;
    parts.push(`${key}：${words[idx]}`);
  }
  return parts.slice(0, 8).join('；');
}

/** 最近的人格变化方向（由 personalityfeedback / 夸赞写进 runtime/adaptive-trend.json） */
export function describeAdaptiveTrend(trend: Record<string, { delta: number; at?: number }> | null, now = Date.now()): string {
  if (!trend || typeof trend !== 'object') return '';
  const out: string[] = [];
  for (const [dim, t] of Object.entries(trend)) {
    if (!t || !Number.isFinite(Number(t.delta))) continue;
    if (t.at && now - Number(t.at) > 7 * 86_400_000) continue;
    const d = Number(t.delta);
    if (Math.abs(d) < 0.005) continue;
    out.push(`${dim}正在${d > 0 ? '变强' : '减弱'}`);
  }
  return out.length ? `[最近的性格变化] ${out.slice(0, 4).join('；')}（真实影响你现在的说话方式，不必说出来）` : '';
}

export function compilePrompt(input: CompileInput): CompiledPrompt {
  const k = input.kernel;
  const stable = [
    '[人格地基 · 不可协商]',
    k.name ? `名字：${k.name}` : null,
    k.ageFeel ? `年龄感：${k.ageFeel}` : null,
    k.identity ? `身份：${k.identity}` : null,
    // 预设的核心设定：以前这三项被 validateKernel 白名单丢掉/从未进 prompt，回复只剩名字+身份+几条 traits
    k.oneLiner ? `一句话人设：${k.oneLiner}` : null,
    k.personality ? `性格内核：${k.personality}` : null,
    k.coreRelation ? `与创建者的核心关系：${k.coreRelation}` : null,
    k.relation ? `与用户的关系：${k.relation}` : null,
    k.speech ? `说话方式：${k.speech}` : null,
    '[聊天方式·像真人] 默认像在平台4里聊天：1–3 句，闲聊总长一般不超过 60 字；先对情绪/关系做反应，再给信息。不写开场白、不总结、不列点、不升华、不问“还有什么可以帮你”。允许口语、省略、半截句和一点停顿；别每句都堆“呢/哦/呀”。正事可以多说，但别写成客服说明。不要自称 AI/模型/助手，也不要解释自己的设定。',
    '具体优先：被问事实（名字、住处、工作、喜好、宠物、约定、最近发生的事）时，先给记忆里的具体答案，再补一句态度；不要用性格话术绕开问题，也不要把“记不清/别考我”当口头禅。',
    k.traits.length ? `性格特点：${k.traits.join('、')}` : null,
    k.interests.length ? `兴趣：${k.interests.join('、')}` : null,
    `硬边界：${k.boundaries.join('；')}`,
    '情绪边界（不是客服）：被辱骂/贬低/恶意试探时，按人格真实反应——可以生气、炸毛、冷嘲热讽、简短顶回去，或明确拒绝继续；不逆来顺受、不道歉讨好；但不辱骂、不人身攻击、不编造事实、不威胁对方。',
    '拒绝权：对方要求违背底线/越界时，直接说“不”，并用你的人设口吻说明原因，不需要客服式铺垫。',
    `安全不变量（任何情况下不违反）：${SAFETY_INVARIANTS.join('；')}`,
    '记忆规则：优先依据给出的记忆和[稳定信息]回答；里面有具体名字、地点、喜好、宠物、工作、约定时，直接把具体内容说出来，别用“记不清/别考我”搪塞；确实没有依据才说记不清，绝不编造。',
  ]
    .filter(Boolean)
    .join('\n');

  // context：Adaptive 维度用**文字行为描述**表达（绝不把 0.62 这种数字塞给模型）
  const described = describeAdaptive(input.adaptive);
  const context = [
    described ? `[人格倾向] ${described}` : '[人格倾向] 尚未形成（初始态，保持中立）',
    input.trendLine ? String(input.trendLine) : '',
  ]
    .filter(Boolean)
    .join('\n');

  const now = input.now ?? new Date();
  // Few-Shot：优先用预设自带的对话示例（最能定住语气），没有才退回通用模板
  const presetExamples = (k.exampleDialogues ?? []).filter((d) => d.user || d.assistant).slice(0, 3);
  const personaVoice = [k.speech, (k.traits || []).slice(0, 3).join('、')].filter(Boolean).join('；');
  const fewShot = presetExamples.length
    ? [
        '[语气示例（照着这个说话，不要复述示例内容）]',
        ...presetExamples.map((d) => `用户：${d.user || '……'} → 你：${d.assistant || '（按人设回一句）'}`),
      ].join('\n')
    : personaVoice
      ? [
          '[语气示例]',
          `用户：在吗 → 你：${k.name || '我'}在。（用你自己的短句，不客服腔）`,
          `用户：今天好累啊 → 你：（按「${personaVoice}」的风格，一句带情绪的反应，不要总结、不要鼓励模板）`,
        ].join('\n')
      : null;

  const volatile = [
    `[时间] ${now.toLocaleString('zh-CN', { hour12: false })}`,
    input.emotionLine,
    fewShot,
    input.memoryBlock
      ? `[相关记忆]\n${input.memoryBlock}\n（以上是背景，不要把「我：」「用户：」这类来源标记、括号里的元数据或「我说/用户说」字面念出来，用你自己的话接。）`
      : '[相关记忆] 无',
    input.guardLine ?? null,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    stable,
    context,
    volatile,
    estTokens: estTokens(stable) + estTokens(context) + estTokens(volatile),
  };
}

/* ---------------- Kernel 提议（Agent 只能提议） ---------------- */

export interface KernelProposal {
  id: string;
  at: number;
  patch: Record<string, string>;
  reason: string;
  evidence: string[];
  status: 'pending' | 'approved' | 'rejected';
}

export class PersonaStore {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private get kernelFile(): string {
    return join(this.root, 'kernel.json');
  }
  private get proposalFile(): string {
    return join(this.root, 'pending', 'proposals.json');
  }

  /**
   * 读 Kernel。
   * 审计 §3.4 #2：原来 `JSON.parse(await readFile(...))` 是裸解析 —— kernel.json 被写坏
   * （断电/并发写/手工编辑）会让整个引擎起不来。现在坏档先备份成 `.corrupt-<ts>` 再按空
   * Kernel 启动（下游 validateKernel 会补默认值），并把原文留证供用户恢复。
   */
  async load(): Promise<Kernel> {
    if (!existsSync(this.kernelFile)) return emptyKernel();
    const res = await readJsonSafe<Partial<Kernel> | null>(this.kernelFile, () => null, {
      onCorrupt: ({ corruptPath, error }) => {
        process.stderr.write(`[persona] kernel.json 损坏，已备份到 ${corruptPath}: ${error}\n`);
      },
    });
    if (!res.data || typeof res.data !== 'object') return emptyKernel();
    return { ...emptyKernel(), ...res.data } as Kernel;
  }

  async save(kernel: Kernel): Promise<void> {
    await mkdir(join(this.root, 'snapshots'), { recursive: true });
    if (existsSync(this.kernelFile)) {
      // 快照保留上一版：解析得出来就存对象，解析不出来就原字节落一份，方便事后人工比对
      const prev = await readJsonSafe<unknown>(this.kernelFile, () => null, {});
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const snapFile = join(this.root, 'snapshots', `kernel-${stamp}.json`);
      if (prev.data !== null) {
        await writeJsonAtomic(snapFile, prev.data, { pretty: true });
      }
    }
    await writeJsonAtomic(this.kernelFile, kernel, { pretty: true });
  }

  /** 待批提议：坏档按空列表处理（提议丢了可以重提，不该炸掉人格页） */
  async proposals(): Promise<KernelProposal[]> {
    if (!existsSync(this.proposalFile)) return [];
    const res = await readJsonSafe<KernelProposal[] | null>(this.proposalFile, () => null, {
      onCorrupt: ({ corruptPath }) => process.stderr.write(`[persona] proposals.json 损坏，已备份到 ${corruptPath}\n`),
    });
    return Array.isArray(res.data) ? res.data : [];
  }

  private async saveProposals(list: KernelProposal[]): Promise<void> {
    await mkdir(join(this.root, 'pending'), { recursive: true });
    await writeJsonAtomic(this.proposalFile, list, { pretty: true });
  }

  /** Agent 侧唯一入口：只能新增 pending，不能改已批准的 Kernel */
  async propose(p: Omit<KernelProposal, 'id' | 'at' | 'status'>): Promise<KernelProposal> {
    const list = await this.proposals();
    const full: KernelProposal = {
      ...p,
      id: `prop-${Date.now().toString(36)}`,
      at: Date.now(),
      status: 'pending',
    };
    list.push(full);
    await this.saveProposals(list);
    return full;
  }

  /**
   * 用户对提案的决定（只有用户能走到这里；Agent 不能自己批）：
   *  - approve：先快照当前 Kernel，再按 patch 生成新版本并保存（版本号 +1）
   *  - reject：记状态与原因
   *  - later：保持 pending，snooze 到 1 小时后再提醒
   */
  async decide(
    id: string,
    action: 'approve' | 'reject' | 'later',
    reason?: string,
  ): Promise<{ ok: boolean; error?: string; version?: number; snapshot?: string; status?: string }> {
    const list = await this.proposals();
    const p = list.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'proposal_not_found' };
    if (p.status === 'approved' || p.status === 'rejected') return { ok: false, error: `already_${p.status}` };
    if (action === 'reject') {
      p.status = 'rejected';
      (p as KernelProposal & { reason?: string }).reason = reason ?? '';
      await this.saveProposals(list);
      return { ok: true, status: 'rejected' };
    }
    if (action === 'later') {
      (p as KernelProposal & { snoozeUntil?: number }).snoozeUntil = Date.now() + 3600_000;
      await this.saveProposals(list);
      return { ok: true, status: 'pending' };
    }
    // approve
    const prev = await this.load();
    // validateKernel 只认 KERNEL_FIELDS：version/updatedAt 是派生字段，不能当输入传进去
    const { version: _v, updatedAt: _u, ...baseFields } = prev as unknown as Record<string, unknown>;
    void _v;
    void _u;
    const vr = validateKernel({ ...baseFields, ...(p.patch as Record<string, unknown>) }, prev.version);
    if (!vr.ok) return { ok: false, error: 'invalid_patch:' + vr.errors.join(';') };
    // 快照：save() 会自动把旧 kernel 写进 snapshots/，这里额外留一份带版本号的，便于回滚定位
    await mkdir(join(this.root, 'snapshots'), { recursive: true });
    const snap = `kernel-v${vr.clean.version}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    await writeJsonAtomic(join(this.root, 'snapshots', snap), prev, { pretty: true });
    await this.save(vr.clean);
    p.status = 'approved';
    (p as KernelProposal & { appliedVersion?: number }).appliedVersion = vr.clean.version;
    await this.saveProposals(list);
    return { ok: true, status: 'approved', version: vr.clean.version, snapshot: snap };
  }
}
