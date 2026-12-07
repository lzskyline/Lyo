# ADR-0016: Android Tauri v2 移动端架构与多端解析渲染一致策略

- **状态**: 已采纳
- **日期**: 2026-12-07
- **关联 Feature**: `F-015`

## 1. 背景与约束

Lyo 是 local-first 个人多端知识库，本期在保持 macOS/Windows 架构与体验的前提下交付 Android 端 APK（`F-015`）。多端架构面临三类核心风险：

1. **跨端解析与渲染漂移**：macOS（WKWebView）、Windows（WebView2）与 Android（Chromium Android System WebView）若各自维护解析器、字族、图表/公式渲染策略或样式常量，容易出现同一篇笔记在不同端排版错位、公式或图表样式不一致。
2. **Android 交叉编译与运行期差异**：
   - `apps/lyo-app/src-tauri/Cargo.toml` 当前 `reqwest` 使用 `native-tls`，在 `aarch64-linux-android` 下会拉入 `openssl-sys` 导致 NDK 交叉编译失败；
   - `capabilities/main.json` 包含桌面专属权限（`core:menu:*`、`core:window:allow-start-dragging`），直接用于 Android 会触发 Tauri v2 mobile capability schema 校验失败；
   - Android 无原生桌面菜单、`window.onCloseRequested` 不可靠且无 `xdg-open`。
3. **红线约束**：必须同时满足零丢数（SQLite 事务）、单一写者（已打开文档的 `LoroDoc` 仅由前端写入）、零 `unsafe` 生产 Rust 代码（`unsafe_code = "deny"`）及离线不变量。

## 2. 决策

### 2.1 多端解析与渲染单一真源（Parity First）

1. **文档模型与 CRDT 单一路径**：所有端共享 `@lyo/doc-schema/schema.json`、ProseMirror 节点定义、`loro` / `loro-crdt` (`=1.19.1`)、`ClipboardNormalizer`、`parseMarkdown` 以及 `lyo-core` Rust 序列化/导入/导出/分块/FTS5 分词，禁止引入平台分叉解析器。
2. **统一 Token 与字族回退**：
   - `packages/design-tokens/tokens.json` 以加法方式将 `Noto Sans CJK SC, Noto Sans CJK, Roboto` 补入 `fonts.android` 与 `ui.font.ui`，并补齐移动端触控尺寸 token（`touch-target`、`mobile-bar`、`mobile-toolbar`、`mobile-doc-pad-inline`）；
   - `packages/editor/src/editor.css` 正文改用 `var(--lyo-font-ui)`（消除硬编码 `var(--lyo-font-macos)`），仅在 `[data-platform="android"]` 覆写 `--lyo-font-ui: var(--lyo-font-android)` 与 `--lyo-font-size-body: var(--lyo-font-size-mobile-body)`（`16px`），所有语义色、暗黑主题、标题阶梯、复选框、表格、高亮色板与桌面端 100% 一致。
3. **公式与图表跨端一致**：
   - KaTeX 继续使用 `output: "htmlAndMathml"` + 本地打包的 `katex.min.css` 与 `.woff2` 字体，不依赖各 WebView 原生 MathML 排版引擎差异；
   - Mermaid 强制 `htmlLabels: false`（纯 SVG 文本，避免 `<foreignObject>` 跨引擎布局差异）且默认字体栈改用 `tokens["font-ui"]`；
   - PlantUML 继续运行于隔离沙箱，WebView 不支持 WasmGC 时自动降级 `js-fallback`。

### 2.2 Tauri v2 Android 库产物、权限分离与 TLS 后端

1. `apps/lyo-app/src-tauri/Cargo.toml` 为 `[lib]` 声明 `crate-type = ["staticlib", "cdylib", "rlib"]`，既产出 Android `liblyo_app_lib.so`，又保留桌面二进制与单元测试所需的 `rlib`。
2. `reqwest = "=0.13.5"` 按目标平台分离 TLS 后端：
   - 非 Android 平台保留 `features = ["blocking", "native-tls", "json"]`（不改变 macOS Security.framework / Windows SChannel 行为）；
   - `target_os = "android"` 使用 `features = ["blocking", "rustls", "json"]`，并搭配 `jni = "=0.22.4"`（安全 `#[jni::jni_mangle]`，保持工作区 `unsafe_code = "deny"` 零豁免）与 `rustls-platform-verifier = "=0.7.1"` 在 `MainActivity.onCreate` 初始化 Android 系统证书校验，避免 `openssl-sys` NDK 依赖；许可证经 `cargo deny check` 校验合规。
3. Capability 按平台拆分：`capabilities/main.json` 仅绑定 `["macOS", "windows", "linux"]`；新增 `capabilities/mobile.json` 仅绑定 `["android", "iOS"]` 并声明移动端合法权限（`core:default`、`core:event:default`）。
4. 新增 `apps/lyo-app/src-tauri/tauri.android.conf.json` 承载 Android WebView CSP（含 `'wasm-unsafe-eval'` 供主帧 Loro WASM 加载）及 `bundle.android` 配置，运行期并在 `#[cfg(target_os = "android")]` 下向 `connect-src` 注入 Wry 虚拟本机 IPC 源 `http://ipc.localhost`，基础 `tauri.conf.json` 保持不含 `unsafe-eval`。

### 2.3 Share Intent → 离线收集箱（零 `unsafe`、不破坏单一写者）

1. **避免直接改写已打开文档**：Android 系统分享（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）统一写入工作区根级「收集箱」页面下的**全新子页面**（新 `doc_id`，绝不与前端已打开的 `LoroDoc` 发生并发写），在 `lyo-core` 内通过单次 SQLite `IMMEDIATE` 事务 + CAS 落盘（复用 50 MiB 硬上限与文件名清洗规则）原子完成。
2. **零 `unsafe` Kotlin → Rust 原子交接队列**：Android `MainActivity` 通过 `ShareIntentBridge.kt` 读取分享文本、标题及 `ContentResolver` 附件流，以 `.tmp` + 原子 rename 写入应用私有目录 `<app_local_data_dir>/Lyo/pending-share/<id>.json`（附件同目录落盘）；前端在冷启动挂载与 `visibilitychange(visible)` 恢复时调用 typed IPC `take_pending_shared_capture`，由 Rust 原子入库并清理暂存文件，随后前端刷新树并直接打开新笔记。该机制同时兼容冷启动与热唤起，无需自定义 JNI `unsafe` 代码，且可在桌面/CI 完整单测。

### 2.4 移动端宿主保护与降级

1. Android 禁用桌面原生菜单（`@tauri-apps/api/menu`），统一回退至 Lyo DOM 上下文菜单；
2. 桌面窗口 `onCloseRequested` 仅在非 Android 平台注册，Android 通过 `visibilitychange(hidden)` 与 `pagehide` 触发未保存 Loro 更新的立即落盘；
3. Rust `run_attachment_action` 新增 `#[cfg(target_os = "android")]` 分支，杜绝调用不存在的 `xdg-open`；导出与下载目录在缺省环境变量或系统目录不可用时安全回退至应用私有文档/数据目录。

## 3. 权衡与后果

- **优点**：多端 AST/渲染结果高度一致；跨端逻辑可在 macOS 与 CI 100% 回归验证；Android 交叉编译与权限模型干净解耦；零 `unsafe` 代码。
- **代价**：`Cargo.lock` 引入 Android 目标所需的 `rustls` / `aws-lc-rs` 依赖图（仅在 Android 编译时编译，不影响 macOS/Windows 产物体积）；首次本地构建真实 APK 需本机具备 Android SDK/NDK 与 `aarch64-linux-android` target（或由 GitHub Actions `ubuntu-latest` 产出）。
