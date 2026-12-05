# Spec 047: 门禁与证据加固（token 存在性 / 性能采样 / AC 校验 / 性能与体积门禁）

- **Feature**: `F-047`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: 无（为避免与其它 feature 争用共享工作树，排在其后实施）

## 1. 背景与根因（主控已核实）

| 缺口 | 现状与证据 |
|---|---|
| token 存在性无门禁 | `scripts/harness/check-tokens.mjs` 只拦硬编码颜色 / 字号 / 行高 / 字体族，**不校验 `var(--lyo-*)` 是否真实存在**。F-045 第一轮在 `packages/editor/src/editor.css` 写了不存在的 `--lyo-surface-secondary`，成为死代码（视觉被更高优先级的旧规则掩盖），门禁全绿。`packages/design-tokens/src/generated/tokens.css` 只有 `--lyo-surface-{active,canvas,elevated,hover,selected,sidebar,subtle,sunken}`。 |
| 性能预算单次采样 | `tests/perf-budget.ts` 的 `perfBudget()` 只支持 `LYO_PERF_BUDGET_SCALE >= 1`；`tests/tables-clipboard.test.ts` 的「100 行 Excel 粘贴在性能预算内」用例用 `performance.now()` 做**单次墙钟采样**（预算 50ms）。全量并行门禁下已两次失败（51.84ms、53.87ms），单独重跑 3 次均通过。**不要求也不允许放宽预算**。 |
| AC 校验是子串匹配 | `scripts/harness/check-specs.mjs:41` 的 `--verify-ac` 对测试语料做**子串匹配**，分不清注释与真实测试：11 个 AC 仅靠注释通过，7 个 AC 只在注释里提到自己（自指）。 |
| 性能红线与体积无门禁 | 性能红线只在少数测试里硬编码（`crates/lyo-core/tests/f004_ac.rs`、`tests/spikes.test.ts`、`tests/perf-budget.ts`），编辑器输入 / 滚动基线（F-043：输入 8.15–8.47 ms/字符、滚动 max 18.7–20.3ms）**没有任何可复跑门禁**；安装包体积（PRD ≤40MB）未度量（`apps/lyo-app/src-tauri/tauri.conf.json` 的 `bundle.active: false`）。另有 68 个指向系统临时目录的证据路径，其中 23 个已不存在（spec 030/031/032 全灭）。 |

## 2. 目标

1. `check-tokens` 增加 **token 存在性校验**：CSS 中出现的每个 `var(--lyo-*)` 必须在 `packages/design-tokens/src/generated/tokens.css` 中有定义；并为该 guard 补 must-fail fixture。
2. 性能预算用例改为**多次采样取中位数**（默认 3 次），预算值保持不变；保留单次采样的快速模式。
3. `check-specs` 增加**结构化 AC 校验模式**：区分「AC id 出现在真实测试用例名 / Rust 测试函数名」与「只出现在注释里」，并输出清单；默认不阻塞 `just check`。
4. 增加**可复跑的性能与体积门禁**：编辑器输入 / 滚动基线做成脚本化 perf 场景（只在 `just nightly` 跑，不进 `just verify`），构建产物体积做阈值检查；证据路径改为仓库相对路径并校验存在性。

## 3. 非目标

- 不改任何产品行为、不改编辑器 / Rust / UI 代码。
- **不放宽任何既有性能预算数值**（只改采样方式）。
- 不把需要浏览器的 perf 场景塞进 `just check` / `just verify`。
- 不重写既有 spec 的 AC 定义、不改 `features.json` 的历史 evidence（证据路径修订由主控单独提交）。

## 4. 文件边界

允许修改：

- `scripts/harness/check-tokens.mjs`、`scripts/harness/check-specs.mjs`、`scripts/harness/*.mjs`（仅新增 guard / 新增模式）
- `tests/harness.test.ts`（只增不删）、`tests/perf-budget.ts`、`tests/tables-clipboard.test.ts`（**仅**采样方式，预算值与断言语义不变）
- `justfile`（仅新增 recipe 或调整 `nightly`）
- 新增 `scripts/perf/**`（浏览器 perf 场景与体积检查脚本）
- `docs/specs/047-harness-hardening.md` §6

禁止修改：`packages/**`、`crates/**`、`apps/**`（只读引用）、其它 spec、`docs/roadmap/features.json`、`docs/PROGRESS.md`、既有 guard 的判定语义（只允许加严或新增模式）。

## 5. 验收标准

- **AC-047-01**：token 存在性 guard。
  - `check-tokens` 解析 `packages/{editor,ui,diagrams}` 与 `apps/*/src` 下 CSS 中的 `var(--lyo-*)`（含 fallback 形式），与 `packages/design-tokens/src/generated/tokens.css` 的定义集合比对，缺失即失败并列出文件与行号。
  - 允许显式豁免清单（若需要，必须在脚本内注明理由并可被 review）。
  - 新增 must-fail fixture（`tests/harness.test.ts`）证明该 guard 会失败；`just check` 仍全绿。
- **AC-047-02**：性能预算多次采样。
  - `perfBudget()` 支持采样次数（环境变量或参数，默认 3），返回中位数；单次采样模式仍可用（例如 `LYO_PERF_BUDGET_SAMPLES=1`）。
  - `tests/tables-clipboard.test.ts` 的 100 行 Excel 粘贴用例改用中位数，**预算仍为 50ms**，断言语义不变；连续全量 `just verify` 不再因并行抖动失败（至少连续 3 次全量通过）。
- **AC-047-03**：结构化 AC 校验。
  - `check-specs.mjs` 新增 `--strict-ac`（或等价）模式：AC id 必须出现在真实测试用例名（`it(` / `test(` / `describe(` 的字符串参数）或 Rust 测试函数名（`fn ac_0xx_0y_…`）中，仅出现在注释里即判失败。
  - 新增 `--report-ac`（或等价）输出当前「仅靠注释通过 / 自指」的 AC 清单，供主控排期补测试；默认 `just check` 行为不变（不阻塞）。
  - 附带单元测试覆盖：注释命中不算、测试名命中算、Rust 函数名命中算。
- **AC-047-04**：性能与体积门禁 + 证据路径。
  - 新增可复跑的编辑器 perf 场景脚本（无头 Chrome + CDP，复用现有 preview 构建流程），输出输入 ms/字符、LayoutCount / RecalcStyleCount、滚动 avg / p95 / max、启动 shell / FCP；接入 `just nightly`（**不**进 `just check` / `just verify`），并对 F-043 基线给出明确阈值与失败信息。
  - 新增构建产物体积检查（`apps/lyo-app/dist` 总大小与关键 chunk 列表），阈值与 PRD 的 ≤40MB 目标对齐，超限即失败；接入 `just verify` 或 `just check`（只读已构建产物，不引入新依赖）。
  - 证据路径规范：新增脚本/文档中不得再写 `/tmp/...` 作为证据路径；提供一个校验命令列出 `docs/specs/**` 与 `docs/roadmap/features.json` 中引用但不存在的仓库相对路径。

## 6. 实施记录（实施者填写）

### AC-047-01

`scripts/harness/check-tokens.mjs` 继续执行原有硬编码样式检查，并扫描 `packages/editor`、`packages/ui`、`packages/diagrams` 与 `apps/*/src` 的 CSS/SCSS。每个 `var(--lyo-*)`（含 fallback）按文件行号与生成 token CSS 的定义集合比对。当前 10 个组件局部派生变量列入脚本内显式豁免，均带 `TODO(main-control)`。缺失引用会以 `path:line --token` 形式失败。`tests/fixtures/harness/must-fail/tokens` 覆盖缺失 token 的 must-fail 路径。

### AC-047-02

`tests/perf-budget.ts` 保留 `LYO_PERF_BUDGET_SCALE >= 1` 语义，并支持 `LYO_PERF_BUDGET_SAMPLES`，默认 3，采样回调返回中位数，设置为 1 时执行单次采样。100 行 Excel 粘贴仍以 `perfBudget(50)` 为 50ms 预算，测量采用中位数且断言方向不变。

### AC-047-03

`scripts/harness/check-specs.mjs --strict-ac` 只认可 TypeScript 测试调用字符串参数或 Rust `fn ac_0xx_0y_…` 名称中的 AC id。`--report-ac` 默认报告仅在测试语料中出现、但没有真实测试名命中的 AC，并按 feature 输出。默认 `check-specs` 与 `--verify-ac` 子串语义保持不变。`tests/harness.test.ts` 覆盖注释失败、TypeScript 测试名成功和 Rust 函数名成功。

### AC-047-04

`scripts/perf/editor-perf.mjs` 使用系统 Chrome CDP，不启动 preview，默认 URL 为 `http://localhost:5198/`，通过 `LYO_CHROME` 与 `LYO_PERF_URL` 覆盖。阈值固定为输入脚本 10.0ms/字符、LayoutCount 90、RecalcStyleCount 65、滚动平均 18ms、p95 20ms、最大 30ms、shell 150ms、FCP 200ms。`scripts/perf/dist-size.mjs` 只读 `apps/lyo-app/dist`，总大小上限为 40MiB，并列出最大 10 个文件及超过 3MiB 的 warning。`scripts/harness/check-evidence-paths.mjs` 默认报告缺失仓库相对路径与 `/tmp` 引用，`--strict` 时缺失路径失败。`just verify` 在构建后执行体积检查，`just nightly` 构建、启动 5198 端口 preview 后执行编辑器 perf 与体积检查。

已知限制是实施者会话未实跑 Chrome perf 场景、`just verify` 或 `just nightly`。Chrome 页面必须由主控提供已构建的 preview，脚本不替其启动服务。主控审查后的实跑结果见 §7。

## 7. 主控审查与验收（2026-12-05）

### 主控审查补丁（4 处）

| 位置 | 问题 | 修法 |
|---|---|---|
| `scripts/perf/editor-perf.mjs` | ①首页没有编辑器，粘贴落到 `document.body`，测的是空编辑器（阈值会假通过）；②未设设备度量，默认 headless 视口与基线不可比；③`shellMs` 依赖应用并不产生的 `window.__lyoMarks` / `lyo-shell` mark，恒为 NaN ⇒ 脚本必红；④Chrome stderr 走管道但无人消费；⑤profile 目录建在仓库根，异常退出会留未跟踪文件；⑥粘贴后只等 300ms、滚动用 20 次大跳步加双 rAF，与基线方法不可比；⑦Chrome 未退出时 `rmSync` 抛 ENOTEMPTY 覆盖退出码 | 先点「新建页面」并等 `.ProseMirror` 挂载；补 `Emulation.setDeviceMetricsOverride`（1440×900@2x）；用 `Page.addScriptToEvaluateOnNewDocument` 注入 shell / editor 计时；`stdio: "ignore"`；profile 改 `os.tmpdir()`；粘贴后等 3s 落盘、显式放置折叠光标并断言焦点与「确实插入 40 字」；滚动改为 120 帧帧间差（丢首帧）；文档形状改为与基线一致（1501 块 / scrollHeight 123890）；清理阶段等 Chrome 退出并带 `maxRetries` |
| `scripts/harness/check-tokens.mjs` 与 `tests/fixtures/harness/must-fail/tokens/packages/editor/bad.css` | 委派版把 fixture 改成只含缺失 token，硬编码颜色 / 字号的 must-fail 覆盖丢失（rule ↔ fixture 目录一一对应，无法新增第二个目录） | 两类违规（硬编码值 + 未定义 token）合并收集后统一 `fail`；fixture 同时包含硬编码颜色 / 字号与缺失 token |
| `justfile` nightly | preview 绑定 `--host 127.0.0.1`，脚本默认 `LYO_PERF_URL=http://localhost:5198/`，macOS 上 `localhost` 可能先解析 `::1` | recipe 显式 `LYO_PERF_URL=http://127.0.0.1:5198/` |
| `docs/specs/044` / `045` / `046` | 证据段落引用系统临时目录路径 | 改为「临时产物，未入库（不作为证据路径引用）」 |

### 豁免变量核实

10 个豁免变量中 9 个在产品 CSS 内有定义（`packages/editor/src/editor.css`、`packages/ui/src/ui.css`）；`--lyo-shell-depth` 由 `packages/ui/src/index.tsx` 的行内样式提供、在 `packages/ui/src/ui.css` 以 `var(--lyo-shell-depth, 0)` 消费，并由 `tests/ui-foundation.test.ts` 断言，豁免成立。

### 判别性测试

`tests/harness.test.ts` 的 4 条用例均为可判别测试：自建临时 fixture 的缺失 token（报告文件与行号）、采样中位数与单次采样、注释 / TypeScript 测试名 / Rust 函数名三态区分、dist 缺失与证据路径 report-only 与 `--strict`。

### 门禁与实测（主控复跑，全量）

- `just check`：全项 ok。
- 连续 3 次全量 `just verify`：全部 EXIT=0；每次 **Vitest 9 文件 366 passed**、**Rust nextest 89 passed / 0 skipped**、**lyo-sim fuzz 5 passed**、`dist-size` 27.36 MiB / 40.00 MiB。
- `check-specs --verify-ac F-047` 与 `--strict-ac F-047`：ok；`--report-ac`：23 个 comment-only / self-reference AC（仅报告，不阻塞）。
- `check-evidence-paths`：8 个缺失仓库相对路径 + 78 个临时目录引用（默认 report-only）。
- `node scripts/perf/editor-perf.mjs --json`（`pnpm --filter @lyo/app build` 后 `vite preview --host 127.0.0.1 --port 5198`）连跑 3 次，全部 EXIT=0：

| 指标 | 3 次实测 | 阈值 | F-043 基线 |
|---|---|---|---|
| 输入脚本（ms/字符） | 7.28 / 7.54 / 7.30 | ≤10.0 | 8.15–8.47 |
| LayoutCount | 80 / 80 / 81 | ≤90 | 81 |
| RecalcStyleCount | 55 / 56 / 56 | ≤65 | 55–57 |
| 滚动 avg（ms） | 16.57 / 16.60 / 16.57 | ≤18 | 16.56–16.66 |
| 滚动 p95（ms） | 18.40 / 18.30 / 18.40 | ≤20 | 18.3–18.4 |
| 滚动 max（ms） | 18.60 / 18.90 / 19.10 | ≤30 | 18.7–20.3 |
| 启动 shell（ms） | 79.3 / 77.8 / 87.1 | ≤150 | 79.5–85.4 |
| FCP（ms） | 92 / 92 / 104 | ≤200 | 104–108 |

文档规模 1501 块、scrollHeight 123890，与基线一致。

### 未做项与已知限制

- `just nightly` 未端到端实跑（`fuzz-sync 10000` 与 `verify-recovery` 耗时过长）；等价的 build → preview → `editor-perf.mjs` → `dist-size.mjs` 序列已实跑通过，recipe 语法经 `just -n nightly` 检查。
- 历史 spec 与 `docs/roadmap/features.json` 的证据路径未迁移（8 个缺失 + 78 个临时引用），记入 backlog B-22。
- `--report-ac` 列出的 23 个 comment-only / self-reference AC 未补真实测试，记入 backlog B-23。
- 体积门禁只覆盖 `apps/lyo-app/dist`，未覆盖打包产物（`apps/lyo-app/src-tauri/tauri.conf.json` 的 `bundle.active` 仍为 false）。
- 预算值未放宽：100 行 Excel 粘贴仍为 50ms，只把单次墙钟采样改为 3 次采样取中位数。
- `check-offline` 的扩展名白名单不含 `.mjs`，因此 `scripts/perf/editor-perf.mjs` 里的本地 preview / CDP 地址（`127.0.0.1`、`localhost`）不会被离线门禁扫描——这对这些合法本地地址是必要的，但也意味着 `.mjs` 文件中的外部 URL 目前不受该门禁约束。
