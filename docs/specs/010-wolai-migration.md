# Spec 010: wolai 逆向分析与幂等迁移导入器

- **Feature**: `F-010`
- **Phase**: `P2`
- **状态**: `ready`

## 1. 目标
基于对本机 wolai 桌面客户端（Electron 壳 + `~/Library/Application Support/wolai/IndexedDB/https_www.wolai.com_0.indexeddb.leveldb`）的只读结构分析（确认核心对象库 `wolai.block` 与字段 `id`、`parent_id`、`parent_type`、`page_id`、`workspace_id`、`type`、`attributes`、`sub_nodes`）以及 wolai 官方导出格式（Markdown/HTML + `media/`/`assets/` 目录或 ZIP），在 `crates/lyo-core` 中实现**按 `wolai_block_id` 幂等迁入的 wolai 导入器**，落盘完全脱敏的合成测试夹具 `tests/fixtures/import/wolai/`，并通过强类型 Tauri IPC 与桌面端「导入与导出」弹窗提供一键迁入入口，完成 P2 阶段收官。

## 2. 非目标
- 不修改、不劫持本机已安装的 `/Applications/wolai.app` 或其运行中的 LevelDB/Cookie 文件；不在仓库中存放任何真实用户笔记数据或 Cookie。
- 不依赖 wolai 在线私有 API 或逆向登录鉴权（严格遵循离线不变量，只导入本地导出包或结构化块导出文件）。
- 不实现 wolai 多维表格（database）动态视图/公式（遇到此类未知/不支持块统一保留为 `unknown_block` 并附带原始 JSON 负载与导入警告，保证零丢数）。

## 3. 接口与产品契约
1. **双格式自动识别（`crates/lyo-core/src/importer.rs`）**：
   - 新增 `VaultStorage::import_wolai_path(source_path: &Path, parent_id: Option<&str>, blobs_root: &Path) -> Result<ImportReport>`，自动识别两类合法本地输入：
     - **格式 A：wolai 结构化块 JSON（匹配 `wolai.block` 规范）**：
       - 支持单 JSON 文件（或包含 `blocks.json` + `media/`/`assets/` 的目录/ZIP），兼容数组 `[Block, ...]`、对象 `{ "blocks": [...] }` 或以 `block_id` 为键的映射 `{ "<id>": Block, ... }`；
       - 每个块包含 `id`、`type`、`parent_id`、`page_id`、`attributes`（如 `title`/`level`/`checked`/`language`/`color`/`background`/`src`/`name`/`rows`/`colspan`/`rowspan`/`summary`/`open` 等）、`sub_nodes`（有序子块 ID 列表）；
       - 完整映射：`page` → Lyo 页面树节点、`text` → `paragraph`、`heading` (1–4) → `heading`、`bull_list` → `bullet_list`、`enum_list` → `ordered_list`、`todo_list` → `task_list`、`toggle_list` → `toggle`、`quote` → `blockquote`、`callout` → `callout`（颜色吸附到 7 语义色）、`code` → `code_block`（`mermaid`/`plantuml` 自动转 `diagram`）、`divider` → `horizontal_rule`、`image` → `image`（本地资源入 CAS）、`file` → `file_attachment`（入 CAS）、`simple_table`/`table` → `table`（保留 `colspan`/`rowspan` 与语义底色）、`block_equation` → `math_block`、`column_list`/`column` → 线性展开保留全部子块；未知类型（如 `database`/`embed`）保留为 `unknown_block`（完整保留 `original_type` 与原始 JSON `raw`）并在 `warnings` 中记录；
       - 支持行内富文本片段（`[[text, [["b"], ["i"], ["u"], ["s"], ["c"], ["a", href], ["fc", color], ["bc", bg], ["e", latex], ["bi", target_block_id]]]]` 及标准字符串），将内部块/页面引用 `bi` 解析为真实 Lyo `page_mention`。
     - **格式 B：wolai 官方导出包（Markdown / HTML 目录或 ZIP）**：
       - 解析 wolai 导出的嵌套目录或 `.zip`（含 `.md`、`.html` 以及 `media/` / `assets/` / `images/` 资源目录）；
       - 从文件名后缀（如 `项目文档 2f8a9c1b3d4e5f6a7b8c9d.md` 中的稳定 wolai ID，或 HTML `data-block-id`/`id`、或相对路径归一化哈希）提取稳定的 `wolai_block_id` 并清洗页面展示标题；
       - 支持 wolai 导出特有的 HTML 结构（`wolai-callout` / `wolai-toggle` / 合并单元格 `<table>` / 内联颜色样式吸附至语义色）与 wolai Markdown（复用 `F-009` 完整 Markdown/CAS 导入管线，并将 `https://www.wolai.com/<wolai_id>` 与相对 `.md` 链接改写为 `page_mention`）。
2. **按 `wolai_block_id` 真正幂等导入与版本保护**：
   - 在 SQLite `meta` 表内以键 `import:wolai:<wolai_block_id>` 事务性持久化 `wolai_block_id -> lyo_doc_id` 映射（不破坏既有数据库 schema，且若原映射页面已被彻底清除则自动重建）；
   - 重复导入同一导出包或增量更新后的导出包时：已存在的 `wolai_block_id` **原地更新对应页面**（不产生重复页面！），且在覆盖写入前自动创建 `reason = "pre_import"` 保护版本；新增页面挂入正确父节点并补齐跨页 `page_mention` 链接与反链索引；
   - 严格沿用 ZIP Slip / 编码 `..` 路径穿越 / 符号链接 / 单文件与总大小上限校验。
3. **完全脱敏的合成测试夹具（`tests/fixtures/import/wolai/`）**：
   - 在 `tests/fixtures/import/wolai/` 中放置最小、完全合成脱敏的参考夹具（`wolai-blocks.json` + 对应资源 + 导出目录样例，零真实个人数据），供 `crates/lyo-core/tests/f010_ac.rs` 驱动验收测试。
4. **Tauri IPC、HostBridge 与桌面 UI 接入**：
   - 在 `apps/lyo-app/src-tauri/src/lib.rs` 新增 `import_wolai(app, source_path: String, parent_id: Option<String>) -> CommandResult<ImportSummary>`（`#[tauri::command] #[specta]` + `spawn_blocking`）；
   - 重新运行 `just gen-bindings` 保持 `packages/bindings` 零漂移，并将 `import_wolai` 加入 `scripts/harness/check-bindings.mjs` 必检清单；
   - 在 `packages/host-bridge`（`LyoHostBridge`、`TauriHostBridge`、`InMemoryHostBridge`）与 `packages/ui/src/index.tsx`「导入与导出」弹窗中新增 **「导入 wolai」** 入口（严格使用 `var(--lyo-*)` Token），导入成功后自动刷新页面树并打开首个迁入页面。

## 4. 文件边界
- 改动限于：`crates/lyo-core/src/{importer,storage,lib}.rs`、`crates/lyo-core/tests/f010_ac.rs`、`tests/fixtures/import/wolai/`、`apps/lyo-app/src-tauri/src/lib.rs`、`packages/bindings/`、`packages/host-bridge/`、`packages/ui/src/{index.tsx,ui.css}`、`scripts/harness/check-bindings.mjs`、`tests/app-shell.test.ts`（如需补充 TS 桥接测试）。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`，严禁触碰 `/Applications/wolai.app` 或 `~/Library/Application Support/wolai`。

## 5. 失败模式与安全边界
- **零外部网络请求**：导入过程绝不访问 `wolai.com` 或下载远程图片（遇远程图片 URL 保留原 `src` 并在 `warnings` 记录，不发网络请求；本地 `media/`/`assets/` 正常写入 CAS）。
- **防路径穿越与超限**：ZIP Slip、编码 `..`、符号链接、超限文件一律拒绝并回滚 SQLite 事务。
- **零丢数**：未知 wolai 块（如 `database`）完整保存为 `unknown_block`（含 `original_type` 与原始 JSON）；幂等重导前必打 `pre_import` 版本。
- **零 Panic**：`lyo-core` 与 Tauri 生产路径严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。

## 6. 性能影响
- 导入全过程单 SQLite 事务 + `spawn_blocking`，100 页以内迁入耗时 < 1 s，不阻塞 UI。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-010-01` | 基于脱敏夹具 `tests/fixtures/import/wolai/` 验证 wolai 结构化 `wolai.block` JSON 导入：父子页面树、标题/列表/待办/Callout/Toggle/代码块/Mermaid/合并表格/行内格式与跨页引用、本地附件入 CAS，未知块（如 `database`）保留为 `unknown_block` 且零丢数 | unit |
| `AC-010-02` | 验证 wolai 官方导出目录与 `.zip`（含带 wolai ID 文件名、HTML 合并表格/Callout、`media/` 附件与 `wolai.com/<id>` 内链改写）导入，且拦截 ZIP Slip/路径穿越与不发起任何外部网络请求 | unit |
| `AC-010-03` | 验证按 `wolai_block_id` 重复/增量导入严格幂等（不生成重复页面、原地更新内容、覆盖前自动创建 `pre_import` 版本、反链与中文搜索立即可查），且 `import_wolai` IPC 绑定零漂移（`check-bindings`）、UI 入口与 `just verify` 全绿 | integration |
