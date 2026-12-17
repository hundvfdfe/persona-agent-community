/**
 * 记忆去重的「规范键」（canonical key）。
 *
 * 问题：「我最喜欢的颜色是深蓝色 / 我喜欢藏蓝色 / 就是深蓝」是同一件事，
 * 但字面 Jaccard 只有 0.2 左右，纯文本阈值永远合不到一起。
 *
 * 做法：
 *  1. 用**非思考小模型**把一句话压成「属性=值」（拿不到模型就退回文本归一）；
 *  2. 对值做同义词归一（藏蓝→深蓝、深蓝色→深蓝…），只影响去重用的键，不改原文；
 *  3. 两条记忆的规范键相同 + kind 相同 → 判为同一件事，合并而不是新建节点。
 */

export interface CanonCfg {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
}

/** 值的同义词归一（保守：只收确定等价的说法，避免把不同颜色合并） */
const SYNONYMS: Array<[RegExp, string]> = [
  [/藏青|藏蓝|黛蓝|午夜蓝|海军蓝|深蓝/g, '深蓝'],
  [/天蓝|淡蓝|浅蓝|babyblue/gi, '浅蓝'],
  [/大红|正红|中国红/g, '红'],
  [/屎黄|土黄/g, '黄'],
  [/碧绿|翠绿|墨绿/g, '绿'],
  [/纯黑|漆黑/g, '黑'],
  [/雪白|纯白/g, '白'],
];

export function normalizeValue(s: string): string {
  let v = String(s ?? '').trim().toLowerCase();
  v = v.replace(/\s+/g, '').replace(/[，。！？,.!?;；:："'“”]/g, '');
  v = v.replace(/色$/, '');
  for (const [re, to] of SYNONYMS) v = v.replace(re, to);
  return v;
}

const ATTR_ALIASES: Array<[RegExp, string]> = [
  [/颜色|色号|色调/, '颜色'],
  [/生日|出生日期/, '生日'],
  [/名字|姓名|叫什么/, '名字'],
  [/城市|住在|地址/, '城市'],
  [/工作|职业|上班/, '工作'],
  [/爱好|兴趣|喜欢做/, '爱好'],
  [/宠物|猫|狗/, '宠物'],
  [/手机|电话/, '联系方式'],
];

/** 属性名归一：「喜欢的颜色」「最爱的颜色」「颜色」都算同一个属性 */
export function normalizeAttr(a: string): string {
  const raw = String(a ?? '');
  for (const [re, attr] of ATTR_ALIASES) if (re.test(raw)) return attr;
  if (/偏好|喜欢|爱好|最爱|口味|风格/.test(raw)) return '偏好';
  const x = raw.replace(/[我你他她它的了最很挺比较]/g, '').replace(/记住|记得/g, '');
  return x || '其他';
}

/** 没有模型时的确定性兜底：属性别名 + 值归一 */
export function fallbackCanon(text: string): string {
  const t = String(text ?? '').replace(/\s+/g, '');
  for (const [re, attr] of ATTR_ALIASES) {
    if (!re.test(t)) continue;
    const m = /(?:是|为|叫|在|=|：|:)\s*(.+)$/.exec(t);
    let val = m ? m[1] : t.replace(re, '');
    val = val.replace(/^我(最|很|挺|比较)?(喜欢|爱|讨厌|恨|想|要)?/, '').replace(/^(的|了|就)+/, '');
    return `${attr}=${normalizeValue(val).slice(0, 12)}`;
  }
  if (/喜欢|偏好|最爱/.test(t)) {
    const m = /(?:喜欢|偏好|最爱)(.+)$/.exec(t);
    if (m) return `偏好=${normalizeValue(m[1]).slice(0, 12)}`;
  }
  return `原文=${normalizeValue(t).slice(0, 16)}`;
}

/** 用模型压规范键；失败/超时/答非所问一律退回 fallback（不阻塞写入） */
export async function canonKey(text: string, cfg: CanonCfg): Promise<{ key: string; by: 'model' | 'fallback' }> {
  if (!cfg.model || !cfg.baseUrl) return { key: fallbackCanon(text), by: 'fallback' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.min(cfg.timeoutMs ?? 4000, 8000));
  try {
    const r = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {}) },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 24,
        temperature: 0,
        messages: [
          { role: 'system', content: '把用户这句话压成一个「属性=值」的规范键，只回键本身，不要解释。属性优先用这些词：颜色/生日/名字/城市/工作/爱好/宠物/联系方式/偏好；值用最通用的叫法，例如：颜色=深蓝' },
          { role: 'user', content: text },
        ],
      }),
      signal: ac.signal,
    });
    const j = (await r.json().catch(() => null)) as { choices?: Array<{ message?: { content?: string } }> } | null;
    const raw = j?.choices?.[0]?.message?.content?.trim() ?? '';
    const m = /([\u4e00-\u9fa5A-Za-z]{1,8})\s*[=＝]\s*(.{1,20})/.exec(raw);
    if (!m) return { key: fallbackCanon(text), by: 'fallback' };
    return { key: `${normalizeAttr(m[1])}=${normalizeValue(m[2])}`, by: 'model' };
  } catch {
    return { key: fallbackCanon(text), by: 'fallback' };
  } finally {
    clearTimeout(timer);
  }
}

/** 两个规范键是否指向同一件事（属性先归一，再比值） */
const PREF_FAMILY = new Set(['颜色', '偏好', '爱好', '喜欢', '口味', '风格']);

export function sameCanon(a: string, b: string): boolean {
  const x = normalizeValue(a);
  const y = normalizeValue(b);
  if (!x || !y) return false;
  const xi = x.indexOf('=');
  const yi = y.indexOf('=');
  if (xi < 0 || yi < 0) return x === y;
  const ax = normalizeAttr(x.slice(0, xi));
  const ay = normalizeAttr(y.slice(0, yi));
  const vx = x.slice(xi + 1);
  const vy = y.slice(yi + 1);
  const valueSame = vx === vy || (Math.min(vx.length, vy.length) >= 2 && (vx.includes(vy) || vy.includes(vx)));
  if (ax === ay) return valueSame;
  // 模型有时把「颜色」写成「偏好」：同属偏好族 + 值一样 → 还是同一件事
  if (PREF_FAMILY.has(ax) && PREF_FAMILY.has(ay) && vx === vy) return true;
  return false;
}
