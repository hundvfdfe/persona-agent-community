# 常见问题（FAQ）

## 模型从哪来？要多大显存？

本仓库**不含任何模型权重**，也不提供下载。你需要自己准备：

- **语言模型**：LM Studio / Ollama 本地跑（16GB 显存可跑 27B 级 4-bit 量化），或在线 API（自己填 Key）
- **出图 / 出视频**：自己的 ComfyUI（`comfy.enabled=true` + ComfyUI 地址）
- **语音**：自己的本地 TTS HTTP 服务
- 模型各自遵守其许可证（例如部分视频模型有商业使用限制）

## 为什么我看不到平台1/平台2/平台3/平台4的连接？配置项还在但点不动？

社区版**不含任何平台的登录/发布/私信/评论区实现**。控制台/设置里若出现相关字样或配置项，只是历史兼容的空壳占位，调用会返回 `platform_not_available`。

需要把内容发出去：要么用默认的 `local-folder` 连接器写进 `outbox/` 自己发，要么按 [docs/CONNECTORS.md](CONNECTORS.md) 写你自己的连接器（`connectors/`，MIT，可闭源）。

## 数据存在哪？

全部在你的本机数据目录（`--root` 指定的路径），默认 `~/.persona-agent`。仓库和分发包里不含任何用户数据。

## 为什么是 AGPL + MIT 双许可？

- 内核（`src/`、`lib/`、`scripts/`）AGPL-3.0-or-later：防止有人拿内核改一改闭源变现；改了再分发或做成联网服务就必须公开源码。
- 连接器（`connectors/`）与文档（`docs/`）MIT：连接器是用户自己的东西，不强传染。

## 需要 Node 什么版本？有依赖吗？

Node.js **22.19+ 或 24+**，**零运行时依赖**（`package.json` 的 `dependencies` 为空）。

## 更新日志在哪？

见 [CHANGELOG.md](../CHANGELOG.md)。