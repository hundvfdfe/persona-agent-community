/**
 * 连接器契约（社区版核心抽象层，纯 JS，无类型声明）
 *
 * capabilities() -> { receive, publish, feed, platforms, ... }
 * inbound(cb)    -> 连接器把收到的消息推进内核（需要 receive: true）
 * send(msg)      -> 内核把回复交回连接器（有 receive 就要有它，否则只收不回）
 * publish(job)   -> 内核把要发的东西交给连接器，返回回执
 * feed(opts)     -> 连接器把「看到的内容」交给内核（需要 feed: true）
 *
 * 这里刻意不出现任何平台名、接口路径、登录态字段。
 * 平台怎么登录、怎么上传、怎么收私信，全部在 connectors/ 里，由使用者自己决定。
 */
export const CONNECTOR_CONTRACT_VERSION = 2;

/** 能力字段说明：哪些是必填、哪些决定界面显示 */
export const CAPABILITY_FIELDS = {
  publish: '能发的体裁数组：video / image / text（必填，可以为空数组）',
  platforms: '你接管哪个平台的界面：platform1 / platform2 / …（写了控制台才显示对应卡片）',
  receive: '能否把外部消息送进内核（私信/群聊）。为 true 时必须实现 inbound + send',
  feed: '能否把内容（视频/帖子/素材）交给内核。为 true 时必须实现 feed()',
  features: '自由标签，给 doctor/UI 看',
  priority: '数字越大越优先；没有 bindings.json 时用它决定顺序',
};

/** 发布任务字段说明（文档用，不参与运行） */
export const PUBLISH_JOB_FIELDS = {
  kind: 'video | image | text',
  file: '主文件路径（video/image 必填）',
  files: '多图轮播时的全部文件',
  text: '文案 / 正文',
  title: '标题',
  tags: '话题数组，不带 # 号',
  scheduleAt: '定时发布的时间戳（毫秒）',
  dryRun: '自检模式，不真正对外发布',
  meta: '连接器自定义附加信息，内核不解释',
};

/** 回执字段说明：{ ok, connector, jobId, url?, reason?, error?, evidence?, ms? } */
export const PUBLISH_RESULT_FIELDS = ['ok', 'connector', 'jobId', 'url', 'reason', 'error', 'evidence', 'ms'];

/** feed() 返回的条目字段说明 */
export const FEED_ITEM_FIELDS = {
  id: '平台内唯一 id（用于去重、避免重复刷同一条）',
  title: '标题',
  text: '简介 / 描述 / 正文',
  url: '可打开的地址',
  author: '作者名',
  cover: '封面图地址（可选）',
  tags: '标签数组（可选）',
  comments: '评论数组 [{text, author, likes}]（可选）',
  stats: '播放/点赞等数字（可选）',
  platform: '来源平台名，自定义字符串',
};

/** inbound(cb) 推给内核的消息字段说明 */
export const INBOUND_MESSAGE_FIELDS = {
  uid: '发送者 id',
  name: '发送者昵称（可选）',
  text: '消息正文',
  chat_id: '会话 id（私聊用对方 uid，群聊用群 id）',
  scope_type: 'private / group',
  msg_id: '平台消息 id（可选，用于回复引用）',
  platform: '平台名，自定义字符串',
  isOwner: '是否主人本人（不填按设置里的 ownerUids 判断，再不行按非主人处理）',
};

/** send(msg) 的字段说明：{ platform, chat_id, target_uid, kind, text, reply_to? } */
export const SEND_MESSAGE_FIELDS = ['platform', 'chat_id', 'target_uid', 'kind', 'text', 'reply_to'];
