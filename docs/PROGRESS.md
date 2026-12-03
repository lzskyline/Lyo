# Lyo 开发进度日志

> 仅滚动保留最近 20 条，更早记录留在 git 历史。

- **2026-12-04** | 主控：Claude Opus 5.5 | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-023
  - 清理 backlog B-1～B-6（`F-023`）：Markdown 粘贴支持 GFM 管道表格（对齐行、省略首尾竖线、列数补齐/截断、`\|` 转义），代码围栏按 CommonMark 规则解析并保留内部空行；状态栏区分远端 Schema 更新导致的只读（「只读 · 需更新 Lyo」+ 提示），不再误报同步失败；「移动到」排除自身与后代并按层级缩进，环形数据安全；导出目录记忆到 `lyo-export-dir`，默认目录不再为 `.`；Koofr 快照上传复用已保存账号与 WebDAV 地址（`upload_snapshot_to_koofr(Option<…>)`，与同步共用客户端构造），UI 支持「使用其他账号」；块移动统一为终点索引语义并新增 `Mod-Shift-↑/↓`。
  - 主控审查 diff 无阻塞问题，复跑 `just verify`（180 Vitest + 73 Rust + 5 fuzz + 10/10 harness + Vite build）、`check-specs --verify-ac F-023` 全绿，`just release mac` 重新签名。
  - 下一步：backlog 仅剩 B-7（附件分块流式上传）；F-014/F-015 按 PRD 暂缓。

- **2026-12-04** | 主控：Claude Opus 5.5 | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-022
  - 完成用户实机 7 项反馈（`F-022` 原生质感与输入精修）：新增 `size.traffic-light-center` Token 让侧栏品牌图标与 AppKit 红绿灯中心对齐；应用图标与 `BrandMark` 改为蓝色圆角方块 + 居中白色 L；Markdown 规则改为即时生效（`handleTextInput` 快速路径 + `beforeinput` 标记的 `appendTransaction` 兜底 + `compositionend` 微任务），支持 `》`/`＞` 与全角空格，转换后 Backspace 还原，代码块/粘贴/同步事务不触发；折叠块重做为 NodeView（chevron 可撤销展开、可编辑摘要、块选中、兼容旧 `details`）；菜单点不开的根因为延迟加载的 `editor.css` 把共用 `.lyo-menu` 设为 `visibility: hidden`，已限定作用域并经 Playwright WebKit 复现验证；全局拦截 WebView 右键，经 HostBridge `showContextMenu` 弹出原生 NSMenu（编辑器/页面行/输入框中文菜单，空白处不弹），release 关闭 devtools 并拦截刷新/检查器快捷键。
  - 主控审查 diff，修补原生菜单「点击事件晚于 popup 返回导致选择丢失」竞态（150ms 等待窗口）；复跑 `just verify`（172 Vitest + 70 Rust + 5 fuzz + 10/10 harness + Vite build）、`check-specs --verify-ac F-022` 全绿，`just release mac` 重新签名输出 `dist/mac/Lyo.app`。
  - 下一步：请用户实机验收原生右键与菜单（本机无辅助功能/录屏权限，主控无法自动点击 NSMenu）。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-021
  - 完成用户实机反馈 + Claude Opus 5.5 定稿方案最终阶段 Phase C（`F-021` 附件块全栈落地）：在 `crates/lyo-core/src/blobs.rs` 实现文件名净化（含 Windows 保留设备名防护与 UTF-8 255 字节边界截断）、缓存幂等物化、`hard_link` 并发防覆盖自动编号下载及 `VaultStorage::get_blob_meta`；在 `apps/lyo-app/src-tauri/src/lib.rs` 注册 5 条 `tauri-specta` 强类型 IPC（`attachment_put` 50 MiB 硬上限零残留拒收、`attachment_meta`、`attachment_open` 使用 `/usr/bin/open --` 防参数注入、`attachment_download`、`attachment_reveal` canonicalize 路径越界拦截）并生成零漂移绑定；`tauri.conf.json` 设 `dragDropEnabled: false` 统一 HTML5 拖放与文件选择路径；在 `packages/host-bridge` 与 `InMemoryHostBridge` 补齐 WebCrypto SHA-256 附件桥接；落地 4 态交互式 `fileAttachmentView.ts`（空态主动弹选文件/拖拽上传、上传中进度条、已上传类型色块 + 保留扩展名截断 + 打开/下载/替换/Finder 定位/复制/删除、本机缺失态）及正文拖放/粘贴文件直接插入，配合下载完成 Toast 一键在 Finder 中显示。
  - 主控独立安全与代码审计并复跑 `just verify`（145 Vitest + 70 Rust + 5 fuzz + 10/10 harness + Biome 0 errors + Vite build）、`cargo deny check` 与 `check-specs --verify-ac F-021` 全绿。
  - 下一步：提交 `F-021`，执行 `just release mac` 重新编译并签名输出最终版 `dist/mac/Lyo.app` 与 `dist/server/lyo-sync-server`，全量复核交付。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-020
  - 完成用户实机反馈 + Claude Opus 5.5 定稿方案 Phase B（`F-020` 编辑器浮层重做、底部点击区、代码块离线高亮与融合风格图表块）：扩展 `ui.syntax.*` 与 `ui.diagram.*` 双主题 Token；重写 `floating.ts`（`visibleBoundary` / `computePosition` / `watchFloating` 固定视口定位与上下左右翻转/钳位/`maxHeight`）；将块操作菜单重构为 220px 单列 `.lyo-menu`（转换/颜色二级子菜单、8 列文字 "A"/底色网格）、选区浮条拖选隐藏 `mouseup` 显示、Slash 菜单 248px 带 Markdown 提示与无匹配自动关闭；新增 wolai 同款 240px 底部点击热区 + `prosemirror-gapcursor` + 键盘退出代码块与原子块 + 标题间距阶梯；落地 `codeBlockView.ts`（22 门可搜可切换语言、自动换行、一键复制、禁用 `spellcheck`/`autocorrect`/`insertReplacementText`/智能弯引号、Tab/Enter 缩进与 `Mod-A`）及 `lowlight` 按需拆块增量高亮插件（21 个语法分包、9.12kB gz 核心、`check-startup-imports` 硬拦截且带 IME 避让与 `doc.toJSON()` 零变更断言）；重构单层卡片图表块（预览/分栏/代码三态、自定义引擎菜单、出错保留旧预览 + 错误条），Mermaid 切至 `theme: "base"` 字面 Token 色值（`DIAGRAM_THEME_VERSION = "lyo-base-1"`），PlantUML 前置 `plantumlSkin` 并回算行号。
  - 主控独立审计 diff 并复跑 `just verify`（139 Vitest + 65 Rust + 5 fuzz + 10/10 harness + Biome 0 errors + Vite build）与 `check-specs --verify-ac F-020` 全绿。
  - 下一步：推进最后阶段 Phase C（`F-021`：附件块全栈落地，打通 Rust CAS 5 条 IPC 与交互式 `fileAttachmentView` 卡片），随后重打签名版 `dist/mac/Lyo.app` 并实机截图验收。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-019
  - 完成用户实机反馈 + Claude Opus 5.5 定稿方案 Phase A（`F-019` 原生桌面外壳、导航重构、焦点环治理与品牌应用图标）：扩展 `tokens.json` `brand`/`size` 变量与 16px 图标库，新增母版 SVG（`lyo-icon.svg`）+ `scripts/gen-app-icon.mjs` 生成 1024/128/32 高清 Squircle 图标及侧栏 `BrandMark`；落地 `focusModality.ts` 区分鼠标/键盘输入模态消除鼠标点击与弹窗初始聚焦的蓝色外框并全面切换原生桌面光标/不可误选文字手感；移除残废「更换图标」入口与全局「知识库」措辞；修复侧栏树行 Hover 双层重叠底色并补齐 4px 叶子圆点对齐与 >3 层可折叠面包屑；重构侧栏为「主页」单行入口 + 飞书/Linear 风格 `HomeView` 消除最近访问与全部页面重复；上线 macOS `Overlay` 标题栏与窗口拖动区域、精简顶栏 `[历史][右栏][⋯]`、无噪状态栏（「仅本地保存」+ 去除 3 个「尚无记录」）、32px 标题与悬浮自动隐藏 6px 滚动条；登记 `ADR-0013` 与 Specs `019`–`021`。
  - 主控独立审查 diff 并复跑 `just verify`（129 Vitest + 65 Rust + 5 fuzz + 10/10 harness + Biome 0 errors + Vite build）与 `check-specs --verify-ac F-019` 全绿。
  - 下一步：推进 Phase B（`F-020`：统一 `position: fixed` 浮层定位器、wolai 风单列块菜单、底部点击区 + `prosemirror-gapcursor`、22 门语言可切换 + `lowlight` 离线高亮代码块、单层卡片 + Lyo 主题图表块）。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-018
  - 完成基于 Claude Opus 5.5（`xhigh`）蓝图的收官阶段 `F-018`（统一弹窗、抽屉与 Spotlight 命令面板体系）：重构统一 `Dialog` 骨架（支持 `dialog`/`drawer`/`palette` 变体与 `md`/`lg` 尺寸，`<dialog>` 自绘暗色兼容遮罩、防拖选误关遮罩守卫、`Esc`/关闭按钮与焦点自动归还）；将超长同步与备份弹窗拆分为 3 Tab（状态与同步 / VPS 服务器 / Koofr 容灾备份，面板常驻 DOM 以 `hidden` 切换、键盘方向键导航、顶部同步健康概览卡 + 3×2 状态栅格与设备 ID 复制 + 2 列紧凑表单）；卡片化无 Tab 导入与导出弹窗（3 列磁贴导出 + 并排次按钮导入 + 成功/警告色反馈条）；升级 ⌘K 为 Spotlight 命令面板（52px 搜索行、左蓝条高亮、`mark` 命中与底部键盘提示）；统一历史版本（竖向时间线 + 绿红 Diff + footer 恢复）与回收站抽屉；将错误提示与大批量删除撤销横幅迁至 `main.lyo-workspace` 内固定底部 `.lyo-toast-region`（不占文档流、永不自动消失）。
  - 在 `tests/app-shell.test.ts` 新增 6 项真实 JSDOM 交互测试完整覆盖 `AC-018-01`…`AC-018-06`；主控逐行审计一次通过，独立复跑 `just verify`（119 Vitest + 65 Rust + 10/10 harness + Biome 0 error/0 warning + Vite build）与 `check-specs --verify-ac F-018` 全绿。
  - 下一步：执行全量实机视觉对比（浅色/深色主工作区 + 3 Tab 同步弹窗 + 导入导出卡片 + ⌘K Spotlight）、验证 `just doctor` / `just verify-recovery` / `cargo deny check` 并执行 `just release mac` 输出签名版 `Lyo.app` 与 `lyo-sync-server` 完成最终交付。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-017
  - 完成基于 Claude Opus 5.5（`xhigh`）蓝图的第二阶段 `F-017`（飞书级所见即所得编辑器悬浮层与全块级排版）：新增 `floating.ts` / `blockHandle.ts` / `colors.ts` / `Icon.tsx`；落地零布局位移的选区悬浮 Pill（含原位链接输入与浮动圆形语义色板）、上下文单行悬浮表格栏（真实表格节点锚定 + 7 色 `td/th[data-background]` 双主题渲染 + 彻底移除英文色名文本按钮）、左槽 `+`/`⋮⋮` 块手柄与全套块菜单；在 `blockActions.ts` 加法新增经 `view.dispatch` 接入 Loro 与撤销栈的 `moveBlockTransaction`（修复下移交换）、`setBlockSemanticColorTransaction` 与 `convertBlockTransaction`；升级 Slash/Mention 菜单支持方向键循环与 `aria-activedescendant` 同步、4 组分组、新增 H2/H3、隐藏内部未知块并修复 Toggle 插入默认展开；全量精修 `editor.css`（15px/1.7 正文、柔和 tint Callout 卡片与图标槽、16px 自定义 TaskList 复选框、圆角代码块与 11px 语言角标、0.875em 行内代码与圆角固定布局表格）。
  - 两轮逐行审查先后拦截并修复视口/shell 坐标混用、工具栏色块平铺溢出、表格表头/底色层级取值错误、`editor.css` 清理回归（TaskList 4px 尺寸、Callout 44px 内边距、误删 `[data-text-color]`/`blockquote`/`ul`/`ol`）、红切蓝误删色、左槽移入 `pointerleave` 消失以及 F-017 占位测试升级为真实挂载断言。
  - 主控复跑门禁：`just verify`（113 Vitest + 65 Rust + 10/10 harness + Biome 0 error/0 warning + Vite build）、`check-specs --verify-ac F-017` 全绿。
  - 下一步：编写 `docs/specs/018-dialogs-overlays.md` 并推进最后一项 UI 重构 `F-018`（统一弹窗、抽屉与 Spotlight 命令面板体系），随后复拍新界面截图验收并执行最终 macOS 打包。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-016
  - 完成基于 Claude Opus 5.5（`xhigh`）视觉评审蓝图的第一阶段 `F-016`（现代飞书级 UI 设计基座与三栏 macOS 工作区外壳）：在 `packages/design-tokens/tokens.json` 加法扩展 129 个双主题/静态 `--lyo-*` 变量并在 `generate.mjs` 增加保留组/重名/类型强校验；新增零依赖离线 16px/1.5px SVG 图标库（`icons.ts` + `Icon.tsx`）全面替换粗糙 Unicode 伪图标并迁移 6 处 `.lyo-icon` 按钮至 `.lyo-icon-btn`；重构侧栏通高三栏外壳（44px 顶栏 + 滚动底线 + 三态键盘分段主题控件、256px 侧栏统一缩进网格 + `.lyo-layer` 浮动页面操作 Popover + 底部固定回收站、240px 细轨道大纲与反链、28px 同步健康胶囊与 VPS/Koofr 指示点、`<1280px` 浮层右栏与 `<900px` 侧栏抽屉、全局 `.lyo-scroll` 细滚动条与 reduced-motion 降级）；修复 `apps/lyo-app/vite.config.ts` `loro-crdt` dev 预构建配置。
  - 逐行审查拦截并经返工修复 10 项细节（消除错误 `ui-` token 前缀、去掉顶栏重复字标与 256px 空白、修复收起侧栏空轨道与 12px 树行错位、主画布补 `.lyo-scroll`、替换 240ms 整按钮闪烁为 1.6s 圆点微脉冲、修复大纲层级 0/1/2 CSS、补全 `menuitem`/`separator` 与合法 `content: attr(data-tooltip) / ""`、将单测升级为真实 JSDOM 交互测试）。
  - 主控复跑门禁：`generate.mjs --check`、`check-specs --verify-ac F-016`、`just verify`（103 Vitest + 65 Rust + 10/10 harness + Vite build）全绿。
  - 下一步：编写 `docs/specs/017-editor-floating-ux.md` 并推进 `F-017`（飞书级所见即所得编辑器悬浮层、键盘 Slash 菜单与全块级排版精修）。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-013
  - 完成 P3 收官里程碑 `F-013`（容灾备份闭环、`verify-recovery` 演练、客户端同步与健康页、macOS 打包配方）：扩展 `lyo-sync-server` 纯 CLI `snapshot`（`VACUUM INTO` + `integrity_check`）与 `health --verify-blobs`；落地 `deploy/scripts/{backup.sh,weekly-drill.sh}`（标准化 `server.db + blobs` 暂存目录、`restic` 保留策略、`rclone sync --backup-dir` 与脱敏心跳告警）；落地真实端到端 `just verify-recovery`（真实 `rclone serve webdav` + `restic` + 清库恢复 + SQLite/CAS/远端镜像中文内容校验）；在桌面端落地 `HttpVpsTransport`（支持 `min_client_version` 只读闸门）、完整 `HttpWebDavClient`（带 `/dav/Koofr` 路径前缀 `PROPFIND` 与 404 映射）、`0600` 同步配置、7 条零漂移 `tauri-specta` 同步与大批量删除撤销 IPC 及桌面端同步设置/大批量删除横幅 UI；落地 `just release mac` 自签 `Lyo.app` 与 `UpdateManifest`、`tests/smoke/release-mac.md`、`docs/release/CHANGELOG.md`。
  - 高风险审查拦截并返工修复 7 项缺陷：`pair_vps` 同步更新本地 `VaultStorage::set_device_id` 及纯 Koofr 回退、WebDAV `PROPFIND` 前缀与 percent-encoding/404 映射、`backup.sh`/`weekly-drill.sh` 标准化恢复目录、`HttpVpsTransport::health()` `min_client_version` 只读识别、`updates-latest.json` `i64` 时间戳与 `com.lyo.app`、`backup.sh` 空库 `blobs` 防御建目录，以及替换占位测试为真实 `backup.sh`/`weekly-drill.sh` 心跳与双通道端到端回归测试。
  - 主控复跑门禁：`just verify`（91 Vitest + 65 Rust + 64 组多端 Fuzz + 10/10 harness + Vite build）、`just verify-recovery`、`cargo deny check`、`check-specs --verify-ac F-013` 全绿；已更新 `ADR-0010`/`ADR-0012`。
  - 下一步：全部 P1–P3 核心功能已达成（13/15），立即启动本地最新桌面端截取高清实机画面（浅色/深色/同步面板），单次调用 Claude Opus 5.5 制定现代飞书级所见即所得 UI/UX 全面优化方案，委派 GPT-6.2 Sol 落地并执行最终 macOS 生产打包交付。

- **2026-12-03** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-012
  - 完成 `lyo-core` 运行时解耦双通道同步引擎（`SyncEngine` + `SyncTransport` / `WebDavClient`）：blob 先行上传、远端合入零回声、乱序依赖 `doc_updates.pending` 跨重启自愈、VPS 宕机自动降级 Koofr 并在恢复后补齐收敛、真实 `VaultStatus` 健康态；落地 `KoofrWebDavTransport`（`.lseg` zstd+32B SHA-256 尾校验、`.lckp` 检查点、属主 `cursors.json`、先 `.tmp` 后 `MOVE` + `HEAD` 校验与 `lyo-sync-server::bridge_koofr` 服务端对等桥接）；落地 Schema `N`/`N-1` 只读闸门与 `unknown_block` 字节级无损往返；落地双阈值大批量删除保护（60s 内 ≥ 20 页 / 单篇删 ≥ 50% 且 ≥ 500 字）及 `pre_bulk_delete` 不可清理快照与一键撤销；落地 `crates/lyo-sim` 3–5 设备 + 真实 VPS + 故障注入 `MockKoofrWebDav` 确定性 Proptest Fuzz 套件，接入 `just test`（64 组）与 `just fuzz-sync` / `just nightly`（10,000 组）。
  - 高风险路径 diff 审查拦截并经二轮返工加固 5 项缺陷：清理遗留临时二进制、强制 `sync_cursors` 数字单调递增、补齐 Koofr `checkpoints/` 与属主 `cursors.json` 原子发布、透传可配置 `BulkDeletePolicy`、加固 `unknown_block` 经 schema-1 存储重导出往返断言与多端并发 `rowspan`/`colspan` 表格规范化及随机调度 Fuzz。
  - 主控复跑门禁：`just verify`（90 Vitest + 58 Rust 含 64 组多端 Fuzz + 10/10 harness + Vite build）、`cargo deny check`、`check-specs --verify-ac F-012` 全绿；已更新 `ADR-0005`/`ADR-0006`。
  - 下一步：编写 Spec 013 并推进 P3 收官特性 `F-013`（restic/rclone 镜像与心跳告警、`just verify-recovery` 灾难恢复演练、客户端同步设置与备份健康 UI）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-011
  - 完成 `lyo-sync-proto` 与纯 CLI 同步服务端 `lyo-sync-server`（无 Web 后台）及 `deploy/` Docker Compose + Caddy 部署清单：实现 `account register`、`device add/list/revoke`、`serve`、`backup-mirror`（复用 `lyo-core` 无损重建工作区与 Markdown 镜像）与 `health`；SQLite WAL + 不可变 `updates` 触发器 + `batch_id` 幂等单调 `seq` + `min_client_version` 写闸门（HTTP `426` / WS `read_only`）；全量 HTTP/WebSocket 同步与 CAS 原子落盘。
  - 高风险安全审查拦截并返工修复 5 项隐患：配对码/Token 升级为 `OsRng` 256-bit 真随机熵、封堵 `blob_refs` 路径穿越探测、补齐 WS 在线实时吊销断开、`put_blob` `spawn_blocking`+`sync_all`、`backup-mirror` 临时内存库重建，并补全真实 TCP 双设备 WebSocket 集成测试。
  - 主控复跑门禁：`just verify`（90 Vitest + 49 Rust + 10/10 harness）、`cargo deny check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo build -p lyo-sync-server`、`check-specs --verify-ac F-011` 全绿；已更新 `ADR-0005` 登记依赖。
  - 下一步：编写 Spec 012 并以 `xhigh` 委派 `F-012`（双通道同步引擎 VPS + Koofr `.lseg` 追加日志、Schema 闸门、大批量删除保护与 `lyo-sim` 多端 Proptest Fuzzing）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-010
  - 完成 P2 收官里程碑 `F-010`（wolai 逆向分析与幂等迁移导入器）：基于对本机 wolai `wolai.block` 结构的只读分析，在 `lyo-core` 实现结构化 JSON 与官方 Markdown/HTML 目录及 ZIP 双格式离线导入器，落盘完全脱敏的合成夹具 `fixtures/import/wolai/`；支持全量块/行内格式/合并表格/Mermaid/`bi` 跨页引用、`media/` 入 CAS、`database` 未知块原样保留为 `unknown_block`、远程图片零外网（本地监听套接字实测）、路径穿越/符号链接/64MB 超限回滚；以 `meta` `import:wolai:<id>` 持久化映射实现按 `wolai_block_id` 原地幂等更新、覆盖前自动打 `pre_import` 版本与回收站恢复；100 页合成导入耗时 **93 ms**；补齐 `import_wolai` 零漂移 IPC 与桌面端导入入口。
  - 主控复跑门禁：`just verify`（90 Vitest + 41 Rust + 10/10 harness + Vite 245.07 kB / gzip 76.09 kB）、`cargo deny check`、`cargo build -p lyo-app`、`check-specs --verify-ac F-010` 全绿。
  - 下一步：进入 P3，编写 Spec 011 并委派 `F-011`（`lyo-sync-proto` + 纯 CLI `lyo-sync-server` + Docker Compose/Caddy 部署）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-009
  - 完成 Rust 唯一实现的 Markdown 导出/导入与生产级 Typst 中文 PDF 导出：基于 `projection.rs` 规范 AST 与 `loro-prosemirror` 双向构建；单页/嵌套子树 Markdown 导出覆盖全部 10 种 Mark、`assets/` 复制、GFM/合并 HTML `<table>` 自动降级、Callout Alerts、Toggle `<details>`、`unknown_block` 保真；生产级 Typst PDF（`PAGE_TEMPLATE` + `data.json` 虚拟文件系统）支持飞书明暗 Token、目录与 `/Outlines` 书签、页码、跨页重复合并表头、SQLite 缓存矢量 SVG 与 CAS 图片预校验嵌入及防 `#panic` 注入；`pulldown-cmark` + `roxmltree` + `zip` 导入器支持单文件/目录/ZIP、CAS 附件入库、相对 `.md` 转 `page_mention`、防编码/ZIP 路径穿越与 `pre_import` 版本保护；同步补齐 4 条零漂移 IPC 命令、桌面导入导出弹窗，并将 `search.rs` 中文检索热路径优化至 P95 ~13.9 ms；首轮审查拦截简化占位实现并经返工补齐。
  - 主控复跑门禁：`just verify`（89 Vitest + 35 Rust + 10/10 harness + Vite 244.18 kB / gzip 75.89 kB）、`cargo deny check`、`cargo build -p lyo-app`、`check-specs --verify-ac F-009` 全绿；已在 `ADR-0004` 登记新增纯 Rust 依赖。
  - 下一步：编写 Spec 010 并推进 `F-010`（wolai 逆向分析与幂等迁移导入器）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-008
  - 完成 100% 离线图表渲染管线：Mermaid 12.4.0 懒渲染（`htmlLabels:false`、零 `<foreignObject>`、拦截离线外部图片/CSS 资源）与 PlantUML 1.2026.10 隔离沙箱（`plantuml-sandbox.html` + 独立 IIFE 产物，严格 CSP 零 `unsafe-eval`，WasmGC 不可用时自动走本地 JS 回退）；主帧 DOMPurify SVG 二次清洗并接入 3 条 `tauri-specta` `diagram_cache` LRU 缓存命令（零漂移）；`<LyoEditor>` `diagram` 块实现引擎/视图切换、视口 `IntersectionObserver` 懒渲染、250 ms 防抖及出错保留上一次有效 SVG 并标注行号；Vite 构建期强制校验主入口 chunk 零图表依赖渗入（238.94 kB / gzip 74.69 kB）。
  - 主控复跑门禁：`just verify`（89 Vitest + 27 Rust + 10/10 harness）、`pnpm --filter @lyo/app build`、`cargo build -p lyo-app`、`check-specs --verify-ac F-008` 全绿。
  - 下一步：编写 Spec 009 并推进 `F-009`（Rust 唯一实现的 Markdown 导出/导入与 Typst 中文 PDF 导出）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-007
  - 完成 P1 收官里程碑 `F-007`（macOS Tauri v2 桌面端集成）：26 条 `tauri-specta` 强类型命令 + 2 条二进制原始字节 Loro IPC 通道（零漂移）、`TauriHostBridge`/`InMemoryHostBridge`、三栏知识库工作区、`Cmd+K` 中文检索、实时大纲与反链、历史版本块级 Diff 与前向恢复、回收站、`300ms` 防抖/失焦 flush、静态首屏缓存与 Koofr WebDAV 原子 `.tmp -> MOVE` 快照上传。
  - 结合实机截图审查并委派修复 7 项编辑器实时交互隐患：实时 Markdown 跨段/偏移/macOS 智能破折号/中文 IME 提交、段首 Backspace 合并与全选删除、多标题 Enter 拆分、`page_mention`/`math_inline` `toDOM` 内容洞、Slash/Mention 选区跟随与关闭、以及 `LoroSyncPlugin` 水合/远端导入零脏写。
  - 主控复跑门禁：`just verify`（82 Vitest + 26 Rust + 10/10 harness + Vite 237.54 kB / gzip 74.26 kB）、`cargo build -p lyo-app`、`check-specs --verify-ac F-007` 全绿。
  - 下一步：进入 P2，编写 Spec 008 并委派 `F-008`（100% 离线 Mermaid 与 PlantUML 渲染管线、DOMPurify 清洗与 SQLite SVG 缓存）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-006
  - 完成轻量富表格与剪贴板保真清洗器：全套合并/拆分/表头/语义底色表格命令与 `<LyoEditor>` 工具条集成；纯函数 `ClipboardNormalizer` 支持 `<style>` 类展开、CIELAB ΔE 语义色映射、`rowspan`/`colspan` 修复与 TSV 回退，落地 8 类脱敏黄金语料（100 行 Excel 清洗 16ms）；`just check` 补全全部 8 个 TS 工作区 `tsc --noEmit`。
  - 主控复跑门禁：`just verify`（41 Vitest + 21 Rust + 10/10 harness + Vite build）、`check-specs --verify-ac F-006` 全绿。
  - 下一步：编写 Spec 007 并推进 P1 收官特性 `F-007`（macOS Tauri v2 桌面端完整集成）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-005
  - 完成飞书级受约束块编辑器 `packages/editor`：全量单源 Schema `toDOM`/`parseDOM`、块级与行内 Markdown InputRules、数据驱动 24 组 `fixtures/editor/keymatrix.yaml` 按键确定性测试、拼音首字母斜杠菜单、`@`/`[[` 双链、块手柄、选区浮动工具栏与 Loro/IME 护栏；样式 100% 走 `--lyo-*` Token。
  - 首轮审查拦截缺少 `toDOM`、no-op 按键与空 UI 壳并打回返工；二轮复核补修 3 处 TS 导入/类型谓词细节。
  - 主控复跑门禁：`just verify`、`check-specs --verify-ac F-005`、`editor.test.ts` 全绿。
  - 下一步：编写 Spec 006 并推进 `F-006`（合并单元格表格 + Excel/WPS/飞书粘贴保真清洗器 + 全包 TS 类型门禁加固）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-004
  - 完成 `lyo-core` 生产检索与索引扩展：SQLite v3 trigram FTS5 迁移与 10,000 篇中文搜索（P95 21.218ms，标题 ×5 + 最近访问加权 + 窗口原文高亮）、双链/反链（`[[doc#heading|anchor]]` + `page_mention`）与 H1–H4 大纲提取、增量 AI 语义分块、SHA-256 CAS 附件库（原子写入 + 防穿越 + 篡改拦截）与 SVG 缓存 LRU（命中 0.012ms）；同步加固 `lefthook.yml` 与 `check-harness.mjs`。
  - 主控复跑门禁：`just verify`、`check-specs --verify-ac F-004`、`f004_ac` 全绿。
  - 下一步：编写 Spec 005 并推进 `F-005`（飞书级受约束 ProseMirror/Loro 块编辑器与按键/IME 矩阵）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-003
  - 完成 `lyo-core` 本地存储底座：SQLite WAL + `synchronous=FULL` + `v1.sqlite` 冻结迁移与 `pre_migration` 快照、`LoroTree` 页面树与多端并发收敛、高 `schema_version` 只读闸门、回收站离线编辑保留、版本历史保留策略与前向同步恢复、投影确定性重建、以及 `VACUUM INTO` + `zstd` + SHA-256 原子滚动快照。
  - 高风险审查拦截 4 项缺陷（投影更新抹除正文/哈希/访问时间、FTS5 重复行、全量日志膨胀、AC 边界测试缺口）并经返工彻底修复。
  - 主控复跑门禁：`just verify`、`check-specs --verify-ac F-003`、`storage_ac` 全绿。
  - 下一步：编写 Spec 004 并推进 `F-004`（中文 FTS5 搜索、双链反链、AI 分块与 CAS 附件库）。

- **2026-12-02** | 主控：Gemini 4 Neon | 执行：codex/icodeproxy/gpt-6.2-sol | Feature：F-002
  - 完成 P0.5 四项高风险技术验证 Spike 并锁定 ADR-0002 / 0007 / 0008 / 0009：Loro 表格 200/200 收敛（0.007ms P95）；Mermaid（281.9ms）与 PlantUML（144.6ms 冷 / 29.5ms 热）零外网纯离线渲染；Rust 内嵌 Typst 中文+合并表格+SVG+目录书签 PDF（894.5ms，防注入）；bundled SQLite FTS5 Trigram+jieba 退路方案 10,000 篇 100% 召回、8.043ms P95（零 unsafe）。
  - 主控复跑门禁：`just verify`（17/17 Vitest + Rust nextest + 10/10 harness + clippy + cargo-deny + tsc + Vite build）、`check-specs --verify-ac F-002` 全绿。
  - 下一步：进入 P1，同步编写 Spec 003 与 Spec 005，利用独立 worktree 并行委派 `F-003`（`lyo-core` 本地存储与页面树）与 `F-005`（飞书级块编辑器）。
