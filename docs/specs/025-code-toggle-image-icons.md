# Spec 025: 代码块回车、折叠块交互与样式、图片块可用、标题图标（Phase E）

- **Feature**: `F-025`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-024（同样改 `keymap.ts` 与 `tests/editor.test.ts`，必须在 F-024 落地后实施）

## 1. 背景与目标

用户 2026-12-04 的反馈，经主控核实（`vite preview` 构建产物 + headless Chrome/CDP 截图，以及读代码）：

| # | 现象 | 根因 | 严重度 |
|---|---|---|---|
| Q1 | 代码块里连续两个空行就会自动退出代码块。代码里的连续空行很正常，不应该被当作退出手段 | `keymap.ts` 的 `applyCodeEnter` 有一个 `/\n[ \t]*\n[ \t]*$/` 分支，是 F-020 的设计，并非 F-024 引入 | 高 |
| Q2 | 折叠块标题显示成一个带边框的输入框，一直延伸到右侧，和正文风格割裂；展开图标是描边箭头，与 Notion、wolai 的实心小三角不一致 | `.lyo-workspace input:where(:not([type=checkbox]))`（`packages/ui/src/ui.css:124`）的表单样式作用到了 `.lyo-toggle__summary`，`editor.css` 没有覆盖 | 高（美观） |
| Q3 | 光标在折叠标题里时，方向键和 Backspace 无法在标题与正文之间正常移动 | `toggleView.ts` 的 summary `keydown` 只处理了 Enter | 中 |
| Q4 | 斜杠菜单的「图片」插入后什么都看不见，也没法上传 | `createSlashBlock` 插入的是 `image{src:""}`；image 没有 NodeView，`toDOM` 渲染出 `<img src="">` | 高 |
| Q5 | 从 Markdown 导入的本地图片（`src="cas:<sha256>"`）在编辑器里也显示不出来 | 前端没有 `cas:` 的解析与加载路径，webview 无法直接加载 `cas:` | 高 |
| Q6 | 粘贴或拖入图片文件，得到的是文件附件卡片而不是图片 | `LyoEditor.tsx` 的 `insertFiles` 把所有文件都建成 `file_attachment` | 中 |
| Q7 | 斜杠菜单中二级、三级标题的图标看起来像「HB」，一级标题的图标只有「H」 | `packages/design-tokens/src/icons.ts` 中 `heading-2`、`heading-3` 的 path 画的是两个半圆，读起来像字母 B；`heading-1` 没有数字 | 中（美观） |

目标：对齐 Notion、飞书、wolai 的通用做法。

## 2. 非目标

- 不改 `packages/doc-schema/schema.json` 和 `schema.ts` 的节点定义（image 的 `src`、`alt`、`width`、`align`、`caption` 已足够）。
- 不做图片裁剪、缩放手柄、图片标题编辑 UI。如果实现成本很低，可在选中图片时提供对齐与删除，但不强制。
- 不加载任何远程（http/https）图片，这是离线红线。
- 不改 F-024 已经定义的容器 Enter/Backspace 规则。

## 3. 用户可见行为与接口契约

1. **代码块回车（修 Q1）**
   - 代码块内 Enter 永远是换行并保留缩进，**删除**「连续两个空行退出」的分支。
   - 退出方式（与 Notion、飞书一致）：
     - `Mod-Enter`：在代码块后插入空段落，光标移入。已有此行为，保留。
     - `ArrowDown`：光标在代码块**最后一行**（不要求在行尾）时，移到下一个块。没有下一个块时，在代码块后插入一个空段落，光标移入，作为一个 Undo 步骤；不再停在 GapCursor。
     - `ArrowUp`：光标在代码块**第一行**且代码块是文档或容器的首块时，在它之前插入空段落，光标移入。
   - `Shift-Enter` 在代码块内同样是换行。
   - 修正编码了旧行为的测试（F-020 测试中「两个空行退出」部分、keymatrix `code-down-at-end` 等），并在实施说明中逐条列出。
2. **折叠块样式（修 Q2，参考 Notion、wolai）**
   - `.lyo-toggle__summary` 在 editor.css 中用足够的特异性覆盖工作区表单样式（例如 `.lyo-editor .lyo-toggle__summary`）：
     - 外观：`appearance: none`，`border: 0`，`background: transparent`，`box-shadow: none`，任何状态下 `outline: none`，`padding-inline: 0`；
     - 字体：字号、行高、字重、颜色继承正文段落（使用现有 `--lyo-*` 正文 token），看起来就是一行普通文字；
     - 占位符使用 `--lyo-fg-disabled`。
   - 展开按钮：
     - 改用实心小三角，在 `icons.ts` 新增 `triangle-right`，用 `fill` 方式定义；
     - 视觉约 10–12px，点击热区与正文行高对齐（约 `--lyo-size-control`）；
     - 无边框、无背景；hover 时显示 `--lyo-bg-hover`（或现有等价 token）圆角底色；
     - 展开时旋转 90°，保留 `prefers-reduced-motion` 降级。
   - 对齐：
     - header 的高度和基线与普通段落一致；
     - 正文缩进让子块文字与标题文字左对齐；
     - 折叠块的上下间距与段落间距 token 一致。
   - 所有颜色、尺寸、字号只能引用 design-tokens，不得硬编码。
3. **折叠标题键盘交互（修 Q3）**
   在 summary `<input>` 内：
   - `ArrowDown`，或在末尾按 `ArrowRight`：
     - 展开状态：光标进入第一个子块开头；
     - 折叠状态：光标移到折叠块之后的下一个块；如果没有下一个块，插入一个空段落。
   - `ArrowUp`，或在开头按 `ArrowLeft`：光标移到折叠块之前那个块的末尾；没有前块时不做任何事。
   - 在开头按 `Backspace`（`selectionStart === selectionEnd === 0`）：把折叠块「转为文本」。
     - 结果为：一个由 summary 文本组成的段落（summary 为空时为空段落），后面依次跟原来的子块，都提升到折叠块原来所在的层级；
     - 光标放在新段落开头；
     - 作为一个 Undo 步骤，不丢失任何内容。
   - Enter 维持现有行为（进入正文第一行）。
   - 正文首个空子块行首的 `Backspace` 回到 summary 末尾，维持现状。
4. **图片块可用（修 Q4、Q5、Q6）**
   - **IPC**：
     - 新增 Tauri 命令 `attachment_read(sha256: String) -> Result<String>`，返回 blob 的 base64；
     - 复用 `lyo-core` 的 blob 读取，校验 sha256 格式，零 `unwrap`；错误信息为中文且不泄露路径；
     - 跑 `just gen-bindings` 生成 bindings；
     - `LyoHostBridge` 新增 `readAttachment(sha256): Promise<Uint8Array>`，InMemory 桥返回之前 `putAttachment` 存入的字节；
     - `AttachmentActions` 增加 `readAttachment`。
   - **image NodeView**（新文件 `packages/editor/src/imageView.ts`，在 `LyoEditor.tsx` 的 `nodeViews` 中注册）：
     - **`src` 为空**：显示占位卡片，图标 `image` 配文案「添加图片」，另有「上传本地图片」按钮。按钮使用隐藏的 `<input type=file accept="image/*">`；也支持把图片文件拖到卡片上。
       - 选中文件后，调用 `putAttachment` 上传；超过 `MAX_ATTACHMENT_BYTES` 或不是图片时，走 `onError`。
       - 上传成功后，用一个 transaction 设置 `src = "cas:<sha256>"`、`alt = 文件名`。
       - 只读模式下不显示上传入口。
     - **`src` 以 `cas:` 或 `cas://` 开头**：通过 `readAttachment` 取得字节，创建 `Blob` 与 object URL 后渲染为 `<img>`。
       - 按 sha256 在模块内缓存 object URL，并在 NodeView `destroy` 时按引用计数释放；
       - 加载中显示骨架占位，失败时显示「图片无法加载」占位；
       - 遵守 `align`、`width` 属性；
       - 选中时显示与其他 atom 一致的选中描边（使用 token）。
     - **`data:image/` 开头**：直接渲染。
     - **http/https 或其他 scheme**：**不发起网络请求**，显示「外部图片未加载」占位，并以文本形式展示原始地址。
   - **斜杠菜单插入图片**：插入空 image 后立即自动打开文件选择器（复用 NodeView 的上传逻辑）。用户取消时保留占位卡片。
   - **粘贴或拖入文件**：`insertFiles` 中 MIME 为 `image/*` 的文件建成 `image` 节点（先上传，再以 `cas:` src 插入；或先插入空 image 再回填，但最终只能各留一个 Undo 步骤），其他文件仍建成 `file_attachment`。
   - Markdown 导出对 `cas:` 图片已有支持（`crates/lyo-core/src/export.rs`），不得回归。
5. **标题图标（修 Q7）**
   - 在 `icons.ts` 中重画 `heading-1`、`heading-2`、`heading-3`：左侧是字母 H，右侧是一个更小、清晰可辨的数字 1、2、3，保持 16×16 viewBox、1.5 描边风格，与其他图标一致。
   - 数字要在 16px 下可读，并且三者能明显区分，不能出现像「B」的形状。

## 4. 文件边界

允许改动：
- `packages/editor/src/{keymap.ts,toggleView.ts,imageView.ts(新),LyoEditor.tsx,slashMenu.ts,fileAttachmentView.ts,editor.css,index.ts}`
- `packages/design-tokens/src/icons.ts`
- `packages/host-bridge/src/{index.ts,memory.ts}`
- `apps/lyo-app/src-tauri/src/lib.rs`（新命令，并注册到 specta/handler）
- `packages/bindings/src/generated/*`（仅由 `just gen-bindings` 生成）
- `tests/{editor,app-shell,ui-foundation}.test.ts`、`tests/fixtures/editor/keymatrix.yaml`，以及 `apps/lyo-app/src-tauri` 内的 Rust 单测
- `docs/specs/025-code-toggle-image-icons.md`（仅回填实施说明）

禁止：
- 改 schema 或 doc-schema；改同步协议或存储格式；
- 新增 npm 或 cargo 依赖（base64 用已有依赖或标准实现）；
- 硬编码颜色或尺寸；
- 远程图片发起网络请求。

## 5. 失败模式与安全边界

- 零丢数：
  - 折叠块「转为文本」不丢失 summary 与子块；
  - 图片上传失败时保留占位卡片，不删除节点；
  - 粘贴失败的文件不得静默吞掉，必须走 `onError`。
- object URL 必须释放，避免内存泄漏；同一 sha256 的多个图片共享同一个 URL。
- `attachment_read` 只接受 64 位十六进制的 sha256，否则返回错误。

## 6. 性能影响

- `imageView` 走动态逻辑，不引入新依赖，不进入首屏关键路径（`check-startup-imports` 保持通过）。
- 图片按需读取。

## 7. 验收条款（Acceptance Criteria）

| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-025-01` | 代码块内连续按 3 次以上 Enter，仍都在代码块内换行；`Mod-Enter` 退出到新段落；最后一行按 `ArrowDown`，在有下一块时进入下一块、在没有下一块时插入段落（一个 Undo 步骤）；首块第一行按 `ArrowUp` 在前方插入段落 | unit (Vitest) |
| `AC-025-02` | 折叠标题输入框在计算样式中无边框、无背景、无 outline，字体与正文一致（JSDOM 断言 class 与 CSS 规则存在，并保证 editor.css 规则的特异性高于 ui.css 的 input 规则）；展开按钮使用 `triangle-right` 图标，所有新增样式只引用 `var(--lyo-*)`（token lint 通过） | unit (JSDOM) + harness |
| `AC-025-03` | summary 内：`ArrowDown` 进入第一个子块，折叠状态下移到下一块；`ArrowUp` 移到前一块末尾；开头按 `Backspace` 把折叠块转为「summary 段落 + 子块」，单次 Undo 可还原，内容零丢失 | unit (JSDOM) |
| `AC-025-04` | `attachment_read` 的 Rust 单测覆盖：正常读取、非法 sha256、blob 不存在；bindings 零漂移；InMemory 桥 `readAttachment` 返回 put 存入的字节 | unit (Rust) + harness + unit |
| `AC-025-05` | image NodeView：`src` 为空时显示「添加图片」并可上传，上传后 src 为 `cas:<sha>`；`cas:` 图片经 `readAttachment` 渲染为 blob URL 的 `<img>`，destroy 时释放；http 图片不触发 `fetch` 或 `img` 网络加载，显示「外部图片未加载」；只读模式下不显示上传入口 | unit (JSDOM) |
| `AC-025-06` | 斜杠菜单选择「图片」后插入空 image，并触发文件选择（对 input click 打桩断言）；粘贴或拖入 `image/png` 文件得到 image 节点，粘贴 `application/pdf` 仍得到 file_attachment | unit (JSDOM) |
| `AC-025-07` | `heading-1`、`heading-2`、`heading-3` 的 path 两两不同，且都包含表示数字的路径段（不再是两个半圆的「B」形）；用 `@resvg/resvg-js` 渲染 16px PNG 生成快照或像素差异断言，三者互不相同 | unit (Vitest) |

## 8. 实施说明

- 代码块按文本换行边界处理垂直方向键。到达最后一行时沿文档结构查找下一块，找不到时在代码块所在容器内插入段落。进入相邻的已折叠块时选中该块。更新了 F-020 的退出测试，将连续回车、垂直退出与撤销移入 AC-025-01，保留 ArrowRight 和原子块的 GapCursor 测试。键位矩阵更新 `code-down-at-end`，新增 `code-shift-enter` 和 `code-up-at-start`。
- 折叠标题通过编辑器内更高特异性的选择器继承正文样式。行首 Backspace 用一个事务将标题段落和原有子块提升到折叠块原有层级，保留子块内容、属性与标记。导航和转换沿用现有 Loro 撤销机制。
- `attachment_read` 接受 64 位十六进制，统一为小写后复用 Rust 的 CAS 路径校验和内容校验，后台读盘后返回 base64。图片按 SHA-256 共享正在加载的 Promise 和 object URL，最后一个引用销毁时释放。上传入口和斜杠菜单复用同一个文件选择器。粘贴和拖入先保存文件，再将成功项合为一个编辑器事务，上传期间随编辑事务更新插入位置，失败项走 `onError`。
- 经授权补充两处桌面端文件边界。`packages/ui/src/index.tsx` 仅向编辑器传入 `readAttachment`。`apps/lyo-app/src-tauri/tauri.conf.json` 为图片新增 `blob:` 与 `data:`，保留原先从 `default-src` 继承的 `'self'`。远程图片地址以文字显示。
- 标题图标共用同一字母 H 路径，分别绘制数字 1、2、3。验收通过 Resvg 比较 16×16 渲染后数字区域的像素。
