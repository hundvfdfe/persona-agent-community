/**
 * 主观能动性 + 平台1多模态的纯逻辑层（可测试、无副作用）：
 * - 连发拆句（2-3 条、1-2s 间隔配置）
 * - 15% 纯表情包决策
 * - 平台1三级配图（素材库 → ComfyUI 回调 → 合规网图回调）
 * - 平台1发送优先级（platform1-im 主链路 → 备用）
 * - 简介/评论硬限额
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BurstOptions {
  enabled?: boolean;
  maxParts?: number;
  minChars?: number;
  arousal?: number;
  arousalTrigger?: number;
}

/** 长回复/情绪激动 → 拆成 2-3 条短句（句末标点切，保底长度） */
export function splitBurst(text: string, opts: BurstOptions = {}): string[] {
  const t = String(text ?? '').trim();
  if (!t) return [];
  const enabled = opts.enabled !== false;
  const maxParts = Math.max(1, Math.min(3, Number(opts.maxParts ?? 3)));
  const minChars = Math.max(20, Number(opts.minChars ?? 90));
  const arousal = Number(opts.arousal ?? 0);
  const trigger = Number(opts.arousalTrigger ?? 0.55);
  if (!enabled || maxParts < 2) return [t];
  if (t.length < minChars && arousal < trigger) return [t];
  const parts: string[] = [];
  let buf = '';
  for (const ch of t) {
    buf += ch;
    if (/[。！？!?；;~～]/u.test(ch) && buf.trim().length >= 12) {
      parts.push(buf.trim());
      buf = '';
    }
    if (parts.length >= maxParts - 1) break;
  }
  if (buf.trim()) parts.push(buf.trim());
  // 最后一段若太长，合并进前一段，避免「半句话」单独发
  if (parts.length > 1 && parts[parts.length - 1].length < 8) {
    parts[parts.length - 2] += parts.pop();
  }
  return parts.slice(0, maxParts);
}

/** 分段发送间隔（ms）：1–2 秒随机 */
export function burstDelayMs(rand = Math.random): number {
  return 1000 + Math.floor(rand() * 1001);
}

/** 纯表情包单发决策（默认 15%），返回 true 表示本轮不发文字 */
export function stickerOnlyRoll(prob = 0.15, rand = Math.random): boolean {
  return rand() < Math.max(0, Math.min(1, prob));
}

/** 平台1发送优先级：platform1-im 在线则走主链路，否则备用通道；永不静默 */
export function platform1SendOrder(imOnline: boolean): Array<'platform1-im' | 'fallback'> {
  return imOnline ? ['platform1-im', 'fallback'] : ['fallback'];
}

/** 本地日期键（「一天」按用户所在地算，不用 UTC：UTC 零点在中国是早上 8 点，会把一天切错） */
export function localDayKey(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 读每日限额状态（不占用；诊断/测试用） */
export function quotaPeek(runtimeDir: string, key: string, now = Date.now()): { day: string; count: number; lastAt: number } {
  const file = join(runtimeDir, `quota-${key}.json`);
  let st: { day?: string; count?: number; lastAt?: number } = {};
  try { st = JSON.parse(readFileSync(file, 'utf8')) as typeof st; } catch { /* ignore */ }
  const day = localDayKey(now);
  if (st.day !== day) return { day, count: 0, lastAt: 0 };
  return { day, count: Number(st.count ?? 0), lastAt: Number(st.lastAt ?? 0) };
}

/** 每日硬限额（跨进程持久化）：key 独立的 JSON 文件，超限返回 false */
export function quotaAllow(runtimeDir: string, key: string, perDay: number, cooldownMs = 0, now = Date.now()): boolean {
  const file = join(runtimeDir, `quota-${key}.json`);
  let st: { day?: string; count?: number; lastAt?: number } = {};
  try { st = JSON.parse(readFileSync(file, 'utf8')) as typeof st; } catch { /* ignore */ }
  const day = localDayKey(now);
  if (st.day !== day) st = { day, count: 0, lastAt: 0 };
  if (cooldownMs > 0 && now - Number(st.lastAt ?? 0) < cooldownMs) return false;
  if (Number(st.count ?? 0) >= perDay) return false;
  st.count = Number(st.count ?? 0) + 1;
  st.lastAt = now;
  try { writeFileSync(file, JSON.stringify(st), 'utf8'); } catch { /* ignore */ }
  return true;
}

/** 发送失败时回退一次配额（避免「没发出去却算用掉」） */
export function quotaRelease(runtimeDir: string, key: string, now = Date.now()): void {
  const file = join(runtimeDir, `quota-${key}.json`);
  let st: { day?: string; count?: number; lastAt?: number } = {};
  try { st = JSON.parse(readFileSync(file, 'utf8')) as typeof st; } catch { return; }
  if (st.day !== localDayKey(now)) return;
  st.count = Math.max(0, Number(st.count ?? 0) - 1);
  try { writeFileSync(file, JSON.stringify(st), 'utf8'); } catch { /* ignore */ }
}

/**
 * 三级配图（旧版单次入口）：素材库 → comfy（回调）→ 合规网图（回调）；全空则返回 ''。
 * 新代码统一走 agency.pickMomentImage（按 PAD/驱力/人设决定级别顺序、素材库人设加权与避免重复）；
 * 这里保留是为了兼容旧调用/独立脚本，行为不变。
 */
export async function pickTieredMomentImage(opts: {
  mediaRoot: string;
  prompt: string;
  comfy?: () => Promise<string>;
  online?: () => Promise<string>;
}): Promise<{ path: string; tier: 'gallery' | 'comfy' | 'online' | 'none' }> {
  const base = join(opts.mediaRoot, 'media_library');
  try {
    const files: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { walk(p, depth + 1); continue; }
        if (/\.(png|jpe?g|webp)$/i.test(name) && statSync(p).size > 8 * 1024) files.push(p);
      }
    };
    if (existsSync(base)) walk(base, 0);
    if (files.length) return { path: files[Math.floor(Math.random() * files.length)], tier: 'gallery' };
  } catch { /* ignore */ }
  if (opts.comfy) {
    try { const p = await opts.comfy(); if (p) return { path: p, tier: 'comfy' }; } catch { /* ignore */ }
  }
  if (opts.online) {
    try { const p = await opts.online(); if (p) return { path: p, tier: 'online' }; } catch { /* ignore */ }
  }
  return { path: '', tier: 'none' };
}
