# Spec 007: macOS Tauri v2 桌面端集成（三栏知识库、Cmd+K 搜索、大纲反链、历史 Diff、回收站、状态栏与 Koofr 快照）

- **Feature**: `F-007`
- **Phase**: `P1`
- **状态**: `ready`

## 1. 目标
将 P1 已完成的 Rust 核心库（`crates/lyo-core`）与飞书级块编辑器（`packages/editor`）通过强类型 Tauri v2 IPC（`tauri-specta` + 二进制原始载荷通道）及抽象 `HostBridge` 完整集成到 `packages/ui` 与 `apps/lyo-app`，交付可在 macOS 日常使用的三栏离线知识库桌面应用（同时保持响应式组件抽象以兼容 Windows / Android）。

## 2. 非目标
- 不在本任务中集成真实 Mermaid / PlantUML 渲染视图与 PDF/MD 导出 UI（留待 P2 `F-008` / `F-009`）。
- 不在本任务中连接 VPS WebSocket 实时同步服务（留待 P3 `F-011` / `F-012`，本任务落地状态栏、同步通道状态模型与 P1 桌面端本地快照上传 Koofr WebDAV 能力）。

## 3. 接口与产品契约
1. **Rust Tauri v2 IPC 层（`apps/lyo-app/src-tauri` + `packages/bindings`）**：
   - 应用启动时在 `app_data_dir()/Lyo`（支持环境变量 `LYO_DATA_DIR` 覆盖）初始化 `VaultStorage`、`blobs/`、`snapshots/`、`cache/`；
   - 通过 `tauri-specta` 导出强类型命令到 `packages/bindings/src/generated/bindings.ts`（确保 `just gen-bindings` 与 `check-bindings` 零漂移）：
     - `health_ping`
     - `list_pages`, `list_trash`, `list_recent`, `create_page`, `rename_page`, `set_page_icon`, `move_page`, `toggle_pin`, `record_page_opened`, `soft_delete_page`, `restore_page`, `purge_expired_trash`
     - `get_document_meta`（返回 `doc_id`, `title`, `icon`, `schema_version`, `read_only`, `plain_text`）
     - **二进制 IPC 通道**（严禁用 JSON 数字数组传字节！）：`load_document_snapshot_bytes`（返回 `tauri::ipc::Response` 原始字节）与 `apply_document_update_bytes`（接收 `tauri::ipc::Request` raw body + header `x-doc-id` / `x-batch-id` / `x-origin`）
     - `search_pages`, `list_backlinks`, `extract_outline`
     - `list_revisions`, `create_revision`, `restore_revision`, `diff_revision`（按块对比目标 revision 与当前文档文本，返回 `added` / `removed` / `unchanged` 块 Diff）
     - `create_local_snapshot`, `get_vault_status`（返回同步状态、待同步 outbox 条数、最后同步/快照/备份时间、通道健康摘要）
     - `upload_snapshot_to_koofr`（使用 `lyo-core` 提供的原子 `.tmp` → `MOVE` WebDAV 快照上传能力，将本地快照上传到 `/lyo/backup/devices/<device_id>/`）
     - `save_first_paint_cache` / `load_first_paint_cache`（缓存上次文档静态首屏 HTML）
2. **宿主桥接抽象（`packages/host-bridge`）**：
   - 定义完整类型化 `LyoHostBridge` 接口，提供两套实现：
     - `TauriHostBridge`（对接 `@lyo/bindings` 与 Tauri 二进制命令）；
     - `InMemoryHostBridge`（完整内存知识库实现，支持页面树、文档编辑持久化、搜索、反链、大纲、历史版本与块级 Diff、回收站、快照状态，供前端单测与 Web E2E 零 Tauri 依赖秒跑）。
3. **飞书级三栏桌面 UI（`packages/ui` + `apps/lyo-app/src/`）**：
   - **全部样式严格引用 `var(--lyo-*)` Token**（零硬编码颜色/字号/行高/字体族，通过 `check-tokens`）；支持浅色/深色主题切换（默认跟随系统）与标准宽/全宽切换；窄视口下侧栏自动折叠为抽屉（兼容移动端）。
   - **左栏（页面导航）**：置顶收藏、最近访问、无限层级页面树（新建根/子页面、重命名、图标、置顶、折叠展开、移入回收站）、回收站抽屉（展示 `删除后有修改` 标记与一键恢复）、搜索按钮。
   - **顶栏与中栏（编辑器主区）**：面包屑导航、独立标题编辑区（不占用正文 H1）、高版本 `readOnly` 只读升级提示条、挂载 `<LyoEditor>`；本地修改采用 ≤ 300 ms 防抖经二进制通道落盘，窗口 `visibilitychange`/`blur`/`beforeunload` 立即 flush，同步刷新静态首屏缓存。
   - **右栏（可折叠）**：文档大纲 TOC（H1–H4）与反向链接面板（展示来源标题与摘要，点击跳转）。
   - **浮层与状态栏**：
     - `Cmd/Ctrl+K` 全局中文搜索弹窗（实时高亮片段、键盘上下选中回车跳转、空查询展示最近访问）；
     - 历史版本抽屉（列表、手动打点、块级 Diff 对比、一键前向恢复）；
     - 底部常驻状态栏（`已同步 / N 条待同步 / 离线` + 最后同步与备份时间），点击展开同步通道与备份健康面板（立即本地快照 + Koofr 快照上传）。

## 4. 文件边界
- 改动限于：`Cargo.toml`、`Cargo.lock`、`deny.toml`（若引入标准轻量 HTTP/WebDAV 客户端如 `ureq`/`reqwest`）、`crates/lyo-core/src/{backup,storage,lib}.rs`、`apps/lyo-app/`、`packages/host-bridge/`、`packages/bindings/`、`packages/ui/`、`scripts/harness/check-bindings.mjs`（若校验生成命令列表）、`tests/app-shell.test.ts`。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`。

## 5. 失败模式与安全边界
- 启动入口 chunk 严禁静态导入 `mermaid`/`@plantuml/core`/`katex`（`check-startup-imports` 必过）。
- 主帧 Tauri CSP 严禁包含 `unsafe-eval`，`connect-src` 仅允许白名单（`check-offline` 必过）。
- `packages/editor` 严禁直接访问 `@tauri-apps/*` 或 `window.__TAURI__`（`check-architecture` 必过）。
- Rust 侧生产路径严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`；日志不输出正文与凭据。

## 6. 性能影响
- 主入口打包保持轻量（不含图表/公式依赖）；编辑落盘防抖 ≤ 300 ms；冷启动优先加载静态首屏缓存。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-007-01` | Tauri v2 后端全部核心命令与二进制 Loro IPC 编译通过，`tauri-specta` 生成的 `packages/bindings` 零漂移且 `check-bindings` 通过 | unit |
| `AC-007-02` | 三栏桌面壳完整支持无限层级页面树 CRUD、置顶、最近访问、面包屑、独立标题区、主题与宽窄模式切换，且 100% 通过 `check-tokens` 与 `check-startup-imports` | unit |
| `AC-007-03` | `Cmd/Ctrl+K` 全局中文搜索、右侧大纲 TOC 与反向链接跳转交互实测通过 | unit |
| `AC-007-04` | 历史版本列表、块级 Diff、手动快照与一键前向恢复，以及回收站（含 `edited_after_delete` 标识与还原）交互实测通过 | unit |
| `AC-007-05` | 状态栏、备份健康面板、300ms 防抖+失焦 flush、静态首屏缓存及本地快照原子上传模拟 WebDAV 端点闭环测试通过，且 `apps/lyo-app` 前端生产构建与 Rust 编译全绿 | unit |
