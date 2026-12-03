# Spec 023: Backlog 正确性清理（GFM 表格粘贴、只读状态、移动防环、导出路径记忆、Koofr 凭据复用、块下移）（Phase E）

- **Feature**: `F-023`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成

## 1. 背景与目标

F-016～F-022 交付过程中沉淀了 backlog B-1～B-6，均为用户可感知的正确性/体验缺口。本期一次性清理；B-7（附件分块流式上传，涉及存储与 IPC 协议）不在本期范围，继续留在 backlog。

## 2. 非目标

- 不改 `packages/doc-schema/schema.json`，不新增节点类型。
- 不改同步协议、存储格式、迁移。
- 不做附件 >50MB 流式上传（B-7）。

## 3. 用户可见行为与接口契约

1. **B-1 GFM 管道表格粘贴**（`packages/editor/src/inputRules.ts` 的 `parseMarkdown`，必要时 `markdownPaste.ts`）
   - 识别 GFM 表格：表头行 `| a | b |` + 分隔行 `|---|:--:|---:|`（首尾竖线可省略，列数以表头为准）+ 0..n 数据行，遇空行或不含 `|` 的行结束。
   - 产出 `table > table_row > table_header`（首行）/ `table_cell`（其余行），每个单元格内含一个 `paragraph`，单元格内容走现有 `inlineNode` 行内解析（粗体/代码/链接等）。
   - 数据行列数不足补空单元格，多余列截断；`\|` 转义为字面 `|`；单元格首尾空白去除。
   - 不满足分隔行规则的竖线文本保持为普通段落（不得误判）。代码块围栏内的竖线文本不受影响。
2. **B-2 状态栏只读语义**（`packages/ui/src/index.tsx` 状态栏 + 同步健康页）
   - `status.sync_state === "read_only"`（远端 Schema 版本高于本机，见 `lyo-core/src/storage.rs`）时：`data-state="readonly"`，文案「只读 · 需更新 Lyo」，`title` 提示「其他设备使用了更新版本的文档格式，本机暂停上传，请更新 Lyo」；不再归入「同步失败」。
   - 优先级：read_only > error > synced > pending > 仅本地保存；未配置同步且非只读时仍显示「仅本地保存」。
   - 状态点颜色使用现有 `--lyo-*` warning token，不得硬编码。
3. **B-3「移动到」防环**（`packages/ui/src/index.tsx` 页面菜单 `aria-label="移动到"` 下拉）
   - 选项排除当前页及其全部后代（按 `parent_id` 递归计算，需对异常环形数据有访问集防死循环）。
   - 选项按树形深度缩进显示（用不换行空格或 CSS padding，样式走 token），顺序与侧栏树一致。
   - `onChange` 兜底：若目标是自身或后代则不调用 `movePage` 并 toast「不能移动到自身或子页面下」。
4. **B-4 导出路径记忆**（`packages/ui/src/index.tsx` 导入导出面板）
   - 成功导出 Markdown/PDF 后把所用目录写入 `localStorage["lyo-export-dir"]`（PDF 记其父目录）。
   - 打开面板时优先使用该值，否则 `bridge.defaultExportDir()`；`InMemoryHostBridge.defaultExportDir()` 改为返回 `"~/Documents"` 风格的非 `.` 值（测试环境稳定字符串即可），Rust 端 `HOME` 缺失时回退由 `.` 改为 `std::env::temp_dir()` 字符串（零 `unwrap`）。
5. **B-5 Koofr 快照上传复用凭据**（Rust `upload_snapshot_to_koofr` + host-bridge + UI）
   - IPC 改为 `upload_snapshot_to_koofr(credentials: Option<KoofrCredentials>)`：`None` 时读取已保存的 `PersistedSyncConfig`（`koofr_username`/`koofr_password`/`koofr_webdav_url`），与 `sync_now` 中构造 Koofr 客户端的逻辑抽成同一个辅助函数复用；都缺失返回中文错误「请先在 Koofr 容灾备份中保存凭据」。
   - `just gen-bindings` 重新生成 `packages/bindings`；`HostBridge.uploadSnapshotToKoofr(credentials?: KoofrCredentials)`。
   - UI：`syncConfig.koofr_configured` 为真时「上传本地快照」卡片隐藏用户名/密码输入，显示「将使用已保存的 Koofr 账号 <username>」+ 上传按钮 + 「使用其他账号」折叠入口（展开后才显示输入框并传入显式凭据）；未配置时保持现有表单。
6. **B-6 块下移**（`packages/editor/src/blockActions.ts`）
   - `moveBlock(state, from, to)` 与 `moveBlockTransaction` 语义统一为「移动后该块位于索引 `to`」：`moveBlock(i, i+1)` 使块下移一位；删除 `adjusted = toIndex - 1` 分支，`moveBlock` 直接基于 `moveBlockTransaction` 实现。
   - 检查并修正所有调用方（块手柄菜单上移/下移、拖拽、快捷键 `Mod-Shift-↑/↓` 等）在新语义下行为正确，补首尾边界（首块上移、末块下移为 no-op）。

## 4. 文件边界

允许改动：
- `packages/editor/src/{inputRules.ts,markdownPaste.ts,blockActions.ts,keymap.ts,LyoEditor.tsx}`（后两者仅限 B-6 调用方修正）
- `packages/ui/src/{index.tsx,ui.css}`
- `packages/host-bridge/src/{index.ts,memory.ts}`
- `apps/lyo-app/src-tauri/src/lib.rs`
- `packages/bindings/src/generated/*`（仅由 `just gen-bindings` 生成）
- `tests/{editor,app-shell,ui-foundation}.test.ts`、`apps/lyo-app/src-tauri` 内 Rust 单测
- `docs/specs/023-backlog-correctness.md`（仅回填实施说明）

禁止：改 `doc-schema`、`lyo-core` 存储/同步格式、design-tokens 新增颜色以外的语义（如需新 token 先说明理由）。

## 5. 失败模式与安全边界

- Rust 生产路径零 `unwrap`/`expect`/`panic`/索引越界；凭据不得写入日志或错误文案。
- GFM 解析对任意输入不得抛异常（超长行、只有分隔行、列数 0 时降级为段落）。
- 防环计算对 `parent_id` 自环/环形数据必须终止。

## 6. 性能影响

全部为前端/IPC 轻量逻辑，不进入首屏启动路径，`check-startup-imports` 不变。

## 7. 验收条款（Acceptance Criteria）

| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-023-01` | `parseMarkdown`/`pasteMarkdown` 将 GFM 管道表格解析为 `table`（首行 `table_header`），覆盖：对齐分隔行、省略首尾竖线、列数不齐补齐/截断、`\|` 转义、行内粗体/代码；非表格竖线文本与代码围栏内文本保持原样 | unit (Vitest) |
| `AC-023-02` | `sync_state=read_only` 时状态栏 `data-state="readonly"`、文案「只读 · 需更新 Lyo」且不显示「同步失败」；`error` 与未配置时文案保持原语义 | unit (JSDOM) |
| `AC-023-03` | 「移动到」下拉不含当前页及其所有后代、按层级缩进；构造环形 `parent_id` 数据不死循环；对自身/后代的移动不调用 `movePage` | unit (JSDOM) |
| `AC-023-04` | 导出成功后 `localStorage["lyo-export-dir"]` 记录目录并在下次打开面板时回填；InMemory 与 Rust 默认目录均不再返回 `.` | unit (JSDOM) + unit (Rust) |
| `AC-023-05` | `upload_snapshot_to_koofr(None)` 复用已保存凭据（Rust 单测覆盖「有保存凭据」「无凭据报中文错误」两路径）；bindings 零漂移；已配置时 UI 不显示凭据输入、可通过「使用其他账号」传显式凭据 | unit (Rust) + harness + unit (JSDOM) |
| `AC-023-06` | `moveBlock(i, i+1)` 下移一位、`moveBlock(i, i-1)` 上移一位，首块上移/末块下移 no-op，单次 Undo 还原；块菜单「下移」与快捷键路径在 JSDOM 中实际改变顺序 | unit (JSDOM) |

## 8. 实施说明

- B-1 按表头列数构建表格，复用行内解析，处理管道转义、缺列和多余列。解析器按围栏匹配代码块并保留内部换行。
- B-2 状态栏与同步健康页共用只读文案和提示，使用现有警告色 token。
- B-3 移动选项按侧栏树的顺序和层级显示。后代遍历使用访问集，下拉变更时复查目标并提示非法移动。
- B-4 Markdown 成功后保存目标目录，PDF 成功后保存文件的父目录。面板打开时优先读取上次成功的目录，原生端无 `HOME` 时使用系统临时目录。
- B-5 快照上传和增量同步复用 Koofr 客户端构造逻辑。使用已保存账号时沿用该账号的 WebDAV 地址，显式指定其他账号时沿用原表单的默认 Koofr 地址。
- B-6 `moveBlock` 委托给 `moveBlockTransaction`，目标索引为移动后的索引。块手柄菜单已传入相邻索引，拖拽由 ProseMirror 按实际落点处理。补上 `Mod-Shift-↑/↓`，移动块时保留块内选区，边界处不产生事务。JSDOM 验证菜单和快捷键各可用一次撤销恢复。
