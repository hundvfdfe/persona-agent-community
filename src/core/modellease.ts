import { AsyncLocalStorage } from 'node:async_hooks';
import { open as openFile, readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 全局模型租约（本机只有一块卡、一份提交内存）。
 *
 * 现场事故：文本主模型（LM Studio 里的 27B）正在加载/推理时，ComfyUI 又把 H3 的
 * UNET+文本编码器往同一张卡里塞，两份大模型同时申请 commit → Windows 直接
 * Resource-Exhaustion 杀进程。所以「LLM 推理」与「ComfyUI 渲染」必须互斥：
 * 同一时刻只允许一个重活持有租约，进入前先把对方卸掉。
 *
 * 两层锁：
 *  1) 进程内：promise 串行链（同一进程里的并发请求排队）；
 *  2) 跨进程：%TEMP%\persona-model-lease.lock 独占文件（服务进程与临时脚本/子进程之间也互斥）。
 *
 * 嵌套：用 AsyncLocalStorage 记住当前任务已持有的种类。同一条调用链里再申请
 * 就视为嵌套，不再重复抢锁（避免自锁）；但「在画图任务里申请 LLM」是明确禁止的
 * （那正是崩溃场景），此时返回 null，让调用方走离线兜底。
 */

export type ModelKind = 'llm' | 'comfy' | 'voice';

const LEASE_FILE = join(tmpdir(), 'persona-model-lease.lock');
// 一次出视频可能要十几分钟（含模型加载），超过这个时间视为残留锁
const STALE_MS = 40 * 60_000;

const holder = new AsyncLocalStorage<ModelKind>();
let chain: Promise<unknown> = Promise.resolve();
let inProcessKind: ModelKind | null = null;

export function currentLeaseKind(): ModelKind | null {
  return inProcessKind ?? holder.getStore() ?? null;
}

async function acquireFile(kind: ModelKind, timeoutMs: number): Promise<boolean> {
  // 测试/离线校验模式（scripts/test-all.mjs 会设这个）：不抢跨进程锁。
  // 原因：本机常驻服务常年持有 llm 租约，测试进程一抢就互等 180s（acceptance-check 实测超时）。
  // 只影响「是否有别人在用卡」这一层；进程内的串行链照旧，互斥语义在单进程里仍然成立。
  if (process.env.PERSONA_NO_MODEL_LEASE === '1') return true;
  const t0 = Date.now();
  for (;;) {
    try {
      const fh = await openFile(LEASE_FILE, 'wx');
      try {
        await fh.writeFile(`${kind}|${process.pid}|${Date.now()}`);
      } finally {
        await fh.close();
      }
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // 残留锁判定（现场踩过：服务被 OOM 杀掉后锁文件留在 %TEMP%，导致之后所有租约都拿不到、
      // 聊天永远回「主模型让显存」）。两种残留都要清：① 持有者进程已经不在了；② 太久没动静。
      let stale = false;
      try {
        const body = await readFile(LEASE_FILE, 'utf8').catch(() => '');
        const pid = Number(String(body).split('|')[1] ?? 0);
        if (pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ESRCH') stale = true;
          }
        } else if (pid === process.pid) {
          // 同进程却拿不到：说明是上一次崩溃前留下的，直接清
          stale = true;
        }
        const st = await stat(LEASE_FILE);
        if (Date.now() - st.mtimeMs > STALE_MS) stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        await unlink(LEASE_FILE).catch(() => undefined);
        continue;
      }
      if (timeoutMs <= 0) return false;
      if (Date.now() - t0 > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

/** 进入某个重活之前，把「对方」卸掉（这是真正省内存的动作，不只是排队）。 */
async function evictOthers(kind: ModelKind): Promise<void> {
  if (kind === 'comfy') {
    try {
      const p = (await import('./provider.ts')) as unknown as {
        unloadAllLmsModels?: () => Promise<string[]>;
        loadedLmsModelIds?: () => Promise<string[] | null>;
      };
      // 卸到「确实没有模型驻留」为止：卸不动就宁可等，也不能让 ComfyUI 叠在 15GB 主模型上装模型
      for (let i = 0; i < 12; i++) {
        const gone = (await p.unloadAllLmsModels?.()) ?? [];
        if (gone.length) console.log(`[model-lease] comfy 之前卸掉 LLM：${gone.join(', ')}`);
        const left = (await p.loadedLmsModelIds?.()) ?? null;
        if (left && left.length === 0) break;
        if (left === null) break; // 查不到就别死等
        await new Promise((r) => setTimeout(r, 5000));
      }
    } catch {
      /* provider 不可用就跳过 */
    }
    await waitFreeMemGB(10, 90_000);
    return;
  }
  // llm / voice：先让 ComfyUI 放出显存
  // 2026-11-23 修：ComfyUI 根本没在跑时，**不存在「双大模型抢卡」的冲突**，不必再等内存。
  // 现场：本机常驻 27B（约 15GB）后 freemem 常年 5–7GB，达标不了 8GB → 每次聊天白等 15 秒，
  // acceptance-check（30 轮对话）直接 180 秒超时。只有 ComfyUI 活着才需要这段等待。
  let comfyRunning = false;
  try {
    const c = (await import('./comfy.ts')) as unknown as { freeComfyMemory?: () => Promise<string> };
    const detail = (await c.freeComfyMemory?.()) ?? '';
    comfyRunning = detail !== 'comfy_unreachable';
    if (detail && detail !== 'freed' && detail !== 'comfy_unreachable') {
      console.log(`[model-lease] ${kind} 之前释放 ComfyUI 显存：${detail}`);
    }
  } catch {
    /* comfy 不可用就跳过（也就不用等内存） */
  }
  // 聊天侧不能为了等内存把用户晾着：给它 15 秒，等不到就先跑（真要爆也在加载处兜底）
  if (comfyRunning) await waitFreeMemGB(8, 15_000);
}

/** 等物理内存回落到某个水平（模型卸载后 Windows 归还内存需要几秒）。 */
async function waitFreeMemGB(minGB: number, budgetMs: number): Promise<boolean> {
  const { freemem } = await import('node:os');
  const t0 = Date.now();
  for (;;) {
    if (freemem() / 1024 ** 3 >= minGB) return true;
    if (Date.now() - t0 > budgetMs) return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * 尝试拿租约：拿到返回 release 函数，拿不到返回 null（调用方自己兜底）。
 * nested=true 表示当前任务已经持有租约，这只是嵌套调用：同名/其它种类都直接放行。
 */
export async function tryModelLease(kind: ModelKind, timeoutMs = 0): Promise<(() => void) | null> {
  const already = holder.getStore();
  if (already) {
    if (kind === 'llm' && already === 'comfy') return null; // 画图途中不许再叫 LLM，正是崩溃场景
    return () => undefined;
  }
  const prev = chain;
  let release!: () => void;
  chain = new Promise<void>((r) => {
    release = r;
  });
  // 进程内排队也要受 timeoutMs 约束：否则「画图途中聊天」会一直挂在队尾而不是立刻兜底
  const queuedAt = Date.now();
  const okPrev = await Promise.race([
    prev.then(() => true).catch(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(0, timeoutMs))),
  ]);
  if (!okPrev) {
    release();
    return null;
  }
  const chainWait = Date.now() - queuedAt;
  if (chainWait >= 3000) {
    // 用户话等这么久通常意味着后台 tick 正占着租约：留一条可 grep 的日志，别让下次只能靠猜
    console.log(`[model-lease] chain-wait ${kind} ${chainWait}ms pid=${process.pid}`);
  }
  const got = await acquireFile(kind, Math.max(0, timeoutMs - 0));
  if (!got) {
    release();
    return null;
  }
  inProcessKind = kind;
  console.log(`[model-lease] acquire ${kind} pid=${process.pid}`);
  let done = false;
  const releaseFn = () => {
    if (done) return;
    done = true;
    inProcessKind = null;
    console.log(`[model-lease] release ${kind} pid=${process.pid}`);
    // 测试模式没真正拿过文件锁（acquireFile 直接返回 true），绝不能在这里 unlink——
    // 那会删掉常驻服务的锁，等于把真实互斥打开，两边一起上卡可能直接撑爆内存。
    if (process.env.PERSONA_NO_MODEL_LEASE !== '1') void unlink(LEASE_FILE).catch(() => undefined);
    release();
  };
  try {
    await evictOthers(kind);
  } catch {
    /* 卸载失败也继续，至少已经互斥 */
  }
  return releaseFn;
}

/** 等到拿到租约为止（默认最多 30 分钟），用于必须完成的出图/出视频。 */
export async function withModelLease<T>(kind: ModelKind, fn: () => Promise<T>, timeoutMs = 30 * 60_000): Promise<T> {
  const release = await tryModelLease(kind, timeoutMs);
  if (!release) {
    throw new Error(`model_lease_timeout:${kind}`);
  }
  try {
    return await holder.run(kind, fn);
  } finally {
    release();
  }
}
