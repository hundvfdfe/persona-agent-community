/**
 * 入站/出站聚合（社区版）：**只走通用连接器与通用 webhook 桥**，不内置任何平台接口。
 *
 * 出站顺序：
 *   1) 连接器：声明了 platforms 里包含该平台、且实现了 send() 的连接器 → c.send({ platform, chat_id, target_uid, kind, text });
 *   2) 通用 webhook 桥：设置里配了 conn.<platform>.bridge 或 conn.ext.bridge（中性 HTTP 接口）→ POST { platform, chat_id, uid, text }；
 *   3) 都没有 → 明确返回 not_configured，不假装发成功。
 *
 * 入站：连接器 bridge.ts 负责 receive 连接器的收消息；这里保留 handle() 给通用 webhook 适配器
 *      （POST /api/adapter/<platform>/inbound）调用，链路与社区版一致：引擎生成 → 原路回发。
 */

import { join } from 'node:path';
import { appendFile, mkdir } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Engine } from './pipeline.ts';
import { readCreator, verifyCreator, creatorConfigured, legacyOwner, withCreatorFile } from './creator.ts';
import { denyOutbound } from './platgate.ts';

export type IngestPlatform = string;

/** 从 PNG/JPEG/GIF 文件头读尺寸与 mime（读不出就 0，不编造） */
export function imageDims(buf: Buffer): { width: number; height: number; mime: string } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: 'image/png' };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), mime: 'image/jpeg' };
      }
      i += 2 + len;
    }
    return { width: 0, height: 0, mime: 'image/jpeg' };
  }
  if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), mime: 'image/gif' };
  }
  return { width: 0, height: 0, mime: 'application/octet-stream' };
}

export interface IngestEvent {
  platform?: IngestPlatform;
  uid: string;
  name?: string;
  chat_id?: string;
  text?: string;
  kind?: 'text' | 'image' | 'video';
  media_url?: string;
  msg_id?: string;
  at?: number;
  reply_to?: string;
  /** 事件来自哪里：private=私信（默认）/ comment=评论区（临时作用域，48h） */
  scope?: 'private' | 'comment';
}

export interface IngestRow {
  at: number;
  platform: IngestPlatform;
  dir: 'in' | 'out' | 'sys';
  step: string;
  ok: boolean;
  detail: string;
}

export interface IngestStatus {
  platforms: Record<string, { received: number; replied: number; errors: number; lastAt: number | null; bridge: string; configured: boolean }>;
  log: IngestRow[];
}

const LABEL: Record<string, string> = { platform1: '平台1', platform2: '平台2', platform3: '平台3', platform4: '平台4' };

export class PlatformIngest {
  private engine: Engine;
  private rows: IngestRow[] = [];
  private counters: Record<string, { received: number; replied: number; errors: number; lastAt: number | null }> = {};
  private seen = new Set<string>();
  private seenLoaded = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private bridgeUrls: Record<string, string> = {};
  private extBridge = '';

  private counter(platform: string): { received: number; replied: number; errors: number; lastAt: number | null } {
    const p = String(platform || 'unknown');
    if (!this.counters[p]) this.counters[p] = { received: 0, replied: 0, errors: 0, lastAt: null };
    return this.counters[p];
  }

  constructor(engine: Engine) {
    this.engine = engine;
  }

  private loadSeen(): void {
    if (this.seenLoaded) return;
    this.seenLoaded = true;
    try {
      const file = join(this.engine.store.runtimeDir, 'poll-seen.json');
      const arr = JSON.parse(readFileSync(file, 'utf8')) as string[];
      for (const k of Array.isArray(arr) ? arr.slice(-2000) : []) this.seen.add(String(k));
    } catch {
      /* 第一次运行没有文件 */
    }
  }

  private saveSeen(): void {
    try {
      const file = join(this.engine.store.runtimeDir, 'poll-seen.json');
      writeFileSync(file, JSON.stringify([...this.seen].slice(-2000)), 'utf8');
    } catch {
      /* 写失败就当内存去重 */
    }
  }

  log(platform: IngestPlatform, dir: IngestRow['dir'], step: string, ok: boolean, detail: string): void {
    this.rows.push({ at: Date.now(), platform, dir, step, ok, detail });
    if (this.rows.length > 400) this.rows.splice(0, this.rows.length - 200);
    void this.persist({ at: Date.now(), platform, dir, step, ok, detail });
  }

  private async persist(row: IngestRow): Promise<void> {
    try {
      await mkdir(this.engine.store.runtimeDir, { recursive: true });
      await appendFile(join(this.engine.store.runtimeDir, 'ingest.log.jsonl'), JSON.stringify(row) + '\n', 'utf8');
    } catch {
      /* 日志失败不影响链路 */
    }
  }

  status(): IngestStatus {
    const platforms: IngestStatus['platforms'] = {};
    for (const p of new Set([...Object.keys(this.counters), ...Object.keys(this.bridgeUrls)])) {
      platforms[p] = { ...this.counter(p), bridge: this.bridgeUrls[p] ?? '', configured: Boolean(this.bridgeUrls[p]) };
    }
    return { platforms, log: this.rows.slice(-60) };
  }

  /** 通用 webhook 桥配置：conn.<platform>.bridge 或 conn.ext.bridge（中性接口，不含任何平台细节） */
  async refreshConfig(): Promise<void> {
    const v = (await this.engine.settings.load()).values;
    const next: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      const m = /^conn\.([a-z0-9_]{2,24})\.bridge$/.exec(k);
      if (m) next[m[1]] = String(val ?? '').trim();
    }
    this.extBridge = v['conn.ext.enabled'] === true ? String(v['conn.ext.bridge'] ?? '').trim() : '';
    this.bridgeUrls = next;
  }

  async handle(evt: IngestEvent, source: 'webhook' | 'poll' | 'mock' = 'webhook'): Promise<{
    ok: boolean;
    decision: string;
    reply?: string;
    sent?: boolean;
    sendError?: string;
    label?: string;
    latencyMs?: number;
    [k: string]: unknown;
  }> {
    const platform = String(evt.platform ?? 'platform1');
    if (!/^[a-z0-9_]{2,24}$/.test(platform)) return { ok: false, decision: 'unknown_platform' };
    await this.refreshConfig();
    const text = String(evt.text ?? '').trim();
    if (evt.kind === 'image' && evt.media_url) {
      void this.stealInboundImage(platform, String(evt.media_url), evt).catch(() => undefined);
    }
    if (!text) {
      this.log(platform, 'in', 'empty', false, '空消息，忽略');
      return { ok: false, decision: 'empty_text' };
    }
    if (!(await this.engine.platformEnabled(platform))) {
      this.log(platform, 'in', 'disabled', true, `平台已停用，忽略消息：${text.slice(0, 40)}`);
      return { ok: true, decision: 'platform_disabled' };
    }
    const key = `${platform}:${evt.msg_id ?? evt.uid + ':' + (evt.at ?? 0) + ':' + text.slice(0, 24)}`;
    this.loadSeen();
    if (this.seen.has(key)) return { ok: true, decision: 'duplicate' };
    this.seen.add(key);
    this.saveSeen();
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));

    this.counter(platform).received++;
    this.counter(platform).lastAt = Date.now();
    this.log(platform, 'in', 'message', true, `${evt.name ?? evt.uid}：${text.length} 字（${source}）`);

    const cfgVals = (await this.engine.settings.load()).values;
    const vc = withCreatorFile(this.engine, cfgVals);
    const creator = readCreator(vc);
    const verdict = verifyCreator(creator, platform, evt.uid, evt.name);
    let isOwner = verdict.isCreator;
    let label = verdict.label;
    const identityDetail = verdict.detail;
    if (!creatorConfigured(creator, platform)) {
      const legacy = legacyOwner(vc, platform, evt.uid);
      isOwner = legacy.isOwner;
      label = isOwner ? '创建者' : '普通网友';
    }

    const chatId = String(evt.chat_id ?? evt.uid);
    const t0 = Date.now();
    let reply = '';
    try {
      const turn = await this.engine.runTurn({
        text,
        scope_type: 'private',
        scope_id: chatId,
        requester: evt.uid,
        isOwner,
        platform,
        subject_id: evt.uid,
        session_id: `${platform}:private:${chatId}`,
        requester_name: evt.name,
        identity: { label, detail: identityDetail },
      });
      reply = turn.reply ?? '';
      if ((turn as { suppressed?: boolean }).suppressed) {
        this.log(platform, 'sys', 'skip', true, `引擎本轮刻意不发（${(turn as { suppressReason?: string }).suppressReason ?? 'suppressed'}）`);
        return { ok: true, decision: 'silent', reply: '', label };
      }
      this.log(platform, 'sys', 'engine', true, `引擎已生成（${Date.now() - t0}ms，${reply.length} 字）`);
    } catch (e) {
      this.counter(platform).errors++;
      this.log(platform, 'sys', 'engine', false, `引擎异常：${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, decision: 'engine_error', label };
    }

    const sent = await this.sendWithBurst(platform, chatId, evt.uid, reply, evt.text);
    if (sent.ok) {
      this.counter(platform).replied++;
      this.log(platform, 'out', 'send', true, `已回发：${reply.length} 字${sent.parts && sent.parts > 1 ? `（${sent.parts} 条）` : ''}`);
    } else {
      this.log(platform, 'out', 'send', false, `回发失败：${sent.error}`);
    }
    return { ok: true, decision: 'replied', reply, sent: sent.ok, sendError: sent.error, messageId: sent.messageId, label, latencyMs: Date.now() - t0 };
  }

  /** 入站图片入库：下载 → 视觉打标 → 统一入口（隐私闸/去重/概率/日上限/静默由 gallery 判断） */
  async stealInboundImage(platform: string, mediaUrl: string, evt: IngestEvent): Promise<{ ok: boolean; id?: string; reason?: string; saved?: boolean; duplicate?: boolean; tags?: string[]; [k: string]: unknown }> {
    const { tmpdir } = await import('node:os');
    const { join: pjoin, extname } = await import('node:path');
    const { writeFile, mkdir, unlink } = await import('node:fs/promises');
    const u = String(mediaUrl ?? '').trim();
    if (!u) return { ok: false, reason: 'empty_url' };
    const dir = pjoin(tmpdir(), 'persona-inbound-img');
    await mkdir(dir, { recursive: true }).catch(() => undefined);
    const ext = (extname(u.split('?')[0]) || '.jpg').toLowerCase().slice(0, 5);
    const local = pjoin(dir, `in-${platform}-${Date.now().toString(36)}${ext}`);
    let madeTemp = false;
    try {
      if (/^https?:\/\//i.test(u)) {
        const r = await fetch(u, { signal: AbortSignal.timeout(30_000) });
        if (!r.ok) {
          this.log(platform, 'in', 'image', false, `取图失败 HTTP ${r.status}`);
          return { ok: false, reason: `http_${r.status}` };
        }
        await writeFile(local, Buffer.from(await r.arrayBuffer()));
        madeTemp = true;
      } else if (/^[A-Za-z]:[\\/]/.test(u)) {
        const { copyFile } = await import('node:fs/promises');
        await copyFile(u, local);
        madeTemp = true;
      } else {
        return { ok: false, reason: 'unsupported_ref' };
      }
      let visionText = '';
      try {
        const { readFile: rf } = await import('node:fs/promises');
        const bytes = await rf(local);
        const mt = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
        const { describeImageSmart } = await import('./visionfallback.ts');
        const d = await describeImageSmart(this.engine, `data:${mt};base64,${bytes.toString('base64')}`);
        if (d.ok && d.text) visionText = String(d.text).slice(0, 200);
      } catch {
        /* 视觉不可用：标签走规则 */
      }
      const { ingestInboundImage } = await import('./gallery.ts');
      const r = await ingestInboundImage(this.engine, { filePath: local, platform, ref: u, refUrl: u, fromUserId: evt.uid, visionText, source: 'received' });
      const why = r.saved ? `已入图库：${r.id}（标签=${(r.tags ?? []).join('/') || '无'}）` : r.duplicate ? `重复图，不重复入库：${r.id}` : r.ok ? `只打标未入库（${r.reason}）` : `未入库：${r.reason}`;
      this.log(platform, 'in', 'image', r.ok, why);
      return r;
    } catch (e) {
      this.log(platform, 'in', 'image', false, `入库异常：${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    } finally {
      if (madeTemp) await unlink(local).catch(() => undefined);
    }
  }

  async sendWithBurst(platform: IngestPlatform, chatId: string, uid: string, text: string, contextText = ''): Promise<{ ok: boolean; error?: string; parts?: number; messageId?: string }> {
    let parts = [text];
    let gaps: number[] = [];
    let reason = '';
    try {
      const { readAgencyContext, planBurst } = await import('./agency.ts');
      const ag = await readAgencyContext(this.engine);
      const plan = planBurst(text, ag, { platform: String(platform), scope: 'private' });
      if (plan.parts.length) parts = plan.parts;
      gaps = plan.gaps;
      reason = plan.reason;
    } catch {
      /* 决策层不可用：至少发一条 */
    }
    void contextText;
    let sent = 0;
    let messageId: string | undefined;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, Math.max(0, Number(gaps[i - 1] ?? 900))));
      const r = await this.send(platform, chatId, uid, parts[i]);
      if (!r.ok) return { ok: false, error: r.error, parts: sent, messageId };
      if (r.messageId) messageId = r.messageId;
      sent++;
    }
    if (sent > 1) this.log(platform, 'out', 'burst', true, `连发 ${sent} 条（${reason}）`);
    return { ok: true, parts: sent, messageId };
  }

  /** 找声明了 platforms 且有 send() 的连接器 */
  private async pickSendConnector(platform: string): Promise<{ c: { id: string; send: Function }; platforms: string[] } | null> {
    try {
      const { listConnectors } = await import('./connectors/registry.ts');
      const list = await listConnectors();
      for (const c of list) {
        if (typeof c.send !== 'function') continue;
        let cap: { platforms?: string[] } | null = null;
        try {
          cap = await Promise.resolve(c.capabilities());
        } catch {
          cap = null;
        }
        const plats = Array.isArray(cap?.platforms) ? cap.platforms.map(String) : [];
        if (plats.includes(platform)) return { c, platforms: plats };
      }
    } catch {
      /* 连接器不可用 → 走下一条通道 */
    }
    return null;
  }

  /** 出站：连接器 send() → 通用 webhook 桥 → 明确失败（不假装发出去） */
  async send(platform: IngestPlatform, chatId: string, uid: string, text: string): Promise<{ ok: boolean; error?: string; messageId?: string; via?: string; detail?: Record<string, unknown> }> {
    const { cleanOutbound } = await import('./outbound.ts');
    text = cleanOutbound(text);
    if (!text.trim()) return { ok: true, skipped: 'empty_after_sanitize' } as never;
    const deny = denyOutbound((await this.engine.settings.load()).values, platform);
    if (deny) {
      this.log(platform, 'out', 'send', false, `已停用，拒发（${deny}）`);
      return { ok: false, error: deny };
    }
    const picked = await this.pickSendConnector(platform);
    if (picked) {
      try {
        const r = await picked.c.send({ platform, chat_id: chatId, target_uid: uid, kind: 'text', text });
        if (r && r.ok !== false) {
          this.log(platform, 'out', 'send', true, `经连接器 ${picked.c.id} 已发`);
          return { ok: true, via: `connector:${picked.c.id}`, messageId: r?.jobId ?? r?.messageId };
        }
        return { ok: false, error: String(r?.error ?? r?.reason ?? 'connector_send_failed'), via: `connector:${picked.c.id}` };
      } catch (e) {
        return { ok: false, error: `connector_threw:${e instanceof Error ? e.message : String(e)}` };
      }
    }
    await this.refreshConfig();
    const url = this.bridgeUrls[platform] || this.extBridge || '';
    if (!url) return { ok: false, error: 'not_configured', detail: { platform, hint: `平台 ${platform} 没有可用的出站通道：请安装声明该平台的连接器，或配置通用 webhook 桥` } };
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ platform, chat_id: chatId, uid, text }), signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { ok: false, error: `bridge_http_${r.status}` };
      return { ok: true, via: 'webhook-bridge' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 出站媒体：连接器 send()（kind=image/audio/video，text=文件路径）→ 通用 webhook 桥 */
  async sendMedia(platform: IngestPlatform, chatId: string, uid: string, media: { kind: 'image' | 'voice' | 'video'; path: string }): Promise<{ ok: boolean; error?: string; via?: string; detail?: Record<string, unknown> }> {
    const deny = denyOutbound((await this.engine.settings.load()).values, platform);
    if (deny) return { ok: false, error: deny };
    if (!String(media.path ?? '').trim()) return { ok: false, error: 'empty_media_path' };
    const kind = media.kind === 'voice' ? 'audio' : media.kind;
    const picked = await this.pickSendConnector(platform);
    if (picked) {
      try {
        const r = await picked.c.send({ platform, chat_id: chatId, target_uid: uid, kind, text: media.path });
        if (r && r.ok !== false) {
          this.log(platform, 'out', 'send-media', true, `${kind} 经连接器 ${picked.c.id} 已发`);
          return { ok: true, via: `connector:${picked.c.id}` };
        }
        return { ok: false, error: String(r?.error ?? r?.reason ?? 'connector_send_failed'), via: `connector:${picked.c.id}` };
      } catch (e) {
        return { ok: false, error: `connector_threw:${e instanceof Error ? e.message : String(e)}` };
      }
    }
    await this.refreshConfig();
    const url = this.bridgeUrls[platform] || this.extBridge || '';
    if (!url) return { ok: false, error: 'media_not_supported_on_transport' };
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ platform, chat_id: chatId, uid, kind, media: media.path }), signal: AbortSignal.timeout(15000) });
      return r.ok ? { ok: true, via: 'webhook-bridge' } : { ok: false, error: `bridge_http_${r.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 兼容旧调用：本版没有内置平台的轮询/探测，一律如实返回未接入 */
  async platform2Probe(): Promise<{ ok: boolean; code: number; message: string; unread: number; sessions: number; expired: boolean }> {
    return { ok: false, code: -1, message: 'not_built_in', unread: 0, sessions: 0, expired: false };
  }

  async pollPlatform2Once(): Promise<{ ok: boolean; handled: number; unread?: number; error?: string }> {
    return { ok: false, handled: 0, error: 'not_built_in' };
  }

  async pollPlatform1Once(): Promise<{ ok: boolean; handled: number; error?: string }> {
    return { ok: false, handled: 0, error: 'not_built_in' };
  }

  /** 本版不做内置轮询：连接器的 receive 由 server.ts 的 startConnectorBridges 负责 */
  startPolling(_intervalMs = 15000): void {
    void _intervalMs;
  }

  stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  label(platform: IngestPlatform): string {
    return LABEL[String(platform)] ?? String(platform);
  }
}