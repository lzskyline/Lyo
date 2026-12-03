# Spec 021: 附件块全栈落地（本地 CAS 存储、系统打开/下载与交互式卡片）（Phase C）

- **Feature**: `F-021`
- **阶段**: P3（Opus 5.5 实机精修 Phase C）
- **状态**: 已完成

## 1. 背景与目标

解决点击左侧 `+` 插入「附件」后只出现一个无法点击、无法上传、无法打开的空灰框问题。打通 Rust 本地 CAS Blob 存储 IPC、`tauri-specta` 强类型绑定、`HostBridge`（含 `InMemoryHostBridge`）与编辑器 `fileAttachmentView` NodeView，让附件块在 macOS 原生应用与浏览器测试环境均可完成选文件/拖拽上传、展示类型图标与体积、系统默认应用打开、下载到「下载」目录及在 Finder 中显示。

## 2. 范围与文件边界

- **允许改动**：
  - `apps/lyo-app/src-tauri/src/lib.rs`、`apps/lyo-app/src-tauri/tauri.conf.json`（设 `dragDropEnabled: false` 使 HTML5 Drop 与 `<input type=file>` 共用统一路径）
  - `crates/lyo-core/src/blobs.rs`（仅在需要文件名净化/CAS 辅助函数时改动，生产路径严禁 `unwrap`/`expect`/`panic`）
  - `packages/bindings/src/generated/*`（由 `just gen-bindings` 生成）
  - `packages/host-bridge/src/{index.ts,memory.ts}`
  - `packages/editor/src/{fileAttachmentView.ts,LyoEditor.tsx,editor.css}`
  - `packages/ui/src/index.tsx`（传递附件桥接回调与下载 Toast 反馈）
  - `scripts/harness/check-bindings.mjs`（校验新增附件 IPC 命令）
  - `tests/{editor.test.ts,app-shell.test.ts}`、`crates/lyo-core/tests/`（或 `apps/lyo-app/src-tauri` 单测）

## 3. 核心设计规格（经 Opus 5.5 定稿）

1. **Rust 强类型 IPC（`apps/lyo-app/src-tauri/src/lib.rs`，零新增 Tauri 插件，禁 `unwrap`/`expect`）**：
   - `attachment_put(name: String, mime: String, data_base64: String) -> AttachmentMeta { sha256, name, mime, size }`：单次上传上限 50MB，超限返回友好错误且不残留半截数据；复用 `lyo-core` CAS `put_blob`，SQLite 元数据在事务内写入；文件名严格净化（去除路径分隔符与控制字符、截断 255 字节），绝不参与 CAS 路径拼接。
   - `attachment_meta(sha256: String) -> Option<AttachmentBlobMeta>`：区分「已在本机」与「尚未同步到本机」。
   - `attachment_open(sha256: String, name: String) -> ()`：先幂等物化到 `app_cache_dir/open/<sha256>/<净化文件名>`（赋予扩展名供系统识别），macOS 调用 `open`（预留 Windows 分支）。
   - `attachment_download(sha256: String, name: String) -> String`：复制到系统 `Downloads` 目录，重名自动加 ` (1)` 序号，返回最终路径。
   - `attachment_reveal(sha256: String, name: String) -> ()`：macOS 调用 `open -R` 在 Finder 中选中文件。
2. **前端桥接（`packages/host-bridge` + `just gen-bindings`）**：
   - `HostBridge` 新增 `putAttachment`、`getAttachmentMeta`、`openAttachment`、`downloadAttachment`、`revealAttachment`。
   - `InMemoryHostBridge` 使用 `Map<sha256, { bytes, name, mime }>` 与 WebCrypto SHA-256，记录 open/download/reveal 调用供 JSDOM 测试断言。
   - `tauri.conf.json` 窗口设 `"dragDropEnabled": false`，使 HTML5 drag-and-drop 与 `<input type="file">` 走统一 File → bytes 链路。
3. **交互式 `fileAttachmentView.ts` NodeView（不改动 `doc-schema`）**：
   - **空态（`id === ""`）**：高 56px，1px 虚线 `border-default`，圆角 `radius-md`，回形针图标 + 「选择文件，或拖拽到这里」+ 右侧「上传」按钮；插入时自动尝试弹出文件选择器，取消后保留可点击空卡；拖入时切为实线 accent 边框 + 「松开以上传」。
   - **上传中**：显示文件名 + 「正在保存…」+ 底部 2px accent 进度条。
   - **已上传态**：高 56px，hairline 边框，32×32 文件类型色块（pdf→`tint-red`、doc→`tint-blue`、sheet→`tint-green`、slide→`tint-orange`、image→`tint-purple`、archive→`tint-yellow`、other→`tint-gray`）显示扩展名；文件名主名省略、扩展名始终可见；副行 `128 KB · PDF`；悬停显示「打开」「下载」（触发 Toast「已保存到「下载」· 在 Finder 中显示」）「⋯（替换 / 在 Finder 中显示 / 复制文件名 ─ 删除）」。双击打开，单击 NodeSelection。
   - **本机缺失态**：warning 色块 +「文件尚未同步到本机」，仅保留「删除」。
   - **正文拖放/粘贴文件**：将文件拖放到正文或粘贴文件时，自动在落点插入对应附件块并上传。

## 4. 验收标准（AC）

| AC | 描述 | 验证方式 |
|---|---|---|
| `AC-021-01` | Rust 侧文件名净化、`attachment_put`/`meta` 往返、物化幂等性与 >50MB 拒收无残留单测全通，生产路径零 `unwrap`/`expect` | unit (Rust) |
| `AC-021-02` | `just gen-bindings` 与 `check-bindings` 校验全部 5 条新增附件 IPC 零漂移，`InMemoryHostBridge` 全链路实现 | harness + unit |
| `AC-021-03` | `fileAttachmentView` 在空态/上传中/已上传/本机缺失 4 态下渲染正确，JSDOM 跑通「插入 → 选文件上传 → 卡片展示 → 打开/下载/替换/删除」全链路 | unit (JSDOM) |
| `AC-021-04` | 支持文件拖放与粘贴插入附件块；超 50MB 展示友好错误提示且不写入坏节点 | unit (JSDOM) |
