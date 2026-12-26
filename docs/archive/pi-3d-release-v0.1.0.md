# @chengzhiyi/pi-3d v0.1.0 Release Notes

`@chengzhiyi/pi-3d` 是面向 `pi-webapp` 的零侵入 Hosted Plugin v2 本地 Web 3D 交互舞台与动效插件（基于 MIT 协议的 `three@0.174.0`），所有浏览器侧资源均全离线同源打包至 `dist/`，严格满足 `HOSTED_FRAME_CSP`（零外网 CDN、零 `eval`），无需修改 `pi-webapp` 宿主源码。

## 新增功能与核心能力

### 1. 空白舞台与宿主 1:1 视觉统一
- **空白画布优先**：新建舞台默认为空白 3D 工作室画布（`objects: []`），内容完全交由创作者自然语言与 Agent 自由发挥，示例场景收敛至舞台下拉菜单按需开启。
- **主题自动同步**：支持 `background: "auto"` 与 `pi-webapp` 明暗主题令牌（light `#f9fafb`/`#ffffff`/`#4176e6`，dark `#151517`/`#232324`/`#679efe`）1:1 对齐；卡片封面 `artwork.svg` 采用 `174×88` 透明底单色遮罩线稿。
- **Spline 风格悬浮 UI**：全屏画布 + 顶部三组悬浮胶囊、可折叠左侧场景树（Outliner，支持父子层级缩进）、右侧上下文属性面板（Inspector）、右下角交互式 3D 坐标轴视角球（View Gizmo）及可折叠时间轴，适配窄屏分栏。

### 2. 本地 3D 模型导入、内置动画与子部件操控
- **拖拽 / 点击导入本地 3D 模型**：支持 `.glb` / `.gltf` / `.obj` / `.stl`，自动居中、归一化落地到 `y = 0` 并转为 `.glb` 保存至工作区 `scenes/`（`.gltf` 转换自动保留原始动画片段）。
- **GLB 内置动画播放（`THREE.AnimationMixer`）**：导入/加载时自动解析 `glbMeta.animations` 并写入场景元数据；支持在右侧 Inspector 切换动画片段、调节倍速与循环，并通过 `glbAnimation` 字段由 Agent 控制；确定性同步到时间轴与逐帧视频导出。
- **GLB 子部件树与独立操控**：自动索引模型内部命名节点（`glbMeta.subNodes`，如 `Door_FL`、`Hood`、`Wheel_FL`），支持在 Outliner 展开选中或在画布**双击网格**直接附着 TransformControls Gizmo 调整偏移（`subNodeOverrides`）；时间轴关键帧（`tracks`）和环境动效（`ambientMotions`）均支持 `"<objectId>::<subNodeName>"` 语法。

### 3. 点击交互与状态切换（`interactions`）
- **交互模式（`I`）与快捷交互条**：新增 `interactions` 声明式触发器，支持平滑插值 `rotationDelta` / `positionDelta` / `scaleMultiplier` / 材质颜色与自发光 `emissive` / 显隐 / 切换 GLB 动画片段 / 可选镜头推进 `focusCamera`。
- 支持在 **交互模式（`I`）** 下直接点击 3D 部件（含子网格父级穿透与悬停提示）或在画布左下角快捷交互条一键开关（如打开车门、掀开引擎盖、点亮大灯、掀开屋顶等），即使时间轴暂停也能丝滑过渡。

### 4. 渲染稳定性与人机协同保护
- **抗共面 Z-fighting 闪烁与单位图元规范**：未传 `geometry` 时基础图元统一采用标准 `1×1×1` 单位尺寸；新增 `resolveCoplanarDepthOffsets()` 自动检测共面/重叠薄层（如斑马线/路面标线、墙面窗户）并分配硬件 `polygonOffset` 层级；收紧相机视锥（`0.12..300`）并补齐阴影 `normalBias`。
- **人类手调防覆盖锁**：支持锁定主相机与单个物体/GLB 摆位；Agent 调用 `scene3d_patch` 永不静默覆盖已锁定或手调内容，冲突变更通过顶部候选横幅交由用户决定「保留手调 / 应用建议」。
- **确定性高清导出与 `pi-video` 衔接**：一键导出 1080p / 4K 高清 PNG（可选透明背景）与零掉帧 MP4 / WebM 视频（WebCodecs + `mp4-muxer`/`webm-muxer`，`MediaRecorder` 回退）至工作区 `scenes/`，并通过 `scene3d_video_handoff` 生成 OpenFilm `film.html` 片段无缝接入 `@chengzhiyi/pi-video`。

## 6 个 Hosted v2 Agent 工具
- `scene3d_guide`：返回完整 `.pi3d` v1 协议、单位图元规范、抗闪烁指引、GLB 动画/子部件语法与 `interactions` 铰链最佳实践
- `scene3d_read`：读取当前或工作区 `.pi3d` 场景（含锁定状态、`glbMeta`、交互列表与导出记录）
- `scene3d_create`：创建自定义或空白 3D 舞台
- `scene3d_patch`：增量更新场景对象、GLB 动画/子部件覆写、时间轴轨道、环境动效与点击交互
- `scene3d_save`：带 CAS 哈希校验保存 `.pi3d` 到工作区
- `scene3d_video_handoff`：返回已导出媒体路径及 `@chengzhiyi/pi-video` 的 `film.html` 片段

## 验证与发版检查清单
- `pnpm --filter @chengzhiyi/pi-3d build`：通过（6 个受控资源，总计约 1.1 MiB，远低于 64 MiB 上限）
- `pnpm --filter @chengzhiyi/pi-3d check`：`tsc --noEmit` 零错误
- `pnpm --filter @chengzhiyi/pi-3d test`：6/6 单元测试通过（含 Hosted v2 生命周期、锁保护、GLB 子部件关键帧、交互 patch 与分片上传）
- `pnpm --filter @chengzhiyi/pi-3d test:csp`：严格 `HOSTED_FRAME_CSP` 真实 Chromium E2E 通过（含 `.obj` 导入转 `.glb`、锁机位冲突审核、交互栏与交互模式切换、HD PNG 与 MP4 导出，0 外网请求、0 CSP/控制台错误）
- `pnpm pack:check`：全仓 tarball 打包与独立安装验证

## 首次发布到 npm 说明
`@chengzhiyi/pi-3d` 为全新包名（`0.1.0`），合入 `main` 后遵循仓库的首次发版安全流程（见 [docs/ci-staged-first-publication.md](../ci-staged-first-publication.md)）：
1. 可先在本地运行 `pnpm install --frozen-lockfile && pnpm check && pnpm test && pnpm build && pnpm pack:check && pnpm release:prepare`，随后使用具备 2FA 权限的 npm 账号发布 `artifacts/release/chengzhiyi-pi-3d-0.1.0.tgz --access public`；
2. 在 npm 上为 `@chengzhiyi/pi-3d` 配置 Trusted Publisher（GitHub `chengzhiyi/pi-extensions`，工作流 `ci.yml`）；
3. 后续更新合入 `main` 即可由 `.github/workflows/ci.yml` 自动校验并发布。
