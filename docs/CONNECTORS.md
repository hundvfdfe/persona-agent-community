# 连接器契约（connectors/）

> 只想快点装一个：直接看 [INSTALL-CONNECTOR.md](INSTALL-CONNECTOR.md)（一页作业书，含骨架与验收命令）。

内核只认这一个接口。平台相关的一切都在连接器里，**不在本仓库内**。

## 目录约定

```
connectors/
  <id>/
    index.js        # ESM，默认导出连接器对象
```

加载目录优先级：环境变量 `PERSONA_CONNECTORS_DIR` → 当前工作目录下的 `connectors/`。
一个都没有时，发布会明确返回 `no_connector`，不会假装成功。

## 连接器对象

```js
export default {
  id: 'my-connector',
  name: '显示名',
  default: true,                    // 可选：没有指定连接器时优先用它
  capabilities() {
    return {
      receive: false,               // 能不能把外部消息送进内核（true 时要实现 inbound + send）
      feed: false,                  // 能不能给内核提供内容（true 时要实现 feed）
      publish: ['video', 'image', 'text'],
      features: ['draft', 'schedule', 'manifest'],
      platforms: ['platform1'],        // 可选：你接管哪个平台的界面；不写则该平台卡片隐藏
    };
  },
  async health() {
    return { ok: true, detail: '一句人话' };
  },
  async publish(job) {
    // job: { kind, file, files, text, title, tags, scheduleAt, dryRun, meta }
    // 回执: { ok, connector, jobId, url?, reason?, error?, evidence?, ms? }
    return { ok: true, connector: 'my-connector', jobId: job.meta?.jobId ?? '', url: '…' };
  },
  // 可选：收消息
  // async inbound(emit) { /* emit({ uid, name, text, at }) */ return () => {}; }
};
```

`kind` 只有三种：`video` / `image` / `text`。

### `platforms`：让界面跟着连接器走

控制台里「平台1」「平台2」的卡片和顶栏徽章**默认完全隐藏**，不占位、也不显示"未内置"字样。
只有当某个连接器在 `capabilities().platforms` 里声明了 `platform1` / `platform2`，对应那块才会出现：

| 声明情况 | 界面表现 |
| --- | --- |
| 没有连接器声明 | 卡片与徽章都不渲染 |
| 声明了，`health().ok === true` | 卡片出现，状态「已接入」 |
| 声明了，`health().ok === false` | 卡片出现，状态「已接入 · 未就绪」，悬停显示 `health().detail` |

对应接口：`GET /api/connector/platforms` → `{ ok, platforms: { platform1: { ready, connector, detail } }, connectors: [...] }`。

这样内核里没有一行平台相关代码，界面也不用改：谁接了这个平台，界面才长出来。

### `receive` + `inbound`/`send`：收私信、回私信

```js
capabilities() { return { receive: true, publish: [], platforms: ['platform1'] }; },

async inbound(emit) {
  // 你自己去平台收消息，收到就 emit 给内核；返回一个停止函数
  await emit({ uid: 'u1', name: '某人', text: '在吗', chat_id: 'c1', scope_type: 'private', platform: 'platform1' });
  return () => { /* 断开 */ };
},

async send(msg) {
  // msg: { platform, chat_id, target_uid, kind:'text', text, reply_to? }
  // 把 text 发回平台
  return { ok: true };
},
```

内核会用它自己的模型生成回复（沿用记忆、人格、情绪、上限、禁言时段这些既有机制），
再把回复交给你的 `send`。平台名由你自己传，内核不判断平台。
只实现 `inbound` 不实现 `send` 也能跑，但那就是「只收不回」，启动日志里会写明。

### `feed`：刷视频 / 采素材

```js
capabilities() { return { feed: true, publish: [], platforms: ['platform1'] }; },

async feed(opts) {   // opts: { limit, avoid, platform, interests }
  return { ok: true, items: [
    { id: 'v123', title: '标题', text: '简介/正文', url: 'https://…', author: '作者',
      cover: 'https://…', tags: ['tag'], comments: [{ text: '评论', author: '某人', likes: 3 }] }
  ] };
},
```

内核拿到的内容会走原来那套「看视频 → 写观后感 → 可能发动态」的链路；
`avoid` 是已经看过、不要再返回的 id 列表。没有连接器声明 `feed` 时，刷视频会如实失败（`no_feed_connector`），
不会编一条内容糊弄。

## 内置连接器

### 1. local-folder（默认）

把要发的东西复制到 `outbox/YYYY-MM-DD/`，并在同目录写 `<kind>-<HHMMSS>.json` 清单：

```json
{
  "version": 1, "jobId": "job-…", "kind": "video",
  "title": "…", "text": "…", "tags": [], "scheduleAt": null,
  "files": [{ "src": "…", "dst": "…", "name": "…" }],
  "note": "这是给人工发布的成品；本连接器不会向任何平台发送内容。"
}
```

环境变量：`PERSONA_OUTBOX_DIR`（默认 `<cwd>/outbox`）。不联网、不登录、不碰任何平台。

### 2. command（把你自己的程序接进来）

两种配置方式，**环境变量优先**（有 env 就用 env，否则读配置文件）：

**A. 配置文件（推荐，换机器最省事）**

把 `connectors/command/config.example.json` 复制成 `connectors/command/config.json`，填你自己的命令：

```json
{
  "video": "node /path/to/your-tool.mjs --kind {{kind}} --file {{file}} --title {{title}}",
  "image": "",
  "text": "",
  "timeoutSec": 600,
  "cwd": ""
}
```

- `command` 是通用模板，`video` / `image` / `text` 是分体裁模板（更具体），没配的体裁不会被路由到 command
- `cwd` 留空 = 用启动服务的当前目录；填了就在那个目录下执行（你的工具依赖相对路径时很有用）
- `config.json` 已在 `.gitignore` 里：**每台机器各填各的，永远不会被提交、也不会跟着仓库发出去**

**B. 环境变量**

`PERSONA_PUBLISH_COMMAND` / `PERSONA_PUBLISH_COMMAND_VIDEO` / `_IMAGE` / `_TEXT`，超时 `PERSONA_PUBLISH_TIMEOUT_SEC`。

两种方式都**默认一个都不填**，填什么完全是你自己的选择。
`capabilities()` 只会声明你配了模板的那几种体裁，没配的体裁根本不会被路由过来。

占位符（执行前替换）：

| 占位符 | 含义 |
| --- | --- |
| `{{file}}` | 单个文件绝对路径 |
| `{{files}}` | 多个文件，逗号分隔 |
| `{{kind}}` | video / image / text |
| `{{title}}` `{{text}}` `{{tags}}` | 文案与标签（tags 逗号分隔） |
| `{{scheduleAt}}` | 定时时间（毫秒时间戳，可为空） |
| `{{dryRun}}` | `1` / `0` |
| `{{outbox}}` | outbox 目录绝对路径 |

回执约定：命令的 **stdout 最后一行**如果是一个 JSON 对象，就按它当回执（`{ok,url,...}`）；
否则按退出码判定（0 = 成功）。超时默认 600 秒。

各系统写法（同一份代码，三个系统都能跑，差别只在你填的命令）：

| 系统 | 示例值 |
| --- | --- |
| Windows | `"C:\\Tools\\mytool\\publish.exe" --kind {{kind}} --file {{file}} --title "{{title}}"` |
| macOS / Linux | `/usr/local/bin/mytool --kind {{kind}} --file {{file}} --title "{{title}}"` |

写进 `config.json` 时注意 Windows 路径要用双反斜杠转义（JSON 规则），或者直接写正斜杠 `C:/Tools/...` 也可以。

### 3. 模板（自己写一个）

```powershell
copy connectors\_template connectors\my-thing
# 改 index.js 里的 id / capabilities / publish
```

`_` 开头的目录会被注册表跳过，所以模板放着不影响运行。

## 同时装多个连接器：用 bindings.json 指定谁管哪种体裁

真实情况往往是「一个工具只能发视频、另一个只能发图文」，两个一起装完全没问题，但要明确谁负责什么，
否则两个都声明 `text` 时会按目录名先后来选，结果不可预测。

在 `connectors/bindings.json` 里写（该文件已 gitignore，属于本机配置）：

```json
{
  "video": "my-video-tool",
  "image": "my-image-tool",
  "text": "local-folder"
}
```

规则：

| 情况 | 行为 |
| --- | --- |
| 绑定的连接器存在且声明支持该体裁 | 就用它 |
| 绑定的连接器不存在，或它没声明这个体裁 | **自动回退**到下一个能处理的连接器，回执里带 `note` 说明回退了 |
| 没绑定的体裁 | 按「非 default 优先 → `priority` 大的优先 → default 兜底」自动选 |

想知道最后到底谁在发，看这个接口就行：

```
GET /api/connector/list
→ { connectors: [...], bindings: {...}, routes: { video: "my-video-tool", image: "local-folder", text: "local-folder" } }
```

`routes` 就是「每种体裁当下实际会落到谁」，不用猜。`capabilities()` 里还可以加 `priority: 10`（数字越大越优先），
在没有绑定表时决定顺序。

## 自检（两种方式）

```powershell
# A. 不开控制台，直接用 CLI（读 lib/，改过 src 先 build）
node scripts\connector-check.mjs
node scripts\connector-check.mjs --publish text --real   # 真发一条

# B. 走 HTTP
curl -X POST -H "x-persona-token: <token>" http://127.0.0.1:7432/api/connector/doctor
```

返回里 `checks` 五项：`loaded / capabilities / health / receiptShape / published`。
`ok:true` 表示加载、健康检查、回执形状、真实产出全都通了。

## 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/connector/list` | 列出连接器与能力、健康状态 |
| POST | `/api/connector/doctor` | 三步自检（可带 `{ "id": "…" }` 指定） |
| POST | `/api/connector/publish` | 发布一条任务（`{kind,file,files,text,title,tags,dryRun}`） |
| GET | `/api/connector/jobs` | 最近任务回执（内存里保留 200 条） |

## 写连接器时请守住这条线

本仓库只提供插座。**插座里不该出现**：平台接口签名、风控/验证码规避、批量私信、
自动登录凭据保存。这些一旦写进仓库，风险就从使用者转移到了仓库作者身上。
