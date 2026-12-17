/**
 * 社区版：平台发布实现已移出仓库，只保留「转发给连接器」这一条通路。
 * 导出形状与原内核一致，上层零改动；真正发到哪里由 connectors/ 决定。
 * 本文件不包含：登录、浏览器自动化、接口签名、风控规避，也不引用任何平台依赖。
 */
import { publishViaConnector } from './connectors/registry.ts';

const NA = (fn, extra = {}) => ({
  ok: false,
  error: 'platform_not_available',
  reason: 'platform_not_available',
  message: '社区版未内置平台实现（' + fn + '）。请通过 connectors/ 接入执行器。',
  items: [], list: [], videos: [], comments: [], text: '', url: '', at: Date.now(),
  ...extra,
});
const arr = () => [];

export const platform1WebProbe = async () => NA('platform1WebProbe', { installed: false, loggedIn: false });
export const platform1WebStatus = async () => NA('platform1WebStatus', { installed: false, loggedIn: false, online: false });
export const webCookieState = async () => NA('webCookieState', { hasCookie: false });
export const resolveWebProfileAsync = async () => '';
export const resetCookieCache = () => undefined;
export const killPlatform1ProfileEdges = async () => ({ ok: true, killed: 0 });
export const closeOrphanVisibleWindow = async () => ({ ok: true });
export const openPlatform1VerifyWindow = async () => NA('openPlatform1VerifyWindow');
export const maintainPlatform1Web = async () => NA('maintainPlatform1Web');
export const debugPlatform1Creator = async () => NA('debugPlatform1Creator');
export const debugPlatform1CommentPicker = async () => NA('debugPlatform1CommentPicker');
export const killSwitchReason = () => 'platform_not_available';

export const listMyPlatform1Videos = async () => arr();
export const listRelatedPlatform1Videos = async () => arr();
export const listPlatform1Comments = async () => arr();
export const listPlatform1VideoComments = async () => arr();
export const listPlatform1VideoCommentsBatch = async () => arr();
export const listPlatform1ReplyCandidates = async () => arr();
export const readCommentAttempts = async () => ({});
export const commentAttemptKey = (a) => JSON.stringify(a ?? null).slice(0, 120);
export const commentAttemptBlocked = () => false;

export const browsePlatform1Current = async () => NA('browsePlatform1Current');
export const watchPlatform1VideoVisible = async () => NA('watchPlatform1VideoVisible');
export const postPlatform1Comment = async () => NA('postPlatform1Comment');
export const replyPlatform1Comment = async () => NA('replyPlatform1Comment');
export const setPlatform1Bio = async () => NA('setPlatform1Bio');
export const probePlatform1ChatComposer = async () => NA('probePlatform1ChatComposer');
export const sendPlatform1ChatMessage = async () => NA('sendPlatform1ChatMessage');
export const sendPlatform1ChatMedia = async () => NA('sendPlatform1ChatMedia');
export const sendPlatform1NativeStickerViaPanel = async () => NA('sendPlatform1NativeStickerViaPanel');

/** 视频发布：统一交给连接器 */
export async function publishPlatform1WebVideo(_engine, opts) {
  const o = opts ?? {};
  const r = await publishViaConnector({
    kind: 'video',
    file: o.videoPath,
    text: String(o.text ?? ''),
    title: o.title,
    tags: o.tags,
    dryRun: o.dryRun === true,
    meta: { via: 'publishPlatform1WebVideo', fast: o.fast === true, music: o.music ?? null },
  });
  return { ...r, shot: undefined, visibility: 'public', declaration: 'ai-generated' };
}

/** 图文发布：统一交给连接器 */
export async function publishPlatform1WebImage(_engine, opts) {
  const o = opts ?? {};
  const r = await publishViaConnector({
    kind: 'image',
    file: o.imagePath,
    text: String(o.text ?? ''),
    title: o.title,
    tags: o.tags,
    dryRun: o.dryRun === true,
    meta: { via: 'publishPlatform1WebImage', music: o.music ?? null },
  });
  return { ...r, shot: undefined, visibility: 'public', declaration: 'ai-generated' };
}
