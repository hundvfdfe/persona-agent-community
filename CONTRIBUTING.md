# 贡献指南（CONTRIBUTING）

感谢愿意帮忙。这个项目是**本地优先**的陪伴型 Agent，改动的第一原则是：不要让它偷偷把用户数据传出去。

## 开始之前

- Node.js **22.19+ 或 24+**（零运行时依赖，`npm install` 可跳过）
- 不要提交任何运行数据：`persona-agent-data/`、`runtime/`、`outbox/`、`tmp/`、`*.log`、`*.bak`、`settings.secrets.json`、`connectors/*/config.json`、`connectors/bindings.json`、二维码截图、聊天记录。`.gitignore` 已覆盖，提交前请用 `git status --short` 自查。
- 不要提交角色参考图、表情包素材或任何图片资产（如 `src/assets/comfy/ref-persona*.png`）。
- **不要**提交任何平台的自动化实现（登录、发布、私信、评论、风控规避）。平台接入请写成 `connectors/` 下的独立连接器。

## 本地跑起来

```bash
node scripts/build.js         # src/*.ts -> lib/
node scripts/typecheck.mjs    # 语法门（不是类型检查）
node lib/cli.js serve --port 7432 --root ../pa-data --no-open
```

控制台地址和 token 在数据目录 `runtime/console-token.txt`。

## 提交前必须过

```bash
node scripts/build.js
node scripts/typecheck.mjs
node test/sleep-gate-check.ts
node test/embedding-index-check.ts
node scripts/connector-check.mjs
```

发布物一律用 `node scripts/pack-community.mjs` 生成（白名单 `lib/ connectors/ docs/ + README / LICENSE / ACCEPTABLE_USE / THIRD_PARTY_NOTICES / package.json`），**不要压缩整个目录**。

## PR 约定

- 一个 PR 只做一件事；行为变化请同步更新 README。
- 新增对外接口必须走 token 鉴权，默认只监听 `127.0.0.1`。
- 不引入闭源模型权重、破解工具、绕过平台风控的实现、或任何平台专用 SDK。
- 新增第三方代码/素材必须同步更新 `THIRD_PARTY_NOTICES.md`。
- 提交信息用中文或英文都行，写清"改了什么/为什么"。

## 许可

- 内核（`src/`、`lib/`、`scripts/`）按 **AGPL-3.0-or-later** 提交；
- 连接器（`connectors/`）与文档（`docs/`）按 **MIT** 提交。

## 安全

漏洞不要开公开 Issue，见 [SECURITY.md](SECURITY.md)。