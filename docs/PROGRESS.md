# Lyo 开发进度日志

> 仅滚动保留最近 20 条，更早记录留在 git 历史。

- **2026-12-01** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-001
  - 完成 P0 工程底座与全套静态门禁：Cargo/pnpm Monorepo、`doc-schema`（TS+Rust 单源生成）、`design-tokens`（飞书明暗双套 CSS/TS/Typst 生成）、真实 Tauri v2 + `tauri-specta` 绑定导出、`justfile`、`lefthook` 及 10 条静态守护脚本与 10 组必失败夹具。
  - 首轮审查拦截占位测试与伪绑定并打回返工；二轮复核全通过。
  - 主控复跑门禁：`just doctor`、`just verify`（check + check-harness 10/10 + Vitest 7/7 + nextest + Vite build）、`check-specs --verify-ac F-001` 全绿。
  - 下一步：推进 `F-002`（P0.5 四项 macOS 主线技术验证 Spike 并锁定 ADR）。

- **2026-12-01** | 主控：Gemini 4 Neon | 执行：none | Feature：none
  - 完成 Layer 1 宪章与契约落地：拆分 `docs/prd/PRD.md` 与 `docs/arch/ARCHITECTURE.md`，建立根/子目录 `AGENTS.md` 与软链、12 份基础 ADR、7 份 Playbook、Spec 001 及 `docs/roadmap/features.json`。
  - 环境工具链齐备：`just 1.59.0`、`lefthook 2.2.4`、`rclone 1.76.0`、`restic 0.20.0`、`cargo-nextest 0.9.152`、`cargo-deny 0.22.2`。
  - 下一步：委派 GPT-6.2 Sol 执行 `F-001`（P0 工程底座与全部静态门禁）。
