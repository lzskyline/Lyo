# Spec 008: 100% 离线 Mermaid 与 PlantUML 渲染管线、DOMPurify 清洗与 SQLite SVG 缓存

- **Feature**: `F-008`
- **Phase**: `P2`
- **状态**: `ready`

## 1. 目标
基于 `ADR-0008` 锁定的技术方案，将 `packages/diagrams` 升级为生产级 100% 离线图表渲染管线（Mermaid 主线程懒渲染 + PlantUML 沙箱隔离 + DOMPurify SVG 清洗），通过强类型 Tauri IPC 接入 SQLite `diagram_cache`（LRU 缓存），并在 `<LyoEditor>` 与桌面端工作区中落地交互式 `diagram` 块（源码编辑/预览、250 ms 防抖、错误行提示并保留上一次成功 SVG、视口懒渲染），同时严格守住启动入口零图表依赖与零外网请求红线。

## 2. 非目标
- 不在本任务中实现 PDF 导出嵌入图表或 Markdown 导出（留待 `F-009`）。
- 不引入任何在线图表渲染服务（如 Kroki / PlantUML 公网服务 / CDN 字体）。
- 不做最终的整体视觉大重构（本任务仅按 `var(--lyo-*)` Token 实现清晰可用的图表块基础样式）。

## 3. 接口与产品契约
1. **Rust Tauri IPC 与 `HostBridge` 扩展（`apps/lyo-app/src-tauri` + `packages/bindings` + `packages/host-bridge`）**：
   - 通过 `tauri-specta` 新增 3 条强类型命令（接入 `crates/lyo-core/src/blobs.rs` 已有 SQLite `diagram_cache` 事务实现，保持 `check-bindings` 零漂移）：
     - `get_diagram_svg(cache_key: String) -> Option<String>`
     - `put_diagram_svg(cache_key: String, engine: String, svg: String) -> ()`
     - `prune_diagram_cache(max_entries: u32) -> u32`
   - 在 `packages/host-bridge` 的 `LyoHostBridge`、`TauriHostBridge` 与 `InMemoryHostBridge` 中补齐这 3 个方法（`InMemoryHostBridge` 实现按 `lastUsedAt` 淘汰的 LRU 语义）。
   - 在 `scripts/harness/check-bindings.mjs` 中把这 3 条命令纳入必检清单。
2. **生产级离线图表管线（`packages/diagrams`）**：
   - **纯懒加载边界**：`mermaid`、`@plantuml/core`、`dompurify` 只能通过动态 `import()` 按需加载，绝不可进入应用主入口 chunk。
   - **Mermaid 渲染**：`startOnLoad: false`、`securityLevel: "strict"`、`htmlLabels: false`、`flowchart: { htmlLabels: false }`，根据主题切换 `default` / `dark`，校验输出绝不含 `<foreignObject>`。
   - **PlantUML 沙箱隔离**：
     - 提供 `PlantUmlSandboxHost`（创建带 `sandbox="allow-scripts" referrerpolicy="no-referrer"` 的隔离 iframe，加载本地打包的沙箱页面/脚本 `plantuml-sandbox.html` + 独立入口脚本，CSP 严格为 `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data:;`——主帧与沙箱均绝不含 `unsafe-eval`），通过结构化 `postMessage` 协议完成渲染请求与超时保护；
     - 沙箱内优先检测 `isWasmGCSupported()` 加载 `@plantuml/core/plantuml-wasm.js`，不支持时自动回退 `@plantuml/core` 本地 JS 引擎；在无真实 iframe 执行环境的单测/JSDOM 下提供纯本地离线直连退路；
     - 全部 SVG（无论来自 Mermaid 还是 PlantUML 沙箱）都在主帧经过 DOMPurify SVG profile（`USE_PROFILES: { svg: true, svgFilters: true }`）二次清洗，剔除 `<script>`、`on*` 事件属性与 `javascript:` 协议。
   - **错误行解析**：提供 `parseDiagramErrorLine(engine, message)`，从 Mermaid / PlantUML 报错文本中提取行号（如 `line 3`、`Parse error on line 2` 等）。
   - **缓存优先编排器（`createDiagramRenderer`）**：
     - 缓存键严格采用 `diagramCacheKey(engine, version, theme, fontStack, source)`（即 `sha256(engine|engine_version|theme|font_stack|source)`）；
     - 渲染前先查 `cache.getDiagramSvg(key)`，命中直接返回（标记 `fromCache: true`，不调用底层渲染引擎），未命中再渲染 → DOMPurify 清洗 → 写入 `cache.putDiagramSvg` 并执行 LRU 裁剪（默认上限 `500` 条）。
3. **编辑器 `diagram` 交互块与工作区接入（`packages/editor` + `packages/ui` + `apps/lyo-app`）**：
   - 升级 `<LyoEditor>` 的 `diagram` NodeView / 渲染接口：
     - 支持外部注入异步渲染回调 `renderDiagram?: (request: DiagramRenderRequest) => Promise<DiagramRenderOutput>`（`packages/editor` 不静态依赖 `@lyo/diagrams`，彻底保证编辑器与图表包解耦）；
     - 块内提供引擎切换（`Mermaid` / `PlantUML`）、视图切换（分栏/仅预览/仅源码）、源码编辑区与实时 SVG 预览区；只读模式隐藏编辑控件仅展示预览；
     - 源码输入采用 **250 ms 防抖**触发重渲染；
     - **容错保留**：当最新源码语法报错时，**保留并继续显示上一次成功渲染的 SVG**，并在不覆盖预览的位置提示错误信息与解析出的错误行号（`第 N 行`）；
     - 支持视口懒渲染：存在 `IntersectionObserver` 时仅在图表块接近/进入视口后触发首次渲染（无 `IntersectionObserver` 环境自动回退立即渲染）。
   - 在 `packages/ui` 中将 `<LyoEditor>` 的 `renderDiagram` 接入动态懒加载 `import("@lyo/diagrams/src/index")` + `bridge` SQLite 缓存 + 当前亮/暗主题，确保未打开含图表页面时不加载任何图表依赖；样式全部通过 `var(--lyo-*)` Token 定义。

## 4. 文件边界
- 改动限于：`apps/lyo-app/src-tauri/src/lib.rs`、`apps/lyo-app/vite.config.ts`、`apps/lyo-app/plantuml-sandbox.html`（及对应沙箱入口脚本）、`packages/bindings/`、`packages/host-bridge/`、`packages/diagrams/`、`packages/editor/src/{LyoEditor.tsx,editor.css,index.ts}`、`packages/ui/src/{index.tsx,ui.css}`、`scripts/harness/check-bindings.mjs`、`tests/diagrams.test.ts`、`crates/lyo-core/tests/`（如需补充 Rust 缓存测试）。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`。

## 5. 失败模式与安全边界
- 启动入口 chunk 严禁静态导入 `mermaid`、`@plantuml/core`、`dompurify` 或 `katex`（`check-startup-imports` 与 Vite 构建产物校验双保险）。
- 运行期禁用 `fetch` / `XMLHttpRequest` 后，Mermaid 与 PlantUML 渲染均必须 100% 成功（零外网请求）。
- 恶意 SVG 载荷（`<script>`、`<img onerror=...>`、`<a xlink:href="javascript:...">`）必须被 DOMPurify 彻底清除。
- 主帧与沙箱 CSP 均严禁出现 `unsafe-eval`。
- Rust 生产路径禁用 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。

## 6. 性能影响
- 主应用入口 chunk 体积不因 `F-008` 增长（图表代码全部按需拆包）。
- SQLite SVG 缓存命中 < 5 ms；编辑防抖 250 ms 避免每次按键阻塞主线程。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-008-01` | Mermaid（`htmlLabels:false` 零 `<foreignObject>`）与 PlantUML（沙箱协议 + WasmGC/JS 回退）在断网/阻断 `fetch` 与 `XMLHttpRequest` 环境下 100% 离线渲染成功，且 DOMPurify 彻底清除恶意 SVG 脚本与事件属性 | unit |
| `AC-008-02` | `get_diagram_svg`/`put_diagram_svg`/`prune_diagram_cache` 通过 `tauri-specta` 导出且 `check-bindings` 零漂移；缓存键严格为 `sha256(engine\|version\|theme\|font_stack\|source)`，缓存命中不重复触发渲染引擎，LRU 裁剪生效 | unit |
| `AC-008-03` | `<LyoEditor>` `diagram` 块支持 Mermaid/PlantUML 源码编辑、实时预览、250 ms 防抖、语法错误时保留上一次成功 SVG 并标注错误行、视口懒触发与只读模式 | unit |
| `AC-008-04` | `apps/lyo-app` 生产 Vite 构建主入口 chunk 零 `mermaid`/`@plantuml/core` 渗入，且 `check-startup-imports`、`check-offline`、`check-tokens` 与全量 `just verify` 通过 | integration |
