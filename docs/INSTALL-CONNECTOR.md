# 装一个连接器（一页给 AI 的作业书）

> 目标：让这台机器上的天枢能「发布 / 收私信 / 看视频」，办法是往 `connectors/` 放连接器。
> 仓库本身不含任何平台实现，也不提供工具下载地址；工具从哪来由使用者决定。

## 第 0 步：先确认底子是好的

```powershell
node -v                      # 需要 22.19+ 或 24+
node scripts\connector-check.mjs
```

期望最后两行是 `✔ local-folder` 和 `✔ doctor：… 结果 ok`。
这一步不过，先别装连接器。

## 第 1 步：从骨架开始

```powershell
Copy-Item connectors\_skeleton connectors\my-thing -Recurse
Copy-Item connectors\my-thing\config.example.json connectors\my-thing\config.json
```

然后只改两个地方：

1. `connectors\my-thing\index.js` 的 `id` 和 `name`
2. `connectors\my-thing\config.json` 里填本机的东西

**实现了几项，才在 `capabilities()` 里声明几项。** 没实现的钩子骨架会返回 `not_implemented`，
界面会如实显示「不支持 / 未就绪」——这是有意设计的，别为了好看写假声明。

## 第 2 步：按你要的能力填钩子

| 想要 | 写什么 | 返回什么 |
| --- | --- | --- |
| 发视频/图文/文字 | `capabilities().publish = ['video','image','text']` + `publish(job)` | `{ ok, connector, jobId, url?, reason? }` |
| 收私信 | `capabilities().receive = true` + `inbound(emit)` + `send(msg)` | `inbound` 返回停止函数；`send` 返回 `{ok}` |
| 看视频/采素材 | `capabilities().feed = true` + `feed(opts)` | `{ ok:true, items:[{id,title,text,url,author}] }` |
| 让控制台出现平台1卡 | `capabilities().platforms = ['platform1']` | — |

`job` 里有什么：`kind / file / files / text / title / tags / scheduleAt / dryRun / meta`
`opts` 里有什么：`limit / avoid`（已看过别重复返回的 id）/ `platform / interests`
`emit` 推什么：`{ uid, name, text, chat_id, scope_type, msg_id, platform }`

## 第 3 步：装进 connectors/

```powershell
node scripts\install-connector.mjs --from <你做好的目录> --id my-thing
```

它会：复制 → 加载 → 读能力 → 跑健康检查 → 打印等级（L0–L4）和缺什么。
**加载失败会拒绝安装**（不会留半成品）；加载通过但功能没实现，会明确打印「未就绪 / not_implemented」，由你决定要不要继续填。

想指定谁管哪种体裁：

```powershell
node scripts\install-connector.mjs --from .\my-video-tool --id my-video --bind video:my-video,text:local-folder
```

## 第 4 步：验收（四项，全过才算装上）

```powershell
# 1) 列表里能看到它，且不是 not_implemented
node scripts\connector-check.mjs

# 2) 起控制台
node lib\cli.js serve --port 7432 --root <数据目录>
# 打开 http://127.0.0.1:7432/?token=<runtime\console-token.txt 里那串>

# 3) 连接页：平台卡出现（如果声明了 platforms），三行能力写「支持」
# 4) 点一次真实动作：发布一条 / 收一条私信 / 刷一条视频
```

看接口返回更快：

```powershell
$h = @{ 'x-persona-token' = (Get-Content <数据目录>\runtime\console-token.txt -Raw).Trim() }
Invoke-RestMethod http://127.0.0.1:7432/api/connector/list -Headers $h | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:7432/api/connector/platforms -Headers $h | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:7432/api/connector/publish -Method Post -Headers $h -ContentType 'application/json' -Body '{"kind":"text","text":"自检"}'
```

`/api/connector/list` 里的 `routes` 会告诉你每种体裁现在归谁；`/api/connector/platforms` 的 `caps`
会告诉你「有没有人能收消息 / 有没有人能提供内容」。

## 失败怎么判断（别自我安慰）

| 现象 | 含义 | 怎么办 |
| --- | --- | --- |
| `reason: not_implemented` | 钩子还是骨架 | 把那个钩子实现了 |
| `reason: no_capable_connector` | 没人声明这个体裁 | 在 `capabilities().publish` 里补上 |
| `health.ok === false` | 工具没就绪（路径错、没登录） | 看 `detail`，先让 `health()` 返回 ok |
| 界面「支持」但点了报错 | 声明了没实现 | 检查 `publish/feed` 的返回是不是真 `ok:true` |
| 私信收不到 | 没实现 `inbound`，或平台没推 | 看启动日志有没有「收消息已接管：xxx(收发)」 |

## 不要做的事

- 不要让 `publish` 在没真发出去时返回 `ok:true`（用户会以为发了）
- 不要把账号、Cookie、密钥写进 `index.js`（放 `config.json`，它已被 gitignore）
- 不要在仓库里塞平台实现（这会让整个项目从「工具」变成「平台客户端」，风险全落到仓库作者身上）
