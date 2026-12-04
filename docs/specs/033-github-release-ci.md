# Spec 033: GitHub Actions 云端自动构建发布

- **Feature**: `F-033`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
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

GPT-6.2 Sol 已实施全部改动。它在最后一次全量复跑时因 iCodeProxy 余额不足中断，之后由主控 Opus 5.5 审查 diff 并亲自复跑门禁验收。

- **AC-033-01**：`.github/workflows/release.yml` 包含四个 job：verify → build-mac / build-server-linux → publish。
  - 默认权限为 `contents: read`，只有 publish 拥有 `contents: write`。
  - 按 `release-${{ github.ref }}` 分组，新运行取消同 ref 的旧运行。
  - `actionlint -shellcheck shellcheck` 零告警，结果见 `/tmp/lyo-f033-actionlint.log`。
- **AC-033-02**：`release-mac.mjs` 从 `apps/lyo-app/src-tauri/tauri.conf.json` 读取版本号，并校验为 X.Y.Z 格式。
  - `just release mac` 成功，日志见 `/tmp/lyo-f033-release-mac.log`。
  - `Info.plist` 的 `CFBundleShortVersionString` 与 `updates-latest.json` 的版本都是 0.1.0。
  - `codesign --verify --deep` 通过。
- **AC-033-03**：`doctor.mjs` 只在 `CI=true` 时跳过 git hooks 检查，工具检查与 AGENTS 软链检查保持不变，由 `tests/release-ci.test.ts` 覆盖。
  - 主控用 `CI=true VITEST_MAX_FORKS=2 NEXTEST_TEST_THREADS=2 LYO_VITEST_TEST_TIMEOUT_MS=30000` 运行 doctor 与 `just verify`，全部通过：Vitest 8 个文件、Rust 80 项、fuzz 5 项及 Vite 构建，日志见 `/tmp/lyo-f033-main-verify.log`。
  - CI 降低并发的原因是缓解 B-8 计时抖动，没有跳过任何测试。
- **AC-033-04**：用 mock gh 模拟 publish 的 6 个场景，全部通过：正式 tag、版本号不一致时失败、首次 main、滚动替换、孤儿 tag、已被取代的 main 提交跳过发布。
  - 产物名为 `Lyo-<ver>-mac-arm64.zip`、`lyo-sync-server-<ver>-mac-arm64.tar.gz`、`lyo-sync-server-<ver>-linux-x86_64.tar.gz`，另有 `SHA256SUMS.txt`。
  - 日志见 `/tmp/lyo-f033-publish.log`。
- **AC-033-05**：README 新增「下载与发布」一节；`just check` 与 `--verify-ac F-033` 通过。
  - 云端首次运行需推送后核验。风险点：
    - `macos-latest` 上 brew 安装的工具版本；
    - CI 环境下的 B-8 计时抖动；
    - GitHub 仓库需允许 Actions 拥有写权限。

### 6.1 首跑跟进（B-8）

云端首跑在 `macos-latest` arm64 runner 的 `verify` job 失败。100 行 Excel 粘贴清洗实测 130.59 ms，超过 50 ms 的本地预算。其余 245 项 Vitest 通过，`just verify` 在执行 Rust 测试前退出。首跑也提示 `pnpm/action-setup@v4` 使用的 Node 20 已弃用。 [GitHub Actions 首跑 #47318309485](https://github.com/lzskyline/Lyo/actions/runs/47318309485)

TypeScript 和 Rust 的全部 9 条性能预算断言统一乘以 `LYO_PERF_BUDGET_SCALE`。默认系数为 1，设置值必须是大于或等于 1 的有限数，非法值直接报错。`verify` job 设为 4 倍，Excel 粘贴预算为 200 ms，覆盖首跑实测 130.59 ms。两个使用 pnpm 的 job 都升级至 `pnpm/action-setup@v6`，由 Node 24 运行，pnpm 版本仍从 `package.json` 读取。 [官方发布记录](https://github.com/pnpm/action-setup/releases/tag/v6.1.1) · [Action 定义](https://github.com/pnpm/action-setup/blob/v6/action.yml)

- `actionlint -shellcheck shellcheck` 零告警，`just check` 和 `node scripts/harness/check-specs.mjs --verify-ac F-033` 通过。日志为 `/tmp/lyo-b8-actionlint.log`、`/tmp/lyo-b8-check.log` 和 `/tmp/lyo-b8-spec-check.log`。
- 默认系数的 `just verify` 和 `LYO_PERF_BUDGET_SCALE=4 CI=true just verify` 均通过，各运行 259 项 Vitest、81 项 Rust 测试、5 项同步 Fuzz、10 项 harness 检查和 Vite 构建。日志为 `/tmp/lyo-b8-verify-default.log` 和 `/tmp/lyo-b8-verify-ci.log`。
- 设置系数为 `0.01` 后，Excel 粘贴和万页搜索的定向测试均按预期报配置错误。TypeScript 单元测试还验证系数 4 将 50 ms 的预算扩大至 200 ms。日志为 `/tmp/lyo-b8-invalid-ts.log` 和 `/tmp/lyo-b8-invalid-rust.log`。
- 修复后的 GitHub Actions 实际运行待推送后核验。
