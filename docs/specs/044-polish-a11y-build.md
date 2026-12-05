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
  - PlantUML sandbox 压缩可行性结论与体积记录：若语法压缩会破坏 TeaVM 运行时，则保留 `minify: false` 并记录原因、实测体积与被否决的方案；**不得**为体积引入可能改写字符串内容的手写压缩器。不得破坏 PlantUML 离线渲染（既有渲染测试与实测必须通过）。
  - 构建告警策略明确（`chunkSizeWarningLimit` 或等效），并在 spec 记录最终 dist 关键产物体积表。
  - 不得把 Mermaid / PlantUML / KaTeX / Typst 引入首屏启动图（`check-startup-imports` 必须通过）。
- **AC-044-05**：回归与门禁。
  - 既有 a11y、UI 基础、外壳、图表渲染测试全部通过。
  - `just check`（含 `check-tokens`）、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-044` 全部通过。
  - 本 spec 第 6 节记录：块菜单 a11y 前后对比、同步播报验证、骨架屏截图、dist 体积前后对比与证据路径。

## 6. 实施记录（实施者填写）

- **AC-044-01**：块菜单沿用斜杠菜单的容器持焦点模型，新增稳定菜单项 `id` 与容器 `aria-activedescendant`，活动项用带“当前”语义的可访问名称补充高亮。↑/↓/Home/End/Enter/ArrowLeft/Escape 均在 `packages/editor/src/LyoEditor.tsx`，关闭菜单后焦点回到块操作按钮。行为测试：`tests/editor.test.ts` 的 `AC-044-01 gives the block menu a stable active descendant and full keyboard loop`。
- **AC-044-02**：胶囊保留 `aria-live="polite"` 与 `data-state`；可见文本仍为「同步失败」，失败原因通过 `aria-label`（`同步失败（原因）`）播报，`syncFailureKey` 对相同失败状态去重。行为测试：`tests/ui-foundation.test.ts` 的 `AC-044-02 announces the sync failure reason and clears it after recovery`。
- **AC-044-03**：文档区、右侧大纲/反向链接、历史版本、回收站、同步面板加载态使用 `LoadingSkeleton`；骨架渲染在 `.ProseMirror` 之外，样式只用 `var(--lyo-*)`，shimmer 由全局 `prefers-reduced-motion` 规则关闭。行为测试：`tests/ui-foundation.test.ts` 的两条 `AC-044-03`。
- **AC-044-04**：PlantUML sandbox 保留 `minify: false`（esbuild 语法压缩会破坏 TeaVM 内嵌模板标签）；`chunkSizeWarningLimit: 4096` 覆盖最大的有意离线 chunk（`plantuml-*.js` 2,958.48 kB）。体积表见下。
- **AC-044-05**：门禁由主控复跑，见「门禁与实测」。

### 主控审查补丁（2026-12-05）

1. **回退手写 PlantUML 压缩器**：委派版新增 `compactPlantUmlScript`（只折叠引号/注释之外的空白），实测 `dist/plantuml-sandbox.js` 9,192.26 → 9,173.12 kB（−19 kB / 0.2%）。手写词法状态机无法识别正则字面量（`/https:\/\//` 会被当成行注释起点），状态一旦错位就可能在字符串内部折叠空白、破坏 TeaVM 模板；收益与风险不匹配，故回退为 `return script.code;`，结论写进 `apps/lyo-app/vite.config.ts` 注释与本节。真正的体积杠杆是内联 base64 wasm（见下表与 backlog B-19）。
2. **骨架屏恢复加载播报**：委派版骨架是 `aria-hidden="true"`，把原先可读的「正在加载正文…」「正在打开…」变成对读屏不可见。改为容器 `role="status"` + `lyo-sr-only` 文案（document / panel / dialog 各有默认文案，可用 `label` 覆盖），线条保持 `aria-hidden="true"`。
3. **历史面板不再泄漏上一页版本列表**：`showHistory` 改为先开面板再加载，若 `listRevisions` 抛错会残留上一个文档的 `revisions`；现在开头先 `setRevisions([])`。
4. **同步面板骨架不会永久停留**：`loading={!status || !syncConfig}` 在 `getVaultStatus` 失败时会一直停在骨架；改为 `statusLoaded` 状态，`refresh` 用 `try/finally` 置位，失败时降级显示原有 hero。
5. **失败原因截断**：新增 `syncFailureText`（trim 后超过 80 字符截断并加「…」），`syncFailureLabel` 的 detail 与 catch 分支的异常 message 都走它，避免宿主长错误塞进 `aria-label`。
6. **AC-044-02/03/04 的源码字符串断言改为行为测试**（原 `expect(uiSource).toContain(...)` 无法判别行为）。

### 判别性测试（主控验证）

| 测试 | 回退实现后的失败表现 |
|---|---|
| `tests/ui-foundation.test.ts` AC-044-02 | 去掉 `syncLabel` 中的原因后 `aria-label` 断言失败 |
| `tests/ui-foundation.test.ts` AC-044-03（history / document） | 骨架退回 `aria-hidden="true"` 后 `expected null to be 'status'` |
| `tests/ui-foundation.test.ts` AC-044-04 | 重新引入 `compactPlantUmlScript` 后 `not.toContain` 失败 |
| `tests/editor.test.ts` AC-044-01 | 无 `aria-activedescendant` 时前缀断言失败 |

验证方式：临时把 `packages/ui/src/index.tsx` 的 `role="status"` 改回 `aria-hidden="true"` 并去掉 `syncLabel` 中的原因后，`vitest run tests/ui-foundation.test.ts -t "AC-044-0"` 得到 3 failed / 2 passed / 32 skipped；恢复后 37 passed。

### 门禁与实测（主控复跑，全量）

- `just check`：check-tokens / check-architecture / check-doc-schema / check-bindings / check-specs / check-deps / check-offline / check-startup-imports / check-agents 全 ok，biome 无待修项。
- `just verify`：**EXIT=0** —— check-harness 10 rules、Vitest 9 文件 **345 passed**、Rust nextest **86 passed / 0 skipped**、lyo-sim fuzz **5 passed**、Vite build ok（无 chunk 体积告警）。
- `node scripts/harness/check-specs.mjs --verify-ac F-044`：ok。
- 浏览器实测（`pnpm --filter @lyo/app build` + `npx vite preview` + CDP 场景 `scene30`）：
  - 块菜单 `role="menu"` / `tabIndex=-1` / `aria-activedescendant="lyo-block-menu-…-item-0"` / 焦点在菜单容器 / 活动项 `aria-current="true"` + `aria-label="转换为，当前"`（7 行）。
  - `End` → `item-6`，`Home` → `item-0`；`Escape` 后菜单关闭且焦点回到 `块操作`。
  - 同步胶囊 `aria-live="polite"` + `aria-label`（离线态「仅本地保存」）。
  - PlantUML 在未压缩 sandbox 下离线渲染出 SVG（34 个节点）。
  - 截图与 CDP 脚本为临时产物（`/tmp/lyo-j-*.png`），未入库；证据路径策略见 backlog B-18。

### dist 关键产物（主控复跑 `pnpm --filter @lyo/app build` 后实测）

| 产物 | 字节 | kB（十进制） | 说明 |
|---|---:|---:|---|
| `dist/plantuml-sandbox.js` | 9,192,260 | 9,192.26 | 与基线一致（压缩器已回退）；其中 5,933,668 字符为内联 base64 wasm |
| `dist/assets/plantuml-CTv9nKtD.js` | 2,958,476 | 2,958.48 | 最大 JS chunk，`chunkSizeWarningLimit: 4096` 覆盖 |
| `dist/assets/plantuml-Bi-K8dyT.wasm` | 4,450,251 | 4,450.25 | 已单独产出，可作为 B-19 拆分内联 wasm 的来源 |
| `dist/assets/main-HTgQHgXE.js` | 308,571 | 308.57 | 首屏入口 |
| `dist/assets/LyoEditor-Cr6oYaIN.js` | 475,148 | 475.15 | 编辑器懒加载 chunk |
| `dist/assets/elk-O5DQBFGD-B9shakKO.js` | 1,519,822 | 1,519.82 | 图表布局，懒加载 |
| `dist/assets/mermaid.core-3Xd2oiez.js` | 695,198 | 695.20 | 懒加载 |

未做：`chunkSizeWarningLimit` 是全局阈值，无法只对图表 chunk 放宽；逐 chunk 预算门禁仍缺，见 backlog B-18。sourcemap 策略未变更（spec §1 第 5 行的另一半）。
