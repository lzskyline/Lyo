# Lyo

一款像飞书一样好看好写、像原生应用一样秒开离线可用、数据在自己手里且不会丢的个人知识库。

Lyo 是 local-first 的个人笔记应用：Tauri v2 外壳 + Rust 内核 `lyo-core` + ProseMirror / Loro CRDT 编辑器。本期交付 macOS 客户端与极简 CLI 同步服务端，架构保持 Windows / Android 兼容。

> 当前版本：`0.1.0`（首个版本）。

## 特性

- **块编辑器**：飞书式交互；Markdown 语法只用来唤出块，不提供源码模式。
  - 支持的块：标题、列表、待办、引用、提示框、折叠块、代码块（语法高亮、自动换行）、表格、图片与附件。
  - 支持 Mermaid / PlantUML 图表，全部离线渲染。
- **固定美学**：所有样式来自设计 token，用户无法把版面弄乱。
- **Local-first**：SQLite（WAL）+ 每个文档一个 LoroDoc，任何时候都能离线读、写、搜。
- **中文全文搜索**：FTS5 + 自定义中文分词。另有双向链接、`@` 页面提及、页面树、回收站与版本历史。
- **双通道同步**：
  - VPS 主通道（WebSocket，秒级）；
  - Koofr WebDAV 追加日志降级通道（分钟级）；
  - 批量删除防护。
- **导入导出**：
  - Markdown 导入导出（Koofr 上始终有一份可直接打开的镜像）；
  - 用 Rust 内嵌 Typst 导出 PDF；
  - wolai 迁移。
- **备份**：服务端 restic 加密备份 + rclone 镜像，附每周恢复演练脚本。

## 下载与发布

在 [GitHub Releases](https://github.com/lzskyline/Lyo/releases) 下载 Apple Silicon 版 Lyo、macOS ARM64 和 Linux x86_64 同步服务端，以及校验文件 `SHA256SUMS.txt`。`vX.Y.Z` 是正式版，`main-latest` 是 `main` 通过 CI 后更新的滚动预发布。

解压 `Lyo-<版本>-mac-arm64.zip`，将 `Lyo.app` 移到「应用程序」。应用采用 ad-hoc 签名。首次打开若被 Gatekeeper 拦截，可右键选择「打开」，或在终端运行以下命令后再次打开应用。

```sh
xattr -dr com.apple.quarantine /Applications/Lyo.app
```

发布正式版时，修改 `apps/lyo-app/src-tauri/tauri.conf.json` 的 `version`，提交并推送到 `main`，然后为该提交创建并推送同版本 tag。若同步发布 Rust crate 版本，同时更新 `Cargo.toml` 的 `[workspace.package].version` 和 `Cargo.lock`。

```sh
git push origin main
git tag -a v0.2.0 -m 'Lyo v0.2.0'
git push origin v0.2.0
```

## 仓库结构

```
apps/lyo-app/          Tauri v2 macOS 客户端（前端入口 + src-tauri 命令层）
crates/
  lyo-core/            存储、页面树、搜索、导入导出、同步内核（Rust）
  lyo-sync-server/     极简同步服务端 + CLI（账号、设备、备份镜像）
  lyo-sync-proto/      同步协议类型
  lyo-sim/             同步模拟与模糊测试
packages/
  editor/              ProseMirror + Loro 编辑器
  ui/                  应用外壳与页面 UI
  diagrams/            Mermaid / PlantUML 离线渲染（隔离加载）
  doc-schema/          文档 Schema 单一来源（生成 TS / Rust）
  design-tokens/       设计 token（生成 CSS 变量与常量）
  bindings/            specta 生成的 IPC 类型
  host-bridge/         前端到宿主（Tauri / mock）的桥接
deploy/                服务端 Docker / Caddy 部署与备份脚本
docs/                  PRD、架构、ADR、spec、playbook、进度记录
scripts/               工程门禁（harness）与发布脚本
tests/                 前端测试、夹具与 harness 反例
vendor/                打过补丁的 tauri-specta-macros
```

## 开发环境

需要 macOS（Xcode Command Line Tools），以及：

- Rust stable、`cargo-nextest`、`cargo-deny`
- Node.js 与 `pnpm`（版本见 `package.json` 的 `packageManager`）
- [`just`](https://github.com/casey/just)、[`lefthook`](https://github.com/evilmartians/lefthook)
- 备份相关测试另需 `restic`、`rclone`

```sh
pnpm install
lefthook install
just doctor        # 检查工具链与 git hooks
```

## 常用命令

| 命令 | 说明 |
|---|---|
| `just check` | 生成物一致性、架构 / token / 离线 / 依赖等规则检查、Biome、tsc、rustfmt、clippy |
| `just test` | Vitest + cargo nextest + 同步模糊测试 |
| `just verify` | 完成门禁：check + harness 反例 + test + 前端生产构建 |
| `just nightly` | 深度检查：长时间模糊测试与灾备恢复演练 |
| `just release mac` | 构建 macOS 应用（输出到 `dist/mac/Lyo.app`）与同步服务端二进制 |
| `just gen-bindings` | 由 Rust specta 重新生成 `packages/bindings` |
| `just status` | 查看路线图中的下一个任务 |

Vite 开发服务器暂不支持 Loro WASM 导入。本地预览请用 `pnpm --filter @lyo/app build` 后再 `vite preview`，或直接 `just release mac`。

## 同步服务端

部署、账号注册、设备配对与备份见 [`deploy/README.md`](deploy/README.md)。

## 文档

- [产品需求（PRD）](docs/prd/PRD.md)
- [系统架构](docs/arch/ARCHITECTURE.md)
- [工程 Harness](docs/lyo-engineering-harness.md)
- [架构决策记录（ADR）](docs/adr/)
- [功能 spec](docs/specs/) 与 [路线图](docs/roadmap/features.json)
- [变更记录](docs/release/CHANGELOG.md)

## 开发约定

本仓库由 AI Agent 协作开发，统一入口为 [`AGENTS.md`](AGENTS.md)（`CLAUDE.md`、`GEMINI.md`、`.github/copilot-instructions.md` 均为指向它的软链）。核心红线：

- 零丢数；
- Schema 只做加法演进；
- 样式只引用设计 token；
- 除同步域名外不发任何网络请求；
- IPC 类型与序列化只在 Rust 单一来源。
