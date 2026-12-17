/**
 * 命令模板连接器（把任意外部工具接进来）
 *
 * 内核只做一件事：把 job 填进你写的命令模板，spawn 出去，解析回执。
 * 具体调什么工具、怎么调，完全由使用者自己决定；本仓库不包含、不推荐任何具体命令。
 *
 * 启用方式（任选，后者优先）：
 *   connectors/command/config.json      ← 推荐：每台机器改自己的这一份（已在 .gitignore 里，不会误提交）
 *   环境变量 PERSONA_PUBLISH_COMMAND / _VIDEO / _IMAGE / _TEXT
 *
 * config.json 形如：
 *   { "command": "", "video": "", "image": "", "text": "", "timeoutSec": 600, "cwd": "" }
 *   键名与环境变量一一对应；env 有值时覆盖文件里的同名项。
 *
 * 占位符（执行前替换）：
 *   {{file}} {{files}} {{kind}} {{title}} {{text}} {{tags}} {{scheduleAt}} {{dryRun}} {{outbox}}
 *
 * 回执约定（stdout 最后一行）：
 *   {"ok":true,"url":"...","at":1700000000000}
 *   没有 JSON 也不致命：按退出码判定（0=成功）。
 *
 * 安全提醒：模板由使用者填写，本连接器只做字符串替换 + spawn，不拼协议、不存凭据。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = process.env.PERSONA_CONNECTOR_COMMAND_CONFIG || join(HERE, 'config.json');

function loadConfig() {
  try {
    if (!existsSync(CONFIG_FILE)) return { data: {}, file: CONFIG_FILE, found: false };
    return { data: JSON.parse(readFileSync(CONFIG_FILE, 'utf8')), file: CONFIG_FILE, found: true };
  } catch (err) {
    return { data: {}, file: CONFIG_FILE, found: false, error: String(err?.message ?? err) };
  }
}

const CFG = loadConfig();

/** env 优先，其次 config.json；两者都没有就是空串 */
const pick = (envName, key) => String(process.env[envName] || CFG.data?.[key] || '').trim();

const OUTBOX = resolve(process.env.PERSONA_OUTBOX_DIR || join(process.cwd(), 'outbox'));
const TIMEOUT_MS = Number(process.env.PERSONA_PUBLISH_TIMEOUT_SEC || CFG.data?.timeoutSec || 600) * 1000;
const SPAWN_CWD = CFG.data?.cwd ? String(CFG.data.cwd) : undefined;
const FROM_CONFIG = Object.keys(CFG.data ?? {}).filter((k) => pick('PERSONA_PUBLISH_COMMAND' + (k === 'command' ? '' : '_' + k.toUpperCase()), k));

const TEMPLATES = {
  video: pick('PERSONA_PUBLISH_COMMAND_VIDEO', 'video'),
  image: pick('PERSONA_PUBLISH_COMMAND_IMAGE', 'image'),
  text: pick('PERSONA_PUBLISH_COMMAND_TEXT', 'text'),
};
const FALLBACK = pick('PERSONA_PUBLISH_COMMAND', 'command');

const templateFor = (kind) => TEMPLATES[kind] || FALLBACK;

const quote = (s) => (/[\s"']/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));

function render(template, job) {
  const files = (job.files?.length ? job.files : job.file ? [job.file] : []).join(',');
  // 模板里把占位符写成 "{{file}}" 也行：先把这种"已经自己加了引号"的写法还原，
  // 再由 quote() 统一按需加引号，避免出现 ""标题 A"" 这种双重引号把参数拆碎。
  const tpl = String(template).replace(/"(\{\{[a-zA-Z]+\}\})"/g, '$1');
  return tpl
    .replaceAll('{{file}}', quote(job.file ?? ''))
    .replaceAll('{{files}}', quote(files))
    .replaceAll('{{kind}}', job.kind ?? '')
    .replaceAll('{{title}}', quote(job.title ?? ''))
    .replaceAll('{{text}}', quote(job.text ?? ''))
    .replaceAll('{{tags}}', quote((job.tags ?? []).join(',')))
    .replaceAll('{{scheduleAt}}', job.scheduleAt ? String(job.scheduleAt) : '')
    .replaceAll('{{dryRun}}', job.dryRun ? '1' : '0')
    .replaceAll('{{outbox}}', quote(OUTBOX));
}

function configuredKinds() {
  return ['video', 'image', 'text'].filter((k) => Boolean(templateFor(k)));
}

export default {
  id: 'command',
  name: '外部命令（自定义命令模板）',

  capabilities() {
    const kinds = configuredKinds();
    return kinds.length
      ? { receive: false, publish: kinds, features: ['schedule', 'custom', 'per-kind'] }
      : { receive: false, publish: [], features: [] };
  },

  async health() {
    const kinds = configuredKinds();
    const src = CFG.found ? (FROM_CONFIG.length ? `config.json（${FROM_CONFIG.join('/')}）` : 'config.json 存在但没有填模板') : '没有 config.json';
    if (!kinds.length) {
      return {
        ok: false,
        detail:
          '未设置命令模板。两种方式任选：① 复制 connectors/command/config.example.json 为 config.json 后填 video/image/text；' +
          '② 设环境变量 PERSONA_PUBLISH_COMMAND（或 _VIDEO / _IMAGE / _TEXT）。当前：' + src +
          (CFG.error ? '；config.json 解析失败：' + CFG.error : ''),
      };
    }
    return { ok: true, detail: '已接管：' + kinds.join(' / ') + '（来源：' + src + '）' };
  },

  publish(job) {
    const t0 = Date.now();
    const template = templateFor(job.kind);
    const fail = (reason, error, evidence) =>
      Promise.resolve({ ok: false, connector: 'command', jobId: job.meta?.jobId ?? '', reason, error, evidence, ms: Date.now() - t0 });

    if (!template) return fail('command_not_configured', '这个体裁没配命令模板：' + job.kind);
    const cmd = render(template, job);
    return new Promise((done) => {
      const child = spawn(cmd, { shell: true, windowsHide: true, cwd: SPAWN_CWD });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        done({
          ok: false,
          connector: 'command',
          jobId: job.meta?.jobId ?? '',
          reason: 'timeout',
          error: `超过 ${TIMEOUT_MS / 1000}s 未结束`,
          evidence: { cmd },
          ms: Date.now() - t0,
        });
      }, TIMEOUT_MS);
      child.stdout?.on('data', (d) => (out += d));
      child.stderr?.on('data', (d) => (err += d));
      child.on('error', (e) => {
        clearTimeout(timer);
        done({
          ok: false,
          connector: 'command',
          jobId: job.meta?.jobId ?? '',
          reason: 'spawn_failed',
          error: String(e?.message ?? e),
          evidence: { cmd },
          ms: Date.now() - t0,
        });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        let receipt = null;
        const lines = out.trim().split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0 && !receipt; i--) {
          try {
            receipt = JSON.parse(lines[i]);
          } catch {
            /* 不是 JSON 就继续往上找 */
          }
        }
        const ok = receipt && typeof receipt.ok === 'boolean' ? receipt.ok : code === 0;
        done({
          ok,
          connector: 'command',
          jobId: job.meta?.jobId ?? '',
          url: receipt?.url,
          reason: ok ? 'command_ok' : 'command_failed',
          error: ok ? undefined : (err || out).slice(-400) || `exit ${code}`,
          evidence: { cmd, code, receipt, stdout: out.slice(-800), stderr: err.slice(-800) },
          ms: Date.now() - t0,
        });
      });
    });
  },
};
