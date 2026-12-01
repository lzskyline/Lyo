# Spec 001: P0 工程底座、单源 Schema/Tokens 与全套静态门禁

- **Feature**: `F-001`
- **Phase**: `P0`
- **状态**: `ready`

## 1. 目标
搭建 Lyo 的完整 Monorepo 仓库骨架、Cargo Workspace + pnpm Workspace、单一来源 `packages/doc-schema`（TS + Rust 代码生成）、飞书对齐 `packages/design-tokens`（CSS + TS + Typst 变量生成）、`tauri-specta` IPC 绑定骨架、`justfile` 统一命令契约、`lefthook.yml` 本地 Git Hooks，以及全部静态守护脚本与其“必失败”自测夹具。

## 2. 非目标
- 不在本任务中实现完整编辑器交互、SQLite 业务表或同步逻辑（属于 P0.5 / P1+）。
- 不配置 Windows / Android 构建产物，但目录与依赖边界必须保持三端兼容。

## 3. 仓库结构与接口契约
- **Rust Workspace**（根 `Cargo.toml`，resolver = 2）：
  - `crates/lyo-core`（库，严禁依赖 `tauri` / `axum`；启用 workspace clippy lints：`unwrap_used`, `expect_used`, `panic`, `indexing_slicing`, `unsafe_code` = deny）
  - `crates/lyo-sync-proto`（共享协议结构体与版本常量）
  - `crates/lyo-sync-server`（二进制 CLI 骨架）
  - `crates/lyo-sim`（确定性网络仿真器测试库骨架）
  - `apps/lyo-app/src-tauri`（Tauri v2 `2.13.0` + `tauri-specta = "=2.0.0-rc.29"` 最小可编译壳，含 `health_ping` 与 `export_bindings` 测试/二进制）
  - 锁定 `loro = "=1.19.1"`
- **pnpm Workspace**（根 `package.json` + `pnpm-workspace.yaml` + `tsconfig.base.json` + `biome.json`）：
  - `packages/doc-schema`：`schema.json`（完整定义全部 PRD 块节点、标记、语义色、表格属性、`unknown_block`、`schema_version: 1`）+ 生成脚本输出 `generated/schema.ts` 与 `crates/lyo-core/src/schema_gen.rs`
  - `packages/design-tokens`：`tokens.json`（飞书 Universe Design 对齐：正文字号 15px/16px、行高 1.7、H1-H4、4px 栅格、主蓝 `#3370FF`、主正文 `#1F2329`、默认+7语义文字色、无+7语义高亮底色、明暗双套映射、macOS/Win/Android 字体栈）+ 生成脚本输出 `generated/tokens.css`、`generated/tokens.ts`、`generated/tokens.typ`
  - `packages/editor`（骨架，零 Tauri 引用）
  - `packages/diagrams`（骨架，懒加载边界）
  - `packages/host-bridge`（`HostBridge` TS 接口 + `InMemoryHostBridge` 骨架）
  - `packages/bindings`（`tauri-specta` 生成占位与校验链路，严禁手改）
  - `packages/ui`（骨架，仅引用 `var(--lyo-*)`）
  - `apps/lyo-app`（Vite + React 19 + TypeScript strict 最小可运行壳，严禁在入口 chunk 导入 mermaid/plantuml/katex）
- **命令契约与 Hooks**：
  - `justfile`：`doctor`、`status`、`gen-schema`、`gen-tokens`、`gen-bindings`、`check`、`check-harness`、`test`、`verify`、`nightly`
  - `lefthook.yml`：`pre-commit`（增量静态检查 + `features.json` 变 `done` 时触发 `just verify`）、`commit-msg`（校验 Conventional Commits + `Feature:` + `Executor:` + 高风险路径 `Risk-Review:`）
- **守护脚本与必失败夹具**（`scripts/harness/`）：
  - `check-tokens.mjs`、`check-architecture.mjs`、`check-doc-schema.mjs`、`check-bindings.mjs`、`check-specs.mjs`、`check-deps.mjs`、`check-offline.mjs`、`check-startup-imports.mjs`、`check-agents.mjs`、`check-commit-msg.mjs`
  - 每条规则在 `scripts/harness/fixtures/must-fail/<rule>/` 均配至少 1 个违规夹具，`just check-harness` 机械断言每条规则对正常仓库通过、对必失败夹具必然报错，且规则数 == 夹具数。

## 4. 失败模式与安全边界
- `check-deps` 必须检查 `loro` crate 与 `loro-crdt` npm 版本完全一致，以及 `tauri-specta` 锁定精确版本（无 `^` 或 `~`），并执行 `cargo deny check`（配合 `deny.toml`）。
- `check-agents` 校验 `CLAUDE.md`/`GEMINI.md`/`.github/copilot-instructions.md` 为指向 `AGENTS.md` 的有效软链，且根 `AGENTS.md` ≤ 150 行、子目录 `AGENTS.md` ≤ 120 行。
- `check-specs` 解析 `docs/specs/[0-9]*.md` 中的 `AC-xxx-yy` 并在测试代码中验证引用（对 `status: "done"` 的 feature 强制全覆盖，对未完成的 spec 校验格式合法与 `features.json` 引用一致）。

## 5. 性能影响
- `just check` 增量运行必须 ≤ 15 s；`just doctor` / `just status` 秒级返回。

## 6. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-001-01` | `just doctor` 与 `just status` 正确检查工具链、hooks、软链并解析 `features.json` 输出下一个待办任务 | harness |
| `AC-001-02` | `packages/doc-schema/schema.json` 可确定性生成 TS 与 Rust 代码，`check-doc-schema` 校验零漂移与只增不改 | unit |
| `AC-001-03` | `packages/design-tokens/tokens.json` 可确定性生成 CSS/TS/Typst 产物，覆盖明暗两套飞书语义色与排版 Token | unit |
| `AC-001-04` | `tauri-specta` 可从 Rust 生成 `packages/bindings` TS 类型且 `check-bindings` 校验零漂移 | unit |
| `AC-001-05` | 全部静态守护规则（tokens/architecture/doc-schema/bindings/specs/deps/offline/startup-imports/agents/commit-msg）均存在对应 `must-fail` 夹具且 `just check-harness` 全绿 | harness |
| `AC-001-06` | `just check`（含 Rust clippy/fmt、TS strict、Biome、全部守护脚本）和 `just test` 零错误通过 | harness |
| `AC-001-07` | `lefthook` hooks 安装生效，`commit-msg` 正确拦截缺失 `Feature:`、`Executor:` 或高风险路径缺失 `Risk-Review:` 的提交 | harness |
