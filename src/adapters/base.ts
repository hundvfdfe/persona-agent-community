/**
 * 平台适配层（里程碑 A：接口 + 注册表；里程碑 C：平台3/平台4/平台1具体实现）
 *
 * 依据 Q5 / 打包要求：
 *  - 适配器是**可选**的：不装适配器时核心功能完整，不得成为硬依赖；
 *  - 适配器只做消息归一化与发送，不含人格、记忆、隐私闸；
 *  - 平台 SDK/协议库通过本适配层隔离，核心逻辑不直接依赖任何外部插件的内部实现；
 *  - 入站文本同样过隐私闸；他人 PII 一律阻断。
 *
 * 所以核心只认 InboundMessage / OutboundMessage 这两个结构，具体协议在适配器里。
 */

import type { EmotionTag, ScopeType } from '../core/store.ts';

export interface InboundMessage {
  /** 平台名：platform3 / platform4 / platform1 */
  platform: string;
  /** 平台稳定 UID（主键，昵称只做别名） */
  sender_uid: string;
  sender_name?: string;
  /** 会话标识：群 id / 私聊对方 uid */
  chat_id: string;
  /** 作用域：owner 私聊 / private / group / comment */
  scope_type: ScopeType;
  /** 消息类型：text / image / video / file / voice / sticker */
  kind: 'text' | 'image' | 'video' | 'file' | 'voice' | 'sticker';
  text?: string;
  /** 媒体原件不下载、不缓存：只保留平台侧引用与元数据 */
  media_ref?: string;
  media_meta?: { filename?: string; size?: number; duration_ms?: number; sticker_id?: string };
  /** 平台消息 id，用于幂等去重 */
  msg_id: string;
  /** 是否直接 @ / 引用本 AI */
  mentioned?: boolean;
  at: number;
  raw?: unknown;
}

export interface OutboundMessage {
  platform: string;
  chat_id: string;
  target_uid: string;
  kind: 'text' | 'voice' | 'sticker';
  text?: string;
  /** 语音/表情包只传引用，不传文件 */
  media_ref?: string;
  /** 回复哪条消息（平台侧引用） */
  reply_to?: string;
}

export interface AdapterCapabilities {
  voice_receive?: boolean;
  voice_send?: boolean;
  sticker?: boolean;
  group?: boolean;
  comment?: boolean;
}

export interface PlatformAdapter {
  readonly platform: string;
  readonly capabilities: AdapterCapabilities;
  /** 连接/鉴权；失败时返回 false，核心继续以“仅收到消息”模式工作 */
  connect(config: AdapterConfig): Promise<boolean>;
  disconnect(): Promise<void>;
  /** 消息回流：核心注册回调后由适配器调用 */
  onMessage(handler: (msg: InboundMessage) => Promise<void>): void;
  send(msg: OutboundMessage): Promise<{ ok: boolean; error?: string }>;
}

export interface AdapterConfig {
  /** 桥接地址（用户在控制台里填，例如 platform3bridge 的 http/ws 地址） */
  bridge?: string;
  /** 平台账号标识（用户自己的号；只存标识，不存密码） */
  account?: string;
  /** 其他适配器自定义项 */
  [k: string]: unknown;
}

/** 适配器注册表：核心只从这里拿适配器，实现可随时替换（不影响核心） */
export class AdapterRegistry {
  private adapters = new Map<string, PlatformAdapter>();
  private handler: ((msg: InboundMessage) => Promise<void>) | null = null;

  register(adapter: PlatformAdapter): () => void {
    this.adapters.set(adapter.platform, adapter);
    if (this.handler) {
      adapter.onMessage(this.handler);
    }
    return () => {
      void adapter.disconnect();
      this.adapters.delete(adapter.platform);
    };
  }

  list(): Array<{ platform: string; capabilities: AdapterCapabilities }> {
    return [...this.adapters.values()].map((a) => ({ platform: a.platform, capabilities: a.capabilities }));
  }

  has(platform: string): boolean {
    return this.adapters.has(platform);
  }

  /** 核心注册唯一入口：所有平台消息都走同一条 turn 管线 */
  setHandler(handler: (msg: InboundMessage) => Promise<void>): void {
    this.handler = handler;
    for (const a of this.adapters.values()) a.onMessage(handler);
  }

  async send(msg: OutboundMessage): Promise<{ ok: boolean; error?: string }> {
    const a = this.adapters.get(msg.platform);
    if (!a) return { ok: false, error: `no_adapter:${msg.platform}` };
    return a.send(msg);
  }
}

/**
 * 媒体处理约定（写在接口里，避免实现乱来）：
 *  - image / video / file / voice 一律不下载原件，只用 media_ref 与 media_meta 生成文字条目；
 *  - sticker 只存平台引用（platform + sticker_id），发送时调平台原生能力。
 */
export function mediaToTextEntry(msg: InboundMessage, emotion: EmotionTag): {
  kind: 'video' | 'image' | 'file' | 'voice';
  summary: string;
  filename?: string;
  size?: number;
} {
  const who = msg.sender_name ?? msg.sender_uid;
  const where = `${msg.platform}:${msg.chat_id}`;
  const when = new Date(msg.at).toISOString();
  const size = msg.media_meta?.size ? `，${Math.round(msg.media_meta.size / 1024)}KB` : '';
  const name = msg.media_meta?.filename ?? '';
  switch (msg.kind) {
    case 'video':
      return { kind: 'video', summary: `${who} 在 ${where} 于 ${when} 发了一段视频${msg.text ? `，大意是「${msg.text}」` : ''}`, filename: name };
    case 'image':
      return { kind: 'image', summary: `${who} 在 ${where} 于 ${when} 发了图片${msg.text ? `，内容是「${msg.text}」` : ''}${size}`, filename: name };
    case 'voice':
      return { kind: 'voice', summary: `${who} 在 ${where} 于 ${when} 发了一条语音${msg.text ? `，转写为「${msg.text}」` : '（无法识别）'}`, filename: name };
    default:
      return { kind: 'file', summary: `${who} 在 ${where} 于 ${when} 发了文件「${name || '未命名'}」${size}`, filename: name, size: msg.media_meta?.size };
  }
  void emotion;
}
