# Spec 029: 无名页面标题与回收站子页面处理（Phase E）

- **Feature**: `F-029`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-027

## 1. 背景与目标

用户 2026-12-04 反馈两个问题。

### 1.1 「未命名页面」置灰逻辑生硬

现状：

- 新建页面时，前端把字面量 `"未命名页面"` 作为真实标题写入存储：`packages/ui/src/index.tsx` 的 `createPage` 调用 `bridge.createPage(parentId, "未命名页面")`。
- `saveTitle` 把清空的标题强制写回 `"未命名页面"`。
- 侧栏 `navRow` 用 `pageTitle(page) === "未命名页面"` 判断是否置灰。
- 结果：用户真把页面命名为「未命名页面」时也被置灰；而真正的「无名」状态在存储里不存在。

存储层的情况：

- `lyo-core` 的 `create_page` / `rename_page` 只经过 `validate_text`（仅拒绝 NUL），空字符串合法。
- `page_index.title` 是 `NOT NULL`，空串满足约束。
- `export.rs` 的 `safe_stem("")` 已回落为 `Untitled` 文件名。
- 因此存储结构可以表示无名文档。
- 唯一的不一致：`page_entry` 在 Loro meta 缺失 `title` 时回落为 `DEFAULT_PAGE_TITLE = "Untitled"`。

目标：统一为「空标题 = 无名」。

- 无名页面在标题输入框里显示灰色 placeholder「未命名页面」，在其他所有展示位置显示灰色「未命名页面」。
- 只要有真实标题（哪怕字面就是「未命名页面」）就显示为实色。

### 1.2 右键「移入回收站」对子页面的处理

现状：`soft_delete_page` 只给目标节点写 `deleted_at`。它的子页面仍是未删除状态，但父节点被过滤。前端 `tree` 因父 id 不在已知集合，把子页面挂到根级显示，看起来像「子页面跳到了最外层」。用户不会被询问。

额外发现（零丢数风险）：`purge_expired_trash` 对过期的被删页面调用 Loro `tree.delete(node)`，这会连带删除整棵子树。若子页面仍是未删除状态，会在 30 天后被静默清除。

目标：

- 删除有未删除子页面的页面时，询问用户：「连同 N 个子页面一起移入回收站」或「仅移除此页面（子页面保留）」。
- 两种结果都可从回收站恢复。
- 清空过期回收站永不连带删除仍存活的页面。

## 2. 非目标

- 不迁移已有数据：已存在且标题字面为「未命名页面」的页面视为用户有名字，按实色显示。用户清空标题即可变成无名。
- 不改 `packages/doc-schema/schema.json`；不改同步协议；不新增 Loro meta 字段（级联删除用相同的 `deleted_at` 值关联，见 3.2）。
- 不改回收站保留期、批量删除防护（`BulkDeletePolicy`）阈值。

## 3. 设计

### 3.1 无名标题

前端（`packages/ui`）：

- `createPage` 以空串创建页面。
- `saveTitle` 中 `title.trim()` 为空时保存空串，不再强制写入「未命名页面」。
- 页面标题输入框为空时显示 placeholder「未命名页面」，用 token 的弱化文字色（`var(--lyo-*)`）。
- 新增统一的判定与展示 helper（如 `isUntitled(page) = !page.title.trim()` 与 `pageTitle()`）。所有展示标题的位置都用它，置灰条件改为 `isUntitled` 而非字符串相等。覆盖面包括：
  - 侧栏树、置顶、最近；
  - 首页列表、搜索结果、回收站列表；
  - 标签页 / 窗口标题、面包屑；
  - `@` 提及与反链列表、移动到菜单、删除确认文案。
- 窗口 / 文档标题（`document.title` 或 Tauri 窗口标题，若有）对无名页面显示「未命名页面」。

`lyo-core`：

- `DEFAULT_PAGE_TITLE` 回落改为空串，使「缺失 title meta」与「空标题」等价，前端统一显示 placeholder。
- 核对搜索、反链、导出 Markdown / Typst 的标题输出对空标题行为合理：
  - 导出文件名继续回落；
  - 正文中不得输出空的 `# ` 标题行，必要时省略或用「未命名页面」。
  - 结论记入第 6 节。

### 3.2 移入回收站：询问是否连带子页面

`lyo-core`（`storage.rs`）：

- 为删除提供模式参数，例如 `soft_delete_page_with_mode(doc_id, deleted_at, mode)`，`mode ∈ {WithChildren, OnlyThis}`。
  - 保留原 `soft_delete_page` 的签名与语义，或在第 6 节说明替代方式。
  - 所有写入在一次 Loro commit + 一个 SQLite 事务内完成，并经过 `guard_page_deletions_tx`。
- **WithChildren**：给目标及其所有未删除后代写入相同的 `deleted_at` 与各自的 `delete_vv`。已在回收站的后代保持原 `deleted_at` 不变。
- **OnlyThis**：先把目标的直接子页面按原顺序移到目标的父级、紧随目标原位置（`mov_to`），再只标记目标删除。效果是子页面「上移一级」，而不是跳到根级。
- **恢复**：`restore_page(doc_id)` 恢复目标，并一并恢复与它 `deleted_at` 相同且位于其子树中的后代（即同一次级联删除的页面）。更早单独删除的后代不受影响。若目标的父页面仍在回收站，恢复后把目标移到根级（或最近的未删除祖先下），保证可见、可达。
- **清空过期**：`purge_expired_trash` 在 `tree.delete(node)` 前，把该节点下仍未删除（或不在本次过期集合中）的子孙节点移出到最近的存活祖先或根级，保证绝不连带删除仍存活或未到期的页面。需补测试证明。

IPC（`apps/lyo-app/src-tauri/src/lib.rs`）：

- 新增或扩展命令（例如 `soft_delete_page` 增加 `include_children: bool`）。
- 由 specta 重新生成 `packages/bindings`；同步更新 `packages/host-bridge` 及其 mock / web bridge。

前端：

- 右键或「…」菜单的「移入回收站」：
  - 若目标没有未删除子页面，直接删除，行为同现在。
  - 若有，弹出确认对话框（使用现有 `Dialog` 组件和 token 样式），标题如「移入回收站」，正文说明「“{标题}”下有 N 个子页面」，提供三个按钮：
    - 「连同子页面一起删除」（主按钮，危险色）；
    - 「仅删除此页面」（次按钮，说明子页面会上移一级）；
    - 「取消」。
  - Esc 等同取消。
- 当前打开的页面或其后代被连带删除时，关闭文档，行为同现在删除当前页。
- 回收站列表：级联删除的子页面不再平铺成独立条目。以批次根页面展示，附「含 N 个子页面」，恢复按钮恢复整批。单独删除的页面照常展示。

## 4. 文件边界

- `crates/lyo-core/src/storage.rs`
- `crates/lyo-core/src/export.rs`（仅空标题输出）
- `crates/lyo-core` 的测试文件
- `apps/lyo-app/src-tauri/src/lib.rs`
- `packages/bindings`（生成物）
- `packages/host-bridge`
- `packages/ui/src/index.tsx`、`packages/ui/src/HomeView.tsx`，以及 `packages/ui` 下其他展示页面标题的组件与样式
- `tests/` 下相关前端测试
- 本 spec 第 6 节

## 5. 验收标准

- **AC-029-01**：
  - 新建页面存储标题为空串。
  - 标题输入框为空时显示灰色 placeholder「未命名页面」。
  - 清空标题后保存为空串。
  - 侧栏、首页、搜索、回收站、提及 / 反链、面包屑等展示位置对空标题显示灰色「未命名页面」。
  - 标题字面为「未命名页面」的页面在所有位置显示为实色。
  - 有前端测试覆盖空标题与同名字面标题两种情况。
- **AC-029-02**：
  - `lyo-core` 中 title meta 缺失与空串都回落为空标题。
  - 空标题页面可被创建、重命名、搜索、导出（文件名回落、正文无空标题行），且不报错。
  - 有 Rust 测试覆盖。
- **AC-029-03**：
  - 有未删除子页面的页面「移入回收站」时弹出三选项确认框；无子页面时直接删除。
  - 选「连同子页面」后，目标与全部未删除后代进入回收站，侧栏不再出现它们。
  - 选「仅删除此页面」后，子页面按原顺序上移到目标原父级的原位置，而不是根级。
  - Rust 与前端测试覆盖。
- **AC-029-04**：
  - 回收站中级联删除的批次以根页面展示并标注子页面数。
  - 恢复根页面恢复同批后代并还原层级；更早单独删除的后代不被一起恢复。
  - 父页面仍在回收站时恢复子页面，子页面出现在可见位置。
  - Rust 测试覆盖。
- **AC-029-05**：`purge_expired_trash` 永不连带删除仍存活或未到期的子孙页面。有 Rust 测试：删除父页面（仅此页面或旧数据中子页面未删），过期清理后子页面仍存在且内容完好。
- **AC-029-06**：`just verify` 通过；`node scripts/harness/check-specs.mjs --verify-ac F-029` 通过。

## 6. 实施记录（实施者填写）

| 验收项 | 实施与证据 |
| --- | --- |
| AC-029-01 | 新建与清空保存空串。输入框、侧栏树与置顶、首页及位置、搜索和最近访问、回收站、反链、面包屑、移动目标与删除确认共用空标题判定，窗口文档标题使用同一展示文案。提及相关的编辑器改动限于 `mentions.ts` 的可选 `untitled` 字段与 `LyoEditor.tsx` 的候选标签标记，颜色沿用 UI 的文字 token。`tests/app-shell.test.ts` 覆盖空标题与字面标题并存、清空保存、各列表显示和 PDF 文件名。 |
| AC-029-02 | Loro 缺失标题与空串的读取和重建投影均得到空串。可按正文找到无名页面，搜索与反链返回真实空标题，显示层补占位。Markdown 沿用 `Untitled.md` 回落，正文只写文档块。Typst PDF 省略空页面标题，桌面端目录导出回落为 `lyo-export.pdf`。`missing_and_empty_titles_share_search_and_export_behavior` 覆盖元数据、搜索、反链和两种导出。 |
| AC-029-03 | 有活跃后代的页面通过共用 `Dialog` 确认删除模式，支持取消和 Esc。叶页直接删除。级联标记未删除后代，并记录每页 `delete_vv`。仅删除此页时，Loro 将直接子页依原顺序移到目标之后。一次 Loro commit 和 SQLite 事务覆盖整次操作，继续调用批量删除保护。Specta 生成 `includeChildren`，桌面与 Web bridge 均接入。`soft_delete_page` 及其 policy 版本保留原单节点语义。前端交互和 Rust 批次、顺序、批量防护测试均覆盖。 |
| AC-029-04 | 回收站按同时间戳且同祖先链的页面分组，展示根页面、后代数量及批次内的删除后修改提示。恢复根页面会恢复同批后代，较早的独立删除项留在回收站。被恢复页面的父级仍在回收站时移至最近的存活祖先或根级。前端确认弹窗测试和 Rust 恢复测试均覆盖。 |
| AC-029-05 | 清理先从过期节点下移出仍存活、未到期或受批量删除保护的子树，再清除到期集合，同一事务内重建页面投影。Rust 测试覆盖旧单节点删除、仅删除父页、保留未到期的删除项和仍存活的正文与索引，以及 20 页级联触发的保护。 |
| AC-029-06 | `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-029` 均通过。全量验证包含 226 项前端测试、80 项 Rust 测试、5 项同步 fuzz 套件、10 项 harness 规则和 Vite 构建。IPC 参数转发有前端测试覆盖。 |

主控已独立审查存储删除、恢复和清理。批次时间戳在本机去重。两个设备同毫秒独立删除具有祖先关系的节点时，恢复可能额外带回对端节点。对端离线并发在即将清理的父页面下新建子页时，合并后仍可能受既有 Loro 父节点 tombstone 语义影响。

linked worktree 的 `just doctor` 仅查找目录形式的 `.git/hooks`。全量验证使用同一源码和实际共享 hooks 的临时目录，Vitest 串行执行文件并延长超时以避开并行构建造成的抖动。
