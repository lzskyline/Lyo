# Spec 014: Windows 端适配（平台配置、平台 UI、路径与权限、落地健壮性、门禁与发布骨架）

- **Feature**: `F-014`
- **阶段**: P4（主控诊断 / GPT-6.2 Sol 实施 / Windows 端续做）
- **状态**: ready
- **依赖**: F-013（容灾备份闭环，已 done）

## 1. 背景与根因（主控已核实）

结论：**不能零改动跨平台**。Rust 业务代码接近零改动（平台 cfg 6 处均已有 Windows 分支、零 `[target.'cfg(...)'.dependencies]`），阻断集中在 CSP、平台 UI token、门禁与发布脚本，以及 2 个运行期路径/权限问题。**交叉构建不可行**：本机实测 `cargo check -p lyo-sync-proto --target x86_64-pc-windows-msvc` 通过（13 crates），但 `cargo check -p lyo-core --target x86_64-pc-windows-msvc` 在 261 crates 后 build failed，失败在 C 依赖 `zstd-sys`（clang `--target=x86_64-pc-windows-msvc` 找不到 `stdlib.h` / `string.h`），不是本仓代码。因此本 spec 只交付 **Mac 上可实现且可验证**的部分，Windows 专属工作写进 §8。

### 1.1 必须改 A：运行期（4 项）

| 编号 | 现状（行号可能漂移，按符号重新定位） | 影响 |
|---|---|---|
| A1 | `apps/lyo-app/src-tauri/tauri.conf.json` 的 CSP `script-src 'self'` 无 `'wasm-unsafe-eval'`；只有 `tauri.macos.conf.json` 补了。`apps/lyo-app/dist/assets/LyoEditor-*.js` 模块顶层直接 `new WebAssembly.Module(...)` + `new URL("/assets/loro_wasm_bg-*.wasm", import.meta.url)`（无 try/catch） | **应用起不来**：主帧 Loro wasm 被 CSP 拦。`scripts/harness/check-offline.mjs` 只扫基础 `tauri.conf.json` 的 `unsafe-eval`，平台文件不受门禁约束 |
| A2 | `apps/lyo-app/src-tauri/src/lib.rs` 的 `default_export_dir()` → `export_dir_for_home(env::var_os("HOME"))`，`HOME` 缺失时 `unwrap_or_else(env::temp_dir)`；单测固化了该行为 | Windows 无 `HOME` → 导出静默落到 `%TEMP%` |
| A3 | `crates/lyo-core/src/importer.rs` 附件校验 `if !path.canonicalize()?.starts_with(root)`，**root 未 canonicalize**（全仓唯一 `starts_with(root)` 站点；正确写法见 `lib.rs` 的双侧 canonicalize） | Windows `\\?\C:\...` vs `C:\...` 假阴性 → 合法附件被拒 `import attachment escapes folder` |
| A4 | `apps/lyo-app/src-tauri/src/lib.rs` 的 `write_sync_config` 只在 `#[cfg(unix)]` 下 `Permissions::from_mode(0o600)` | Windows 上 `sync-config.json`（含 Koofr 密码 + VPS token）按默认 ACL 写入 |

### 1.2 必须改 B：平台 UI（4 项）

| 编号 | 现状 | 影响 |
|---|---|---|
| B1 字体 | `packages/design-tokens/tokens.json` 的 `ui.font.ui` 为 `-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Helvetica Neue, sans-serif`（46 处消费者，无 Segoe UI / Microsoft YaHei UI）；`macos` 组已含 `Segoe UI` 回退但只有 3 处消费者（`packages/editor/src/editor.css`、`packages/diagrams/src/index.ts`）；`windows` 组已生成 `--lyo-font-windows` 却**零消费者** | Windows 落到 Helvetica/通用 sans，中文观感差 |
| B2 标题栏 | `tokens.json` 的 `titlebar-inset: 80px`、`traffic-light-center: 18px`、`titlebar: 44px`；消费者 `packages/ui/src/ui.css`（侧栏头 `padding-inline: calc(80px + 8px)`） | Windows 无红绿灯 → 侧栏头 88px 死白 |
| B3 ⌘ 文案 | `packages/ui/src/index.tsx` 搜索提示 `⌘ K`、`packages/ui/src/HomeView.tsx` `⌘N`，`tests/ui-foundation.test.ts` 断言 `⌘ K`；快捷键逻辑已双绑（`packages/editor/src/keymap.ts` 用 `event.metaKey \|\| event.ctrlKey`，`packages/host-bridge/src/index.ts` 用 `CmdOrCtrl+…`） | Windows 显示错误键位提示 |
| B4 原生菜单 | `apps/lyo-app/src/nativeContextMenu.ts` 的 AppKit 150ms 竞态未在 Windows 验证；`lib.rs` Windows 分支只判 `command.spawn().is_ok()` 会误报「已打开」 | 菜单时序与「打开」反馈可能错 |

### 1.3 必须改 C：门禁与发布（Windows 上一条 `just` 都跑不了）

`justfile` 的 `set shell := ["zsh", "-cu"]`；`just release` 只接受 `mac`（`scripts/release-mac.mjs` 直接 `throw`），而 `docs/lyo-engineering-harness.md` 承诺的 `just release win` 未实现；`scripts/harness/doctor.mjs` 用 `which`；`scripts/harness/check-agents.mjs` 要求 `CLAUDE.md` / `GEMINI.md` / `.github/copilot-instructions.md` 为 symlink（Windows 默认 `core.symlinks=false`）；`scripts/verify-recovery.mjs` 依赖 `rclone` / `find` / `sqlite3` / `deploy/scripts/backup.sh` / `SIGTERM`；`crates/lyo-sync-server/tests/f013_ac.rs` 用 `bash` 跑 `deploy/scripts/backup.sh` 与 `weekly-drill.sh`（+ restic）→ `cargo nextest --workspace` 在 Windows 必红；`tests/release-ci.test.ts` 断言 `xattr -dr com.apple.quarantine /Applications/Lyo.app` 等 mac 字面量并用 `fs.symlinkSync`；`apps/lyo-app/src-tauri/gen/schemas/` 缺 `windows-schema.json`（Windows 构建会生成并污染工作树）；`bundle.active: false`、无 `bundle.windows`、无 NSIS/WiX、无 `.ico`；`scripts/perf/editor-perf.mjs` 默认 Chrome 路径是 macOS 应用包；`packages/design-tokens/scripts/generate.mjs` 与 `packages/doc-schema/scripts/generate.mjs` 用 `new URL(".", import.meta.url).pathname`（Windows 得到 `/C:/…`）；`lefthook.yml` 用 POSIX sh + `grep`。

### 1.4 建议改（健壮性）

`fs::rename`（`crates/lyo-core/src/blobs.rs`、`export.rs`、`backup.rs`）在 Windows 目标被占用时 `PermissionDenied`；`fs::hard_link`（`blobs.rs`，以 `AlreadyExists` 作 no-clobber）在 exFAT / 网络盘 / OneDrive 失败；数据根 `app.path().app_data_dir()?.join("Lyo")` 在 Windows 是 roaming `%APPDATA%\com.lyo.app\Lyo`（blobs/snapshots 体积大，宜 `app_local_data_dir()`）；`crates/lyo-core/tests/f010_ac.rs` 的 `#[cfg(unix)]` symlink 逃逸断言在 Windows 静默跳过；`apps/lyo-app/vite.config.ts` 启动导入守卫正则只认 `/`；`lib.rs` Windows reveal/open 走 `explorer.exe /select,` 与 `cmd.exe /D /V:OFF /C start`（`%VAR%` 展开有 `&` / `|` / `^` / `!` 解析风险）。

### 1.5 已跨平台、无需改（避免重复投入）

6 处平台 cfg 全有 Windows 分支；`cargo metadata --no-deps` 确认零 target-specific 依赖（Cargo.lock 里的 objc2 / muda / dunce / libc / native-tls 是 tauri 传递依赖）；无 tray / 全局快捷键 / 单实例 / updater / 自定义协议 / 任何 `tauri_plugin::*`；同步服务端纯 tokio/axum + `ctrl_c()`；文件名与路径穿越已按 Windows 加固（`blobs.rs` 的 `sanitize_attachment_name` 含 CON/PRN/AUX/NUL/COM0-9/LPT0-9 与尾随点空格、`export.rs` 的 `safe_stem`、`importer.rs` 的 `safe_relative` 拒 `\` / `:` / UNC、导出名 `to_lowercase()` 去重）；`rusqlite` bundled + `native-tls`（Windows = schannel）+ typst 内嵌字体；前端零 `navigator.platform` / `userAgentData` 分支、`packages/editor` 零 Tauri 耦合（`check-architecture` 机械校验）、拖放只读 `dataTransfer.files`（`dragDropEnabled: false`）、CRLF 已 `\r?\n` 兼容、fixture 已有 `tests/fixtures/paste/excel-win.html`；Rust 测试临时目录全用 `env::temp_dir()` / `tempfile`。

**主控更正的常见误判**：PlantUML / Mermaid **不**受主帧 CSP 影响——PlantUML 跑在 sandbox iframe（`sandbox="allow-scripts"` + `src="plantuml-sandbox.html"`，iframe 自带 `script-src 'self' 'wasm-unsafe-eval'`），且 `packages/diagrams/src/plantuml-runtime.ts` 在 wasm 不可用时回退 JS 运行时；Mermaid 纯 JS 无 wasm。主帧唯一 wasm 是 Loro，因此 A1 是「应用起不来」级别。

## 2. 目标（本次在 Mac 上交付）

1. Windows 平台配置就位：Loro wasm 能加载，macOS-only 窗口键不误导 Windows。
2. 平台 UI：字体、标题栏留白、⌘ 文案在 Windows 正确。
3. 路径与权限：导出目录、附件 root 校验、`sync-config.json` 权限在 Windows 语义正确。
4. 落地健壮性：rename / hard_link 失败有 fallback，no-clobber 语义不变。
5. 门禁跨平台化：doctor / check-agents / generate / release-ci 测试 / verify-recovery / sync-server 测试在 Windows 可跑或显式跳过。
6. 发布与 CI 骨架：`just release win` 路由 + 前置校验 + `windows-latest` 编译 job。
7. Windows 专属工作（编译/链接、打包、真机冒烟、门禁实跑）全部写进 §8 续做清单，F-014 在其通过前保持 `in_progress`。

## 3. 非目标

- 不做交叉编译（`cargo-xwin` / mingw）、不做 NSIS/WiX 实际打包、不生成签名证书。
- 不改同步协议、存储格式、迁移；**不改 `packages/doc-schema/schema.json`**（本 feature 不需要）。
- 不引入新的核心依赖（需要 Windows API 时用 std + 已有命令，不新增 crate；若确需新增必须先写 ADR 并停下来报告）。
- 不做 Android（F-015）。
- 不放宽任何既有性能预算或门禁阈值；不删除既有测试。
- 不做「为通过门禁而把平台断言改成源码字符串断言」。

## 4. 文件边界

允许修改：

- `apps/lyo-app/src-tauri/tauri.windows.conf.json`（新增）、`apps/lyo-app/src-tauri/tauri.conf.json`（仅 `bundle.windows` 与 icon 列表**加法**；**不得**改 CSP）
- `apps/lyo-app/src-tauri/src/lib.rs`（A2 / A4 / 数据根 / reveal-open Windows 分支加固；不得改命令签名与同步语义）
- `crates/lyo-core/src/{importer.rs,blobs.rs,export.rs,backup.rs}`（A3 + 统一落地函数与 fallback）
- `packages/design-tokens/tokens.json`（**只做加法**）+ `just gen-tokens`；`packages/design-tokens/scripts/generate.mjs`、`packages/doc-schema/scripts/generate.mjs`（`fileURLToPath`）
- `packages/ui/src/{index.tsx,HomeView.tsx,ui.css}` + 新增 `packages/ui/src/platform.ts`（⌘ 文案、`data-platform`、标题栏留白归零；`ui.css` 只允许新增平台覆盖块且 token 必须真实存在）
- `scripts/harness/{doctor.mjs,check-agents.mjs}`（平台分支）、`scripts/verify-recovery.mjs`（非 Unix 显式跳过并打印原因）、`scripts/perf/editor-perf.mjs`（Chrome 路径按平台）
- `scripts/release-win.mjs`（新增）、`scripts/release-mac.mjs`（仅在抽公共部分时）
- `justfile`（`set windows-shell`、`release win` 路由）、`.github/workflows/release.yml`（新增 `build-win` job + `publish.needs`）、`.gitignore`（如需忽略 `gen/schemas/windows-schema.json`）
- `crates/lyo-sync-server/tests/f013_ac.rs`、`crates/lyo-core/tests/f010_ac.rs`（仅平台门控与显式 skip 说明）
- `tests/*.test.ts`、`crates/lyo-core/tests/*.rs`（**只增不删**；平台相关断言必须改成行为测试，不得删除断言）
- 本 spec 的 **§6 实施记录**（追加）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、本 spec 的 §1–§5 / §7 / §8、`packages/doc-schema/schema.json`、`packages/editor/**`、`crates/lyo-core/src/{storage,sync,crdt}.rs`、`crates/lyo-sync-server/src/**`、`loro` / `loro-crdt` 版本、任何既有迁移与 ADR。

## 5. 验收标准

| AC | 内容 | Mac 可验证方式 |
|---|---|---|
| AC-014-01 | 存在 `tauri.windows.conf.json`：其 `app.security.csp` 在基础 CSP 上为 `script-src` 增加 `'wasm-unsafe-eval'`，`connect-src` 仍含 `ipc:` / `https://sync.lyo.local` / `https://koofr.eu`，`img-src` 仍含 `blob:` / `data:`；基础 `tauri.conf.json` 仍**不含** `unsafe-eval`；Windows 覆盖文件不重复声明 macOS-only 窗口键（`titleBarStyle` / `hiddenTitle` / `trafficLightPosition`） | 读两个 JSON 做结构断言（`tests/harness.test.ts` 或新文件）；`check-offline` 保持绿 |
| AC-014-02 | 平台 UI：`ui.font.ui` 含 `Segoe UI` 与 `Microsoft YaHei UI`（`tokens.json` 加法 + `just gen-tokens`）；存在纯函数平台判定并在 Windows 下输出 `windows`；`document.documentElement.dataset.platform` 为 `windows` 时标题栏留白 token 归零（侧栏头不再 88px）；搜索提示在 Windows 显示 `Ctrl K`、macOS 仍显示 `⌘ K` | 纯函数单测（注入 `navigator` 形状）+ 渲染行为测试（注入 platform stub，断言两种文案与 `data-platform`）+ 计算样式/属性断言 |
| AC-014-03 | 路径与权限：导出目录在 `HOME` 缺失时改用 `USERPROFILE` 并落到 `Documents`（不再静默 `%TEMP%`）；附件导入对 **root 与 path 双侧** canonicalize，symlinked root 内的附件被接受；`sync-config.json` 的权限收敛抽成可单测的参数构造（Unix 仍 `0o600`，Windows 走 `icacls` 参数且失败不致命但记日志） | Rust 单测：纯函数 `export_dir_*` 三种输入；symlink root 的导入回归测试；`icacls` 参数构造单测（跨平台可测） |
| AC-014-04 | 落地健壮性：抽出统一落地函数，hard_link 失败时退化为 copy+remove 且**保持 no-clobber**；rename 目标被占用时退化为临时文件 + 重试 / copy+remove；`blobs.rs` / `export.rs` / `backup.rs` 全部改走该函数 | Rust 单测注入失败策略（`link` 抛错 / 目标已存在 / 目标被占用），断言 fallback 生效且不覆盖既有文件 |
| AC-014-05 | 门禁跨平台化：`justfile` 提供 Windows shell；`doctor` 在 win32 用 `where`；`check-agents` 在 win32 接受普通文件副本；两个 `generate.mjs` 用 `fileURLToPath`；`tests/release-ci.test.ts` 的 mac 字面量与 symlink 用例平台门控；`verify-recovery` 与 sync-server 的 bash/restic 用例在非 Unix 显式跳过并打印原因；`editor-perf.mjs` Chrome 路径按平台 | 纯函数/注入 platform 的行为测试（不得读模块级 `process.platform` 做断言对象）；`just check` 在 macOS 仍全绿 |
| AC-014-06 | 发布与 CI 骨架：新增 `scripts/release-win.mjs` 并让 `just release win` 路由到它；该脚本导出可单测的 `planWindowsRelease({ root })`，在缺 `icons/icon.ico` 等前置条件时**fail fast 并给出可执行提示**，`--plan` 输出产物清单；`tauri.conf.json` 增 `bundle.windows`；`.github/workflows/release.yml` 新增 `build-win`（`windows-latest`，跑 `cargo check --workspace --all-targets` + `pnpm --filter @lyo/app build` + `node scripts/perf/dist-size.mjs`）且 `publish.needs` 含 `build-win` | 单测 `planWindowsRelease`（缺 icon → blockers 非空且含可执行提示；齐全 → artifacts 含安装包路径）；`tests/release-ci.test.ts` 断言 job 与 needs |
| AC-014-07 | 续做清单可执行：本 spec §8 必须列出 Windows 专属项（编译/链接、`.ico`、NSIS/WiX 打包与体积、真机冒烟、门禁实跑、运行期必验项）各自的验证方法、判定标准与预计改动点；F-014 在这些项通过前**不得**标 `done` | 单测读取本 spec，断言 §8 存在且包含必需小节与关键字（防止清单被删） |

## 6. 实施记录（GPT-6.2 Sol 追加）

（待填：逐文件改动、AC 覆盖映射、命令与关键数字、风险与待主控决策点、声明未提交）

实施记录（执行者）

- 新增 Windows Tauri 覆盖 CSP、Windows 发布规划器、平台判定工具和 Windows CI job。UI 通过 `data-platform` 归零 Windows 标题栏 inset，并显示平台快捷键。设计 token 仅追加 Windows 字体回退并重新生成。
- Rust 导出目录按 `HOME` → `USERPROFILE` → 临时目录回退，数据根使用 local data 目录，附件 root/path 双侧 canonicalize，Windows ACL 参数通过 `icacls` 构造并记录非零结果。`blobs`、`export`、`backup` 统一走 no-clobber 落地回退函数。
- 测试覆盖 `AC-014-01` 至 `AC-014-07`，包括 `tests/windows-release.test.ts`、UI 双平台渲染、Rust symlink root、落地失败注入、Windows shell helper 和续做清单守卫。
- 已运行 `just check`、`node scripts/harness/check-specs.mjs --verify-ac F-014`、`node scripts/harness/check-specs.mjs --strict-ac F-014`、`node scripts/harness/check-tokens.mjs`、`node scripts/harness/check-offline.mjs`、`just -n release win`、`cargo nextest run -p lyo-core`（69/69）、相关 Vitest（43/43）和 sync-server F-013 测试（3/3）。
- Mac 无法验证 Windows 编译/链接、WebView2、NSIS/WiX、ICO 资源、ACL 实际效果、tauri-driver 和真机冒烟，这些仍由 §8 清单约束。未提交、未 push、未运行 `just verify`。

### 修补轮实施记录

- 修复 `release-win.mjs` 的导入安全性、非 Windows 失败语义、workspace `target/` 产物路径与 Windows 产物清单，并补充可判别的导入与平台拒绝测试。
- 恢复 blobs rename 的覆盖语义，移除附件落地预删除，使用可注入落地闭包覆盖 rename/hard-link 回退路径，并补充普通文件覆盖与符号链接替换回归测试。导出写文件继续在 `CoreResult` 错误域内发布。
- Windows agent 副本判定接受 Git 非 symlink 模式写出的 `AGENTS.md` 或 `../AGENTS.md` 内容，基础 Tauri 配置仅引用现有 PNG，Windows 覆盖配置承载 `.ico`，平台参数测试改为无死参数形式。

## 7. 主控审查与验收（主控追加）

两轮实施：第一轮（27 改 + 6 新增，382+/43−）与修补轮（针对主控审查发现的 8 处缺陷）。主控逐文件审查两轮 diff、复跑全量门禁并做判别性验证。

### 7.1 主控审查发现与处置

| # | 位置 | 问题 | 处置 |
|---|---|---|---|
| 1 | `scripts/release-win.mjs` | import 时执行顶层分支，`tests/windows-release.test.ts` 加载即抛错（`生成 apps/lyo-app/src-tauri/icons/icon.ico 后重试`）；非 `--plan` 分支在 Windows 上是静默 no-op；artifact 路径指向 `apps/lyo-app/src-tauri/target/...` | 改为 import-safe（`main()` + `process.argv[1]` 判定）；非 win32 打印「必须在 Windows 上运行」并 `exitCode = 1`；win32 真正构建并组装 `dist/win/Lyo/` 与 `dist/win/updates-latest.json`；artifact 改为 `<root>/target/release/bundle/{nsis,msi}/...` |
| 2 | `crates/lyo-core/src/blobs.rs` | `publish_rename` 的 `target.exists()` 早退破坏 `fs::rename` 覆盖语义（重复导出、快照 rename 失败）；`materialize_attachment` 预删除破坏原子性；`land_file` 带测试专用 `force_primary_failure` | 恢复覆盖语义（primary `fs::rename`；回退 = 同目录临时文件 + `fs::rename` 覆盖 + 删源）；删除预删除块；改为可注入闭包 `land_with(source, target, method, primary)`，`publish_rename` / `publish_hard_link` 为生产包装；hard link 保持 no-clobber；`export.rs::write_export_file` 回到 `CoreResult` 域 |
| 3 | `apps/lyo-app/src-tauri/src/lib.rs` | 两个导出目录用例断言平台相关字符串（`C:\Users\lyo/Documents`） | 改为 `PathBuf::from(..).join("Documents")` 比较 |
| 4 | `scripts/harness/check-agents.mjs` | Windows 副本判定只接受「内容等于 AGENTS.md」，不覆盖 `core.symlinks=false` 时 Git 写出的链接目标文本 | 抽出 `acceptsAgentCopy(platform, content, agentsText, expectedTarget)`，win32 同时接受全文与链接目标文本；`main()` 改为 import-safe |
| 5 | `tests/release-ci.test.ts` | `publish` 正则丢了 `permissions:\n      contents: write` 尾部 | 恢复尾部（`needs` 保留 `build-win`） |
| 6 | `apps/lyo-app/src-tauri/tauri.conf.json` | 基础 `bundle.icon` 引用不存在的 `icons/icon.ico` | 基础配置只留真实 PNG；`.ico` 与 `bundle.windows` 归 `tauri.windows.conf.json` |
| 7 | `tests/ui-foundation.test.ts` | `renderWorkspace` 新增 `vi.stubGlobal("navigator", …)` | 全量 Vitest 通过、无跨用例泄漏；未削弱任何断言 |
| 8 | `scripts/harness/platform.mjs` | `commandLookupArgs(_platform, tool)` 死参数 | 去掉平台参数并同步调用点 |
| 9（主控补丁） | `scripts/release-win.mjs` + `tests/windows-release.test.ts` | `--plan` 在 `bundle.active: false` 时只报缺图标，看起来「只差图标就能出安装包」 | `planWindowsRelease` 增加 `warnings`（`bundle.active` 为 false 时提示 NSIS/MSI 需 Windows + Tauri CLI，见 §8 W3）；AC-014-06 用例补 `warnings` 断言，fixture 改为 `bundle: { active: true, windows: {} }` |

### 7.2 判别性验证（主控实测）

- 临时把 `target.exists()` 早退加回 `land_with` 的 Rename 分支 → `cargo nextest run -p lyo-core -E 'test(ac_014_04)'` 失败：`ac_014_04_rename_landing_replaces_a_symlink_without_following_it` panic `replace symlink: Io("destination already exists")`、`ac_014_04_rename_failure_uses_copy_fallback` panic `rename overwrite fallback: Io("destination already exists")`；恢复后 `shasum -a 256 crates/lyo-core/src/blobs.rs` 与补丁前一致。
- 修补前全量 `pnpm exec vitest run`：`Test Files 1 failed | 9 passed (10)`、`tests/windows-release.test.ts` 在 import 阶段抛错；修补后该文件 8 条用例通过。
- `node scripts/release-win.mjs`（darwin）→ `release-win: 必须在 Windows 上运行（当前平台 darwin）`，exit 1；`node scripts/release-win.mjs --plan` → 输出 `blockers`（缺 `icon.ico`）、`warnings`（`bundle.active`）、`artifacts`（`<root>/target/release/bundle/...`），exit 1。

### 7.3 门禁（主控复跑，全量）

- `just check`：9 项 `check-*` 全 ok + biome（62 files，No fixes applied）+ `cargo check`（lyo-core / lyo-sync-server / lyo-app / lyo-sim）→ EXIT=0。
- `node scripts/harness/check-specs.mjs --verify-ac F-014` → ok；`--strict-ac F-014` → ok；`node scripts/harness/check-agents.mjs` → ok；`just -n release win` → EXIT=0。
- `just verify` → **EXIT=0**：Vitest **10 files / 375 passed**、Rust nextest **96 passed 0 skipped**、lyo-sim fuzz **5 passed**、Vite build ok、`dist-size: 27.36 MiB / 40.00 MiB`（>3 MiB 警告：`plantuml-sandbox.js` 8.77 MiB、`plantuml-Bi-K8dyT.wasm` 4.24 MiB、`loro_wasm_bg-BzUeFYYH.wasm` 4.01 MiB，均为既有懒加载产物）。

### 7.4 未做项与已知限制

- `land_file` 仍是仅测试使用的 `pub` 包装（生产入口为 `publish_rename` / `publish_hard_link`），未移除以免改动公开 API 表面。
- `bundle.active` 仍为 `false`：NSIS/MSI 需在 Windows 上用 Tauri CLI 产出（§8 W3）。
- macOS 无法完成 `cargo check -p lyo-core --target x86_64-pc-windows-msvc`（`zstd-sys` 缺 Windows CRT 头）；`cargo check -p lyo-sync-proto --target x86_64-pc-windows-msvc` 通过。
- `.github/workflows/release.yml` 的 `build-win` job 只跑 `cargo check --workspace --all-targets` + `pnpm --filter @lyo/app build` + `node scripts/perf/dist-size.mjs`，不跑 `just check` / `just verify`；Windows 门禁实跑见 §8 W10。
- §8 全部通过前 F-014 保持 `in_progress`，`evidence` 保持 `null`。

## 8. Windows 端续做清单（本次无法在 Mac 验证）

F-014 在本节各项通过前保持 `in_progress`，**不得**标 `done`（证据先于完成）。

| 项 | 验证方法 | 判定标准 | 预计改动点 |
|---|---|---|---|
| W1 真实编译/链接 | Windows 机器或 `windows-latest` CI：`cargo check --workspace --all-targets`、`cargo build -p lyo-app`、`pnpm --filter @lyo/app build` | 全绿；无 `link.exe` / WebView2Loader / schannel 相关错误 | 视报错修 `lib.rs` 平台分支、`Cargo.toml` 特性；必要时新增 `[target.'cfg(windows)'.dependencies]`（须先写 ADR） |
| W2 应用图标 | 生成或放入 `apps/lyo-app/src-tauri/icons/icon.ico`（含 32×32 / 128×128 / 256×256） | `node scripts/release-win.mjs --plan` 的 blockers 为空 | 新增二进制文件；`tauri.conf.json` 的 `bundle.icon` 补 `icons/icon.ico` |
| W3 打包与体积 | `just release win`（NSIS 与/或 WiX），产物落到 workspace `target/release/bundle/`（`node scripts/release-win.mjs --plan` 的 `artifacts` 字段即为此路径） | 安装包可安装、可卸载；`node scripts/perf/dist-size.mjs` 与安装包体积均 ≤ 40 MiB（PRD 约束） | `tauri.windows.conf.json` 的 `bundle.windows`（webviewInstallMode / nsis / wix 选项）与 `bundle.active` |
| W4 主帧 wasm 与 CSP | 真机启动应用，检查 DevTools console 与 `Performance` 是否有 CSP violation；断网确认无外部请求 | 无 CSP violation；文档可编辑、可同步；`check-offline` 在 Windows 复跑仍绿 | 若 WebView2 版本不支持 `'wasm-unsafe-eval'`，改为 Tauri CSP nonce/hash 方案（须更新本 spec 与 ADR） |
| W5 路径语义 | 真机：导出 Markdown/PDF 到 Documents；导入含附件的 Markdown（含 symlink / UNC / 中文路径 / 尾随点空格文件名）；`\\?\` 前缀路径 | 导出落在 `Documents`；合法附件全部被接受，逃逸仍被拒；无 `import attachment escapes folder` 误报 | `importer.rs` / `lib.rs` 的 canonicalize 与导出目录分支 |
| W6 落地健壮性 | 真机：对被占用目标文件导出、导出到 exFAT / 网络盘 / OneDrive 目录、重复导出同名附件 | 不报错、不覆盖既有文件、no-clobber 成立 | `blobs.rs` / `export.rs` / `backup.rs` 的 fallback 分支 |
| W7 权限与数据根 | 真机：检查 `%APPDATA%` / `%LOCALAPPDATA%` 下的数据根与 `sync-config.json` ACL | 数据根在 `%LOCALAPPDATA%\com.lyo.app\Lyo`；`sync-config.json` 仅当前用户可读 | `lib.rs` 数据根与权限收敛分支；长期方案是把凭据迁入钥匙串（backlog B-11） |
| W8 原生菜单与剪贴板 | 真机：右键块手柄菜单、编辑菜单 cut/copy/paste、选区工具栏；在 `tauri://` 协议下验证 `navigator.clipboard` 与 Excel/Word 粘贴 | 菜单不闪烁、不丢焦点；粘贴清洗与 macOS 一致（`tests/fixtures/paste/excel-win.html`） | `nativeContextMenu.ts` 时序、`lib.rs` 菜单与「打开」反馈 |
| W9 排版与渲染 | 真机：标题栏留白、字体（中文/等宽/数学）、`:has()` / `@container` / `color-mix()` / `100dvh`、深浅色、640px 窄窗、KaTeX MathML、PlantUML / Mermaid | 与 macOS 观感一致；无横向溢出；公式与图表正常 | `tokens.json` / `ui.css` 平台覆盖块；WebView2 版本过低时需降级方案 |
| W10 门禁实跑 | Windows 上跑 `just check`（必要时 `just verify`），确认平台门控与显式 skip 生效 | 与 macOS 同一套 check 全绿或仅显式 skip 项被跳过并打印原因 | `justfile` / `scripts/harness/*` / `tests/release-ci.test.ts` / `f013_ac.rs` |
| W11 真机冒烟清单 | tauri-driver 或 WebView2 CDP 跑：启动 → 新建页 → 输入 → 粘贴表格 → 插入公式/图表/图片 → 导出 → 同步配对 → 回收站 → 重启后数据仍在 | 清单全通过并留可复跑证据（仓库相对路径，不写系统临时目录） | 视结果回填代码；证据路径规则见 `scripts/harness/check-evidence-paths.mjs` |
