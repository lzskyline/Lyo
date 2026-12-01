# Spec 002: P0.5 四项高风险技术验证 Spike（macOS 主线）与 ADR 锁定

- **Feature**: `F-002`
- **Phase**: `P0.5`
- **状态**: `done`

## 1. 目标
对 macOS 主线的 4 项高风险技术选型执行可复现、可量化、自动化验证的 Spike 实验，产出真实测量数据（耗时、召回率、收敛率、CSP 约束），决定 Go 或启用退路，并将实测结论写入 ADR-0002 / ADR-0007 / ADR-0008 / ADR-0009，同时沉淀永久性回归测试覆盖 `AC-002-01` ~ `AC-002-04`。

## 2. 非目标
- 本期暂不执行 Spike ⑤（Tauri Android 真机冷启动），该项归入 P4 (`F-015`)。
- 不在本任务中交付完整产品 UI 或业务页面树，只验证并固化底层技术可行性与核心原语。

## 3. 四项 Spike 规格与 Go/No-Go 结论
- **Spike ① (`AC-002-01`)**：`loro-crdt 1.19.1` + `loro-prosemirror 0.4.4` + `prosemirror-tables` — **Go**（200/200 并发表格 100% 收敛、Undo 本机隔离、未知节点保留、IME 队列、P95 0.007ms）。
- **Spike ② (`AC-002-02`)**：`mermaid 12.4.0` + `@plantuml/core 1.2026.10` + `dompurify` — **Go**（纯离线零网络请求、Mermaid 281.9ms 无 `foreignObject`、PlantUML 冷 144.6ms / 热 29.5ms、沙箱 CSP 无 `unsafe-eval`）。
- **Spike ③ (`AC-002-03`)**：Rust 内嵌 `typst 0.15.1` + `typst-pdf 0.15.1` — **Go**（JSON 虚拟文件注入防标记执行、中文+目录+书签+合并表格+矢量 SVG，15KB 编译 894.5ms）。
- **Spike ④ (`AC-002-04`)**：bundled `rusqlite 0.43.0` + `jieba-rs 0.11.0` — **锁定退路（Trigram FTS5 + 精确子串扫描，零 unsafe）**（10,000 篇文档 100% 召回、原文高亮、P95 8.043ms）。

## 4. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-002-01` | Spike ① `loro-prosemirror` 200 组并发表格 100% 收敛、Loro Undo 隔离、未知节点保留、IME 暂缓合并、15KB+5表 P95 ≤ 8ms 全部实测通过 | unit |
| `AC-002-02` | Spike ② Mermaid（`htmlLabels:false` 纯 SVG）与 `@plantuml/core` 100% 离线渲染、DOMPurify 清洗、冷预热/热渲染实测达标且不进入启动 chunk | unit |
| `AC-002-03` | Spike ③ Rust 内嵌 Typst 通过 JSON 数据注入生成含中文、合并单元格表格、矢量 SVG、目录书签的 PDF，防注入验证通过且 15KB ≤ 1.5s | unit |
| `AC-002-04` | Spike ④ bundled SQLite + FTS5 中文搜索实现 1–2 字与子串 100% 召回、原文 `snippet()` 高亮，且 10,000 篇语料检索 P95 ≤ 30ms | unit |
