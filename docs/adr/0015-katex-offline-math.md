# ADR-0015 Offline KaTeX math rendering

- **状态**：已采纳
- **关联特性**：`F-045`

## 背景

公式节点已经在文档 schema、Markdown 输入规则和 Rust 导出中保存源码，但编辑器此前只显示源码。公式需要在离线环境渲染，同时保持源码可编辑、可复制和可恢复。

## 决策

1. 使用 `katex@0.19.1`，通过 `packages/editor/src/mathView.ts` 的动态 `import()` 加载 JavaScript 与 `katex/dist/katex.min.css`。
2. 块级公式使用 ProseMirror NodeView，行内公式使用编辑器插件在保留源码节点的 DOM 旁插入渲染结果。源码仍由 schema 的 `data-source` 和源码子节点提供给 DOMParser 与 clipboard。
3. KaTeX 使用 `trust: false`、`throwOnError: true`、`output: "htmlAndMathml"`。错误只写入文本提示，源码继续保留。
4. 渲染缓存以显示模式和源码组成键，缓存 Promise 以合并相同源码的并发渲染。字体由 KaTeX CSS 通过 Vite 随本地构建产物打包。

## 替代方案

- 使用 MathJax 会增加异步运行时和字体资源体积，且需要更复杂的沙箱边界。
- 使用浏览器 MathML 不保证 macOS WebView 与后续 Windows/Android WebView 的一致表现。
- 将 KaTeX CSS 拷贝进 editor 源码会绕过 token 守卫，因此 CSS 保持在依赖包内懒加载。

## 后果

- 首屏静态依赖图不包含 KaTeX，公式首次出现时加载本地代码与字体资源。
- 构建产物增加 KaTeX 运行时代码和字体资产，运行时不需要网络请求。
- 公式宏不执行任意 HTML 或脚本。严格错误模式会把非法公式变成可读错误提示，原始源码仍可编辑。
