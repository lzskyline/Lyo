# ADR-0008: Mermaid 主线程懒渲染与 PlantUML 沙箱隔离

- **状态**：已采纳（待 P0.5 Spike ② 实测验证沙箱 CSP、WasmGC/回退与耗时）
- **决策**：
  1. Mermaid（12.x）在主线程通过动态 `import()` 懒渲染，强制 `htmlLabels: false` 输出纯 SVG。
  2. PlantUML（`@plantuml/core` 1.2026.x）在独立 `sandbox` iframe 中运行，优先 WasmGC，旧版 WebKit 回退 `plantuml.js`；主帧 CSP 禁止 `unsafe-eval`。
  3. 全部 SVG 输出经 DOMPurify 清洗并按 `sha256(engine|engine_version|theme|font_stack|source)` 持久化到 SQLite `diagram_cache`。
- **退路**：若 Tauri 下沙箱 iframe CSP 不可行，退回 module Worker 并在主应用 CSP 仅放开 `wasm-unsafe-eval`。
