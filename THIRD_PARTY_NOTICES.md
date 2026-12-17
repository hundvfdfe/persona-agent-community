# 第三方组件与许可证声明

本项目采用**双许可**（见 [`README.md`](./README.md) 与 [`ACCEPTABLE_USE.md`](./ACCEPTABLE_USE.md)）：

- **内核**（`src/`、`lib/`、`scripts/`）以 **AGPL-3.0-or-later** 发布，全文见仓库根目录的 [`LICENSE`](./LICENSE)；
- **连接器**（`connectors/`）与**文档**（`docs/`）以 **MIT** 发布，全文见 [`connectors/LICENSE`](./connectors/LICENSE)。

本文件只汇总**第三方组件**的版权与许可，不改变任何组件的原许可条款。

---

## 一、随包分发的 JS 库（`src/vendor/`，构建时拷到 `lib/vendor/`）

控制台页面（`src/console.html`）离线加载这三个文件，不走 CDN，因此它们会被打进分发包。文件内保留原始版权头。

| 文件 | 组件 | 版本 | 许可证 | 上游 |
| --- | --- | --- | --- | --- |
| `src/vendor/pixi.min.js` | PixiJS | v8.6.6 | MIT | <https://pixijs.com> |
| `src/vendor/d3.min.js` | D3.js | v7.9.0 | ISC | <https://d3js.org> |
| `src/vendor/qrcode.min.js` | qrcode-generator（kazuhikoarase） | 文件内未标注版本号，1.x 系列 | MIT | <https://github.com/kazuhikoarase/qrcode-generator> |

- **PixiJS**：文件头注释原文为 `PixiJS - v8.6.6 … PixiJS is licensed under the MIT License`。MIT 全文见上游仓库。
- **D3.js**：文件头注释原文为 `// https://d3js.org v7.9.0 Copyright 2010-2023 Mike Bostock`。D3 使用 ISC 许可证，全文见上游仓库；分发时保留该版权注释即可。
- **qrcode-generator**：压缩文件内没有版本号注释，按 `var QRCode;!function(){…}` 的导出形态可确认是 kazuhikoarase/qrcode-generator。MIT 全文见上游仓库。

## 二、npm 运行期依赖

**无。** `package.json` 的 `dependencies` 为空，本仓库零运行时依赖，不会安装或引入任何 npm 包。

## 三、可选的第三方运行时（用户自行安装，本项目不随包分发）

下列组件不是本项目的依赖，也不在分发包里；缺省不装时相关功能会降级并给出提示。

- **Node.js**（必需）：运行时环境，MIT 风格的许可证，见 <https://nodejs.org>。
- **ffmpeg**（可选）：音视频转码；按具体构建可能是 LGPL/GPL，见 <https://ffmpeg.org/legal.html>。
- **Python**（可选）：部分本地语音/图像能力；PSF License，见 <https://www.python.org>。
- **本机模型运行时与模型权重**（可选）：LM Studio / Ollama / ComfyUI 等，以及你自行下载的语言、图像、视频、语音模型；各自遵守其许可证，本项目不附带也不代下。

## 四、已移出、不再随包分发的组件与素材（社区版）

以下内容在早期版本或内部版中存在，**社区版仓库与分发包中均已移除，不包含其代码、配置或数据**：

- **平台连接与平台自动化实现**（各第三方平台的登录、发布、私信、评论区、刷视频、风控规避、协议桥等）：全部不在本仓库与分发包内；社区版只保留「平台未接入」的占位返回与通用 `connectors/` 接口，平台的接入由使用者用自己写的连接器完成。
- **第三方平台工具包、SDK、协议端、浏览器自动化脚本及其数据目录**。
- **非商用许可（CC BY-NC-SA 4.0）的第三方表情包素材**：仓库内不再保留这些素材，只留 `src/assets/stickers/README.md` 说明；运行时读取的是用户本地表情库。
- 早期原型阶段参考过、但当前仓库与分发包中均不包含其代码的开源项目。

## 五、人格预设中的名称说明

`src/presets/xingxi.json`（"星汐 / 大肥鱼"）、`src/presets/claude.json`（"小C / Claude 大小姐"）及其他预设中的角色设定，均为面向公开社区文化的**同人拟人化文字设定**，用于演示人格系统可配置，**不代表任何公司、产品或其官方立场，也未获得任何授权或存在关联**。相关名称与商标归各自权利人所有。若权利人认为不妥，提出后会立即更名或移除。其余预设为原创设定。

## 六、报告许可证问题

若你认为本项目遗漏了某个组件的署名/许可声明，请在仓库提交 issue，说明文件路径与上游项目，我们会补上声明或移除相关内容。