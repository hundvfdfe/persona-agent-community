import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'debug-traces.jsonl';
const CAP = 200;

export async function appendTrace(runtimeDir: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await mkdir(runtimeDir, { recursive: true });
    // 2026-11-21：用户可能在聊天里把 key 发过来（"帮我配一下这个"），这条 trace 会被一直留在盘上。
    // 落盘前统一过密钥护栏。
    const mod = await import('./secretguard.ts').catch(() => null);
    const root = runtimeDir.replace(/[\\/]runtime$/i, '');
    const safe = mod ? mod.redactAny(entry, root) : entry;
    await appendFile(join(runtimeDir, FILE), JSON.stringify(safe) + '\n', 'utf8');
  } catch {
    /* 调试记录失败不影响主流程 */
  }
}

export async function readTraces(runtimeDir: string, limit = 20): Promise<Array<Record<string, unknown>>> {
  const f = join(runtimeDir, FILE);
  if (!existsSync(f)) return [];
  try {
    const lines = (await readFile(f, 'utf8')).split('\n').filter(Boolean);
    return lines.slice(-Math.min(CAP, Math.max(limit, 1))).reverse().map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}
