# F-018：统一弹窗、抽屉与 Spotlight 命令面板体系

- **Feature**: `F-018`
- **阶段**: P3（美学与交互重构阶段 3/3）
- **设计来源**: Claude Opus 5.5 (`xhigh`) 只读视觉评审蓝图 §5 & §6
- **前置依赖**: `F-016`（使用 `--lyo-*` 双主题 Design Tokens 与离线 SVG 图标集）

---

## 1. 目标与范围

将应用内全部弹窗、侧滑抽屉、快速搜索面板与通知提示重构为统一、克制、原生级 macOS Sequoia × Linear × 飞书设计语言，彻底消除超长单列表单堆砌、无层次按钮、生硬遮罩以及推挤正文的顶部报错条：

1. **统一 `Dialog` 骨架 (`packages/ui/src/index.tsx` & `ui.css`)**：
   - 支持 `variant?: "dialog" | "drawer" | "palette"`、`size?: "md" | "lg"`、`subtitle?: string`、`actions?: ReactNode`、`footer?: ReactNode`。
   - **WebKit 暗色兼容遮罩**：`::backdrop` 设为 `transparent`，由 `.lyo-dialog[open]` 自身铺满视口承担 `background: var(--lyo-overlay-scrim)`（确保 `[data-theme="dark"]` 下遮罩 100% 生效；必须限定 `[open]` 以不破坏默认关闭隐藏）。
   - **遮罩防误关与焦点管理**：仅当 `mousedown` 与 `click` 均落在 `<dialog>` 遮罩本身时关闭；保留 `Esc`（`onCancel`）与关闭按钮（`<Icon name="close" />`，`aria-label="关闭"`）；保留 JSDOM 无 `showModal` 时的 `setAttribute("open", "")` 回退；打开前记录 `document.activeElement`，关闭后自动归还焦点；打开后焦点进入首个有意义控件而非关闭按钮。
   - **所有浮层位于 `main.lyo-workspace` DOM 子树内**（严禁 Portal 到 `document.body`，避免脱离暗色主题作用域）。
2. **同步与备份弹窗 3 Tab 重构**：
   - `size="lg"`（680px），副标题“本地优先：数据始终先写入本机，再同步到 VPS 与 Koofr”；弹窗内错误条 `p.lyo-notice[role="alert"]` 置于 Tab 条上方在任意 Tab 均可见。
   - `[role="tablist"][aria-label="同步与备份设置"]` 含 3 个 `[role="tab"]`：**状态与同步** / **VPS 服务器**（未配对时右侧 6px warning 点）/ **Koofr 容灾备份**；支持 `ArrowLeft`/`ArrowRight`/`Home`/`End` 循环切换与 roving `tabindex`。
   - **3 个 `[role="tabpanel"]` 始终挂载在 DOM 中，仅以 `hidden` 切换**（切换 Tab 不丢失输入，所有表单 `name` 与 `FormData` 读取保持完整）。
   - **Tab 1「状态与同步」**：顶部 `.lyo-sync-hero.lyo-card` 状态概览卡（40×40 语义状态图标 + `{syncLabel}` + 最后同步时间 + 主按钮「立即双向同步」）；未配对 VPS 时提供提示条与“前往配对 VPS”快捷按钮；3×2 `.lyo-kv-grid`（`dl.lyo-status-details > div > dt + dd`，严格保留 6 个 `dt` 文案与顺序：`同步 / 最后同步 / 本地快照 / Koofr 备份 / VPS / 设备`，设备 ID 等宽截断 + 右侧「复制设备 ID」图标按钮）；底部 `.lyo-sync-actions` 放次按钮「立即本地快照」及 `p.lyo-notice[role="status"]` 同步结果条。
   - **Tab 2「VPS 服务器」**：配对状态横幅 `.lyo-banner` + 双列 `.lyo-form-grid`（`vpsUrl` 跨两列、`pairingCode`、`deviceName`，保留原 `name` / `placeholder` / `defaultValue` 与主按钮「配对 VPS」）。
   - **Tab 3「Koofr 容灾备份」**：两张 `.lyo-card` 卡片——「同步配置」（`koofrUsername`/`koofrPassword`/`koofrWorkspace`/`koofrWebdav` + 「保存 Koofr 配置」）与「上传本地快照」（`username`/`password` + 「上传快照到 Koofr」，保留原 `required` 与 `disabled` 条件及无快照提示）。
3. **导入与导出弹窗卡片化（不使用 Tab）**：
   - `size="md"`（560px），副标题“所有文件仅在本机读写”，**严禁使用 Tab**（保证打开后立即可见 `input[aria-label="wolai 导出路径"]`）。
   - **导出卡片**（`.lyo-card.lyo-transfer-section`）：导出路径输入 + 提示 + 3 列 `.lyo-tiles` 磁贴按钮（`当前页 Markdown` / `页面树 Markdown` / `当前页 PDF`，按钮内部**仅放图标与精确标题文本**，副说明置于按钮外通过 `aria-describedby` 关联以保持 `textContent.trim()` 精确匹配）。
   - **导入卡片**（`.lyo-card.lyo-transfer-section`）：两行 `.lyo-inline-field`（输入框与次按钮并排同高：`导入 Markdown`、`导入 wolai`，保持按钮精确文本与 `disabled` 条件）。
   - **结果反馈条 (`TransferSummary`)**：`.lyo-transfer-result` 成功态用 `status-success-subtle` + 左 3px 绿条；若跳过文件非空或有警告提示自动切为 warning 语义色。
4. **⌘K Spotlight 快速搜索面板 (`variant="palette"`)**：
   - 顶部对齐 `18vh`、宽 600px，保留 sr-only `h2`“搜索页面”供 `aria-labelledby` 关联；
   - 52px 搜索输入行：`<Icon name="search" />` + `input.lyo-search-input[role="combobox"]`（保留 `aria-controls`、`aria-activedescendant` 与键盘导航）+ 加载态 `.lyo-spinner` + `button.lyo-kbd-btn[aria-label="关闭"]`（`esc` 键帽）；
   - 结果列表 `[role="listbox"]` 保留 `div[role="option"][aria-selected]`，选中态左侧 2px `accent` 指示条 + `<mark>` 高亮，鼠标移动同步高亮；
   - 底部 `.lyo-palette__footer[aria-hidden="true"]` 显示 `↑↓ 选择 · ↵ 打开 · esc 关闭`。
5. **历史版本抽屉与回收站抽屉 (`variant="drawer"`)**：
   - 420px 右侧滑入抽屉，较轻遮罩 `color-mix(in srgb, var(--lyo-overlay-scrim) 50%, transparent)`。
   - **历史版本抽屉**：标题右侧 `actions` 放「创建版本」次按钮；版本列表 `.lyo-revisions` 采用竖向时间线圆点轨；对比区 `.lyo-diff` 使用 `--lyo-tint-green` / `--lyo-tint-red` 行底色与等宽 `+/-` 符号列；选中版本后在 `footer` 显示选中时间与主按钮「恢复此版本」；空态含图标与引导文案。
   - **回收站抽屉**：`.lyo-record` 行含 `doc` 图标、警告态 `.lyo-badge[data-tone="warning"]`（删除后有修改）与 ghost「恢复」按钮；空态含 `trash` 图标与「回收站为空。」。
6. **固定底部 Toast 通知栈（不占文档流）**：
   - 将原插在 `.lyo-document-body` 顶部的错误提示与批量删除撤销横幅迁至 `main.lyo-workspace` 内固定于底栏上方的 `.lyo-toast-region`（`position: fixed; inset-block-end: calc(var(--lyo-size-statusbar) + var(--lyo-space-4))`），彻底消除正文下移抖动；
   - 错误 Toast（`.lyo-toast[data-tone="danger"][role="alert"]`）配 `<Icon name="alert" />` 与图标按钮 `aria-label="关闭提示"`；
   - 批量删除撤销 Toast（`.lyo-toast[data-tone="warning"][role="status"]`）配主按钮「一键撤销恢复」与 ghost 按钮「忽略」；
   - **零丢数原则：两者永不自动消失**，必须由用户显式操作。

---

## 2. 工程红线与避坑约束

1. **`check-tokens`**：`packages/ui/**` 全文（含注释）零 `#hex`、零 `rgb()/rgba()/hsl()/hsla()`、零 `font-size: Npx`、零裸数字 `line-height`、零 `font-family:`（统一用 `font:` 简写或 `font: inherit`）。
2. **`check-offline`**：零非白名单 `https?://` URL、零 `xmlns`、零 data-URI SVG。
3. **TypeScript 严格模式**：遵循 `exactOptionalPropertyTypes`（条件展开可选 props，例如 `{...(subtitle ? { subtitle } : {})}`）与 `noUncheckedIndexedAccess`；不引入 `react-dom` 或新依赖。
4. **辅助类完整实现**：`.lyo-card`、`.lyo-kbd-btn`、`.lyo-spinner`、`.lyo-tabs`、`.lyo-sync-hero`、`.lyo-kv-grid`、`.lyo-form-grid`、`.lyo-banner`、`.lyo-tiles`、`.lyo-tile`、`.lyo-inline-field`、`.lyo-palette`、`.lyo-toast-region`、`.lyo-toast` 均须在 `ui.css` 中完整定义。
5. **保持全部既有测试与交互契约**：
   - `tests/app-shell.test.ts` 与 `tests/ui-foundation.test.ts` 全部既有断言原样通过；
   - 按钮文本逐字不变：“配对 VPS”“保存 Koofr 配置”“立即双向同步”“立即本地快照”“上传快照到 Koofr”“当前页 Markdown”“页面树 Markdown”“当前页 PDF”“导入 Markdown”“导入 wolai”“创建版本”“恢复此版本”“恢复”“一键撤销恢复”“忽略”，关闭图标按钮 `aria-label="关闭"` / `aria-label="关闭提示"`。

---

## 3. 验收标准（Acceptance Criteria）

- **AC-018-01**: `Dialog` 支持 `dialog` / `drawer` / `palette` 变体与 `md` / `lg` 尺寸，采用 `<dialog>` 自绘遮罩（`::backdrop` 透明）兼容暗色主题；`Esc`、关闭按钮及 `mousedown + click` 均落在遮罩上时关闭，打开时焦点进入首个有意义控件并在关闭后归还给触发元素。
- **AC-018-02**: 同步与备份弹窗拆分为 3 个 Tab（状态与同步 / VPS 服务器 / Koofr 容灾备份），带顶部状态概览卡与设备 ID 复制按钮；3 个 `[role="tabpanel"]` 常驻 DOM 并以 `hidden` 切换，支持键盘方向键切换；全部 9 个表单 `name`、6 个 `dt` 标签与 5 个操作按钮文案及禁用条件完整保留。
- **AC-018-03**: 导入与导出弹窗采用双卡片布局（不使用 Tab），打开后 `input[aria-label="wolai 导出路径"]` 立即可见；导出磁贴与导入按钮主次分明且按钮精确文本不变，结果反馈条根据跳过/警告态呈现成功或警告样式。
- **AC-018-04**: ⌘K 搜索面板升级为 Spotlight `palette` 样式，具备完整 `combobox` / `listbox` / `option` 语义、`ArrowDown` / `ArrowUp` 更新 `aria-activedescendant`、`Enter` 打开页面、关键词 `<mark>` 高亮与底部键盘提示。
- **AC-018-05**: 历史版本抽屉（竖向时间线、创建版本、Diff 对比与 footer 恢复此版本）与回收站抽屉（记录行、删除后有修改徽标与恢复按钮）统一为 `drawer` 变体且全部既有功能完整可用。
- **AC-018-06**: 错误提示与批量删除撤销横幅渲染于 `main.lyo-workspace` 内固定底部的 `.lyo-toast-region`（不占文档流、不自动消失），「一键撤销恢复」「忽略」与 `aria-label="关闭提示"` 交互完整可用，且全量 `just verify` 与 `check-specs --verify-ac F-018` 通过。
