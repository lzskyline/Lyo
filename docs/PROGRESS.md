# Lyo 开发进度日志

> 仅滚动保留最近 20 条，更早记录留在 git 历史。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-002
  - 完成 P0.5 四项高风险技术验证 Spike 并锁定 ADR-0002 / 0007 / 0008 / 0009：Loro 表格 200/200 收敛（0.007ms P95）；Mermaid（281.9ms）与 PlantUML（144.6ms 冷 / 29.5ms 热）零外网纯离线渲染；Rust 内嵌 Typst 中文+合并表格+SVG+目录书签 PDF（894.5ms，防注入）；bundled SQLite FTS5 Trigram+jieba 退路方案 10,000 篇 100% 召回、8.043ms P95（零 unsafe）。
  - 主控复跑门禁：`just verify`（17/17 Vitest + Rust nextest + 10/10 harness + clippy + cargo-deny + tsc + Vite build）、`check-specs --verify-ac F-002` 全绿。
  - 下一步：进入 P1，同步编写 Spec 003 与 Spec 005，利用独立 worktree 并行委派 `F-003`（`lyo-core` 本地存储与页面树）与 `F-005`（飞书级块编辑器）。

- **2026-12-01** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-001
  - 完成 P0 工程底座与全套静态门禁：Cargo/pnpm Monorepo、`doc-schema`（TS+Rust 单源生成）、`design-tokens`（飞书明暗双套 CSS/TS/Typst 生成）、真实 Tauri v2 + `tauri-specta` 绑定导出、`justfile`、`lefthook` 及 10 条静态守护脚本与 10 组必失败夹具。
  - 首轮审查拦截占位测试与伪绑定并打回返工；二轮复核全通过。
  - 主控复跑门禁：`just doctor`、`just verify`（check + check-harness 10/10 + Vitest 7/7 + nextest + Vite build）、`check-specs --verify-ac F-001` 全绿。
  - 下一步：推进 `F-002`（P0.5 四项 macOS 主线技术验证 Spike 并锁定 ADR）。

- **2026-12-01** | 主控：Gemini 4 Neon | 执行：none | Feature：none
  - 完成 Layer 1 宪章与契约落地：拆分 `docs/prd/PRD.md` 与 `docs/arch/ARCHITECTURE.md`，建立根/子目录 `AGENTS.md` 与软链、12 份基础 ADR、7 份 Playbook、Spec 001 及 `docs/roadmap/features.json`。
  - 环境工具链齐备：`just 1.59.0`、`lefthook 2.2.4`、`rclone 1.76.0`、`restic 0.20.0`、`cargo-nextest 0.9.152`、`cargo-deny 0.22.2`。
  - 下一步：委派 GPT-6.2 Sol 执行 `F-001`（P0 工程底座与全部静态门禁）。
