import { readFile, writeFile, mkdir, unlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Engine } from './pipeline.ts';
import { comfyAssetPath, rootOf } from './comfy.ts';

/** ACE-Step 1.5 歌曲生成：歌词 + 风格/情绪 → 带人声的 mp3。
 *  与主模型互斥：生成前写 swap 锁并卸载 27B，结束后重载。 */

export interface SongRequest {
  lyrics: string;
  style?: string;
  title?: string;
  durationSec?: number;
  bpm?: number;
  language?: string;
  keyscale?: string;
  seed?: number;
}

/** 唱歌结果要发回哪里：必须带上入站会话，不能固定发给创建者私信。 */
export interface SongDeliveryTarget {
  platform?: string;
  scope_type?: string;
  scope_id?: string;
  requester?: string;
  requester_name?: string;
  group_name?: string;
  conversationId?: string;
  conversationShortId?: string;
}

export interface SongResult {
  ok: boolean;
  reason?: string;
  file?: string;
  ms: number;
  promptId?: string;
  swap?: { unloaded?: boolean; reloaded?: boolean; detail?: string };
}

const DEFAULT_STYLE = 'Chinese pop ballad, soft female vocal, warm piano, gentle strings, emotional, intimate';

/** 唱歌前由主模型先出的创作策划：歌名/歌词/曲风/时长/封面提示词。 */
interface SongPlan {
  title: string;
  lyrics: string;
  style: string;
  bpm: number;
  durationSec: number;
  coverPrompt: string;
  source: 'model' | 'fallback';
}

function cleanSongSeed(raw: unknown): string {
  let s = String(raw ?? '')
    .replace(/@[^\s，,。！!？?、]+/g, ' ')
    .replace(/^点歌要求[：:]\s*/g, '')
    .replace(/(?:在群里|在私信里|私信里|群里|麻烦|请|你)[，,：:\s]*/g, ' ')
    .replace(/^(?:给我|帮我|再|来|唱|点)?(?:一)?(?:个|首)?歌[，,。.！!？?\s]*/g, '')
    .replace(/这次(?:要)?好听(?:点|一点|一些)?(?:的)?(?:就行)?[，,。.！!？?\s]*/g, '')
    .replace(/(?:就行|可以吗|好不好|吧|呀|啊|哦|嘛)[，,。.！!？?\s]*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 只剩“唱个歌/好听点”这类命令时，不把它当主题，交给模型按情绪写。
  if (/^(?:唱|点|来|好听|歌|的|就行|这次|一个|一首)+$/.test(s) || s.length < 3) s = '';
  return s.slice(0, 180);
}

/** 模型偶尔会把解释/编号/JSON 键混进歌词：只留真正像歌词的短句。 */
function normalizeLyrics(raw: unknown): string {
  const bad = /(json|lyrics|title|style|cover|prompt|歌名|歌词|曲风|封面|点歌|要求|解释|输出|字段|^\s*[{[\]}]\s*$)/i;
  return String(raw ?? '')
    .replace(/```(?:json)?/gi, '')
    .split(/\r?\n/)
    .map((s) => s.replace(/^[\d.、\-*）)】\s]+/, '').replace(/["“”'`]/g, '').trim())
    .filter((s) => s.length >= 4 && s.length <= 28 && !bad.test(s) && !s.startsWith('@'))
    .slice(0, 8)
    .join('\n');
}

function fallbackSongPlan(seed: string, durationSec: number): SongPlan {
  const theme = cleanSongSeed(seed).replace(/[，,。.！!？?、]/g, ' ').trim().slice(0, 12);
  const title = theme ? `${theme}的小歌`.slice(0, 12) : '晚风替我说';
  const lyrics = theme
    ? `${theme}落在晚风里\n我把没说完的话唱给你\n灯一盏一盏亮起来\n你听这一小段\n就当我在你身边`
    : '晚风把心事吹成歌\n灯下的影子慢慢拉长\n我把没说完的话唱给你\n你听这一小段\n就当我在你身边';
  return {
    title,
    lyrics,
    style: DEFAULT_STYLE,
    bpm: 92,
    durationSec,
    coverPrompt: `独立音乐单曲封面，主题「${title}」，黄昏海面与旧磁带，暖橙与深蓝对比，电影感构图，柔和颗粒质感，留白，无文字无水印无logo`,
    source: 'fallback',
  };
}

function parseSongPlan(raw: string, fallback: SongPlan): SongPlan {
  const txt = String(raw ?? '').replace(/```(?:json)?/gi, '').trim();
  let o: any = null;
  const a = txt.indexOf('{');
  const b = txt.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { o = JSON.parse(txt.slice(a, b + 1)); } catch { o = null; }
  }
  // 本地模型偶尔不守 JSON：字段用中文名、值不加引号、或正文里夹解释。
  // 这里不要求它完美，只把 title/lyrics/style/bpm/durationSec/coverPrompt 抓出来。
  if (!o) {
    const pick = (keys: string[]): string => {
      for (const k of keys) {
        const q = new RegExp(`["“]?${k}["”]?\\s*[:：]\\s*["“]([\\s\\S]*?)["”]\\s*(?:,|\\n|$)`, 'i').exec(txt);
        if (q?.[1]) return q[1].replace(/\\n/g, '\n').trim();
        const p = new RegExp(`["“]?${k}["”]?\\s*[:：]\\s*([^\\n,}]+)`, 'i').exec(txt);
        if (p?.[1]) return p[1].replace(/^["“]|["”]$/g, '').trim();
      }
      return '';
    };
    o = {
      title: pick(['title', '歌名']),
      lyrics: pick(['lyrics', '歌词']),
      style: pick(['style', '曲风']),
      bpm: pick(['bpm']),
      durationSec: pick(['durationSec', 'duration', '时长']),
      coverPrompt: pick(['coverPrompt', 'cover', '封面提示词', '封面']),
    };
  }
  const lyricsRaw = Array.isArray(o?.lyrics) ? o.lyrics.join('\n') : String(o?.lyrics ?? '');
  const lyrics = normalizeLyrics(String(lyricsRaw).replace(/\\n/g, '\n').replace(/\\"/g, '"'));
  if (lyrics.split('\n').filter(Boolean).length < 3) return fallback;
  const title = String(o?.title ?? '').replace(/[《》"“”'`]/g, '').replace(/\s+/g, '').slice(0, 12) || fallback.title;
  const style = String(o?.style ?? '').trim().slice(0, 180);
  if (!/vocal|pop|ballad|folk|jazz|r&b|rock|electronic|piano|guitar|female|male/i.test(style)) return fallback;
  const bpm = Math.max(60, Math.min(130, Number(o?.bpm ?? fallback.bpm) || fallback.bpm));
  const durationSec = Math.max(20, Math.min(45, Number(o?.durationSec ?? fallback.durationSec) || fallback.durationSec));
  const coverPrompt = String(o?.coverPrompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (coverPrompt.length < 20) return { ...fallback, title, lyrics, style, bpm, durationSec };
  return { title, lyrics, style, bpm, durationSec, coverPrompt, source: 'model' };
}

/** 先让主模型过一遍点歌任务：不是只写四句词，而是把歌名、歌词、曲风、
 *  时长、BPM 和封面画面都定下来，后续 ComfyUI 只负责执行。 */
async function makeSongPlan(engine: Engine, seed: string, durationSec: number): Promise<SongPlan> {
  const fallback = fallbackSongPlan(seed, durationSec);
  try {
    const { chat } = await import('./provider.ts');
    const { activeProvider } = await import('./settings.ts');
    const v = (await engine.settings.load()).values;
    const active = activeProvider(v);
    const kernel = await engine.persona.load().catch(() => null as any);
    const name = String(kernel?.name ?? '她');
    const traits = Array.isArray(kernel?.traits) ? kernel.traits.slice(0, 4).join('、') : '';
    const mood = String(engine.emotion?.label ?? '平静');
    const sys =
      `你是「${name}」，正在聊天里给听众唱一首短歌。先做创作策划，再交给音乐模型执行。` +
      '只输出一个 JSON 对象，不要 markdown、不要解释、不要思维过程、不要前后缀。字段：' +
      'title（中文歌名，4-12字）、lyrics（4-6行中文歌词，每行6-16字，押韵、口语、贴合点歌内容）、' +
      'style（英文 ACE-Step 曲风标签，必须包含 vocal，例如 Chinese pop ballad, soft female vocal, warm piano）、' +
      'bpm（60-130）、durationSec（20-45）、coverPrompt（40-100字中文封面提示词，全新场景，明确光线/色调/画风，' +
      '不要文字、标题、水印、logo）。不能复述用户原话、@、点歌要求或任何字段名。' +
      '严格按这个形状输出：{"title":"晚风替我说","lyrics":"晚风把心事吹成歌\\n灯下影子慢慢拉长\\n我把没说完的话唱给你\\n你听这一小段\\n就当我在你身边",' +
      '"style":"Chinese pop ballad, soft female vocal, warm piano, gentle strings","bpm":92,"durationSec":30,' +
      '"coverPrompt":"黄昏海边的旧磁带与一盏暖灯，暖橙和深蓝对比，电影感构图，柔和颗粒，留白，无文字无水印"}';
    const msg: Array<{ role: 'system' | 'user'; content: string }> = [
      { role: 'system', content: sys },
      {
        role: 'user',
        content: `点歌要求：${seed || '没有具体主题，按你此刻的情绪写一首'}\n人格：${name}${traits ? '，' + traits : ''}\n此刻情绪：${mood}\n请为这次点歌做完整创作策划。`,
      },
    ];
    const cfg = { ...active, timeoutMs: 75_000, maxTokens: 900 } as never;
    // 如果此刻正好有画图/换声在让显存，主模型会被临时标记不可用。
    // 唱歌策划不能因此退回模板：先等它让完（最多 45 秒），再让主模型写。
    for (let i = 0; i < 45 && process.env.PERSONA_MAIN_MODEL_SWAPPING === '1'; i++) {
      await new Promise((res) => setTimeout(res, 1000));
    }
    const r = await chat(msg, cfg, { temperature: 0.75 });
    const raw = String(r.text ?? '');
    await writeFile(join(rootOf(engine as never), 'runtime', 'song-plan-last.json'), JSON.stringify({ at: Date.now(), offline: r.offline, error: r.error, raw: raw.slice(0, 2000), seed }, null, 2), 'utf8').catch(() => undefined);
    if (r.offline || !raw.trim()) return fallback;
    let plan = parseSongPlan(raw, fallback);
    if (plan.source === 'model') return plan;
    // 第一次格式不合格时，用更短的“只填模板”再问一遍；本地模型常第一次带解释、第二次才纯 JSON。
    const r2 = await chat(
      [
        { role: 'system', content: `只输出一行合法 JSON，不要任何解释。模板：{"title":"","lyrics":"第一行\\n第二行\\n第三行\\n第四行","style":"Chinese pop ballad, soft female vocal, warm piano","bpm":92,"durationSec":30,"coverPrompt":""}` },
        { role: 'user', content: `根据这个点歌要求填模板，歌词必须是4-6行中文、每行6-16字，不能复述原话：${seed || '按此刻情绪写一首'}` },
      ],
      { ...active, timeoutMs: 60_000, maxTokens: 700 } as never,
      { temperature: 0.45 },
    );
    const raw2 = String(r2.text ?? '');
    await writeFile(join(rootOf(engine as never), 'runtime', 'song-plan-retry.json'), JSON.stringify({ at: Date.now(), offline: r2.offline, error: r2.error, raw: raw2.slice(0, 2000) }, null, 2), 'utf8').catch(() => undefined);
    if (!r2.offline && raw2.trim()) plan = parseSongPlan(raw2, plan);
    return plan;
  } catch {
    return fallback;
  }
}

/* ---------------- 确定性兜底：主人要听歌就一定唱 ----------------
 * 2026-11-28 实测：工具循环开着（intent=true），但本地模型 calls=0，它只回一句
 * 「我现在还不会唱歌」——sing 工具根本没被发起。所以歌词+生成改成不依赖 function call：
 * turn() 检测到「唱」就直接调这里，模型先做完整创作策划，再交给 ACE。
 * 2026-12-02：唱歌全程挂 withLongTask('song')，并把阶段写进「此刻」，
 * 否则后台写词/生成/换声 3 分钟，大屏一直显示「静候」，看起来像发呆。 */
export async function autoSing(
  engine: Engine,
  opts: { seed?: string; style?: string; durationSec?: number; lyrics?: string; deliver?: SongDeliveryTarget },
): Promise<{ ok: boolean; queued?: boolean; reason?: string }> {
  const eng = engine as unknown as {
    __singBusy?: boolean;
    __singPending?: Array<{ opts: { seed?: string; style?: string; durationSec?: number; lyrics?: string; deliver?: SongDeliveryTarget }; at: number }>;
  };
  if (eng.__singBusy) {
    // 群里连续 @ 不能只回一句“排着”然后丢掉：把这次点歌真正放进队列，
    // 当前这首发完后自动接着唱。最多排 3 首，后来居上时丢掉最旧的。
    const pending = (eng.__singPending ??= []);
    if (pending.length >= 3) pending.shift();
    pending.push({ opts: { ...opts }, at: Date.now() });
    return { ok: false, queued: true, reason: 'sing_busy_queued' };
  }
  eng.__singBusy = true;
  const seed = cleanSongSeed(opts.seed) || '想给你唱一小段';
  const fallbackDuration = Math.max(20, Math.min(45, Number(opts.durationSec ?? 30) || 30));
  void (async () => {
    let plan = fallbackSongPlan(seed, fallbackDuration);
    try {
      engine.setTaskStage('song', '主模型在过任务：定歌名、写歌词、定曲风、写封面提示词', '正在写歌');
      plan = await makeSongPlan(engine, seed, fallbackDuration);
      await engine.withLongTask('song', async () => {
        engine.setTaskStage('song', '歌词、曲风和封面提示词定了，正在生成伴奏与人声', '正在唱歌');
        const r = await composeSong(engine, {
          lyrics: plan.lyrics,
          title: plan.title,
          style: plan.style,
          bpm: plan.bpm,
          durationSec: plan.durationSec,
        });
        if (!r.ok) {
          engine.noteError('唱歌失败', String(r.reason ?? 'unknown'));
          await engine.store
            .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { action: 'sing_auto', ok: false, error: String(r.reason ?? 'unknown'), planSource: plan.source } })
            .catch(() => undefined);
          return;
        }
        engine.setTaskStage('song', '正在为这首歌生成一张全新封面', '正在做封面');
        const sent = await sendSong(engine, r.file as string, {
          target: opts.deliver,
          title: plan.title,
          lyrics: plan.lyrics,
          style: plan.style,
          coverPrompt: plan.coverPrompt,
          seconds: plan.durationSec,
        });
        if (!sent.ok) engine.noteError('唱歌发送失败', String(sent.error ?? 'unknown'));
        await engine.store
          .audit({
            at: Date.now(),
            type: 'idle',
            scope: 'express',
            detail: {
              action: 'sing_auto',
              ok: true,
              ms: r.ms,
              title: plan.title,
              planSource: plan.source,
              lyrics: plan.lyrics.slice(0, 80),
              style: plan.style.slice(0, 80),
              durationSec: plan.durationSec,
              file: r.file,
              sent: sent.ok,
              via: (sent as { via?: string }).via,
              error: sent.ok ? undefined : String((sent as { error?: string }).error ?? 'unknown'),
            },
          })
          .catch(() => undefined);
      }, { label: '正在唱歌', title: '正在唱歌' });
    } catch (e) {
      engine.noteError('唱歌失败', String((e as Error)?.message ?? e).slice(0, 200));
      await engine.store
        .audit({ at: Date.now(), type: 'idle', scope: 'express', detail: { action: 'sing_auto', ok: false, error: e instanceof Error ? e.message.slice(0, 160) : 'error' } })
        .catch(() => undefined);
    } finally {
      engine.clearTaskStage('song');
      eng.__singBusy = false;
      // 当前这首彻底发完后，自动接着唱排队里的下一首；先给 1.5 秒让发送收尾。
      const next = eng.__singPending?.shift();
      if (next) {
        setTimeout(() => {
          void autoSing(engine, next.opts).catch((e) => {
            engine.noteError('排队唱歌失败', String((e as Error)?.message ?? e).slice(0, 160));
          });
        }, 1500);
      }
    }
  })();
  return { ok: true, queued: true };
}

/* ---------------- 唱歌音色统一（Seed-VC，可选） ----------------
 * ACE 只能按 tags 选一个女声，无法指定成她说话的音色。
 * 这里在 ACE 出干声后，用同一份 voice.refAudio 做零样本换声（f0 条件保留旋律）。
 * 独立 venv、只用 CPU。换声失败整首失败，绝不回退 ACE 原轨。 */

function runCmd(cmd: string, args: string[], opts: { cwd?: string; timeoutMs: number; env?: Record<string, string> }): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child: any;
    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch { /* ignore */ }
      finish(false, 'timeout');
    }, opts.timeoutMs);
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: { ...process.env, ...(opts.env ?? {}) } });
    } catch (e) {
      finish(false, String((e as Error)?.message ?? e).slice(0, 160));
      return;
    }
    child.stdout?.on('data', (d: any) => { out += String(d); });
    child.stderr?.on('data', (d: any) => { out += String(d); });
    child.on('error', (e: any) => finish(false, String(e?.message ?? e).slice(0, 160)));
    child.on('close', (code: number | null) => finish(code === 0, `exit=${code} ${out.slice(-300)}`));
  });
}

function pickSvc(root: string, v: any): { dir: string; py: string } | null {
  const candidates = [
    String(v['song.svcDir'] ?? '').trim(),
    String(process.env.PERSONA_SVC_DIR ?? '').trim(),
    join(root, '..', 'seed-vc', 'seed-vc-main'),
    join(root, 'seed-vc', 'seed-vc-main'),
  ].filter(Boolean);
  const dir = candidates.find((p) => existsSync(join(p, 'inference.py')));
  if (!dir) return null;
  const pyCandidates = [
    String(v['song.svcPython'] ?? '').trim(),
    String(process.env.PERSONA_SVC_PYTHON ?? '').trim(),
    join(dir, '..', 'venv', 'Scripts', 'python.exe'),
    join(root, '..', 'seed-vc', 'venv', 'Scripts', 'python.exe'),
  ].filter(Boolean);
  const py = pyCandidates.find((p) => existsSync(p));
  return py ? { dir, py } : null;
}

async function newestWav(dir: string, sinceMs: number): Promise<string> {
  const files = await readdir(dir).catch(() => [] as string[]);
  let best = '';
  let bestAt = sinceMs - 1000;
  for (const name of files) {
    if (!/^vc_.*\.wav$/i.test(name)) continue;
    const p = join(dir, name);
    try {
      const st = await (await import('node:fs/promises')).stat(p);
      if (st.mtimeMs >= bestAt) { bestAt = st.mtimeMs; best = p; }
    } catch { /* ignore */ }
  }
  return best;
}

/** 把 ACE 原唱换成参考音色（可选）。
 *  2026-12-02 实测：换声会把 ACE 的立体声 48k 伴奏压成单声道 44.1k，听感明显变薄；
 *  用户认可的 20:24 那首就是原唱直出。所以 voiceMatch=false 时直接交付原唱，绝不强转。
 *  只有明确打开 voiceMatch 才走 Seed-VC，且失败就整首失败，不回退。 */
async function matchVoice(root: string, file: string, v: any): Promise<{ file: string; detail: string }> {
  if (v['song.voiceMatch'] === false) return { file, detail: 'voice_match_disabled' };
  const svc = pickSvc(root, v);
  if (!svc) throw new Error('svc_not_installed');
  const ref = String(v['voice.refAudio'] ?? '').trim();
  if (!ref || !existsSync(ref)) throw new Error('svc_no_reference');
  const base = file.replace(/\.[a-z0-9]+$/i, '');
  const work = join(root, 'runtime', 'song-svc');
  await mkdir(work, { recursive: true });
  const srcWav = `${base}.svc-src.wav`;
  const ff = String(v['dynamic.ffmpegPath'] ?? '').trim() || 'ffmpeg';
  const c1 = await runCmd(ff, ['-y', '-i', file, '-ar', '44100', '-ac', '1', srcWav], { timeoutMs: 90_000 });
  if (!c1.ok) throw new Error(`svc_ffmpeg_src:${c1.detail}`);
  const steps = Math.max(10, Math.min(60, Number(v['song.svcSteps'] ?? 30)));
  const t0 = Date.now();
  const c2 = await runCmd(svc.py, [
    'inference.py', '--source', srcWav, '--target', ref, '--output', work,
    '--f0-condition', 'True', '--auto-f0-adjust', 'True',
    '--diffusion-steps', String(steps), '--fp16', 'False',
  ], {
    cwd: svc.dir,
    timeoutMs: Math.max(2, Number(v['song.svcTimeoutMin'] ?? 10)) * 60_000,
    env: { HF_ENDPOINT: String(v['song.svcHfEndpoint'] ?? 'https://hf-mirror.com'), PYTHONIOENCODING: 'utf-8' },
  });
  if (!c2.ok) throw new Error(`svc_failed:${c2.detail}`);
  const outWav = await newestWav(work, t0);
  if (!outWav) throw new Error('svc_no_output');
  const outMp3 = `${base}-svc.mp3`;
  const c3 = await runCmd(ff, ['-y', '-i', outWav, '-codec:a', 'libmp3lame', '-b:a', '192k', outMp3], { timeoutMs: 90_000 });
  if (!c3.ok) throw new Error(`svc_ffmpeg_out:${c3.detail}`);
  // 只留换声成品；原唱和中间 wav 立刻删除，磁盘上不存在机械音可被误发。
  await Promise.all([unlink(file).catch(() => undefined), unlink(srcWav).catch(() => undefined)]);
  return { file: outMp3, detail: 'voice_matched' };
}

function nowId(): string {
  return new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 7);
}

async function httpJson(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<{ status: number; json: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    const text = await r.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
    return { status: r.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function promptError(json: any): string {
  if (!json) return '';
  const err = json.error ?? json;
  const parts: string[] = [];
  if (typeof err === 'string') parts.push(err);
  else if (err?.message) parts.push(String(err.message));
  const nodeErrors = json.node_errors;
  if (nodeErrors && typeof nodeErrors === 'object') {
    for (const [id, v] of Object.entries<any>(nodeErrors)) {
      const e = v?.errors?.[0];
      if (e) parts.push(`${id}:${e.message ?? e.type ?? 'error'}`);
    }
  }
  return parts.filter(Boolean).join('; ').slice(0, 300);
}

function pickAudio(outputs: any): { filename: string; subfolder: string; type: string } | null {
  for (const node of Object.values<any>(outputs ?? {})) {
    for (const key of ['audio', 'gifs', 'files']) {
      const arr = node?.[key];
      if (Array.isArray(arr)) {
        for (const it of arr) {
          if (it && typeof it.filename === 'string' && /\.(mp3|flac|wav|m4a|ogg)$/i.test(it.filename)) {
            return { filename: it.filename, subfolder: String(it.subfolder ?? ''), type: String(it.type ?? 'output') };
          }
        }
      }
    }
  }
  return null;
}

async function loadApiTemplate(): Promise<any> {
  const raw = await readFile(comfyAssetPath('song_ace_step15.json'), 'utf8');
  return JSON.parse(raw);
}

export async function composeSong(engine: Engine, req: SongRequest): Promise<SongResult> {
  const t0 = Date.now();
  const lyrics = String(req.lyrics ?? '').trim();
  if (!lyrics) return { ok: false, reason: 'empty_lyrics', ms: Date.now() - t0 };
  const v = (await engine.settings.load()).values;
  if (v['song.enabled'] === false) return { ok: false, reason: 'song_disabled', ms: Date.now() - t0 };
  if (v['comfy.enabled'] === false) return { ok: false, reason: 'comfy_disabled', ms: Date.now() - t0 };
  const url = String(v['comfy.url'] ?? 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const root = rootOf(engine as any);
  const swapLockFile = join(root, 'runtime', 'comfy-swap.lock');
  const duration = Math.max(10, Math.min(180, Number(req.durationSec ?? v['song.durationSec'] ?? 45)));
  const bpm = Math.max(40, Math.min(220, Number(req.bpm ?? v['song.bpm'] ?? 95)));
  const style = String(req.style ?? v['song.style'] ?? DEFAULT_STYLE).trim();
  const language = String(req.language ?? v['song.language'] ?? 'zh');
  const keyscale = String(req.keyscale ?? 'E minor');
  const seed = Number(req.seed ?? Math.floor(Math.random() * 1e9));

  const api = await loadApiTemplate();
  // 2026-11-28：turbo 唱中文吐字糊（ASR 一个字都识别不出）。模型改成可配置：
  // 用户自己下非 turbo（base / sft / xl）放 diffusion_models，这里按名字适配采样参数。
  const unet = String(v['song.unet'] ?? 'acestep_v1.5_base.safetensors').trim() || 'acestep_v1.5_base.safetensors';
  const isTurbo = /turbo/i.test(unet);
  for (const [id, node] of Object.entries<any>(api)) {
    const cls = node.class_type;
    const ins = node.inputs ?? {};
    if (cls === 'UNETLoader') {
      ins.unet_name = unet;
    }
    if (cls === 'TextEncodeAceStepAudio1.5') {
      ins.tags = style;
      ins.lyrics = lyrics;
      ins.seed = seed;
      ins.bpm = bpm;
      ins.duration = duration;
      ins.timesignature = '4';
      ins.language = language;
      ins.keyscale = keyscale;
      ins.generate_audio_codes = true;
      ins.cfg_scale = 2.0;
      ins.temperature = 0.85;
      ins.top_p = 0.9;
      ins.top_k = 0;
      ins.min_p = 0;
    } else if (cls === 'EmptyAceStep1.5LatentAudio') {
      ins.seconds = duration;
      ins.batch_size = 1;
    } else if (cls === 'KSampler') {
      ins.seed = seed;
      ins.steps = Number(v['song.steps'] ?? (isTurbo ? 8 : 40));
      // turbo 是蒸馏版，cfg 必须 1；非 turbo（base/sft）才吃 cfg，太低会唱糊
      ins.cfg = isTurbo ? 1 : Math.max(1, Math.min(12, Number(v['song.cfg'] ?? 4)));
      ins.sampler_name = 'euler';
      ins.scheduler = 'simple';
      ins.denoise = 1;
    } else if (cls === 'SaveAudioMP3' || cls === 'SaveAudioAdvanced' || cls === 'SaveAudio') {
      ins.filename_prefix = `audio/persona-song-${nowId()}`;
      if (cls === 'SaveAudioMP3') ins.quality = String(v['song.audioQuality'] ?? 'V0');
    }
  }

  const swap: SongResult['swap'] = {};
  const { mainModelInfo, unloadMainModel, reloadMainModel } = await import('./comfy.ts');
  const info = await mainModelInfo(v);
  let locked = false;
  // 唱歌同样是 ComfyUI 上的重活：先拿 'comfy' 租约，和「文本/画图/说话」互斥。
  // 以前只写让位锁、没进租约，所以「正在唱一半又来一张图」会两边一起抢 16G 显存。
  let songLease: (() => void) | null = null;
  try {
    const ml = (await import('./modellease.ts')) as unknown as {
      tryModelLease: (k: 'llm' | 'comfy' | 'voice', ms?: number) => Promise<(() => void) | null>;
    };
    songLease = await ml.tryModelLease('comfy', 300_000);
  } catch {
    songLease = null;
  }
  if (!songLease) return { ok: false, reason: 'comfy_lease_busy', ms: Date.now() - t0, swap };
  try {
  try {
    engine.setTaskStage('song', '正在把伴奏模型上卡，生成曲子和人声', '正在唱歌');
    if (v['comfy.unloadMainModel'] !== false && info.local) {
      await writeFile(swapLockFile, JSON.stringify({ at: Date.now(), pid: process.pid, kind: 'song' }), 'utf8').catch(() => undefined);
      process.env.PERSONA_MAIN_MODEL_SWAPPING = '1';
      locked = true;
      const u = await unloadMainModel(info);
      swap.unloaded = u.ok;
      swap.detail = u.detail;
    }
    const { ensureComfy } = await import('./services.ts');
    const up = await ensureComfy(v);
    if (!up.ok) return { ok: false, reason: `comfy_start_failed:${up.detail}`, ms: Date.now() - t0, swap };
    // 互斥：ACE 上卡前先让 ComfyUI 把上一轮（生图/视频）的模型全卸掉，否则 16G 显存装不下。
    await httpJson(`${url}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    }, 30_000).catch(() => undefined);
    const clientId = `persona-song-${process.pid}-${Date.now().toString(36)}`;
    const post = await httpJson(`${url}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: api, client_id: clientId }),
    }, 60_000);
    if (post.status !== 200) return { ok: false, reason: `prompt_http_${post.status}:${promptError(post.json)}`, ms: Date.now() - t0, swap };
    const promptId = String(post.json?.prompt_id ?? '');
    if (!promptId) return { ok: false, reason: `no_prompt_id:${promptError(post.json)}`, ms: Date.now() - t0, swap };

    const deadline = Date.now() + Number(v['song.timeoutMin'] ?? 12) * 60_000;
    let entry: any = null;
    let lastReason = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const h = await httpJson(`${url}/history/${promptId}`, {}, 15_000).catch(() => ({ status: 0, json: null }));
      entry = h.json?.[promptId] ?? null;
      if (!entry) continue;
      const st = entry.status ?? {};
      if (st.status_str === 'error') { lastReason = promptError(st) || 'execution_error'; break; }
      if (st.status_str === 'success' || st.completed === true || entry.outputs) { lastReason = ''; break; }
    }
    if (!entry) return { ok: false, reason: lastReason || 'timeout', ms: Date.now() - t0, promptId, swap };
    if (lastReason) return { ok: false, reason: lastReason, ms: Date.now() - t0, promptId, swap };
    const audio = pickAudio(entry.outputs);
    if (!audio) return { ok: false, reason: 'no_audio_output', ms: Date.now() - t0, promptId, swap };
    const qs = new URLSearchParams({ filename: audio.filename, subfolder: audio.subfolder, type: audio.type });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120_000);
    let buf: Buffer;
    try {
      const r = await fetch(`${url}/view?${qs.toString()}`, { signal: ctl.signal });
      if (!r.ok) return { ok: false, reason: `download_http_${r.status}`, ms: Date.now() - t0, promptId, swap };
      buf = Buffer.from(await r.arrayBuffer());
    } finally { clearTimeout(timer); }
    const dir = join(root, 'media_library', 'music', 'generated');
    await mkdir(dir, { recursive: true });
    const ext = (audio.filename.match(/\.([a-z0-9]+)$/i)?.[1] ?? 'mp3').toLowerCase();
    const dest = join(dir, `${nowId()}-${String(req.title ?? 'song').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 24)}.${ext}`);
    await writeFile(dest, buf);
    engine.setTaskStage('song', '伴奏生成完了，正在统一成她的音色（CPU 换声）', '正在换声');
    // 换声前先把 ACE 模型/显存还给 ComfyUI（Seed-VC 走 CPU，但要腾出内存给它的模型）。
    await httpJson(`${url}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    }, 30_000).catch(() => undefined);
    let vm: { file: string; detail: string };
    try {
      vm = await matchVoice(root, dest, v);
    } catch (e) {
      const reason = `voice_match_failed:${String((e as Error)?.message ?? e).slice(0, 160)}`;
      // 机械原音不保留、不发送；宁可这一首失败，也不把难听的版本发出去。
      await unlink(dest).catch(() => undefined);
      await unlink(`${dest.replace(/\.[a-z0-9]+$/i, '')}.svc-src.wav`).catch(() => undefined);
      await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'song', ok: false, reason, ms: Date.now() - t0, promptId } }).catch(() => undefined);
      return { ok: false, reason, ms: Date.now() - t0, promptId, swap };
    }
    const finalFile = vm.file;
    await writeFile(join(root, 'runtime', 'song-last.json'), JSON.stringify({ at: Date.now(), lyrics, style, duration, bpm, language, file: finalFile, svc: vm.detail, promptId }, null, 2), 'utf8').catch(() => undefined);
    await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'song', ok: true, ms: Date.now() - t0, file: finalFile, svc: vm.detail, duration, bpm } }).catch(() => undefined);
    return { ok: true, file: finalFile, ms: Date.now() - t0, promptId, swap };
  } catch (e) {
    return { ok: false, reason: `song_error:${String((e as Error)?.message ?? e).slice(0, 200)}`, ms: Date.now() - t0, swap };
  } finally {
    // 唱完先把 ACE 的模型/显存还给 ComfyUI，再拉起主模型，避免两份模型抢 16G 显存。
    await httpJson(`${url}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    }, 30_000).catch(() => undefined);
    if (locked) {
      // 2026-11-21：默认**不再把主模型装回**（用户口径：主模型没必要长期驻留，下次聊天按需装）。
      // 想恢复「唱完立刻提回卡上」的旧行为，把设置里的 comfy.reloadMainModel 打开。
      let rr: { ok: boolean; detail: string } = { ok: false, detail: 'skipped（comfy.reloadMainModel=false，显存留空）' };
      if (v['comfy.reloadMainModel'] === true) {
        // 旧逻辑：唱完把主模型提回卡上偶尔会失败（显存还没还干净/加载排队），最多重试 3 轮，失败也留审计。
        rr = await reloadMainModel(info).catch(() => ({ ok: false, detail: 'reload_error' }));
        for (let i = 0; i < 2 && !rr.ok; i++) {
          await new Promise((r) => setTimeout(r, 15_000));
          await httpJson(`${url}/free`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) }, 15_000).catch(() => undefined);
          const again = await reloadMainModel(info).catch(() => ({ ok: false, detail: 'reload_error' }));
          rr = { ok: again.ok, detail: `retry${i + 1}:${again.detail}` };
        }
      }
      swap.reloaded = rr.ok;
      swap.detail = `${swap.detail ?? ''}${swap.detail ? ' / ' : ''}${rr.detail}`;
      if (!rr.ok && v['comfy.reloadMainModel'] === true) {
        await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'song_reload_failed', detail: rr.detail.slice(0, 200) } }).catch(() => undefined);
      }
      delete process.env.PERSONA_MAIN_MODEL_SWAPPING;
      await unlink(swapLockFile).catch(() => undefined);
      // 失败也留下审计，便于排查
      await engine.store.audit({ at: Date.now(), type: 'idle', scope: 'comfy', detail: { action: 'song_swap', unloaded: !!swap.unloaded, reloaded: !!swap.reloaded, ms: Date.now() - t0 } }).catch(() => undefined);
    }
  }
  } finally {
    songLease();
  }
}

/** 现场为这首歌写一张新封面：提示词必须在主模型还上卡时（唱歌前）就写好，
 *  这里只负责执行 ComfyUI，绝不在唱歌卸掉主模型之后再调一次模型。
 *  绝不读 media_library 里上一张图，也不复用 song-last.json 的旧 prompt。 */
async function makeSongCover(
  engine: Engine,
  opts: { title?: string; lyrics?: string; style?: string; prompt?: string; coverPrompt?: string },
): Promise<string> {
  const title = String(opts.title ?? '给你唱一小段').slice(0, 30);
  const lyrics = String(opts.lyrics ?? '').slice(0, 160);
  const style = String(opts.style ?? DEFAULT_STYLE).slice(0, 120);
  // 唱歌前主模型写的是 coverPrompt；旧调用可能传 prompt，两者都认，优先用主模型这次写的。
  let prompt = String(opts.coverPrompt ?? opts.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!prompt) {
    const motifs = ['黄昏海面与旧磁带', '雨夜霓虹和一把透明伞', '星空下的鲸群与潮汐', '清晨窗台和一杯冷掉的咖啡', '空旷剧场里的一束追光', '风吹过麦田与旧唱片'];
    const n = (title.length + lyrics.length + style.length) % motifs.length;
    prompt = `独立音乐单曲封面，主题「${title}」，${motifs[n]}，${style}，电影感构图，柔和颗粒质感，留白，无文字无水印无logo`;
  }
  try {
    const { generateComfy } = await import('./comfy.ts');
    const r = await generateComfy(engine as never, {
      prompt,
      negative: 'text, watermark, logo, signature, lowres, blurry, deformed, extra fingers, bad anatomy',
      mode: 'text2img',
      width: 720,
      height: 1280,
      platform: 'platform1',
      isOwner: true,
      title: 'song-cover',
      jobTag: 'song-cover',
    });
    const file = Array.isArray(r.files) ? String(r.files[0] ?? '') : '';
    if (r.ok && file) return file;
  } catch {
    /* 封面生成失败 → 让发送层用纯色封面，不回退到旧图库 */
  }
  return '';
}

/** 把生成好的歌曲发回它来的会话：群聊回群、私聊回对方；没有目标时才回创建者。 */
export async function sendSong(
  engine: Engine,
  file: string,
  opts: { target?: SongDeliveryTarget; title?: string; lyrics?: string; style?: string; coverPrompt?: string; seconds?: number } = {},
): Promise<{ ok: boolean; via?: string; error?: string }> {
  const root = rootOf(engine as any);
  let creator: any = {};
  try { creator = JSON.parse(await readFile(join(root, 'runtime', 'creator.json'), 'utf8')); } catch { creator = {}; }
  const v = (await engine.settings.load()).values;
  // voiceMatch=false 时交付的是 ACE 原唱立体声（用户认可的 20:24 路径）；
  // 打开换声时才只允许发送 -svc.mp3，避免把未换声的原轨混进去。
  const allowRaw = v['song.voiceMatch'] === false;
  if (!allowRaw && !/-svc\.mp3$/i.test(String(file ?? ''))) return { ok: false, error: 'mechanical_audio_blocked' };
  const target = opts.target;
  // 每首歌现生成一张新封面；提示词已由主模型在唱歌前写好，这里只执行生成。
  engine.setTaskStage('song', '正在生成这首歌的新封面', '正在做封面');
  const cover = await makeSongCover(engine, opts).catch(() => '');
  const coverOpt = cover && existsSync(cover) ? { cover } : {};
  engine.setTaskStage('song', target?.scope_type === 'group' ? '封面好了，正在发回群聊' : '封面好了，正在发回私信', '正在发送');

  // 1) 平台3：按入站会话回；群聊绝不落到创建者私信。
  if (target?.platform === 'platform3') {
    try {
      const { get平台3Bot } = await import('./channels.ts');
      const bot = get平台3Bot();
      if (!bot) return { ok: false, error: 'platform3_channel_down' };
      const isGroup = target.scope_type === 'group' && Boolean(target.scope_id);
      const uid = String(target.requester ?? '');
      const groupId = String(target.scope_id ?? '').replace(/^platform3:/, '');
      const r = await bot.sendRecord({
        scope: isGroup ? 'group' : 'private',
        uid: isGroup ? uid : (uid || String(creator?.platform3?.uid ?? '')),
        groupId: isGroup ? groupId : undefined,
        ref: file,
        verify: false,
      });
      return r.ok ? { ok: true, via: isGroup ? 'platform3_group_record' : 'platform3_record' } : { ok: false, error: r.error ?? 'send_record_failed' };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 160) };
    }
  }

  // 2) 平台1：群聊用群 ID + 会话地址回群；私聊回发消息的人，不回创建者。
  if (target?.platform === 'platform1') {
    try {
      const { sendPlatform1AudioFile, sendPlatform1VoiceClip } = await import('./platform1im.ts');
      const isGroup = target.scope_type === 'group' && Boolean(target.scope_id);
      const uid = isGroup
        ? String(target.scope_id ?? '').replace(/^platform1:/, '')
        : (String(target.requester ?? '') || String(creator?.platform1?.uid ?? ''));
      const name = isGroup
        ? String(target.group_name ?? target.requester_name ?? '')
        : String(target.requester_name ?? creator?.platform1?.name ?? '');
      if (!uid || v['conn.platform1.enabled'] === false) return { ok: false, error: 'no_platform1_target' };
      const conv = {
        conversationId: target.conversationId,
        conversationShortId: target.conversationShortId,
      };
      // 平台1没有语音气泡：用「新封面 + 音频」合成视频发回原会话。
      const vc = await sendPlatform1VoiceClip(engine, uid, file, {
        text: opts.title ?? '给你唱一小段',
        seconds: Math.max(20, Math.min(45, Number(opts.seconds ?? 30) || 30)),
        nameHint: name,
        ...conv,
        ...coverOpt,
        avoidGallery: true,
      });
      if (vc.ok) return { ok: true, via: isGroup ? 'platform1-group-voice-video' : (vc.via ?? 'platform1-voice-video') };
      const r = await sendPlatform1AudioFile(uid, file, name, conv);
      if (r.ok) return { ok: true, via: isGroup ? 'platform1-group-file-audio' : (r.via ?? 'platform1-file-audio') };
      return { ok: false, error: r.error ?? vc.error ?? 'platform1_send_failed' };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 160) };
    }
  }

  // 3) 旧调用没有入站目标：保持原行为回创建者。
  const platform3Uid = String(creator?.platform3?.uid ?? '');
  if (platform3Uid && v['conn.platform3.enabled'] !== false) {
    try {
      const { get平台3Bot } = await import('./channels.ts');
      const bot = get平台3Bot();
      if (bot) {
        const r = await bot.sendRecord({ scope: 'private', uid: platform3Uid, ref: file, verify: false });
        if (r.ok) return { ok: true, via: 'platform3_record' };
      }
    } catch { /* 换平台 */ }
  }
  const dyUid = String(creator?.platform1?.uid ?? '');
  if (dyUid && v['conn.platform1.enabled'] !== false) {
    try {
      const { sendPlatform1AudioFile, sendPlatform1VoiceClip } = await import('./platform1im.ts');
      const name = String(creator?.platform1?.name ?? '');
      const vc = await sendPlatform1VoiceClip(engine, dyUid, file, {
        text: opts.title ?? '给你唱一小段',
        seconds: Math.max(20, Math.min(45, Number(opts.seconds ?? 30) || 30)),
        nameHint: name,
        ...coverOpt,
        avoidGallery: true,
      });
      if (vc.ok) return { ok: true, via: vc.via ?? 'platform1-voice-video' };
      const r = await sendPlatform1AudioFile(dyUid, file, name);
      if (r.ok) return { ok: true, via: r.via ?? 'platform1-file-audio' };
      return { ok: false, error: r.error ?? vc.error ?? 'platform1_send_failed' };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 160) };
    }
  }
  return { ok: false, error: 'no_owner_channel' };
}
