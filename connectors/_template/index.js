/**
 * 连接器模板（目录名以 _ 开头，注册表会跳过，不会真的加载）
 *
 * 复制成 connectors/my-thing 再改。四个钩子按需实现，没用到的删掉即可：
 *   publish(job)   发布（capabilities().publish 里声明体裁）
 *   inbound(emit)  收消息（capabilities().receive = true，配合 send）
 *   send(msg)      把回复发回平台
 *   feed(opts)     把内容交给内核（capabilities().feed = true，用于刷视频/素材）
 *
 * 这里没有任何平台名、接口地址、登录方式——那些由你自己填。
 */
export default {
  id: 'my-connector',
  name: '显示名',
  // default: true,   // 可选：没有绑定时的兜底（一般是 local-folder）

  capabilities() {
    return {
      publish: ['text'],        // video / image / text，能给几种写几种
      receive: false,           // 要收私信就设 true，并实现 inbound + send
      feed: false,              // 要给内核提供内容就设 true，并实现 feed
      platforms: [],            // 写了 platform1 / platform2，控制台对应卡片才出现
      features: ['template'],
      priority: 0,              // 数字越大越优先（没有 bindings.json 时用它排序）
    };
  },

  async health() {
    return { ok: true, detail: '一句人话：现在能不能用、缺什么' };
  },

  async publish(job) {
    // job: { kind, file, files, text, title, tags, scheduleAt, dryRun, meta }
    // 回执: { ok, connector, jobId, url?, reason?, error?, evidence?, ms? }
    return { ok: true, connector: 'my-connector', jobId: job.meta?.jobId ?? '', url: '', reason: 'template' };
  },

  // —— 收消息（receive: true 时才需要）——
  // async inbound(emit) {
  //   // 你自己从平台收消息，收到就 emit；返回一个停止函数
  //   const timer = setInterval(() => {
  //     void emit({ uid: 'u1', name: '某人', text: '你好', chat_id: 'c1', scope_type: 'private', platform: 'my-platform' });
  //   }, 5000);
  //   return () => clearInterval(timer);
  // },
  // async send(msg) {
  //   // msg: { platform, chat_id, target_uid, kind, text, reply_to? }
  //   return { ok: true };
  // },

  // —— 内容发现（feed: true 时才需要）——
  // async feed(opts) {
  //   // opts: { limit, avoid, platform, interests }
  //   return { ok: true, items: [{ id: 'v1', title: '标题', text: '简介', url: 'https://…', author: '作者', tags: [], comments: [] }] };
  // },
};
