/**
 * 模型接入（里程碑 A）
 *
 * 依据 Q1：只对接 OpenAI 兼容 API；provider 只填 baseUrl / model / apiKey（本地端点 apiKey 可为空）。
 *
 * 稳定性约定（0.25.0 重构）：
 *  1) baseUrl 归一：用户填 `http://127.0.0.1:1234`、`.../v1`、`.../v1/chat/completions` 都能用，
 *     不再拼出 `/v1/chat/completions/chat/completions` 这种必然 404 的地址。
 *  2) 重试：超时 / 拒绝连接 / 5xx / 429 自动重试 3 次（1s / 2s / 4s 指数退避）。
 *  3) 排队：同一端点全局串行（本地模型一次只能跑一个请求），后来的请求排队而不是被丢掉。
 *  4) 失败不装死：返回 offline + error，由上层用当前人格口吻接话。
 */

import { open as openFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  maxTokens: number;
  /** 失败重试次数（默认 3；探活可传 0） */
  retries?: number;
  /** 单次请求超时覆盖（默认用 timeoutMs） */
  attemptTimeoutMs?: number;
  /** 按需加载主模型时使用的上下文长度（来自 Provider 配置；默认 8192 太容易截断长提示词） */
  contextWindow?: number;
  /** 按需加载时带上 --ttl（秒）：LM Studio 空闲这么久自动卸载，配合 provider.idleUnloadMin */
  ttlMin?: number;
  /** 主模型装不进显存/内存时改用的兜底模型（小模型，CPU 也能跑）；空 = 不用兜底 */
  fallbackModel?: string;
  /** 整条调用（含重试与按需装模型）的总时间预算，默认 180 秒；防止单条请求拖成几分钟的"假死" */
  totalBudgetMs?: number;
}

/* ── 模型按需驻留（本机算力有限：不用就卸，用之前再装） ───────────────── */

/** 最近一次真正调用模型的时间戳（ms）；用于「空闲卸载」判断 */
let lastLlmAt = 0;
/** 正在加载模型时的共享 Promise，避免并发重复 lms load */
let loadingPromise: Promise<{ ok: boolean; loaded: boolean; detail: string }> | null = null;
/** 主模型装不进显卡/内存时，实际顶着用的兜底模型（请求要按它改 model 字段，否则端点报 invalid model） */
let fallbackActive = '';

export function providerFallbackModel(): string {
  return fallbackActive;
}

export function markProviderUse(): void {
  lastLlmAt = Date.now();
}

export function lastProviderUseAt(): number {
  return lastLlmAt;
}

async function lmsRun(args: string[], timeoutMs = 240_000): Promise<{ ok: boolean; out: string; err: string }> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('lms', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      // 现场教训：`lms ps` 的表头和数据全写在 stderr 上，stdout 是空的。
      // 早先只看 stdout → 永远解析出「没有模型」→ 卸不动已驻留的 15GB，
      // 于是 ComfyUI 又把 20GB 塞进同一张卡 → Windows 因提交内存耗尽杀进程（「又爆显存」的真因）。
      // 因此 out 合并两路输出（err 仍保留原始 stderr 供诊断）。
      const so = String(stdout ?? '');
      const se = String(stderr ?? '');
      resolve({ ok: !err, out: `${so}\n${se}`, err: se || (err ? String(err.message ?? '') : '') });
    });
  });
}

/** lms ps 里列出的模型标识（小写） */
async function lmsLoadedIds(): Promise<string[]> {
  return (await lmsInstances()).map((i) => i.id);
}

interface LmsInstance { id: string; status: string }

/**
 * ps 失败时返回 null（"不知道"），调用方绝不能把 null 当成"没有模型"去 load——
 * 那样会在 JIT 已经在加载时再起一份，双载 17GB 权重直接顶爆提交内存。
 */
async function lmsInstancesOrNull(): Promise<LmsInstance[] | null> {
  const r = await lmsRun(['ps'], 30_000);
  if (!r.ok) return null;
  // lms 会把表格（和「没加载模型」的提示）写在 stderr 上，这里统一按文本解析
  if (/no\s+models?\s+are\s+currently\s+loaded/i.test(r.out)) return [];
  const rows = r.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^IDENTIFIER/i.test(l))
    .map((l) => l.split(/\s{2,}/).map((x) => x.trim()))
    .filter((parts) => parts.length >= 3 && /^[a-z0-9][a-z0-9._:/-]*$/i.test(String(parts[0] ?? '')));
  const list = rows
    .map((parts) => {
      const id = String(parts[0] ?? '').toLowerCase();
      const status = String(parts[2] ?? '').toUpperCase();
      // LOADED 与 IDLE 都算「已有一份在内存里」：IDLE 只是 TTL 计时中，请求到达时 LM Studio 会自己唤醒。
      // 早先只认 LOADED，导致空闲后的第二次调用又 `lms load` 一份同名副本（qwen...:2），
      // 两份 15GB 同时占提交内存 → Windows 直接杀进程。绝不能再重复加载。
      return /^(LOADED|IDLE|LOADING)/.test(status) ? { id, status } : null;
    })
    .filter((x): x is LmsInstance => !!x);
  // 解析不出任何实例、又没有「没加载」字样 = 输出形状不认识：返回 null（不知道），
  // 上层绝不能当成「没有模型」去再 load 一份，否则就是双载爆内存。
  if (!list.length) return null;
  return list;
}

async function lmsInstances(): Promise<LmsInstance[]> {
  return (await lmsInstancesOrNull()) ?? [];
}

/**
 * 单模型原则：加载前把别的模型、以及同一模型的重复实例（qwen:2 / qwen:3）都卸掉。
 * 目标是任何时刻 LM Studio 里只有一份主模型（或只有一份正在用的 ACE/H3 依赖）。
 * 返回被卸掉的标识，写审计便于事后复盘。
 */
export async function enforceSingleModel(keep: string): Promise<string[]> {
  const want = String(keep ?? '').toLowerCase();
  if (!want) return [];
  const list = await lmsInstances();
  const same = list.filter((i) => i.id === want || i.id.startsWith(`${want}:`));
  const others = list.filter((i) => !same.includes(i));
  const removed: string[] = [];
  for (const i of others) {
    const r = await lmsRun(['unload', i.id], 120_000);
    if (r.ok) removed.push(i.id);
  }
  // 同名的多余副本只留第一个
  for (const i of same.slice(1)) {
    const r = await lmsRun(['unload', i.id], 120_000);
    if (r.ok) removed.push(i.id);
  }
  return removed;
}

/** 当前 LM Studio 里驻留的模型标识；null = 查不到（不要当成「没有」）。 */
export async function loadedLmsModelIds(): Promise<string[] | null> {
  const list = await lmsInstancesOrNull();
  return list ? list.map((i) => i.id) : null;
}

/**
 * 一口气卸掉 LM Studio 里所有已加载实例（给「画图/出视频之前把主模型让出去」用）。
 * 返回被卸掉的标识，便于审计与日志。
 */
export async function unloadAllLmsModels(): Promise<string[]> {
  const list = await lmsInstancesOrNull();
  if (!list || !list.length) return [];
  const removed: string[] = [];
  for (const i of list) {
    const r = await lmsRun(['unload', i.id], 120_000);
    if (r.ok) removed.push(i.id);
  }
  return removed;
}

/**
 * 跨进程单飞锁：同一时刻只允许一个 `lms load`。
 * 现场事故：App 启动 + Comfy 重载/语音预热并发时，两个 `lms load` 同时把 27B 往同一张卡里塞，
 * 第二个 abort、两份提交内存同时申请 → Windows 直接因 commit 耗尽杀掉整片进程（用户看到「瞬时加载两个主模型」）。
 * 进程内的 loadingPromise 挡不住第二个进程，所以用系统临时目录里的独占文件做机器级互斥。
 */
const LMS_LOAD_LOCK = join(tmpdir(), 'persona-lms-load.lock');

export async function withLmsLoadLock<T>(fn: () => Promise<T>, timeoutMs = 300_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    try {
      const fh = await openFile(LMS_LOAD_LOCK, 'wx');
      try {
        await fh.writeFile(String(process.pid));
      } finally {
        await fh.close();
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // 残留锁：超过 6 分钟视为死锁（lms load 自身超时 4 分钟），清掉重抢。
      try {
        const st = await stat(LMS_LOAD_LOCK);
        if (Date.now() - st.mtimeMs > 360_000) {
          await unlink(LMS_LOAD_LOCK).catch(() => undefined);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - t0 > timeoutMs) throw new Error('lms_load_lock_timeout');
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(LMS_LOAD_LOCK).catch(() => undefined);
  }
}

/**
 * 确保「配置的模型」在本机后端可用。
 *
 * 2026-11-21 分发改造：不再假设一定是 LM Studio。
 * 先探测后端类型（LM Studio / Ollama / llama.cpp / vLLM / 任意 OpenAI 兼容），
 *  - LM Studio：沿用 `lms` CLI 的装卸与单模型去重（能真正控制显存）；
 *  - Ollama / 其它：模型由服务自己管，这里只做「端口通不通 + 模型名在不在」的检查，
 *    绝不乱调 lms（否则别人电脑上会白等 60 秒、还会被误判成模型离线）。
 * 加载通常 10–25 秒，调用方需要容忍首次慢一点。
 */
export async function ensureModelLoaded(cfg: { model: string; baseUrl?: string; contextWindow?: number; gpu?: string; ttlMin?: number; fallbackModel?: string }): Promise<{ ok: boolean; loaded: boolean; detail: string }> {
  const model = String(cfg.model ?? '').trim();
  if (!model) return { ok: false, loaded: false, detail: 'no_model' };

  // ① 认出后端：非 LM Studio 的本地服务只做检查，不接管它的模型生命周期
  let be: { kind: string; local: boolean; reachable: boolean; modelPresent: boolean; hint: string } | null = null;
  try {
    const { probeBackend } = await import('./backend.ts');
    be = await probeBackend(String(cfg.baseUrl ?? ''), model);
  } catch {
    be = null;
  }
  if (be && be.local && be.kind !== 'lmstudio' && be.kind !== 'unknown') {
    if (!be.reachable) return { ok: false, loaded: false, detail: `backend_unreachable:${be.kind}` };
    if (!be.modelPresent) return { ok: false, loaded: false, detail: `backend_model_missing:${model}` };
    markProviderUse();
    return { ok: true, loaded: true, detail: `already_loaded:backend_${be.kind}` };
  }

  if (loadingPromise) return loadingPromise;
  // LM Studio 被意外关掉时，lms 命令会失败、整个应用就像「拽不起来」——先把它拉起来再说话。
  // 只对 LM Studio 做这件事：别的后端没有 lms，拉起 LM Studio 只会浪费 60 秒。
  if (!be || be.kind === 'lmstudio' || be.kind === 'unknown') {
    try {
      const { ensureLmStudio } = await import('./services.ts');
      const up = await ensureLmStudio();
      if (!up.ok && !up.started) return { ok: false, loaded: false, detail: `lmstudio_${up.detail}` };
    } catch { /* 拉不起来就按原逻辑继续，lms 自己会报错 */ }
  }
  const want = model.toLowerCase();
  const matches = (id: string): boolean => id === want || id.startsWith(want) || want.startsWith(id);
  let instancesNow = await lmsInstancesOrNull();
  // 2026-11-21：`lms ps` 卡住/失败 = LM Studio 引擎已经被显卡驱动重置（TDR）打死了。
  // 以前这里直接返回 `lms_ps_unavailable`，于是整条链路被判"模型离线"，只能等人重启电脑。
  // 现在先杀一遍僵尸 llama-server 再查一次：多数情况下这一步就能把引擎救回来。
  if (!instancesNow) {
    try {
      const { execFile } = await import('node:child_process');
      await new Promise<void>((res) => {
        execFile('taskkill', ['/F', '/IM', 'llama-server.exe'], { windowsHide: true }, () => res());
      });
      await new Promise((r) => setTimeout(r, 2500));
    } catch {
      /* 杀不掉就按原逻辑返回 */
    }
    instancesNow = await lmsInstancesOrNull();
    if (!instancesNow) return { ok: false, loaded: false, detail: 'lms_ps_unavailable_after_reset' };
  }
  // 兜底模型已经在跑：别再每次都去折腾主模型（每次失败要等 2–4 分钟，还会把请求继续拖成离线）。
  if (fallbackActive && instancesNow.some((i) => i.id.toLowerCase().includes(fallbackActive.toLowerCase()))) {
    markProviderUse();
    return { ok: true, loaded: true, detail: `fallback_model:${fallbackActive}` };
  }
  if (instancesNow.some((i) => matches(i.id))) {
    // 已经有这份模型（LOADED 或 IDLE）就不再 load；顺手把重复实例/别的模型清掉，保证只留一份。
    await enforceSingleModel(model).catch(() => []);
    markProviderUse();
    return { ok: true, loaded: true, detail: 'already_loaded' };
  }
  loadingPromise = (async () => {
    return withLmsLoadLock(async () => {
      let cpuFallback = false;
      // 抢到锁后再查一次：另一个进程可能刚刚把同一个模型加载好（这就是双载事故的根因）。
      const again = await lmsInstancesOrNull();
      if (!again) return { ok: false, loaded: false, detail: 'lms_ps_unavailable_in_lock' };
      if (again.some((i) => matches(i.id))) {
        await enforceSingleModel(model);
        markProviderUse();
        return { ok: true, loaded: true, detail: 'already_loaded_in_lock' };
      }
      // 单模型原则：上 ACE / H3 前的主模型残留、或别的模型的副本，一律先卸掉再装。
      await enforceSingleModel(model);
      // 2026-11-21：装大模型前先过显卡闸门（余量不足先清场、刚发生 TDR 就先等驱动恢复）。
      // 这是"一天没管就死机"的直接防线：宁可这一次不装，也不要把驱动压崩让整机卡住。
      try {
        const { gpuGate, gpuState } = await import('./gpuguard.ts');
        const st = await gpuState();
        const needMiB = Math.max(6000, Math.round(st.totalMiB ? Math.min(15000, st.totalMiB * 0.94) : 0));
        const gate = await gpuGate(needMiB, '', 'main-model');
        if (!gate.ok) return { ok: false, loaded: false, detail: gate.detail };
      } catch {
        /* 闸门不可用（非 Windows/无 N 卡）→ 按原逻辑继续 */
      }
      // MTP 投机解码在 16GB 卡上会额外要一份 draft 上下文：实测 `--gpu max` 到 27% 就
      // `unable to allocate CUDA0 buffer`，关掉它 8 秒就能装进 15.1GB 显存。
      const args = ['load', model, '--gpu', String(cfg.gpu ?? 'max'), '--context-length', String(cfg.contextWindow ?? 8192), '--parallel', '1', '--no-speculative-draft-mtp', '-y'];
      // 让 LM Studio 自己也在空闲后释放权重：内存紧张时这是 DSH 不被系统强杀的关键。
      if (cfg.ttlMin && cfg.ttlMin > 0) args.splice(args.length - 1, 0, '--ttl', String(Math.round(cfg.ttlMin * 60)));
      let r = await lmsRun(args, 240_000);
      // 「unable to allocate CUDA0 buffer」有三种真实成因，按代价从低到高逐个试：
      //   ① ComfyUI 占着显存（它常驻不释放）→ 让 ComfyUI 卸模型腾显存；
      //   ② LM Studio 里还挂着旧的 llama-server（状态显示 loaded、权重已按 TTL 卸掉，显存却没还）→ 先 unload；
      //   ③ 旧 llama-server 变成僵尸进程（unload 都不动）→ 直接杀掉进程再 load。
      if (!r.ok && /allocate|out of memory|CUDA|failed to load|bad allocation|exited before becoming healthy/i.test(String(r.err || r.out || ''))) {
        await fetch('http://127.0.0.1:8188/free', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ unload_models: true, free_memory: true }),
          signal: AbortSignal.timeout(20_000),
        }).catch(() => undefined);
        await lmsRun(['unload', model], 120_000).catch(() => undefined);
        await new Promise((res) => setTimeout(res, 2500));
        r = await lmsRun(args, 240_000);
        if (!r.ok) {
          await lmsRun(['unload', '--all'], 120_000).catch(() => undefined);
          await new Promise((res) => setTimeout(res, 2000));
          r = await lmsRun(args, 240_000);
        }
      }
      // ④ 显存腾干净了还是装不进 GPU（驱动/CUDA 运行时自己崩，`exited before becoming healthy` / `bad allocation`）
      //    → 纯 CPU 兜底加载同一份模型：慢很多，但至少能出字，不至于让整条发布链路被判「模型离线」。
      if (!r.ok && /allocate|out of memory|CUDA|failed to load|bad allocation|exited before becoming healthy/i.test(String(r.err || r.out || ''))) {
        const cpuArgs = ['load', model, '--gpu', 'off', '--context-length', String(cfg.contextWindow ?? 8192), '--parallel', '1', '--no-speculative-draft-mtp', '-y'];
        if (cfg.ttlMin && cfg.ttlMin > 0) cpuArgs.splice(cpuArgs.length - 1, 0, '--ttl', String(Math.round(cfg.ttlMin * 60)));
        const rc = await lmsRun(cpuArgs, 240_000);
        if (rc.ok) {
          r = rc;
          cpuFallback = true;
          console.log(`[provider] GPU 加载失败，已用 CPU 兜底加载 ${model}（出字会明显变慢）`);
        }
      }
      const after = await lmsLoadedIds();
      const ok = r.ok || after.some(matches);
      if (ok) {
        fallbackActive = '';
        markProviderUse();
        // 加载成功后立刻去重：并发的另一条加载路径（ComfyUI 那边的 reloadMainModel）
        // 可能刚刚塞进来第二份同名实例（qwen:2），两份 15GB 就是「又爆显存」的现场。
        await enforceSingleModel(model).catch(() => []);
        // 模型刚加载成功 → 之前因为「模型被卸掉」积累的熔断立刻作废，否则用户还要白等一分钟。
        circuits.clear();
      }
      // ⑤ 还是装不进去（GPU 驱动坏 / 提交内存被别的进程吃光）：改用配置里的小兜底模型，
      //    先试显卡，显卡不行就纯 CPU。有一条「能出字的路」比整条链路判死死得强。
      const fb = String(cfg.fallbackModel ?? '').trim();
      let fbOk = false;
      if (!ok && fb && fb !== model) {
        const fbCtx = Math.max(4096, cfg.contextWindow ?? 8192);
        const fbTtl = cfg.ttlMin && cfg.ttlMin > 0 ? ['--ttl', String(Math.round(cfg.ttlMin * 60))] : [];
        const fbGpu = await lmsRun(['load', fb, '--gpu', 'max', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', ...fbTtl, '-y'], 240_000);
        let fbRes = fbGpu;
        if (!fbRes.ok) fbRes = await lmsRun(['load', fb, '--gpu', 'off', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', ...fbTtl, '-y'], 240_000);
        fbOk = fbRes.ok;
        if (fbOk) {
          fallbackActive = fb;
          markProviderUse();
          circuits.clear();
          console.log(`[provider] 主模型 ${model} 装不进去，已改用兜底模型 ${fb}（文案质量会降一档，但不至于发不出去）`);
        }
      }
      const detail = ok
        ? cpuFallback
          ? 'loaded_cpu_fallback'
          : 'loaded'
        : fbOk
          ? `fallback_model:${fb}`
          : `load_failed:${(r.err || r.out || 'unknown').slice(0, 200)}`;
      return { ok: ok || fbOk, loaded: ok || fbOk, detail };
    });
  })().finally(() => {
    loadingPromise = null;
  });
  return loadingPromise;
}

/** 空闲就卸载主模型，把显存/提交内存还出去；有请求进来再按需加载 */
export async function modelIdleTick(cfg: { model: string; idleMin: number; baseUrl?: string }): Promise<{ ok: boolean; skipped?: string; unloaded?: boolean; detail?: string }> {
  const model = String(cfg.model ?? '').trim();
  const idleMin = Math.max(1, Math.min(120, Number(cfg.idleMin) || 5));
  if (!model) return { ok: false, skipped: 'no_model' };
  if (loadingPromise) return { ok: true, skipped: 'loading' };
  const last = lastLlmAt || 0;
  if (!last) return { ok: true, skipped: 'never_used' };
  const idleMs = Date.now() - last;
  if (idleMs < idleMin * 60_000) return { ok: true, skipped: 'not_idle', detail: `${Math.round(idleMs / 60000)}min` };
  // 2026-11-21 分发兼容：以前只会调 lms，别人用 Ollama 时这条空闲卸载等于没写。
  // 现在先认后端：Ollama 用 keep_alive=0 卸；llama.cpp / vLLM 卸不了就如实说（不假装成功）。
  if (cfg.baseUrl) {
    try {
      const { probeBackend, unloadBackendModel } = await import('./backend.ts');
      const be = await probeBackend(cfg.baseUrl, model);
      if (be.reachable && be.kind !== 'lmstudio' && be.kind !== 'unknown') {
        const r = await unloadBackendModel(be, model);
        return { ok: r.ok, unloaded: r.ok, skipped: r.ok ? undefined : 'backend_keeps_model', detail: r.detail };
      }
    } catch {
      /* 探测失败 → 按 LM Studio 走下面的原逻辑 */
    }
  }
  const loadedNow = await lmsLoadedIds();
  const want = model.toLowerCase();
  if (!loadedNow.some((id) => id === want || id.startsWith(want) || want.startsWith(id))) {
    return { ok: true, skipped: 'already_unloaded' };
  }
  const r = await lmsRun(['unload', model], 120_000);
  return { ok: r.ok, unloaded: r.ok, detail: (r.ok ? 'unloaded' : r.err || r.out).slice(0, 200) };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatResult {
  text: string;
  offline: boolean;
  error?: string;
  usage?: { input?: number; output?: number };
  latencyMs: number;
  /** 实际尝试次数（1 = 一次成功） */
  attempts?: number;
}

/* ---------------- 端点归一 ---------------- */

export function normalizeBaseUrl(raw: string): string {
  let b = String(raw ?? '').trim().replace(/\/+$/, '');
  b = b.replace(/\/chat\/completions$/i, '');
  b = b.replace(/\/completions$/i, '');
  b = b.replace(/\/+$/, '');
  return b;
}

/** 依次尝试的端点：原样 → 补 /v1（很多本地服务只认 /v1） */
export function endpointCandidates(baseUrl: string): string[] {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return [];
  const out = [base];
  if (!/\/v\d+$/i.test(base)) out.push(base + '/v1');
  return out;
}

/**
 * 这个端点是不是「本机 / 局域网」的模型服务。
 * 只有本机端点才走 lms CLI 的加载/卸载/重置那些兜底；在线 API（OpenAI、DeepSeek、中转站…）
 * 由服务端自己管模型，调 lms 只会得到 ENOENT，还会误触发「启动 LM Studio」。
 */
export function isLocalModelBase(raw: string): boolean {
  const base = normalizeBaseUrl(raw);
  if (!base) return true;
  let host = '';
  try {
    host = new URL(base).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/* ---------------- 全局串行队列（带优先级：用户消息 > 主动 > 后台） ---------------- */

type QueueEntry = { run: () => Promise<void>; priority: number; seq: number };
type QueueSlot = { entries: QueueEntry[]; running: boolean; depth: number };

const queues = new Map<string, QueueSlot>();
let seqCounter = 0;

export function queueDepth(baseUrl = ''): number {
  if (baseUrl) return queues.get(normalizeBaseUrl(baseUrl))?.depth ?? 0;
  let n = 0;
  for (const q of queues.values()) n += q.depth;
  return n;
}

function drainQueue(key: string, slot: QueueSlot): void {
  if (slot.running) return;
  if (!slot.entries.length) {
    if (queues.get(key) === slot) queues.delete(key);
    return;
  }
  slot.entries.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  const entry = slot.entries.shift()!;
  slot.running = true;
  entry
    .run()
    .catch(() => undefined)
    .finally(() => {
      slot.running = false;
      slot.depth = Math.max(0, slot.depth - 1);
      drainQueue(key, slot);
    });
}

function enqueue<T>(key: string, fn: () => Promise<T>, priority = 5): Promise<T> {
  const slot = queues.get(key) ?? { entries: [], running: false, depth: 0 };
  queues.set(key, slot);
  slot.depth++;
  return new Promise<T>((resolve, reject) => {
    const entry: QueueEntry = {
      priority: Number.isFinite(priority) ? priority : 5,
      seq: ++seqCounter,
      run: async () => {
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        }
      },
    };
    slot.entries.push(entry);
    drainQueue(key, slot);
  });
}

/* ---------------- 请求 ---------------- */

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

function isRetryableError(msg: string): boolean {
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|fetch failed|network|socket|aborted|timeout|TimeoutError/i.test(
    msg,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 主模型熔断 + 连通性预检 ---------------- */

type Circuit = { fails: number; until: number; lastError: string };
const circuits = new Map<string, Circuit>();

export function circuitState(baseUrl = ''): { open: boolean; until: number; fails: number; lastError: string } {
  const key = normalizeBaseUrl(baseUrl);
  const c = key ? circuits.get(key) : undefined;
  if (!c) return { open: false, until: 0, fails: 0, lastError: '' };
  return { open: c.until > Date.now(), until: c.until, fails: c.fails, lastError: c.lastError };
}

function circuitBlocked(base: string): Circuit | null {
  const c = circuits.get(base);
  if (c && c.until > Date.now()) return c;
  return null;
}

function circuitFailure(base: string, error: string): void {
  const c = circuits.get(base) ?? { fails: 0, until: 0, lastError: '' };
  c.fails += 1;
  c.lastError = String(error).slice(0, 160);
  // 连续 2 次失败 → 熔断，期间走人格化兜底（不再让用户每条都等满超时）。
  // 「模型被卸掉 / 分配不到显存 / 还没加载 / 端口没起来」都是自愈型错误：服务一恢复就该立刻放行，
  // 所以只熔断 1 分钟；别让用户在这种状态下被关 10 分钟（2026-11-21 的真实感受就是"刷新也没用"）。
  if (c.fails >= 2) {
    const selfHealing = /unload|not loaded|allocate|out of memory|CUDA|failed to load|unreachable|ECONNREFUSED|connect/i.test(String(error));
    c.until = Date.now() + (selfHealing ? 60_000 : 10 * 60_000);
  }
  circuits.set(base, c);
}

function circuitSuccess(base: string): void {
  circuits.delete(base);
}

/** 手动/程序化清除熔断（模型刚加载成功、或用户点「重试」时用）。 */
export function clearProviderCircuit(): number {
  const n = circuits.size;
  circuits.clear();
  return n;
}

/** TCP 预检：连不上（ECONNREFUSED/ENOTFOUND）就别进重试循环，直接快速失败 */
async function tcpReachable(base: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const u = new URL(base);
    const host = u.hostname;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const net = await import('node:net');
    return await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host, port });
      const done = (ok: boolean) => {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
        resolve(ok);
      };
      sock.setTimeout(timeoutMs, () => done(false));
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
  } catch {
    return false;
  }
}

type ChatOpts = { temperature?: number; deepThink?: boolean; signal?: AbortSignal; retries?: number; fallbackName?: string; onDelta?: (t: string) => void; priority?: number };

/**
 * 全局模型租约：LLM 与 ComfyUI 互斥（本机只有一块卡、一份提交内存）。
 * 画图/出视频期间不排队傻等，直接返回「主模型让显存」的兜底话术；
 * 反过来，LLM 推理期间出图会在 comfy 侧排队等它说完。
 */
export async function chat(messages: ChatMessage[], cfg: ProviderConfig, opts: ChatOpts = {}): Promise<ChatResult> {
  const t0 = performance.now();
  const ml = (await import('./modellease.ts')) as unknown as {
    tryModelLease: (k: 'llm' | 'comfy' | 'voice', ms?: number) => Promise<(() => void) | null>;
  };
  // 等租约而不是立刻放弃：画图任务结束后释放租约还要 1–3 秒（收尾/落盘/审计），
  // 以前只等 2.5 秒，导致「下一秒用户说话就收到『主模型先让一会儿』」——用户以为她坏了。
  // 图像一般 45–60 秒、视频更久，所以给 90 秒；真等不到才回这句话。
  const release = await ml.tryModelLease('llm', 90_000);
  if (!release) {
    return {
      text: '（我在画东西，显存被占着，得等这张画完才能开口……你先说，我记着。）',
      offline: true,
      error: 'main_model_swapping',
      latencyMs: performance.now() - t0,
    };
  }
  try {
    const r = await chatInner(messages, cfg, opts);
    // 2026-11-21：所有模型输出都从 chat() 这一个口子出去（回复、发文文案、画图提示词都经过它）。
    // 这里是"她会不会把 API Key 说出来"的唯一可靠拦截点：命中就换成掩码并记一笔计数。
    try {
      const { guardOutbound } = await import('./secretguard.ts');
      if (r?.text) r.text = guardOutbound(r.text, 'chat');
    } catch {
      /* 护栏不可用不阻断对话 */
    }
    return r;
  } finally {
    release();
  }
}

async function chatInner(messages: ChatMessage[], cfg: ProviderConfig, opts: ChatOpts = {}): Promise<ChatResult> {
  const t0 = performance.now();
  markProviderUse();
  // 生成视频/图片期间主模型被主动让出显存：此窗口内任何聊天/主动 tick 都不能再请求它，
  // 否则 LM Studio 会 JIT 重载 27B，把 ComfyUI 直接顶到 bad allocation。
  if (process.env.PERSONA_MAIN_MODEL_SWAPPING === '1') {
    return {
      text: '（正在生成画面，主模型先让一会儿显存。等我忙完就回来。）',
      offline: true,
      error: 'main_model_swapping',
      latencyMs: performance.now() - t0,
    };
  }
  const base = normalizeBaseUrl(cfg.baseUrl);
  if (!cfg.model || !base) {
    return { text: offlineReply(messages, opts.fallbackName), offline: true, error: 'provider_not_configured', latencyMs: performance.now() - t0 };
  }

  const retries = Math.max(0, Math.min(6, Number(opts.retries ?? cfg.retries ?? 3)));
  const attemptTimeout = Math.max(2000, Number(cfg.attemptTimeoutMs ?? cfg.timeoutMs ?? 30_000));
  const endpoints = endpointCandidates(base);

  // 熔断打开：先看服务是不是已经回来了。
  // 2026-11-21 事故：LM Studio 一天没人管被显卡驱动重置打死，这里按「unreachable」关了 10 分钟；
  // 等用户/自愈把 1234 重新拉起来，熔断还在，于是明明模型已经就绪，聊天仍回「连不上大脑」。
  // 现在只要端口通了就立刻解除熔断，不让"已经恢复的服务"被一条过期判定继续关着。
  let open = circuitBlocked(base);
  if (open && (await tcpReachable(base, 1200))) {
    circuitSuccess(base);
    open = null;
  }
  if (open) {
    return {
      text: offlineReply(messages, opts.fallbackName),
      offline: true,
      error: `model_circuit_open:${open.lastError}`,
      latencyMs: performance.now() - t0,
      attempts: 0,
    };
  }
  // 连通性预检：连接被拒/域名解析失败 → 立刻失败，不进 3 次重试
  if (!(await tcpReachable(base))) {
    circuitFailure(base, 'model_unreachable');
    return {
      text: offlineReply(messages, opts.fallbackName),
      offline: true,
      error: 'model_unreachable_fast',
      latencyMs: performance.now() - t0,
      attempts: 0,
    };
  }

  // 本机模型：先按「正式参数」load（context/ttl），再发请求。
  // 否则 LM Studio 的 justInTimeModelLoading 会用默认 8192 ctx 抢先加载，长人格+记忆提示词会被截断。
  // 在线 API（非本机端点）由服务端自己管模型，这里一步都不做。
  if (!open && isLocalModelBase(base)) {
    // 先把 ComfyUI 的显存放掉，再装主模型：两块大模型同时在卡上会把 commit 撑爆
    try {
      const c = (await import('./comfy.ts')) as unknown as { freeComfyMemory?: () => Promise<string> };
      await c.freeComfyMemory?.();
    } catch {
      /* comfy 不可用就跳过 */
    }
    // 只卸显存还不够：ComfyUI 的 python 进程自己就占 2–7GB，27B 要 19–21GB 提交内存，
    // 两边同时驻留会被 Windows 判虚拟内存不足并杀掉 llama-server。内存不够就把 ComfyUI 整个停掉。
    try {
      const s = (await import('./services.ts')) as unknown as { stopComfyIfTight?: (minFreeGB?: number) => Promise<{ ok: boolean; stopped?: boolean; reason: string }> };
      const r = await s.stopComfyIfTight?.(12);
      if (r?.stopped) console.log(`[provider] ${r.reason}`);
    } catch {
      /* 停不掉就继续，后续还有离线兜底 */
    }
    await ensureModelLoaded({ model: cfg.model, baseUrl: base, contextWindow: cfg.contextWindow, ttlMin: cfg.ttlMin, gpu: 'max', fallbackModel: cfg.fallbackModel }).catch(() => undefined);
  }

  return enqueue(base, async () => {
    // 排队期间可能已被别的请求打到熔断：再检查一次，避免白等
    if (circuitBlocked(base)) {
      return { text: offlineReply(messages, opts.fallbackName), offline: true, error: 'model_circuit_open', latencyMs: performance.now() - t0, attempts: 0 };
    }
    let lastError = '';
    let totalAttempts = 0;
    // 2026-11-21：一次调用最多耗多久。以前是「4 次尝试 × 120 秒」还各自再叠模型加载等待，
    // 日志里出现过单条 prompt 477 秒——那段时间整个应用像卡死（其实是在傻等一个已经死掉的引擎）。
    // 现在给整条调用一个总预算，用完就认输、走人格化兜底，让人能立刻知道"我现在不通"。
    const budgetMs = Math.max(60_000, Math.min(300_000, Number(cfg.totalBudgetMs ?? 180_000)));
    const deadline = Date.now() + budgetMs;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (opts.signal?.aborted) break;
      if (Date.now() >= deadline) {
        lastError = lastError || 'call_budget_exceeded';
        break;
      }
      totalAttempts++;
      // 端点候选：第一个 404 时换 /v1 再试（只换端点，不额外消耗重试预算）
      let endpoint404 = false;
      for (const url of endpoints) {
        const leftMs = Math.max(5000, deadline - Date.now());
        const r = await once(url, messages, cfg, opts, Math.min(attemptTimeout, leftMs));
        if (!r.retryable) {
          if (r.result.offline) circuitFailure(base, r.error || 'offline');
          else circuitSuccess(base);
          return { ...r.result, attempts: totalAttempts };
        }
        lastError = r.error;
        // 「模型没加载」不是网络问题：按需 lms load 后立刻重试（本机默认空闲卸载主模型）。
        // 在线 API 没有 lms 可调，也不该去启动本机 LM Studio，所以只对本机端点做这套恢复。
        if (attempt === 0 && isLocalModelBase(base) && /no\s*model|model[_ ]not[_ ]found|not\s*loaded|unloaded|no\s*models\s*loaded|invalid\s*model|failed\s*to\s*load|load\s*model|engine\s*protocol|bad\s*allocation|timed?\s*out|aborted/i.test(String(r.error ?? ''))) {
          // 「装都装不上」（LM Studio 直接回 Failed to load model / engine protocol aborted）：
          // 主模型这条路已经不健康，有兜底模型就立刻换过去，别再白等它第二次失败。
          const loadBroken = /failed\s*to\s*load|engine\s*protocol|bad\s*allocation/i.test(String(r.error ?? ''));
          const fb = String(cfg.fallbackModel ?? '').trim();
          if (loadBroken && fb && fb !== cfg.model) {
            const fbCtx = Math.max(4096, Math.min(8192, cfg.contextWindow ?? 8192));
            let fbRes = await lmsRun(['load', fb, '--gpu', 'max', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', '-y'], 240_000);
            if (!fbRes.ok) fbRes = await lmsRun(['load', fb, '--gpu', 'off', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', '-y'], 240_000);
            if (fbRes.ok) {
              fallbackActive = fb;
              circuits.clear();
              console.log(`[provider] 主模型装不上，本次改用兜底模型 ${fb}`);
              break;
            }
          }
          const en = await ensureModelLoaded({ model: cfg.model, baseUrl: base, contextWindow: cfg.contextWindow, ttlMin: cfg.ttlMin, fallbackModel: cfg.fallbackModel });
          if (en.ok && !/already_loaded/.test(en.detail)) break; // 真加载了：进入下一轮 attempt 重试
          // 「显示已加载但请求还是出不来」= llama-server 卡死（GPU 100% 却不吐字）：硬重置一次
          const { resetLmStudio } = await import('./services.ts');
          const rs = await resetLmStudio(String(cfg.model)).catch(() => ({ ok: false, detail: 'reset_error' }));
          if (rs.ok) break;
          // 连硬重置都没救回来：改用兜底小模型顶上，这一轮就走它，别让整条链路退回规则模板。
          if (fb && fb !== cfg.model) {
            const fbCtx = Math.max(4096, Math.min(8192, cfg.contextWindow ?? 8192));
            let fbRes = await lmsRun(['load', fb, '--gpu', 'max', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', '-y'], 240_000);
            if (!fbRes.ok) fbRes = await lmsRun(['load', fb, '--gpu', 'off', '--context-length', String(fbCtx), '--parallel', '1', '--no-speculative-draft-mtp', '-y'], 240_000);
            if (fbRes.ok) {
              fallbackActive = fb;
              circuits.clear();
              console.log(`[provider] 主模型反复救不回来，本次改用兜底模型 ${fb}`);
              break;
            }
          }
        }
        // 404 = 端点形状不对，换下一个候选；仍不对就进入退避
        if (r.status === 404 && url !== endpoints[endpoints.length - 1]) continue;
        if (r.status === 404) endpoint404 = true;
        break;
      }
      // 两个候选都 404：地址确实不对，重试也没意义，直接返回（上层会用人格口吻接话）
      if (endpoint404 && endpoints.length > 1) {
        circuitFailure(base, lastError || 'endpoint_404');
        return {
          text: offlineReply(messages, opts.fallbackName),
          offline: true,
          error: lastError.slice(0, 200),
          latencyMs: performance.now() - t0,
          attempts: totalAttempts,
        };
      }
      if (attempt < retries) await sleep(Math.min(8000, 1000 * Math.pow(2, attempt)));
    }
    circuitFailure(base, lastError || 'unreachable');
    return {
      text: offlineReply(messages, opts.fallbackName),
      offline: true,
      error: lastError.slice(0, 200) || 'unreachable',
      latencyMs: performance.now() - t0,
      attempts: totalAttempts,
    };
  }, Number(opts.priority ?? 5));
}

async function once(
  url: string,
  messages: ChatMessage[],
  cfg: ProviderConfig,
  opts: { temperature?: number; deepThink?: boolean; signal?: AbortSignal; fallbackName?: string; onDelta?: (t: string) => void },
  timeoutMs: number,
): Promise<{ retryable: boolean; status?: number; error: string; result: ChatResult }> {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const body: Record<string, unknown> = {
      // 兜底模型生效时请求体也必须写它的 id：写主模型的名字，本地端点会回 invalid model。
      model: fallbackActive || cfg.model,
      messages,
      max_tokens: cfg.maxTokens,
      temperature: opts.temperature ?? 0.8,
      stream: Boolean(opts.onDelta),
    };
    if (opts.deepThink) body.reasoning = { effort: 'medium' };
    // 本地 Qwen3 类「思考模型」默认会先写几千 token 推理再回正文：600 token 预算常被推理吃光，
    // 表现为「回得极慢 / 只回一两个字 / 8 分钟才失败」。聊天链路明确关掉思考（LM Studio 认 reasoning.effort=none）。
    if (!opts.deepThink) {
      body.reasoning = { effort: 'none' };
      body.reasoning_effort = 'none';
      if (/qwen3|qwen-?3|reason|deepseek-r1|think/i.test(String(cfg.model ?? ''))) {
        body.chat_template_kwargs = { enable_thinking: false };
      }
    }

    const res = await fetch(url + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });

    if (!res.ok) {
      const detail = await safeText(res);
      const retryable = RETRYABLE_STATUS.has(res.status) || res.status === 404;
      return {
        retryable,
        status: res.status,
        error: `http_${res.status}${detail ? ':' + detail.slice(0, 120) : ''}`,
        result: {
          text: offlineReply(messages, opts.fallbackName),
          offline: true,
          error: `http_${res.status}${detail ? ':' + detail.slice(0, 120) : ''}`,
          latencyMs: performance.now() - t0,
        },
      };
    }

    // 流式：边生成边回调（控制台逐字输出用），最后仍返回完整文本/用量
    if (opts.onDelta && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let full = '';
      let reasoning = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = -1;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }> };
            const d = j.choices?.[0]?.delta;
            const rs = String(d?.reasoning_content ?? d?.reasoning ?? '');
            if (rs) reasoning += rs;
            const c = String(d?.content ?? '');
            if (c) {
              full += c;
              opts.onDelta(c);
            }
          } catch {
            /* 忽略坏帧 */
          }
        }
      }
      let text = full.trim();
      if (!text && reasoning) text = (reasoning.split(/\n{2,}|。/).map((s) => s.trim()).filter(Boolean).pop() ?? '').slice(0, 200);
      if (!text) text = offlineReply(messages, opts.fallbackName);
      return {
        retryable: false,
        status: 200,
        error: text ? '' : 'empty_stream',
        result: { text, offline: !full.trim(), latencyMs: performance.now() - t0 },
      };
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const raw = json.choices?.[0]?.message;
    let text = raw?.content?.trim();
    if (!text) {
      // 思考模型把预算烧在 reasoning 上：正文为空时退回推理末尾的结论句，不让用户收到空白/离线兜底
      const reason = String(raw?.reasoning_content ?? raw?.reasoning ?? '').trim();
      if (reason) {
        const tail = reason.split(/\n{2,}|。/).map((s) => s.trim()).filter(Boolean).pop() ?? '';
        text = tail.slice(0, 200);
      }
    }
    if (!text) {
      // 空正文：推理型模型可能把预算烧在 reasoning 上 → 可重试
      return {
        retryable: true,
        status: 200,
        error: 'empty_completion',
        result: { text: offlineReply(messages, opts.fallbackName), offline: true, error: 'empty_completion', latencyMs: performance.now() - t0 },
      };
    }
    return {
      retryable: false,
      status: 200,
      error: '',
      result: {
        text,
        offline: false,
        usage: { input: json.usage?.prompt_tokens, output: json.usage?.completion_tokens },
        latencyMs: performance.now() - t0,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      retryable: isRetryableError(msg) || /abort/i.test(msg),
      error: msg.slice(0, 160),
      result: { text: offlineReply(messages, opts.fallbackName), offline: true, error: msg.slice(0, 160), latencyMs: performance.now() - t0 },
    };
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/**
 * 离线规则回复：没有可用端点时也必须能对话（保证“断网/断资金核心可用”）。
 * 只做三件事：接住情绪、确认事实、不编造。
 * 措辞不许像系统错误：不能说“连接失败/请检查网络”。
 */
export function offlineReply(messages: ChatMessage[], personaName = ''): string {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const memoryBlock = messages.find((m) => m.content.includes('[相关记忆]'))?.content ?? '';
  const memories = memoryBlock
    .split('\n')
    .filter((l) => /^\d+\.\s/.test(l.trim()))
    .map((l) => l.trim().replace(/^\d+\.\s*/, '').replace(/〔[^〕]*〕\s*$/, '').replace(/\[相关记忆\]/, '').trim())
    .filter(Boolean);
  const hasMemory = memories.length > 0;
  const userPart = last.split('[用户]').pop() ?? last;
  const isQuestion = /[？?]$/.test(userPart.trim()) || /(什么|哪|多少|谁|怎么|为什么)/.test(userPart);
  const asksRecall = /(记得|想起|上次|之前说|我说过|什么颜色|哪儿|哪里|吗)/.test(userPart);

  if (hasMemory && (asksRecall || isQuestion)) {
    // 兜底不要变成「记忆清单」——以前会把检索到的条目一条条念出来，像客服报数据。
    const m0 = String(memories[0] ?? '').slice(0, 60);
    const picks = [`记得啊，${m0}`, `嗯……你之前提过，${m0}`, `当然记得，${m0}`];
    return picks[Math.floor(Math.random() * picks.length)];
  }
  if (isQuestion) {
    const opts = ['这个我真想不起来，你给个线索我顺着想。', '有点模糊……你再提一句？', '嗯…我记岔了，你说的是哪回事来着？'];
    return opts[Math.floor(Math.random() * opts.length)];
  }
  if (/(难过|累|烦|想哭|崩溃)/.test(userPart)) {
    return '先别急着解释，累就是累。我在。';
  }
  if (/(谢谢|爱你|开心|太好了)/.test(userPart)) {
    return '嗯，我记着这会儿你挺高兴的。';
  }
  const who = personaName ? `${personaName}` : '我';
  return `${who}脑子卡了一下，等我缓过来再说。你先说，我听着。`;
}

/** 探活：只做一次轻量请求，代表“模型是否可用”；不常驻显存、不保持连接 */
export async function probe(cfg: ProviderConfig): Promise<{ ok: boolean; detail: string; retried?: boolean }> {
  const t0 = performance.now();
  const r = await chat(
    [{ role: 'user', content: 'ping' }],
    { ...cfg, maxTokens: 32, timeoutMs: Math.min(cfg.timeoutMs, 15000) },
    { retries: 0 },
  );
  // 思考型模型可能把额度全用在 reasoning 上，content 为空但服务是通的：不能判成离线
  if (r.error === 'empty_completion') {
    const retry = await chat(
      [{ role: 'user', content: 'ping' }],
      { ...cfg, maxTokens: 320, timeoutMs: Math.min(cfg.timeoutMs, 30000) },
      { retries: 0 },
    );
    const ms2 = Math.round(performance.now() - t0);
    if (!retry.offline && retry.text) {
      return { ok: true, detail: `ok ${ms2}ms（推理型模型：32 token 预算被推理吃光，已按 320 重试拿到正文）`, retried: true };
    }
    return {
      ok: retry.error === 'empty_completion',
      detail: `unreachable ${ms2}ms / ${retry.error ?? 'empty_completion'}（补测 320 token 仍无正文：换非推理模型或调大 provider.maxTokens）`,
      retried: true,
    };
  }
  const reachable = !r.offline;
  const ms = Math.round(performance.now() - t0);
  let detail = `${r.offline ? 'unreachable' : 'ok'} ${ms}ms`;
  if (r.error) detail += ' / ' + r.error;
  return { ok: reachable, detail };
}

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

/**
 * 带工具的模型调用（OpenAI tools 协议，非流式）：返回正文或 tool_calls。
 * 复用同一端点队列/熔断/快速失败；不做额外重试。
 */
export async function chatWithTools(
  messages: ChatMessage[],
  cfg: ProviderConfig,
  opts: { tools: unknown[]; temperature?: number; timeoutMs?: number; fallbackName?: string; priority?: number; toolChoice?: 'auto' | 'none' } = { tools: [] },
): Promise<{ text: string; toolCalls: ToolCall[]; offline: boolean; error?: string; usage?: { input?: number; output?: number } }> {
  const base = normalizeBaseUrl(cfg.baseUrl);
  if (!base) return { text: offlineReply(messages, opts.fallbackName), toolCalls: [], offline: true, error: 'no_base_url' };
  const circuit = circuitState(base);
  if (circuit.open) {
    // 同上：服务已经回来了就不再冤枉它
    if (await tcpReachable(base, 1200)) circuitSuccess(base);
    else return { text: offlineReply(messages, opts.fallbackName), toolCalls: [], offline: true, error: `model_circuit_open:${circuit.lastError ?? ''}` };
  }
  const reach = await tcpReachable(base, 1500);
  if (!reach) {
    circuitFailure(base, 'model_unreachable');
    return { text: offlineReply(messages, opts.fallbackName), toolCalls: [], offline: true, error: 'model_unreachable_fast' };
  }
  return enqueue(
    base,
    async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), Math.max(5_000, Number(opts.timeoutMs ?? cfg.timeoutMs)));
      try {
        const body: Record<string, unknown> = {
          model: cfg.model,
          messages,
          max_tokens: cfg.maxTokens,
          temperature: opts.temperature ?? 0.6,
          stream: false,
          tools: opts.tools,
          tool_choice: opts.toolChoice ?? 'auto',
          reasoning: { effort: 'none' },
          reasoning_effort: 'none',
        };
        if (/qwen3|qwen-?3|reason|deepseek-r1|think/i.test(String(cfg.model ?? ''))) body.chat_template_kwargs = { enable_thinking: false };
        const res = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        if (!res.ok) {
          const detail = await safeText(res);
          circuitFailure(base, `http_${res.status}`);
          return { text: offlineReply(messages, opts.fallbackName), toolCalls: [], offline: true, error: `http_${res.status}${detail ? ':' + detail.slice(0, 120) : ''}` };
        }
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const msg = json.choices?.[0]?.message;
        const toolCalls: ToolCall[] = (msg?.tool_calls ?? [])
          .filter((c) => c?.function?.name)
          .map((c, i) => ({ id: String(c.id ?? `call_${i}`), name: String(c.function!.name), args: String(c.function!.arguments ?? '{}') }));
        const text = String(msg?.content ?? '').trim();
        circuitSuccess(base);
        return { text, toolCalls, offline: false, usage: { input: json.usage?.prompt_tokens, output: json.usage?.completion_tokens } };
      } catch (e) {
        circuitFailure(base, e instanceof Error ? e.message : String(e));
        return { text: offlineReply(messages, opts.fallbackName), toolCalls: [], offline: true, error: e instanceof Error ? e.message : String(e) };
      } finally {
        clearTimeout(timer);
      }
    },
    Number(opts.priority ?? 5),
  );
}
