# Spec 044: 体验与构建打磨（块菜单 a11y / 同步播报 / 骨架屏 / 产物体积）

- **Feature**: `F-044`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-041（同步状态胶囊）、F-032（块菜单）、F-019（外壳与加载态）

## 1. 背景与根因（主控已核实）

| # | 位置 | 问题 |
|---|---|---|
| 1 | `packages/editor/src/LyoEditor.tsx:3055` | 块菜单 `role="menu"` 容器持焦点、每项 `tabIndex=-1`、用 `aria-current` 标记高亮、**无 `aria-activedescendant`**；斜杠菜单（`:1897-1916`）的做法是对的，块菜单应与其一致 |
| 2 | `packages/ui/src/index.tsx`（同步胶囊） | F-041 已给胶囊加 `aria-live="polite"` + `aria-label={syncLabel}`，但**失败原因不会播报**（`syncFailed` 只切 `data-state="error"`），且没有「相同状态不重复播报」的去重保证 |
| 3 | `packages/ui/src/index.tsx`（文档加载态） | 文档加载态只有一行文字，**无骨架屏**，首屏观感偏平；大纲 / 反向链接、历史版本、回收站、同步面板同样没有加载骨架 |
| 4 | `apps/lyo-app/vite.config.ts:19` | PlantUML sandbox `minify:false` → 单文件 9.19MB（`dist/plantuml-sandbox.js`，PlantUML 合计占 dist 的 60% 左右） |
| 5 | `apps/lyo-app/vite.config.ts:92` | 无 `chunkSizeWarningLimit`，构建每次都报「Some chunks are larger than 500 kB」告警；无 sourcemap 策略说明 |

补充约束（来自已验收的 F-041 / F-042 / F-043，不得破坏）：

- 同步胶囊的 `aria-live="polite"` / `aria-label` 与 `performSync` / `scheduleAutoSync` / 启动拉取 / 5 分钟 `setInterval` / `visibilitychange` / `lyo-auto-sync` 开关语义必须保持；F-041 的既有自动同步测试必须继续通过。
- 保存回调的 `if (!changed) return;` 短路（F-042）不得被骨架屏或播报逻辑绕过。
- `<Editor>` 已被 `memo` 隔离、标题 `IntersectionObserver` 改为缓存 + 仅标题增删时同步（F-043）：骨架屏必须是 `.ProseMirror` **之外**的兄弟/覆盖层，不得向 `.ProseMirror` 内部插入节点，也不得让输入路径重新触发 `querySelectorAll(".ProseMirror :is(h1,h2,h3,h4)")`（F-043 既有断言必须继续通过）。

## 2. 目标

1. 块菜单达到与斜杠菜单同级的键盘与读屏语义。
2. 同步状态变化可被读屏播报。
3. 文档与面板加载有骨架屏（不引入网络请求、不进首屏关键路径）。
4. 产物体积与构建告警治理：PlantUML sandbox 压缩，构建告警策略明确。

## 3. 非目标

- 不改任何已定稿视觉：不动侧栏叶子页 4px 圆点、不动既有间距/字号/颜色 token 语义（新增 token 只允许加法）。
- 不改离线不变量（除同步域名与 Koofr 外禁止网络请求；Mermaid / PlantUML / KaTeX / Typst 不得进入首屏启动路径）。
- 不做暗色/主题重设计。
- 不打包字体、不改字体栈。

## 4. 文件边界

允许修改：

- `packages/editor/src/LyoEditor.tsx`（块菜单 a11y）
- `packages/ui/src/index.tsx`、`packages/ui/src/ui.css`（骨架屏样式只能用 `var(--lyo-*)`；同步胶囊 live region）
- `packages/design-tokens/tokens.json`（如需新 token，**只做加法**）+ `just gen-tokens`
- `apps/lyo-app/vite.config.ts`
- `tests/editor.test.ts`、`tests/ui-foundation.test.ts`、`tests/app-shell.test.ts`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`crates/**`、`packages/editor/src/editor.css` 的既有规则（仅允许新增骨架屏相关类）、`packages/doc-schema/**`。

## 5. 验收标准

- **AC-044-01**：块菜单键盘与读屏语义。
  - 块菜单采用与斜杠菜单一致的模型：容器持焦点 + `aria-activedescendant` 指向当前项（或 roving tabindex，二选一但必须与斜杠菜单统一），当前项有明确的可访问高亮语义（不得仅靠 `aria-current`）。
  - ↑/↓/Home/End/Enter/Escape 行为与斜杠菜单一致；打开时焦点进入菜单、关闭后归还。
  - 菜单项可访问名称完整（含快捷键提示时需 `aria-keyshortcuts` 或等效）。
- **AC-044-02**：同步状态可播报。
  - 同步胶囊提供 `aria-live="polite"`（或等效）区域，状态变化时播报「仅本地保存 / 同步中 / 已同步 / 同步失败（含原因）」。
  - 不得因高频状态变化造成播报风暴（相同状态不重复播报）。
- **AC-044-03**：骨架屏。
  - 文档区与主要面板（大纲/反向链接、历史版本、回收站、同步）加载时显示骨架屏，骨架屏使用 `var(--lyo-*)` token、遵循 `prefers-reduced-motion`。
  - 骨架屏不得引入网络请求、不得进入首屏启动路径的额外 chunk、不得造成布局跳动（加载完成后内容位置不变）。
- **AC-044-04**：产物体积与构建告警。
  - PlantUML sandbox 启用压缩（记录压缩前后体积）；不得破坏 PlantUML 离线渲染（既有渲染测试与实测必须通过）。
  - 构建告警策略明确（`chunkSizeWarningLimit` 或等效），并在 spec 记录最终 dist 关键产物体积表。
  - 不得把 Mermaid / PlantUML / KaTeX / Typst 引入首屏启动图（`check-startup-imports` 必须通过）。
- **AC-044-05**：回归与门禁。
  - 既有 a11y、UI 基础、外壳、图表渲染测试全部通过。
  - `just check`（含 `check-tokens`）、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-044` 全部通过。
  - 本 spec 第 6 节记录：块菜单 a11y 前后对比、同步播报验证、骨架屏截图、dist 体积前后对比与证据路径。

## 6. 实施记录（实施者填写）

（待填）
