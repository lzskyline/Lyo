# Spec 041: 自动同步（保存后推送 / 定时双向 / 启动拉取）

- **Feature**: `F-041`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-040（生命周期闭环）、F-007（保存队列与 RPO=0）、F-013（同步通道）

## 1. 背景与根因（主控已核实）

PRD 要求多端同步，但当前**只有手动按钮**：

- `packages/ui/src/index.tsx:960-973` `runSync()` → `bridge.triggerSync()`，唯一调用点是同步对话框里的「立即双向同步」（`:2639`）。
- 全仓（`packages/{ui,editor}/src`、`apps/lyo-app/src`）**没有任何定时器或后台任务**（无 `setInterval`、无 `tokio::spawn` 周期任务）。
- 结果：用户不点按钮就永远不同步；两台设备长期不一致。

## 2. 目标

1. **保存后自动推送**：文档持久化成功后触发一次同步（带去抖，不与编辑抢主线程）。
2. **定时双向同步 + 启动拉取**：前台运行时按固定间隔触发双向同步；应用启动/恢复前台时拉取一次。
3. **可观测且不骚扰**：未配对、离线、失败时状态准确、不刷屏、可重试；同步状态变化对读屏用户可播报。

## 3. 非目标

- 不改同步协议、不改服务端（`crates/lyo-sync-server`）、不改鉴权与设备吊销。
- 不做后台常驻进程 / 系统托盘 / 开机自启。
- 不改保存队列的 RPO=0 语义（300ms debounce + blur/hidden/close flush 不变）。
- 不新增设计 token，不改既有视觉。

## 4. 文件边界

允许修改：

- `packages/ui/src/index.tsx`（同步调度、开关、状态播报）
- `packages/ui/src/document-save.ts`（如需在持久回调上挂同步触发）
- `packages/host-bridge/src/index.ts`、`memory.ts`（仅当需要新增能力且两端同步实现）
- `tests/app-shell.test.ts`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`crates/lyo-sync-server/**`、`crates/lyo-core/src/storage.rs` 的写入语义、`packages/editor/**`、`packages/ui/src/ui.css`。

## 5. 验收标准

- **AC-041-01**：保存后自动推送。
  - 文档持久化成功后触发一次同步；连续编辑只在去抖窗口结束后触发一次（不得每次按键触发）。
  - 触发不得阻塞编辑与保存（RPO=0 语义不变；同步失败不得让保存失败）。
  - 同一时刻只允许一个同步在跑；重入请求必须合并或排队，不得并发触发。
- **AC-041-02**：定时双向同步与启动拉取。
  - 前台运行时按固定间隔（建议 5 分钟，常量可配）触发双向同步；页面隐藏时暂停，恢复可见时立即补一次。
  - 应用启动后执行一次拉取。
  - 同步对话框提供「自动同步」开关（默认开启），关闭后不再有任何自动触发；开关状态需持久化到本机设置。
  - 定时器必须在组件卸载时清理；不得出现多个并行定时器。
- **AC-041-03**：未配对 / 离线 / 失败行为。
  - 未配对 VPS 或 Koofr 未配置时：不触发自动同步、不报错刷屏、状态胶囊显示准确。
  - 网络失败：状态显示失败原因，保留手动重试入口，下一次定时触发可自动重试；不得无限快速重试。
  - 同步状态胶囊需提供 `aria-live`（polite）播报「仅本地保存 / 同步中 / 已同步 / 同步失败」。
- **AC-041-04**：回归与门禁。
  - 手动「立即双向同步」、保存队列、离线不变量（除同步域名与 Koofr 外无网络请求）测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-041` 全部通过。
  - 本 spec 第 6 节记录：触发点清单、去抖与间隔取值、并发保护方式、实测（保存后触发次数、隐藏/恢复行为、未配对行为）与证据路径。

## 6. 实施记录（实施者填写）

### 实施记录

- 触发点：应用初始刷新完成后的启动拉取、前台固定间隔轮询、页面从 hidden 恢复 visible 时补拉、文档持久化成功后的保存后推送。手动「立即双向同步」复用同一同步通道。
- 取值：保存后自动推送与并发尾部合并去抖均为 `AUTO_SYNC_DEBOUNCE_MS = 300`，前台轮询为 `AUTO_SYNC_INTERVAL_MS = 5 * 60_000`。
- 并发保护：`syncInFlight` 保存进行中的 Promise，重入请求合并到 `syncQueued`，完成后仅追加一次尾部自动同步。自动失败吞入 `syncFailed`，手动失败保留原有错误入口。
- 开关：同步对话框使用 `lyo-auto-sync` 本地设置键，默认开启，关闭后清除保存去抖并停止定时器。状态胶囊增加 `aria-live="polite"`，同步中显示「同步中」。
- 实测：`tests/app-shell.test.ts` 覆盖保存连续编辑合并、单飞、失败不影响保存、启动/定时/hidden 恢复、未配置零触发、失败后定时重试、开关关闭、卸载清理、live region 和手动同步回归。证据路径为 `tests/app-shell.test.ts` 与本次门禁输出。

### 主控审查补丁（2026-12-05）

主控逐文件审查 diff（`packages/ui/src/index.tsx` +146/−15、`tests/app-shell.test.ts` +150）后自行修补两处（属极小审查修补，不重新委派）：

1. **定时器节奏被重置（真实缺陷）**：委派版把「启动拉取」与「5 分钟轮询」放在同一个 `useEffect`，依赖数组为 `[autoSyncEnabled, opening, performSync, syncConfig]`。`refresh()` 每次返回新的 `syncConfig` 对象、`openPage` 会翻转 `opening`，因此**每次刷新或切页都会重建 5 分钟定时器**，活跃使用时定时拉取可能永不触发。修补：新增派生值 `const syncConfigured = Boolean(syncConfig && (syncConfig.vps_paired || syncConfig.koofr_configured));`，拆成两个 effect——启动拉取依赖 `[autoSyncEnabled, opening, performSync, syncConfigured]`，轮询定时器依赖 `[autoSyncEnabled, performSync]`（`performSync` 依赖 `[bridge, refresh]`、`refresh` 依赖 `[bridge]`，均稳定）。副作用（更好）：未配对启动时不再把「启动拉取已尝试」置位，配对完成后会立即补一次拉取。
2. **回归测试**：新增 `tests/app-shell.test.ts` 的 `AC-041-02 keeps the interval cadence when a refresh or page switch happens`（两页 + 配对后挂载，推进 2 分钟，切页，再推进到 5 分钟窗口末尾，断言恰好触发 1 次）。已验证可判别：把轮询依赖改回旧值时该用例失败。
3. **AC-041-03 用例补强**：配对并点「立即本地快照」（其 handler 内会 `refresh()`）之后增加 `await vi.advanceTimersByTimeAsync(0)` 与 `expect(trigger).toHaveBeenCalledTimes(1); trigger.mockClear();`，使后续「手动同步失败」的计数断言不受配对后补拉影响。

### 回归测试更新（`tests/ui-foundation.test.ts`）

`tests/ui-foundation.test.ts` 中「shows a sync failure after using the configured connection」用例原先把 `vi.spyOn(bridge, "triggerSync").mockRejectedValueOnce(...)` 放在 seed 阶段；F-041 的启动自动拉取会先消费掉这一次性失败，导致断言 `已同步` 时状态已是「同步失败」（`AssertionError: expected '同步失败' to be '已同步'`）。**只改测试**（产品行为正确）：把 `mockRejectedValueOnce` 移到断言 `已同步` 之后，并加注释说明启动拉取必须先落地。

### 运行时实测（主控，无头 Chrome + CDP，preview 构建）

preview 走 `InMemoryHostBridge`，其 `triggerSync()` 不清空 outbox、也不留 DOM 痕迹，因此**用 React fiber 取到 `LyoWorkspaceApp` 的 `props.bridge` 包一层计数**来统计触发次数。12 项断言全部通过：

| 场景 | 结果 |
|---|---|
| 未配对启动 | 胶囊 `offline｜仅本地保存`，`aria-live="polite"`、`aria-label` 与文案一致，自动触发 **0** 次 |
| 配对完成 | 启动拉取恰好 **1** 次；对话框显示「同步完成，VPS 正常，Koofr 不可用，已推送 0，已拉取 0」 |
| 单次编辑保存后 | 恰好 **1** 次推送（300ms 去抖） |
| 关闭「自动同步」 | `localStorage['lyo-auto-sync'] === "off"`、`aria-pressed="false"`；随后编辑触发 **0** 次 |
| 重新开启 | `lyo-auto-sync === "on"`；随后编辑恢复为 **1** 次 |
| 页面隐藏 | 隐藏期间的已保存编辑触发 **0** 次；恢复可见后补拉恰好 **1** 次 |
| 连续 4 次输入 | 去抖合并后仅 **1** 次 |

实测脚本的两点环境处理（非产品缺陷，记录以免复测踩坑）：① 无头 Chrome 会自行把 `document.visibilityState` 翻成 `hidden`，而应用按 AC-041-02 在隐藏时暂停自动同步——脚本固定 `visibilityState` 并在 window 捕获阶段丢弃真实的 `visibilitychange`（只放行脚本自造事件），否则会多出额外拉取；② 无头 Chrome 的后台定时器节流把 300ms 去抖实际拉长到约 1.1s，脚本在每次编辑后等待 ≥2.8s 再读计数。

preview 限制：`InMemoryHostBridge.triggerSync()` 不清空 outbox，故胶囊在 preview 中恒为 `pending｜N 项待同步`（`pending` 只增不减）；真实 Tauri 应用下由 `lyo-core` 同步后归零。5 分钟轮询节奏由 `tests/app-shell.test.ts` 的假定时器用例覆盖，未做 5 分钟实跑。

### 门禁（主控复跑，全量）

`just check` 退出码 0（check-tokens / check-architecture / check-doc-schema / check-bindings / check-specs / check-deps / check-offline / check-startup-imports / check-agents 全 ok）；`just verify` 退出码 0：**Vitest 9 文件 330 passed**、**Rust nextest 82 passed / 0 skipped**、**lyo-sim fuzz 5 passed**、Vite build ok；`node scripts/harness/check-specs.mjs --verify-ac F-041` → `check-specs: ok`。证据路径：`tests/app-shell.test.ts`、`tests/ui-foundation.test.ts`、`packages/ui/src/index.tsx`。
