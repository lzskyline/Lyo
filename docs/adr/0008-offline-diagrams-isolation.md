# ADR-0008: Mermaid 主线程懒渲染与 PlantUML 沙箱隔离

- **状态**：已锁定（P0.5 Spike ② 验证通过）
- **决策**：
  1. `mermaid 12.4.0` 通过动态 `import()` 主线程懒渲染，强制 `htmlLabels: false` + `securityLevel: "strict"` 输出纯 SVG（无 `<foreignObject>`）。
  2. `@plantuml/core 1.2026.10` 在独立 `sandbox="allow-scripts"` iframe 中运行，优先 WasmGC（`isWasmGCSupported()` 检测），不可用时自动回退本地 JS 引擎；主帧与沙箱 CSP 均不含 `unsafe-eval`。
  3. 全部 SVG 输出经 DOMPurify SVG profile 清洗，并按 `sha256(engine|engine_version|theme|font_stack|source)` 持久化至 SQLite `diagram_cache`。
- **Spike ② 实测证据**（`tests/spikes.test.ts`，`AC-002-02`）：
  - 拦截并禁用全部 `fetch`/`XMLHttpRequest` 后，零外部网络请求；
  - Mermaid 冷渲染 **281.9 ms**，输出纯 SVG 且无 `<foreignObject>`/`<script>`；
  - PlantUML 本地 JS 回退渲染时序图与类图：冷渲染 **144.6 ms**（预算 ≤ 3000 ms）、热渲染 **29.5 ms**（预算 ≤ 300 ms）；
  - 启动入口 chunk（`apps/lyo-app` Vite 构建 187 kB）经 `check-startup-imports` 验证零图表依赖渗入。
