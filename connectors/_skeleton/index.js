/**
 * 连接器骨架（复制成 connectors/my-thing 再填）
 *
 * 设计原则：未实现的钩子必须**明确失败**，绝不返回假成功。
 * 这样「复制过去忘了填」的结果是界面上写「不支持」，而不是骗你以为发出去了。
 *
 * 四个钩子按需保留，用不到的删掉，同时把 capabilities 里对应项设成 false。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = join(HERE, 'config.json');

function loadConfig() {
  try {
    if (!existsSync(CONFIG_FILE)) return {};
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

const NA = (fn) => ({
  ok: false,
  reason: 'not_implemented',
  error: `连接器骨架里的 ${fn}() 还没实现：打开 connectors/<你的id>/index.js 填上，再重跑 connector-check。`,
});

export default {
  id: 'my-thing',            /* 必改：跟目录名一致，短横线小写 */
  name: '我的连接器',          /* 必改：给人看的名字 */

  /**
   * 声明你能干什么。填完这里，界面就会跟着变：
   *   publish 里有 video → 视频能发；receive=true → 私信面板出现；feed=true → 刷视频可用。
   * 没实现的能力请写 false / 空数组，别写上去撑面子。
   */
  capabilities() {
    const cfg = loadConfig();
    return {
      publish: [],            // 例：['video','image','text']
      receive: false,         // 要收私信就 true，并实现 inbound + send
      feed: false,            // 要提供内容就 true，并实现 feed
      platforms: [],          // 例：['platform1']，写了控制台才显示对应平台卡
      features: ['skeleton'],
      priority: 0,
      ...(cfg.capabilities ?? {}),
    };
  },

  /** 现在就绪吗：ok=false 时界面显示「已接入 · 未就绪」，detail 会显示在悬停提示里 */
  async health() {
    const cfg = loadConfig();
    const missing = [];
    if (!cfg.publishReady && this.capabilities().publish.length) missing.push('publish 未配置');
    return { ok: missing.length === 0, detail: missing.length ? missing.join('；') : '骨架已加载（功能取决于你填了什么）' };
  },

  /** 发布：把东西交出去。返回回执 { ok, connector, jobId, url?, reason?, error?, evidence?, ms? } */
  async publish(job) {
    const cfg = loadConfig();
    if (!cfg.publishCommand && !cfg.publishHandler) return NA('publish');
    try {
      mkdirSync(cfg.logDir || join(HERE, 'logs'), { recursive: true });
      appendFileSync(
        join(cfg.logDir || join(HERE, 'logs'), 'publish.jsonl'),
        JSON.stringify({ at: Date.now(), kind: job.kind, file: job.file ?? '', files: job.files ?? [], title: job.title ?? '', text: job.text ?? '' }) + '\n',
        'utf8',
      );
    } catch {
      /* 记日志失败不影响回执 */
    }
    // 这里换成你真正的发布动作（调你的 CLI / HTTP / 工具），成功就 ok:true
    return { ok: false, connector: 'my-thing', jobId: job.meta?.jobId ?? '', ...NA('publish'), reason: 'not_implemented' };
  },

  /** 收消息：connect 起来后内核会自动调用它；返回停止函数 */
  // async inbound(emit) {
  //   const timer = setInterval(async () => {
  //     await emit({ uid: 'u1', name: '某人', text: '你好', chat_id: 'u1', scope_type: 'private', platform: 'my-platform' });
  //   }, 3000);
  //   return () => clearInterval(timer);
  // },

  /** 回消息：内核把模型生成的回复交给你 */
  // async send(msg) {
  //   // msg: { platform, chat_id, target_uid, kind:'text', text, reply_to? }
  //   return { ok: true };
  // },

  /** 内容发现：返回 { ok:true, items:[{id,title,text,url,author,cover?,tags?,comments?}] } */
  // async feed(opts) {
  //   // opts: { limit, avoid, platform, interests }
  //   return { ok: false, reason: 'not_implemented' };
  // },
};
