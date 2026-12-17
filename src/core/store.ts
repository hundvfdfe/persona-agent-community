/**
 * 存储层（里程碑 A）
 *
 * 依据：
 *  - M14：完整对话流 vs 检索记忆库 **两层物理分离**。完整流按天独立文件、永久保留、不参与检索，
 *         写入前过隐私闸；检索库是派生层，允许删减/标注，检索与人格演化只用它。检索库坏了
 *         可以从完整流重放重建。
 *  - 核心需求：L0 只追加。这里 L0 = archive/YYYY-MM-DD.jsonl，永不改写。
 *  - 记忆分区：每条记忆带 scope_type / scope_id / visibility / subject_id，检索前三重过滤。
 *  - 媒体与表情包：原件一律不落盘，只存文字条目与平台引用；素材库只存引用。
 *
 * 里程碑 A 用「JSON 文件 + 内存索引」替代 SQLite（零依赖可运行）；接口按仓储抽象写，
 * 里程碑 B 换 SQLite 时只替换本文件实现。
 */

import { mkdir, readFile, appendFile, writeFile, readdir, rename, stat } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { unlink } from 'node:fs/promises';
import { redactAny } from './secretguard.ts';
import {
  existsSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryDB, dbPathFor } from './memdb.ts';

/* ============================================================================
 * 对外类型契约
 *
 * 这一整块原先被 scripts/build.js 剥类型时整片抹掉（文件里只剩 :84-199 与
 * :1321-1331 两片空白），于是 `import type { MemoryItem } from './store.ts'`
 * 在全仓 19 处全部悬空。这里按实际用法补回，纯声明、不产生任何运行时代码。
 * ========================================================================== */

/** 记忆作用域：创建者 / 群聊 / 私聊 / 评论区。 */
export type ScopeType = 'owner' | 'group' | 'private' | 'comment';

/** 可见性：owner_only 只给创建者看；scope 在本作用域内可见。 */
export type MemoryVisibility = 'owner_only' | 'scope';

/**
 * 情绪标签。素材与回复共用一套（`src/core/stickers.ts` 的 EMOTION_TAGS），
 * store 侧另有一套 PAD→标签归一化产物（安心/激动/平静）。
 * 末尾的 `(string & {})` 保证老数据里的自定义标签仍可赋值，同时保留字面量提示。
 */
export type EmotionTag =
  | '无语'
  | '开心'
  | '生气'
  | '疲惫'
  | '感动'
  | '难过'
  | '害羞'
  | '普通'
  | '安心'
  | '激动'
  | '平静'
  | (string & {});

/** 记忆条目上的情绪标注（normalizeMemoryEmotion 的产出，p/a/d 是原始 PAD 值）。 */
export interface MemoryEmotion {
  label: EmotionTag;
  valence: 'pos' | 'neg' | 'neu';
  arousal: number;
  source: string;
  p?: number;
  a?: number;
  d?: number;
  [key: string]: unknown;
}

/** 检索库条目（派生层，可从完整流重建）。 */
export interface MemoryItem {
  id: string;
  text: string;
  kind: string;
  scope_type: ScopeType;
  scope_id: string;
  visibility: MemoryVisibility;
  subject_id: string | null;
  source_refs: string[];
  mention_time: number;
  event_time: number | null;
  valid_range: [number, number] | null;
  w0: number;
  load_bearing: number;
  flash?: boolean;
  emotion?: MemoryEmotion | string | null;
  location?: boolean;
  derived?: boolean;
  model_used?: boolean;
  cold?: boolean;
  superseded_by?: string | null;
  layer?: 'L1' | 'L2' | 'L3';
  persona_id?: string | null;
  evidence_count?: number;
  recall_count?: number;
  last_seen_at?: number;
  last_recalled_at?: number;
  merged_from?: string[];
  created_at?: number;
  provenance_broken?: boolean;
  provenance_note?: string;
  compressed?: boolean;
  [key: string]: unknown;
}

/** 完整流（L0，archive/YYYY-MM-DD.jsonl）里的一行。只追加、永不改写。 */
export interface ArchiveRecord {
  at: number;
  role?: 'user' | 'assistant' | 'system' | string;
  text?: string;
  gated?: 'allow' | 'blocked' | 'redacted' | string;
  scope_type?: ScopeType;
  scope_id?: string;
  subject_id?: string | null;
  session_id?: string;
  seq?: number;
  file?: string;
  emotion?: unknown;
  kind?: string;
  event?: string;
  type?: string;
  scope?: string;
  detail?: Record<string, unknown>;
  covers?: number[];
  redacted?: boolean;
  [key: string]: unknown;
}

/** 会话索引条目（sessions.json）。 */
export interface SessionMeta {
  id: string;
  title?: string;
  scope_type: ScopeType;
  scope_id: string;
  created_at: number;
  updated_at: number;
  deleted_at?: number | null;
  message_count?: number;
  [key: string]: unknown;
}

/** 人物档案（persons/<hash>.json）。 */
export interface PersonProfile {
  id: string;
  platform?: string;
  aliases: string[];
  first_seen?: number;
  last_seen?: number;
  familiarity: number;
  relation?: string;
  scene_profiles?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 表情包素材条目（只存平台引用，不落二进制）。 */
export interface Sticker {
  id?: string;
  platform?: string;
  ref?: string;
  tags: string[];
  source?: string;
  from_scope?: string;
  from_user?: string;
  used_count?: number;
  last_used_at?: number;
  created_at?: number;
  emotion?: EmotionTag | null;
  kind?: string;
  file?: string;
  [key: string]: unknown;
}

/* ============================================================================
 * 原子写 / 损坏自愈（全仓共用）
 *
 * 状态文件（mood / persona kernel / proactive 队列 / embedding 索引 / 备份清单…）
 * 一律 JSON，进程被 kill 或断电时 write() 可能只落了一半，重启后 parse 直接抛，
 * 整条链路崩在启动阶段。统一走「写 tmp → fsync → rename」。
 * ========================================================================== */

export interface JsonReadResult<T> {
  data: T;
  /** true = 原文件坏了，已改名留证并返回 fallback */
  recovered: boolean;
  corruptPath?: string;
  error?: string;
}

function tmpNameFor(path: string): string {
  return `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 原子写裸文本：`path.tmp-<pid>-<rand>` → fsync（尽力）→ rename。
 * rename 同分区原子，读者看不到半截内容；失败时清掉临时文件再把错抛出去。
 * jsonl 重写/脱敏这类「内容不是单个 JSON 对象」的场景用它。
 */
export async function writeTextAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = tmpNameFor(path);
  const fh = await open(tmp, 'w');
  try {
    await fh.writeFile(text, 'utf8');
    try {
      await fh.sync();
    } catch {
      /* 某些文件系统/容器不支持 fsync：尽力而为，不因此失败 */
    }
  } finally {
    await fh.close();
  }
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** 原子写 JSON（= writeTextAtomic + JSON.stringify）。全仓状态文件统一走它。 */
export async function writeJsonAtomic(path: string, obj: unknown, opts: { pretty?: boolean } = {}): Promise<void> {
  await writeTextAtomic(path, JSON.stringify(obj, null, opts.pretty === false ? undefined : 2));
}

/** 同步版原子写裸文本：给 `writeFileSync` 的调用点用（grouplog / extractqueue 等）。 */
export function writeTextAtomicSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpNameFor(path);
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, text);
    try {
      fsyncSync(fd);
    } catch {
      /* 尽力而为 */
    }
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** 同步版原子写 JSON。 */
export function writeJsonAtomicSync(path: string, obj: unknown, opts: { pretty?: boolean } = {}): void {
  writeTextAtomicSync(path, JSON.stringify(obj, null, opts.pretty === false ? undefined : 2));
}

/**
 * 安全读 JSON：文件不存在 = 首次运行（返回 fallback，不算损坏，不记审计）；
 * 内容坏了 → 原文件改名 `<path>.corrupt-<ts>` 留证 → 返回 fallback → 回调 onCorrupt（调用方记审计）。
 * 永不抛错：状态文件坏掉不该让进程起不来。
 */
export async function readJsonSafe<T>(
  path: string,
  fallback: () => T,
  opts: { onCorrupt?: (info: { path: string; corruptPath: string; error: string }) => void } = {},
): Promise<JsonReadResult<T>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { data: fallback(), recovered: false };
  }
  try {
    return { data: JSON.parse(text) as T, recovered: false };
  } catch (err) {
    const corruptPath = `${path}.corrupt-${Date.now()}`;
    try {
      await rename(path, corruptPath);
    } catch {
      /* 备份改名失败也不能拦住恢复 */
    }
    const error = String((err as Error)?.message ?? err);
    try {
      opts.onCorrupt?.({ path, corruptPath, error });
    } catch {
      /* 审计失败不拦 */
    }
    return { data: fallback(), recovered: true, corruptPath, error };
  }
}

/** 同步版安全读（mood / extractqueue 这类同步调用点）。 */
export function readJsonSafeSync<T>(
  path: string,
  fallback: () => T,
  opts: { onCorrupt?: (info: { path: string; corruptPath: string; error: string }) => void } = {},
): JsonReadResult<T> {
  if (!existsSync(path)) return { data: fallback(), recovered: false };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { data: fallback(), recovered: false };
  }
  try {
    return { data: JSON.parse(text) as T, recovered: false };
  } catch (err) {
    const corruptPath = `${path}.corrupt-${Date.now()}`;
    try {
      renameSync(path, corruptPath);
    } catch {
      /* ignore */
    }
    const error = String((err as Error)?.message ?? err);
    try {
      opts.onCorrupt?.({ path, corruptPath, error });
    } catch {
      /* ignore */
    }
    return { data: fallback(), recovered: true, corruptPath, error };
  }
}

/**
 * 低价值/污染记忆判定：占位消息、联网百科整段、[我说] 这类检索格式、纯测试问答。
 * 这些写进长期库只会让回复像在答测试题，写入时标 cold，检索时也跳过。
 */
export function isJunkMemoryText(raw: string): boolean {
  const t = String(raw ?? '').trim();
  if (!t) return true;
  if (/^\[(非文本消息|图片|语音|视频|文件)\]/.test(t) && t.length < 30) return true;
  // CQ 码（[CQ:image,summary=…]）是通道层原始载荷，不是可读记忆；混进长期库会污染回忆。
  if (/\[CQ:[a-z]+/i.test(t)) return true;
  if (/resource_url|"msg_type"|"file_key"/.test(t)) return true;
  if (/百度百科|baike\.baidu\.com/i.test(t)) return true;
  if (t.includes('[我说]')) return true;
  // 典型测试问答：短句里出现这些固定问法，长期记住只会让回复像在答测试题。
  if (t.length <= 80 && /(你还?记得我叫什么名字|你叫什么名字|现在几点了|今天天气怎么样)/.test(t)) return true;
  // 纯问句本身不是「事实」：用户问「我叫什么名字」不该被当作一条可召回记忆，
  // 否则它会和真正的答案同分（1.0）一起进 prompt，让模型分不清问句与答案。
  // 只认「身份/属性」类短问句，避免把「我今天真的好难过」这种有情绪价值的陈述误杀。
  if (t.length <= 24 && /^(我|你|咱)(叫什么|是什么|喜欢什么|爱什么|住哪|在哪|养什么|吃什么|做什么|是谁|是啥|几岁|多大|多少岁|什么颜色|什么名字)/.test(t)) return true;
  if (/^(测试一下|测试)[？?？!。\s]*$/.test(t)) return true;
  // 画图 caption 被视频标题污染、图片引用被重复拼接（“[画图]…（图片：…（图片：…”），
  // 正文本身已不可读，没有任何回忆价值，只会抬高词频抢召回。
  if (/^\[画图\].*（图片：[\s\S]*（图片：/.test(t)) return true;
  // caption 把视频标题整段搬进正文（“[画图]…、[刷平台2]《…》…”“…、影之刃零。”），
  // 留下的是无关标题碎片，不是「她画了什么」。
  if (/^\[画图\].*(\[刷平台2\]|\[刷平台1\]|\|《|【20\d\d)/.test(t)) return true;
  // 模型把同一句开场白复制两遍（“大家好，这里是 DeepSeek Har、大家好，这里是 DeepSeek Har…”）。
  if (/大家好，这里是\s*DeepSeek\s*Har[、，][\s\S]*大家好，这里是\s*DeepSeek\s*Har/.test(t)) return true;
  // 「场景记忆 / 记忆归纳」把 3 段以上原始日志用分号硬拼在一起，没有归纳，正文已不可读。
  if (/【(场景记忆|记忆归纳)】/.test(t) && ((t.match(/\[(刷平台2|刷平台1|画图|复盘)\]/g)?.length ?? 0) >= 3)) return true;
  return false;
}

/**
 * 情绪标签归一化：早期写入点把 PAD 连续态 `{p,a,d}` 直接塞进 emotion，
 * 导致检索块输出 `undefined/undefined`、巩固正负判断与高唤醒判断全部失效。
 * 这里统一补出 {label, valence, arousal}，保留原 p/a/d 字段。
 */
export function normalizeMemoryEmotion(e: unknown): { label: string; valence: 'pos' | 'neg' | 'neu'; arousal: number; source: string } {
  const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
  const rawLabel = typeof o.label === 'string' ? o.label.trim() : '';
  const rawValence = o.valence === 'pos' || o.valence === 'neg' || o.valence === 'neu' ? o.valence : '';
  const rawArousal = Number(o.arousal);
  if (rawLabel && rawValence) {
    return { ...o, label: rawLabel, valence: rawValence, arousal: Number.isFinite(rawArousal) ? rawArousal : 0.45, source: String(o.source ?? 'keep') } as never;
  }
  if (typeof e === 'string' && e.trim()) {
    const label = e.trim();
    const valence: 'pos' | 'neg' | 'neu' = /开心|高兴|感动|害羞|喜欢|安心/.test(label) ? 'pos' : /生气|难过|疲惫|无语|烦|哭/.test(label) ? 'neg' : 'neu';
    return { label, valence, arousal: /生气|开心|激动/.test(label) ? 0.8 : /难过/.test(label) ? 0.7 : 0.4, source: 'string' } as never;
  }
  const p = Number(o.p ?? 0);
  const a = Number(o.a ?? 0);
  const label = p >= 0.25 ? (a >= 0.5 ? '开心' : '安心') : p <= -0.25 ? (a >= 0.5 ? '生气' : '难过') : a >= 0.6 ? '激动' : '平静';
  const valence: 'pos' | 'neg' | 'neu' = p >= 0.15 ? 'pos' : p <= -0.15 ? 'neg' : 'neu';
  const arousal = label === '生气' || label === '开心' || label === '激动' ? 0.8 : label === '难过' ? 0.7 : Math.min(0.6, 0.3 + Math.abs(a) * 0.3);
  return { ...o, label, valence, arousal, source: 'normalized' } as never;
}

                                                                                              
                                                           

                             
                                 
                          
                                     
                                                         
 

                             
             
               
                                                                                                                
                        
                   
                         
                            
                                            
                               
                                                    
                             
                                                     
                     
                       
                                       
                                               
             
                       
                 
                      
                
                                          
                                
                              
                    
                                    
                          
                                  
                        
                                  
                            
                               
                         
                                        
                        
                                      
                 
                                               
                       
 

                                
              
               
             
                                              
                                          
               
                                        
                        
                   
                             
                       
                                               
                      
                              
                 
                                                  
                    
 

                                
                         
                   
                    
                     
                    
                                     
                   
                                                    
                                                                                                          
 

                          
             
                   
                                     
                 
                                                 
                      
                     
                     
                       
                     
 

                             
             
                                             
                   
                     
             
                           
                      
                    
                
                           
                         
 

                             
             
                                                                                                                               
                
                                                      
 

/** 归档检索的 kind 权重：越「耐用」的事实越值得被想起来；感知/事件是一次性的。 */
const ARCHIVE_KIND_WEIGHT: Record<string, number> = {
  fact: 1,
  preference: 1,
  commitment: 1,
  constraint: 1,
  relationship: 0.9,
  person: 0.9,
  cognition: 0.8,
  episode: 0.6,
  event: 0.6,
  perception: 0.4,
};

/**
 * 独立审计写入：不依赖 Store 实例（状态文件损坏、库还没起来、构造期就要留痕的场景用）。
 * 与 `Store.audit` 的区别：不做保留策略滚动（滚动由 Store 侧节流跑），只 append。
 * 永不抛：审计是旁路。
 */
export async function appendAuditEvent(
  memoryRoot: string,
  ev: { at: number; type: string; scope: string; detail?: unknown },
): Promise<void> {
  const at = Number(ev.at) > 0 ? Number(ev.at) : Date.now();
  try {
    const dir = join(memoryRoot, 'audit');
    await mkdir(dir, { recursive: true });
    const day = new Date(at).toISOString().slice(0, 10);
    await appendFile(join(dir, `${day}.jsonl`), JSON.stringify({ ...ev, at }) + '\n', 'utf8');
  } catch {
    /* 审计写不进去不该影响主流程 */
  }
}

/** 幂等键：作用域 + 主体 + 归一文本（跨重启稳定，不用随机 id）。 */
function memoryKeyOf(m: { scope_type?: unknown; scope_id?: unknown; subject_id?: unknown; text?: unknown }): string {
  const text = String(m.text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${String(m.scope_type ?? '')}:${String(m.scope_id ?? '')}|${String(m.subject_id ?? '')}|${text}`;
}

export class Store {
           memoryRoot        ;
           personaRoot        ;
          constructor(memoryRoot        , personaRoot        ) {
    this.memoryRoot = memoryRoot;
    this.personaRoot = personaRoot;
  }

          memdb                  = null;
          memdbPath = '';

  private settingsCache = { at: 0, values: {} as Record<string, unknown> };

  /**
   * 只读数据根下 settings.json 的 values（60s 缓存）。
   * 不 import settings.ts：避免 store ↔ settings 循环依赖，也让本文件可独立测试。
   * 读不到就当空对象，审计保留/半衰期等一律退回各自默认值。
   */
  async storedValues(): Promise<Record<string, unknown>> {
    if (Date.now() - this.settingsCache.at < 60_000) return this.settingsCache.values;
    const r = await readJsonSafe<{ values?: Record<string, unknown> }>(join(this.memoryRoot, 'settings.json'), () => ({}));
    const values =
      r.data && typeof r.data === 'object' && r.data.values && typeof r.data.values === 'object'
        ? (r.data.values as Record<string, unknown>)
        : {};
    this.settingsCache = { at: Date.now(), values };
    return values;
  }

  /** 2b：派生记忆层走 SQLite（WAL + FTS5），首次打开自动从 l1.json 迁移 */
          db()           {
    const want = dbPathFor(this.memoryRoot);
    if (!this.memdb || this.memdbPath !== want) {
      if (this.memdb) this.memdb.close();
      this.memdb = new MemoryDB(want);
      this.memdbPath = want;
      const r = this.memdb.migrateFromJson(join(this.memoryDir, 'l1.json'));
      if (r.migrated > 0) {
        void this.audit({ at: Date.now(), type: 'config', scope: 'storage', detail: { action: 'sqlite-migrate', migrated: r.migrated } });
      }
    }
    return this.memdb;
  }

  /** FTS5 候选（检索用）；不支持或无命中返回空数组 */
  searchMemory(query        , limit = 30)           {
    try {
      return this.db().search(query, limit);
    } catch {
      return [];
    }
  }

  storageKind()           { return 'sqlite'; }

  /** 关闭 SQLite 句柄（进程退出/测试清理用） */
  close()       {
    try {
      this.memdb?.close();
    } catch {
      /* ignore */
    }
    this.memdb = null;
  }

  static async open(memoryRoot        , personaRoot         )                 {
    const s = new Store(memoryRoot, personaRoot ?? join(memoryRoot, 'persona'));
    await s.ensureDirs();
    return s;
  }

  get archiveDir()         {
    return join(this.memoryRoot, 'archive');
  }
  get memoryDir()         {
    return join(this.memoryRoot, 'memory');
  }
  get auditDir()         {
    return join(this.memoryRoot, 'audit');
  }
  get runtimeDir()         {
    return join(this.memoryRoot, 'runtime');
  }
  get mediaDir()         {
    return join(this.memoryRoot, 'media_library');
  }
  get commentTempDir()         {
    return join(this.memoryRoot, 'comments');
  }

  async ensureDirs()                {
    for (const d of [
      this.memoryRoot,
      this.personaRoot,
      this.archiveDir,
      this.memoryDir,
      this.auditDir,
      this.runtimeDir,
      this.mediaDir,
      this.commentTempDir,
      join(this.personaRoot, 'snapshots'),
      join(this.memoryRoot, 'backups'),
    ]) {
      await mkdir(d, { recursive: true });
    }
  }

  /* ---------------- 完整对话流（L0，只追加，不参与检索） ---------------- */

  async appendArchive(rec                                     )                         {
    const day = new Date(rec.at).toISOString().slice(0, 10);
    const file = join(this.archiveDir, `${day}.jsonl`);
    // 同一条入站消息会被「通道层 L0 归档」和「引擎 runTurn 归档」各写一次，
    // 大屏/会话流就会把同一个人的同一句话显示两遍。
    // 2026-12-05：原来只合并 30 秒内的，但 runTurn 那条要等模型/排队，实测晚 47–55 秒才落盘，
    // 于是一次「1」总变成两条（还会分裂成两个会话）。现在：
    //   ① 有平台消息 id 就按 id 判重（最准，跨多久都算同一条）；
    //   ② 没有 id 时窗口放宽到 10 分钟；同时要求会话/角色/主体/文本一致。
    const keyText = String(rec.text ?? '').trim();
    const keySession = String(rec.session_id ?? '').trim();
    const keyMsgId = String((rec as unknown as { msg_id?: string }).msg_id ?? '').trim();
    if (keySession && keyText) {
      try {
        const txt = await readFile(file, 'utf8').catch(() => '');
        const tail = txt.split('\n').filter(Boolean).slice(-80);
        for (const line of tail) {
          try {
            const old = JSON.parse(line) as Record<string, unknown>;
            const oldMsgId = String(old.msg_id ?? '').trim();
            const bothHaveId = Boolean(keyMsgId) && Boolean(oldMsgId);
            const sameMsg = bothHaveId && keyMsgId === oldMsgId;
            // 两条都带平台消息 id 但不是同一条 → 是用户真的连发了两遍同样的字，必须各留一条。
            const idConflict = bothHaveId && keyMsgId !== oldMsgId;
            const windowOk = Math.abs(Number(old.at ?? 0) - Number(rec.at)) < 10 * 60_000;
            if (
              String(old.session_id ?? '') === keySession &&
              String(old.role ?? '') === String(rec.role ?? '') &&
              String(old.subject_id ?? '') === String(rec.subject_id ?? '') &&
              String(old.text ?? '').trim() === keyText &&
              !idConflict &&
              (sameMsg || (!bothHaveId && windowOk))
            ) {
              return old as never;
            }
          } catch {
            /* 坏行跳过 */
          }
        }
      } catch {
        /* 去重失败不阻断正常归档 */
      }
    }
    const seq = await this.nextSeq(file);
    const full                = { ...rec, seq, file: `${day}.jsonl` };
    // 2026-11-21：L0 是"永久保留"的一层，一旦把 API Key 聊进来了就再也删不干净，
    // 而且以后每次检索/注入都可能把它送回模型的嘴里。这里落盘前就遮掉。
    const safe = redactAny(full, this.memoryRoot) as typeof full;
    await appendFile(file, JSON.stringify(safe) + '\n', 'utf8');
    return safe;
  }

          async nextSeq(file        )                  {
    if (!existsSync(file)) return 1;
    const txt = await readFile(file, 'utf8');
    return txt.split('\n').filter(Boolean).length + 1;
  }

  async readArchive(day         )                           {
    // 指定某天：热区/冷区都走 readArchiveDay（冷归档同样要能读到）
    if (day) return this.readArchiveDay(`${day}.jsonl`);
    const days = await this.archiveDays();
    const out                  = [];
    for (const f of days) {
      const rows = await this.readArchiveDay(f);
      out.push(...rows);
    }
    return out;
  }

  /**
   * RAG 兜底：在 L0 按天分片里按关键词找原话（只扫最近 days 天，不整库遍历）。
   * 返回按命中数 + 时间新旧排序的原始对话，附 L0 指针供追溯。
   */
  async searchArchive(query        , opts                                    = {})                                                                                             {
    const daysWanted = Math.max(1, Number(opts.days ?? 14));
    const limit = Math.max(1, Number(opts.limit ?? 6));
    // 热区取最近 daysWanted 天；冷区（90 天后压缩成 .gz）单独纳入，默认向前 400 天。
    // 冷区条目不是「更旧的垃圾」，只是被压过——回温/检索必须能碰到它们（审计 §3.4 #7）。
    const allDays = await this.archiveDays();
    const coldDays = new Set        ();
    try {
      for (const f of await readdir(join(this.archiveDir, 'cold'))) if (f.endsWith('.jsonl.gz')) coldDays.add(f.slice(0, -3));
    } catch {
      /* 没有冷区目录 */
    }
    const hotTail = allDays.filter((f) => !coldDays.has(f)).slice(-daysWanted);
    const coldTail = allDays.filter((f) => coldDays.has(f)).slice(-Math.max(0, Number(opts.coldDays ?? 400)));
    const days = [...new Set([...coldTail, ...hotTail])].sort();
    const values = await this.storedValues();
    const halfLifeDays = Math.max(1, Number((opts as unknown as { halfLifeDays?: number }).halfLifeDays ?? values['memory.coldAfterDays'] ?? 90));
    const terms = (() => {
      const raw = String(query ?? '').toLowerCase();
      const set = new Set        ();
      for (const w of raw.match(/[a-z0-9_.-]{2,}/g) ?? []) set.add(w);
      const han = raw.replace(/[^\u4e00-\u9fa5]/g, '');
      for (let i = 0; i < han.length - 1; i++) set.add(han.slice(i, i + 2));
      return [...set].slice(0, 24);
    })();
    if (!terms.length) return [];
    const hits                                                                                    = [];
    for (const f of days) {
      const records = await this.readArchiveDay(f);
      for (const rec of records) {
        if (!rec?.text || rec.event) continue;
        // 被旧版 L0 注入污染的回复带“（指针 …jsonl#n）”或“我记得：[对方·…]”；
        // 不允许再被检索回到任何 prompt（既不泄露，也不让模型复读）。
        if (/（指针\s*\S*\.jsonl#\d+）|我记得：\[对方·/.test(String(rec.text))) continue;
        // L0 下钻也必须遵守当前会话作用域；绝不把创建者/其他人/别群的原文拼进来。
        const wanted = (opts as unknown as { scope?: { type?: string; id?: string; subject?: string; isOwner?: boolean } }).scope;
        if (wanted) {
          if (String(rec.scope_type ?? '') !== String(wanted.type ?? '')) continue;
          if (String(rec.scope_id ?? '') !== String(wanted.id ?? '')) continue;
          if (wanted.type === 'private' && !wanted.isOwner && rec.subject_id && String(rec.subject_id) !== String(wanted.subject ?? '')) continue;
        }
        const t = String(rec.text).toLowerCase();
        let score = 0;
        for (const term of terms) if (t.includes(term)) score += 1;
        if (!score) continue;
        score += rec.role === 'user' ? 1.2 : 0.6;
        // kind 加权：耐用事实 > 人物/关系 > 认知 > 事件/情节 > 感知。
        score *= ARCHIVE_KIND_WEIGHT[String(rec.kind ?? '')] ?? 1;
        // 时间加权但留地板：90 天半衰，最老也只降到 35%，否则冷区又等于不可见。
        const ageDays = Math.max(0, (Date.now() - Number(rec.at ?? 0)) / 86_400_000);
        score *= Math.max(0.35, Math.pow(0.5, ageDays / halfLifeDays));
        hits.push({ text: String(rec.text).slice(0, 400), at: Number(rec.at ?? 0), role: String(rec.role ?? ''), pointer: `${rec.file ?? f}#${rec.seq}`, score });
      }
    }
    hits.sort((a, b) => b.score - a.score || b.at - a.at);
    return hits.slice(0, limit);
  }

  /** 归档日分片列表（升序）：热区 `.jsonl` ∪ 冷区 `cold/*.jsonl.gz`。
   *  旧实现只列热区，冷归档（90 天后压缩）在建/检索/回温里全部看不见（审计 §3.4 #7）。 */
  async archiveDays()                    {
    try {
      const names = new Set((await readdir(this.archiveDir)).filter((f) => f.endsWith('.jsonl')));
      try {
        for (const f of await readdir(join(this.archiveDir, 'cold'))) {
          // cold/<day>.jsonl.gz → 统一成 <day>.jsonl，上层按天名处理，不用关心压没压过
          if (f.endsWith('.jsonl.gz')) names.add(f.slice(0, -3));
        }
      } catch {
        /* 没有冷区目录 = 还没压缩过 */
      }
      return [...names].sort();
    } catch {
      return [];
    }
  }

  /** 读一天的记录：热区文件优先；热区没有就回落冷区 gunzip（冷区条目不能被当成不存在）。 */
  private async readArchiveDay(f        )                           {
    const hot = join(this.archiveDir, f);
    let txt = '';
    if (existsSync(hot)) {
      txt = await readFile(hot, 'utf8');
    } else {
      const cold = join(this.archiveDir, 'cold', `${f}.gz`);
      if (!existsSync(cold)) return [];
      try {
        txt = gunzipSync(await readFile(cold)).toString('utf8');
      } catch {
        return [];
      }
    }
    const out                  = [];
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line)                 );
      } catch {
        /* 坏行跳过，不因一行坏掉整天 */
      }
    }
    return out;
  }

  /**
   * 只读最近 n 条：从最后一天往前翻，凑够就停。
   * 热路径（每轮拼接近期上下文）必须用它，禁止 readArchive() 全量遍历。
   */
  async readArchiveRecent(n = 40)                           {
    const want = Math.max(1, n);
    const days = await this.archiveDays();
    const out                  = [];
    for (let i = days.length - 1; i >= 0 && out.length < want; i--) {
      // readArchiveDay 透明处理冷区 .gz，并吃掉坏行（旧实现遇到一行坏 JSON 会整体抛）
      const rows = await this.readArchiveDay(days[i]);
      if (!rows.length) continue;
      out.unshift(...rows);
    }
    return out.slice(-want);
  }

  /** 只扫 ts 之后的日分片（巩固/统计用），不碰更早的文件 */
  async readArchiveSince(ts        )                           {
    const from = new Date(ts).toISOString().slice(0, 10);
    const days = (await this.archiveDays()).filter((f) => f >= `${from}.jsonl`);
    const out                  = [];
    for (const f of days) {
      // 透明读热/冷 + 坏行跳过（旧实现遇到坏行整天抛，巩固链路会被一行脏数据打断）
      out.push(...(await this.readArchiveDay(f)));
    }
    return out;
  }

  /** 某会话的全部消息（旧数据没有 session_id 时按 scope 推断，保证兼容） */
  async readSessionRecent(sessionId, limit) {
    const want = Math.max(1, Number(limit) || 40);
    const days = await this.archiveDays();
    const out = [];
    for (let i = days.length - 1; i >= 0 && out.length < want; i--) {
      // 走 readArchiveDay：冷区 .gz 也能读，坏行不炸
      const rows = await this.readArchiveDay(days[i]);
      for (let k = rows.length - 1; k >= 0 && out.length < want; k--) {
        const rec = rows[k];
        if (rec.event) continue;
        if (sessionOf(rec) === sessionId) out.push(rec);
      }
    }
    return out.reverse();
  }

  async readRecentByScope(scopeType, scopeId, limit) {
    const want = Math.max(1, Number(limit) || 20);
    const days = await this.archiveDays();
    const out = [];
    for (let i = days.length - 1; i >= 0 && out.length < want; i--) {
      const rows = await this.readArchiveDay(days[i]);
      for (let k = rows.length - 1; k >= 0 && out.length < want; k--) {
        const rec = rows[k];
        if (rec.event || rec.role === 'system_event') continue;
        if (String(rec.scope_type ?? '') === scopeType && String(rec.scope_id ?? '') === scopeId) out.push(rec);
      }
    }
    return out.reverse();
  }

  async readArchiveBySession(sessionId        )                           {
    const all = await this.readArchive();
    return all.filter((r) => sessionOf(r) === sessionId);
  }

  /**
   * 会话的“当前内容”：只取最后一个结构性事件（删除/覆盖）之后的消息。
   * 这样 append-only 的源层也能表达“覆盖”，而历史证据不丢。
   */
  /** 热路径：只取最近 limit 条（按日分片倒扫，不整库遍历） */
  async readSessionMessages(sessionId, limit = 800) {
    // 折叠点之后的内容：append-only 的源层不动，但"读"的时候折叠必须真的生效。
    // 旧实现直接返回全部原文，于是摘要和全文一起进 prompt——折叠既没省 token，
    // 早期内容也没真正退成摘要（milestone-b 的三条折叠断言即因此失败）。
    try {
      const recent = await this.readArchiveRecent(Math.max(200, Math.min(4000, Number(limit) * 3)));
      const mine = recent.filter((r) => sessionOf(r) === sessionId);
      let cut = -1;
      for (let i = 0; i < mine.length; i++) {
        // 折叠点或删除墓碑都算「读」的分界：删除后消息不可读，恢复的内容要排在其后
        if (mine[i] && (mine[i].event === 'session_folded' || mine[i].event === 'session_deleted')) cut = i;
      }
      if (cut >= 0) {
        return mine
          .slice(cut + 1)
          .filter((r) => !r.event && r.role !== 'system_event')
          .slice(-Math.max(1, Number(limit) || 800));
      }
      return this.readSessionRecent(sessionId, limit);
    } catch {
      return this.readSessionRecent(sessionId, Math.max(1, Number(limit) || 800));
    }
  }

  /** 定位一条记录在 L0 分片里的字节位置（折叠指针用） */
  async locate(rec               )                                                                                      {
    const shard = rec.file ?? new Date(rec.at).toISOString().slice(0, 10) + '.jsonl';
    const p = join(this.archiveDir, shard);
    if (!existsSync(p)) return null;
    const text = await readFile(p, 'utf8');
    const needle = '"seq":' + rec.seq + ',';
    let offset = 0;
    for (const line of text.split('\n')) {
      if (line.includes(needle)) {
        return { file: p, shard, byteOffset: offset, length: Buffer.byteLength(line) };
      }
      offset += Buffer.byteLength(line) + 1;
    }
    return null;
  }

  /** 最近一次某类结构性事件（折叠/删除/覆盖）：只翻最近的日分片，不整库遍历 */
  async lastStructuralEvent(sessionId        , event        )                                {
    const recent = await this.readArchiveRecent(600);
    const hit = recent.filter((r) => sessionOf(r) === sessionId && r.event === event);
    return hit.length ? hit[hit.length - 1] : null;
  }

  /**
   * RAG 下钻：按派生条目里的 L0 指针取回原话（字节区间 / 序号两种格式都认）。
   * 指针形如 `D:\...\2026-11-02.jsonl#off=123,len=456` 或 `2026-11-02.jsonl#17`。
   */
  async readArchivePointer(ref        )                                {
    const raw = String(ref ?? '');
    if (!raw) return null;
    const [filePart, frag] = raw.split('#');
    if (!filePart) return null;
    const shard = basename(filePart);
    const p = join(this.archiveDir, shard);
    if (!existsSync(p)) {
      // 冷区（90 天后滚进 cold/*.gz）：off 字节指针对压缩流不可用，退化成按 seq 找
      const rows = await this.readArchiveDay(shard);
      if (!rows.length) return null;
      const seq = Number(String(frag ?? '').replace(/\D+/g, ''));
      if (!Number.isFinite(seq)) return null;
      return rows.find((r) => Number(r.seq) === seq) ?? null;
    }
    try {
      const off = /off=(\d+)/.exec(frag ?? '');
      if (off) {
        const len = Number(/len=(\d+)/.exec(frag ?? '')?.[1] ?? 0);
        const buf = await readFile(p);
        const start = Number(off[1]);
        const slice = len > 0 ? buf.subarray(start, start + len) : buf.subarray(start);
        const line = slice.toString('utf8').split('\n')[0];
        return line ? (JSON.parse(line)                 ) : null;
      }
      const seq = Number(String(frag ?? '').replace(/\D+/g, ''));
      if (Number.isFinite(seq)) {
        for (const line of (await readFile(p, 'utf8')).split('\n')) {
          if (!line.trim()) continue;
          const rec = JSON.parse(line)                 ;
          if (rec.seq === seq) return rec;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /** 批量追加（恢复会话用）；按日分片，seq 连续 */
  async appendArchiveMany(recs                                            )                  {
    let n = 0;
    for (const r of recs) {
      await this.appendArchive(r);
      n++;
    }
    return n;
  }

  /**
   * 写锁：备份/删除/恢复期间冻结写入，保证“热备份”读到的是完整一致的一段。
   * 单实例进程内串行；跨进程由 A10 的文件锁保证。
   */
          queue                = Promise.resolve();
  async withLock   (fn                  )             {
    const prev = this.queue;
    let release             ;
    this.queue = new Promise      ((res) => (release = res));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /* ---------------- 检索记忆库（派生层） ---------------- */

          get indexFile()         {
    return join(this.memoryDir, 'l1.json');
  }

  async loadMemory()                        {
    // 【已废弃】保留只为兼容旧调用；新代码禁止使用（全表反序列化）。
    // 热路径请用 memoryCandidatesForTurn / recentMemory / memoryBySubject / memoryByIds。
    return this.scanAllMemory();
  }

  /** 管理用途（导出/备份/星云图/迁移）：全量扫描，禁止放进每轮对话 */
  async scanAllMemory()                        {
    try {
      return this.db().scanAll()                           ;
    } catch {
      // SQLite 起不来时退回旧 l1.json：文件坏了也别抛（备份 + 审计后返回空库）
      if (!existsSync(this.indexFile)) return [];
      const r = await readJsonSafe(this.indexFile, () => []                , {
        onCorrupt: ({ corruptPath, error }) => {
          void this.audit({
            at: Date.now(),
            type: 'error',
            scope: 'storage',
            detail: { action: 'l1-index-corrupt', file: basename(this.indexFile), backup: basename(corruptPath), error },
          });
        },
      });
      return r.data                ;
    }
  }

  getMemory(id        )                    {
    try {
      return this.db().get(id)                                ;
    } catch {
      return null;
    }
  }

  /** 单条写入（INSERT OR REPLACE，不再整库重写） */
  putMemory(item            )       {
    // 统一把 PAD/字符串情绪补成 {label,valence,arousal}，读取方不再担心中途 undefined。
    this.db().upsert({ ...item, emotion: normalizeMemoryEmotion((item as unknown as { emotion?: unknown }).emotion) } as never);
  }

  /** 整库替换：只允许迁移 / 从 L0 重建 / 沙盒导入调用 */
  replaceAllMemory(items              )       {
    this.db().replaceAll(items                                             );
  }

  /** 单条补丁：读一条 → 合并 → 写一条（O(1)） */
  patchMemory(id        , patch                     )                    {
    const cur = this.getMemory(id);
    if (!cur) return null;
    const next = { ...cur, ...patch }              ;
    this.putMemory(next);
    return next;
  }

  deleteMemory(id        )          {
    try {
      return this.db().remove(id);
    } catch {
      return false;
    }
  }

  /** 压缩/删除后回收 SQLite 空闲页，避免旧原文占着文件空间不释放。 */
  vacuumMemoryDb(): void {
    try { this.memdb?.vacuum(); } catch { /* ignore */ }
  }

  memoryByIds(ids          , cap = 200)               {
    try {
      return this.db().byIds(ids, cap)                           ;
    } catch {
      return [];
    }
  }

  recentMemory(limit = 60, includeCold = false)               {
    try {
      return this.db().recent(limit, includeCold)                           ;
    } catch {
      return [];
    }
  }

  memorySince(ts, limit = 500, order = 'asc') {
    try {
      return this.db().since(ts, limit, order);
    } catch {
      return [];
    }
  }

    /**
   * 全量归档指针索引：`文件.jsonl` -> { 最大 seq, 字节数 }。
   * 溯源校验必须用完整归档，不能像旧实现那样只取“最近 2000 行”，
   * 否则 13 天以前的指针会被一律判死，记忆会随时间自动失联。
   */
  async archiveRefIndex() {
    const out = new Map();
    try {
      for (const f of await readdir(this.archiveDir)) {
        if (!f.endsWith('.jsonl')) continue;
        const p = join(this.archiveDir, f);
        const st = await stat(p);
        const txt = await readFile(p, 'utf8');
        out.set(f, { maxSeq: txt.split('\n').filter(Boolean).length, bytes: Number(st.size) });
      }
      const cold = join(this.archiveDir, 'cold');
      if (existsSync(cold)) {
        for (const f of await readdir(cold)) {
          if (f.endsWith('.jsonl.gz')) out.set(f.replace(/\.gz$/, ''), { maxSeq: Number.MAX_SAFE_INTEGER, bytes: 1 });
        }
      }
    } catch {
      /* 归档读不了：返回已拿到的部分 */
    }
    return out;
  }

memoryBySubject(subject        , limit = 30)               {
    try {
      return this.db().bySubject(subject, limit)                           ;
    } catch {
      return [];
    }
  }

  memoryByScope(scopeType        , scopeId        , limit = 40)               {
    try {
      return this.db().byScope(scopeType, scopeId, limit)                           ;
    } catch {
      return [];
    }
  }

  countMemory()         {
    try {
      return this.db().count();
    } catch {
      return 0;
    }
  }

  /**
   * 每轮检索的候选池（有界）：
   * FTS 命中 ∪ 最近写入 ∪ 当前作用域 ∪ 当前主体，去重后最多 ~240 条。
   * 记忆库再大，单轮开销也基本恒定。
   */
  memoryCandidatesForTurn(query        , opts                                                             = {})               {
    const out = new Map                    ();
    const add = (list              ) => {
      for (const m of list) if (m && m.id && !out.has(m.id)) out.set(m.id, m);
    };
    try {
      const ftsIds = this.searchMemory(query, 60);
      if (ftsIds.length) add(this.memoryByIds(ftsIds, 60));
      add(this.recentMemory(60));
      if (opts.scopeType) add(this.memoryByScope(opts.scopeType, opts.scopeId ?? '', 40));
      if (opts.subject) add(this.memoryBySubject(opts.subject, 30));
    } catch {
      /* 候选池失败按空处理，由 G0 规则兜底 */
    }
    return [...out.values()].slice(0, 240);
  }

  async addMemory(item                                                                  )                      {
    const full             = {
      ...item,
      id: randomUUID(),
      created_at: Date.now(),
      cold: false,
      superseded_by: null,
    };
    (full as unknown as { emotion?: unknown }).emotion = normalizeMemoryEmotion((full as unknown as { emotion?: unknown }).emotion);
    // 2026-11-21：检索层会被反复注入 prompt，含密钥的记忆等于把它天天送到模型嘴边。写入即遮。
    Object.assign(full, redactAny(full, this.memoryRoot) as typeof full);
    // 污染/占位/测试问答不进可检索层（仍保留 id，调用方拿到的是 cold 条目）。
    if (isJunkMemoryText(full.text)) {
      full.cold = true;
      full.w0 = 0;
    }
    // 精确同文去重：同一作用域/主体下重复写入只合并证据，不再新增行。
    // 复盘、场景摘要、重复导入都靠这条兜住，避免同一条记忆占满召回名额。
    const norm = String(full.text ?? '').trim();
    if (!full.cold && norm.length >= 6) {
      // 上限放宽到 2000：老库里同一作用域可能已积压几百条，取最近 80 条会漏掉同文条目。
      const hit = this.memoryByScope(full.scope_type, full.scope_id, 2000).find(
        (m) =>
          m &&
          !m.cold &&
          !m.superseded_by &&
          String(m.text ?? '').trim() === norm &&
          String(m.subject_id ?? '') === String(full.subject_id ?? ''),
      );
      if (hit) {
        const merged = {
          ...hit,
          evidence_count: Math.max(1, Number(hit.evidence_count ?? 1)) + 1,
          mention_time: Math.max(Number(hit.mention_time ?? 0), Number(full.mention_time ?? 0)),
          last_seen_at: Date.now(),
          w0: Math.max(Number(hit.w0 ?? 0), Number(full.w0 ?? 0)),
        };
        this.putMemory(merged as never);
        return merged as never;
      }
    }
    this.putMemory(full);
    return full;
  }

  async supersede(oldId        , newId        )                {
    this.patchMemory(oldId, { superseded_by: newId });
  }

  /** 软遗忘（Q22 默认档）：降权 + 标 cold，检索不可达；完整流不动 */
  async softForget(id        )                   {
    const it = this.patchMemory(id, { cold: true, w0: 0 });
    if (!it) return false;
    await this.audit({ at: Date.now(), type: 'delete', scope: `${it.scope_type}:${it.scope_id}`, detail: { mode: 'soft', id } });
    return true;
  }

  /** 把完整 L0（含 cold）导出成一份快照文件；用于自动压缩前留底。 */
  async exportArchiveSnapshot(): Promise<{ path: string; files: number; bytes: number }> {
    const outDir = join(this.memoryRoot, 'exports');
    await mkdir(outDir, { recursive: true });
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let ents: Awaited<ReturnType<typeof readdir>>;
      try { ents = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) await walk(full);
        else if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(ent.name)) files.push(full);
      }
    };
    await walk(this.archiveDir);
    const chunks: string[] = [];
    for (const f of files) chunks.push(await readFile(f, 'utf8'));
    const text = chunks.join('');
    const path = join(outDir, `archive-auto-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    await writeFile(path, text, 'utf8');
    return { path, files: files.length, bytes: Buffer.byteLength(text) };
  }

  /** 把某些 L0 原始行按指针脱敏（硬删除/压缩后调用；保留 JSONL 结构，不整库重写）。 */
  async redactArchiveRefs(refs: string[]): Promise<number> {
    const byFile = new Map<string, Set<number>>();
    for (const ref of refs ?? []) {
      const m = /^([0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl)#(\d+)$/.exec(String(ref));
      if (!m) continue;
      const set = byFile.get(m[1]) ?? new Set<number>();
      set.add(Number(m[2]));
      byFile.set(m[1], set);
    }
    let changed = 0;
    for (const [file, seqs] of byFile) {
      const full = join(this.archiveDir, file);
      if (!existsSync(full)) continue;
      const lines = (await readFile(full, 'utf8')).split('\n');
      let touched = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        try {
          const rec = JSON.parse(lines[i]) as { seq?: number; text?: string; redacted?: boolean };
          if (!seqs.has(Number(rec.seq ?? -1))) continue;
          rec.text = '[已按用户要求删除]';
          rec.redacted = true;
          lines[i] = JSON.stringify(rec);
          touched = true;
          changed++;
        } catch { /* 坏行不动 */ }
      }
      if (touched) await writeTextAtomic(full, lines.join('\n'));
    }
    return changed;
  }

  /**
   * 硬删除的备份清理：备份里的 session.jsonl / memory.json 也可能有原文。
   * 只处理默认 backups 目录；找不到就静默跳过，不影响主删除。
   */
  private async redactBackups(refs: string[], memoryId: string): Promise<number> {
    const root = join(this.memoryRoot, 'backups');
    if (!existsSync(root)) return 0;
    const wanted = new Set(
      (refs ?? [])
        .map((r) => /^([0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl)#(\d+)$/.exec(String(r)))
        .filter((m): m is RegExpExecArray => Boolean(m))
        .map((m) => `${m[1]}#${m[2]}`),
    );
    let changed = 0;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: Awaited<ReturnType<typeof readdir>>;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) { stack.push(full); continue; }
        if (!/\.(jsonl|json)$/i.test(ent.name)) continue;
        let text = '';
        try { text = await readFile(full, 'utf8'); } catch { continue; }
        let touched = false;
        if (/\.jsonl$/i.test(ent.name)) {
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (!lines[i].trim()) continue;
            try {
              const rec = JSON.parse(lines[i]) as { file?: string; seq?: number; text?: string; redacted?: boolean };
              const key = `${rec.file ?? ''}#${Number(rec.seq ?? -1)}`;
              if (!wanted.has(key)) continue;
              rec.text = '[已按用户要求删除]';
              rec.redacted = true;
              lines[i] = JSON.stringify(rec);
              touched = true;
              changed++;
            } catch { /* 坏行不动 */ }
          }
          if (touched) await writeTextAtomicSync(full, lines.join('\n'));
        } else {
          try {
            const j = JSON.parse(text) as unknown;
            const walk = (v: unknown): unknown => {
              if (Array.isArray(v)) return v.map(walk);
              if (!v || typeof v !== 'object') return v;
              const o = v as Record<string, unknown>;
              if (String(o.id ?? '') === memoryId) {
                o.text = '[已按用户要求删除]';
                o.redacted = true;
                touched = true;
                changed++;
              }
              for (const k of Object.keys(o)) o[k] = walk(o[k]);
              return o;
            };
            const next = walk(j);
            // 备份清单/记忆片段同样是「状态 JSON」：改成原子写，避免脱敏到一半断电留下半截文件
            if (touched) await writeJsonAtomic(full, next, { pretty: true });
          } catch { /* 非 JSON 不动 */ }
        }
      }
    }
    return changed;
  }

  /** 硬删除（Q22 危险档）：删除检索库，并把对应 L0 原始行脱敏；不是只删派生库。 */
  async hardForget(id        )                   {
    const it = this.getMemory(id);
    if (!it) return false;
    await this.redactArchiveRefs(Array.isArray(it.source_refs) ? it.source_refs : []).catch(() => 0);
    await this.redactBackups(Array.isArray(it.source_refs) ? it.source_refs : [], id).catch(() => 0);
    this.deleteMemory(id);
    await this.appendArchive({
      at: Date.now(),
      role: 'system_event',
      text: '<DELETED:user_request>',
      gated: 'allow',
      scope_type: it.scope_type,
      scope_id: it.scope_id,
      subject_id: it.subject_id,
    });
    await this.audit({ at: Date.now(), type: 'delete', scope: `${it.scope_type}:${it.scope_id}`, detail: { mode: 'hard', id, refs: it.source_refs?.length ?? 0 } });
    return true;
  }

  /**
   * 从完整流（L0）重放重建检索层 —— 真实现（旧版是空壳，注释还指向不存在的 scripts/rebuild-index.mjs）。
   *
   * L0 是唯一事实来源，检索库是派生层：本方法逐日重扫 archive（含 cold/*.gz），把「有长期价值
   * 且未被隐私闸拦下」的原话重新落成 L1 条目。
   *  - 幂等：按 `scope|subject|归一文本` 比对已有条目，命中只补 source_refs / evidence_count；
   *    同一 ref 已入过库则直接跳过，重跑不会长出新副本。
   *  - 可中断：`opts.maxRecords` 或 `opts.shouldStop()` 命中即返回（已写的批次不回滚，可续跑）。
   *  - 有进度：每处理完一天回调一次 onProgress。
   * 注意：这是「索引重建」（结构化落库），不重新调 LLM 提炼。
   */
  async rebuildFromArchive(
    opts: {
      days?: number;
      maxRecords?: number;
      shouldStop?: () => boolean;
      onProgress?: (p: { day: string; done: number; total: number; scanned: number; rebuilt: number; interrupted: boolean }) => void;
    } = {},
  ): Promise<{ scanned: number; rebuilt: number; skipped: number; interrupted: boolean; days: number }> {
    const allDays = await this.archiveDays();
    const days = typeof opts.days === 'number' ? allDays.slice(-Math.max(1, Number(opts.days))) : allDays;
    const maxRecords = Math.max(0, Number(opts.maxRecords ?? 0)) || Number.POSITIVE_INFINITY;
    const existing = await this.scanAllMemory();
    const seen = new Map        ();
    const refSet = new Set        ();
    for (const it of existing) {
      seen.set(memoryKeyOf(it), it);
      for (const r of Array.isArray(it.source_refs) ? it.source_refs : []) refSet.add(String(r));
    }
    let scanned = 0;
    let rebuilt = 0;
    let skipped = 0;
    let interrupted = false;
    let done = 0;
    for (const day of days) {
      const records = await this.readArchiveDay(day);
      for (const rec of records) {
        if (interrupted) break;
        if (rec.event) continue;
        const text = String(rec.text ?? '').trim();
        if (!text || text.length < 4) continue;
        // 隐私闸：被拦下/已脱敏的记录绝不回流进检索库
        if (rec.redacted || String(rec.gated ?? '').startsWith('block')) continue;
        if (rec.role !== 'user' && rec.role !== 'assistant') continue;
        if (isJunkMemoryText(text)) continue;
        scanned++;
        const ref = `${rec.file ?? day}#${rec.seq ?? ''}`;
        if (refSet.has(ref)) {
          skipped++;
          continue;
        }
        const scope_type = String(rec.scope_type ?? 'owner') as ScopeType;
        const scope_id = String(rec.scope_id ?? (scope_type === 'owner' ? 'main' : ''));
        const subject_id = scope_type === 'owner' ? 'owner' : String(rec.subject_id ?? '');
        const at = Number(rec.at ?? Date.now());
        const item: MemoryItem = {
          id: `mem-${randomUUID().slice(0, 8)}`,
          text: text.slice(0, 400),
          kind: String(rec.kind ?? (rec.role === 'user' ? 'episode' : 'cognition')),
          scope_type,
          scope_id,
          visibility: scope_type === 'owner' ? 'owner_only' : 'scope',
          subject_id,
          source_refs: [ref],
          mention_time: at,
          event_time: null,
          valid_range: null,
          w0: 0.5,
          load_bearing: 1,
          cold: false,
          derived: true,
          layer: 'L1',
          created_at: at,
        };
        const key = memoryKeyOf(item);
        const prev = seen.get(key);
        if (prev) {
          prev.source_refs = [...new Set([...(Array.isArray(prev.source_refs) ? prev.source_refs : []), ref])];
          prev.evidence_count = Number(prev.evidence_count ?? 1) + 1;
          this.putMemory(prev);
          refSet.add(ref);
          skipped++;
        } else {
          seen.set(key, item);
          refSet.add(ref);
          this.putMemory(item);
          rebuilt++;
        }
        if (scanned >= maxRecords || (opts.shouldStop ? opts.shouldStop() : false)) {
          interrupted = true;
          break;
        }
      }
      done++;
      try {
        opts.onProgress?.({ day, done, total: days.length, scanned, rebuilt, interrupted });
      } catch {
        /* 进度回调失败不影响重建 */
      }
      if (interrupted) break;
    }
    await this.audit({
      at: Date.now(),
      type: 'config',
      scope: 'storage',
      detail: { action: 'rebuild-from-archive', scanned, rebuilt, skipped, interrupted, days: done },
    }).catch(() => undefined);
    return { scanned, rebuilt, skipped, interrupted, days: done };
  }

  /* ---------------- 人格（Kernel 只能用户写，带快照） ---------------- */

          get kernelFile()         {
    return join(this.personaRoot, 'kernel.json');
  }
          get adaptiveFile()         {
    return join(this.personaRoot, 'adaptive.json');
  }

  /** 每个人格独立的 Adaptive 存档（切换人格不重置） */
  /** L0 轮转：超过 hotDays 天的日分片移到 archive/cold/（只移动不删除）。 */
  async rotateArchive(hotDays = 90) {
    const days = Math.max(30, Math.min(3650, Number(hotDays) || 90));
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const coldDir = join(this.archiveDir, 'cold');
    await mkdir(coldDir, { recursive: true });
    let moved = 0;
    // 只列热区：archiveDays() 现在也会返回冷区条目，对冷区再 readFile 必然失败（白跑一轮）
    let hot                                    = [];
    try {
      hot = (await readdir(this.archiveDir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    } catch {
      hot = [];
    }
    for (const f of hot) {
      if (f.slice(0, 10) >= cutoff) continue;
      try {
        const raw = await readFile(join(this.archiveDir, f));
        await writeFile(join(coldDir, `${f}.gz`), gzipSync(raw));
        await unlink(join(this.archiveDir, f));
        moved++;
      } catch { /* ignore */ }
    }
    return { moved, cutoff, dir: coldDir };
  }

  /**
   * 热区按体积上限压缩：只把「最旧的天」gzip 进 archive/cold/（不删除、仍可查看/导出），
   * 最新 minKeepDays 天保持明文可读。用于「原始存档不能无限累积」的自动压缩。
   */
  async compressArchiveBySize(maxHotBytes: number, minKeepDays = 14) {
    const budget = Math.max(8 * 1024 * 1024, Number(maxHotBytes) || 0);
    const coldDir = join(this.archiveDir, 'cold');
    await mkdir(coldDir, { recursive: true });
    let hot: string[] = [];
    try {
      hot = (await readdir(this.archiveDir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    } catch {
      hot = [];
    }
    const sizes = new Map<string, number>();
    let total = 0;
    for (const f of hot) {
      try {
        const s = (await stat(join(this.archiveDir, f))).size;
        sizes.set(f, s);
        total += s;
      } catch {
        /* 单个文件读不到就跳过 */
      }
    }
    if (total <= budget) return { moved: 0, total, budget, kept: hot.length };
    const keep = new Set(hot.slice(-Math.max(1, Number(minKeepDays) || 14)));
    let moved = 0;
    for (const f of hot) {
      if (total <= budget) break;
      if (keep.has(f)) continue;
      try {
        const raw = await readFile(join(this.archiveDir, f));
        await writeFile(join(coldDir, `${f}.gz`), gzipSync(raw));
        await unlink(join(this.archiveDir, f));
        total -= sizes.get(f) ?? 0;
        moved++;
      } catch {
        /* 压缩失败就留明文，下次再试 */
      }
    }
    return { moved, total, budget, kept: Math.max(1, Number(minKeepDays) || 14) };
  }

  adaptiveFileFor(personaId = '')         {
    return personaId ? join(this.personaRoot, `adaptive.${personaId}.json`) : this.adaptiveFile;
  }

  /** 当前生效的人格预设 id（applyPreset 写在 runtime/creator-address.json；缺省空 = 未切过） */
  async currentPersona()                  {
    try {
      const raw = await readFile(join(this.runtimeDir, 'creator-address.json'), 'utf8');
      return String((JSON.parse(raw)                       ).preset ?? '');
    } catch {
      return '';
    }
  }

  async loadKernel()                                   {
    if (!existsSync(this.kernelFile)) return {};
    // kernel.json 坏掉时留证 + 记审计，回 {}（调用方 validateKernel 会补默认值），不再整条链路抛
    const r = await readJsonSafe(this.kernelFile, () => ({}), {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'kernel-corrupt', file: basename(this.kernelFile), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data                           ;
  }

  async saveKernel(next                         )                {
    const prev = existsSync(this.kernelFile) ? await readFile(this.kernelFile, 'utf8') : '{}';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const snapFile = join(this.personaRoot, 'snapshots', `kernel-${stamp}.json`);
    try {
      await writeJsonAtomic(snapFile, prev ? JSON.parse(prev) : {}, { pretty: true });
    } catch {
      // 旧 kernel 自己就是坏的：快照按原字节留证，别让「保存」跟着失败
      await mkdir(dirname(snapFile), { recursive: true });
      await writeFile(snapFile, prev, 'utf8');
    }
    await writeJsonAtomic(this.kernelFile, next, { pretty: true });
  }

  async loadAdaptive(personaId = '')                                  {
    const f = this.adaptiveFileFor(personaId);
    const file = existsSync(f) ? f : this.adaptiveFile;
    if (!existsSync(file)) return {};
    const r = await readJsonSafe(file, () => ({}), {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'adaptive-corrupt', file: basename(file), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data                          ;
  }

  async saveAdaptive(data                        , personaId = '')                {
    await mkdir(this.personaRoot, { recursive: true });
    await writeJsonAtomic(this.adaptiveFileFor(personaId), data, { pretty: true });
  }

  /* ---------------- 运行时状态（情绪 / 驱力） ---------------- */

          get stateFile()         {
    return join(this.runtimeDir, 'state.json');
  }

  /** 当前人格 id（读 runtime/creator-address.json 的 preset；无则 default） */
          async stateKey()                  {
    try {
      const raw = await readFile(join(this.runtimeDir, 'creator-address.json'), 'utf8');
      const id = String((JSON.parse(raw)                       ).preset ?? '').trim();
      return id || 'default';
    } catch {
      return 'default';
    }
  }

  /** 情绪/驱力状态按人格物理隔离：runtime/state.<persona>.json（切人格立刻换一套） */
          async stateFileFor()                  {
    const key = await this.stateKey();
    return join(this.runtimeDir, `state.${key.replace(/[^\w.-]+/g, '_')}.json`);
  }

  async loadState()                                          {
    const file = await this.stateFileFor();
    if (existsSync(file)) {
      // 状态文件被写坏时：备份成 .corrupt-<ts>、回 null（上层用 emptyState()），并记一条审计
      const r = await readJsonSafe(file, () => null, {
        onCorrupt: ({ corruptPath, error }) => {
          void this.audit({
            at: Date.now(),
            type: 'error',
            scope: 'storage',
            detail: { action: 'state-corrupt', file: basename(file), backup: basename(corruptPath), error },
          });
        },
      });
      return r.data                           ;
    }
    // 老数据迁移：只在该人格状态文件不存在时把 legacy state.json 拷一份（不删原文件）
    if (existsSync(this.stateFile)) {
      const legacy = await readJsonSafe(this.stateFile, () => null);
      if (legacy.data && typeof legacy.data === 'object') {
        await writeJsonAtomic(file, legacy.data);
        return legacy.data                           ;
      }
    }
    return null;
  }

  async saveState(state                         )                {
    // 原子写：断电/被 kill 时不会留下半截 state.<persona>.json
    await writeJsonAtomic(await this.stateFileFor(), state, { pretty: false });
  }

  /* ---------------- 审计（只记类别与计数） ---------------- */

  private lastAuditPruneAt = 0;

  /**
   * 审计保留策略（旧版写死 2 天，且只靠 PERSONA_AUDIT_KEEP_DAYS 覆盖 —— 线上没人配，等于永远只看两天）。
   * 现在读设置：
   *   - `audit.keepDays`（默认 90）：按 **UTC 日期**滚动，超过天数的整日文件删掉；
   *   - `audit.maxMB`（默认 64）：保留期内总占用仍超预算时，从最旧的一天开始删，直到回到预算内。
   * 滚动失败只记日志、绝不抛（审计写不进去不该让主流程崩）。
   */
  private async pruneAudit(): Promise<void> {
    const now = Date.now();
    if (now - this.lastAuditPruneAt < 6 * 3600_000) return;
    this.lastAuditPruneAt = now;
    try {
      const values = await this.storedValues();
      const keepDays = Math.max(1, Number(values['audit.keepDays'] ?? process.env.PERSONA_AUDIT_KEEP_DAYS ?? 90) || 90);
      const maxBytes = Math.max(1, Number(values['audit.maxMB'] ?? 64) || 64) * 1024 * 1024;
      const cutoff = now - keepDays * 86_400_000;
      const files = (await readdir(this.auditDir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
      const alive                                    = [];
      for (const f of files) {
        const dayEnd = Date.parse(f.slice(0, 10) + 'T23:59:59Z');
        // 时间解析不出来就保留（宁可多留，不可误删）
        if (!isFinite(dayEnd) || dayEnd >= cutoff) {
          alive.push(f);
          continue;
        }
        await unlink(join(this.auditDir, f)).catch((e: unknown) => {
          process.stderr.write(`[audit] prune ${f} failed: ${String((e as Error)?.message ?? e)}\n`);
        });
      }
      // 天数是硬约束，体积是软约束：超预算时从最旧的活着的那天开始删
      let total = 0;
      const sizes = new Map        ();
      for (const f of alive) {
        try {
          const s = (await stat(join(this.auditDir, f))).size;
          sizes.set(f, s);
          total += s;
        } catch {
          sizes.set(f, 0);
        }
      }
      for (const f of alive) {
        if (total <= maxBytes) break;
        const s = Number(sizes.get(f) ?? 0);
        try {
          await unlink(join(this.auditDir, f));
          total -= s;
        } catch (e) {
          process.stderr.write(`[audit] prune-by-size ${f} failed: ${String((e as Error)?.message ?? e)}\n`);
        }
      }
    } catch (e) {
      // 目录读不到/设置读不到都只记日志：审计是旁路，不能反过来打挂主流程
      process.stderr.write(`[audit] prune skipped: ${String((e as Error)?.message ?? e)}\n`);
    }
  }

  async audit(ev: { at: number; type: string; scope: string; detail?: unknown }): Promise<void> {
    const day = new Date(ev.at).toISOString().slice(0, 10);
    const file = join(this.auditDir, `${day}.jsonl`);
    await this.pruneAudit();
    // 2026-11-21：审计是**长期留在盘上、还会被导出排障**的文件，密钥不能靠「写的人小心」。
    // 统一过一遍密钥护栏：已知 key 精确替换、像 key 的形态也遮掉。
    const safe = redactAny(ev, this.memoryRoot) as typeof ev;
    await appendFile(file, JSON.stringify(safe) + '\n', 'utf8');
    // 单日文件上限 12MB：超了就把前半段丢掉，只留最近一半（失败提示不靠翻旧账，靠「此刻」）
    try {
      const st = await stat(file);
      if (st.size > 12 * 1024 * 1024) {
        const all = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
        const keep = all.slice(Math.floor(all.length / 2));
        // 原子写：滚动截断时进程被杀也不会留下半截审计文件
        await writeTextAtomic(file, keep.join('\n') + '\n');
      }
    } catch { /* 尺寸检查失败不影响写入 */ }
  }

  async readAudit(limit = 200)                        {
    if (!existsSync(this.auditDir)) return [];
    const files = (await readdir(this.auditDir)).filter((f) => f.endsWith('.jsonl')).sort().reverse();
    const out               = [];
    for (const f of files) {
      const lines = (await readFile(join(this.auditDir, f), 'utf8')).split('\n').filter(Boolean);
      for (const l of lines.reverse()) {
        // 坏行跳过：审计文件被写坏不该让设置页/诊断接口整体 500
        try {
          out.push(JSON.parse(l)              );
        } catch {
          continue;
        }
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /* ---------------- Person 主档 + 场景档案 ---------------- */

          get personFile()         {
    return join(this.memoryDir, 'persons.json');
  }

  async loadPersons()                                         {
    const file = this.personFile;
    if (existsSync(file)) {
      // 坏主档：备份 + 审计，然后继续走 cards 兜底（旧实现只是悄悄 catch 掉，现场没有痕迹）
      const r = await readJsonSafe(file, () => null, {
        onCorrupt: ({ corruptPath, error }) => {
          void this.audit({
            at: Date.now(),
            type: 'error',
            scope: 'storage',
            detail: { action: 'persons-corrupt', file: basename(file), backup: basename(corruptPath), error },
          });
        },
      });
      if (r.data && typeof r.data === 'object') return r.data                                 ;
    }
    // 兼容旧结构：真实人物卡在 persons/cards.json，而这里读 memory/persons.json。
    // 主档缺失时从卡片合成 familiarity，避免遗忘/主动/身份整条链路空转。
    try {
      const cardFile = join(this.memoryRoot, 'persons', 'cards.json');
      if (!existsSync(cardFile)) return {};
      const raw = JSON.parse(await readFile(cardFile, 'utf8')) as { cards?: Array<Record<string, unknown>> };
      const out: Record<string, unknown> = {};
      for (const c of Array.isArray(raw?.cards) ? raw.cards : []) {
        const uid = String(c?.uid ?? '').trim();
        if (!uid) continue;
        const interactions = Number(c?.interactionCount ?? 0);
        const isCreator = c?.relationshipType === 'creator';
        const isOwner = uid === 'owner';
        out[uid] = {
          id: uid,
          platform: String(c?.platform ?? ''),
          aliases: Array.isArray(c?.aliases) ? c.aliases : [],
          first_seen: Number(c?.firstSeenAt ?? Date.now()),
          last_seen: Number(c?.lastSeenAt ?? Date.now()),
          // 创建者/owner 永远不是陌生人；其他人按互动次数推到 0~1。
          familiarity: isCreator || isOwner ? 1 : Math.min(1, Math.max(0.05, interactions / 20)),
          relation: isCreator || isOwner ? 'creator' : 'unknown',
          scene_profiles: {},
        };
      }
      return out                                 ;
    } catch {
      return {};
    }
  }

  async upsertPerson(p               )                {
    const all = await this.loadPersons();
    all[p.id] = p;
    await writeJsonAtomic(this.personFile, all, { pretty: true });
  }

  async savePersons(all                               )                {
    await writeJsonAtomic(this.personFile, all, { pretty: true });
  }

          get togglesFile()         {
    return join(this.runtimeDir, 'proactive-toggles.json');
  }

  /** 会话级主动分闸：未登记过的会话一律视为关闭（与文档“新出现自动登记为关”一致） */
  async loadSessionToggles()                                   {
    if (!existsSync(this.togglesFile)) return {};
    const r = await readJsonSafe(this.togglesFile, () => ({}), {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'session-toggles-corrupt', file: basename(this.togglesFile), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data                           ;
  }

  async saveSessionToggles(all                         )                {
    await writeJsonAtomic(this.togglesFile, all, { pretty: true });
  }

  /* ---------------- 素材库（只存平台引用） ---------------- */

          get stickerFile()         {
    return join(this.mediaDir, 'stickers.json');
  }

  async loadStickers()                     {
    if (!existsSync(this.stickerFile)) return [];
    const r = await readJsonSafe(this.stickerFile, () => []               , {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'stickers-corrupt', file: basename(this.stickerFile), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data             ;
  }

  async saveStickers(list           )                {
    await writeJsonAtomic(this.stickerFile, list, { pretty: true });
  }

  /* ---------------- 媒体文字条目（原件不落盘） ---------------- */

          get mediaEntryFile()         {
    return join(this.memoryDir, 'media_entries.json');
  }

  async loadMediaEntries()                        {
    if (!existsSync(this.mediaEntryFile)) return [];
    const r = await readJsonSafe(this.mediaEntryFile, () => []                , {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'media-entries-corrupt', file: basename(this.mediaEntryFile), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data                ;
  }

  async addMediaEntry(e                        )                      {
    const list = await this.loadMediaEntries();
    const full = { ...e, id: randomUUID() }              ;
    list.push(full);
    await writeJsonAtomic(this.mediaEntryFile, list, { pretty: true });
    return full;
  }

  /* ---------------- 会话与备份相关路径 ---------------- */

  get backupsRoot()         {
    return join(this.memoryRoot, 'backups');
  }

  get sessionBackupsDir()         {
    return join(this.backupsRoot, 'sessions');
  }

  get sessionsFile()         {
    return join(this.memoryDir, 'sessions.json');
  }

  /** 会话注册表（标题、平台、首末时间、是否已删） */
  async loadSessions()                         {
    if (!existsSync(this.sessionsFile)) return [];
    const r = await readJsonSafe(this.sessionsFile, () => []                 , {
      onCorrupt: ({ corruptPath, error }) => {
        void this.audit({
          at: Date.now(),
          type: 'error',
          scope: 'storage',
          detail: { action: 'sessions-corrupt', file: basename(this.sessionsFile), backup: basename(corruptPath), error },
        });
      },
    });
    return r.data                 ;
  }

  async saveSessions(list               )                {
    // 原实现 tmp 写死 `.tmp`，并发两个写会互相覆盖；改走公共原子写（tmp 带 pid+随机）
    await writeJsonAtomic(this.sessionsFile, list, { pretty: true });
  }

  /** 删除会话时：把该作用域的派生记忆全部置冷（检索不可达），返回被置冷的条目 */
  async coldMemoryByScope(scopeType           , scopeId        )                        {
    const items = this.memoryByScope(scopeType, scopeId, 2000);
    const hit               = [];
    for (const it of items) {
      if (!it.cold) {
        const next = this.patchMemory(it.id, { cold: true, w0: 0 });
        if (next) hit.push(next);
      }
    }
    return hit;
  }

  /** 恢复时把记忆条目原样写回（保留 id / 权重 / 来源指针，重建可追溯） */
  async restoreMemoryItems(list              )                  {
    let n = 0;
    for (const it of list) {
      this.putMemory({ ...it, cold: false });
      n++;
    }
    return n;
  }

  async saveMediaFiles(list              )                {
    await writeJsonAtomic(this.mediaEntryFile, list, { pretty: true });
  }

  /* ---------------- 评论区临时库（TTL 到期物理删除） ---------------- */

  async addCommentTemp(rec                         )                {
    await appendFile(join(this.commentTempDir, 'temp.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
  }

  async purgeExpiredCommentTemp(ttlHours = 48)                  {
    const p = join(this.commentTempDir, 'temp.jsonl');
    if (!existsSync(p)) return 0;
    const now = Date.now();
    const lines = (await readFile(p, 'utf8')).split('\n').filter(Boolean);
    const keep           = [];
    let dropped = 0;
    for (const l of lines) {
      let r                    ;
      try {
        r = JSON.parse(l)                  ;
      } catch {
        // 坏行直接丢弃（临时库是按 TTL 清理的缓存，不值得留证）
        dropped++;
        continue;
      }
      if (now - Number(r.at ?? 0) > ttlHours * 3600_000) dropped++;
      else keep.push(l);
    }
    if (dropped) {
      await writeTextAtomic(p, keep.join('\n') + (keep.length ? '\n' : ''));
      await this.audit({ at: now, type: 'delete', scope: 'comment_temp', detail: { purged: dropped, ttlHours } });
    }
    return dropped;
  }
}

/* ---------------- 会话标识与元数据 ---------------- */

/**
 * 「从 L0 重建检索库」的成品入口（给 console/server 接 POST 用，owner 侧接线）：
 *
 *   const r = await rebuildMemoryIndex(memoryRoot, { days: 30 });
 *   // → { scanned, rebuilt, skipped, interrupted, days }
 *
 * 与 `store.rebuildFromArchive()` 同一实现，只是把 Store 的打开/关闭包好，
 * 调用方不需要知道 personaRoot 从哪来（缺省 memoryRoot/persona）。
 */
export async function rebuildMemoryIndex(
  memoryRoot: string,
  opts: {
    personaRoot?: string;
    days?: number;
    maxRecords?: number;
    shouldStop?: () => boolean;
    onProgress?: (p: { day: string; done: number; total: number; scanned: number; rebuilt: number; interrupted: boolean }) => void;
  } = {},
): Promise<{ scanned: number; rebuilt: number; skipped: number; interrupted: boolean; days: number }> {
  const store = await Store.open(memoryRoot, opts.personaRoot);
  try {
    const { personaRoot: _personaRoot, ...rest } = opts;
    return await store.rebuildFromArchive(rest);
  } finally {
    store.close();
  }
}

                              
             
                
                        
                   
                    
                     
                     
                             
                         
 

/** 一条归档记录属于哪个会话（旧数据没有 session_id 时按 scope 推断） */
export function sessionOf(r                                                                  )         {
  return r.session_id ?? r.scope_type + ':' + r.scope_id;
}
