# ADR-0013: 代码块按需离线语法高亮、GapCursor 与构建期图标栅格化依赖

- **状态**：已采纳（2026-12-03，经 Claude Opus 5.5 美学与架构评审定稿）
- **关联特性**：`F-019`、`F-020`

## 背景

实机使用 macOS `Lyo.app` 后发现三类核心体验短板：
1. 代码块缺少离线语法高亮且选完语言后无法切换；
2. 不可编辑原子块（代码块、图表、附件、分割线）相邻或位于文档末尾时，缺少标准光标落点与平滑退出机制；
3. 当前应用图标为 666 字节纯蓝占位 PNG，需要从母版矢量 SVG 确定性生成全套 macOS 多分辨率 PNG 供 `sips`/`iconutil` 组装 `.icns`。

## 决策

1. **代码块语法高亮采用 `lowlight`（MIT，底层为 `highlight.js` 语法定义）+ 按需动态导入**：
   - 不自写正则词法器（22 门语言的模板串、原始字符串、heredoc、docstring 边界难以长期零误差维护）；
   - 不采用 Prism（修改全局 `window.Prism`）或 Shiki（Oniguruma WASM 体积超 1MB 且异步过重）；
   - 通过 `packages/editor/src/highlight/languages.ts` 维护静态 `() => import("highlight.js/lib/languages/<lang>")` 分块映射表，由 Vite 自动拆分为按需离线加载的独立分块（core ~9KB gz，每门语言 1–5KB gz），并在 `scripts/harness/check-startup-imports.mjs` 禁止列表新增 `"lowlight"` 与 `"highlight.js"`，严防进入首屏启动路径；
   - 高亮结果仅通过 ProseMirror `Decoration.inline` 渲染为 `.lyo-tok-*`（颜色 100% 引用 `--lyo-syntax-*` Token），绝不修改文档 JSON、不干扰中文 IME 或光标位置。
2. **引入 ProseMirror 官方 `prosemirror-gapcursor`（MIT，约 2KB）**：
   - 与底部点击热区 `.lyo-editor__tail` 配合，解决不可编辑块相邻或位于文档末尾时的光标定位与键盘退出问题。
3. **构建期引入 devDependency `@resvg/resvg-js`（MIT）**：
   - 仅用于 `scripts/gen-app-icon.mjs` 从母版 `apps/lyo-app/src-tauri/icons/source/lyo-icon.svg` 离线确定性渲染 `icon.png`（1024px）、`128x128.png`、`32x32.png`，零运行时体积开销。

## 后果

- 零外网依赖，所有高亮语法包全部本地打包、按需懒加载；
- `check-startup-imports` 新增硬门禁防止首屏回归；
- `packages/design-tokens/tokens.json` 新增 `ui.syntax.*`、`ui.diagram.*`、`ui.brand.*` 与补充尺寸 Token，保持单源美学不变。
