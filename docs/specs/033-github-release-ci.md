# Spec 033: GitHub Actions 云端自动构建发布

- **Feature**: `F-033`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 进行中
- **依赖**: 无（与 F-032 并行，文件不重叠）

## 1. 背景

用户 2026-12-04 要求：代码推送到 GitHub（`lzskyline/Lyo`）后，由云端自动编译并发布 Release。

目前只有本地 `just release mac`（`scripts/release-mac.mjs`）。它会：

- 构建前端；
- 构建 `lyo-app` 与 `lyo-sync-server` 的 release 版本；
- 手工组装 `dist/mac/Lyo.app`，进行 ad-hoc 签名。

现状有两个问题：

- 版本号硬编码为 `0.1.0`；
- 仓库没有 `.github/workflows`。

## 2. 非目标

- 不做 Apple Developer ID 签名和公证（没有证书）。Release 说明中写明 Gatekeeper 的放行方式。
- 不做 Windows、Android 产物，也不做 Intel mac 与 universal 包（记入 backlog）。
- 不接入 Tauri updater 签名，`updates-latest.json` 保持现有格式。

## 3. 设计

### 3.1 工作流 `.github/workflows/release.yml`

**触发条件**：

- push 到 `main`；
- push 匹配 `v*` 的 tag；
- `workflow_dispatch`。

**并发控制**：同一 ref 只保留最新一次运行，`main` 上的旧运行自动取消。

**权限**：默认 `contents: read`，只有 publish job 拥有 `contents: write`。

**Job 1 `verify`**（`macos-latest`，即 arm64）：

- 安装 Node（版本与本地一致，写在 `.node-version` 或 workflow 中）；
- 用 `pnpm/action-setup` 安装 pnpm，版本取自 `package.json` 的 `packageManager`；
- 安装 Rust stable 与 `just`；
- 配置缓存：`Swatinem/rust-cache` 与 pnpm store；
- 执行 `pnpm install --frozen-lockfile` 与 `just verify`；
- 若 `just doctor` 等检查依赖本地 git hooks，需在 CI 中通过明确的环境变量（如 `CI=true`）跳过 hooks 检查，**不得删减其他门禁**。

**Job 2 `build-mac`**（needs: verify，`macos-latest`）：

- 执行 `just release mac`；
- 用 `ditto -c -k --keepParent` 将 `Lyo.app` 打包为 `Lyo-<ver>-mac-arm64.zip`；
- 将 `lyo-sync-server` 打包为 `lyo-sync-server-<ver>-mac-arm64.tar.gz`；
- 产物上传为 workflow artifact。

**Job 3 `build-server-linux`**（needs: verify，`ubuntu-latest`）：

- 执行 `cargo build --release -p lyo-sync-server`；
- 打包为 `lyo-sync-server-<ver>-linux-x86_64.tar.gz`；
- 如果 Linux 构建需要系统依赖，在 workflow 中安装。只构建服务端，不构建桌面 app。

**Job 4 `publish`**（needs: build-mac、build-server-linux）：

- 汇总全部产物，生成 `SHA256SUMS.txt`。
- **tag `vX.Y.Z`**：
  - 校验 tag 与仓库版本号一致，不一致则失败；
  - 创建正式 Release，标题为 `Lyo vX.Y.Z`；
  - 正文包含提交区间与安装说明：首次打开需右键「打开」或执行 `xattr -dr com.apple.quarantine /Applications/Lyo.app`。
- **push `main`**：
  - 更新滚动预发布 `main-latest`：删除旧 Release 和 tag 后，指向当前提交重新创建，标记为 prerelease；
  - 正文写明提交 SHA 与时间。
- 使用 `gh` CLI（runner 自带）和 `GITHUB_TOKEN`，不引入额外 secret。

**通用要求**：第三方 action 至少固定到主版本；能固定 SHA 更好。

### 3.2 版本号单一来源

- `scripts/release-mac.mjs` 不再硬编码 `0.1.0`。
- 版本号改为从 `apps/lyo-app/src-tauri/tauri.conf.json`（或 workspace `Cargo.toml`）读取，并写入 `Info.plist` 与 `updates-latest.json`。
- 其余行为不变，本地 `just release mac` 结果应与原来一致。

### 3.3 文档

README 新增「下载与发布」一节，说明以下内容：

- Release 页面地址；
- `main-latest` 与正式版的区别；
- Gatekeeper 放行方式；
- 如何发布新版本：改版本号、打 tag、push。

## 4. 文件边界

- `.github/workflows/release.yml`（新增）
- `.node-version`（如需新增）
- `scripts/release-mac.mjs`
- `justfile`（仅在需要时调整）
- `scripts/harness/doctor.mjs`（仅加 CI 下跳过 hooks 检查）
- `README.md`
- 本 spec 第 6 节

## 5. 验收标准

- **AC-033-01**：`.github/workflows/release.yml` 满足 §3.1 的触发、并发、权限、job 依赖与产物命名。
  - 本地 `actionlint` 零告警（可用 `go install github.com/rhysd/actionlint/cmd/actionlint@latest` 安装）。
- **AC-033-02**：`release-mac.mjs` 从单一来源读取版本号。
  - 本地 `just release mac` 成功。
  - `Info.plist` 与 `updates-latest.json` 中的版本等于配置版本。
  - `codesign --verify` 通过。
- **AC-033-03**：CI 环境的门禁不打折扣。
  - 在模拟 CI 环境（`CI=true`，无本地 hooks）下，`just verify` 能完整运行并通过。
  - 跳过逻辑只影响 hooks 检查。
- **AC-033-04**：本地模拟 publish 的打包步骤，产物命名与 `SHA256SUMS.txt` 正确。
  - 可抽成脚本，或在第 6 节记录等效命令的输出。
- **AC-033-05**：README 新增发布说明。
  - `just check` 与 `node scripts/harness/check-specs.mjs --verify-ac F-033` 通过。
  - 云端首次实际运行由主控在推送后核验，结果记录到第 6 节。

## 6. 实施记录（实施者填写）
