/**
 * C-1：平台适配器（平台3 / 平台4 / 平台1）——统一走「HTTP 桥」，不内置任何第三方协议库。
 * 适配器只做归一化与收发；人格/记忆/隐私闸都在引擎里，不在这里。
 */

import type { InboundMessage, OutboundMessage, PlatformAdapter, AdapterConfig } from './base.ts';

export interface BridgeOptions {
  platform: string;
  /** 桥的发送地址（由用户在控制台填写） */
  sendUrl: string;
  /** 账号标识（只存标识，不存密码） */
  account?: string;
}

export interface BridgeRaw {
  msg_id?: string;
  uid?: string;
  name?: string;
  chat_id?: string;
  scope?: 'owner' | 'private' | 'group' | 'comment';
  kind?: 'text' | 'image' | 'video' | 'file' | 'voice' | 'sticker';
  text?: string;
  media_ref?: string;
  media_meta?: Record<string, unknown>;
  mentioned?: boolean;
  at?: number;
}

/** 把桥发来的原始消息归一化成 InboundMessage */
export function normalizeBridge(platform: string, raw: BridgeRaw): InboundMessage | null {
  const uid = String(raw.uid ?? '').trim();
  if (!uid) return null;
  const chat = String(raw.chat_id ?? uid);
  const scope = raw.scope ?? (chat === uid ? 'private' : 'group');
  return {
    platform,
    sender_uid: uid,
    sender_name: raw.name,
    chat_id: chat,
    scope_type: scope,
    kind: raw.kind ?? 'text',
    text: raw.text,
    media_ref: raw.media_ref,
    media_meta: raw.media_meta as InboundMessage['media_meta'],
    msg_id: String(raw.msg_id ?? `${platform}:${uid}:${raw.at ?? Date.now()}`),
    mentioned: !!raw.mentioned,
    at: raw.at ?? Date.now(),
    raw,
  };
}

export class BridgeAdapter implements PlatformAdapter {
  readonly platform: string;
  readonly capabilities = { voice_receive: false, voice_send: false, sticker: true, group: true, comment: false };
  private opts: BridgeOptions;
  private handler: ((m: InboundMessage) => Promise<void>) | null = null;
  private connected = false;

  constructor(opts: BridgeOptions) {
    this.platform = opts.platform;
    this.opts = opts;
  }

  async connect(config: AdapterConfig): Promise<boolean> {
    if (config.bridge) this.opts = { ...this.opts, sendUrl: String(config.bridge) };
    if (config.account) this.opts = { ...this.opts, account: String(config.account) };
    if (!this.opts.sendUrl) return false;
    this.connected = true;
    return true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.handler = null;
  }

  onMessage(handler: (m: InboundMessage) => Promise<void>): void {
    this.handler = handler;
  }

  /** 由控制台的路由把桥的 webhook 交进来 */
  async inbound(raw: BridgeRaw): Promise<{ ok: boolean; error?: string }> {
    const msg = normalizeBridge(this.platform, raw);
    if (!msg) return { ok: false, error: 'missing_uid' };
    if (!this.handler) return { ok: false, error: 'no_handler' };
    await this.handler(msg);
    return { ok: true };
  }

  async send(msg: OutboundMessage): Promise<{ ok: boolean; error?: string }> {
    if (!this.connected || !this.opts.sendUrl) return { ok: false, error: 'not_connected' };
    try {
      const r = await fetch(this.opts.sendUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...msg, account: this.opts.account }),
      });
      return r.ok ? { ok: true } : { ok: false, error: `bridge_http_${r.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
