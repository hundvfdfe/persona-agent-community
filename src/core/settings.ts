/**
 * 配置（里程碑 A）：9 个分组，写死不可由 Agent 修改的项。
 *
 * 依据：覆盖对照表「UI 15 个分组 → 9 个分组：基础、模型、人格与状态、记忆、隐私闸、主动与表达、连接、后台、审计日志」；
 *       Q1（只对 OpenAI 兼容 API）、三层开关矩阵默认关、深度思考开关默认关、owner_uids 只读、
 *       主模型空闲 5 分钟卸载、前端每轮 8–12K token 上限。
 *
 * 持久化：memoryRoot/settings.json（API key 单独存放，读取接口只回掩码）。
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export type FieldType = 'string' | 'number' | 'boolean' | 'select' | 'json' | 'secret';
export type GroupKey =
  | 'basic'
  | 'peak'
  | 'voice'
  | 'model'
  | 'song'
  | 'timing'
  | 'limits'
  | 'persona'
  | 'memory'
  | 'privacy'
  | 'proactive'
  | 'platform3'
  | 'platform1'
  | 'platform2'
  | 'platform4'
  | 'services'
  | 'ext'
  | 'connections'
  | 'background'
  | 'audit';

export interface Field {
  key: string;
  label: string;
  type: FieldType;
  default: unknown;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
  /** user = 用户可改；owner = 仅用户可改（Agent 无权）；readonly = 只读派生 */
  write: 'user' | 'owner' | 'readonly';
  note?: string;
  group: GroupKey;
}

export interface Group {
  key: GroupKey;
  title: string;
  desc: string;
}

export const GROUPS: Group[] = [
  { key: 'voice', title: '语音输出', desc: '总开关、动态显存调度（A极速/B分时/C CPU）、TTS 后端、空闲卸载' },
  { key: 'basic', title: '基础', desc: '存储路径、创建者身份、语言与时区' },
  { key: 'model', title: '模型', desc: 'OpenAI 兼容端点、深度思考开关、显存/加载状态' },
  { key: 'peak', title: '高峰时段（省在线 API 的钱）', desc: '接在线 API 时，白天忙的时段整体静默：只回你、不主动找人、不发动态。用本地模型时自动不生效' },
  { key: 'song', title: '唱歌（ACE-Step 1.5）', desc: '需要本机 ComfyUI + ACE 模型；生成时卸主模型、生成后自动重载，任何时刻只留一个模型在线' },
  { key: 'timing', title: '时序与超时', desc: '本机快慢不一样：模型/TTS/转写的超时与空闲卸载都在这里直接改（秒/分钟）' },
  { key: 'limits', title: '存储与图片上限', desc: '截图、生成图、图库条目各自留多少：超了自动删最旧的，改完立即生效' },
  { key: 'persona', title: '人格与状态', desc: 'Kernel 地基、Adaptive 维度、情绪与驱力' },
  { key: 'memory', title: '记忆', desc: '分层、检索阈值、冷热、去重与休眠清理' },
  { key: 'privacy', title: '隐私闸', desc: '规则表、拦截统计、作用域鉴权' },
  { key: 'proactive', title: '主动与表达', desc: '主动私聊、刷视频、评论、发动态的独立上限' },
  { key: 'platform3', title: '平台3 / 平台3桥', desc: '平台3 连接、对接协议 accessToken、平台3桥 启动' },
  { key: 'platform1', title: '平台1', desc: '平台1私信、发布、刷视频、视频评论与回复' },
  { key: 'platform2', title: '平台2', desc: '平台2连接、轮询与评论' },
  { key: 'platform4', title: '平台4', desc: '平台4本地桥与自动回复' },
  { key: 'services', title: '外部程序路径', desc: '本机上 LM Studio / ComfyUI / Edge / Node 的实际位置：留空自动探测，探测不到就填绝对路径（别人的电脑安装位置不一样）' },
  { key: 'ext', title: '第三方接入', desc: '不绑定任何具体聊天工具：本机跑一个适配器，把地址填进去，就能收消息、也能让她主动发消息。装什么、放哪里，页面上的「第三方接入」有说明' },
  { key: 'connections', title: '连接与运行', desc: 'ComfyUI、队列、告警、通用运行参数' },
  { key: 'background', title: '后台', desc: '巩固窗口、调度、显存生命周期' },
  { key: 'audit', title: '审计日志', desc: '配置变更、身份声明、隐私拦截、删除操作' },
];

export const FIELDS: Field[] = [
  // 基础
  { group: 'basic', key: 'memoryRoot', label: '记忆根目录', type: 'string', default: '', write: 'owner', note: '迁移除外即时生效' },
  { group: 'basic', key: 'personaRoot', label: '人格根目录', type: 'string', default: '', write: 'owner', note: '留空 = memoryRoot/persona' },
  { group: 'basic', key: 'kb.dir', label: '知识库目录', type: 'string', default: '', write: 'owner', note: '留空 = memoryRoot/knowledge' },
  { group: 'basic', key: 'backup.dir', label: '备份目录', type: 'string', default: '', write: 'owner', note: '留空 = memoryRoot/backups' },
  { group: 'basic', key: 'ownerUids', label: '创建者 UID 白名单', type: 'json', default: {}, write: 'owner', note: '平台3/平台1稳定 UID；运行时只认 UID 不认昵称' },
  { group: 'basic', key: 'creator.platform3.name', label: '平台3 创建者昵称', type: 'string', default: '', write: 'owner', note: '必须与该号在 平台3 里的昵称一致' },
  { group: 'basic', key: 'creator.platform3.uid', label: '平台3 创建者账号', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform1.name', label: '平台1 创建者昵称', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform1.uid', note: '填消息事件里的 senderUid（内部 UID）；主页显示的平台1号不能直接用来锚定', label: '平台1内部 UID（不是主页平台1号）', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform2.name', label: '平台2 创建者昵称', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform2.uid', label: '平台2 创建者账号', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform4.name', label: '平台4 创建者昵称（接通后启用）', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.platform4.uid', label: '平台4 创建者账号（接通后启用）', type: 'string', default: '', write: 'owner' },
  { group: 'basic', key: 'creator.aliases', label: '创建者其他账号（JSON）', type: 'json', default: {}, write: 'owner', note: '同一创建者的小号/多平台号：{"platform1":[{"uid":"你的平台1uid","name":"你的昵称"}]}；必须 uid+昵称同时匹配，不做跨平台昵称猜测' },
  { group: 'basic', key: 'locale', label: '语言', type: 'string', default: 'zh-CN', write: 'user' },

  // 模型
  { group: 'model', key: 'provider.baseUrl', label: 'baseUrl（默认 provider）', type: 'string', default: 'http://127.0.0.1:1234/v1', write: 'owner' },
  { group: 'model', key: 'provider.model', label: 'model（默认 provider）', type: 'string', default: '', write: 'owner' },
  { group: 'model', key: 'provider.apiKey', label: 'apiKey（默认 provider）', type: 'secret', default: '', write: 'owner', note: '本地端点可留空' },
  { group: 'model', key: 'providers.list', label: 'Provider 列表', type: 'json', default: [], write: 'owner', note: '由「Provider 管理」卡片维护；每项含 id/label/baseUrl/model/contextWindow/costPer1kTokens/latencyProfile' },
  { group: 'model', key: 'providers.active', label: '当前 Provider', type: 'string', default: '', write: 'owner', note: '切换后折叠水位线与双轨轨道自动重算' },
  { group: 'model', key: 'providers.keys', label: 'Provider 密钥表', type: 'secret', default: '', write: 'owner', note: 'JSON：{providerId: apiKey}；只写不读' },
  { group: 'voice', key: 'voice.enabled', label: '启用语音输出（总开关）', type: 'boolean', default: true, write: 'user', note: '关闭后绝对不调用任何 TTS（在线省钱/本地省显存），文字回复不受影响。注意：语音消息目前只能发到 平台3 与平台1；平台4 / 平台2 会如实回「该平台不支持发语音」，只发文字' },
  { group: 'voice', key: 'voice.interactPermission', label: '谁可以点语音', type: 'select', default: 'creator', options: [{ value: 'creator', label: '仅创建者' }, { value: 'all', label: '所有人' }], write: 'user', note: '管的是「点语音 / 发语音」，不管唱歌。默认仅创建者；设为「所有人」后，任何人私信都能点语音，群里 @ 她则在群里回。' },
  { group: 'voice', key: 'voice.mode', label: '显存调度模式', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动判断（每次合成前探测）' }, { value: 'fast', label: '极速并行（显存 >4GB）' }, { value: 'swap', label: '分时复用（1.5–4GB 走 Swap）' }, { value: 'cpu', label: 'CPU 兜底（不碰显存）' }], write: 'user', note: '自动：>4GB A / 1.5–4GB B / <1.5GB 或无 CUDA C' },
  // 默认 auto：运行时探测 gpt-sovits 目录+python 是否在，在则用 gptsovits，否则退回 sapi（显式值仍尊重）
  { group: 'voice', key: 'voice.gpuPolicy', label: 'GPU 占用策略', type: 'select', default: 'coexist', options: [{ value: 'coexist', label: '不卸主模型（推荐：TTS 走 CPU/云端）' }, { value: 'swap', label: '允许临时让出主模型（旧行为）' }, { value: 'cpu', label: '只用 CPU / 云端' }], write: 'user', note: 'coexist：绝不为 TTS 卸载主模型；显存不够就退 CPU/云端，主对话不卡' },
  { group: 'voice', key: 'voice.cloud.enabled', label: '使用云端 TTS（零显存）', type: 'boolean', default: false, write: 'user', note: '开启后走 OpenAI 兼容 /audio/speech，完全不碰本地显存' },
  { group: 'voice', key: 'voice.chunkChars', label: '分块合成字数', type: 'number', default: 120, min: 0, max: 500, write: 'user', note: '0=整段合成；>0 时先按句切成小块逐块合成再合并，降低峰值显存/首字延迟' },
  { group: 'voice', key: 'voice.backend', label: 'TTS 后端', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动（优先 GPT-SoVITS，缺失则 SAPI）' }, { value: 'gptsovits', label: 'GPT-SoVITS 本地 HTTP' }, { value: 'sapi', label: 'Windows SAPI（CPU，本机可用）' }, { value: 'openai', label: 'OpenAI 兼容 /audio/speech' }, { value: 'chattts', label: 'ChatTTS（更自然；需本地服务）' }, { value: 'cosyvoice', label: 'CosyVoice 3（需另行部署本地服务）' }, { value: 'qwen3tts', label: 'Qwen3-TTS（内联标签，需 API/服务）' }], write: 'user' },
  { group: 'voice', key: 'voice.fallbackChain', label: '强引擎失败时自动回退', type: 'boolean', default: true, write: 'user', note: '开着：选中的强引擎没装、没配或合成失败时，自动按 GPT-SoVITS → SAPI → 云端顺序找可用后端，保证低配电脑/分发版仍能出声；关：只认选中的后端，失败就发文字' },
  // 备用引擎：统一按「外部 HTTP 服务」接入（不参与本地显存 swap，生命周期由用户/服务自己管）
  { group: 'voice', key: 'voice.engine.chattts.url', label: 'ChatTTS 服务地址', type: 'string', default: 'http://127.0.0.1:9881/tts', write: 'user', note: 'ChatTTS 独立进程（AGPL-3.0，不打包进 lib）；返回 wav 音频字节' },
  { group: 'voice', key: 'voice.engine.chattts.python', label: 'ChatTTS Python（独立 venv）', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.engine.chattts.script', label: 'ChatTTS 服务脚本', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.engine.chattts.port', label: 'ChatTTS 端口', type: 'number', default: 9881, min: 1024, max: 65535, write: 'user' },
  { group: 'voice', key: 'voice.engine.chattts.device', label: 'ChatTTS 设备', type: 'select', default: 'cpu', options: [{ value: 'cpu', label: 'CPU（不占显存，不触发 swap）' }, { value: 'cuda', label: 'CUDA（与主模型 swap 显存）' }], write: 'user' },
  { group: 'voice', key: 'voice.engine.cosyvoice.url', label: 'CosyVoice 服务地址', type: 'string', default: '', write: 'user', note: '例如 http://127.0.0.1:9882/tts' },
  { group: 'voice', key: 'voice.engine.qwen3tts.url', label: 'Qwen3-TTS 服务地址', type: 'string', default: '', write: 'user', note: '兼容 /audio/speech 的服务；文本内可直接写 [sigh][laugh]' },
  { group: 'voice', key: 'voice.engine.qwen3tts.apiKey', label: 'Qwen3-TTS API Key', type: 'secret', default: '', write: 'user' },
  { group: 'voice', key: 'voice.endpoint', label: 'TTS 服务地址', type: 'string', default: '', write: 'user', note: 'GPT-SoVITS 默认 http://127.0.0.1:9880/tts；OpenAI 填 Base URL' },
  { group: 'voice', key: 'voice.apiKey', label: 'TTS API Key', type: 'secret', default: '', write: 'user' },
  { group: 'voice', key: 'voice.name', label: 'SAPI 音色', type: 'string', default: 'Microsoft Huihui Desktop', write: 'user' },
  { group: 'voice', key: 'voice.maxChars', label: '单条语音最大字数', type: 'number', default: 200, min: 20, max: 1000, write: 'user' },
  { group: 'voice', key: 'voice.idleUnloadMin', label: 'TTS 空闲卸载（分钟）', type: 'number', default: 10, min: 1, max: 120, write: 'user', note: '空闲超时释放 TTS；主模型不因此卸载' },
  { group: 'voice', key: 'voice.mainModelId', label: '主模型 ID（Swap 重载用）', type: 'string', default: '', write: 'user', note: '留空 = 当前 Provider 的 model' },
  { group: 'voice', key: 'voice.refAudio', label: '音色参考音频（中性）', type: 'string', default: '', write: 'user', note: '5–10 秒清晰人声；GPT-SoVITS 零样本克隆用' },
  { group: 'voice', key: 'voice.refText', label: '中性参考音频台词', type: 'string', default: '今天天气真好，见到你真的很开心，我们出去走走吧。', write: 'user' },
  { group: 'voice', key: 'voice.refHappy', label: '开心参考音频', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.refHappyText', label: '开心参考台词', type: 'string', default: '今天天气真好，见到你真的很开心，我们出去走走吧。', write: 'user' },
  { group: 'voice', key: 'voice.refSad', label: '低落参考音频', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.refSadText', label: '低落参考台词', type: 'string', default: '今天有点累，心里沉沉的，想安静地待一会儿。', write: 'user' },
  { group: 'voice', key: 'voice.ttsRoot', label: 'GPT-SoVITS 目录', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.ttsPython', label: 'GPT-SoVITS Python', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.ttsPort', label: 'GPT-SoVITS 端口', type: 'number', default: 9880, min: 1024, max: 65535, write: 'user' },
  { group: 'voice', key: 'voice.asrEnabled', label: '启用语音转写（ASR）', type: 'boolean', default: true, write: 'user', note: '收到 语音消息时用 SenseVoice 本地转写，不联网' },
  { group: 'voice', key: 'voice.asrPython', label: 'ASR Python', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.asrScript', label: 'ASR 脚本', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.asrUrl', label: 'ASR 在线兜底地址（OpenAI 兼容）', type: 'string', default: '', write: 'user', note: '本地 ASR 不可用时走 /audio/transcriptions；留空则复用主模型 provider 的 baseUrl' },
  { group: 'voice', key: 'voice.asrApiKey', label: 'ASR 兜底 API Key', type: 'secret', default: '', write: 'user', note: '留空则用主模型 provider 的密钥' },
  { group: 'voice', key: 'voice.asrModel', label: 'ASR 兜底模型', type: 'string', default: 'whisper-1', write: 'user' },
  { group: 'voice', key: 'voice.replyVoiceProb', label: '回复时带语音的概率', type: 'number', default: 0.12, min: 0, max: 1, write: 'user', note: '合成成功就发语音消息（平台3 走 record 段；平台1走「图片+声音」短视频）；合成失败只发文字' },
  { group: 'voice', key: 'voice.replyToVoiceProb', label: '收到语音时用语音回复的概率', type: 'number', default: 0.6, min: 0, max: 1, write: 'user', note: '平台1语音入站（messageType 17）转成文字后，回复时更容易发语音短视频' },
  { group: 'voice', key: 'voice.platform1VoiceMaxChars', label: '平台1语音短视频最长字数', type: 'number', default: 80, min: 10, max: 200, write: 'user', note: '平台1没有语音段，声音以「图片+声音」短视频发出；控制口播长度' },
  { group: 'voice', key: 'voice.platform1VoiceMode', label: '平台1“说话”的发送形式', type: 'select', default: 'video', options: [{ value: 'video', label: '图片+声音 短视频（推荐）' }, { value: 'file', label: '音频文件（可点开听，不是语音气泡）' }], write: 'user', note: '平台1 SDK 没有语音消息段；视频形式最接近“说话”，文件形式只是附件' },
  { group: 'voice', key: 'voice.refsDir', label: '音色参考音频目录', type: 'string', default: '', write: 'user' },
  { group: 'voice', key: 'voice.selectedVoice', label: '当前音色', type: 'string', default: 'soft', write: 'user', note: '内置音色 id：soft/cool/warm/genki/calm，或克隆/上传音色 id' },
  { group: 'voice', key: 'voice.speed', label: '语速', type: 'number', default: 1, min: 0.5, max: 1.5, write: 'user' },
  { group: 'voice', key: 'voice.pitchSemitones', label: '音调（半音）', type: 'number', default: 0, min: -12, max: 12, write: 'user' },
  { group: 'voice', key: 'voice.emotionIntensity', label: '情感强度', type: 'number', default: 0.6, min: 0, max: 1, write: 'user' },
  { group: 'persona', key: 'persona.voiceBindings', label: '人格专属音色', type: 'json', default: {}, write: 'user', note: 'presetId → voiceId；切人格自动使用' },
  { group: 'model', key: 'model.organizer.enabled', label: '整理模型（后台用）', type: 'boolean', default: true, write: 'user', note: '抽取/摘要/去重合并走它，不占主模型' },
  { group: 'model', key: 'model.organizer.providerId', label: '整理模型 Provider', type: 'string', default: '', write: 'user', note: '从 Provider 列表任选；留空 = 跟随主模型' },
  { group: 'model', key: 'model.organizer.baseUrl', label: '整理模型 baseUrl（旧字段兼容）', type: 'string', default: '', write: 'user' },
  { group: 'model', key: 'model.organizer.model', label: '整理模型 model', type: 'string', default: '', write: 'user', note: '留空 = 用所选 Provider 的 model；不再写死 7B' },
  { group: 'model', key: 'model.organizer.apiKey', label: '整理模型 apiKey（旧字段兼容）', type: 'secret', default: '', write: 'user' },
  { group: 'model', key: 'provider.timeoutMs', label: '超时（ms）', type: 'number', default: 30000, min: 1000, max: 300000, write: 'user' },
  { group: 'model', key: 'provider.maxTokens', label: '单轮输出上限', type: 'number', default: 600, min: 64, max: 8192, write: 'user', note: '默认 600：普通对话不许长篇大论；用户说「详细说」时自动放宽到 2 倍' },
  { group: 'model', key: 'provider.idleUnloadMin', label: '空闲卸载（分钟）', type: 'number', default: 5, min: 1, max: 120, write: 'user' },
  { group: 'model', key: 'provider.idleUnload', label: '空闲时卸载主模型', type: 'boolean', default: true, write: 'user', note: '本机算力有限：不用时把模型从 LM Studio 卸掉，下次说话再按需加载（首次会慢十几秒）' },
  { group: 'model', key: 'provider.fallbackModel', label: '兜底小模型（装不进显存时自动顶上）', type: 'string', default: '', write: 'user', note: '填 LM Studio 里的模型 id（示例 qwen2.5-vl-7b-instruct）。主模型加载失败（CUDA 分配失败 / 提交内存不足）时改用它，先试显卡再试 CPU；留空 = 不用兜底' },
  { group: 'model', key: 'think.private', label: '深度思考·私聊', type: 'boolean', default: false, write: 'owner' },
  { group: 'model', key: 'think.group', label: '深度思考·群聊', type: 'boolean', default: false, write: 'owner' },
  { group: 'model', key: 'think.comment', label: '深度思考·评论', type: 'boolean', default: false, write: 'owner' },

  // 时序与超时（每台机器快慢不一样，全部在设置页里直接改，不用改代码）
  { group: 'timing', key: 'timing.llmTimeoutSec', label: '主模型单轮超时（秒）', type: 'number', default: 90, min: 20, max: 600, write: 'user', note: '本机越慢调越大；太小会频繁超时→回退规则模板，太大会让一次对话卡很久。27B 在 4060Ti 上约 7–8 tok/s，建议 90–150' },
  { group: 'timing', key: 'timing.llmLongTimeoutSec', label: '长文生成超时（秒）', type: 'number', default: 150, min: 30, max: 900, write: 'user', note: '主动发平台1/写长文案用；比单轮超时更长' },
  { group: 'timing', key: 'timing.ttsTimeoutSec', label: '语音合成超时（秒）', type: 'number', default: 90, min: 15, max: 600, write: 'user', note: 'ChatTTS 在 CPU 上合成一句要十几到几十秒；调太小会回落成系统 SAPI（机器人音）' },
  { group: 'timing', key: 'timing.modelIdleMin', label: '主模型空闲卸载（分钟）', type: 'number', default: 5, min: 1, max: 240, write: 'user', note: '多久没用就把 27B 从 LM Studio 卸掉；下次说话再自动加载（首次多等十几秒）' },
  { group: 'timing', key: 'timing.voiceIdleMin', label: 'TTS 空闲卸载（分钟）', type: 'number', default: 15, min: 1, max: 240, write: 'user', note: '多久没用就把 ChatTTS 停掉释放内存；下次合成要冷启动' },

  // 存储与图片上限（超了自动删最旧的；改完立即生效）
  { group: 'limits', key: 'limits.screenshotKeep', label: '自动截图最多留几张', type: 'number', default: 1, min: 0, max: 50, write: 'user', note: '发布/评论/识屏的截图，拍到就存、超上限删最旧；**默认只留 1 张，设 0 就拍完立刻删**（用户 2026-11-25 明确要求：这些截图别堆在电脑里）。另外超过 24 小时的截图会在下次截图时顺手清掉' },
  { group: 'limits', key: 'limits.comfyKeep', label: '生成图最多留几张', type: 'number', default: 12, min: 1, max: 500, write: 'user', note: 'media_library/comfy 里自己生成的图，超了删最旧' },
  { group: 'limits', key: 'limits.galleryCap', label: '图库条目上限', type: 'number', default: 150, min: 20, max: 2000, write: 'user', note: '图库列表最多保留多少条记录（只裁索引，不删磁盘文件）' },
  { group: 'limits', key: 'limits.voiceKeep', label: '语音片段最多留几个', type: 'number', default: 150, min: 10, max: 2000, write: 'user', note: 'media_library/voice' },
  { group: 'limits', key: 'limits.dynamicKeep', label: '本地保留几个生成的视频（发完自动删，超出的删最旧）', type: 'number', default: 2, min: 1, max: 200, write: 'user', note: 'runtime/dynamic（成片）；发布成功后会立刻删掉刚发的那条' },
  { group: 'limits', key: 'limits.textcardKeep', label: '文字卡片图最多留几张', type: 'number', default: 30, min: 1, max: 200, write: 'user', note: 'runtime/textcard' },
  // ComfyUI 自己的 output 目录不在本软件数据目录里，换台电脑路径就不一样了。
  // 留空＝自动从「ComfyUI 安装目录」推导；推不出来就在下面手填绝对路径。
  { group: 'limits', key: 'limits.comfyOutputDir', label: 'ComfyUI 输出目录（留空自动定位）', type: 'string', default: '', write: 'user', note: 'ComfyUI 自己的 output 目录，不在本软件的数据目录里。留空＝按「ComfyUI 安装目录」自动推导（找 <安装目录>\\output，或安装目录旁的 ComfyUI-Shared\\output）；换电脑/别人的机器路径不同，就在这里手填绝对路径，比如 D:\\ComfyUI\\output' },
  { group: 'limits', key: 'limits.comfyUiKeep', label: 'ComfyUI 输出目录最多留几个文件', type: 'number', default: 120, min: 5, max: 5000, write: 'user', note: 'ComfyUI 自己 output 里的文件（图/视频），超了删最旧——防止它越堆越大把磁盘写满' },
  { group: 'limits', key: 'limits.comfyUiMB', label: 'ComfyUI 输出目录大小上限（MB）', type: 'number', default: 1200, min: 100, max: 200000, write: 'user', note: '总占用超过这个就删最旧的；0 或留空表示只按个数管' },
  { group: 'limits', key: 'limits.comfyUiVideoKeep', label: 'ComfyUI output\\video 最多留几个', type: 'number', default: 20, min: 1, max: 2000, write: 'user', note: '视频比图大得多，单独再收紧一档（目录不存在就跳过）' },
  { group: 'limits', key: 'limits.browserProfileMB', label: '平台1专用浏览器的缓存上限（MB）', type: 'number', default: 1500, min: 0, max: 20000, write: 'user', note: '只清真正的缓存（Cache / Code Cache / GPU 缓存等），不动 Cookies、本地存储和登录态；超了才清，0 = 不清。默认 1500MB，正常占用 600~700MB 不会触发' },
  { group: 'limits', key: 'limits.browserProfilePruneHours', label: '浏览器缓存清理冷却（小时）', type: 'number', default: 6, min: 0, max: 168, write: 'user', note: '两次清理之间至少隔这么久，避免 Edge 重建缓存后又被立刻删掉（高频删建会反复占磁盘/落回收站）。0 = 不冷却' },

  // 人格与状态
  { group: 'persona', key: 'agency.selfPlanPerDay', label: '每天自省几次（立目标）', type: 'number', default: 2, min: 0, max: 6, write: 'user', note: '独处时让模型想想「心里有没有还没做完的事」，只写目标池与能力缺口，不发消息、不装东西。0 = 关掉' },
  { group: 'persona', key: 'agency.selfPlanEnabled', label: '允许自省（立目标）', type: 'boolean', default: true, write: 'user', note: '关掉后空闲时不会进入「plan」分支；手动按钮仍可用' },
  { group: 'persona', key: 'agency.traitEvolveEnabled', label: '允许性格随经历演化', type: 'boolean', default: true, write: 'user', note: '每天最多 1 次，从最近 3 天真实经历里提炼 0–1 条稳定倾向（最多 6 条、会淡出）；只用于对话与主动消息的语气，不改核心人设' },
  { group: 'persona', key: 'agency.idleThinkEnabled', label: '发呆时真的想事情（调主模型）', type: 'boolean', default: true, write: 'user', note: '闲着时随机翻出几段记忆，让主模型写一句此刻的想法并记下来（半衰期 3 天），后续聊天/主动消息会用到。模型不在线就只显示「发呆」，不编造' },
  { group: 'persona', key: 'agency.idleThinkMinGapMin', label: '两次发呆思考最短间隔（分钟）', type: 'number', default: 20, min: 5, max: 720, write: 'user' },
  { group: 'persona', key: 'agency.idleThinkDailyMax', label: '每天最多发呆思考几次', type: 'number', default: 30, min: 1, max: 500, write: 'user' },
  { group: 'persona', key: 'persona.identity', label: '身份/角色', type: 'string', default: '', write: 'owner' },
  { group: 'persona', key: 'persona.avatarImage', label: '形象参考图（上传后凡是画她自己都用这张）', type: 'string', default: '', write: 'owner', note: '在设置→人格 页上传；留空则按「她长什么样」的文字设定自由生成（不锁脸）。上传后图与视频里的「她」会尽量贴着这张图' },
  { group: 'persona', key: 'persona.avatarStrict', label: '画她自己时强制用参考图', type: 'boolean', default: true, write: 'user', note: '开着：任何涉及她本人形象的图/视频都把参考图送进工作流；关掉：只靠文字描述（不推荐，容易画歪）' },
  { group: 'persona', key: 'persona.avatars', label: '每个人格的形象参考图（presetId → 图片路径）', type: 'json', default: {}, write: 'owner', note: '在「人格核心」页每个人格卡片上直接上传；切人格自动用对应那张' },
  { group: 'persona', key: 'persona.adaptiveDecay', label: '非核心性格缓慢淡化', type: 'boolean', default: true, write: 'user', note: '每天把 Adaptive 维度向 0.5 基线回漂一点；核心 Kernel 不变' },
  { group: 'persona', key: 'persona.birthday', label: '她的生日', type: 'string', default: '', write: 'owner', note: '支持 2026-03-08 或 03-08 两种写法；留空＝这个数据目录「第一次运行」那天（人格落地的那天，记在 runtime/first-run.json）。生日/节日她不一定发东西，但会知道今天是什么日子' },
  { group: 'persona', key: 'persona.festivalChance', label: '节日/生日当天她发东西的概率', type: 'number', default: 0.6, min: 0, max: 1, write: 'user', note: '0.6＝六成概率当天会发一条（图/视频/唱歌），四成只过日子不发；设 0 就永远不过节，设 1 就见节必发' },
  { group: 'persona', key: 'persona.adaptiveDecayRate', label: '淡化速率（每天比例）', type: 'number', default: 0.01, min: 0.001, max: 0.05, write: 'user', note: '0.01 ≈ 每天向基线靠近 1%；越小声越像人慢慢变' },
  { group: 'persona', key: 'persona.addressMinStreakDays', label: '专属称呼：最少连续聊天天数', type: 'number', default: 3, min: 2, max: 30, write: 'user', note: '只有连续这么多天都聊过（断一天重新算）的熟人才会给专属称呼；陌生人永远不会生成' },
  { group: 'persona', key: 'persona.addressMinTurns', label: '专属称呼：最少互动轮数', type: 'number', default: 12, min: 6, max: 200, write: 'user' },
  { group: 'persona', key: 'persona.relationshipAuto', label: '让主模型自己判断关系发展', type: 'boolean', default: true, write: 'user', note: '真实互动后每 6 小时最多判定一次；一次最多升/降一级，不能靠单次表白或礼物跳级' },
  { group: 'persona', key: 'persona.addressAuto', label: '满足条件自动启用专属称呼', type: 'boolean', default: true, write: 'user', note: '关掉则只提议、等待审批（人物卡 addressState=pending）' },
  { group: 'persona', key: 'persona.bindings', label: '人格绑定（Provider/记忆绑定，JSON）', type: 'json', default: {}, write: 'owner', note: '{ "任意人格ID": { "providerId": "p-local", "memoryBind": false } }；控制台人格页可视化编辑' },
  { group: 'persona', key: 'persona.offlineNotice', label: '模型连不上时她对你说的话', type: 'string', default: '我现在连不上大脑（模型），正在恢复，稍等。', write: 'owner', note: '同一故障窗口 10 分钟内只发一次，之后不重复刷屏；随时可改' },
  { group: 'persona', key: 'persona.echoGuard', label: '禁止她复述你的原话（自动重写）', type: 'boolean', default: true, write: 'user', note: '开着：回复里出现你原句连续 12 个字就自动重写一次；关掉则只靠提示词约束' },
  // 2026-11-26：10 分钟太快——任何波动半小时内就回到基线，几天不理她情绪也看不出变化。
  // 情绪本来就该有惯性：一次委屈至少留半天，被接住才慢慢化开。
  { group: 'persona', key: 'emotion.fastHalfLifeMin', label: '快情绪半衰期（分钟）', type: 'number', default: 90, min: 1, max: 240, write: 'user', note: '越大情绪越有惯性；90 = 一次心情能留大半天' },
  { group: 'persona', key: 'emotion.moodHalfLifeH', label: '慢心境半衰期（小时）', type: 'number', default: 4.2, min: 0.5, max: 48, write: 'user' },
  { group: 'persona', key: 'emotion.baseline.p', label: 'P 基线', type: 'number', default: 0.1, min: -1, max: 1, write: 'user' },
  { group: 'persona', key: 'emotion.baseline.a', label: 'A 基线', type: 'number', default: 0, min: -1, max: 1, write: 'user' },
  { group: 'persona', key: 'emotion.baseline.d', label: 'D 基线', type: 'number', default: 0, min: -1, max: 1, write: 'user' },
  { group: 'persona', key: 'drive.tickMin', label: '驱力 tick（分钟）', type: 'number', default: 15, write: 'readonly', note: '写死：改它等于静默改所有速率语义' },

  // 记忆
  { group: 'memory', key: 'memory.foldWatermark', label: '折叠水位', type: 'number', default: 0.72, min: 0.4, max: 0.95, write: 'user' },
  { group: 'memory', key: 'memory.retainTurns', label: '常驻最近轮数 M', type: 'number', default: 12, min: 4, max: 40, write: 'user' },
  { group: 'memory', key: 'memory.forgetEnabled', label: '启用长期遗忘', type: 'boolean', default: true, write: 'user', note: '旧的低权重记忆先压缩成浓缩片段，陌生人长期不联系后可彻底从索引消失；原始存档 L0 仍保留' },
  { group: 'memory', key: 'memory.coldAfterDays', label: '多少天后退出检索（休眠，天）', type: 'number', default: 90, min: 7, max: 3650, write: 'user', note: '休眠=还查得到但不再主动想起；群聊默认 30 天、陌生人最多 21 天。退出检索后仍会在库里，等「忘干净期」到了才彻底删' },
  { group: 'memory', key: 'memory.forgetAfterDays', label: '退出检索后多久彻底忘记（天，0=当轮就删）', type: 'number', default: 0, min: 0, max: 3650, write: 'user', note: '退出检索=进入休眠；到点后删除索引行，记忆本身忘掉，原文仍在 archive/memory-original 冷备。主人、关系、承诺、核心记忆永不删' },
  { group: 'memory', key: 'memory.forgetPerSweep', label: '每轮清扫最多彻底忘掉几条', type: 'number', default: 200, min: 20, max: 2000, write: 'user', note: '一次删太多不像人；分多轮慢慢忘，也避免 SQLite 大事务卡顿' },

  { group: 'memory', key: 'memory.compressAfterDays', label: '多少天后开始压缩（天）', type: 'number', default: 7, min: 7, max: 3650, write: 'user', note: '最短 7 天。到天数、或热度低于下一项阈值，就把原文压成片段；权重越低压得越短，之后权重再掉会继续加深（渐进变淡）。原文由不衰减的备份库保留' },
  { group: 'voice', key: 'voice.allowSapiNarration', label: '允许视频旁白用 Windows 机械音兜底', type: 'boolean', default: false, write: 'user', note: '关着=宁可不配旁白也不用 SAPI 机器腔；开=兜底能出声但很机械' },
  { group: 'memory', key: 'memory.watchDecayFactor', label: '刷视频类记忆最低加速倍率', type: 'number', default: 6, min: 1, max: 60, write: 'user', note: '刷到的视频基础半衰期只有 1.5 天（普通记忆 45 天），再乘这个最低倍率做压缩判断；被视频触动很大/情绪强的会自动慢下来' },
  { group: 'memory', key: 'memory.compressPerSweep', label: '每轮清扫最多压缩几条', type: 'number', default: 150, min: 20, max: 2000, write: 'user', note: '防止一次把几百条同时压掉（尤其是第一次按真实半衰期重算时）；分多轮慢慢淡出，更像人的遗忘' },
  { group: 'memory', key: 'memory.compressBelowWeight', label: '热度低于多少就压缩', type: 'number', default: 0.35, min: 0.05, max: 2, write: 'user', note: '可见权重（含指数衰减/热度/强化）低于此值就压缩；核心记忆、高唤醒记忆、被反复召回的不会被压' },  { group: 'memory', key: 'memory.foldBatchTurns', label: '折叠批量 N', type: 'number', default: 20, min: 4, max: 60, write: 'user' },
  { group: 'memory', key: 'memory.g0MinScore', label: 'G1 绝对分下限', type: 'number', default: 0.35, min: 0, max: 1, write: 'user' },
  { group: 'memory', key: 'memory.g1MinMargin', label: 'G1 margin 下限', type: 'number', default: 0.1, min: 0, max: 1, write: 'user' },
  { group: 'memory', key: 'memory.confHigh', label: '置信·高', type: 'number', default: 0.8, min: 0.5, max: 1, write: 'user' },
  { group: 'memory', key: 'memory.confMid', label: '置信·中', type: 'number', default: 0.55, min: 0.3, max: 0.9, write: 'user' },
  { group: 'memory', key: 'memory.wBaseOwner', label: 'w_base 主用户', type: 'number', default: 4, min: 1, max: 10, write: 'user' },
  { group: 'memory', key: 'memory.wBaseOther', label: 'w_base 其他来源', type: 'number', default: 1.5, min: 0.5, max: 4, write: 'user' },
  { group: 'memory', key: 'memory.flashArousal', label: 'flash 唤醒阈值', type: 'number', default: 0.65, min: 0.3, max: 1, write: 'user' },
  { group: 'memory', key: 'memory.embedding.weight', label: '语义分权重', type: 'number', default: 0.55, min: 0, max: 1, write: 'user', note: '只做加权重排，不替代作用域/隐私/可见性硬过滤；0 = 只用关键词' },
  { group: 'memory', key: 'memory.injectCount', label: '每轮注入条数上限（0 = 不限）', type: 'number', default: 0, min: 0, max: 20, write: 'user', note: '默认不限：检索到多少条相关旧事就带多少条。上下文吃紧、回复变慢或想更聚焦时再收紧（如 6–12）。上限 20：2026-11-29 进化把这里顶到 150 造成上下文膨胀，硬性收口' },
  { group: 'memory', key: 'memory.recallPool', label: '召回候选池上限（0 = 不限）', type: 'number', default: 0, min: 0, max: 1000, write: 'user', note: '进重排前先混合召回多少条候选：0 = 全量候选，只受作用域/隐私过滤' },
  { group: 'memory', key: 'memory.recallAlways', label: '创建者每轮都检索记忆', type: 'boolean', default: true, write: 'user', note: '开着：跟创建者聊天时不再等关键词命中，每轮都做一次轻量检索（闲聊也会带出相关旧事）；关掉只在明确追问时检索' },
  { group: 'memory', key: 'memory.embedding.enabled', label: '语义检索（embedding）', type: 'boolean', default: true, write: 'user', note: '默认开：端点可用时走向量语义召回（最快最准）。别人的机器没装向量模型时端点会失败，自动由主模型兼任语义召回（慢几秒但不丢能力）；想强制只用关键词就把这个关掉，同时把下一项也关掉' },
  { group: 'memory', key: 'memory.embedding.baseUrl', label: 'Embedding 端点', type: 'string', default: 'http://127.0.0.1:1234/v1', write: 'user', note: 'OpenAI 兼容 /v1/embeddings' },
  { group: 'memory', key: 'memory.embedding.model', label: 'Embedding 模型', type: 'string', default: 'text-embedding-nomic-embed-text-v1.5', write: 'user' },
  { group: 'memory', key: 'memory.embedding.llmFallback', label: '无向量模型时用主模型做语义召回', type: 'boolean', default: true, write: 'user', note: '别人机器上往往没有向量模型。开着：向量不可用时由主模型从全库里挑语义相关的旧事，慢 1–3 秒但能力不打折；关掉则只走关键词召回' },
  { group: 'memory', key: 'memory.embedding.llmFallbackTopN', label: '主模型语义召回候选数', type: 'number', default: 12, min: 6, max: 60, write: 'user', note: '每次先按字面重叠/时间粗筛出这么多条再交给主模型判断；越大越准也越慢（24 条约 18 秒，12 条约 6–9 秒）' },
  { group: 'memory', key: 'memory.embedding.apiKey', label: 'Embedding API Key（可选）', type: 'secret', default: '', write: 'owner' },
  { group: 'memory', key: 'retrieval.rerank.enabled', label: '检索重排（模型）', type: 'boolean', default: true, write: 'user', note: '混合召回 Top-50 → 重排取 Top-5；不可用自动降级 RRF' },
  { group: 'memory', key: 'retrieval.rerank.model', label: '重排模型', type: 'string', default: '', write: 'user', note: '留空=用主模型；思考型主模型会被推理吃光额度，建议填一个非思考模型' },
  { group: 'memory', key: 'retrieval.rerank.baseUrl', label: '重排模型 baseUrl', type: 'string', default: '', write: 'user', note: '留空=同主模型端点' },
  { group: 'memory', key: 'retrieval.rerank.apiKey', label: '重排模型 apiKey', type: 'secret', default: '', write: 'user' },
  { group: 'memory', key: 'retrieval.rerank.maxTokens', label: '重排输出额度', type: 'number', default: 64, min: 16, max: 2048, write: 'user', note: '非思考模型 64 够用；思考型给到 2048 也可能被推理吃光' },
  { group: 'memory', key: 'retrieval.rerank.timeoutMs', label: '重排超时（ms）', type: 'number', default: 8000, min: 3000, max: 180000, write: 'user', note: '实际调用另加 1.5s 硬超时（最长 16.5s），超时直接 RRF 降级并熔断 10 分钟' },
  { group: 'memory', key: 'memory.dedup.enabled', label: '写入去重', type: 'boolean', default: true, write: 'user', note: '同义说法合并成一条，节点只加证据不新增' },
  { group: 'memory', key: 'memory.dedup.canonModel', label: '规范键模型', type: 'string', default: '', write: 'user', note: '留空=用重排模型；都没有则用确定性兜底' },
  { group: 'memory', key: 'memory.hibernateGroupDays', label: '群休眠清理（天）', type: 'number', default: 30, min: 1, max: 365, write: 'user' },
  { group: 'memory', key: 'memory.hibernatePrivateDays', label: '私聊休眠清理（天）', type: 'number', default: 60, min: 1, max: 365, write: 'user' },

  // 隐私闸
  { group: 'privacy', key: 'privacy.piiModelEnabled', label: 'PII 模型层', type: 'boolean', default: false, write: 'user', note: '可选；低置信直接放行，不做疑似记录' },
  { group: 'privacy', key: 'privacy.blockNotice', label: '拦截提示方式', type: 'select', default: 'explicit', options: [{ value: 'explicit', label: '明示' }, { value: 'silent', label: '静默' }], write: 'user' },
  { group: 'privacy', key: 'privacy.scopeAuthz', label: '非本人追问鉴权', type: 'boolean', default: true, write: 'readonly', note: 'M13：只读状态位；拦截逻辑硬编码在 retrieval.asksOwnerPrivate，不可关闭' },
  { group: 'privacy', key: 'privacy.nightReview', label: '夜间隐私复核', type: 'boolean', default: true, write: 'user', note: '巩固第三阶段重扫最近 200 条归档，统计需要打码的条目' },
  { group: 'privacy', key: 'privacy.ruleVersion', label: '规则版本', type: 'string', default: 'gate-1.0.0', write: 'readonly' },

  // 主动与表达（三层开关矩阵，全部默认关）
  { group: 'memory', key: 'archive.hotDays', label: 'L0 热区天数', type: 'number', default: 90, min: 30, max: 3650, write: 'user', note: '超过这个天数的归档分片移到 archive/cold/（只移动不删除）' },
  { group: 'proactive', key: 'proactive.app.platform3', label: '应用总闸·平台3', type: 'boolean', default: false, write: 'owner' },
  { group: 'proactive', key: 'proactive.app.platform4', label: '应用总闸·平台4', type: 'boolean', default: false, write: 'owner' },
  { group: 'proactive', key: 'proactive.app.platform1', label: '应用总闸·平台1', type: 'boolean', default: false, write: 'owner' },
  { group: 'proactive', key: 'proactive.app.platform2', label: '应用总闸·平台2', type: 'boolean', default: false, write: 'owner', note: '默认关：平台2只做「收」，不主动私信、不分享视频。要让她往 平台2主动说话才打开（平台2是否可发仍受「连接→平台2启用」总开关约束，两个都开才发）。' },
  { group: 'proactive', key: 'proactive.platform1WatchProb', label: '刷视频时抽中平台1的概率（其余抽 平台2）', type: 'number', default: 0.8, min: 0, max: 1, step: 0.05, write: 'user', note: '这是设计好的平台抽取概率，不是失败回退：0.8 = 80% 抽平台1、20% 抽 平台2；1 = 只抽平台1；0 = 只抽 平台2。平台1抽中后如果真失败，会如实失败，不再强制改刷 平台2。' },
  { group: 'proactive', key: 'proactive.type.dm', label: '行为·主动私信', type: 'boolean', default: true, write: 'owner' },
  { group: 'proactive', key: 'proactive.type.groupSpeak', label: '行为·主动群发言', type: 'boolean', default: false, write: 'owner' },
  { group: 'proactive', key: 'proactive.type.mentionReply', label: '行为·被@回复', type: 'boolean', default: true, write: 'owner', note: '被动回复；仍受重复去重约束' },
  { group: 'proactive', key: 'proactive.type.comment', label: '行为·评论他人', type: 'boolean', default: false, write: 'owner' },
  { group: 'proactive', key: 'proactive.scoreThreshold', label: '评分阈值', type: 'number', default: 0.5, write: 'owner' },
  { group: 'proactive', key: 'proactive.mode', label: '发送模式', type: 'select', default: 'act_within_envelope', options: [{ value: 'propose_only', label: '只提议，用户点发' }, { value: 'act_within_envelope', label: '在范围内自动发' }], write: 'owner', note: 'propose_only = 自动链路只排队提议、一个字都不发；此前这个开关只写进日志、不拦发送（已修）' },
  { group: 'proactive', key: 'proactive.auto', label: '自动主动（自己发）', type: 'boolean', default: true, write: 'owner', note: '打开后按评分自己决定发不发，不再等你点；仍需三层开关全开' },
  { group: 'proactive', key: 'proactive.intervalMin', label: '主动检查间隔（分钟）', type: 'number', default: 20, min: 1, max: 240, write: 'user' },
  { group: 'proactive', key: 'proactive.creatorShare', label: '主动对象分配：创建者占比', type: 'number', default: 0.7, min: 0, max: 1, write: 'user' },
  { group: 'proactive', key: 'proactive.revalidateWindowMin', label: '重评窗口(分钟)', type: 'number', default: 15, write: 'owner' },
  { group: 'proactive', key: 'proactive.downgradeAfterNoReply', label: '无回应降频阈值', type: 'number', default: 3, write: 'owner' },
  { group: 'proactive', key: 'proactive.downgradeFactor', label: '降频系数', type: 'number', default: 0.5, write: 'owner' },
  { group: 'proactive', key: 'proactive.quietHours', label: '静默时段（只禁主动私聊/群聊）', type: 'string', default: '22:00-06:00', write: 'user', note: '这段时间不主动找人说话（私聊/群里点人）；但允许自己刷 平台2/平台1、整理记忆、发动态——全天候都在动，只是夜里不打扰人' },
  { group: 'proactive', key: 'proactive.dailyCap', label: '主动私聊每日上限', type: 'number', default: 4, min: 0, max: 20, write: 'user', note: '只管主动私聊；刷视频、视频评论、回复评论各有独立上限，不占用这个次数。设为 0 = 暂停主动私聊。达到上限后当天不再主动发私聊，面板数字同步。' },
  { group: 'proactive', key: 'proactive.watchDailyCap', label: '每天最多刷多少条视频', type: 'number', default: 50, min: 0, max: 200, write: 'user', note: '刷视频独立上限，不占私聊次数；0 = 不刷' },
  { group: 'proactive', key: 'proactive.watchSessionMax', label: '一次最多连刷几条', type: 'number', default: 20, min: 1, max: 50, write: 'user', note: '具体刷 1 条还是很多条由主模型结合人格/心情决定，这是硬上限' },
  { group: 'proactive', key: 'proactive.impulseThreshold', label: '主动冲动阈值', type: 'number', default: 0.35, min: 0, max: 1, write: 'user', note: '由 社交驱力 + 距上次互动时长 + 情绪唤醒 - 疲劳 计算；低于阈值不发' },
  { group: 'proactive', key: 'proactive.dailyGuarantee', label: '每日保底主动', type: 'boolean', default: true, write: 'user', note: '14:00–22:00 若今天还没主动过，至少触发一次（仍受静默/断点锁/日上限约束）' },
  { group: 'proactive', key: 'proactive.freshMemoryDays', label: '主动开场只认最近几天的新记忆', type: 'number', default: 3, min: 1, max: 14, write: 'user' },
  { group: 'proactive', key: 'proactive.stickerProbMin', label: '表情包概率下限', type: 'number', default: 0.25, min: 0, max: 1, write: 'user' },
  { group: 'proactive', key: 'proactive.stickerProbMax', label: '表情包概率上限', type: 'number', default: 0.35, min: 0, max: 1, write: 'user' },
  { group: 'proactive', key: 'proactive.videoShareDailyCap', label: '每天最多主动分享视频', type: 'number', default: 1, min: 0, max: 10, write: 'user', note: '真实上限：当天成功分享视频达到这个数就不再分享，改走文字' },
  { group: 'proactive', key: 'proactive.dmShareProb', label: '私信里有话可聊时也分享视频的概率', type: 'number', default: 0.35, min: 0, max: 1, write: 'user', note: '以前只有「没新记忆」才分享视频，有话说就永远只打字，私信里就再看不到她分享视频了。0.35＝大约每三次私信聊到一次会顺带分享一个她真看过的视频，并说一句自己今天在干嘛；仍受「每天最多主动分享视频」限制' },
  { group: 'proactive', key: 'proactive.relayShareProb', label: '带话分享概率', type: 'number', default: 0.5, min: 0, max: 1, step: 0.05, write: 'user', note: '有人托她带话时，这个概率会真的告诉创建者；没掷中就只记录，2 小时后再掷' },
  { group: 'proactive', key: 'proactive.stickerCap', label: '素材库上限', type: 'number', default: 500, min: 100, max: 2000, write: 'user' },

  // 时间性（昼夜节律 + 回复门）：让她有作息、会睡、会慢、会短
  { group: 'persona', key: 'circadian.enabled', label: '启用昼夜节律', type: 'boolean', default: true, write: 'user', note: '关掉 = 24 小时等功率（旧行为）。打开后夜里更容易困、清晨更迟钝、深夜被叫醒会迷糊' },
  { group: 'persona', key: 'circadian.sleepStart', label: '作息入睡时间', type: 'string', default: '00:30', write: 'user', note: 'HH:MM；与 sleepEnd 一起构成「作息睡眠窗」，窗内且有点累就会睡' },
  { group: 'persona', key: 'circadian.sleepEnd', label: '作息起床时间', type: 'string', default: '07:30', write: 'user' },
  { group: 'persona', key: 'circadian.sleepRest', label: '睡眠窗内多困才睡', type: 'number', default: 0.4, min: 0, max: 1, write: 'user', note: '休息驱力达到这个值 + 在睡眠窗内 → 入睡（越低越容易睡）' },
  { group: 'persona', key: 'circadian.deepSleepRest', label: '深夜多困才睡', type: 'number', default: 0.32, min: 0, max: 1, write: 'user' },
  { group: 'persona', key: 'presence.enabled', label: '启用状态化回复（会慢/会短/会被吵醒）', type: 'boolean', default: true, write: 'user', note: '关掉 = 任何状态都立刻完整回复（旧行为）' },
  { group: 'persona', key: 'presence.wakeDelaySec', label: '睡着时被叫醒的延迟（秒）', type: 'number', default: 40, min: 0, max: 600, write: 'user', note: '真实等待上限 90 秒；群聊按 1/3 并封顶 15 秒，避免整群等她' },
  { group: 'persona', key: 'presence.sulkDelaySec', label: '赌气/不舒服时的延迟（秒）', type: 'number', default: 12, min: 0, max: 600, write: 'user' },
  { group: 'persona', key: 'presence.drowsyDelaySec', label: '困倦时的延迟（秒）', type: 'number', default: 4, min: 0, max: 120, write: 'user' },
  { group: 'persona', key: 'presence.sleepReplyMaxChars', label: '被吵醒时回复字数上限', type: 'number', default: 40, min: 8, max: 400, write: 'user' },
  { group: 'persona', key: 'presence.sulkReplyMaxChars', label: '赌气时回复字数上限', type: 'number', default: 60, min: 8, max: 400, write: 'user' },
  { group: 'persona', key: 'presence.drowsyReplyMaxChars', label: '困倦时回复字数上限', type: 'number', default: 90, min: 8, max: 400, write: 'user' },
  { group: 'persona', key: 'mood.grudgeHours', label: '被冒犯后的情绪长尾（小时）', type: 'number', default: 6, min: 0.5, max: 48, write: 'user', note: '被骂之后这段时间里回得更慢、更短、更冷；期间被好好说话会缩短到 10 分钟' },

  // 表情包语义匹配（P4）：先判回复情绪 → 再从同情绪素材里挑；人设偏好加权；纯表情回复概率
  { group: 'proactive', key: 'sticker.autoReplyProb', label: '对方发表情时回一张的概率', type: 'number', default: 0.6, min: 0, max: 1, write: 'user', note: '对方发来表情包/表情时，按情绪标签从本地库挑一张应景的回过去（文字回复照常保留，不会被顶掉）；纯表情（没有附带文字）无论此值多少都会回一张，0 只表示“表情+文字”时不额外回图' },
  { group: 'proactive', key: 'sticker.emojiOnlyProb', label: '纯表情回复概率', type: 'number', default: 0.15, min: 0, max: 1, write: 'user', note: '对方只发了寒暄/笑声（在吗 / 哈哈哈 / 嗯 / 早）时，只发一张表情、不带文字的概率；仅私聊默认开，群聊与评论区沿用「行为·主动群发言 / 行为·评论他人」两个场景开关' },
  { group: 'proactive', key: 'sticker.personaBoost', label: '人设偏好加权', type: 'number', default: 2, min: 0, max: 10, write: 'user', note: '素材标签命中当前人格 stickerPreference（例如 fish/food/lazy 或 polite/tea/classical，在人格编辑器里填）时加的权重；越高越偏向人设专属表情，但仍低于情绪命中的权重' },
  { group: 'proactive', key: 'sticker.requireEmotionMatch', label: '情绪强匹配', type: 'boolean', default: true, write: 'user', note: '打开 = 回复情绪和素材情绪标签不一致就不发（文字「无语」绝不发「开心」图）。老素材没有情绪标签时按中性兜底参与匹配（降权，不会变成永远不发）' },
  { group: 'proactive', key: 'sticker.search.enabled', label: '本地没有时在线搜表情', type: 'boolean', default: false, write: 'user', note: '要图/要表情时先查本地库，本地没有才走在线搜索；搜不到会明说，绝不编造' },
  { group: 'proactive', key: 'sticker.search.provider', label: '表情搜索源', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动（先自定义，再 Bing 图片）' }, { value: 'bing', label: 'Bing 图片搜索（免 key）' }, { value: 'tenor', label: 'Tenor（需 API key）' }, { value: 'giphy', label: 'Giphy（需 API key）' }, { value: 'custom', label: '自定义接口（地址可带 {q}）' }], write: 'user', note: '搜索源地址不写死；自定义源响应兼容 {data:[{url,title}]}、Tenor、Giphy 三种形状' },
  { group: 'proactive', key: 'sticker.search.url', label: '自定义搜索地址', type: 'string', default: '', write: 'user', note: '例：https://example.com/gif/search?q={q}；留空则跳过自定义源' },
  { group: 'proactive', key: 'sticker.search.apiKey', label: '搜索源 API Key', type: 'string', default: '', write: 'user', note: 'Tenor/Giphy 或自建接口需要时填；只存本机' },
  { group: 'proactive', key: 'sticker.search.maxPerDay', label: '在线搜表情每日上限', type: 'number', default: 20, min: 1, max: 200, write: 'user', note: '防止搜索源限流/被滥用' },
  { group: 'proactive', key: 'sticker.search.timeoutMs', label: '搜索超时（毫秒）', type: 'number', default: 8000, min: 1000, max: 30000, write: 'user' },

  // 主动加好友（默认关；白名单制：只加名单内且有互动历史的人）
  {
    group: 'proactive',
    key: 'friend.autoAdd',
    label: '主动加好友',
    type: 'boolean',
    default: false,
    write: 'owner',
    note: '有平台风控风险，建议小号测试。默认关闭；打开后也只加白名单里、且有过互动历史的人',
  },
  { group: 'proactive', key: 'friend.dailyCap', label: '加好友每日上限', type: 'number', default: 2, min: 1, max: 2, write: 'user', note: '每天最多生成几条好友提议；上限写死 2，防批量加人' },
  { group: 'proactive', key: 'friend.cooldownDays', label: '同一人冷却（天）', type: 'number', default: 7, min: 0, max: 90, write: 'user', note: '同一个人上次提议/添加后，这么多天内不再提议' },
  { group: 'proactive', key: 'friend.rejectLimit', label: '连续被拒上限', type: 'number', default: 3, min: 1, max: 10, write: 'user', note: '同一个人连续被拒达到这个次数，自动关闭「主动加好友」并记审计' },
  { group: 'proactive', key: 'friend.minGroupRounds', label: '最少互动轮数', type: 'number', default: 5, min: 1, max: 100, write: 'user', note: '身份卡互动轮数达到它才允许提议加好友（或白名单条目里有创建者提及）' },

  // 连接（可选适配器，不装核心可用）
  { group: 'connections', key: 'conn.platform3bridge.dir', label: '平台3桥 安装目录', type: 'string', default: '', write: 'user', help: '只需填一次，插件会用它自动启动并读 token' },
  { group: 'connections', key: 'conn.platform3.port', label: '平台3桥 反连端口', type: 'number', default: 8643, write: 'user', note: '平台3桥 的 WebSocket 客户端指到 ws://127.0.0.1:这个端口' },
  { group: 'connections', key: 'conn.onboardingDone', label: '首次配置已完成（不再弹引导）', type: 'boolean', default: false, write: 'owner', note: '控制台首次引导填完/跳过后自动置 true；想再看一遍就把它改成 false，刷新页面即可' },
  { group: 'connections', key: 'comfy.swapLockMaxMin', label: '借出主模型的锁最长保留（分钟）', type: 'number', default: 30, min: 5, max: 180, write: 'user', note: '出图/唱歌期间会把主模型让给 ComfyUI，并写一个锁防止被重新拉起。进程崩溃时锁会残留（主动社交会被静默挡住）；超过这个时间没释放就自动清理。' },
  { group: 'connections', key: 'conn.platform3.httpUrl', label: '平台3桥 HTTP 地址', type: 'string', default: 'http://127.0.0.1:3000', write: 'user', note: '发消息走这里（对接协议 HTTP API）' },
  { group: 'connections', key: 'conn.platform3.accessToken', label: '对接协议 accessToken', type: 'string', default: '', write: 'owner', note: '必须与 平台3桥 HTTP 推送的 Token 一致；首次启动自动生成随机值，可直接复制到 平台3桥' },
  { group: 'connections', key: 'conn.platform3.webuiToken', label: '平台3桥 WebUI Token', type: 'string', default: '', write: 'user' },
  { group: 'connections', key: 'conn.platform3.configured', label: '平台3桥 已配置', type: 'boolean', default: false, write: 'owner' },
  { group: 'connections', key: 'conn.platform3.enabled', label: '平台3 启用（总开关·防打扰）', type: 'boolean', default: false, write: 'owner', note: '默认关闭：平台3 走 平台3桥 第三方协议端，风险自负。开＝启用；关＝彻底静默（不发消息、不发告警、不主动找人；入站仍记录不外发）' },
  {
    group: 'connections',
    key: 'conn.platform3.protocol',
    label: '平台3 协议端',
    type: 'select',
    default: 'connector',
    options: [{ value: 'connector', label: '通用连接器（connectors/，由使用者自行提供）' }],
    write: 'owner',
    note: '社区版不含任何平台协议端实现；平台连接、发布都由 connectors/ 里的连接器完成，这里只保留开关与提示配置',
  },
  { group: 'connections', key: 'conn.platform3.selfId', label: '机器人 平台账号', type: 'string', default: '', write: 'readonly', note: '登录后自动从 平台3桥 读取' },
  { group: 'connections', key: 'platform3.groupSpeakThreshold', label: '群聊主动接话阈值', type: 'number', default: 0.55, min: 0, max: 1, write: 'user', note: '评分 = 相关性×活跃度×熟悉度×时间合适度，低于阈值不回' },
  { group: 'connections', key: 'platform3.groupSpeakProb', label: '群聊接话概率', type: 'number', default: 0.7, min: 0, max: 1, write: 'user', note: '判定「在找我/接我的话」且过阈值后，再按这个概率插嘴（克制，不是必回）' },
  { group: 'connections', key: 'platform3.groupDailyCap', label: '群聊主动接话每日上限', type: 'number', default: 5, min: 0, max: 30, write: 'user' },
  { group: 'connections', key: 'platform3.qzone.mode', label: '空间动态模式', type: 'select', default: 'propose_only', options: [{ value: 'propose_only', label: '只提议，用户点发' }, { value: 'auto', label: '自动发（每日1条）' }], write: 'owner' },
  { group: 'connections', key: 'conn.platform3.bridge', label: '平台3 桥接地址', type: 'string', default: '', write: 'owner', note: '例：http://127.0.0.1:3000（platform3bridge 等自建桥）；不填则只收不发' },
  { group: 'connections', key: 'conn.platform3.account', label: '平台3 账号标识', type: 'string', default: '', write: 'owner', note: '只存账号标识，不存密码' },
  { group: 'connections', key: 'conn.platform4.enabled', label: '平台4适配器', type: 'boolean', default: false, write: 'owner' },
  { group: 'connections', key: 'conn.platform4.bridge', label: '平台4桥接地址', type: 'string', default: '', write: 'owner' },
  { group: 'connections', key: 'conn.platform4.account', label: '平台4账号标识', type: 'string', default: '', write: 'owner' },
  { group: 'connections', key: 'conn.platform4.poll', label: '平台4消息入站轮询', type: 'boolean', default: true, write: 'owner', note: '桥不会主动推消息，靠轮询把别人发来的消息转成入站；关掉就只发不收' },
  { group: 'connections', key: 'conn.platform4.pollSeconds', label: '平台4轮询间隔（秒）', type: 'number', default: 10, min: 3, max: 120, write: 'owner' },
  { group: 'connections', key: 'conn.platform1.enabled', label: '平台1启用（总开关·防打扰）', type: 'boolean', default: true, write: 'owner', note: '停用＝彻底静默：不再发平台1消息/日常、不发平台1异常告警、不主动找人；入站仍记录不外发' },
  { group: 'connections', key: 'conn.platform1.bridge', label: '平台1桥接地址（发消息）', type: 'string', default: '', write: 'owner', note: '桥的 POST 地址；收到私信后把回复发给它' },
  { group: 'connections', key: 'conn.platform1.account', label: '平台1账号标识', type: 'string', default: '', write: 'owner' },
  { group: 'connections', key: 'conn.platform1.apiUrl', label: '平台1 本地接口', type: 'string', default: 'http://127.0.0.1:8787', write: 'user', note: '桌面程序的本地 API 根地址' },
  { group: 'connections', key: 'conn.platform1.exePath', label: '平台1 程序路径', type: 'string', default: '', write: 'user', note: 'exe 完整路径；填了卡片上的「启动」按钮才会用它' },
  { group: 'connections', key: 'conn.platform1.token', label: '平台1 Token', type: 'string', default: '', write: 'user' },
  {
    group: 'connections',
    key: 'conn.platform1.publishMode',
    label: '平台1发布方式',
    type: 'select',
    default: 'connector',
    options: [{ value: 'connector', label: '通用连接器（connectors/，由使用者自行提供）' }],
    write: 'owner',
    note: '社区版不含任何平台发布实现；发布统一经 connectors/ 里声明 publish 的连接器完成（见 docs/CONNECTORS.md）',
  },
  { group: 'connections', key: 'conn.platform1.webHeadless', label: '发布时无头运行浏览器', type: 'boolean', default: true, write: 'user', note: '开着发布就不会弹窗口（实测这个 profile 无头起 CDP 约 0.5 秒）；关掉会弹可见窗口，遇到人机验证时方便手动处理' },
  { group: 'connections', key: 'conn.platform1.skipDegradedPublish', label: '文案降级（模型掉线）时不硬发', type: 'boolean', default: true, write: 'user', note: '开着：这条文案如果因为模型没加载而退回规则拼贴（会出现 #《 这种断标签），就先不发、隔一会儿再试；关掉：照发（不建议，主页会很乱）' },
  { group: 'connections', key: 'conn.platform1.watchVisible', label: '刷平台1时打开可见窗口', type: 'boolean', default: false, write: 'user', note: '关着＝无头播放（照样打开视频页、照样计时和写观后感，但桌面上不弹窗、不抢鼠标）；开着才会弹出可见 Edge 窗口' },
  { group: 'connections', key: 'conn.platform1.watchSeconds', label: '视频页面停留秒数', type: 'number', default: 15, min: 5, max: 120, write: 'user' },
  { group: 'proactive', key: 'platform1.onlyMutualFollow', label: '只回复互关私聊（在线 API 默认开启）', type: 'boolean', default: false, write: 'user', note: '开启后仅互关/好友私聊回复；使用在线 API 时未显式关闭则按开启处理；本地模型默认关闭' },
  { group: 'proactive', key: 'platform1.strangerReplyEnabled', label: '允许回复未关注的陌生人私信', type: 'boolean', default: false, write: 'user', note: '默认关：只有关注/好友可回复；开启后陌生人私信也排队回复（仍受每日上限限制）' },
  { group: 'proactive', key: 'platform1.strangerReplyDailyMax', label: '陌生私信每天最多回复（0=无限）', type: 'number', default: 20, min: 0, max: 9999, write: 'user', note: '只限制陌生人私信回复；创建者/好友不受限' },
  { group: 'connections', key: 'conn.platform1.autoFollowBackDays', label: '聊满几天自动回关（0=永不回关）', type: 'number', default: 0, min: 0, max: 30, write: 'owner', note: '0=永远不回关；1=当天聊过就回关；2=需要连续两天都聊过才回关（断一天重新算）。每天每人最多回关一次，失败会记审计' },
  { group: 'connections', key: 'conn.platform1.commentVisible', label: '发评论时打开可见页面', type: 'boolean', default: true, write: 'user', note: '打开能看到她打开视频并提交评论；关闭则后台提交' },
  { group: 'connections', key: 'conn.platform1.allowHeadedFallback', label: '无头起不来时允许弹可见窗口', type: 'boolean', default: false, write: 'user', note: '关着：无头失败就如实报错、3 分钟后再试，不会突然弹窗口抢鼠标；开着：失败时第二次改用可见窗口（方便手动过验证）' },
  { group: 'connections', key: 'conn.platform1.closeOrphanOnBoot', label: '启动时关掉上次留下的可见平台1窗口', type: 'boolean', default: true, write: 'user', note: '空闲自动关窗只在本进程内有效；服务重启后上个进程的窗口会一直挂在桌面上、占着登录库。开着：启动时自动关掉这个可见窗口（不影响登录态）' },
  { group: 'connections', key: 'conn.platform1.autoMusic', label: '发图文/文字卡时自动配平台音乐（点「添加音乐」→ 挑一首 → 点「使用」）', type: 'boolean', default: true, write: 'user', note: '图文和文字卡本身没有声音，必须加音乐才不会静音。视频不走这里（视频自带音轨），见下一条' },
  { group: 'connections', key: 'conn.platform1.videoMusic', label: '发「没旁白」的视频时配平台音乐（默认开）', type: 'boolean', default: true, write: 'user', note: '2026-11-24 口径：她的旁白视频**绝不配音乐**（人声叠曲库两败俱伤），这条只管"没有旁白、只有画面"的视频——那种才去发布页点「添加音乐」挑一首。关掉则连这种也不配' },
  { group: 'connections', key: 'conn.platform1.aiDeclaration', label: '发布AI视频时自动加「内容由AI生成」作者声明', type: 'boolean', default: true, write: 'user', note: '发布页路径：高级设置 → 发文助手自主声明 → 内容由AI生成。默认开；开启后找不到声明入口会如实报错、这次不发，避免漏标。不想加可关' },
  { group: 'connections', key: 'conn.platform1.musicRequired', label: '图文没配上音乐就不发（宁可不发，也不发静音图文）', type: 'boolean', default: true, write: 'user', note: '主人口径：图文必须有配乐。配乐失败时这条先压着、等下次空闲再试；关掉则允许「没音乐也照发」并记 published_without_music' },
  { group: 'connections', key: 'conn.platform1.videoFallbackImage', label: '视频发失败时退回发图文（不推荐）', type: 'boolean', default: false, write: 'user', note: '默认关：视频没发出去就如实报失败。打开后视频失败会拿一张图顶上，你会以为视频发出去了，其实发的是图文' },
  { group: 'connections', key: 'conn.platform1.autoPublish', label: '允许自动发平台1（总开关，关掉就完全不发）', type: 'boolean', default: false, write: 'owner', note: '默认关闭：第一次装不要自动往你账号发东西。开＝允许自主发布；关＝只在控制台手动触发' },
  { group: 'connections', key: 'conn.platform1.localBgm', label: '上传前把本地 BGM 混进视频音轨（默认关：声音靠生成时的音效/对白，不再额外加音乐）', type: 'boolean', default: false, write: 'user', note: '平台1发布页「选择音乐」只写作品底部的音乐信息、不给音轨加声音（官方提示+真机都验证过）。关掉就不会有嗡嗡的混音；真要额外配乐再打开，音量见 dynamic.premixVolume' },
  { group: 'connections', key: 'conn.platform1.inboxPath', label: '私信拉取路径', type: 'string', default: '/messages', write: 'user', note: '契约：GET 返回 [{uid,name,text,msg_id}] 或 {messages:[...]}' },
  { group: 'connections', key: 'conn.platform1.poll', label: '自动拉取平台1私信', type: 'boolean', default: false, write: 'user' },
  { group: 'connections', key: 'conn.platform1.imDataDir', label: '平台1私信(IM) 数据目录', type: 'string', default: '', write: 'user', note: 'platform1-im 的 Session/二维码存这里；留空=memoryRoot/runtime/platform1-im' },
  { group: 'connections', key: 'conn.platform2.enabled', label: '平台2启用（总开关·防打扰）', type: 'boolean', default: true, write: 'owner', note: '停用＝彻底静默：不再发 平台2私信/评论/动态、不发 平台2异常告警、不主动找人；入站仍记录不外发' },
  { group: 'connections', key: 'conn.platform2.bridge', label: '平台2桥接地址（发消息）', type: 'string', default: '', write: 'owner', note: '留空时若有 平台2 cookie 则直接走官方私信接口' },
  { group: 'connections', key: 'conn.platform2.cookie', label: '平台2 Cookie', type: 'string', default: '', write: 'owner', note: '扫码登录后自动写入 runtime/platform2-cookie.txt' },
  { group: 'connections', key: 'conn.platform2.poll', label: '自动拉取平台2私信', type: 'boolean', default: true, write: 'user' },
  { group: 'connections', key: 'platform2.commentDailyCap', label: '平台2评论参考值（软性）', type: 'number', default: 3, min: 0, max: 20, write: 'user', note: '不再硬拦；propose_only 只生成草稿，你点发才真发' },
  { group: 'connections', key: 'platform3.visual.enabled', label: '平台3 视觉兜底（屏幕级操作）', type: 'boolean', default: false, write: 'owner', note: '默认关。开启后控制台 /api/platform3/visual/act 才能真的动键鼠（找窗口→点击→输入→回执截图）；协议通道正常时不需要它' },
  { group: 'connections', key: 'platform3.visual.maxClicksPerMinute', label: '平台3 视觉兜底每分钟最多点击', type: 'number', default: 3, min: 0, max: 20, write: 'user', note: '防止失控连点；设 0 = 只允许截图/读屏，不允许点击和输入' },
  { group: 'connections', key: 'platform1.bioAutoUpdate', label: '自动改平台1简介', type: 'boolean', default: true, write: 'owner', note: '开启后按当前人设自己写简介并用已登录的 Edge 改；**一天最多一次**（本地日期硬锁，跨进程不破），失败 6 小时内不重试' },
  { group: 'connections', key: 'platform1.commentDailyMin', label: '评论区每日下限', type: 'number', default: 1, min: 0, max: 20, write: 'user', note: '不硬性保底；具体发几条由人格/心情决定，只有上限是硬约束' },
  { group: 'connections', key: 'platform1.commentAuto', label: '开启视频自动评论（默认开启）', type: 'boolean', default: true, write: 'owner', note: '关闭时完全不去评论；开启后空闲会按人格选择视频并留下顶层评论' },
  { group: 'proactive', key: 'platform1.commentReplyAuto', label: '自动回复自己视频的新评论（含回复链）', type: 'boolean', default: true, write: 'owner', note: '开启后扫描最近 15 个作品，只回自上次查看后新出现的评论；所有视频共用「回复评论每日总上限」' },
  { group: 'connections', key: 'platform1.commentReplyMaxPerVideo', label: '（已停用）同一视频最多回复评论次数', type: 'number', default: 10, min: 1, max: 30, write: 'owner', note: '2026-12-03 起不再按单个视频限额；只保留这个设置项兼容旧配置，实际不参与限流。所有回复共用「回复评论每日总上限」。' },
  { group: 'connections', key: 'platform1.mentionReplyProb', label: '评论区被 @ 时的随机权重', type: 'number', default: 0.2, min: 0, max: 1, write: 'owner', note: '不再按概率丢弃 @ 评论；这个值只影响随机池里的权重：0=和其他评论同权，越大越容易先被抽到。' },
  { group: 'connections', key: 'platform1.autoHashtags', label: '平台1发布时让主模型写话题标签', type: 'boolean', default: true, write: 'user' },
  { group: 'connections', key: 'platform1.hashtagExtra', label: '平台1兜底话题标签（模型不可用时）', type: 'string', default: '', write: 'user', note: '主模型失败时才用；空格分隔，已有同名标签不会重复。留空 = 不加任何兜底标签' },
  { group: 'connections', key: 'platform1.commentDailyMax', label: '视频评论每日上限', type: 'number', default: 3, min: 1, max: 50, write: 'owner', note: '顶层视频评论独立上限，不占私聊次数；默认 3 条，降低触发风控验证的概率' },
  { group: 'connections', key: 'platform1.kinKeywords', label: '优先评论的同类关键词', type: 'string', default: '', write: 'user', note: '逗号分隔（如：角色名,作品名）。命中这些词（作者/标题/评论正文）的视频优先评论；不填则所有视频一视同仁。关键词只存本地设置，不写进代码' },
  { group: 'connections', key: 'platform1.commentCooldownMin', label: '视频评论冷却（分钟）', type: 'number', default: 60, min: 0, max: 240, write: 'user', note: '两次评论之间的最小间隔，默认 60 分钟（更像真人，验证更少）' },
  { group: 'connections', key: 'platform1.commentReplyDailyMax', label: '回复评论每日总上限（所有视频共用）', type: 'number', default: 50, min: 1, max: 50, write: 'owner', note: '自己视频的新评论、别人 @ 她、别人回复她之后再回复，全部共用这一个每日上限；不再按单个视频分配 5/3 条。改完「此刻」页的回复评论 x/上限会同步变化。' },
  { group: 'connections', key: 'platform1.commentReplyCooldownMin', label: '回复别人的回复冷却（分钟）', type: 'number', default: 0, min: 0, max: 60, write: 'user', note: '0 = 不强制冷却；每日上限仍独立生效' },
  { group: 'proactive', key: 'sticker.commentEmojiOnlyProb', label: '评论区纯表情概率', type: 'number', default: 0.4, min: 0, max: 1, write: 'user', note: '评论情绪与表情标签匹配时，只发一张表情、不配文字的基础概率；实际值还会被当前 PAD/人设加权' },
  { group: 'connections', key: 'conn.voice.asr', label: 'ASR 模型', type: 'string', default: '', write: 'user' },
  { group: 'connections', key: 'conn.voice.tts', label: 'TTS 模型', type: 'string', default: '', write: 'user' },

  // ComfyUI 外挂绘图（本体不打包，用户自己装；这里只管地址、开关、权限与超时）
  { group: 'connections', key: 'comfy.url', label: 'ComfyUI 地址', type: 'string', default: 'http://127.0.0.1:8188', write: 'user', note: '先在本机启动 ComfyUI；默认 8188，改端口就改这里' },
  { group: 'connections', key: 'comfy.dir', label: 'ComfyUI 安装位置（自动拉起用）', type: 'string', default: '', write: 'user', note: '只填目录即可。独立版填含 main.py 和 .venv\\Scripts\\python.exe 的那层；Windows 便携版填含 ComfyUI\\main.py 和 python_embeded\\python.exe 的便携包根目录（通常叫 ComfyUI_windows_portable）；桌面版填含 ComfyUI.exe 或 run_nvidia_gpu.bat 的目录。留空则自动搜索；ComfyUI 已手动启动时只填 comfy.url 也能用。' },
  { group: 'connections', key: 'comfy.enabled', label: 'ComfyUI 全局总闸', type: 'boolean', default: false, write: 'owner', note: '关掉 = 整个绘图/视频能力不可用（AI 会礼貌拒绝），也不会碰显存' },
  { group: 'connections', key: 'comfy.allowImage', label: '允许画图', type: 'boolean', default: true, write: 'owner', note: '总闸打开后，是否允许文生图/图生图' },
  { group: 'connections', key: 'comfy.allowVideo', label: '允许生成视频', type: 'boolean', default: false, write: 'owner', note: '视频极慢且吃显存，默认关' },
  // 外部生图后端：没有 ComfyUI 的电脑用它（Stable Diffusion WebUI / 任意 OpenAI 兼容生图）
  { group: 'connections', key: 'image.backend', label: '生图后端', type: 'select', options: [{ value: 'comfy', label: 'ComfyUI（默认）' }, { value: 'a1111', label: 'Stable Diffusion WebUI / Forge / SD.Next（需 --api）' }, { value: 'openai', label: 'OpenAI 兼容生图接口（images/generations）' }, { value: 'off', label: '关闭生图' }], default: 'comfy', write: 'owner', note: '没有 ComfyUI 的电脑选 a1111 或 openai，填下面的地址即可出图；视频仍只支持 ComfyUI' },
  { group: 'connections', key: 'image.endpoint', label: '外部生图地址', type: 'string', default: '', write: 'user', note: 'A1111 填 WebUI 根地址（如 http://127.0.0.1:7860，启动时要带 --api）；OpenAI 兼容填到 /v1（如 https://api.openai.com/v1 或中转站地址）' },
  { group: 'connections', key: 'image.model', label: '外部生图模型/检查点', type: 'string', default: '', write: 'user', note: 'A1111 填检查点文件名（如 sd_xl_base_1.0.safetensors，留空用 WebUI 当前模型）；OpenAI 兼容填模型名（如 dall-e-3、flux-schnell）' },
  { group: 'connections', key: 'image.apiKey', label: '外部生图 API Key', type: 'secret', default: '', write: 'owner', note: '只有需要鉴权的在线服务才填；本地 A1111 留空' },
  { group: 'connections', key: 'dynamic.musicUrls', label: '在线 BGM 源（每行/逗号分隔直链）', type: 'string', default: '', write: 'user', note: '发布视频前按 URL 流式混音，不落本地音频文件；URL 失败回退内置 BGM。请只用允许热链/CC0/已授权音频' },
  { group: 'connections', key: 'comfy.videoAudioMode', label: '生成视频的声音', type: 'select', default: 'tts', options: [{ value: 'silent', label: '静音（只留环境声，不配人声）' }, { value: 'speech', label: '让视频模型自己说一句（实测含糊，不推荐）' }, { value: 'tts', label: '画面 + 她自己的音色旁白（推荐，发音清楚）' }], write: 'user', note: '选 tts：视频照常生成，导出后把音轨整条换成她自己的正确音色（本机 GPT-SoVITS），旁白长度按画面时长自动裁，不会只说半句；原片的环境声/碰撞声会压到「视频原声保留音量」当底噪，不丢也不抢人声。选 silent：不配人声，**保留原片自己的声音**（物体碰撞/环境声都在），只有原片没有音轨时才补一条静音轨。speech 是让视频模型自己发中文，实测发音含糊、别人根本听不清，不建议' },
  { group: 'connections', key: 'comfy.videoVoiceProb', label: '视频配旁白的概率（tts 模式下）', type: 'number', default: 0.8, min: 0, max: 1, write: 'user', note: '不是每条视频都需要旁白：纯风景/氛围片有时更好，留原片自己的声音就行。0.8＝八成配她的旁白，两成不配；设 0 等于条条都不配旁白，设 1 条条都有。没配旁白时**保留原片原声**（只有原片根本没音轨才补静音轨），不会留下含糊人声被放大' },
  { group: 'connections', key: 'comfy.videoDailyCap', label: '每天最多发视频（含纯玩）', type: 'number', default: 1, min: 0, max: 5, write: 'user', note: '今天一共最多发几条视频（正式视频和纯玩小视频合计）；0 表示暂停视频。默认 1，防止发布过密。' },
  { group: 'connections', key: 'comfy.videoMinGapMin', label: '两条视频最短间隔（分钟）', type: 'number', default: 180, min: 60, max: 720, write: 'owner', note: '自动发视频的硬间隔，默认 180 分钟；即使当天额度还有，也不会刚发完又发一条。手动发不受影响。' },
  { group: 'connections', key: 'comfy.videoPermissionGraceMin', label: '刚开自动发布后缓冲（分钟）', type: 'number', default: 60, min: 0, max: 1440, write: 'owner', note: '刚打开自动发布/自主生成/视频开关时，先等这么久再允许自主发视频，避免权限一开就连发。0=不缓冲。' },
  { group: 'connections', key: 'comfy.playVideoDailyCap', label: '每天纯玩小视频上限（计入总数）', type: 'number', default: 1, min: 0, max: 2, write: 'user', note: '她想玩的时候生成一条小视频，单独计数；仍然占「每天最多发视频」总数，不能靠纯玩绕过总上限。0=关闭。' },
  { group: 'connections', key: 'comfy.videoDailyMin', label: '每天至少发视频（0=不保底）', type: 'number', default: 0, min: 0, max: 3, write: 'user', note: '0 = 不保底，完全看她自己想不想发（默认）。设 1–3 也只在她有表达意愿/模型判断适合视频时才补，不会到点硬发。' },
  { group: 'connections', key: 'comfy.videoAutoPublish', label: '视频做好后直接自动发', type: 'boolean', default: false, write: 'owner', note: '默认关：生成的视频只留在本机并把路径发给你，确认「发吧」才发布。这类画面的人脸质量还不稳，别让它自己乱发（2026-11-16 主人反馈过）' },
  { group: 'connections', key: 'comfy.imageAutoPublish', label: '图片做好后直接自动发', type: 'boolean', default: false, write: 'owner', note: '默认关：和图一样只留在本机、把路径发给你看过再发。开源后别人换人格时也不会一上来就往公开账号乱发' },
  { group: 'connections', key: 'comfy.videoBgm', label: '给视频铺本地 BGM', type: 'boolean', default: false, write: 'owner', note: '默认关。以前静音模式会随机挑一首本地音乐替换原声，听起来就是「嗡嗡的混音」；关掉后视频原声是什么就是什么' },
  { group: 'connections', key: 'comfy.videoAudioBoost', label: '导出时抬音量（响度归一）', type: 'boolean', default: false, write: 'owner', note: '默认关。ffmpeg loudnorm 会把底噪一起放大，容易变成电流声；只有确认原声太小才开' },
  { group: 'connections', key: 'comfy.personaLook', label: '她长什么样（画图/视频固定设定）', type: 'string', default: '', write: 'owner', note: '留空自动读取当前人格的 identity 描述。图与视频的提示词都会照抄这段，保证每张都是同一个人、同一套衣服；想更稳就同时在「人格」页上传形象参考图' },
  { group: 'connections', key: 'conn.platform1.windowIdleMin', label: '平台1浏览器空闲关闭（分钟）', type: 'number', default: 10, min: 2, max: 60, write: 'owner', note: '开着窗口等着复用，比每轮重开 Edge 稳得多；设小更省内存、但启停更频繁（小于 2 按 2 算）' },
  { group: 'connections', key: 'comfy.personaStyle', label: '画风', type: 'select', default: 'anime', options: [{ value: 'anime', label: '动漫插画（推荐，脸最稳）' }, { value: 'photo', label: '写实摄影' }], write: 'owner', note: '写实模式在低分辨率视频里脸容易崩；动漫插画配合角色卡最稳。参考图 ref-persona.png 应与这里的画风一致' },
  { group: 'connections', key: 'comfy.defaultNegative', label: '默认负面提示词', type: 'string', default: '', write: 'user', note: '留空用工作流内置的负面提示词；填了会覆盖它，用来压制常见画坏（多指、糊字、畸形）。注意 Qwen cfg=1 时负面不参与采样（实测与不填逐像素相同），只在 CFG>1 的工作流里有效' },
  { group: 'connections', key: 'comfy.videoLength', label: '视频帧数（24fps）', type: 'number', default: 121, min: 17, max: 241, write: 'user', note: '61 帧≈2.5 秒；越大越慢越吃显存。H3 工作流会按模型要求自动校正（最短 5 秒）' },
  { group: 'connections', key: 'comfy.videoWidth', label: '视频宽', type: 'number', default: 432, min: 256, max: 1280, write: 'user', note: 'H3 每帧解码吃内存：实测 432×768（≈0.33MP）×61 帧能过，512×896×121 帧会在解码阶段内存耗尽' },
  { group: 'connections', key: 'comfy.videoHeight', label: '视频高', type: 'number', default: 768, min: 256, max: 1280, write: 'user', note: '432×768 是竖屏 9:16，最适合发平台1；宽高一起决定 H3 的采样分辨率' },
  { group: 'connections', key: 'comfy.videoShots', label: '一条视频拆几镜（小剧情）', type: 'number', default: 2, min: 1, max: 6, write: 'user', note: '1=单镜；2–3=每个镜头单独生成再拼成一条，总时长 6–9 秒；4–6=更长的小剧情（最长约 15 秒），生成更久。单镜拉长会在解码阶段内存耗尽，所以想要长视频优先拆镜' },
  { group: 'connections', key: 'comfy.videoShotLength', label: '每个镜头的帧数（拆镜时生效）', type: 'number', default: 61, min: 17, max: 73, write: 'user', note: '61 帧≈2.5 秒。拆镜时每镜单独解码，所以可以比单镜小；上限 73 帧（≈3 秒）是这台机器解码的安全线' },
  { group: 'connections', key: 'platform1.publishChance', label: '自主发布概率（%）', type: 'number', default: 100, min: 0, max: 100, write: 'user', note: '100=有想法就发；50=一半机会；0=不自动发（等同关闭自动发布）。控制台手动发不受影响' },
  { group: 'connections', key: 'platform1.autoWatch', label: '允许自己刷平台1/评论', type: 'boolean', default: true, write: 'user', note: '关掉后完全不刷视频、不评论，只保留私聊回复' },
  { group: 'connections', key: 'comfy.autonomousVideoRate', label: '空闲时独立做视频的概率', type: 'number', default: 0.18, min: 0, max: 1, write: 'user', note: '和画图分开掷骰；命中后按独立视频额度发布' },
  { group: 'connections', key: 'comfy.permission', label: '使用者权限', type: 'select', default: 'owner_only', options: [{ value: 'owner_only', label: '仅主用户（默认）' }, { value: 'everyone', label: '所有人（私信里的网友也能让画）' }, { value: 'allowlist', label: '允许白名单里的群聊/群友' }], write: 'owner', note: '未授权场景 AI 会明确拒绝，不会偷偷画' },
  { group: 'connections', key: 'comfy.allowList', label: '白名单（platform:session 逗号分隔）', type: 'string', default: '', write: 'owner', note: '例：platform3:group:123456,platform1:987654321；权限选「白名单」时生效' },
  { group: 'connections', key: 'comfy.allowAutonomous', label: '空闲自主生成', type: 'boolean', default: false, write: 'owner', note: '开启后空闲意愿达标时自己画图/生视频，并走发动态逻辑（大屏会显示「正在画图」）' },
  { group: 'connections', key: 'comfy.workflowText2Img', label: '文生图工作流', type: 'string', default: 'text2img', write: 'user', note: '内置 text2img；把 .json 拖进控制台后可以改用自己上传的（填名字）' },
  { group: 'connections', key: 'comfy.workflowImg2Img', label: '图生图工作流', type: 'string', default: 'img2img', write: 'user', note: '内置 img2img；同样支持自己上传的' },
  { group: 'connections', key: 'comfy.unloadMainModel', label: '生成前卸载主模型', type: 'boolean', default: true, write: 'user', note: '严格显存互斥：画图/唱歌/看图前先把主模型从显存里撤掉（LM Studio 用 lms，Ollama 用 keep_alive=0），生成完只 /free 不占卡' },
  { group: 'connections', key: 'comfy.reloadMainModel', label: '生成完把主模型装回', type: 'boolean', default: false, write: 'user', note: '默认关（推荐）：画完/唱完就让显存空着，下次聊天再按需装回——主模型长期驻留会一直压着 15GB，最容易触发显卡驱动重置。打开则恢复「生成完立刻装回」的旧行为' },
  { group: 'connections', key: 'comfy.autoStart', label: 'ComfyUI 没开就自动拉起', type: 'boolean', default: true, write: 'user', note: '卸载主模型后先探活 8188；没在跑就用 --disable-pinned-memory 重新拉起，等就绪再提交，避免页面文件被 13GB pinned memory 撑爆' },
  { group: 'connections', key: 'comfy.timeoutImageMin', label: '画图超时（分钟）', type: 'number', default: 5, min: 1, max: 30, write: 'user' },
  { group: 'connections', key: 'comfy.timeoutVideoMin', label: '视频超时（分钟）', type: 'number', default: 20, min: 1, max: 120, write: 'user' },
  { group: 'connections', key: 'comfy.idleKillMin', label: 'ComfyUI 空闲几分钟后自动关掉', type: 'number', default: 5, min: 0, max: 120, write: 'user', note: '只关「APP 自己拉起的」ComfyUI（桌面版不动）；0 = 关闭自动回收。生成一次约让 python 占 2–6GB 提交内存，留着不关会把页面文件吃满' },

  // 唱歌（ACE-Step 1.5，本地；与主模型互斥）
  { group: 'song', key: 'song.howto', label: '安装说明（只读）', type: 'string', default: '模型不随本软件分发，请自行从模型作者页面下载（仅在确认许可后使用）。参考路径：ComfyUI 的 models/diffusion_models 放 acestep 系列 DiT（turbo 快但唱中文吐字不清；base/sft 更清楚但更慢），text_encoders 放 qwen_0.6b_ace15 与 qwen_1.7b_ace15，vae 放 ace_1.5_vae。也可以把文件直接拖进 ComfyUI 界面让它自动归位。填好本页「唱歌用的扩散模型文件名」并重启 ComfyUI。ComfyUI 地址在「连接与运行 → comfy.url」，默认 http://127.0.0.1:8188。以上仅为兼容性建议，不构成推荐或授权。', write: 'readonly' },
  { group: 'song', key: 'song.interactPermission', label: '谁可以点歌', type: 'select', default: 'creator', options: [{ value: 'creator', label: '仅创建者' }, { value: 'all', label: '所有人' }], write: 'user', note: '只管唱歌点歌，不管语音。默认仅创建者；设为「所有人」后，任何人私信/群 @ 都能点歌，群里回群、私信回对方。' },
  { group: 'song', key: 'song.enabled', label: '允许唱歌', type: 'boolean', default: true, write: 'user', note: '用 ACE-Step 1.5 把歌词+情绪唱成歌；生成时卸载主模型，完成后自动重载' },
  { group: 'song', key: 'song.durationSec', label: '歌曲时长（秒）', type: 'number', default: 45, min: 10, max: 180, write: 'user' },
  { group: 'song', key: 'song.bpm', label: '歌曲 BPM', type: 'number', default: 95, min: 40, max: 220, write: 'user' },
  { group: 'song', key: 'song.language', label: '歌词语言', type: 'select', default: 'zh', options: [{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }, { value: 'ko', label: '한국어' }], write: 'user' },
  { group: 'song', key: 'song.style', label: '默认曲风', type: 'string', default: 'Chinese pop ballad, soft female vocal, warm piano, gentle strings, emotional, intimate', write: 'user', note: '可写英文风格提示，也接受中文；唱之前会按当下情绪再叠加一层' },
  { group: 'song', key: 'song.steps', label: '采样步数', type: 'number', default: 40, min: 4, max: 60, write: 'user', note: 'base/sft 建议 40 步；turbo 8 步（turbo 唱中文吐字不清，已不推荐）' },
  { group: 'song', key: 'song.cfg', label: 'CFG（非 turbo 才生效）', type: 'number', default: 4, min: 1, max: 12, write: 'user', note: 'turbo 固定 1；base 实测 4 最稳，太高反而糊字' },
  { group: 'song', key: 'song.unet', label: '唱歌用的扩散模型文件名', type: 'string', default: 'acestep_v1.5_base.safetensors', write: 'user', note: '必须在 ComfyUI 的 models/diffusion_models 下；推荐自行下载 base（见安装说明），本软件不附带任何模型权重' },
  { group: 'song', key: 'song.timeoutMin', label: '唱歌超时（分钟）', type: 'number', default: 12, min: 2, max: 60, write: 'user' },
  { group: 'song', key: 'song.voiceMatch', label: '唱歌换成她的音色（Seed-VC）', type: 'boolean', default: false, write: 'user', note: '默认关闭：实测换声会把歌词唱糊（ASR 只剩「悠。」）。开启只影响音色、会牺牲吐字；没装 Seed-VC 会自动跳过' },
  { group: 'song', key: 'song.svcDir', label: 'Seed-VC 源码目录', type: 'string', default: '', write: 'user', note: '含 inference.py 的那一层；留空自动找 <数据目录>/../seed-vc/seed-vc-main' },
  { group: 'song', key: 'song.svcPython', label: 'Seed-VC 的 python.exe', type: 'string', default: '', write: 'user', note: '留空自动找 <Seed-VC 上级>/venv/Scripts/python.exe；必须是独立 venv，别用 GPT-SoVITS 的环境' },
  { group: 'song', key: 'song.svcSteps', label: '换声采样步数', type: 'number', default: 30, min: 10, max: 60, write: 'user', note: 'CPU 上 30 步约 1–3 分钟；追求快可降到 20' },
  { group: 'song', key: 'song.svcTimeoutMin', label: '换声超时（分钟）', type: 'number', default: 10, min: 2, max: 30, write: 'user' },
  { group: 'song', key: 'song.svcHfEndpoint', label: '换声模型下载源', type: 'string', default: 'https://hf-mirror.com', write: 'user', note: '首次换声会下载 Seed-VC 权重（约 1GB）；国内用镜像，海外可改回 https://huggingface.co' },

  // 视觉能力（跟着主模型走，不写死模型名）
  { group: 'model', key: 'vision.enabled', label: '视觉：图片解析', type: 'boolean', default: true, write: 'user', note: '收到图片时先探测主模型能不能读图' },
  { group: 'model', key: 'vision.mainOverride', label: '主模型视觉能力', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动探测' }, { value: 'supported', label: '手动指定：支持' }, { value: 'unsupported', label: '手动指定：不支持' }], write: 'user', note: '探测不准时手动覆盖' },
  { group: 'model', key: 'vision.provider.baseUrl', label: '视觉 provider baseUrl', type: 'string', default: '', write: 'user', note: '只在主模型不支持视觉时使用；本地 LM Studio / Ollama / 在线多模态都行' },
  { group: 'model', key: 'vision.provider.model', label: '视觉 provider model', type: 'string', default: '', write: 'user' },
  { group: 'model', key: 'vision.provider.apiKey', label: '视觉 provider apiKey', type: 'secret', default: '', write: 'user' },
  { group: 'model', key: 'vision.maxImageMB', label: '图片大小上限（MB）', type: 'number', default: 8, min: 1, max: 32, write: 'user' },
  // 视觉降级链：主模型读不出图 → 换本地小视觉模型再读一遍（2026-11-20）
  { group: 'model', key: 'vision.fallback.enabled', label: '视觉降级（主模型读不出时换小模型）', type: 'boolean', default: true, write: 'user', note: '默认开：主模型图像识别失败（400/空返回）时，改用下面的本地视觉小模型再试一次；成功就不碰它。' },
  { group: 'model', key: 'vision.fallback.model', label: '降级视觉模型', type: 'string', default: 'qwen2.5-vl-7b-instruct', write: 'user', note: '留空 = 关闭降级。要在 LM Studio 里存在这个模型；7B 级别够用，27B 视觉模型会和主模型抢显存。' },
  { group: 'model', key: 'vision.fallback.baseUrl', label: '降级视觉 baseUrl', type: 'string', default: '', write: 'user', note: '留空 = 跟主模型同一个端点（本机 LM Studio 1234 最常用）' },
  { group: 'model', key: 'vision.fallback.autoUnload', label: '切小模型前先卸主模型（单模型显存互斥）', type: 'boolean', default: true, write: 'user', note: '默认开。本机只能同时装一个模型：先 lms unload 主模型腾显存，识别完再后台恢复主模型（下次对话首字会慢十几秒）。' },
  { group: 'model', key: 'vision.fallback.cooldownMin', label: '降级冷却（分钟）', type: 'number', default: 5, min: 1, max: 120, write: 'user', note: '刚切过一次后这段时间内不再反复装卸模型，只用已在显存里的小模型试（失败就这张图退回规则标签）。' },
  { group: 'model', key: 'vision.fallback.contextLength', label: '降级模型上下文长度', type: 'number', default: 4096, min: 1024, max: 32768, write: 'user', note: '加载降级视觉模型时显式指定的上下文。别省这一步：LM Studio 走 API 即时加载的默认上下文偏大，在 16G 卡上会直接 KV cache 分配失败（实测报 failed to allocate buffer for kv cache）；4096 上下文实测占 8.8 GiB 显存，可用。' },
  { group: 'model', key: 'vision.fallback.parallel', label: '降级模型并行槽位', type: 'number', default: 1, min: 1, max: 4, write: 'user', note: '每个并行槽位都会复制 KV cache；降级看图是串行的，1 就够了，多了反而容易爆显存。' },

  // 后台
  { group: 'background', key: 'bg.consolidateAt', label: '巩固窗口', type: 'string', default: '03:00', write: 'user' },  { group: 'background', key: 'bg.injectBudget', label: '每轮注入预算（token）', type: 'number', default: 8192, min: 2048, max: 32768, write: 'user', note: '8K 默认；每轮把各部分占比写进 runtime/prompt-budget.jsonl' },
  { group: 'background', key: 'bg.tokenBudget', label: '硬上限（旧字段）', type: 'number', default: 12288, min: 4096, max: 16384, write: 'user' },
  { group: 'background', key: 'net.enabled', label: '联网检索', type: 'boolean', default: true, write: 'owner', note: '默认开启：命中「天气/最新/多少钱」这类问句会先联网（免 Key），结果过隐私闸再注入' },
  { group: 'background', key: 'net.maxResults', label: '联网结果条数', type: 'number', default: 5, min: 1, max: 10, write: 'user' },
  { group: 'background', key: 'net.provider', label: '搜索服务', type: 'select', default: 'builtin', options: [{ value: 'builtin', label: '内置 DDG/Bing（免 Key，开箱即用）' }, { value: 'searxng', label: 'SearXNG（自托管，零 Key）' }], write: 'user' },
  { group: 'background', key: 'net.searxngUrl', label: 'SearXNG 地址', type: 'string', default: '', write: 'user', note: '自托管 SearXNG 基址；需在 settings.yml 开 json 输出，否则报错' },
  { group: 'background', key: 'net.apiKey', label: '搜索服务 API Key（可选）', type: 'secret', default: '', write: 'user' },
  { group: 'background', key: 'bg.commentTempTtlH', label: '评论区临时库 TTL（小时）', type: 'number', default: 48, min: 24, max: 72, write: 'user' },

  // 进化沙盒（P3）：只控制「跑不跑、跑多少」；一切改动永远是 pending，等人在「进化」页点采纳
  { group: 'background', key: 'evo.enabled', label: '自动进化（定时巩固后自动判定）', type: 'boolean', default: true, write: 'user', note: '到巩固时间自动跑；满足低风险+提升达标+非Kernel 才自动采纳（写快照可回滚），否则进 pending 等你点头' },
  { group: 'background', key: 'evo.sandboxDir', label: '进化沙盒目录', type: 'string', default: '', write: 'user', note: '留空 = memoryRoot/sandbox；沙盒含独立检索索引、独立人格副本、独立基准集' },
  { group: 'background', key: 'evo.autoWindow', label: '自动提议时间窗', type: 'string', default: '02:00-05:00', write: 'user', note: '形如 02:00-05:00；跨零点写 23:00-05:00' },
  { group: 'background', key: 'evo.weeklyQuota', label: '每周自动提议上限（条）', type: 'number', default: 3, min: 0, max: 200, write: 'user', note: '只约束自动触发；页面「立即跑一次沙盒」不受此上限限制' },
  { group: 'background', key: 'evo.benchMinCases', label: '基准集最少条数', type: 'number', default: 50, min: 20, max: 200, write: 'user', note: '真实数据不足时用合成样例补齐，真实/合成条数写进 sandbox/bench/meta.json' },
  { group: 'background', key: 'evo.stableRuns', label: '线上连续无退化次数（达标即稳定）', type: 'number', default: 3, min: 1, max: 10, write: 'user', note: '采纳后每次线上评估记一条分数；连续 N 次无退化才标 stable' },
  { group: 'background', key: 'evo.onlineTolerance', label: '线上退化容忍（通过率差）', type: 'number', default: 0.02, min: 0, max: 0.2, write: 'user', note: '线上通过率比采纳时低出这个幅度即判 degraded' },
  { group: 'background', key: 'evo.requireBenchGain', label: '提议最低基准提升', type: 'number', default: 0.01, min: -0.1, max: 0.5, write: 'user', note: '改后通过率减改前通过率低于此值不生成提议（默认 0.01 = 至少涨 1 个百分点）' },
  { group: 'background', key: 'evo.paused', label: '暂停自动进化（只记录不采纳）', type: 'boolean', default: false, write: 'user', note: '暂停期间：照常判定/记录，但不自动采纳、不自动回滚' },
  { group: 'background', key: 'evo.autoAdopt', label: '自主审批自己的进化提议', type: 'boolean', default: true, write: 'user', note: '不碰隐私闸/Kernel/安全护栏/平台开关 且 回归测试不退化 → 自己批准、自己应用；Kernel 候选永远只进 pending' },
  { group: 'background', key: 'evo.selfApprove', label: '放开 risk 等级限制（自我审批）', type: 'boolean', default: true, write: 'user', note: '关掉回到旧口径：只有 risk=low 才自动采纳' },
  { group: 'background', key: 'evo.autoPauseAfter', label: '连续退化多少次自动暂停', type: 'number', default: 2, min: 1, max: 10, write: 'user', note: '仅在关闭「一退化就回滚」时生效' },
  { group: 'background', key: 'evo.rollbackOnDegraded', label: '线上退化一次就自动回滚', type: 'boolean', default: true, write: 'user', note: '回滚成功不打扰创建者；只有回滚失败才告警并暂停自动进化' },
  { group: 'background', key: 'evo.notifyCreator', label: '自动回滚失败时通知创建者', type: 'boolean', default: true, write: 'user', note: '走已有的跨平台通知链路（告警渠道另配）' },
  { group: 'background', key: 'evo.consolidateCatchup', label: '启动时补跑错过的巩固', type: 'boolean', default: true, write: 'user', note: '进程重启后如果错过了当天巩固窗口，补跑一次（审计会写明 catchup）' },
  { group: 'background', key: 'evo.consolidateWindowMin', label: '巩固窗口长度（分钟）', type: 'number', default: 120, min: 10, max: 720, write: 'user', note: '从 bg.consolidateAt 起算；窗口内每 60 秒检查一次，跑过就等下一个窗口' },
  { group: 'background', key: 'evolve.keepTerminalDays', label: '已结束提议保留天数', type: 'number', default: 90, min: 1, max: 3650, write: 'user', note: '只清 rejected / degraded / rolled_back 这三种已结束的提议；adopted / stable 与待审的不动。采纳时的 snapshot 永久保留，回滚随时可用' },

  // 审计

  // ── 静默时段（多段 / 跨天 / 关闭；JSON 数组）──
  {
    group: 'proactive',
    key: 'quiet.hours',
    label: '静默时段（JSON，多段可跨天）',
    type: 'string',
    default: '[{"start":"23:00","end":"08:00"}]',
    write: 'user',
    note: '示例：[{"start":"23:00","end":"08:00"},{"start":"13:00","end":"14:00"}]；跨天自动识别；start=end 视为关闭；留空 [] = 全程不静默。非法格式会被拒绝并红字提示。',
  },
  { group: 'proactive', key: 'quiet.applyToProactive', label: '静默期禁主动找人', type: 'boolean', default: true, write: 'user', note: '关掉只影响「主动私聊/群聊」，其它场景各自看下面的开关' },
  /* 一键静默 + 工作日/周末分开的时段（2026-11-24 用户口径）：
     "开启后取消一切主动能力，只有创建者回复保留；每天几点到几点、工作日和周末都能各自选时间"。 */
  { group: 'proactive', key: 'proactive.muteAll', label: '一键静默（暂停她的所有主动行为）', type: 'boolean', default: false, write: 'user', note: '打开后：主动找人、评论、发动态、自主画图/生视频、分享视频全部暂停，只剩「创建者在聊天里说的话」照常回复。下面的工作日/周末时段是"按时间自动静默"，这个是"立刻全停、由你手动开回来"' },
  { group: 'proactive', key: 'quiet.weekdayHours', label: '工作日静默时段（周一至周五）', type: 'string', default: '', write: 'user', note: '格式同上面：23:00-08:00 或 JSON 多段。留空 = 工作日沿用「静默时段」那份；两段可写成 22:00-07:00,12:30-13:30' },
  { group: 'proactive', key: 'quiet.weekendHours', label: '周末静默时段（周六、周日）', type: 'string', default: '', write: 'user', note: '留空 = 周末沿用「静默时段」那份；周末想晚点静默就填 01:00-09:00。周六日按本机日历判断' },
  { group: 'proactive', key: 'quiet.applyToAutonomousDraw', label: '静默期禁自主画图/生视频', type: 'boolean', default: true, write: 'user' },
  { group: 'proactive', key: 'quiet.applyToOnlineSearch', label: '静默期禁在线搜图', type: 'boolean', default: true, write: 'user' },
  { group: 'proactive', key: 'quiet.applyToIngestSave', label: '静默期禁入库（偷图只打标）', type: 'boolean', default: false, write: 'user', note: '打开 = 静默期收到图只打标不入库（默认关：静默也照常入库，只是不打扰人）' },
  { group: 'proactive', key: 'quiet.allowAlerts', label: '静默期仍发跨平台告警', type: 'boolean', default: true, write: 'user' },

  // ── 高峰时段限制（白天整体降噪：除创建者外不回复、不主动、不发动态/视频）──
  {
    group: 'peak',
    key: 'peak.enabled',
    label: '高峰时段限制',
    type: 'boolean',
    default: false,
    write: 'owner',
    note: '打开后，在下面的时段里：除创建者外一律不回复；主动找人、发动态/视频、自主画图、在线搜图、刷视频与评论全部暂停。创建者本人照常聊天。**用本地模型时自动不生效**（本地不烧钱），只有接在线 API 才需要开。',
  },
  {
    group: 'peak',
    key: 'peak.onlineOnly',
    label: '仅在线 API 生效（本地模型不受影响）',
    type: 'boolean',
    default: true,
    write: 'owner',
    note: '默认开：当前模型端点是 127.0.0.1 / localhost（LM Studio、Ollama、DSH 本机网关）时，高峰时段整段跳过，和没开一样。接 OpenAI、DeepSeek 之类在线 API 才按上面的时段限流。',
  },
  {
    group: 'peak',
    key: 'peak.weekday',
    label: '周一至周五的时段',
    type: 'string',
    default: '09:00-18:00',
    write: 'owner',
    note: '例：09:00-18:00；多段用逗号分开：09:00-12:00,13:30-18:00；跨天写 22:00-02:00；留空 = 工作日不限制',
  },
  {
    group: 'peak',
    key: 'peak.weekend',
    label: '周六周日的时段',
    type: 'string',
    default: '',
    write: 'owner',
    note: '留空 = 周末不限制（最常用）；填法同上',
  },
  {
    group: 'peak',
    key: 'peak.replyNonOwner',
    label: '高峰时段给非创建者回一条固定提示',
    type: 'boolean',
    default: false,
    write: 'owner',
    note: '默认关闭 = 完全不回（最安静）；打开后只回下面这句固定话，不调用模型、不写记忆',
  },
  {
    group: 'peak',
    key: 'peak.replyText',
    label: '那条固定提示的文案',
    type: 'string',
    default: '（她这个点在忙，晚点回你）',
    write: 'owner',
    note: '只在「给非创建者回固定提示」打开时使用；不会由模型改写',
  },

  // ── 偷图（入站图片自动入库）──
  { group: 'memory', key: 'ingest.enabled', label: '入站图片自动入库', type: 'boolean', default: true, write: 'user', note: '收到图片→隐私闸→视觉打标→sha256 去重→按概率入库' },
  { group: 'memory', key: 'ingest.probability', label: '入库概率', type: 'number', default: 0.3, min: 0, max: 1, write: 'user', note: '0 = 只打标不入库；1 = 全收；同一张图（sha256）永远不重复入库' },
  { group: 'memory', key: 'ingest.silentSave', label: '静默期也入库', type: 'boolean', default: true, write: 'user', note: '与 quiet.applyToIngestSave 一起决定静默期行为：两者都为 true 才入库' },
  { group: 'memory', key: 'ingest.dailyCap', label: '每日入库上限（张）', type: 'number', default: 50, min: 1, max: 1000, write: 'user' },
  { group: 'memory', key: 'ingest.dedupeThreshold', label: '近重复相似度阈值', type: 'number', default: 0.95, min: 0.5, max: 1, write: 'user', note: '1 = 只认完全同 sha256；低于 1 时按感知哈希近似去重' },

  // ── 违规内容拦截（核心规则写死，这里只暴露阈值与开关）──
  { group: 'privacy', key: 'safety.enabled', label: '绘画内容安全拦截', type: 'boolean', default: true, write: 'owner', note: '前置词法/语义检查 + 后置视觉审核；核心规则写死在代码里，运行中的 Agent 改不掉' },
  { group: 'privacy', key: 'safety.preCheck', label: '提交前拦截', type: 'boolean', default: true, write: 'owner', note: '命中色情/未成年性化/暴力血腥/仇恨/违法 → 不提交、不卸主模型' },
  { group: 'privacy', key: 'safety.postCheck', label: '出图后视觉审核', type: 'boolean', default: true, write: 'owner', note: '违规 → 不入库、不发送、删临时图' },
  { group: 'privacy', key: 'safety.grayThreshold', label: '擦边判定阈值（0-1）', type: 'number', default: 0.35, min: 0, max: 1, write: 'owner', note: '越高越宽松；改动需要在控制台二次确认' },

  // ── ComfyUI 出图默认参数（AI 不依赖用户每次手填）──
  { group: 'connections', key: 'comfy.defaultWidth', label: '默认宽', type: 'number', default: 1024, min: 256, max: 2048, write: 'user', note: 'Qwen Image 的原生训练尺寸是 1024；填 768 会明显丢细节' },
  { group: 'connections', key: 'comfy.defaultHeight', label: '默认高', type: 'number', default: 1024, min: 256, max: 2048, write: 'user' },
  { group: 'connections', key: 'comfy.defaultSteps', label: '默认步数', type: 'number', default: 20, min: 1, max: 100, write: 'user' },
  { group: 'connections', key: 'comfy.defaultCfg', label: '默认 CFG', type: 'number', default: 7, min: 0, max: 30, write: 'user', note: '只对手动传 cfg 的通用工作流生效；Qwen Image 系列强制用模板里的 cfg=1（实测 cfg=7 画面发糊），改这里不影响它' },
  { group: 'connections', key: 'comfy.defaultSampler', label: '默认采样器', type: 'string', default: 'euler', write: 'user' },
  { group: 'connections', key: 'comfy.defaultDenoise', label: '图生图默认重绘幅度', type: 'number', default: 0.6, min: 0.1, max: 1, write: 'user' },
  { group: 'connections', key: 'comfy.upscaleImage', label: '出图后超分放大', type: 'boolean', default: true, write: 'user', note: '采样后接一级像素超分再拉回目标长边（Qwen 1024 → 2048），细节明显更实；关掉就输出采样尺寸' },
  { group: 'connections', key: 'comfy.upscaleModel', label: '超分模型文件名', type: 'string', default: '4x-UltraSharp.pth', write: 'user', note: 'ComfyUI 的 upscale_models 目录里的文件名；本机没有就自动跳过并记 warning，不影响出图' },
  { group: 'connections', key: 'comfy.upscaleTarget', label: '交付长边（像素）', type: 'number', default: 2048, min: 512, max: 4096, write: 'user', note: '超分后拉回的长边；小于采样长边时不放大' },
  { group: 'connections', key: 'comfy.autoSaveToGallery', label: '出图自动入图库', type: 'boolean', default: true, write: 'user' },
  { group: 'connections', key: 'comfy.autoSendBack', label: '出图自动发回原会话', type: 'boolean', default: true, write: 'user', note: '发不出会如实说明（例如 平台3未登录），不假装' },
  { group: 'connections', key: 'dynamic.imageProb', label: '发动态配图概率', type: 'number', default: 0.6, min: 0, max: 1, write: 'user', note: '优先用本地图库（自己画的/收到的）；没有配图时用带模板配色的文字卡（平台1网页发布必须有图/视频，无法纯文字）' },
  { group: 'connections', key: 'dynamic.audioProb', label: '发动态带声音概率', type: 'number', default: 0.5, min: 0, max: 1, write: 'user', note: '用你自己的 TTS 声线给动态配一段旁白（需要语音后端可用；失败自动退回无声）' },
  { group: 'connections', key: 'dynamic.minGapMin', label: '两条动态最小间隔（分钟）', type: 'number', default: 240, min: 30, max: 1440, write: 'user', note: '硬性间隔：再想发也不会连发；默认 4 小时' },
  { group: 'connections', key: 'dynamic.dailyCap', label: '每天最多发几条动态', type: 'number', default: 2, min: 0, max: 5, write: 'user', note: '0 = 不发；默认 2（硬上限）' },
  { group: 'connections', key: 'platform1.publishDailyCap', label: '平台1每天最多发几条（图文＋视频合计）', type: 'number', default: 4, min: 0, max: 10, write: 'owner', note: '平台1只有一个总额度：图片／图文、视频、纯玩小视频、文字动态全部算在一起，发够这个数当天就不再发。「此刻 → 节律 → 平台1发布」显示的 x / 上限就是这里的数，前后端同一个口径。0 = 当天不发平台1。' },
  { group: 'connections', key: 'dynamic.videoEnabled', label: '允许把动态合成短视频发布', type: 'boolean', default: true, write: 'user', note: '图片+旁白合成 mp4，走平台1视频发布；关掉就发图文/文字卡片' },
  { group: 'connections', key: 'dynamic.videoSeconds', label: '动态视频时长（秒）', type: 'number', default: 6, min: 3, max: 15, write: 'user' },
  { group: 'connections', key: 'dynamic.imageCount', label: '「图+旁白」用几张图轮播', type: 'number', default: 2, min: 1, max: 3, write: 'user', note: '2026-11-24：不要一张图硬循环，多挑 1–2 张相关图按旁白时长依次轮播（每张至少 2 秒，统一裁成 1080×1920 居中留黑边）。挑不到第二张就退回单图，不强行凑' },
  { group: 'connections', key: 'comfy.videoOriginalVolume', label: '视频原声保留音量（有旁白时）', type: 'number', default: 0.35, min: 0, max: 1, write: 'user', note: 'H3 画面里物体碰撞、环境声是原片的音轨：有旁白时把它压到这个音量当底噪（0.35 ≈ 能听见但不抢人声），旁白为主。设 0 = 完全不保留原声；**任何情况都不会再叠背景音乐**' },
  { group: 'connections', key: 'dynamic.ffmpegPath', label: 'ffmpeg 路径', type: 'string', default: '', write: 'user', note: '留空 = 用 PATH 里的 ffmpeg' },
  { group: 'connections', key: 'dynamic.musicDir', label: '动态背景音乐目录', type: 'string', default: '', write: 'user', note: '放 mp3/m4a/wav 的本地目录；动态合成视频时随机挑一首当 BGM（留空 = 不配乐，不会假装有歌）' },
  { group: 'connections', key: 'dynamic.musicVolume', label: 'BGM 音量（0-1）', type: 'number', default: 0.22, min: 0, max: 1, write: 'user' },
  { group: 'connections', key: 'dynamic.premixVolume', label: '混音 BGM 音量（0-1，默认 0.18）', type: 'number', default: 0.18, min: 0, max: 1, write: 'user', note: '只影响「上传前混音」的音量；0.15~0.22 之间比较像正常配乐，超过 0.3 会盖住原声' },
  { group: 'connections', key: 'comfy.preferSameFamily', label: '按模型家族选择工作流', type: 'boolean', default: true, write: 'user', note: 'MiniMax 用 MiniMax、千问用千问，不许混用；缺对应模型明确报 model_missing' },

  // ── 链路与节奏的其他可调项 ──
  { group: 'proactive', key: 'idle.minDelayMin', label: '空闲自检最小间隔（分钟）', type: 'number', default: 8, min: 1, max: 120, write: 'user' },
  { group: 'proactive', key: 'idle.maxDelayMin', label: '空闲自检最大间隔（分钟）', type: 'number', default: 30, min: 2, max: 240, write: 'user' },
  { group: 'persona', key: 'mood.silenceHours', label: '社交疲劳静默时长（小时）', type: 'number', default: 48, min: 1, max: 168, write: 'user', note: '连续主动无人回应后进入的静默时长' },
  { group: 'connections', key: 'alert.dedupeHours', label: '同类告警去重（小时）', type: 'number', default: 24, min: 1, max: 168, write: 'user' },
  { group: 'connections', key: 'summary.hour', label: '晚上几点主动说说今天', type: 'number', default: 20, min: 0, max: 23, write: 'user', note: '每天一次，给创建者发一条私聊，聊今天刷到的/自己做的事；没有素材会跳过' },
  { group: 'connections', key: 'share.videoProb', label: '晚间总结时顺手分享平台1视频的概率', type: 'number', default: 0.35, min: 0, max: 1, write: 'user', note: '用平台1原生分享卡片发最近刷到的视频；没有平台1观看记录就跳过' },
  { group: 'connections', key: 'group.imSpeakProb', label: '平台1群聊插嘴基础概率', type: 'number', default: 0.15, min: 0, max: 1, write: 'user', note: '被 @ 必回；其余按兴趣词命中打分再乘这个概率，不会逐条回' },
  { group: 'connections', key: 'group.imCooldownMin', label: '平台1群聊插嘴冷却（分钟）', type: 'number', default: 8, min: 1, max: 120, write: 'user' },
  { group: 'connections', key: 'group.imDailyCap', label: '平台1群聊每天最多插嘴次数', type: 'number', default: 4, min: 1, max: 50, write: 'user' },
  { group: 'connections', key: 'dynamic.selfieProb', label: '动态里发自拍的概率', type: 'number', default: 0.12, min: 0, max: 1, write: 'user', note: '发动态时偶尔用她自己的形象现画一张自拍（走 ComfyUI；不可用就跳过，不假装）' },
  { group: 'connections', key: 'dynamic.selfieRef', label: '自拍角色参考图（本地路径）', type: 'string', default: '', write: 'user', note: '填一张她的人设图路径后，自拍改走 img2img，形象更稳定；留空=文生图（会漂）' },
  { group: 'connections', key: 'dynamic.selfieDenoise', label: '自拍参考图重绘强度', type: 'number', default: 0.55, min: 0.2, max: 0.9, write: 'user', note: '越低越像参考图；太高会变回随机' },
  { group: 'connections', key: 'alert.channel', label: '告警渠道', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动（平台3 优先，失败走平台1）' }, { value: 'platform3', label: '只用 平台3' }, { value: 'platform1', label: '只用平台1' }], write: 'user' },
  { group: 'connections', key: 'alert.platform3RemindHours', label: '平台3 持续掉线提醒间隔（小时）', type: 'number', default: 6, min: 0.5, max: 72, write: 'user', note: '掉线不会只通知一次就哑掉：每隔这么久再提醒一次（0.5–72 小时），直到恢复' },
  { group: 'connections', key: 'conn.platform3.autoRefreshQr', label: '二维码过期后自动重启协议端刷新', type: 'boolean', default: true, write: 'user', note: '平台3桥 停在「等扫码」时，二维码会过期；打开后会自动重启安装目录下的 平台3桥/平台3 进程换新码（只杀该目录内的进程，不动你自己的 平台3）' },
  { group: 'connections', key: 'conn.platform3.qrRefreshMin', label: '二维码多久没扫就刷新（分钟）', type: 'number', default: 15, min: 5, max: 120, write: 'user' },
  { group: 'connections', key: 'conn.platform3.alertDedupeEnabled', label: '平台3 掉线只告警一次', type: 'boolean', default: true, write: 'user', note: '关闭后每轮心跳都发（不推荐）；开着也仍会按「持续掉线提醒间隔」周期性提醒' },

  // ── 图库自主净化 ──
  { group: 'memory', key: 'gallery.cap', label: '图库上限（张）', type: 'number', default: 500, min: 50, max: 5000, write: 'user' },
  { group: 'memory', key: 'gallery.purgeEnabled', label: '满额后自动净化', type: 'boolean', default: true, write: 'user', note: '按调用频次+情感契合度打分，让主模型挑低质量图物理淘汰' },
  { group: 'memory', key: 'gallery.purgeTarget', label: '净化目标比例', type: 'number', default: 0.9, min: 0.5, max: 0.99, write: 'user', note: '降到这里为止（cap × 该比例）' },
  { group: 'memory', key: 'gallery.purgeMinAgeHours', label: '太新的不淘汰（小时）', type: 'number', default: 24, min: 1, max: 720, write: 'user' },
  { group: 'memory', key: 'gallery.phashThreshold', label: '近似重复汉明距离阈值', type: 'number', default: 8, min: 0, max: 32, write: 'user', note: '0 = 关闭近似去重；PNG 支持 pHash，JPEG/WebP/GIF 只按 sha256' },
  { group: 'memory', key: 'gallery.protectBuiltin', label: '内置表情包不参与净化', type: 'boolean', default: true, write: 'user' },
  // ── 日程本（独立于普通记忆：不折叠、不遗忘曲线、过期硬删）──
  { group: 'memory', key: 'agenda.enabled', label: '日程本', type: 'boolean', default: true, write: 'user', note: '开：会记住你说的时间约定并在到点提醒、临近时在聊天里提起；关：完全不读写日程' },
  { group: 'memory', key: 'agenda.max', label: '日程条数上限', type: 'number', default: 20, min: 1, max: 50, write: 'user', note: '超出按时间淘汰最远的；过期条目自动物理删除，不留档' },
  { group: 'memory', key: 'agenda.leadHours', label: '提前多少小时在聊天里提起', type: 'number', default: 48, min: 1, max: 168, write: 'user', note: '这个窗口内的事会在对话里被自然提起；到点那一刻另发一条提醒' },

  // ── 语音（TTS 防卡顿）──
  { group: 'voice', key: 'voice.ttsTimeoutSec', label: 'TTS 合成超时（秒）', type: 'number', default: 30, min: 5, max: 120, write: 'user', note: '超时自动改发文字并提示「嗓子哑了」，绝不卡死' },

  // ── 全局串行队列 ──
  { group: 'connections', key: 'queue.enabled', label: '消息全局排队', type: 'boolean', default: true, write: 'user', note: '平台3/平台1/平台2进来的消息串行处理；创建者（昵称+UID 双验）插到队首' },
  { group: 'connections', key: 'chat.batchWindowSec', label: '连续消息合并等待（秒）', type: 'number', default: 3, min: 0, max: 15, write: 'user', note: '同一人这段时间内继续发消息会重新计时，停下来后合并成一次输入、回复一次；0 = 不合并' },
  { group: 'connections', key: 'chat.toolLoop', label: '允许聊天中调用工具', type: 'boolean', default: true, write: 'user', note: '明确说“查/搜/记住/画/发”时才走工具循环；普通闲聊不启用，避免变慢' },
  { group: 'connections', key: 'queue.maxPending', label: '队列上限（条）', type: 'number', default: 200, min: 10, max: 2000, write: 'user' },
  { group: 'connections', key: 'queue.taskTimeoutSec', label: '单任务超时（秒）', type: 'number', default: 300, min: 30, max: 1800, write: 'user' },

  // ── 外部语义表情包 ──
  { group: 'proactive', key: 'sticker.packPath', label: '外部语义表情包目录', type: 'string', default: '', write: 'user', note: '留空 = 只用内置包；外部包需要有 index.json（file/title/emotion/tags），没有语义标签的条目会被跳过而不是乱发' },

  // ── 动态意愿引擎（废除死板上限后由它决定）──
  { group: 'proactive', key: 'desire.playThreshold', label: '自主去玩的意愿阈值', type: 'number', default: 0.45, min: 0, max: 1, write: 'user', note: 'PAD 情绪+驱力+人格算出的意愿分达到它就自己去刷视频/整理记忆（不分享）' },
  { group: 'proactive', key: 'desire.shareThreshold', label: '主动分享的意愿阈值', type: 'number', default: 0.75, min: 0, max: 1, write: 'user', note: '刷到很喜欢的内容、意愿爆棚才主动找人分享或发动态' },
  { group: 'proactive', key: 'desire.replyThreshold', label: '评论/回复的意愿阈值', type: 'number', default: 0.5, min: 0, max: 1, write: 'user', note: '心情好就多回、在被骂/很忙时直接无视（不设上限）' },

  // ── 可移植性：外部程序路径 / 人工闸 / 审计保留（2026-11-19 审计新增）──
  { group: 'services', key: 'services.lmstudioPath', label: 'LM Studio 可执行文件', type: 'string', default: '', write: 'user', note: '留空自动探测（PATH / 常见安装位置）；换了安装盘就填绝对路径，例如 D:\\LM Studio\\LM Studio.exe' },
  { group: 'services', key: 'services.comfyExe', label: 'ComfyUI 启动器 / 可执行文件', type: 'string', default: '', write: 'user', note: '留空自动探测；填了「启动 ComfyUI」按钮就直接用它' },
  { group: 'services', key: 'services.startTimeoutSec', label: '等待服务启动的超时（秒）', type: 'number', default: 45, min: 10, max: 300, write: 'user', note: 'LM Studio / ComfyUI 点「启动」后最多等多久' },
  { group: 'platform1', key: 'conn.platform1.edgePath', label: 'Edge 可执行文件', type: 'string', default: '', write: 'user', note: '留空自动探测（Program Files / Program Files (x86) / 用户目录 / PATH）；Linux、macOS 或绿色版 Edge 在这里填绝对路径' },
  { group: 'platform1', key: 'conn.platform1.killSwitch', label: '平台1所有对外写操作急停', type: 'boolean', default: false, write: 'owner', note: '开：发布、评论、回评、私信一律不执行（含后台自动）；关：正常执行。环境变量 PERSONA_PLATFORM1_PUBLISH_OFF=1 同样生效' },
  { group: 'platform4', key: 'conn.platform4.python', label: '平台4本地桥的 Python', type: 'string', default: '', write: 'user', note: '留空自动探测；填绝对路径（如 ...\\python.exe）。没有它就起不了桥' },
  { group: 'platform4', key: 'conn.platform4.bridgeScript', label: '平台4本地桥脚本', type: 'string', default: '', write: 'user', note: '留空用包内 vendor/platform4-local-bridge.py；自己改过脚本就填绝对路径' },
  { group: 'voice', key: 'voice.asrUploadOk', label: '允许把语音上传给模型供应商转写', type: 'boolean', default: false, write: 'user', note: '默认关：只在本地转写。开了之后本地 ASR 不可用时会外发音频（会写审计），介意就别开' },
  { group: 'voice', key: 'voice.allowSapiFallback', label: 'TTS 失败时退回系统语音（SAPI）', type: 'boolean', default: true, write: 'user', note: '关：合成失败就只发文字，不再用机械音顶替' },
  { group: 'audit', key: 'audit.keepDays', label: '审计保留天数', type: 'number', default: 90, min: 1, max: 3650, write: 'user', note: '配置变更 / 身份声明 / 隐私拦截 / 删除操作留多久；默认 90 天（原来只有 2 天）' },
  { group: 'audit', key: 'audit.maxMB', label: '审计单文件上限（MB）', type: 'number', default: 64, min: 4, max: 1024, write: 'user', note: '超过后按日期滚动删除最旧的' },
  // 原始存档自动压缩（不能无限累积）
  { group: 'memory', key: 'archive.compressMB', label: '原始存档自动压缩阈值（MB）', type: 'number', default: 64, min: 8, max: 4096, write: 'user', note: '热区存档超过这个体积，就把最旧的天压成 .gz——只压缩不删除，仍可「查看 / 导出」，只是不再占明文体积' },
  { group: 'memory', key: 'archive.keepHotDays', label: '最近几天保持明文', type: 'number', default: 14, min: 1, max: 365, write: 'user', note: '最新这几天不压，方便你直接打开原文看' },
  // 第三方接入：不绑定任何具体聊天工具，谁都能接
  { group: 'ext', key: 'conn.ext.enabled', label: '启用第三方接入', type: 'boolean', default: false, write: 'user', note: '开：允许 /api/adapter/<平台>/inbound 收消息，也允许她往 conn.<平台>.bridge 发消息' },
  { group: 'ext', key: 'conn.ext.bridge', label: '第三方桥地址（出站）', type: 'string', default: '', write: 'user', note: '本机适配器的 HTTP 地址，如 http://127.0.0.1:18080；它需要接受 POST /send {chat_id,uid,text} 并返回 {ok:true}' },
  { group: 'ext', key: 'conn.ext.dir', label: '适配器脚本目录', type: 'string', default: '', write: 'user', note: '你下载的适配器放在哪个文件夹：填这里，「第三方接入」页会给你可复制的启动命令' },
];

// 把原本全部堆在「连接」里的平台字段按功能拆到独立分类，设置页更好找。
for (const f of FIELDS) {
  if (/^(conn\.platform3\.|conn\.platform3bridge\.|platform3\.)/.test(f.key)) f.group = 'platform3';
  else if (/^(conn\.platform1\.|platform1\.)/.test(f.key)) f.group = 'platform1';
  else if (/^(conn\.platform2\.|platform2\.)/.test(f.key)) f.group = 'platform2';
  else if (/^conn\.platform4\./.test(f.key)) f.group = 'platform4';
}

export interface SettingsFile {
  values: Record<string, unknown>;
  secrets: Record<string, string>;
  revision: number;
  updatedAt: number;
}

/**
 * 折叠水位线随上下文窗口派生（报告 4.6.2）：
 * 8k→0.68 / 32k→0.70 / 64k→0.71 / 128k→0.72 / 200k→0.74 / 1M→0.78；无前缀缓存再 −0.05。
 */
export function watermarkFor(contextWindow: number, hasPrefixCache = true): number {
  const cw = Math.max(2048, Number(contextWindow) || 32768);
  let w = 0.72;
  if (cw <= 8192) w = 0.68;
  else if (cw <= 32768) w = 0.7;
  else if (cw <= 65536) w = 0.71;
  else if (cw <= 131072) w = 0.72;
  else if (cw <= 204800) w = 0.74;
  else w = 0.78;
  return Math.round((hasPrefixCache ? w : w - 0.05) * 1000) / 1000;
}

/** 当前生效的 provider（列表优先，回退到默认 provider.* 三个字段） */
export function activeProvider(values: Record<string, unknown>): {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  costPer1kTokens: number;
  latencyProfile: string;
  privacyLevel: string;
} {
  const list = Array.isArray(values['providers.list']) ? (values['providers.list'] as Array<Record<string, unknown>>) : [];
  const id = String(values['providers.active'] ?? '');
  const hit = list.find((p) => String(p.id ?? '') === id);
  if (hit) {
    return {
      id: String(hit.id ?? ''),
      label: String(hit.label ?? hit.id ?? ''),
      baseUrl: String(hit.baseUrl ?? ''),
      model: String(hit.model ?? ''),
      contextWindow: Number(hit.contextWindow ?? 32768),
      costPer1kTokens: Number(hit.costPer1kTokens ?? 0),
      latencyProfile: String(hit.latencyProfile ?? 'local'),
      privacyLevel: String(hit.privacyLevel ?? 'local'),
    };
  }
  return {
    id: 'default',
    label: '默认 provider',
    baseUrl: String(values['provider.baseUrl'] ?? ''),
    model: String(values['provider.model'] ?? ''),
    contextWindow: 32768,
    costPer1kTokens: 0,
    latencyProfile: 'local',
    privacyLevel: 'local',
  };
}

/** 双轨：本地端点（环回/内网）走 local 轨道，其余走 online */
export function trackFor(baseUrl: string): 'local' | 'online' {
  if (!baseUrl) return 'local';
  return /127\.0\.0\.1|localhost|\[::1\]|192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[01])\./.test(baseUrl) ? 'local' : 'online';
}

type ProviderView = ReturnType<typeof activeProvider> & { kind: 'local' | 'cloud' };

/** 按 id 取 provider（找不到返回 null）；带 kind 便于 UI 判断“本地要不要唤醒” */
export function providerById(values: Record<string, unknown>, id: string): ProviderView | null {
  const want = String(id ?? '').trim();
  if (!want || want === 'default') return null;
  const list = Array.isArray(values['providers.list']) ? (values['providers.list'] as Array<Record<string, unknown>>) : [];
  const hit = list.find((p) => String(p.id ?? '') === want);
  if (!hit) return null;
  const baseUrl = String(hit.baseUrl ?? '');
  return {
    id: String(hit.id ?? ''),
    label: String(hit.label ?? hit.id ?? ''),
    baseUrl,
    model: String(hit.model ?? ''),
    contextWindow: Number(hit.contextWindow ?? 32768),
    costPer1kTokens: Number(hit.costPer1kTokens ?? 0),
    latencyProfile: String(hit.latencyProfile ?? 'local'),
    privacyLevel: String(hit.privacyLevel ?? 'local'),
    kind: trackFor(baseUrl) === 'local' ? 'local' : 'cloud',
  };
}

/** 人格绑定优先，没绑/绑空/找不到 → 全局默认 */
export function activeProviderFor(values: Record<string, unknown>, providerId?: string): ProviderView {
  const hit = providerById(values, String(providerId ?? ''));
  if (hit) return hit;
  const base = activeProvider(values);
  return { ...base, kind: trackFor(base.baseUrl) === 'local' ? 'local' : 'cloud' };
}

/**
 * 后台整理模型（摘要/抽事实/去重）：Provider 任选、模型任选，留空则跟随主模型。
 * 旧字段（model.organizer.baseUrl/model/apiKey）仅作兼容兜底，不再写死 7B。
 */
export function organizerConfig(
  values: Record<string, unknown>,
  secrets: Record<string, string> = {},
): { id: string; label: string; baseUrl: string; model: string; apiKey?: string; kind: 'local' | 'cloud'; enabled: boolean } {
  const enabled = values['model.organizer.enabled'] !== false;
  const providerId = String(values['model.organizer.providerId'] ?? '').trim();
  const chosen = providerById(values, providerId);
  let keyMap: Record<string, string> = {};
  try {
    keyMap = JSON.parse(secrets['providers.keys'] ?? '{}') as Record<string, string>;
  } catch {
    keyMap = {};
  }
  if (chosen) {
    const model = String(values['model.organizer.model'] ?? '').trim() || chosen.model;
    return {
      id: chosen.id,
      label: chosen.label,
      baseUrl: chosen.baseUrl,
      model,
      apiKey: keyMap[chosen.id] || secrets['provider.apiKey'] || undefined,
      kind: chosen.kind,
      enabled,
    };
  }
  const legacyBase = String(values['model.organizer.baseUrl'] ?? '').trim();
  const legacyModel = String(values['model.organizer.model'] ?? '').trim();
  if (legacyBase || legacyModel) {
    const baseUrl = legacyBase || String(values['provider.baseUrl'] ?? '');
    return {
      id: 'organizer-legacy',
      label: '自定义整理端点',
      baseUrl,
      model: legacyModel || String(values['provider.model'] ?? ''),
      apiKey: secrets['model.organizer.apiKey'] || secrets['provider.apiKey'] || undefined,
      kind: trackFor(baseUrl) === 'local' ? 'local' : 'cloud',
      enabled,
    };
  }
  const main = activeProvider(values);
  return {
    id: main.id || 'default',
    label: `${main.label}（跟随主模型）`,
    baseUrl: main.baseUrl,
    model: main.model,
    apiKey: secrets['provider.apiKey'] || undefined,
    kind: trackFor(main.baseUrl) === 'local' ? 'local' : 'cloud',
    enabled,
  };
}

export class SettingsStore {
  readonly file: string;
  readonly secretFile: string;
  private readonly keyFile: string;

  constructor(memoryRoot: string) {
    this.file = join(memoryRoot, 'settings.json');
    this.secretFile = join(memoryRoot, 'settings.secrets.json');
    this.keyFile = join(memoryRoot, 'runtime', '.secrets-key');
  }

  /** 本机密钥：和 secrets 分开存；文件权限收紧到当前用户。 */
  private async secretsKey(): Promise<Buffer> {
    try {
      const raw = await readFile(this.keyFile);
      if (raw.length >= 32) return raw.subarray(0, 32);
    } catch { /* 首次 */ }
    await mkdir(dirname(this.keyFile), { recursive: true });
    const key = randomBytes(32);
    await writeFile(this.keyFile, key, { mode: 0o600 });
    return key;
  }

  /** secrets 落盘为 AES-256-GCM；旧明文文件仍可读，下一次保存自动迁移。 */
  private async readSecrets(): Promise<Record<string, string>> {
    try {
      const raw = JSON.parse(await readFile(this.secretFile, 'utf8')) as Record<string, unknown>;
      if (raw && raw.v === 1 && raw.alg === 'aes-256-gcm' && typeof raw.data === 'string') {
        const key = await this.secretsKey();
        const iv = Buffer.from(String(raw.iv ?? ''), 'base64');
        const tag = Buffer.from(String(raw.tag ?? ''), 'base64');
        const d = createDecipheriv('aes-256-gcm', key, iv);
        d.setAuthTag(tag);
        const plain = Buffer.concat([d.update(Buffer.from(raw.data, 'base64')), d.final()]).toString('utf8');
        const j = JSON.parse(plain) as unknown;
        return j && typeof j === 'object' ? (j as Record<string, string>) : {};
      }
      return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private async writeSecrets(secrets: Record<string, string>): Promise<void> {
    const key = await this.secretsKey();
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(Buffer.from(JSON.stringify(secrets), 'utf8')), c.final()]);
    const payload = { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
    await mkdir(dirname(this.secretFile), { recursive: true });
    await writeFile(this.secretFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  async load(): Promise<SettingsFile> {
    if (!existsSync(this.file)) {
      await mkdir(dirname(this.file), { recursive: true });
      const init: SettingsFile = { values: defaults(), secrets: {}, revision: 0, updatedAt: Date.now() };
      await writeFile(this.file, JSON.stringify(init, null, 2), 'utf8');
      await this.writeSecrets({}).catch(() => undefined);
      return init;
    }
    const v = JSON.parse(await readFile(this.file, 'utf8')) as SettingsFile;
    const rawValues = (v.values ?? {}) as Record<string, unknown>;
    // 合并默认值：新版本新增的配置项（如 net.enabled/provider、model.organizer.providerId）
    // 对老设置文件也要立即生效，而不是等用户手动保存一次。
    v.values = { ...defaults(), ...rawValues };
    // 兼容拆分前只有一个 voice.interactPermission 的旧配置：拆成「点语音 / 点歌」后，
    // 老用户原来的选择（尤其是 all）要继承到唱歌，不能悄悄退回仅创建者。
    if (rawValues['song.interactPermission'] === undefined && rawValues['voice.interactPermission'] !== undefined) {
      v.values['song.interactPermission'] = rawValues['voice.interactPermission'];
    }
    const fileSecrets = await this.readSecrets();
    const legacySecrets = v.secrets && typeof v.secrets === 'object' ? (v.secrets as Record<string, string>) : {};
    // 兼容旧版把 secrets 内联在 settings.json 的安装；下次保存会自动迁移到加密文件。
    v.secrets = { ...legacySecrets, ...fileSecrets };
    return v;
  }

  async patch(patch: Record<string, unknown>, expectedRevision?: number): Promise<{ ok: boolean; error?: string; revision?: number }> {
    const cur = await this.load();
    if (typeof expectedRevision === 'number' && expectedRevision !== cur.revision) {
      return { ok: false, error: 'revision_conflict' };
    }
    for (const [k, val] of Object.entries(patch)) {
      const f = FIELDS.find((x) => x.key === k);
      if (!f) return { ok: false, error: `unknown_field:${k}` };
      if (f.write === 'readonly') return { ok: false, error: `readonly:${k}` };
      if (f.type === 'secret') {
        cur.secrets[k] = String(val);
        continue;
      }
      if (f.type === 'number' && typeof val === 'number') {
        if (f.min !== undefined && val < f.min) return { ok: false, error: `below_min:${k}` };
        if (f.max !== undefined && val > f.max) return { ok: false, error: `above_max:${k}` };
      }
      if (f.type === 'select' && f.options && !f.options.some((o) => (typeof o === 'string' ? o === val : o.value === val))) {
        return { ok: false, error: `bad_option:${k}` };
      }
      cur.values[k] = val;
    }
    cur.revision += 1;
    cur.updatedAt = Date.now();
    // 安全：settings.json **绝不能**带 secrets（否则 API Key 会明文落进配置文件/被备份带走）。
    // 密钥只写 secrets.json（权限更严），settings.json 里保留一份空对象以兼容旧读取逻辑。
    const { secrets: _secretOnly, ...persisted } = cur;
    void _secretOnly;
    await writeFile(this.file, JSON.stringify({ ...persisted, secrets: {} }, null, 2), 'utf8');
    await this.writeSecrets(cur.secrets);
    return { ok: true, revision: cur.revision };
  }

  /** 对外视图：密钥只回掩码，绝不回明文 */
  async view(): Promise<{ revision: number; groups: Array<Group & { fields: Array<Omit<Field, 'default'> & { value: unknown }> }> }> {
    const cur = await this.load();
    return {
      revision: cur.revision,
      groups: GROUPS.map((g) => ({
        ...g,
        fields: FIELDS.filter((f) => f.group === g.key).map((f) => {
          const raw = f.type === 'secret' ? maskSecret(cur.secrets[f.key] ?? '') : (cur.values[f.key] ?? f.default);
          return { ...f, default: undefined, value: raw } as Omit<Field, 'default'> & { value: unknown };
        }),
      })),
    };
  }

  /** Agent 侧只读：拿不到 secrets，也拿不到 owner-only 字段的写权 */
  async agentView(): Promise<Record<string, unknown>> {
    const cur = await this.load();
    const out: Record<string, unknown> = {};
    for (const f of FIELDS) {
      if (f.type === 'secret') continue;
      out[f.key] = cur.values[f.key] ?? f.default;
    }
    return out;
  }
}

function defaults(): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const f of FIELDS) {
    if (f.type === 'number') o[f.key] = f.default;
    else o[f.key] = f.default;
  }
  return o;
}

export function maskSecret(s: string): string {
  if (!s) return '';
  if (s.length <= 6) return '******';
  return `${s.slice(0, 3)}${'*'.repeat(Math.max(4, s.length - 6))}${s.slice(-3)}`;
}

/** 配置审计：只记字段名与新旧值的摘要，不记密钥明文 */
export function configDigest(key: string, next: unknown): string {
  const h = createHash('sha256').update(`${key}:${JSON.stringify(next)}`).digest('hex').slice(0, 12);
  return `${key}#${h}`;
}
