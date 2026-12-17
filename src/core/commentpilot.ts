/** 社区版：评论区运营实现已移出（依赖平台页面，不在开源范围）。 */
const NA = (fn, extra = {}) => ({
  ok: false, error: 'platform_not_available', reason: 'platform_not_available',
  message: '社区版未内置评论区能力（' + fn + '）。', items: [], text: '', at: Date.now(), ...extra,
});
export const commentFallback = (_t) => '';
export const commentAffinity = () => 0;
export const pickComment = () => '';
export const composeBio = () => '';
export const maybeUpdatePlatform1Bio = async () => NA('maybeUpdatePlatform1Bio');
export const runCommentPass = async () => NA('runCommentPass');
export const runVideoCommentPass = async () => NA('runVideoCommentPass');
export const runCommentReplyPass = async () => NA('runCommentReplyPass');
