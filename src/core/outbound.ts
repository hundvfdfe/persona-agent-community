/**
 * 出站文本清洗（所有平台发消息前必须过一遍）
 *
 * 真实踩坑：模型/记忆里带出未解析的 对接协议 CQ 码（`[CQ:image,file=...,summary=...]`）、
 * 内联 base64、`file=` 句柄、`[object Object]` 之类，直接发出去就是一串乱码。
 * 这里做纯文本清洗：不改语义，只把「不该出现在聊天里的技术残渣」拿掉。
 */
export interface SanitizeResult {
  text: string;
  removed: string[];
}

const CQ_BLOCK = /\[CQ:[^\]]*\]/g;
const CQ_UNCLOSED = /\[CQ:[^\s，。！？!?]*/g;
const CQ_BARE = /CQ:(?:image|record|video|file|face|at|reply|json|xml|forward|markdown|mface|dice|rps|shake|poke|music|node)[^,\]\s]*(?:,[^\]\s]*)?/gi;
const BASE64 = /base64:\/\/[A-Za-z0-9+/=]{40,}/g;
const DATA_URL = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{40,}/gi;
const FILE_HANDLE = /\bfile=[^\s,\]]{6,}/gi;
const SUMMARY = /\bsummary=[^\s,\]]*/gi;
const OBJ_OBJ = /\[object Object\]/g;
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MD_IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
// 记忆检索的水印标签，模型偶尔会照抄：`[我说]`、`[用户1234说]`、`[我（角色名）说]`。
const MEM_TAG = /\[[^\]\n]{0,14}说\]/g;
// 模型偶尔把检索块的说话人前缀一起复述（「我：用户最喜欢的颜色是墨绿色」）。
// 只削行首这一种形态，正文中间的冒号不动。
const SPEAKER_PREFIX = /^\s*(?:我(?:（[^）\n]{0,20}）)?|用户[^：:\n]{0,12})\s*[：:]\s*/;
// 模型写语音情绪标签时经常只写开括号不写闭括号（`〔温柔团子…`），
// 成对标签由 voice-emotion 的解析器处理；这里兜底清掉残缺的开头。
const BROKEN_EMO_TAG = /[〔【\[]\s*(?:开心|兴奋|平静|温柔|害羞|委屈|难过|生气|惊讶|疲惫|高兴|喜悦|快乐|激动|中性|淡定|宠溺|亲密|脸红|伤心|低落|失落|愤怒|不满|吃惊|困惑|无力)(?![〕】\]])/g;

export function sanitizeOutbound(raw: string): SanitizeResult {
  const removed: string[] = [];
  let t = String(raw ?? '');
  const strip = (re: RegExp, tag: string) => {
    if (re.test(t)) {
      removed.push(tag);
      t = t.replace(re, ' ');
    }
  };
  strip(CQ_BLOCK, 'cq_block');
  strip(CQ_UNCLOSED, 'cq_unclosed');
  strip(CQ_BARE, 'cq_bare');
  strip(DATA_URL, 'data_url');
  strip(BASE64, 'base64');
  strip(MD_IMAGE, 'md_image');
  strip(MEM_TAG, 'mem_tag');
  strip(BROKEN_EMO_TAG, 'broken_emotion_tag');
  strip(SPEAKER_PREFIX, 'speaker_prefix');
  strip(FILE_HANDLE, 'file_handle');
  strip(SUMMARY, 'summary');
  strip(OBJ_OBJ, 'object_object');
  t = t.replace(CTRL, '');
  // 清掉被替换后留下的空括号 / 多余空白
  t = t.replace(/\[\s*\]/g, ' ').replace(/[ \t]{2,}/g, ' ').replace(/\s*\n\s*\n\s*/g, '\n').trim();
  return { text: t, removed };
}

/** 只返回清洗后的文本（绝大多数调用点用这个） */
export function cleanOutbound(raw: string): string {
  return sanitizeOutbound(raw).text;
}

/** 文本里是否还残留明显的技术残渣（用于发布前硬校验） */
export function hasTechnicalResidue(raw: string): boolean {
  const t = String(raw ?? '');
  return /\[CQ:|CQ:(image|record|video|file)|base64:\/\/|file=[^\s]{6,}|summary=|\[object Object\]/.test(t);
}

/**
 * 「像真人一样说话」的兜底清洗：
 * 去掉「我想起来一段话：」「记得你说过：」这类自动生成的引述开头，以及把原文框起来的【】/「」引用。
 * 只在模型不可用、走了模板兜底时使用（模型正常时由提示词直接要求它自己组织语言）。
 */
export function humanizeOpener(raw: string): string {
  let t = cleanOutbound(raw);
  t = t.replace(/^(我)?(突然|忽然)?(想起|记得|想到)(来|到)?(一|那)?段话[：:，,]?\s*/u, '');
  t = t.replace(/^(我)?(突然|忽然)?(想起|记得|想到)[了你]?[，,：:]?\s*/u, '');
  t = t.replace(/^(你)?(之前|上次|以前)(说|讲|提)过?[的]?[：:，,]?\s*/u, '');
  // 把「原文」整段框起来 → 只保留引号里的短关键词，去掉生硬引用格式
  t = t.replace(/[「『【]([^」』】]{1,12})[」』】]/g, '$1');
  t = t.replace(/[“"]\s*([^”"]{1,80})\s*[”"]/g, '$1');
  return t.replace(/[ \t]{2,}/g, ' ').trim();
}
