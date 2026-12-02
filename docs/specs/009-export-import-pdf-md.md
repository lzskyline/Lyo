# Spec 009: Rust 唯一实现的 Markdown 导出/导入与 Typst 中文 PDF 导出

- **Feature**: `F-009`
- **Phase**: `P2`
- **状态**: `ready`

## 1. 目标
严格遵循 `ADR-0004`（序列化只在 Rust 实现）与 `ADR-0007`（Rust 内嵌 Typst PDF），在 `crates/lyo-core` 中实现基于真实 `loro-prosemirror` 文档 AST 的单源 **Markdown 导出（单页/子树 + `assets/`）**、**生产级 Typst 中文 PDF 导出（含书签/目录/页码/合并重复表头表格/矢量图表）** 以及 **Markdown 文件/文件夹/ZIP 导入（写入真实富文本 `LoroDoc` + CAS 附件 + `pre_import` 版本保护）**，并通过强类型 `tauri-specta` IPC 与 `HostBridge` 接入桌面端工作区 UI。

## 2. 非目标
- 不在本任务中实现 wolai 逆向与迁移导入（留待 `F-010`）。
- 不在本任务中实现服务端自动 Koofr Markdown 镜像定时任务（留待 `F-011` / `F-013`，但本任务提供的 `export_subtree_markdown` 必须可直接被 `lyo-sync-server backup-mirror` 复用）。
- 不做最终的整体视觉大重构（UI 面板仅按 `var(--lyo-*)` Token 提供清晰可用的导入导出入口）。

## 3. 接口与产品契约
1. **Rust 单源文档 AST 提取与构建（`crates/lyo-core`）**：
   - 从 `LoroDoc` 的 `loro-prosemirror` `doc` 根 Map（`nodeName` / `attributes` / `children` / `LoroText` 富文本 delta）完整提取结构化文档 AST，覆盖 `packages/doc-schema/schema.json` 全部节点与 Mark（`paragraph`、`heading` 1–4、`bullet_list`、`ordered_list`、`list_item`、`task_list`、`task_item`、`blockquote`、`callout`、`toggle`、`horizontal_rule`、`code_block`、`table`/`table_row`/`table_header`/`table_cell`、`image`、`file_attachment`、`diagram`、`math_block`、`unknown_block`、`hard_break`，以及 `bold`/`italic`/`underline`/`strike`/`code`/`link`/`text_color`/`bg_color`/`math_inline`/`page_mention`）；若旧文档仅有纯文本容器 `content`/`text`，则自动降级为段落 AST。
   - 同时提供将结构化 AST 写入 `loro-prosemirror` 兼容 `LoroDoc` 的构建器（导入后的页面在 `<LyoEditor>` 中原生呈现为对应富文本块与 Mark，无需二次转换）。
2. **Rust 唯一 Markdown 导出（`crates/lyo-core/src/export.rs`）**：
   - 提供 `VaultStorage::export_page_markdown(doc_id, output_dir, blobs_root)` 与 `VaultStorage::export_subtree_markdown(root_doc_id: Option<&str>, output_dir, blobs_root)`（`None` 表示导出整棵非删除页面树，直接供未来 `lyo-sync-server backup-mirror` 复用），返回 `MarkdownExportReport { exported_pages, exported_assets, output_files }`。
   - 文件组织：单页导出 `<sanitized_title>.md` + `assets/`；子树导出按页面树父子关系映射目录层级（文件名消毒去特殊字符防路径穿越，同目录重名自动去重），并将引用的本地 CAS 附件/图片复制到相对路径 `assets/` 下，Markdown 内写正确相对路径。
   - 降级与保真规则（严格对齐 PRD §3.6 与 ARCHITECTURE §6）：
     - 无合并单元格（所有 `colspan == 1 && rowspan == 1`）且单元格为单行文本的表格 → 标准 GFM 管道表格；
     - 含 `colspan > 1` / `rowspan > 1` 或多块内容的表格 → 自动降级为干净 HTML `<table>`（保留 `colspan`、`rowspan`、`<th>`/`<td>` 与语义 `data-background`）；
     - `callout` → GitHub Alerts（按语义 `tone` 映射 `[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]`）；
     - `toggle` → `<details><summary>...</summary>...</details>`；
     - `diagram` → 对应 ```` ```mermaid ```` / ```` ```plantuml ```` 围栏块；
     - `math_block` → `$$...$$`，`math_inline` → `$...$`；
     - `task_list` → `- [ ] ` / `- [x] `；
     - `page_mention` → `[[<label>]]`（带锚点时保留 `#anchor`）；
     - `unknown_block` → HTML 注释 `<!-- lyo:unknown_block original_type="..." ... -->` 完整保留原始负载。
3. **Rust 内嵌 Typst 生产中文 PDF 导出（`crates/lyo-core/src/export.rs`）**：
   - 保留既有 Spike 公共 API 兼容，新增生产接口 `VaultStorage::export_page_pdf_bytes(doc_id, blobs_root, theme)` 与 `VaultStorage::export_page_pdf(doc_id, output_path, blobs_root, theme)`，返回 `PdfExportSummary { output_path, bytes_written, elapsed_ms, embedded_diagrams, embedded_images }`。
   - 全链路 **JSON 数据虚拟文件注入**（`data.json` + `tokens.typ` + 虚拟 `diagrams/*.svg` / `images/*`）：**绝不拼接 Typst 源码字符串**，任何用户输入（如 `#panic("inject")`、`= fake`、`*bold*`）均作为纯数据渲染。
   - 排版能力：基于 `packages/design-tokens/src/generated/tokens.typ` 的飞书版式、A4 页面、页眉/页码（`第 X / Y 页`）、PDF 书签（`/Outlines`）与自动目录（含标题时生成）、列表/待办/引用/Callout/Toggle/代码块/分割线、**合并单元格表格且支持跨页重复表头（`table.header(...)`）与语义单元格底色**、CAS 图片嵌入、以及优先从 SQLite `diagram_cache` 取出已清洗矢量 SVG 嵌入（未缓存时优雅降级渲染源码块，绝不崩溃或外网请求）。
4. **Rust Markdown 文件 / 目录 / ZIP 导入器（`crates/lyo-core/src/importer.rs`）**：
   - 提供 `VaultStorage::import_markdown_path(source_path, parent_id, blobs_root)`，自动识别单个 `.md` 文件、嵌套目录树或 `.zip` 压缩包，返回 `ImportReport { imported_pages, created_doc_ids, imported_blobs, skipped_files, warnings }`。
   - 解析 Markdown（标题 H1–H4、段落、行内粗/斜/删/行内码/链接/行内公式、无序/有序/待办列表、引用、GitHub Alerts → `callout`、`<details>` → `toggle`、代码块、```` ```mermaid ```` / ```` ```plantuml ```` → `diagram`、`$$` → `math_block`、GFM 表格与 HTML 合并单元格 `<table>`、相对路径图片/附件写入 CAS `blobs_root` 并生成 `image`/`file_attachment`、站内相对 `.md` 链接转为 `page_mention`）；自动折叠连续空行。
   - 安全与保护：严格拦截 ZIP Slip / `..` 路径穿越与非法绝对路径；若导入目标父页或同名覆盖页已存在，导入前先创建 `reason = "pre_import"` 保护版本（同时在 `VaultStorage` 事务中原子写入页面树、`docs`、投影与索引，并更新 FTS5/反链/分块）。
5. **Tauri IPC、HostBridge 与桌面 UI（`apps/lyo-app/src-tauri` + `packages/bindings` + `packages/host-bridge` + `packages/ui`）**：
   - 通过 `tauri-specta` 新增 4 条强类型命令（重新生成绑定并纳入 `scripts/harness/check-bindings.mjs` 必检，零漂移）：
     - `default_export_dir() -> String`
     - `export_markdown(doc_id: Option<String>, output_dir: String, include_children: bool) -> MarkdownExportSummary`
     - `export_pdf(doc_id: String, output_path: String, theme: String) -> PdfExportSummary`
     - `import_markdown(source_path: String, parent_id: Option<String>) -> ImportSummary`
   - 在 `packages/host-bridge`（`TauriHostBridge` + `InMemoryHostBridge`）与 `packages/ui` 顶栏中提供「导入/导出」弹窗（严格使用 `var(--lyo-*)` Token），支持导出当前页 Markdown、导出当前页及子页 Markdown、导出当前页 Typst PDF、以及导入 Markdown 文件/文件夹/ZIP 后自动刷新页面树并打开导入页面。

## 4. 文件边界
- 改动限于：`Cargo.toml`、`Cargo.lock`、`crates/lyo-core/Cargo.toml`、`crates/lyo-core/src/{export,importer,lib,projection,storage}.rs`（若新增纯 Rust MIT/Apache 依赖如 `pulldown-cmark` / `zip`（`default-features = false, features = ["deflate"]`），必须通过 `cargo-deny` 校验）、`crates/lyo-core/tests/f009_ac.rs`、`apps/lyo-app/src-tauri/src/lib.rs`、`packages/bindings/`、`packages/host-bridge/`、`packages/ui/src/{index.tsx,ui.css}`、`scripts/harness/check-bindings.mjs`、`tests/app-shell.test.ts`（或 `tests/export-import.test.ts`）。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`。

## 5. 失败模式与安全边界
- **序列化单一来源**：前端 TypeScript 禁止重复实现 Markdown/PDF 导出序列化（全部走 Rust `lyo-core`）。
- **防 Typst 注入**：用户内容绝不拼进 Typst 源码；所有用户输入仅通过 `data.json` 读取。
- **防路径穿越**：ZIP 解压、Markdown 导出文件名与导入相对资源路径均严禁逃逸目标目录；超限或非法路径返回结构化 `CoreError::InvalidInput`。
- **零 Panic**：`lyo-core` 与 Tauri 生产路径严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`；日志与错误不泄露笔记正文。

## 6. 性能影响
- 15 KB 含中文/表格/图表的典型文档 Typst PDF 编译保持 ≤ 1500 ms；单页 Markdown 导出 ≤ 50 ms。
- 导出/导入耗时操作在 Tauri 侧走 `spawn_blocking`，不阻塞主线程 UI。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-009-01` | Rust 单源 Markdown 导出支持单页与嵌套子树、`assets/` 附件相对路径复制，普通表格转 GFM、合并单元格表格降级 HTML `<table>`（保留 `rowspan`/`colspan`）、Callout 转 GitHub Alerts、Toggle 转 `<details>`、`diagram`/`math`/`unknown_block` 保真 | unit |
| `AC-009-02` | Rust 内嵌 Typst 生产 PDF 导出支持真实 Loro 文档 AST（中文混排、目录与 `/Outlines` 书签、页码、合并单元格与跨页重复表头、SQLite 缓存矢量 SVG 嵌入及未缓存安全回退、抗 `#panic` 注入） | unit |
| `AC-009-03` | Rust Markdown 导入器支持单 `.md`、目录树与 `.zip` 压缩包，输出 `loro-prosemirror` 富文本 LoroDoc（折叠空行、附件入 CAS、页面引用解析）、拦截 ZIP/路径穿越，并在覆盖/目标父页上自动创建 `pre_import` 版本 | unit |
| `AC-009-04` | `export_markdown` / `export_pdf` / `import_markdown` / `default_export_dir` 强类型 IPC 绑定零漂移（`check-bindings`），`HostBridge` 与桌面 UI 导入导出交互测试通过，且 `cargo-deny`、`cargo build -p lyo-app` 与 `just verify` 全绿 | integration |
