# Lyo — Agent 宪章

Lyo 是 local-first 的个人多端笔记（Tauri v2 + Rust `lyo-core` + ProseMirror/Loro）。本期交付 macOS 版本与极简 CLI 服务端，保持 Windows/Android 架构兼容。权威文档：`docs/prd/PRD.md`、`docs/arch/ARCHITECTURE.md`、`docs/lyo-engineering-harness.md`、`docs/adr/`。

## 会话协议（必须执行）
- 开始：1) `just doctor` 2) 读 `docs/PROGRESS.md` 最后 3 条和 `docs/roadmap/features.json` 3) `just status` 取下一个任务 4) 读对应 spec 和相关子目录 `AGENTS.md`。
- 执行：主控 Agent 细化 spec、接口契约与文件边界，通过 T3 `delegate_task` 委派 GPT-6.2 Sol（`codex` / `icodeproxy/gpt-6.2-sol`）落地代码与测试；委派后立即结束本轮，等待 T3 完成回调自动唤醒，禁止 `sleep`/`task_status` 轮询；主控独立审查 diff 并复跑门禁验收。
- 结束：1) 主控跑与改动匹配的门禁并逐条核验 AC 2) 更新 `features.json`（状态和证据）3) 追加 `docs/PROGRESS.md` 一条（滚动保留最近 20 条）4) 主控执行 `git commit`（带 `Feature:` / `Executor:` / 必要时 `Risk-Review:` trailer）。
- 一次会话只推进一个 feature。发现的新问题记到 `features.json` 的 backlog，不要顺手修。

## 红线（违反即视为失败）
1. **零丢数**：`lyo-core` 和 `sync` 生产路径禁用 `unwrap`/`expect`/`panic`/`indexing_slicing`；所有写操作在 SQLite 事务内；不得删除或绕过迁移测试和 Fuzz。
2. **单一写者**：已打开文档的 `LoroDoc` 只在前端；`PeerID` 每会话随机生成；`loro` crate 与 `loro-crdt` npm 锁定同一版本。
3. **Schema 只做加法演进**：改 `packages/doc-schema/schema.json` 必须走 `docs/playbooks/change-doc-schema.md`；未知节点原样保留为 `unknown_block`。
4. **固定美学**：样式只能引用 `design-tokens`（`var(--lyo-*)` 或生成常量）；禁止硬编码颜色、字号、行高、字体族。
5. **离线不变量**：除同步域名和 Koofr 外禁止任何网络请求；Mermaid、PlantUML、KaTeX、Typst 不得进入首屏启动路径。
6. **单一来源**：IPC 类型由 Rust `specta` 生成到 `packages/bindings`；序列化（Markdown/Typst/纯文本/分块）只在 Rust 实现。
7. **证据先于完成**：没有主控亲自复跑通过的门禁输出就不算完成。
8. **职责分离**：主控 Agent 不直接编写功能代码、测试与脚本（仅可直接修改文档/spec/状态文件及极小审查修补），代码执行统一委派 GPT-6.2 Sol；模型不可用时中止并告知用户，禁止静默换模型或主控代写。

## 命令
`just check`（每次改动，≤15s）· `just test`（提交前，≤90s）· `just verify`（完成门禁，≤3min）· `just nightly`（深度）· `just status` / `just doctor`

## 何时必须写 ADR
新增核心依赖或升级大版本；改动同步协议或存储格式；改 `doc-schema` 节点语义；完成技术验证（Spike）；推翻已有决策（直接改写原 ADR，旧内容留在 git 历史）。

## 目录导航
`crates/lyo-core/AGENTS.md` · `crates/lyo-sync-server/AGENTS.md` · `packages/editor/AGENTS.md` · `packages/diagrams/AGENTS.md`
