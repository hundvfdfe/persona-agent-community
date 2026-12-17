/**
 * 抽取待办队列（P1 遗留）：模型卡死/断连时本轮原话绝不丢。
 *
 * - 先尝试：模型抽取 → 本地模型重载后重试一次；
 * - 仍失败：**规则兜底**先入库（标记 fallback_rule/model_used=false），并把原话写入待办；
 * - 后台重试：模型恢复后重新抽取，新事实 supersede 旧的兜底条目，再出队。
 *
 * 存储：<runtime>/extract-pending.jsonl（只追加；完成写 extract-done.jsonl 以便审计与去重）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PendingExtract {
  id: string;
  at: number;
  text: string;
  scopeType: string;
  scopeId: string;
  subjectId: string;
  sessionId: string;
  /** 兜底写入的记忆 id（成功后用来 supersede） */
  fallbackIds: string[];
  attempts: number;
}

const fileOf = (runtimeDir: string) => join(runtimeDir, 'extract-pending.jsonl');

function readAll(runtimeDir: string): PendingExtract[] {
  const f = fileOf(runtimeDir);
  if (!existsSync(f)) return [];
  const out: PendingExtract[] = [];
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as PendingExtract); } catch { /* skip */ }
  }
  const seen = new Set<string>();
  return out.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

function writeAll(runtimeDir: string, items: PendingExtract[]): void {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(fileOf(runtimeDir), items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : ''), 'utf8');
}

export function enqueuePending(runtimeDir: string, item: Omit<PendingExtract, 'id' | 'attempts'> & { id?: string; attempts?: number }): PendingExtract {
  const all = readAll(runtimeDir);
  if (all.some((x) => x.text === item.text && x.scopeId === item.scopeId && Date.now() - x.at < 6 * 3600_000)) {
    const hit = all.find((x) => x.text === item.text)!;
    return hit;
  }
  const rec: PendingExtract = { ...item, id: item.id ?? `em-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, attempts: item.attempts ?? 0 };
  mkdirSync(runtimeDir, { recursive: true });
  appendFileSync(fileOf(runtimeDir), JSON.stringify(rec) + '\n', 'utf8');
  return rec;
}

export function pendingList(runtimeDir: string): PendingExtract[] {
  return readAll(runtimeDir);
}

export function pendingRemove(runtimeDir: string, id: string): void {
  writeAll(runtimeDir, readAll(runtimeDir).filter((x) => x.id !== id));
}

/**
 * 失败计数：抽取失败/空结果时调用，避免同一条永远卡在队头。
 * 返回累计失败次数；调用方在 >=3 次时 pendingRemove。
 */
export function pendingBump(runtimeDir: string, id: string): number {
  const all = readAll(runtimeDir);
  const hit = all.find((x) => x.id === id);
  if (!hit) return 0;
  hit.attempts = Math.max(0, Number(hit.attempts ?? 0)) + 1;
  writeAll(runtimeDir, all);
  return hit.attempts;
}

/** 本地模型重载（只对 localhost；命令可用 provider.reloadCommand / lms） */
let lastReloadAt = 0;
export async function tryReloadLocalModel(baseUrl: string, model: string, reloadCommand = ''): Promise<{ ok: boolean; detail: string }> {
  // 夹具/桩模型不要重载（重载毫无意义，还会把一轮回复卡 60 秒）
  if (/stub|smoke|mock/i.test(String(model ?? ''))) return { ok: false, detail: 'skip_stub_model' };
  // 冷却：一轮超时后紧接着下一轮又去 lms load，会把每次回复都拖住；3 分钟内只重载一次
  if (Date.now() - lastReloadAt < 180_000) return { ok: false, detail: 'reload_cooldown' };
  lastReloadAt = Date.now();
  const host = (() => { try { return new URL(baseUrl).hostname; } catch { return ''; } })();
  if (!host || !['127.0.0.1', 'localhost', '::1'].includes(host)) return { ok: false, detail: 'not_local' };
  const { spawn } = await import('node:child_process');
  const cmd = String(reloadCommand || '').trim() || `lms load ${JSON.stringify(model)}`;
  return await new Promise((resolve) => {
    try {
      const p = spawn(cmd, { shell: true, windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } resolve({ ok: false, detail: 'reload_timeout' }); }, 60_000);
      p.on('exit', (code) => { clearTimeout(timer); resolve({ ok: code === 0, detail: `reload_exit_${code}` }); });
      p.on('error', () => { clearTimeout(timer); resolve({ ok: false, detail: 'reload_spawn_error' }); });
    } catch (e) {
      resolve({ ok: false, detail: e instanceof Error ? e.message.slice(0, 80) : 'reload_failed' });
    }
  });
}

/** 规则兜底：模型不可用时也先落库（宁可先记下，之后再让模型 refine） */
export function ruleFallbackFacts(text: string): Array<{ text: string; kind: 'fact' | 'preference' | 'constraint' | 'commitment' | 'event'; location: boolean }> {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length < 4) return [];
  const clauses = clean.split(/[。！？!?；;，,]/).map((x) => x.trim()).filter((x) => x.length >= 4).slice(0, 6);
  const out: Array<{ text: string; kind: 'fact' | 'preference' | 'constraint' | 'commitment' | 'event'; location: boolean }> = [];
  for (const c of clauses) {
    const t = c.length > 60 ? c.slice(0, 60) : c;
    const kind = /(喜欢|爱|讨厌|不喜欢|习惯|一般)/.test(t) ? 'preference'
      : /(必须|不能|不许|底线)/.test(t) ? 'constraint'
      : /(要|会|打算|准备|计划)/.test(t) ? 'commitment'
      : /(今天|昨天|刚才|那次)/.test(t) ? 'event'
      : 'fact';
    out.push({ text: t, kind, location: /(在|去|到)[^。！？]{1,10}/.test(t) });
  }
  const seen = new Set<string>();
  return out.filter((f) => (seen.has(f.text) ? false : (seen.add(f.text), true)));
}
