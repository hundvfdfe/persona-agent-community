/**
 * 内容发现（看视频 / 采素材）。
 *
 * 社区版内核不内置任何平台的抓取实现：这里只是把「要一条内容」这个需求转给
 * connectors/ 里声明了 feed 的连接器，再把它的结果整理成内核认识的形态。
 * 没有连接器时明确失败（no_feed_connector），绝不返回假内容。
 */

const missingBase = ['画面未做视觉解析', '评论/字幕取决于连接器提供的内容'];

/** 把连接器给的条目整理成内核的 materials 形态（字段与旧实现对齐，上层不用改） */
function toMaterials(item, platformHint) {
  const id = String(item?.id ?? item?.itemId ?? item?.url ?? '');
  const platform = String(item?.platform ?? platformHint ?? 'feed');
  return {
    itemId: id.startsWith('platform1:') ? id : `${platform}:${id}`,
    aid: 0,
    cid: 0,
    title: String(item?.title ?? ''),
    owner: String(item?.author ?? ''),
    tname: platform,
    desc: String(item?.text ?? item?.desc ?? ''),
    url: String(item?.url ?? ''),
    comments: Array.isArray(item?.comments)
      ? item.comments.map((c) => ({ text: String(c?.text ?? c ?? ''), author: String(c?.author ?? ''), likes: Number(c?.likes ?? 0) }))
      : [],
    danmaku: [],
    subtitle: null,
    sources: [`连接器 ${platform}`],
    missing: missingBase.slice(),
    fetchedAt: Date.now(),
    work: item?.id ? { itemId: String(item.id), title: String(item?.title ?? ''), authorName: String(item?.author ?? ''), coverUrl: String(item?.cover ?? '') } : undefined,
  };
}

async function feed(opts) {
  const { fetchFeed } = await import('./connectors/registry.ts');
  const r = await fetchFeed({ ...opts, limit: opts?.limit ?? 3 });
  if (!r.ok) return { ok: false, error: r.reason ?? 'feed_failed', detail: r.error ?? '', tried: r.tried ?? [] };
  const items = r.items.filter((x) => x && (x.title || x.text || x.url));
  if (!items.length) return { ok: false, error: 'feed_empty', connector: r.connector };
  return { ok: true, connector: r.connector, items, platform: String(items[0]?.platform ?? opts?.platform ?? 'feed') };
}

/** 平台2/通用视频源：opts 里带 avoid（看过的 id）与 interests（兴趣词） */
export const fetchVideoMaterials = async (opts = {}) => {
  const r = await feed({ platform: opts?.platform || 'platform2', avoid: opts?.avoid ?? [], interests: opts?.interests ?? [], limit: 3 });
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail ?? '', connector: r.connector ?? '' };
  return { ok: true, connector: r.connector, platform: r.platform, materials: toMaterials(r.items[0], r.platform) };
};

/** 平台1源：签名与旧实现一致（第一个参数是本地接口地址，社区版忽略） */
export const fetchPlatform1Materials = async () => {
  const r = await feed({ platform: 'platform1', limit: 3 });
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail ?? '', connector: r.connector ?? '' };
  return { ok: true, connector: r.connector, platform: 'platform1', materials: toMaterials(r.items[0], 'platform1') };
};

/** 素材摘要（喂给模型的提示词片段）：没有素材就返回空串，不编造 */
export const materialsPrompt = (m) => {
  if (!m) return '';
  const parts = [`标题：${m.title || '（无）'}`];
  if (m.owner) parts.push(`作者：${m.owner}`);
  if (m.desc) parts.push(`简介：${String(m.desc).slice(0, 300)}`);
  if (Array.isArray(m.comments) && m.comments.length) {
    parts.push('评论：' + m.comments.slice(0, 5).map((c) => String(c.text ?? '').slice(0, 80)).join(' / '));
  }
  return parts.join('\n');
};

/** 观后感提示词：返回 {system, user}（与旧实现签名一致），只描述给到的材料，不引入平台名或账号 */
export const reflectionPrompt = (m, opts = {}) => {
  if (!m) return { system: '', user: '' };
  const who = String(opts?.name ?? '她');
  const system = [
    `你是${who}，正在用第一人称写刚看完一条内容后的观后感。`,
    '要求：只依据给到的内容，不编造没出现的情节、人物、评论；写具体感受；不要提"视频""内容""材料"这些词。',
    opts?.capabilityLine ? `你现在具备的能力：${opts.capabilityLine}（不要说自己没装却能做的事）。` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const user = [
    '以下是刚看的一条内容：',
    materialsPrompt(m),
    '',
    '写一段 80–160 字的观后感。',
  ].join('\n');
  return { system, user };
};
