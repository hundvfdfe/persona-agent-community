/**
 * 本地 TTS 服务接入（社区版：只探测，不下载、不打包任何模型/权重）
 *
 * 背景：原版这里是一个「一键部署」安装器，会自动建 venv、下载约 1GB 权重。
 * 开源版把这一步拆出去：本仓库不带权重、不代下权重，只负责
 *   1) 告诉你服务在不在（端口是否在监听）；
 *   2) 告诉你该自己怎么装（文档里写），装好后把地址填进设置即可。
 *
 * 环境变量：
 *   PA_TTS_PORT   本地 TTS 服务端口（默认 9880）
 *   PA_TTS_DIR    你自建的 TTS 目录（可选，仅用于展示）
 */
import { connect } from 'node:net';
import { join } from 'node:path';

function portOf() {
  const n = Number(process.env.PA_TTS_PORT ?? 9880);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 9880;
}

export function chatttsSetupDir(engine) {
  const env = String(process.env.PA_TTS_DIR ?? '').trim();
  if (env) return env;
  return join(String(engine?.store?.memoryRoot ?? '.'), 'runtime', 'tts');
}

function portOpen(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    s.setTimeout(timeoutMs);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
  });
}

/** 只读探测：不启动、不下载、不写盘 */
export async function chatttsSetupStatus(engine) {
  const port = portOf();
  const up = await portOpen(port);
  return {
    ok: true,
    installed: up,
    running: up,
    port,
    backend: 'http',
    python: null,
    dir: chatttsSetupDir(engine),
    message: up
      ? `检测到本地 TTS 服务（127.0.0.1:${port}）`
      : `没有检测到 127.0.0.1:${port} 上的 TTS 服务。按 docs/SETUP.md 自行部署后，把地址填进「设置 → 语音输出」。`,
    bundled: false,
  };
}

/** 社区版不代装任何模型：明确返回，不假装在装 */
export async function startChatttsInstall() {
  return {
    ok: false,
    error: 'manual_install_required',
    message: '本仓库不下载、不打包任何模型或权重。请按 docs/SETUP.md 自行部署本地 TTS 服务，再把地址填进设置页。',
  };
}
