# 连接器骨架（复制即用）

这个目录名以 `_` 开头，注册表会跳过它，放着不会影响运行。

## 三步

```powershell
# 1) 复制
Copy-Item connectors\_skeleton connectors\my-thing -Recurse

# 2) 改两个地方
#    index.js 里的 id / name
#    config.example.json → config.json（本机配置，不会被提交）

# 3) 自检（不开控制台也能跑）
node scripts\connector-check.mjs
```

## 填什么

| 你想让它干的事 | 改哪里 |
| --- | --- |
| 发内容 | `capabilities().publish` 写 `['video','image','text']` 里的几项；`publish(job)` 里换成你真正的调用 |
| 收私信 | `capabilities().receive = true`；实现 `inbound(emit)` 和 `send(msg)` |
| 提供内容（刷视频用） | `capabilities().feed = true`；实现 `feed(opts)` 返回 `{ok:true, items:[...]}` |
| 让控制台显示平台卡 | `capabilities().platforms = ['platform1']` |

**没实现的能力就别声明。** 骨架里的钩子默认返回 `not_implemented`，声明了却没实现，
界面会如实显示「不支持 / 未就绪」，不会给你假成功。

## 安装到别的目录

```powershell
node scripts\install-connector.mjs --from .\my-connector-src --id my-thing --bind text:my-thing
```
