# pi-extensions

[pi-webapp](https://github.com/chengzhiyi/pi-webapp) 的官方交互式插件与跨端协议 Monorepo——为开源、本地优先的个人 Agent 工作台提供可插拔的专业创作与工程能力。

[English](README.md) · [包含的包](#包含的包) · [在 pi-webapp 中安装](#在-pi-webapp-中安装) · [开发自定义插件](#开发-hosted-v2-插件) · [本地联调](#本地联调) · [发布流水线](#发布流水线) · [参与贡献](CONTRIBUTING.md)

## 概览

`pi-extensions` 是维护 `@chengzhiyi/pi-web-protocol` 与 `pi-webapp` 官方交互式插件的 pnpm 工作区，所有包严格遵循两条核心原则：

- **宿主零侵入**：插件通过 `@chengzhiyi/pi-web-protocol` 的版本化清单与通用宿主能力自描述接入 `pi-webapp`，不在宿主核心中为单个插件写特判逻辑。
- **全离线与严格 CSP**：Hosted v2 插件将浏览器端 JS、CSS、WASM 与字体完整打入包内 `dist/` 目录，通过 `resources.json` 做 SHA-256 校验，零外网 CDN 请求、Agent 路径零 `eval`。

## 包含的包

### 协议层

| 包名 | 协议范围 | 说明 |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-web-protocol`](packages/protocol/README.md) | Hosted v2 & Web v1 | `pi-webapp` 与独立插件共享的版本化契约：清单声明、iframe 与声明式 JSON UI、会话动作、宿主能力（`ui.overlay`、`session.events`、`voice.broker`）及生命周期规范。 |

### 交互式插件（Hosted v2）

所有 Hosted v2 插件均为按需可选安装，在本地工作区运行并坚持人机协同优先（提供撤销、锁定或冲突审阅，不静默覆盖人工修改）。

| 包名 | 工作台入口 | 核心能力 |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-3d`](packages/3d/README.md) | **3D 舞台（3D Stage）** | 基于 MIT Three.js 的交互式 3D 舞台：空白画布与内置示例、拖入 `.glb`/`.gltf`/`.obj`/`.stl` 模型、GLB 动画与子部件操控、点击交互开关、相机/物体锁定防覆盖、高清 PNG/MP4 导出对接 `pi-video`，以及可选本地 Blender Cycles/EEVEE 离线渲染。 |
| [`@chengzhiyi/pi-pencil`](packages/pencil/README.md) | **OpenPencil** | 基于 WASM 的本地 UI 设计画布（支持 `.fig`/`.jam`/`.pen`/`.drawio`），提供自动布局、组件交互预览、图层锁定、代码导出（JSX/Tailwind/HTML）与工作区 `designs/` 保存。 |
| [`@chengzhiyi/pi-video`](packages/video/README.md) | **视频（OpenFilm）** | 基于 OpenFilm Studio 的多轨编程视频工作区（`film.html` + HTML/3D 素材 + 锁定音轨），支持帧画面审看（`video_look`）与 MP4/MOV/WebM 渲染；需本机安装 `ffmpeg`（首次使用下载约 130 MB 运行时）。 |
| [`@chengzhiyi/pi-excalidraw`](packages/excalidraw/README.md) | **Excalidraw** | 原生 Excalidraw 可编辑架构图与概念草图画布，带 CAS 冲突审阅、工作区 `.excalidraw` 保存及 PNG/SVG 导出。 |
| [`@chengzhiyi/pi-sheets`](packages/sheets/README.md) | **电子表格（Sheets）** | 基于 Apache-2.0 Univer Sheets Core 与 MIT ExcelJS 的本地电子表格插件，支持 `.xlsx`/`.csv`/`.pisheet` 往返、实时 Excel 公式重算及人工编辑单元格自动防覆盖锁。 |
| [`@chengzhiyi/pi-docs`](packages/docs/README.md) | **文档（Docs）** | 基于 BlockNote / Tiptap 的单列专注 Markdown 协作纸面画布：独立 Docs 首页、无损 YAML Frontmatter/H1/Callout 同步、静默自动保存与磁盘冲突恢复、实时悬浮 `π` 球选区上下文及红绿 AI 审阅修订。 |
| [`@chengzhiyi/pi-companion`](packages/companion/README.md) | **3D 语音搭档（3D Companion）** | 基于 MIT Three.js 的角色无关本地 3D 语音搭档：支持自定义 `.vrm`/`.glb` 形象包、桌面透明悬浮窗与页内浮窗（`Alt+Space` 唤起）、经 `voice.broker` 的低延迟 BYOK 双轨语音及实时情绪/口型同步。 |

### Pi 扩展（Web v1）

| 包名 | 工作台入口 | 核心能力 |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-plan-mode`](packages/plan-mode/README.md) | **计划模式（Plan Mode）** | Pi 与 `pi-webapp` 的只读计划模式：提供多题交互式澄清（`ask_user`）、计划审批卡（`submit_plan`）、按次授予的临时执行权限与计划全文预览。 |

## 在 pi-webapp 中安装

普通用户无需克隆或自行构建本仓库：

- **官方目录插件**（3D Stage、OpenPencil、Video、Excalidraw、Sheets、Docs）：打开 `pi-webapp`，进入 **插件 → 官方插件**，点击 **安装** 并 **启用**。
- **社区与可发现 Hosted v2 插件**（如 3D Companion）：在 `pi-webapp` 中进入 **插件 → 发现** 安装，或通过 Pi CLI 安装 npm 包：

```bash
pi install npm:@chengzhiyi/pi-plan-mode
```

关于 `pi-webapp` 的安装方式与桌面端下载，请见 [pi-webapp 官方文档](https://pi.emath.top/zh/)。

## 开发 Hosted v2 插件

你可以在独立仓库中仅依赖 `@chengzhiyi/pi-web-protocol` 开发并发布自己的 `pi-webapp` 插件：

1. 在 `package.json` 中声明 `piWebapp.apiVersion: 2`，提供导出 `createRuntime(context)` 的 ESM 后端入口 `backend.entry` 与经 SHA-256 校验的 `resourcesManifest`（`./dist/resources.json`）。
2. 选择前端模式：
   - **Iframe 模式**（`frontend.mode: "iframe"`）：在 `./dist/` 下随包打包独立前端应用，适合画布、编辑器或 3D 舞台等复杂交互界面。
   - **声明式 UI 模式**（`frontend.mode: "declarative"`）：无需前端构建，由动作 `"ui.render"` 返回 `HostedDeclarativeView` JSON，直接调用宿主原生 UI 组件渲染。
3. 在 `package.json#keywords` 中添加 `"pi-webapp-plugin"`（可补充 `design` / `docs` / `3d` / `video` / `devdata` 等分类词）并完善 `piWebapp.display` 与 `piWebapp.contribution`。`.github/workflows/update-plugin-catalog.yml` 每 6 小时运行 `scripts/build-plugin-catalog.mjs`，将校验通过的 npm 插件索引为 `catalog` 分支的 `catalog.json`，无需向 `pi-webapp` 提 PR 即可出现在 **插件 → 发现** 中。

完整协议契约见 [`@chengzhiyi/pi-web-protocol`](packages/protocol/README.md)，iframe 握手与生命周期细节见 [`packages/excalidraw/FRONTEND.md`](packages/excalidraw/FRONTEND.md)。

## 本地联调

要求 **Node.js 22.19+** 与 **pnpm 10.18.1**，默认与相邻目录中的 `../pi-webapp` 联调。

### 首次准备

```bash
cd ../pi-extensions
pnpm install
pnpm build

cd ../pi-webapp
npm install
npm run build
```

### 联调 Hosted v2 插件

通过 `PI_WEBAPP_HOSTED_DEV_ROOTS`（按系统路径分隔符分隔，macOS/Linux 用 `:`，Windows 用 `;`）指向本地包目录，或将绝对路径写入 `~/.pi/agent/pi-web/hosted-dev.json`：

```bash
cd ../pi-webapp
PI_WEBAPP_HOSTED_DEV_ROOTS=../pi-extensions/packages/3d:../pi-extensions/packages/docs npm run start
```

### 联调 Web v1 插件（`plan-mode`）

终端 1：

```bash
cd ../pi-extensions
pnpm dev
```

终端 2：

```bash
cd ../pi-webapp
PI_WEBAPP_PLUGIN_DEV_ROOTS=../pi-extensions/packages/plan-mode npm run start
```

`PI_WEBAPP_PLUGIN_DEV_ROOTS` 显式信任本地 Web v1 包目录用于开发调试。浏览器 JS/CSS 改动后页面自动刷新，Pi 入口改动后会在当前代理回合空闲时触发 `/web-dev-reload`。若直接在 Pi TUI 中调试，可运行 `pi -e ../pi-extensions/packages/plan-mode -e ./dist/extension.js`，构建后手动执行 `/reload`。

### 排错与校验

- 在 `pi-webapp` 中运行 `npm run status` 查看服务地址，`~/.pi/agent/pi-web/launcher.log` 查看启动日志，`npm run stop` 停止后台服务。
- 修改 `pi-webapp` 宿主 TypeScript 后需重新执行 `npm run build` 并重启服务。
- 提交 PR 前请运行完整校验门禁：

```bash
cd ../pi-extensions
pnpm check && pnpm test && pnpm build && pnpm pack:check
node scripts/knowledge-guard.mjs --check
```

## 发布流水线

- **日常 PR 合入 `alpha`**：`.github/workflows/ci.yml` 执行类型检查、单元/浏览器/CSP 测试、构建、归档校验（`pnpm pack:check`）与独立目录安装测试，不触发 npm 发布。
- **正式发布由 `alpha → main` 晋升**：合入 `main` 后，发布脚本比对各公开包源码指纹与 npm `latest` 的 `piRelease.fingerprint`，仅发布发生变更的包（若 `@chengzhiyi/pi-web-protocol` 变更则级联更新下游依赖包），通过 npm Trusted Publishing（OIDC）自动发布。
- 仅修改仓库级文档（如本根 `README.md`）时只跑 CI 检查，不触发 npm 发包。
- 在本地预览发布计划（不修改文件、不发布）：

```bash
pnpm release:plan
```

首次发包与 2FA 晋升流程见 [docs/ci-staged-first-publication.md](docs/ci-staged-first-publication.md)。

## 文档与架构

- [知识索引（`INDEX.md`）](INDEX.md) — [`docs/`](docs/) 下的活跃架构 ADR、插件方案与发布手册
- [协议文档（`packages/protocol/README.md`）](packages/protocol/README.md) — Hosted v2 与 Web v1 契约规范
- [贡献指南（`CONTRIBUTING.md`）](CONTRIBUTING.md) — 分支工作流、提交规范与验收清单

## 许可证

MIT，详见 [LICENSE](LICENSE)。各子包的第三方依赖版权声明随包附在各自的 `LICENSE`、`NOTICE.txt` 或 `dist/THIRD-PARTY-NOTICES.txt` 中。
