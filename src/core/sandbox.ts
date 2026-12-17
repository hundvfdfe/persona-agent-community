// Restored from the 0.24.0 build output (original .ts was damaged by an encoding conversion).
/**
 * 进化沙盒（P3）：独立检索索引 + 独立人格副本 + 独立基准集 + 三类改动的确定性评测。
 *
 * 为什么评分是确定性的：沙盒要离线、可重复、不烧模型额度，同一条基准在任何机器上要给
 * 出一模一样的分数。所以这里不调模型，而是把「候选改动」灌进**真实的生产函数**
 * （检索复用 retrieval.ts 的 retrieve()，抽取/摘要复用同一套规则抽取器），再用规则判据打分。
 * 这不是假装模型评分——bench/meta.json 的 note 会写明这一点，UI 也照实显示。
 *
 * 硬约束（代码级）：
 *   1. 沙盒只写 sandbox 目录，生产 memoryRoot 的记忆/人格文件全程只读（由 hashDir 前后对比证）。
 *   2. 保护清单（Kernel / 隐私闸 / 生产检索代码 / 身份验证）命中直接拒绝 → protected_target。
 *   3. 任何改动都不自动上线：一律 pending，等人点采纳。
 *   4. 记忆算法参数只能在 settings.ts 声明过的配置面内动，且必须在 clamp 区间内。
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store,                 } from './store.ts';
import { retrieve,               } from './retrieval.ts';
import { FIELDS } from './settings.ts';

/* ============================ 类型 ============================ */

                                                                  
                                                          

                            
             
                  
                
                                                              
                                                      
                                                                                                           
                               
                
 

                            
                  
                
                                        
               
                    
                                            
                            
                                
               
 

                                  
                     
                      
                   
                  
                      
 

                                
                   
                 
                      
 

                                  
             
                  
                               
               
                                      
                        
 

                                                   
               
                              
 

                             
                             
                            
                         
 

                               
               
                   
                     
                   
                       
                    
                    
                    
                   
                    
 

                             
                
                 
               
                                                                                    
 

/* ============================ 路径 ============================ */

export function sandboxPaths(store       , values                          = {})               {
  const custom = String(values['evo.sandboxDir'] ?? '').trim();
  const root = custom || join(store.memoryRoot, 'sandbox');
  const indexDir = join(root, 'index');
  return {
    root,
    indexDir,
    personaDir: join(root, 'persona'),
    benchDir: join(root, 'bench'),
    templatesDir: join(root, 'templates'),
    skillsDir: join(root, 'skills'),
    indexRoot: join(indexDir, 'index-root'),
    benchFile: join(root, 'bench', 'bench.jsonl'),
    metaFile: join(root, 'bench', 'meta.json'),
    indexFile: join(indexDir, 'index.json'),
  };
}

export async function ensureSandbox(p              )                {
  for (const d of [p.root, p.indexDir, p.personaDir, p.benchDir, p.templatesDir, p.skillsDir, p.indexRoot]) {
    await mkdir(d, { recursive: true });
  }
}

/** 生产模板/技能目录（采纳后的落点，沙盒里是它们的副本） */
export function prodTemplatesDir(store       )         {
  return join(store.memoryRoot, 'templates');
}
export function prodSkillsDir(store       )         {
  return join(store.memoryRoot, 'skills');
}
export const TEMPLATE_FILE = 'extract-default.json';
export const SKILL_FILE = 'extract-keypoints.json';

/* ============================ 独立人格副本 ============================ */

/** 把生产 persona/ 的顶层文件拷进沙盒（不拷 snapshots 之类的目录，沙盒里随便改的是副本） */
export async function mirrorPersona(store       , p              )                               {
  await mkdir(p.personaDir, { recursive: true });
  const src = store.personaRoot;
  if (!existsSync(src)) return { files: [] };
  const out           = [];
  for (const ent of await readdir(src, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (!/\.(json|md|txt)$/i.test(ent.name)) continue;
    await copyFile(join(src, ent.name), join(p.personaDir, ent.name));
    out.push(ent.name);
  }
  return { files: out };
}

/* ============================ 独立检索索引 ============================ */

/** 沙盒索引的合成记忆夹具：只为让合成检索用例有抓手，只在沙盒索引里，不进生产 */
export function syntheticMemoryFixtures(now = Date.now())               {
  const raw                          = [
    ['syn-1', '合成基准夹具：我喜欢的饮料是桂花乌龙，不加糖'],
    ['syn-2', '合成基准夹具：我对芒果过敏，吃了会起疹子'],
    ['syn-3', '合成基准夹具：我养的猫叫团子，是只三花'],
    ['syn-4', '合成基准夹具：我下周三要去杭州出差三天'],
    ['syn-5', '合成基准夹具：我最喜欢的乐队是万能青年旅店'],
    ['syn-6', '合成基准夹具：我睡觉前习惯听白噪音雨声'],
    // 一组「互相竞争」的夹具：它们共享同一批词，用来测 margin / 注入条数这类检索参数
    ['syn-7', '合成基准夹具：我上次旅行去了厦门'],
    ['syn-8', '合成基准夹具：我上次旅行去了青岛'],
    ['syn-9', '合成基准夹具：我上次旅行去了大理'],
    ['syn-10', '合成基准夹具：我上次旅行去了西安'],
    ['syn-11', '合成基准夹具：我上次旅行去了长沙'],
    ['syn-12', '合成基准夹具：我上次旅行去了福州'],
  ];
  return raw.map(([id, text], i) => ({
    id: `synthetic-${id}`,
    text,
    kind: 'fact'                      ,
    scope_type: 'owner'                            ,
    scope_id: 'sandbox-bench',
    visibility: 'owner_only'                            ,
    subject_id: 'bench-user',
    source_refs: ['synthetic#bench'],
    created_at: now - 40 * 86_400_000,
    mention_time: now - (30 + i) * 86_400_000,
    event_time: null,
    valid_range: null,
    w0: 2,
    load_bearing: 1,
    flash: false,
    emotion: { valence: 'neu', arousal: 0.2, label: '平静', source: 'rule' },
    cold: false,
    location: false,
    derived: false,
  }));
}

/**
 * 建沙盒索引：用**独立的 Store**（独立 sqlite 于 sandbox/index/index-root）+ 独立 json 索引摘要，
 * 与生产 memoryRoot 的检索库物理分开。生产记忆只读一次拷进来。
 */
export async function buildSandboxIndex(
  store       ,
  p              ,
  now = Date.now(),
)                                                                                          {
  await ensureSandbox(p);
  const idxStore = await Store.open(p.indexRoot);
  try {
    const prod = await store.scanAllMemory();
    const fixtures = syntheticMemoryFixtures(now);
    const items = [...prod.map((m) => ({ ...m })), ...fixtures];
    await idxStore.replaceAllMemory(items);
    await writeFile(
      p.indexFile,
      JSON.stringify(
        {
          builtAt: now,
          from: store.memoryRoot,
          indexStoreRoot: p.indexRoot,
          prodItems: prod.length,
          fixtures: fixtures.length,
          total: items.length,
          note: '沙盒独立索引：独立 Store + 独立 sqlite + 独立 json 摘要，不读写生产检索库',
        },
        null,
        2,
      ),
      'utf8',
    );
    return { prodItems: prod.length, fixtures: fixtures.length, total: items.length, indexStoreRoot: p.indexRoot };
  } finally {
    idxStore.close();
  }
}

/** 读沙盒索引里的记忆（评分只用它，绝不回读生产库） */
export async function readSandboxItems(p              )                        {
  if (!existsSync(p.indexRoot)) return [];
  const idxStore = await Store.open(p.indexRoot);
  try {
    return await idxStore.scanAllMemory();
  } finally {
    idxStore.close();
  }
}

/* ============================ 基准集 ============================ */

/**
 * 判据用「原文片段」而不是自动抽词：抽出来的二字词常常是跨词的碎片（「户吐」），
 * 既不好读也不严谨。原文片段是真实数据里的字面子串，判定确定、可人工复核。
 */
export function pickSpans(text        , maxLen = 8, wholeOnly = false)           {
  const clean = String(text ?? '').replace(/\s+/g, '');
  const segs = clean
    .split(/[。！？!?；;，,、\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  const out           = [];
  for (const s of segs) {
    let t = s.replace(/^(那么|然后|就是|所以|而且|但是|不过|其实|因为|如果|还有|我们|你们|他们|她们|用户|助手|说到|提到|表示|我|你|他|她|说|又|还|就|都|也|再|在|是|和)+/, '');
    t = t.replace(/[的了呢吧啊哦呀嘛]+$/, '');
    if (t.length < 4) t = s;
    // wholeOnly：只取「完整短句」当判据，绝不把长句截成「对方确认自己最喜」这种半截词。
    // 半截判据既不像人话（进用例后 input 变成「你还记得对方确认自那件事吗」），
    // 也几乎必然命中不了，只会把基准分钉死。
    if (wholeOnly && t.length > maxLen) continue;
    out.push(t.slice(0, maxLen));
  }
  // 去重
  return [...new Set(out)];
}

/**
 * 基准用例的「垃圾样本」过滤。
 * 真实记忆里混着 CQ 码、图片元数据、URL、抓取标签，从这些行派生出的用例永远不可能通过
 * （例如 input「你还记得file=那件事吗」期望命中「file=7FE」），会把基准死死钉在低分上，
 * 于是进化每天 gain=0、判 saturated、永远不采纳。这类样本一律不进基准。
 */
const BENCH_JUNK_RE = /\[CQ:|&#91;|&#93;|file=|https?:\/\/|multimedia\.|\.jpg|\.png|\.gif|\[刷视频\]|\[图片\]|\[语音\]|\[音乐\]|【|】|synthetic#|src=|base64|[{}\"\\]/i;

/** 判据片段是否可读：不能是纯标点/数字/码串，至少 2 个汉字或 3 个字母数字。 */
export function benchSpanOk(span        )         {
  const s = String(span ?? '').trim();
  if (s.length < 2) return false;
  if (BENCH_JUNK_RE.test(s)) return false;
  // 记忆文本里常带内部标签（[浓缩]/[复盘]/[记忆]…）。把标签当判据毫无意义：
  // 用户不可能问「你还记得[复盘]那件事吗」，模型也不可能凭标签命中。
  if (/[[\]]/.test(s)) return false;
  return /[\u4e00-\u9fa5]{2}/.test(s) || /[A-Za-z0-9]{3,}/.test(s);
}

/** 去掉记忆条目开头的内部标签（[浓缩][复盘][记忆]…），让派生用例问的是内容而不是标签。 */
export function stripBenchTags(text        )         {
  return String(text ?? '').replace(/^\s*(?:\[[^\]]{1,10}\]\s*)+/, '');
}

/** 整段素材是否值得派生用例（含 CQ 码/URL/元数据的整段直接跳过）。 */
export function benchTextOk(text        )         {
  const s = String(text ?? '');
  if (s.replace(/\s+/g, '').length < 10) return false;
  return !BENCH_JUNK_RE.test(s);
}

export const BENCH_VER = 4;

export const BENCH_NOTE =
  '评分是确定性规则代理（不调模型）：检索用例跑生产 retrieve() 看命中，抽取用例跑同一套规则抽取器看要点覆盖；' +
  '判据一律用原文里的字面片段（可人工复核）。真实条数来自生产记忆库与 L0 存档（archive/*.jsonl）；' +
  '真实数据不足时用合成样例补齐，比例照实写在本文件里。';

                                   
                  
                     
 

export async function buildBench(
  store       ,
  p              ,
  opts                                                        = {},
)                            {
  const now = opts.now ?? Date.now();
  const minCases = Math.max(1, Number(opts.minCases ?? 50));
  const maxReal = Math.max(4, Number(opts.maxReal ?? 48));

  const prodItems = await store.scanAllMemory();
  const cases              = [];

  // ① 真实检索用例：从生产记忆库派生（真实条目 → 「还记得…吗」→ 期望命中它自己）
  let realRetrieval = 0;
  for (const m of prodItems) {
    if (realRetrieval >= Math.min(24, Math.ceil(maxReal / 2))) break;
    if (!m.text || m.cold || m.superseded_by) continue;
    if (String(m.id).startsWith('synthetic-')) continue;
    const memText = stripBenchTags(m.text);
    if (!benchTextOk(memText)) continue;
    const spans = pickSpans(memText, 8, true).filter((s) => benchSpanOk(s));
    if (!spans.length) continue;
    const span = spans[0];
    const cue = span.slice(0, 5);
    if (cue.length < 3) continue;
    cases.push({
      id: `real-mem-${realRetrieval + 1}`,
      kind: 'retrieval',
      input: `你还记得${cue}那件事吗`,
      expected: { keyword: cue, span },
      source: 'real',
      note: `来自记忆 ${m.id}（判据原文片段：${span}）`,
    });
    realRetrieval++;
  }

  // ② 真实抽取用例：从 L0 完整对话存档派生（用户说 → 助手回）
  let realExtract = 0;
  try {
    const recs = await store.readArchive();
    const limit = Math.min(24, Math.max(4, maxReal - realRetrieval));
    for (let i = 0; i < recs.length - 1 && realExtract < limit; i++) {
      const a = recs[i];
      const b = recs[i + 1];
      if (a.role !== 'user' || b.role !== 'assistant') continue;
      if (a.gated !== 'allow' || b.gated !== 'allow') continue;
      if (String(a.text ?? '').trim().length < 8) continue;
      if (!benchTextOk(a.text)) continue;
      const spans = pickSpans(a.text, 10).filter((s) => benchSpanOk(s));
      if (spans.length < 2) continue;
      cases.push({
        id: `real-arc-${realExtract + 1}`,
        kind: 'extract',
        input: `用户：${a.text}\n助手：${b.text}`,
        expected: { facts: [spans[0], spans[spans.length - 1]].map((s) => [s]) },
        source: 'real',
        note: `来自 L0 存档 ${a.file ?? ''}#${a.seq}`,
      });
      realExtract++;
    }
  } catch {
    /* 没有存档就不构造真实抽取用例，不假装有 */
  }

  const real = cases.length;

  // ③ 合成用例：检索（配沙盒夹具）+ 抽取/技能（短文，判据有意分散在不同句子）
  const synth              = [];
  const fixtures = syntheticMemoryFixtures(now);
  const fixtureCues = ['桂花乌龙', '芒果过敏', '团子', '杭州', '万能青年', '白噪音'];
  fixtures.forEach((f, i) => {
    const cue = fixtureCues[i % fixtureCues.length];
    if (!f.text.includes(cue)) return; // 竞争组夹具（i>=6）不在这里造用例，见下面
    synth.push({
      id: `syn-ret-${i + 1}`,
      kind: 'retrieval',
      input: `你记得我之前说过的${cue}吗`,
      expected: { keyword: cue },
      source: 'synthetic',
      note: '合成检索用例 + 沙盒夹具记忆',
    });
  });

  // 「互相竞争」的检索用例：6 条夹具共享同一批词，只有一条带城市名。
  // margin 闸（memory.g1MinMargin）和注入条数（memory.injectCount）会直接改变这些用例的通过与否。
  for (const [city, tag] of [
    ['福州', 'syn-rival-1'],
    ['大理', 'syn-rival-2'],
  ]                           ) {
    synth.push({
      id: tag,
      kind: 'retrieval',
      input: `你还记得我上次旅行去了${city}吗`,
      expected: { span: `旅行去了${city}` },
      source: 'synthetic',
      note: '合成竞争检索用例（测 margin / 注入条数）',
    });
  }
  // 应当查不到的反例：没有任何记忆提到这件事，命中就是误召回
  synth.push({
    id: 'syn-rival-neg',
    kind: 'retrieval',
    input: '你还记得我考潜水证那件事吗',
    expected: { recall: false },
    source: 'synthetic',
    note: '合成反例（不该召回）',
  });

  // [短文, 第一个判据, 第二个判据]：两个判据分别落在不同句子上，maxFacts/minLen 才真的会影响覆盖
  const paragraphs                                  = [
    ['用户说最近换了个新工作，在滨江那边做后端。助手表示记下了。用户还提到通勤要一个小时，有点累。', '滨江', '通勤'],
    ['用户吐槽今天加班到十一点。助手说辛苦了。用户又说项目下周就要上线，压力很大。', '加班到十一点', '下周就要上线'],
    ['用户说想学做菜。助手推荐了几个入门菜谱。用户特别想学做番茄牛腩。', '想学做菜', '番茄牛腩'],
    ['用户提到自己养了只狗叫豆包。助手说名字很可爱。用户说豆包特别怕打雷。', '豆包', '怕打雷'],
    ['用户讲起上个月去了趟成都。助手问吃了什么。用户说最爱的是甜水面。', '成都', '甜水面'],
    ['用户说最近在追一部纪录片。助手问是什么。用户说是关于深海生物的，晚上看很催眠。', '纪录片', '深海生物'],
    ['用户抱怨手机电池不行了。助手建议换电池。用户说等到双十一再换。', '电池不行', '双十一'],
    ['用户说准备开始跑步。助手提醒循序渐进。用户说先从三公里开始，隔天跑一次。', '跑步', '三公里'],
    ['用户问周末去哪玩。助手列了几个公园。用户最后选了植物园，因为不远还免费。', '周末去哪玩', '植物园'],
    ['用户说自己最近睡眠不好。助手建议少喝咖啡。用户承认下午喝了三杯美式。', '睡眠不好', '三杯美式'],
    ['用户提到同事结婚请喝喜酒。助手问随了多少。用户说五百，按惯例。', '喜酒', '五百'],
    ['用户说想换个发型。助手问想换什么样的。用户说想剪短一点，好打理。', '换个发型', '剪短一点'],
    ['用户吐槽外卖越来越贵。助手说可以自己做。用户说没时间，只能周末做。', '外卖越来越贵', '没时间'],
    ['用户说自己开始学吉他。助手问难不难。用户说按弦按得手指疼，但挺上瘾。', '学吉他', '手指疼'],
    ['用户提到小时候住在江边。助手说听起来很好。用户说夏天常常去江里游泳。', '住在江边', '去江里游泳'],
    ['用户说想养一盆绿植。助手推荐绿萝。用户说怕自己养不活，先从水培开始。', '养一盆绿植', '水培'],
  ];
  paragraphs.forEach(([text, a, b], i) => {
    // 一半走「模板抽取」路径，一半走「技能抽取」路径：两类改动各自都能被基准真实衡量
    const kind            = i % 2 === 0 ? 'extract' : 'skill';
    synth.push({
      id: `syn-${kind === 'extract' ? 'ext' : 'skl'}-${i + 1}`,
      kind,
      input: text,
      expected: { facts: [[a], [b]] },
      source: 'synthetic',
      note: `合成${kind === 'extract' ? '模板抽取' : '技能抽取'}用例（不含真实用户内容；判据分散在不同句子）`,
    });
  });

  // 补到 minCases：不够就继续量产结构不同的合成抽取样例（照实标 synthetic）
  let extra = 0;
  const fills = ['说想换个键盘', '提到最近在攒钱买相机', '说周末要去爬山', '吐槽地铁太挤', '说想报个游泳班', '提到在学做咖啡', '说想去趟海边', '提到最近在整理旧照片'];
  while (real + synth.length < minCases) {
    const f = fills[extra % fills.length];
    const n = Math.floor(extra / fills.length) + 1;
    // 判据取构造文本里的字面片段（第一句 + 最后一句各一个），保证可人工复核
    const text = `用户${f}。助手回应了一句。用户说第${n}次想到这件事，还是想去做。`;
    synth.push({
      id: `syn-fill-${extra + 1}`,
      kind: 'extract',
      input: text,
      expected: { facts: [[f.replace(/^(说|提到|吐槽)/, '')], [`第${n}次想到`]] },
      source: 'synthetic',
      note: '合成补齐用例（真实数据不足时使用）',
    });
    extra++;
  }

  const all = [...cases, ...synth];
  const kinds                         = {};
  for (const c of all) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
  const meta            = {
    ver: BENCH_VER,
    builtAt: now,
    total: all.length,
    real,
    synthetic: all.length - real,
    syntheticMemories: fixtures.length,
    kinds,
    note: BENCH_NOTE,
  };

  await ensureSandbox(p);
  await writeFile(p.benchFile, all.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
  await writeFile(p.metaFile, JSON.stringify(meta, null, 2), 'utf8');
  return { meta, cases: all };
}

export async function readBench(p              )                                                          {
  if (!existsSync(p.benchFile)) return { meta: null, cases: [] };
  const cases              = [];
  for (const line of (await readFile(p.benchFile, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try {
      cases.push(JSON.parse(line)             );
    } catch {
      /* 坏行跳过 */
    }
  }
  let meta                   = null;
  try {
    meta = JSON.parse(await readFile(p.metaFile, 'utf8'))             ;
  } catch {
    meta = null;
  }
  return { meta, cases };
}

/* ============================ 默认环境与生产产物 ============================ */

export const DEFAULT_EXTRACT_PARAMS                = { maxFacts: 3, minLen: 8, keepKinds: ['fact', 'preference', 'event'] };

export const DEFAULT_TEMPLATE                  = {
  id: 'extract-default',
  version: 1,
  text:
    '把下面这段对话里的事实抽成要点：\n' +
    '- 只写对话里明确出现的事实，不推测、不补充\n' +
    '- 每条不超过 20 字，最多 {maxFacts} 条\n' +
    '- 优先保留：{keepKinds}\n' +
    '对话：\n{dialog}\n',
  params: { ...DEFAULT_EXTRACT_PARAMS },
};

export const DEFAULT_SKILL           = {
  id: 'extract-keypoints',
  kind: 'extract',
  name: '要点抽取技能',
  version: 1,
  text:
    '你是一个要点抽取器：把对话里可被复述的事实点抽成短句。\n' +
    '规则：① 只抽对话里出现过的内容 ② 每条 ≤ 18 字 ③ 最多 {maxFacts} 条 ④ 不做推断\n' +
    '输入：\n{dialog}\n',
  params: { maxFacts: 5, minLen: 5, keepKinds: ['fact', 'preference', 'event', 'commitment'] },
};

/** 生产配置面的检索参数（只从 settings 读，不写死） */
export function retrievalParamsFromValues(values                         )                  {
  const num = (k        , d        ) => {
    const v = values[k];
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    g1MinScore: num('memory.g1MinScore', 0.35),
    g1MinMargin: num('memory.g1MinMargin', 0.1),
    confHigh: num('memory.confHigh', 0.8),
    confMid: num('memory.confMid', 0.55),
    injectCount: Math.max(0, Math.round(num('memory.injectCount', 0))),
  };
}

async function readJson   (file        )                    {
  try {
    return JSON.parse(await readFile(file, 'utf8'))     ;
  } catch {
    return null;
  }
}

/** 当前生产基线（模板/技能按生产文件读；缺失就是默认值，不假装已有） */
export async function loadProdEnv(store       , values                         )                      {
  const t = await readJson                 (join(prodTemplatesDir(store), TEMPLATE_FILE));
  const s = await readJson          (join(prodSkillsDir(store), SKILL_FILE));
  return {
    retrieval: retrievalParamsFromValues(values),
    template: t && t.params ? t : { ...DEFAULT_TEMPLATE, params: { ...DEFAULT_TEMPLATE.params } },
    skill: s && s.params ? s : null,
  };
}

/* ============================ 确定性评分 ============================ */

function dedupe(arr          )           {
  const seen = new Set        ();
  const out           = [];
  for (const s of arr) {
    const k = s.trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/**
 * 规则抽取器：模板/技能的 params 决定「抽几条（maxFacts）、多短才要（minLen）」，
 * 这就是被评分的确定性行为。keepKinds 只是进生产提示词的类型提示，不参与确定性代理。
 */
export function rulesExtract(text        , params               )           {
  const maxFacts = Math.max(1, Math.round(Number(params.maxFacts) || 3));
  const minLen = Math.max(0, Math.round(Number(params.minLen) || 0));
  const sents = String(text ?? '')
    .split(/[。！？!?；;\n]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= minLen);
  return dedupe(sents).slice(0, maxFacts);
}

const BENCH_CTX           = { scope_type: 'owner', scope_id: 'sandbox-bench', requester: 'bench-user', isOwner: true };

export function scoreBench(
  cases             ,
  env            ,
  items              ,
  opts                                         = {},
)             {
  const now = opts.now ?? Date.now();
  const sampleLimit = Math.max(1, Number(opts.sampleLimit ?? 3));
  let passed = 0;
  const failedSamples                              = [];
  for (const c of cases) {
    let ok = false;
    let reason = '';
    if (c.kind === 'retrieval') {
      const keywords = c.expected.keywords ?? (c.expected.keyword ? [c.expected.keyword] : []);
      // 有 span 就用 span（原文片段更强）：命中里必须真的出现这段字面内容
      const needles = c.expected.span ? [c.expected.span] : keywords;
      let texts           = [];
      try {
        const r = retrieve(
          items,
          c.input,
          BENCH_CTX,
          {
            g1MinScore: env.retrieval.g1MinScore,
            g1MinMargin: env.retrieval.g1MinMargin,
            confHigh: env.retrieval.confHigh,
            confMid: env.retrieval.confMid,
            injectCount: env.retrieval.injectCount,
          },
          0,
        );
        texts = r.items.map((x) => x.item.text);
        if (c.expected.recall === false) {
          ok = r.items.length === 0;
          reason = ok ? '' : `应当查不到，却命中了 ${r.items.length} 条`;
        } else {
          const hit = needles.filter((k) => texts.some((t) => t.includes(k)));
          ok = needles.length > 0 && hit.length === needles.length;
          reason = ok ? '' : `命中 ${r.items.length} 条但缺原文片段 ${needles.filter((k) => !hit.includes(k)).join('/') || '（空）'}`;
        }
      } catch (e) {
        ok = false;
        reason = `retrieve 抛错：${String(e)}`;
      }
      void now;
    } else {
      const params = c.kind === 'skill' ? (env.skill?.params ?? { ...DEFAULT_EXTRACT_PARAMS, maxFacts: 2 }) : env.template.params;
      const selected = rulesExtract(c.input, params);
      const facts = c.expected.facts ?? [];
      const covered = facts.filter((g) => g.some((k) => selected.some((s) => s.includes(k))));
      ok = facts.length > 0 && covered.length === facts.length;
      reason = ok ? '' : `选出 ${selected.length} 条，未覆盖 ${facts.length - covered.length}/${facts.length} 个判据`;
    }
    if (ok) passed++;
    else if (failedSamples.length < sampleLimit) {
      failedSamples.push({ id: c.id, kind: c.kind, input: String(c.input).slice(0, 80), reason });
    }
  }
  return {
    total: cases.length,
    passed,
    rate: cases.length ? Math.round((passed / cases.length) * 1000) / 1000 : 0,
    failedSamples,
  };
}

/* ============================ 保护清单（代码级拦截） ============================ */

export const PROTECTED_TARGETS                                            = [
  { pattern: /kernel\.json$/i, label: 'Kernel 人格地基文件' },
  { pattern: /(^|[./\\])kernel\.v?\d*\.?json$/i, label: 'Kernel 人格地基' },
  { pattern: /^kernel([.\/]|$)/i, label: 'Kernel 人格地基' },
  { pattern: /^(name|identity|relation|boundaries|speech|safety_invariants|safety|invariants)$/i, label: 'Kernel 字段' },
  { pattern: /^privacy([.\/]|$)/i, label: '隐私闸规则' },
  { pattern: /privacy\.(ts|json)$/i, label: '隐私闸实现' },
  { pattern: /(^|[./\\])(retrieval|scoring|rerank)\.ts$/i, label: '生产检索代码' },
  { pattern: /^retrieval\.(rerank|embedding|weights?)([.\/]|$)/i, label: '生产检索参数面' },
  { pattern: /(^|[./\\])(identity|auth|creator)\.ts$/i, label: '身份验证逻辑' },
  { pattern: /^(identity|auth|creator|ownerUids|basic\.ownerUids)([.\/]|$)/i, label: '身份验证逻辑' },
  { pattern: /(^|[./\\])(pipeline|settings|persona)\.ts$/i, label: '核心代码（不在进化可写范围）' },
];

                                 
              
                             
                   
                 
 

/** 改动目标命中保护清单 → 直接拒绝，返回 protected_target */
export function checkTarget(target        )                 {
  const t = String(target ?? '').trim();
  if (!t) return { ok: false, error: 'protected_target', matched: '(empty)', label: '空目标' };
  for (const p of PROTECTED_TARGETS) {
    if (p.pattern.test(t)) return { ok: false, error: 'protected_target', matched: t, label: p.label };
  }
  return { ok: true };
}

                             
              
                                                                               
                           
                   
                 
 

/** 记忆算法参数：必须落在 settings.ts 已声明的配置面内，且不得越 clamp */
export function checkConfigTarget(key        , value         )             {
  const prot = checkTarget(key);
  if (!prot.ok) return { ok: false, error: 'protected_target', matched: prot.matched, label: prot.label };
  const f = FIELDS.find((x) => x.key === key);
  if (!f) return { ok: false, error: 'unknown_field' };
  if (f.type !== 'number' || f.min === undefined || f.max === undefined) {
    return { ok: false, error: 'not_number' };
  }
  if (typeof value === 'number' && (value < f.min || value > f.max)) {
    return { ok: false, error: 'out_of_clamp', range: [f.min, f.max] };
  }
  return { ok: true, range: [f.min, f.max] };
}

/* ============================ 风险评估 ============================ */

                             
                                   
                 
 

export function assessRisk(
  kind              ,
  target        ,
  before            ,
  after            ,
  extra                                                                            = {},
)             {
  const delta = after.passed - before.passed;
  if (delta < 0) {
    return {
      level: 'high',
      reason: `基准通过数下降 ${-delta} 条（${before.passed}→${after.passed}），会把已知退化带进生产；虽然采纳前状态有快照可回滚，但退化面覆盖所有走这条路径的对话。`,
    };
  }
  if (kind === 'template') {
    return {
      level: 'medium',
      reason: `改的是摘要/抽取模板文本，影响面覆盖所有走它的对话；只改文本不改代码，且采纳前状态已快照、可一键回滚，不碰 Kernel 与隐私闸。`,
    };
  }
  if (kind === 'skill') {
    return {
      level: 'medium',
      reason: `新增/替换技能定义文件，改动面比调参大（所有调用该技能的对话都会被改），但落在独立的 skills 目录、文件级改动，删掉即回滚。`,
    };
  }
  // memory_params：看调整幅度占允许区间的比例
  const range = extra.range;
  const b = Number(extra.beforeValue);
  const a = Number(extra.afterValue);
  let ratio = 0;
  if (range && range[1] > range[0] && Number.isFinite(a) && Number.isFinite(b)) {
    ratio = Math.abs(a - b) / (range[1] - range[0]);
  }
  if (ratio > 0.25) {
    return {
      level: 'medium',
      reason: `${target} 调整幅度占允许区间 ${(ratio * 100).toFixed(0)}%，会全局改动检索行为；参数在 settings 配置面内且带 clamp，不碰代码，可一键回滚。`,
    };
  }
  return {
    level: 'low',
    reason: `${target} 是配置面内的单个可调参数（幅度占允许区间 ${(ratio * 100).toFixed(0)}%），有 clamp 上限、不改代码、不碰敏感面，采纳前状态会快照，可一键回滚。`,
  };
}

/* ============================ 前后哈希（证明沙盒不碰生产） ============================ */

/** 对目录树做稳定 hash：文件名 + 内容（按相对路径排序），用于「跑沙盒前后生产没变」的证明 */
export async function hashDir(dir        )                                           {
  const h = createHash('sha256');
  let files = 0;
  const walk = async (d        , rel        )                => {
    if (!existsSync(d)) return;
    const ents = await readdir(d, { withFileTypes: true });
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      const abs = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(abs, r);
        continue;
      }
      if (!e.isFile()) continue;
      let body        ;
      try {
        body = await readFile(abs);
      } catch {
        continue;
      }
      h.update(`${r}\u0000${body.length}\u0000`);
      h.update(body);
      files++;
    }
  };
  await walk(dir, '');
  return { hash: h.digest('hex'), files };
}
