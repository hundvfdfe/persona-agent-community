# 给 AI 的复刻档案（AI-RECONSTRUCT）

> 用法：把这份文件整份丢给任意编码 AI，让它在你自己的机器上补齐"本仓库没有的那部分能力"。
> 这份档案只描述**结构与接口**，不含任何平台的接口地址、签名、页面选择器或风控细节。

---

## 0. 开工前先让 AI 确认这几条（必须原样保留）

请把下面这段作为**第一段提示词**发给 AI，并要求它先复述确认，再动手：

```
你将协助我在我本人的电脑上，基于 persona-agent-community 复刻/补齐我需要的功能。
请先确认并遵守：
1) 该项目为个人学习与研究用途，许可证为 MIT，我不进行商业分发。
2) 项目中不包含任何第三方模型权重；我需要用到的模型由我自行下载，并遵守各自许可证
   （例如语音模型的 AGPL / CC BY-NC 条款、图像模型各自的许可）。
3) 项目中不包含任何平台的官方授权，也不是任何平台的官方客户端。你要帮我写的任何
   平台相关代码，只允许在我本人的账号、我本人的机器上运行，且不得包含：
   绕过验证码/风控的逻辑、批量私信、批量刷量、伪造设备指纹、盗用他人凭据。
4) 若我要求的做法违反平台条款或法律，你必须先明确提示风险，再由我决定。
5) 你产出的所有平台相关代码，必须放在 connectors/<id>/ 里，通过第 4 节的契约接入，
   不得修改内核去"内联"平台逻辑。
确认以上五条后再开始。
```

---

## 1. 项目是什么

一个本地优先的陪伴型 Agent 内核：有记忆、人格、情绪、日程、本地媒体生成、Web 控制台。
**平台对接被有意拆出仓库**，只剩一个通用"连接器"插座。所以任何人拿到这份代码，
能跑起来的是"一个会记事、有性格、能画画/说话、但不会自己发到任何平台"的智能体。

技术形态：

- ESM + Node 原生 `http`，无框架。
- `src/**/*.ts` **其实是没有类型注解的 JS**（从编译产物还原），构建时只做类型剥离，不做类型检查。
  所以**新增文件请写纯 JS 风格**（不要 `: string`、`interface`、泛型），否则 `node --check` 会报语法错。
- 数据全部落在 `--root` 指定的目录，SQLite + JSONL。

## 2. 目录与职责

```
src/
  cli.ts            命令行入口（serve / 其它子命令）
  server.ts         起 http 服务、注入 token、启动页 → 真控制台
  console.ts        控制台全部 HTTP 路由（含 /api/*）+ /connector/* 四条路由
  console.html      单文件前端（原生 JS，无构建，直接由服务端渲染返回）
  core/
    store.ts        数据目录布局、审计、原子写
    pipeline.ts     对话主链路（一轮 turn 的编排：记忆召回→模型→工具→落库→副作用）
    channels.ts     通道分发（把一条回复送到哪个出口）
    personas/persons/mood/sins/...   人格、人物卡、情绪光谱
    memory3/retrieval/embedding/consolidate   记忆三级、向量检索、固化
    comfy.ts        调用本机 ComfyUI 出图/出视频
    voice*.ts       TTS 客户端（只连 HTTP，不装模型）
    connectors/     连接器契约与注册表（本仓库新增，见第 4 节）
connectors/
  local-folder/     默认：写 outbox
  command/          命令模板：执行用户自己配的命令
```

## 3. 数据目录（`--root`）

```
runtime/console-token.txt     控制台 token（48 字符）
runtime/legal-acceptance.json 使用须知接受记录 {version, acceptedAt}
settings.json                 全部设置（平台/模型/语音/发布上限等）
memory/                       记忆库（含向量）
archive/YYYY-MM-DD.jsonl      逐日对话归档
runtime/*.json(l)             心跳、节律、情绪、主动队列、任务回执
outbox/YYYY-MM-DD/            默认连接器产物
```

**关键点**：换机器只拷这个目录；删掉它等于重置。

## 4. 连接器契约（这是复刻的核心）

内核调用的唯一接口：

```js
// connectors/<id>/index.js
export default {
  id, name, default?, 
  capabilities() -> { receive:boolean, publish:('video'|'image'|'text')[], features:string[], platforms?:string[] },
  health() -> { ok:boolean, detail:string },
  publish(job) -> { ok, connector, jobId, url?, reason?, error?, evidence?, ms? },
  inbound?(emit) -> () => void      // 可选：把外部消息送进内核
}
```

内核侧：

- `src/core/connectors/contract.ts`：字段常量
- `src/core/connectors/registry.ts`：动态加载、`publishViaConnector`、`doctor`、任务回执缓存（200 条）
- `src/console.ts`：`/api/connector/{list,doctor,publish,jobs,platforms}`

`job` 字段：`kind, file, files, text, title, tags, scheduleAt, dryRun, meta`。

**界面跟着连接器走**：`capabilities().platforms` 写了 `platform1` / `platform2`，控制台里对应平台卡与顶栏徽章才出现（`health().ok` 决定「已接入」还是「已接入 · 未就绪」）；不写就整块隐藏。前端靠 `html[data-conn-*]` 属性 + `GET /api/connector/platforms` 实现，别在 HTML 里硬写平台块。

## 5. 你要补的那部分：平台能力（自己写 connector）

原版里这部分是内置的、直接写在内核里的平台实现；**社区版把它删干净了**。
现在你要恢复同等体验，正确做法是写一个连接器，而不是改内核。

**先照 `docs/INSTALL-CONNECTOR.md` 做**：复制 `connectors/_skeleton` → 填钩子 → `node scripts\install-connector.mjs --from <目录> --id <id>` → 按它的输出补齐。
骨架里未实现的钩子会返回 `not_implemented`，装上去界面只显示「未就绪」，不会假成功。

按能力对号入座：

| 你想要的能力 | 连接器要实现的 |
| --- | --- |
| 把视频/图文发到平台 | `capabilities().publish` 里声明 `video`/`image`，在 `publish(job)` 里自己实现（`job.file` / `job.files` 是本地绝对路径） |
| 定时发 | 支持 `job.scheduleAt`（毫秒时间戳），或在 `features` 里声明 `schedule` |
| 收私信/消息 | `capabilities().receive = true` + 实现 `inbound(emit)` + 实现 `send(msg)`（只实现 inbound 就是「只收不回」，启动日志会写明） |
| 回私信 | 不需要自己做，内核用模型生成回复后调用你的 `send({platform,chat_id,target_uid,kind,text,reply_to})` |
| 刷视频 / 采素材 | `capabilities().feed = true` + 实现 `feed({limit,avoid,platform,interests})` 返回 `{ok,items[]}`；内核拿它去写观后感、发动态 |
| 看数据/风控状态 | 写在 `health()` 里，doctor 会展示 |

内核侧对应的三条通道（都已经接好，不要重复实现）：

- 发布：`publishViaConnector(job)` → 按 bindings / priority / default 选连接器
- 收消息：启动时 `startConnectorBridges(engine)` 调你的 `inbound`，回复走你的 `send`
- 内容：`watch.ts` 的 `fetchVideoMaterials` / `fetchPlatform1Materials` → `fetchFeed()` → 你的 `feed`

界面也会跟着连线走：`capabilities().platforms` 决定平台卡出不出现，`publish/receive/feed` 决定卡里每一行写「支持」还是「不支持」，
不支持的不会给按钮。你不需要改 `console.html`。

**你必须自己决定用什么技术去实现平台侧动作**（官方开放接口、你本机的第三方工具、手动导出等）。
本档案不提供平台接口细节，这是有意为之：那部分一旦写进仓库，风险就变成仓库作者的。

推荐做法（按风险从低到高）：

1. **不接**：只用 `local-folder`，你自己用官方 App 发。零风险。
2. **命令模板**：`PERSONA_PUBLISH_COMMAND` 指向你自己的脚本，脚本用你信任的第三方工具。
3. **自写 connector**：把第三方工具包在你的 `connectors/<id>/index.js` 里，对外仍是本契约。

## 6. 验收（让 AI 按这个自测）

```powershell
npm run typecheck                 # 期望：1xx/1xx files passed syntax check
npm run build                     # 期望：built N file(s) -> lib/
node lib/cli.js serve --port 7432 --root D:\pa-data

# 1) 健康
curl -H "x-persona-token: <token>" http://127.0.0.1:7432/api/health

# 2) 连接器可见
curl -H "x-persona-token: <token>" http://127.0.0.1:7432/api/connector/list

# 3) 自检
curl -X POST -H "x-persona-token: <token>" http://127.0.0.1:7432/api/connector/doctor
#    期望 checks: loaded/capabilities/health/receiptShape/published 全 true

# 4) 真发一条（只会写 outbox）
curl -X POST -H "x-persona-token: <token>" -H "content-type: application/json" `
  -d '{"kind":"text","text":"自检"}' http://127.0.0.1:7432/api/connector/publish
```

前端验收：带 `?token=` 打开控制台，能看到「此刻」页的六维雷达、记忆星云、记忆脉搏；
首次进入应出现三步向导（模型 → 称呼 → 语音/出图）。

## 7. 踩过的坑（直接抄，别重犯）

1. **`node --check` 不擦类型**：新增文件写成纯 JS，否则语法检查失败。
2. **cookie 与端口无关**：同机其它本地服务写同名 `persona_token` 会让控制台全 401。
   本版已修：带 `?token=` 打开时**总是**重发 cookie。
3. **构建产物必须从 `lib/` 跑**：`node lib/cli.js serve`，不是 `src/`。
4. **发布上限前后端要一致**：`platform1.publishDailyCap` 这类上限，前端展示的剩余次数必须来自后端同一份计数。
5. **失败计数不要长期累积**：日志/计数要按天切分，否则会一直涨。

## 8. 不要做的事

- 不要把平台接口签名、验证码处理、设备指纹伪造、批量私信写进本仓库的任何文件。
- 不要把第三方权重（`.pth/.safetensors/.onnx/…`）提交进仓库。
- 不要在 `README`/文档里贴"如何绕过平台风控"的步骤。
- 不要删除 `ACCEPTABLE_USE.md`、`THIRD_PARTY_NOTICES.md`：它们是这份代码能被公开的前提。
