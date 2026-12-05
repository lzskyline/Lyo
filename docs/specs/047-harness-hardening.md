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
| 性能红线与体积无门禁 | 性能红线只在少数测试里硬编码（`crates/lyo-core/tests/f004_ac.rs`、`tests/spikes.test.ts`、`tests/perf-budget.ts`），编辑器输入 / 滚动基线（F-043：输入 8.15–8.47 ms/字符、滚动 max 18.7–20.3ms）**没有任何可复跑门禁**；安装包体积（PRD ≤40MB）未度量（`apps/lyo-app/src-tauri/tauri.conf.json` 的 `bundle.active: false`）。另有 68 个 `/tmp/lyo-*` 证据路径，其中 23 个已不存在（spec 030/031/032 全灭）。 |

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

（待填）
