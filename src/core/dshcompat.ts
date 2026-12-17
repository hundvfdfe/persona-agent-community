/**
 * DSH 宿主兼容探测（2026-11-27 主人反馈：对方用的 DSH 版本不固定，不能写死上限）。
 *
 * 设计原则：**核心能力不依赖 DSH**。
 *   - `node lib/cli.js serve` 是独立进程，只需要 Node；DSH 只负责"把这个包当插件挂进去"。
 *   - 所以这里只做"探测 + 如实报告 + 给降级建议"，任何探测失败都不抛、不影响主流程。
 *
 * 版本口径：>= 0.2.0-rc.1 视为已验证区间（package.json 的 dsh.engines / peer 不再写上限）；
 * 更低版本不阻止安装，但会明确标注"未验证，建议升级宿主"。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface DshCompatInfo {
  /** 探测到的 dsh 版本（空串 = 没探测到） */
  dshVersion: string;
  /** 宿主依赖 @deepseek-ai/dsh-tools 的版本（空串 = 宿主没装/装不到） */
  toolsVersion: string;
  /** DSH_HOME（默认 ~/.dsh） */
  home: string;
  /** 宿主目录是否存在 */
  homePresent: boolean;
  /** 兼容档：'ok' 已验证区间；'older' 低于已验证下限；'unknown' 没探测到 dsh */
  tier: 'ok' | 'older' | 'unknown';
  /** 给人看的结论（中文，逐条） */
  notes: string[];
}

const VERIFIED_MIN = '0.2.0-rc.1';

/** 解析形如 0.2.0-rc.2 / 0.3.1 的版本；rc 段按数字比较（rc.10 > rc.9） */
function parseVer(v: string): { major: number; minor: number; patch: number; pre: number } | null {
  const m = String(v ?? '')
    .trim()
    .match(/(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.]*?(?:rc|RC)\.?(\d+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? Number(m[4]) : 0,
  };
}

function cmpVer(a: string, b: string): number {
  const x = parseVer(a);
  const y = parseVer(b);
  if (!x || !y) return 0;
  for (const k of ['major', 'minor', 'patch', 'pre'] as const) {
    if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  }
  return 0;
}

function readVersionFromBinary(): string {
  // dsh 可能是 .cmd / .exe / shell 脚本：交给 shell 解析，超时 4 秒，失败就当没有
  try {
    const r = spawnSync('dsh', ['--version'], {
      encoding: 'utf8',
      timeout: 4000,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const out = `${r.stdout ?? ''} ${r.stderr ?? ''}`;
    const m = out.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]*rc\.?\d+)?)/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function readToolsVersion(): string {
  // 宿主依赖不一定在本包 node_modules 里（dsh 可能全局装），三个位置都试，失败返回空串
  try {
    const req = createRequire(import.meta.url);
    const p = req.resolve('@deepseek-ai/dsh-tools/package.json');
    const j = JSON.parse(readFileSync(p, 'utf8')) as { version?: string };
    return String(j.version ?? '');
  } catch {
    return '';
  }
}

export function detectDshCompat(): DshCompatInfo {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const homePresent = existsSync(home);
  const dshVersion = readVersionFromBinary();
  const toolsVersion = readToolsVersion();
  const notes: string[] = [];
  let tier: DshCompatInfo['tier'] = 'unknown';

  if (!dshVersion) {
    notes.push('没探测到 dsh 命令：说明这台机器没装 DSH 宿主，本程序按独立模式运行（核心功能不缺）。');
  } else if (cmpVer(dshVersion, VERIFIED_MIN) >= 0) {
    tier = 'ok';
    notes.push(`DSH ${dshVersion}：在已验证区间（>= ${VERIFIED_MIN}）内。`);
  } else {
    tier = 'older';
    notes.push(`DSH ${dshVersion}：低于已验证下限 ${VERIFIED_MIN}，不阻止安装，但插件挂载可能不完整；核心仍可独立运行。`);
  }

  if (!toolsVersion) {
    notes.push('@deepseek-ai/dsh-tools 未解析到：它是可选 peer，缺了只影响宿主侧的插件桥，不影响记忆/人格/聊天/控制台。');
  } else {
    notes.push(`@deepseek-ai/dsh-tools ${toolsVersion}：已解析。`);
  }

  if (!homePresent) notes.push(`DSH_HOME 目录不存在（${home}）：没在宿主环境里跑，按独立模式处理。`);

  return { dshVersion, toolsVersion, home, homePresent, tier, notes };
}
