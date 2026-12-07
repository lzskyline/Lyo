# Spec 015: Android 端 Tauri v2 构建与多端渲染一致（Spike ⑤、阅读与速记 UI、Share Intent、IME 矩阵）

- **Feature**: `F-015`
- **阶段**: P4（主控架构设计 / GPT-6.2 Sol 实施 / 主控审查与门禁验收）
- **状态**: in_progress
- **依赖**: `F-013`（容灾备份闭环，已 done）
- **关联 ADR**: `docs/adr/0016-android-tauri-mobile-and-parity.md`

## 1. 背景与目标

本期在保持 macOS / Windows 架构兼容与多端高一致性的前提下，完成 Lyo Android 端核心架构、阅读与速记 UI、系统分享接入（Share Intent）、Android IME 矩阵加固、Tauri v2 Android 构建配置与发布/CI 链路。

核心设计目标：
1. **高性能与多端解析渲染一致（最高优先级）**：macOS / Windows / Android 共享同一套 `@lyo/doc-schema`、ProseMirror + Loro `1.19.1`、`ClipboardNormalizer`、`lyo-core` Rust 序列化、KaTeX 本地字体 HTML 渲染、Mermaid 纯 SVG 渲染（`htmlLabels: false`）与 PlantUML 隔离沙箱，消除字族、公式、图表和正文解析差异。
2. **快速离线阅读与轻量速记体验**：16px 移动端正文、安全区（`safe-area-inset-*`）适配、≥44px 触控热区、底部阅读/速记导航栏与跟随 `visualViewport` 的软键盘快捷格式栏，零悬停死角。
3. **Android IME 稳定编辑**：系统覆盖 Gboard、搜狗、百度、三星输入法在 Android WebView 中的 `keyCode === 229`、`insertFromComposition`、`insertParagraph`/`deleteContentBackward` 及组合期间远端 CRDT 暂缓应用。
4. **离线 Share Intent → 收集箱闭环**：从外部应用分享文字、链接、图片或文件至 Lyo，完全离线原子写入「收集箱」新子页面（不破坏单一写者与零丢数红线）。
5. **Android APK 发布与 CI 闭环**：Tauri v2 mobile 库产物配置、平台拆分 Capability、Android 专属 CSP 与 `rustls` TLS、`scripts/release-android.mjs`、`just release android` 及 GitHub Actions `build-android` job。

## 2. 非目标

- 不继续推进 Windows（`F-014`）专属工作，保持 `F-014` 现状不变。
- 不修改 `packages/doc-schema/schema.json`、同步线协议或既有 SQLite 迁移文件。
- 不在生产 Rust 代码中引入任何 `unsafe`、`unwrap`/`expect`/`panic`/`indexing_slicing`。
- 不将 Mermaid、PlantUML、KaTeX、lowlight/highlight.js 引入首屏启动静态依赖图（离线与启动预算红线不变，前端产物体积 ≤ 40 MiB）。
- 不做 iOS 端适配，不做 Google Play 上架签名托管（沿用自签 APK + 更新清单 SHA-256 机制）。

## 3. 架构契约与接口设计

### 3.1 多端解析渲染一致契约
- `packages/design-tokens/tokens.json`（仅加法）：
  - `fonts.android`: `"Noto Sans CJK SC, Noto Sans CJK, Roboto, sans-serif"`
  - `ui.font.ui`: 追加 `Noto Sans CJK SC, Noto Sans CJK, Roboto`
  - `ui.size`: 新增 `touch-target: "44px"`、`mobile-bar: "52px"`、`mobile-toolbar: "44px"`、`mobile-doc-pad-inline: "16px"`
  - 执行 `just gen-tokens` 同步生成产物。
- `packages/editor/src/editor.css`：`.editor` 与 `.lyo-editor` 字体改用 `var(--lyo-font-ui)`；`:root[data-platform="android"]` 切换 `--lyo-font-ui: var(--lyo-font-android)` 与 `--lyo-font-size-body: var(--lyo-font-size-mobile-body)`；表格 `.tableWrapper` 与代码块具备移动端横向滚动而不撑破视口。
- `packages/diagrams/src/index.ts`：`mermaidTheme` 默认 `fontFamily` 改用 `tokens["font-ui"]`（消除硬编码 `font-macos`）；`plantumlSkin` 明确无衬线字体回退；保持 `htmlLabels: false` 及 PlantUML `js-fallback`。
- `packages/editor/src/mathView.ts`：保持 KaTeX `output: "htmlAndMathml"` 与本地字体，同时为触控端支持单击进入/退出公式编辑（不再仅依赖 `dblclick`）。

### 3.2 平台判定与移动端宿主保护
- `packages/ui/src/platform.ts`：
  - `Platform = "macos" | "windows" | "android" | "linux" | "unknown"`；
  - `detectPlatform(nav)` 必须在判定 `"linux"` **之前**跨 `userAgentData?.platform` 与 `userAgent` 识别 `"android"`（避免 Android WebView 的 `platform: "Linux aarch64"` 被误判为 `linux`）；
  - 导出 `isAndroidPlatform(platform)`、`isMobilePlatform(platform)`、`defaultDeviceName(platform)`（`Mac` / `Windows` / `Android` / `Linux`）。
- `apps/lyo-app/index.html`：`<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />`。
- `apps/lyo-app/src/main.tsx`：
  - Android 上 `TauriHostBridge` 不绑定 `@tauri-apps/api/menu` 的 `showNativeContextMenu`，交由 UI 层 DOM 菜单接管；
  - `registerCloseGuard` 在 Android 跳过桌面 `onCloseRequested`，改为监听 `visibilitychange`（`document.visibilityState === "hidden"`）与 `pagehide` 触发未保存更新立即 flush（桌面端同时保留 `onCloseRequested` 并在异常时优雅降级）。

### 3.3 阅读与速记 UI + 软键盘格式栏
- `packages/ui/src/ui.css` 与 `packages/ui/src/index.tsx`、`packages/ui/src/HomeView.tsx`：
  - `:root[data-platform="android"]` 将 `--lyo-size-titlebar-inset` 与 `--lyo-size-traffic-light-center` 归零，应用 `env(safe-area-inset-top/bottom/left/right)`，并在移动端控件启用 `var(--lyo-size-touch-target)`（44px）触控热区；
  - Android 隐藏 `<kbd>` 桌面快捷键提示；同步配对表单设备名默认值改用 `defaultDeviceName(platform)`；
  - 移动端底部栏 `.lyo-mobile-bar`（在 `isAndroidPlatform(platform)` 下渲染）：提供 **页面**（抽屉）、**搜索**、**速记**（打开轻量速记弹层或直写收集箱并立即跳转编辑）、**同步** 四个 44px 触控入口；
  - 移动端软键盘格式栏 `.lyo-mobile-format-bar`（编辑态在 Android 渲染，订阅 `visualViewport` `resize`/`scroll` 定位到软键盘上方）：提供标题（H2）、待办、项目列表、代码块、撤销、收起键盘一键操作；
  - 所有原本依赖 `:hover` 显示的关键操作（文档树操作、代码块复制/换行、图表模式切换、附件操作）在 `[data-platform="android"]` 与 `@media (hover: none)` 下始终可触达。

### 3.4 Android IME 矩阵加固
- `packages/editor/src/inputRules.ts`、`packages/editor/src/keymap.ts`、`packages/editor/src/LyoEditor.tsx`：
  - `beforeinput` 兼容 `insertFromComposition`（Android Gboard/百度/搜狗提交组合文本常见 `inputType`）；
  - 处理 Android 软键盘在 `keydown` 仅发送 `Unidentified` / `keyCode === 229` 但经 `beforeinput` 发送 `insertParagraph` / `deleteContentBackward` 的边界，确保 Enter/Backspace 列表与块行为与桌面 `keymatrix.yaml` 一致且不重复提交；
  - 维持 `compositionstart` → `compositionend` 期间暂缓远端 Loro update，组合结束后原子合入，不触发中途 Markdown InputRules。

### 3.5 Share Intent → 离线收集箱全栈契约
- `crates/lyo-core/src/inbox.rs`（导出至 `crates/lyo-core/src/lib.rs`）：
  - 类型定义：
    - `SharedAttachmentInput { name: String, mime: String, bytes: Vec<u8> }`
    - `SharedContentInput { title: Option<String>, text: Option<String>, url: Option<String>, attachments: Vec<SharedAttachmentInput> }`
    - `SharedCaptureResult { inbox_id: String, doc_id: String, title: String, imported_blobs: u32 }`
  - `VaultStorage::capture_shared_to_inbox(&self, blobs_root: &Path, input: &SharedContentInput) -> Result<SharedCaptureResult>`：
    - 校验非空内容与单附件 ≤ 50 MiB（复用 `MAX_ATTACHMENT_BYTES` 与 `sanitize_attachment_name`），校验失败零残留；
    - 单次 SQLite `IMMEDIATE` 事务内定位或创建根级 `"收集箱"` 页面，在其下创建全新子页面（`DocumentNode` 包含正文段落、带 `link` mark 的链接段落、`image` 块或 `file_attachment` 块），通过既有 `persist_import` 路径写入新 Loro 快照、更新 `page_index`/`doc_fts`/`chunks` 并落盘 CAS blobs；
    - 绝不修改已存在文档的 `LoroDoc`（严格遵守单一写者红线）。
- `apps/lyo-app/src-tauri/src/lib.rs` + `packages/bindings` + `packages/host-bridge/src/{index.ts,memory.ts}`：
  - 新增 typed IPC 命令（`#[tauri::command] #[specta]`）：
    - `capture_shared_content(input: SharedContentRequest) -> CommandResult<SharedCaptureResult>`
    - `take_pending_shared_capture() -> CommandResult<Option<SharedCaptureResult>>`（扫描 `<vault_root>/pending-share/*.json` 按时间顺序原子消费一条由 Android `ShareIntentBridge.kt` 写入的待处理分享，拒绝路径穿越并清理暂存文件；支持冷启动与热唤起）。
  - 执行 `just gen-bindings` 同步 `@lyo/bindings`，在 `LyoHostBridge`、`TauriHostBridge`、`InMemoryHostBridge` 暴露 `captureSharedContent` 与 `takePendingSharedCapture`。
  - `packages/ui/src/index.tsx` 在初始化完成与 `visibilitychange(visible)` 时自动消费待处理分享，刷新页面树、打开新收集箱页面并提示「已保存到收集箱」。

### 3.6 Android Tauri v2 工程模板、构建脚本与 CI
- `apps/lyo-app/src-tauri/Cargo.toml`：
  - `[lib]` 增加 `crate-type = ["staticlib", "cdylib", "rlib"]`；
  - `reqwest` 按目标拆分为非 Android `native-tls` 与 Android `rustls`。
- `apps/lyo-app/src-tauri/src/lib.rs`：
  - `run_attachment_action` 增 `#[cfg(target_os = "android")]` 分支（返回友好提示而非执行不存在的 `xdg-open`）；
  - 抽出纯函数 `resolve_android_export_dir` / `resolve_download_dir`，在无 `HOME` / 无 `download_dir()` 时回退至应用文档/数据目录。
- `apps/lyo-app/src-tauri/tauri.android.conf.json`：Android WebView CSP 增 `'wasm-unsafe-eval'`（保留 `ipc:`、`https://sync.lyo.local`、`https://koofr.eu`、`blob:`、`data:`），声明 `bundle.android`（`minSdkVersion: 26`），不重复 macOS 窗口键。
- `apps/lyo-app/src-tauri/capabilities/main.json`（限定 `["macOS", "windows", "linux"]`）+ `apps/lyo-app/src-tauri/capabilities/mobile.json`（限定 `["android", "iOS"]`，仅含移动端权限）。
- `apps/lyo-app/src-tauri/android-templates/`：
  - `AndroidManifest.share.xml`：声明 `ACTION_SEND` / `ACTION_SEND_MULTIPLE`（`text/plain`、`image/*`、`*/*`）Intent Filter；
  - `ShareIntentBridge.kt`：读取 Android Share Intent 文本/URI 流（限制单文件 ≤ 50 MiB）并原子落盘至 `filesDir/Lyo/pending-share/`。
- `scripts/release-android.mjs`（import-safe）：
  - 导出 `planAndroidRelease({ root, env, installedTargets, cliAvailable })`，精确报告缺失前置项（`ANDROID_HOME`、`ANDROID_NDK_HOME`、JDK 21、`aarch64-linux-android` target、Tauri CLI、配置/权限文件）与目标产物 `dist/android/Lyo-${version}-android-arm64.apk`、`dist/android/updates-latest.json`；
  - `--plan` 输出 JSON 规划；实际构建模式执行前端构建、同步 Android 模板、调用 Tauri Android 构建并输出可见 `dist/android/` APK 与更新清单 SHA-256（绝不使用隐藏临时目录）。
- `justfile`：`release target="mac"` 增加 `android` 路由至 `node scripts/release-android.mjs`。
- `.github/workflows/release.yml`：新增 `build-android` job（`ubuntu-latest`，安装 `aarch64-linux-android` 与 JDK 21、验证 Android 配置与前端/构建门禁）并将 `build-android` 纳入 `publish.needs`。
- `tests/smoke/release-android.md`：记录 Spike ⑤ 冷启动/体积预算、真机 IME 矩阵与 Share Intent 冒烟清单。

## 4. 文件边界

允许修改或新增：
- `packages/design-tokens/tokens.json` + `packages/design-tokens/src/generated/*`（由 `just gen-tokens` 生成）
- `packages/diagrams/src/index.ts`
- `packages/editor/src/{editor.css,inputRules.ts,keymap.ts,LyoEditor.tsx,mathView.ts}`
- `packages/ui/src/{platform.ts,index.tsx,HomeView.tsx,ui.css}`
- `packages/host-bridge/src/{index.ts,memory.ts}`
- `packages/bindings/src/generated/*`（由 `just gen-bindings` 生成）
- `crates/lyo-core/src/{lib.rs,inbox.rs,storage.rs}`（仅加法接入 `inbox`，不得改现有迁移或同步语义）
- `apps/lyo-app/index.html`、`apps/lyo-app/src/main.tsx`
- `apps/lyo-app/src-tauri/{Cargo.toml,tauri.android.conf.json,src/lib.rs}`、`Cargo.lock`
- `apps/lyo-app/src-tauri/capabilities/{main.json,mobile.json}`
- `apps/lyo-app/src-tauri/android-templates/{AndroidManifest.share.xml,ShareIntentBridge.kt}`
- `scripts/release-android.mjs`、`justfile`、`.github/workflows/release.yml`、`.gitignore`
- `tests/smoke/release-android.md`、`tests/android-release.test.ts`、`tests/release-ci.test.ts`、`tests/diagrams.test.ts`、`crates/lyo-core/tests/f015_ac.rs`
- 本 spec 的 **§6 实施记录**（仅追加）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec 与 ADR、本 spec 的 §1–§5 / §7 / §8、`packages/doc-schema/schema.json`、`crates/lyo-sync-server/**`、`loro` / `loro-crdt` 版本、既有 SQLite 迁移、`apps/lyo-app/src-tauri/tauri.conf.json` 的 CSP。

## 5. 验收标准

| AC | 内容 | 验证方式 |
|---|---|---|
| AC-015-01 | 多端解析与渲染一致：`tokens.json` 补齐 Android 中文字族与触控尺寸 token 并重新生成；`editor.css` 改用 `var(--lyo-font-ui)` 并在 Android 切换移动端字号与字族；`diagrams` 默认字体改用 `tokens["font-ui"]` 且保持 Mermaid 纯 SVG（`htmlLabels: false`）与 KaTeX 本地 HTML 输出；同一篇富文本文档在 `macos` / `windows` / `android` 上下文产出一致 AST、Markdown 导出、图表主题配置与公式 HTML | `tests/android-release.test.ts` 跨平台一致性用例 + `just check`（含 `check-tokens`） |
| AC-015-02 | Android 平台判定与宿主保护：`detectPlatform` 在 `navigator.platform="Linux aarch64"` + Android UA 下准确返回 `"android"`；`index.html` 含 `viewport-fit=cover`；`main.tsx` 在 Android 回退 DOM 菜单并用 `visibilitychange`/`pagehide` 触发 flush；Android 下标题栏 inset 归零、隐藏桌面 `<kbd>` 且同步默认设备名为 `Android` | `tests/android-release.test.ts` 行为测试（注入 `navigator`、渲染工作区断言 `data-platform="android"`、默认设备名、无桌面 `<kbd>` 及 DOM flush 回调） |
| AC-015-03 | 阅读与速记 UI + 软键盘格式栏：Android 下渲染底部栏 `.lyo-mobile-bar`（页面、搜索、速记、同步四个触控入口）与编辑态软键盘格式栏 `.lyo-mobile-format-bar`（监听 `visualViewport` 并支持标题/待办/列表/代码块/撤销/收起）；点击速记可离线写入收集箱并立即打开；触控端公式块支持单击进入编辑，无悬停死角 | `tests/android-release.test.ts` 交互渲染测试（点击底部栏、速记提交、软键盘格式栏命令、`visualViewport` 偏移更新、公式单击编辑） |
| AC-015-04 | Android IME 矩阵加固：支持 `beforeinput` `insertFromComposition` 及 Android 软键盘 `keyCode === 229` 场景；覆盖 Gboard、搜狗、百度、三星 4 类典型输入序列及组合期间远端 Loro update 暂缓原子合入，无重复字、无误触发 InputRule、不破坏既有 `keymatrix.yaml` | `tests/android-release.test.ts` 4 套 Android IME 矩阵回归测试 + 既有编辑器测试全绿 |
| AC-015-05 | Share Intent → 离线收集箱全栈闭环：`lyo-core` `capture_shared_to_inbox` 在单次 SQLite 事务内复用/创建「收集箱」并创建新子页面（支持文本、链接、图片、普通附件，超 50 MiB 拒收零残留）；Tauri IPC `capture_shared_content` 与 `take_pending_shared_capture` 经 `specta` 导出至 `@lyo/bindings` 与 `LyoHostBridge`，支持消费 `pending-share/` 原子队列并防御路径穿越；前端启动/恢复自动消费并打开 | `crates/lyo-core/tests/f015_ac.rs` + `apps/lyo-app/src-tauri/src/lib.rs` Rust 测试 + `tests/android-release.test.ts` 前端与桥接测试 + `check-bindings` |
| AC-015-06 | Android Tauri v2 配置、权限拆分与 Rust 移动适配：`Cargo.toml` 配置 `crate-type = ["staticlib", "cdylib", "rlib"]` 与 Android `reqwest` `rustls`（通过 `cargo deny check`）；`capabilities/main.json` 限定桌面平台、`capabilities/mobile.json` 限定移动平台；`tauri.android.conf.json` 含 `'wasm-unsafe-eval'` CSP 与 `bundle.android`（基础 `tauri.conf.json` 不含 `unsafe-eval`）；`lib.rs` 含 Android 附件动作分支与可单测导出/下载目录回退 | 结构与行为单测（`tests/android-release.test.ts` + Rust 单测）+ `check-offline` + `check-deps`（`cargo deny`） |
| AC-015-07 | Android 模板、发布规划/构建脚本与 CI：存在 `android-templates/{AndroidManifest.share.xml,ShareIntentBridge.kt}` 声明 `ACTION_SEND`/`ACTION_SEND_MULTIPLE` 与私有目录原子队列；`scripts/release-android.mjs` import-safe 且导出 `planAndroidRelease`，缺前置项 fail fast 并给可执行提示，`--plan` 输出 `dist/android/` 产物清单；`just release android` 路由正确；`.github/workflows/release.yml` 含 `build-android` 且纳入 `publish.needs` | `tests/android-release.test.ts` + `tests/release-ci.test.ts` + `just -n release android` |
| AC-015-08 | Spike ⑤ 预算与真机验证清单可执行：本 spec §8 与 `tests/smoke/release-android.md` 明确列出真实 APK 构建、APK 体积/冷启动（Spike ⑤）、真机 4 大 IME、Share Intent 外部唤起、离线断网与跨端渲染一致抽查的验证方法与判定标准；在 §8 全部实测通过前 `F-015` 不得标 `done` | `tests/android-release.test.ts` 守卫断言本 spec §8 与 `tests/smoke/release-android.md` 必需小节完整 |

## 6. 实施记录（GPT-6.2 Sol 追加）

### 文件改动与验收映射

| AC | 文件与实现 |
|---|---|
| AC-015-01 | `packages/design-tokens/tokens.json` 和 `src/generated/*` 补齐 Android 字体与尺寸。 `packages/editor/src/editor.css` 接入字体、正文与侧距令牌，窄屏表格、代码块支持横向滚动。 `packages/diagrams/src/index.ts` 使用统一 Mermaid 字体栈并为 PlantUML 指定无衬线回退。 `packages/editor/src/mathView.ts` 接入触控单击编辑。本地 KaTeX HTML 与 MathML 在三端模拟上下文一致。 |
| AC-015-02 | `packages/ui/src/platform.ts` 优先识别 Android WebView，提供设备名和窗口生命周期策略。 `apps/lyo-app/index.html` 启用 viewport-fit。 `apps/lyo-app/src/main.tsx` 根据平台注册关闭保护和菜单。 `packages/ui/src/{index.tsx,HomeView.tsx,ui.css}` 适配安全区、同步设备名与快捷键提示。 |
| AC-015-03 | `packages/ui/src/{index.tsx,ui.css}` 增加四入口导航、速记和跟随 visualViewport 的格式栏。 `packages/editor/src/LyoEditor.tsx` 暴露格式命令，复用块转换、Loro 撤销和编辑器选区。 |
| AC-015-04 | `packages/editor/src/inputRules.ts` 跟踪 insertFromComposition，等待异步 DOM flush 后转换整词前缀。 `packages/editor/src/keymap.ts` 将虚拟键盘 beforeinput 路由到现有 Enter/Backspace 命令。 `packages/editor/src/LyoEditor.tsx` 保留组合期间远端更新缓冲并在提交后批量导入。 |
| AC-015-05 | `crates/lyo-core/src/{lib.rs,inbox.rs}` 在 IMMEDIATE 事务内复用收集箱并通过 persist_import 投影新页面，校验附件、写入 CAS。 `apps/lyo-app/src-tauri/src/lib.rs` 增加两条 typed IPC，校验附件路径、按序消费，保留无效 manifest 供排查并用固定文档 ID 去重重试。 `packages/bindings/src/generated/*` 由 specta 输出。 `packages/host-bridge/src/{index.ts,memory.ts}` 接入宿主和内存桥，内存桥使用宿主注入的编辑器快照编码器。 `packages/ui/src/index.tsx` 在启动、可见性恢复和原生通知时消费，打开新页面并提示已保存。 |
| AC-015-06 | `apps/lyo-app/src-tauri/{Cargo.toml,tauri.android.conf.json,capabilities/main.json,capabilities/mobile.json,src/lib.rs}` 和 `Cargo.lock` 增加移动库、TLS 后端分流、Android CSP、权限与文件路径回退。Android 运行时 CSP 允许 Wry 的虚拟 IPC 本机源。 |
| AC-015-07 | `android-templates/{AndroidManifest.share.xml,ShareIntentBridge.kt}` 处理冷启动、热唤起和 50 MiB 流式限制。 `scripts/release-android.mjs` 校验工具链、同步模板和 TLS 验证器、构建并签名 ARM64 APK、写出 SHA-256 更新清单。 `justfile` 和 `.github/workflows/release.yml` 增加发布入口和 Android CI 诊断。 `tests/release-ci.test.ts` 补充发布依赖与诊断断言。 |
| AC-015-08 | `tests/smoke/release-android.md` 覆盖 APK 签名、Spike ⑤、离线渲染、四种 IME 和外部分享。 `tests/android-release.test.ts` 覆盖 AC-015-01 至 AC-015-08。 `crates/lyo-core/tests/f015_ac.rs` 与应用 Rust 测试覆盖事务、序列化、重试、顺序消费、路径校验和目录回退。 |

### 本地验证

- `just doctor`、`just gen-tokens`、`just gen-bindings`、`just check`、`cargo check --workspace --all-targets` 全部通过。依赖检查包含 cargo-deny。
- `node scripts/harness/check-specs.mjs --verify-ac F-015` 与 `--strict-ac F-015` 均输出 `check-specs: ok`。 `just -n release android` 展开至 `node scripts/release-android.mjs`。
- Android、发布、现有编辑器、工作区、UI 测试合计 **323 通过**。使用仓库 CI 的性能预算系数 4 与线程上限 2，`cargo nextest run --workspace -E 'not binary(=f012_fuzz)'` **101 通过**，`just fuzz-sync 64` **5 通过**。
- `pnpm --filter @lyo/app build` 和 `node scripts/perf/dist-size.mjs` 通过。**前端产物 27.37 MiB / 40 MiB**。实际 APK 体积待验证。
- 按 CI 并发和性能参数运行 `just verify`，静态检查与 10 项 harness 检查通过，Vitest **388 通过、1 失败**。 `tests/diagrams.test.ts` 中的图表主题用例仍要求 `tokens["font-macos"]`，与 F-015 §3.1 的 `tokens["font-ui"]` 要求冲突。该测试文件在 §4 实施边界外，主控需扩展边界后同步断言或复核规格。
- JDK 21、Android Rust target 和 Tauri CLI 可用。 `release-android.mjs --plan` 正确指出缺少 `platforms;android-37`、`build-tools;35.0.0` 和 NDK。SDK 下载端点 TLS 连接失败，Android crate 交叉检查止于缺少 NDK clang。TLS JNI 入口在独立的 ARM64 Android Rust 编译探针中通过，Gradle 打包与设备 TLS 仍待实测。Tauri CLI 2.13 模板的 compileSdk 为 37，因此发布脚本、CI 和冒烟文档检查 SDK 37，§8 原始记录中的 SDK 35 留待主控同步。
- 50 MiB 校验在 CAS 和 SQLite 写入前执行。低层 I/O 或提交异常可能留下无引用的 CAS 字节，保留它们可避免删除其他并发操作已经使用的内容。Android 真机、真实 APK、冷启动预算与 §8 续做项尚未取证。

实现改动留在共享工作区，未执行提交或推送。

### 修补轮实施记录

- AC-015-03 将快捷键提示、底部状态栏和侧栏开关的隐藏样式限定在 Android 工作区。Android 关闭 900px 断点监听，横屏时两侧抽屉保持原有状态。附件下载成功后仍显示可关闭的提示。回归测试检查 CSS 规则作用域，并模拟横屏和附件下载，验证提示中没有 Finder 操作。
- AC-015-07 为 Gradle release 构建加入 `proguardFiles("lyo-tls.pro")`。临时工程测试核对 Maven 仓库、Cargo 锁定版本对应的依赖、R8 保留规则和重复执行的幂等性。Android CI 显式设置 `sdkmanager` 路径并在安装 SDK 与 NDK 前非交互接受许可。`.gitignore` 覆盖 Android 生成工程和两个移动端 schema。
- AC-015-01 将 Mermaid 主题测试的字族断言同步为 `tokens["font-ui"]`。
- `just check`、`node scripts/harness/check-specs.mjs --strict-ac F-015`、`just -n release android`、`git diff --check` 均通过。指定 Vitest 共 71 条通过，其中 Android 17、图表 10、发布 CI 6、UI 基座 38。`git check-ignore` 确认三个忽略项均生效。
- 使用仓库 CI 的并发与性能预算参数运行 `just verify`，退出码 0。11 个 Vitest 套件共 393 条通过，Rust nextest 101 条、同步 Fuzz 5 条和 harness 10 项均通过。Vite 构建通过，前端产物为 27.37 MiB，低于 40 MiB 上限。
- Gradle 实际打包、Android CI 实跑与真机验收留待 §8。

## 7. 主控审查与验收（主控追加）

两轮委派实施（首轮核心落地 + 审查修补轮）加 1 处主控测试时序修补。主控逐文件审查全部 diff、核验 `tauri-2.13.0` Android `PathPlugin` 路径对齐与零 `unsafe` 安全 JNI 边界，并亲自复跑全量门禁。

### 7.1 主控审查发现与处置

| # | 位置 | 问题 | 处置 |
|---|---|---|---|
| 1 | `packages/ui/src/ui.css` | 顶层未嵌套的裸 `& :is(kbd, .lyo-status, .lyo-nav-toggle, ...)` 在 CSS Nesting Level 1 下匹配 `:root`，会误杀 macOS / Windows 桌面端状态栏、侧栏开关与快捷键提示 | 修补轮限定为 `:root[data-platform="android"] .lyo-workspace :is(kbd, .lyo-status, .lyo-nav-toggle)`，并在 `tests/android-release.test.ts` 新增 CSSStyleRule 作用域守卫测试 |
| 2 | `scripts/release-android.mjs` | `syncAndroidTls` 写出了 `lyo-tls.pro`，但未在 `app/build.gradle.kts` 的 `release` 配置中通过 `proguardFiles("lyo-tls.pro")` 引入 | 修补轮将 `android.buildTypes.getByName("release").proguardFiles("lyo-tls.pro")` 幂等注入 `// BEGIN Lyo TLS` 块并补充临时工程单测 |
| 3 | `packages/ui/src/index.tsx` | Android 横屏触发 `(min-width: 900px)` 会自动弹出左右抽屉；附件下载提示仍渲染桌面「在 Finder 中显示」按钮 | 修补轮在 Android 跳过 900px 自动展开并隐藏 Finder 按钮，补充横屏与下载提示行为回归测试 |
| 4 | `tests/diagrams.test.ts` | 旧断言仍要求 Mermaid 默认字体为 `tokens["font-macos"]`，与 F-015 统一 `tokens["font-ui"]` 冲突 | 主控扩展 §4 边界，修补轮同步断言为 `tokens["font-ui"]` |
| 5 | `.github/workflows/release.yml` + `.gitignore` | `build-android` 的 `sdkmanager` 未显式加入 `PATH` 且未非交互接受许可；Android 生成工程与移动端 schema 未忽略 | 修补轮补齐 `PATH` 与 `yes \| sdkmanager --licenses`，并在 `.gitignore` 忽略 `gen/android/`、`android-schema.json`、`mobile-schema.json` |
| 6 | `tests/android-release.test.ts`（主控补丁） | 11 套件高并发下 `AC-015-03` / `AC-015-05` 使用单拍 `act(turn)` 偶发未等 `openPage` 完成即断言 `.lyo-title` | 主控改为 `vi.waitFor(...)` 消除并发竞态 |

### 7.2 门禁与复验结果（主控亲自复跑）

- 严格 1× 预算单跑 `tests/tables-clipboard.test.ts`：13/13 通过（100 行 Excel 粘贴满足 50 ms 中位数预算）。
- 全量门禁 `VITEST_MAX_FORKS=2 LYO_VITEST_TEST_TIMEOUT_MS=30000 just verify`（1× 性能预算，未放宽预算系数）：**EXIT=0**。
  - 9 项静态门禁（含 `check-tokens`、`check-offline`、`check-architecture`、`check-bindings`、`check-deps` / `cargo deny`、`check-startup-imports`、`check-agents`）全部 ok；Biome 64 文件 0 errors / 0 warnings；8 个 `tsconfig`、`cargo fmt`、`cargo clippy --workspace --all-targets -- -D warnings` 全绿；`check-harness` 10 项规则与 must-fail 夹具通过。
  - Vitest：**11 files / 393 passed**（含 `tests/android-release.test.ts` 17 条、`tests/diagrams.test.ts` 10 条、`tests/release-ci.test.ts` 6 条）。
  - Rust nextest：**101 passed, 0 skipped**（含 `lyo-core::f015_ac` 与 `lyo-app` Android pending-share/路径单测）；同步 Fuzz（`PROPTEST_CASES=64`）：**5 passed, 0 skipped**。
  - Vite 生产构建通过，`dist-size`：**27.37 MiB / 40.00 MiB**。
- `node scripts/harness/check-specs.mjs --verify-ac F-015` 与 `--strict-ac F-015` 均输出 `check-specs: ok`；`just -n release android` 展开正确；`node scripts/release-android.mjs --plan` 准确诊断本机缺失的 `ANDROID_HOME` / `ANDROID_NDK_HOME` / `JAVA_HOME`。
- 按 §8 约束，真实 APK 打包、Spike ⑤ 真机指标、4 大 IME 与 Share Intent 真机冒烟完成前，`F-015` 保持 `in_progress`、`evidence` 保持 `null`。

### 7.3 真实签名 ARM64 APK 构建与体积实测（2026-12-07）

本机接入 JDK 21、NDK 27 (`27.0.12077973`) 与 Android SDK（`platforms;android-36` + `build-tools;36.0.0`）后，完整执行 `just release android` 实测出包，期间定位并委派 GPT-6.2 Sol 完成 4 项生产构建修补：
1. **SDK 与 Build Tools 对齐**：实测确认 `tauri@2.13.0` 内置 `:tauri-android` 硬编码 `compileSdk = 36`，AGP `9.5.2` 硬编码要求 `build-tools;36.0.0`；更新 `scripts/release-android.mjs` 与 `.github/workflows/release.yml` 强制检查并安装 `platforms;android-36` + `build-tools;36.0.0`（同时允许 `app` 选用更高已安装 SDK 平台）。
2. **可选 Google Maven 镜像**：`LYO_ANDROID_GOOGLE_MAVEN_MIRROR`（仅限 HTTPS）支持在 `gen/android/{buildSrc/build.gradle.kts,build.gradle.kts}` 中替换 `google()`，清空后幂等还原（不向仓库硬编码任何第三方镜像域名）。
3. **ARM64 `.so` 压缩与符号剥离**：通过 AGP 9 `androidComponents` `useLegacyPackaging.set(true)` 压缩 APK 内 `.so`；首版未 strip 签名 APK 为 `40.71 MiB`（`.symtab`/`.strtab` 占 26 MiB），在根 `Cargo.toml` 启用 `[profile.release]` `strip = "symbols"` 后重打降至 **`37.30 MiB`**，顺利进入 Spike ⑤ `≤ 40 MiB` 预算（余量 `2.70 MiB`）。
4. **同步 Tauri 生成能力清单**：更新 `apps/lyo-app/src-tauri/gen/schemas/capabilities.json` 以反映 `main`（桌面）与 `mobile`（Android/iOS）分离配置。

实测签名产物核验（主控亲自执行）：
- **预检**：`node scripts/release-android.mjs --plan` 退出码 0（`compileSdk: 36`，`blockers: []`）。
- **产物与体积**：`dist/android/Lyo-0.1.0-android-arm64.apk` = **`39,114,832` 字节（`37.30 MiB` ≤ `40 MiB`）**；`dist/android/updates-latest.json` SHA-256 为 `b73ec6e974abc548f235d9451ed88e959025f9941b83cd99af4985a3a20ce5f7`，与 `shasum -a 256` 完全一致。
- **签名校验**：`build-tools/36.0.0/apksigner verify --verbose --print-certs` 通过（APK Signature Scheme v2 & v3，RSA-3072 `CN=Lyo`）。
- **原生库与 JNI**：APK 内 `lib/arm64-v8a/liblyo_app_lib.so` 为 `ARM aarch64, stripped`（原始 `75.51 MiB` → `Defl:N` 压缩 `35.72 MiB`），`llvm-nm -D` 确认动态符号 `Java_com_lyo_app_MainActivity_initRustls` 完整保留，仅链接 Android NDK 标准库（`libandroid/libdl/liblog/libm/libc`）。
- **Manifest 与 R8**：`aapt2 dump badging/xmltree` 确认 `com.lyo.app`、`minSdkVersion=26`、`targetSdkVersion=36`、`windowSoftInputMode=adjustResize`（`0x10`）、`ACTION_SEND` + `ACTION_SEND_MULTIPLE`（`text/plain`、`image/*`、`*/*`）；`dexdump` 确认 R8 完整保留 `Lcom/lyo/app/MainActivity;` 与 `Lorg/rustls/platformverifier/{CertificateVerifier,StatusCode,VerificationResult};`。

### 7.4 与 macOS 一致性修复（2026-12-07，主控直接修改）

用户实测 APK 与 macOS 存在不一致后，由主控直接修改（用户明确授权覆盖「主控不写功能代码」红线）。审计与修复均基于无头 Chrome 仿真（`393x852@3x` + Android WebView UA + touch；对照 `1440x900@2x`），真机未参与（屏幕 `Dozing`、无 `INJECT_EVENTS` 权限、release APK 未开 WebView 调试）。

| # | 位置 | 问题 | 处置 |
|---|---|---|---|
| 1 | `packages/ui/src/ui.css` | 整页唯一高度约束是 `.lyo-workspace { block-size: 100dvh }`，`html/body` 无高度与 `overflow`；edge-to-edge 下真机可能整页可滚动、底部导航落在折叠线以下 | `html, body { block-size: 100%; margin: 0; overflow: hidden; overscroll-behavior: none; }`；Android `.lyo-workspace` 改 `position: fixed; inset: 0; block-size: auto`；键盘态改 `inset-block-end: var(--mobile-keyboard-inset)` |
| 2 | `packages/ui/src/ui.css` / `packages/editor/src/editor.css` | 44px 触控最小尺寸无差别命中编辑器 chrome（工具栏、选区 pill、块手柄、代码块 actions），实测表格工具栏 11 按钮 44x44 总宽 484、选区工具栏 352、块手柄 44x44；首版 `:not(.lyo-editor *)` 无效，因为工具栏与手柄位于兄弟节点 `.lyo-editor__shell` 内 | ui.css 改 `:not(.lyo-editor__shell *)`；editor.css 删除 blanket 规则，只保留菜单项 `.lyo-editor__shell :is(.lyo-slash, .lyo-menu, .lyo-popover) :is(button, [role="menuitem"]):not(.lyo-color-swatch)` 与 `.lyo-math-block__preview` |
| 3 | `packages/editor/src/blockHandle.ts` | 移动端正文内边距仅 16px，`editorRect.left - gutterWidth - gutterGap` 得到 `x = -40`，块手柄完全落在视口外 | 新增 `gutterViewportInset = 4`，`gutterPosition()` 用 `Math.max(原值 - shellLeft, gutterViewportInset - shellLeft)` |
| 4 | `packages/editor/src/editor.css` | 待办复选框 16x16 未达 44px 触控热区 | `li[data-type="task-item"] > input { position: relative }` 加 `::before` 伪元素外扩 `calc((var(--lyo-size-touch-target) - var(--lyo-size-task-checkbox)) / -2)`（视觉尺寸不变） |
| 5 | `packages/ui/src/index.tsx` | 格式栏常驻（只判断 `android && doc && !doc.meta.read_only && !panel`），与「编辑态」设计不符 | 新增 `editorFocused` state 与 `<article>` 的 `onFocus` / `onBlur`（`relatedTarget` 不在容器内才置 `false`），渲染条件追加 `(keyboardInset > 0 || editorFocused)` |
| 6 | `scripts/release-android.mjs` + `apps/lyo-app/src-tauri/android-templates/app-icon.json` | 启动器图标是 Android 模板默认绿机器人（`#3DDC84`），未采用 `bundle.icon` | 新增 `app-icon.json`（`default: ../icons/icon.png`、`bg_color: #5B6CF0`、`android_fg_scale: 85`）与 `syncAndroidIcons()`（`pnpm dlx @tauri-apps/cli@2.13.0 icon` 生成后覆盖 `gen/android/app/src/main/res`，删除模板 `drawable*/ic_launcher_*`）；`required` 增加该 manifest 与 `icons/icon.png` |
| 7 | `packages/editor/src/editor.css` | 窄屏表格工具栏 11 按钮单行溢出（外框被 `floating.ts` 夹到 377px） | `@media (max-width: 420px) { .lyo-editor__toolbar.lyo-table-bar { flex-wrap: wrap; block-size: auto; max-inline-size: calc(100vw - var(--lyo-space-4)); } }`；不给 `.lyo-editor__toolbar` 加 `overflow-x`，否则子元素 `.lyo-color-popover` 会被裁剪 |

实测对照（同一 dist；Android 仿真 `393x852@3x` vs macOS `1440x900@2x`）：

| 指标 | 修复前 Android | 修复后 Android | macOS |
|---|---|---|---|
| 表格工具栏按钮 / 总宽 / 外框 | 44x44 / 484 / 377（溢出） | 28x28 / 308 / 336x36 | 28x28 / 308 / 336x36 |
| 选区工具栏按钮 / 总宽 | 44x44 / 352 | 24x24 / 192 | 24x24 / 192 |
| 块手柄 gutter / 按钮 | `x = -40`（视口外）/ 44x44 | `x = 4` / 28x28 | `x = 328` / 28x28 |
| 代码块 head / actions 按钮 | 44 / 44x44 | 26 / 高 26（宽 40-64） | 26 / 高 26 |
| 斜杠菜单项高度 | 44 | 44（保持触控） | 30 |
| `html` / `body` overflow | visible / visible | hidden / hidden | hidden / hidden |
| 整页可滚动 / 底栏在视口内 | 仿真未复现 | false / true（`y = 800..852`） | false / true |
| 格式栏（未聚焦 / 聚焦） | 常驻 / 常驻 | `null` / 45px | `null` / `null` |

判别性验证：

- 格式栏：仿真三步——初始 `bar: null`（active `INPUT.lyo-title`）；点正文后 `bar: 45`（active `.ProseMirror-focused`）；点文档外后 `bar: null`（active `BODY`，`focusout.relatedTarget = null`）。此前「失焦后仍显示」是场景问题（点在顶栏右缘，焦点未离开编辑器）。
- 新增守卫用例 `tests/android-release.test.ts`「AC-015-01 keeps editor chrome on desktop metrics, enlarges only menus and clamps the block handle on Android」（该文件 25 条通过）：断言 `html, body` 的 `overflow: hidden` 与 `overscroll-behavior: none`、ui.css 使用 `:not(.lyo-editor__shell *)` 且不再出现 `:not(.lyo-editor *)`、Android `.lyo-workspace` 为 `position: fixed`、editor.css 菜单规则含 `:not(.lyo-color-swatch)` 且不再包含 blanket 规则、`blockHandle.ts` 含 `gutterViewportInset`、`syncAndroidIcons` 为函数、`app-icon.json` 指向 `../icons/icon.png`。
- `AC-015-03` 调整为：先断言未聚焦时 `host.querySelector(".lyo-mobile-format-bar")` 为 `null`，键盘 resize 之后再取元素。

未验证 / 待真机：

- 整屏高度：仿真 safe-area 全 0、`100dvh` = 852，复现不了真机系统栏；修复已把唯一基准从 `100dvh` 换成 `position: fixed; inset: 0` 并给 `html/body` 加 `overflow: hidden`，仍需真机确认底部导航无需下滑。
- 块菜单（`.lyo-menu`）的 44px 未实测：斜杠菜单已实测 44px（18 项，菜单 220x360、`scrollH 912 / clientH 360`、无横向溢出），块菜单在两种模式下均未能在仿真中打开。
- 图标：`gen/android/app/src/main/res` 已生成 adaptive icon（`@mipmap/ic_launcher_foreground` + `@color/ic_launcher_background` = `#5B6CF0`），但未重新打包 APK、未在真机桌面核对。
- 系统栏 insets 宿主注入未做（若真机确认 `env(safe-area-inset-*)` 为 0，需由宿主把 insets 写入 CSS 变量）。

## 8. Android 真机与 APK 实测续做清单（Spike ⑤ / APK / 真机冒烟）

`F-015` 在本节各项取得可复跑实测证据前保持 `in_progress`，**不得**标 `done`（证据先于完成）。

| 项 | 验证方法 | 判定标准 | 预计改动点 |
|---|---|---|---|
| A1 工具链与真实 APK 构建（**已实测通过 2026-12-07**） | 本机备齐 JDK 21、Android SDK (`platforms;android-36`, `build-tools;36.0.0`)、NDK 27+、`rustup target add aarch64-linux-android`、`@tauri-apps/cli@2.13.0`，执行 `just release android` | 已实测产出签名 `dist/android/Lyo-0.1.0-android-arm64.apk`（**37.30 MiB**，`apksigner verify` v2/v3 通过，SHA-256 与 `updates-latest.json` 一致，`.so` stripped+Deflate 且保留 `initRustls` 与 `rustls.platformverifier`） | 已完成 `Cargo.toml` release strip、`release-android.mjs` 与 `release.yml` 对齐 |
| A2 Spike ⑤ 体积与冷启动预算（APK 体积 **37.30 MiB ≤ 40 MiB 已通过**；冷启动与查询耗时待真机） | 真机（中端 ARM64 Android 12+）冷启动实测 + 检查 APK 体积 | APK ≤ 40 MiB（已实测 37.30 MiB）；冷启动首屏可读 ≤ 1.5s、可编辑 ≤ 2.0s；打开 15KB 文档 ≤ 150ms；10k 笔记搜索 P95 ≤ 100ms；命中缓存图表 ≤ 10ms | 如真机冷启动超预算则分析 WebView 预热与首屏初始化 |
| A3 Android WebView CSP 与离线不变量 | 真机断网启动应用，Chrome DevTools Remote Inspect 检查 Console/Network | 零 CSP violation；主帧 Loro WASM 正常加载；PlantUML 沙箱（WasmGC 或 `js-fallback`）与 Mermaid 正常渲染；零非白名单外网请求 | 视 System WebView 版本调整 `tauri.android.conf.json` CSP 或沙箱降级 |
| A4 跨端解析渲染一致真机抽查 | 将同一篇综合笔记（标题、列表、任务复选框、表格、高亮代码、KaTeX 公式、Mermaid、PlantUML、图片、附件、Callout）同步到 macOS 与 Android，深浅色双态并排核对 | 块结构、任务对齐、表格横向滚动、语法高亮、公式排版、图表配色与图片清晰度一致，无横向溢出与截断 | 视真机渲染微调 `tokens.json` / `ui.css` / `editor.css` |
| A5 真机 IME 矩阵实测 | 按 `tests/smoke/release-android.md` 在真机分别用 Gboard、搜狗输入法、百度输入法、三星键盘执行中文拼音连打、Markdown 快捷转换、列表回车/退格及并发同步 | 零重复字、零吞字、零光标跳飞；组合期间远端更新不打断输入；软键盘弹出时 `.lyo-mobile-format-bar` 贴合键盘顶部 | 视具体 IME 怪癖补强 `inputRules.ts` / `keymap.ts` 并补充回归用例 |
| A6 系统 Share Intent 真机闭环 | 从系统浏览器/相册/文件管理器分享纯文本、网页链接、图片、PDF 到 Lyo（分别测冷启动与后台热唤起） | 离线状态下原子写入「收集箱」新子页面，自动跳转展示且重启后数据完整保留；超过 50 MiB 友好拒收无残留 | 视 Android 13/14 权限或 `ContentResolver` MIME 边界修正 `ShareIntentBridge.kt` |
| A7 双向同步与前后台切回 | 真机配对 VPS + Koofr，编辑后立即切后台/强杀重启，再切回前台同步 | `visibilitychange`/`pagehide` 落盘零丢数；前台切回 2s 内完成增量同步；TLS 证书校验正常 | 视 Android `rustls-platform-verifier` 运行表现补齐 Gradle/JNI 初始化 |
| A8 APK 与 macOS 一致性真机复核（图标 / 整屏高度 / 编辑器 chrome 度量 / 格式栏） | 先 `just release android` 重打包以带上 §7.4 的图标与 CSS 修复并安装，再在真机依次核对：桌面启动器图标；首屏是否刚好一屏、底部导航是否无需下滑可见；打开含代码块、表格、公式、列表的文档，用真实触摸拖选与长按块手柄，核对工具栏、选区 pill、块手柄尺寸与位置；点正文与点文档外时格式栏显隐；深浅色两态 | 启动器图标与 `apps/lyo-app/src-tauri/icons/icon.png` 一致（不再出现 Android 模板绿机器人）；首屏无需滚动即见底部导航且整页不可滚动；表格工具栏、选区工具栏、块手柄与 macOS 同尺寸（28 / 24 / 28）且块手柄完整在屏幕内；代码块 head 与 actions 高度与 macOS 一致；菜单项保持 ≥ 44px 触控；格式栏仅在正文聚焦或键盘弹出时显示；无横向溢出 | 视真机结果补：系统栏 insets 注入（`MainActivity` + CSS 变量）、块菜单 44px 复核、`syncAndroidIcons` 产物与 adaptive icon 细节 |
