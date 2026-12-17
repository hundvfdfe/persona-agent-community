/**
 * 本地文件夹连接器（默认，零平台知识，零风险）
 *
 * 做的事：把要发的东西整理到 outbox/ 下，生成 manifest.json，用户自己用官方 App 发。
 * 不登录、不联网、不碰任何平台。
 *
 * 环境变量：
 *   PERSONA_OUTBOX_DIR  输出目录，默认 <当前工作目录>/outbox
 */
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const OUTBOX = resolve(process.env.PERSONA_OUTBOX_DIR || join(process.cwd(), 'outbox'));

const pad = (n) => String(n).padStart(2, '0');
const dayDir = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export default {
  id: 'local-folder',
  name: '本地文件夹（生成到 outbox，人工发布）',
  // 没指定连接器时的首选：不发外网、不需要凭据，永远可用
  default: true,

  capabilities() {
    return { receive: false, publish: ['video', 'image', 'text'], features: ['draft', 'schedule', 'manifest'] };
  },

  async health() {
    try {
      mkdirSync(OUTBOX, { recursive: true });
      return { ok: true, detail: OUTBOX };
    } catch (err) {
      return { ok: false, detail: String(err?.message ?? err) };
    }
  },

  async publish(job) {
    const t0 = Date.now();
    const dir = join(OUTBOX, dayDir());
    mkdirSync(dir, { recursive: true });
    const stamp = new Date();
    const base = `${job.kind}-${stamp.getHours()}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
    const files = [];
    for (const [i, src] of (job.files?.length ? job.files : job.file ? [job.file] : []).entries()) {
      if (!src || !existsSync(src)) continue;
      const dst = join(dir, `${base}-${i + 1}${src.slice(src.lastIndexOf('.')) || ''}`);
      copyFileSync(src, dst);
      files.push({ src, dst, name: basename(dst) });
    }
    const manifest = {
      version: 1,
      jobId: job.meta?.jobId ?? '',
      kind: job.kind,
      at: stamp.getTime(),
      title: job.title ?? '',
      text: job.text ?? '',
      tags: job.tags ?? [],
      scheduleAt: job.scheduleAt ?? null,
      dryRun: job.dryRun === true,
      files,
      note: '这是给人工发布的成品；本连接器不会向任何平台发送内容。',
    };
    const manifestPath = join(dir, `${base}.json`);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    return {
      ok: true,
      connector: 'local-folder',
      jobId: job.meta?.jobId ?? '',
      url: manifestPath,
      reason: job.dryRun === true ? 'dry_run_ok' : 'written_to_outbox',
      evidence: { dir, manifest: manifestPath, files: files.map((f) => f.dst) },
      ms: Date.now() - t0,
    };
  },
};
