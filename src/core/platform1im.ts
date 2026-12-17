/**
 * 社区版：平台私信/IM 实现已移出仓库。导出形状保留，统一返回「平台未内置」。
 * 想让内核收到外部消息，请实现 connectors/<id> 的 inbound(cb)。
 */
const NA = (fn, extra = {}) => ({
  ok: false,
  error: 'platform_not_available',
  reason: 'platform_not_available',
  message: '社区版未内置平台实现（' + fn + '）。请通过 connectors/ 接入。',
  items: [], list: [], conversations: [], text: '', at: Date.now(),
  ...extra,
});

export const PLATFORM1_IM_CAPABILITIES = [];
export const platform1ImInstalled = async () => false;
export const platform1ImStatus = async () => NA('platform1ImStatus', { installed: false, online: false, running: false });
export const platform1ImDiagnose = async () => NA('platform1ImDiagnose', { installed: false });
export const platform1ImQrFile = async () => '';
export const resolveImDataDir = (root) => String(root ?? '');
export const setImModuleLoader = () => undefined;
export const setPlatform1ImGate = async () => NA('setPlatform1ImGate');
export const startPlatform1Im = async () => NA('startPlatform1Im');
export const stopPlatform1Im = async () => ({ ok: true });
export const resetImRuntimeForTest = () => undefined;
export const injectPlatform1Inbound = async () => NA('injectPlatform1Inbound');
export const replayPlatform1StrangerUnread = async () => NA('replayPlatform1StrangerUnread');
export const debugPlatform1StrangerSync = async () => NA('debugPlatform1StrangerSync');
export const searchPlatform1ImConversations = async () => NA('searchPlatform1ImConversations');

export const sendPlatform1Im = async () => NA('sendPlatform1Im');
export const sendPlatform1ImVerbose = async () => NA('sendPlatform1ImVerbose');
export const sendPlatform1ImParts = async () => NA('sendPlatform1ImParts');
export const sendPlatform1Media = async () => NA('sendPlatform1Media');
export const sendPlatform1Image = async () => NA('sendPlatform1Image');
export const sendPlatform1AudioFile = async () => NA('sendPlatform1AudioFile');
export const sendPlatform1VoiceClip = async () => NA('sendPlatform1VoiceClip');
export const sendPlatform1StrangerText = async () => NA('sendPlatform1StrangerText');
export const sendPlatform1BoundConversation = async () => NA('sendPlatform1BoundConversation');
export const sendPlatform1NativeSticker = async () => NA('sendPlatform1NativeSticker');
export const sendPlatform1WorkShare = async () => NA('sendPlatform1WorkShare');
export const platform1SendRejection = () => 'platform_not_available';

export const collectPlatform1Sticker = async () => NA('collectPlatform1Sticker');
export const listPlatform1CollectedStickers = async () => [];
export const syncCollectedPlatform1Stickers = async () => NA('syncCollectedPlatform1Stickers');
export const buildPlatform1MediaMessage = (x) => NA('buildPlatform1MediaMessage', { input: x ?? null });
export const parseInboundMedia = () => ({});
export const toInboundMessage = () => null;
export const platform1InboundDedupeKey = (x) => 'na:' + String((x && (x.msgId || x.uid)) || '');
export const platform1InboundIsDuplicate = () => false;
export const groupSpeakDecision = () => ({ speak: false, reason: 'platform_not_available' });
export const handleImEvent = async () => NA('handleImEvent');

/** 聊天串行锁：社区版没有真实会话，直接放行 */
export async function acquireChatTurnLock(_key) {
  return () => undefined;
}
