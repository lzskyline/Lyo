# Lyo — 工程 Harness

> 配套：[PRD](prd/PRD.md) · [系统架构](arch/ARCHITECTURE.md)
> 前提：只用本地 git，暂不接 CI。所有门禁都通过 `just` 和 git hooks 在本机执行，以后接入 CI 时直接复用同一组命令。

## 1. 原则
1. **能机械化的绝不靠自觉**：每一条规范都要对应一条会报错的命令。不能机械化的，写进清单，并在会话结束协议里强制勾选。
2. **证据先于完成**：一个任务只有在 `features.json` 记录了通过的命令和输出摘要之后，才算完成。
3. **规范为代码服务**：AGENTS.md 要短，细节下沉到子目录 AGENTS.md 和 playbooks，按需加载。
4. **Harness 自身也要被测试**：每条规则都有一个必失败夹具；每个逃逸缺陷都要沉淀为测试或规则。
5. **快门禁要快**：pre-commit ≤ 15 s，pre-push ≤ 3 min，否则一定会被绕过。
6. **只存当前态**：仓库里只保留当前有效的规范、决策和状态。审查意见、复核过程、旧版本都不单独成文，由提交说明和 git 历史承载，避免过程记录占用 Agent 上下文。
7. **设计与执行分离**：主控 Agent 负责方案设计、Spec/细节约束、委派任务书与最终验收；所有功能代码、测试与脚本实现委派给 GPT-6.2 Sol 执行，让“定标准的人”与“写代码的人”天然形成交叉校核。

---

## 2. 仓库拓扑（单向依赖）
```text
Lyo/
├── AGENTS.md                     # 宪章，≤ 150 行（草稿见 §3.1）
├── CLAUDE.md → AGENTS.md         # 软链；GEMINI.md、.github/copilot-instructions.md 同样
├── justfile                      # 唯一命令契约
├── lefthook.yml                  # pre-commit / commit-msg / pre-push
├── docs/
│   ├── prd/PRD.md  arch/ARCHITECTURE.md      # 由本方案拆分落地
│   ├── adr/NNNN-*.md                         # 架构决策记录
│   ├── specs/NNN-*.md                        # 功能规格（含 AC 编号）
│   ├── playbooks/*.md                        # 可复用操作清单
│   ├── roadmap/features.json                 # 功能状态机（机器可读）
│   └── PROGRESS.md                           # 最近会话日志（滚动保留）
├── crates/
│   ├── lyo-core/            # 纯 Rust：storage / crdt / projection / search / export(md, typst) / blobs / sync / backup / import
│   ├── lyo-sync-proto/      # 同步协议类型与编解码（客户端和服务端共用）
│   ├── lyo-sync-server/     # Axum 服务端加部署资产（compose / Caddyfile / backup 脚本）
│   └── lyo-sim/             # 确定性多端网络仿真器（只用于测试）
├── packages/
│   ├── doc-schema/          # schema.json 单一来源，加 TS/Rust 代码生成器
│   ├── design-tokens/       # Token 源，生成 CSS 变量、TS 常量、Typst 变量
│   ├── editor/              # ProseMirror/Tiptap 内核、ClipboardNormalizer、IME 处理
│   ├── diagrams/            # Mermaid 懒渲染、PlantUML 沙箱 iframe 宿主
│   ├── host-bridge/         # HostBridge 接口：Tauri 实现与内存 mock 实现
│   ├── bindings/            # specta 生成（禁止手改）
│   └── ui/                  # 共享组件（桌面和移动端两套布局）
├── apps/lyo-app/            # Tauri v2 外壳（src/ + src-tauri/ 薄适配层 + android 插件）
├── tests/
│   ├── e2e-web/             # Playwright（Chromium 与 WebKit，内存 HostBridge）
│   ├── e2e-desktop/         # tauri-driver（Windows）
│   ├── smoke/               # Mac/Android 人工冒烟清单，加 adb 脚本
│   ├── bench/               # 性能红线
│   ├── fixtures/
│   │   ├── paste/  import/  db-versions/  editor/  # 公开、脱敏的测试夹具
│   │   ├── harness/must-fail/                      # 守护规则的违规样本
│   │   └── private/                                # 真实语料（gitignore）
│   └── reports/nightly/     # Nightly 报告（gitignore）
├── dist/                    # macOS 应用与服务端发布产物（gitignore）
└── scripts/harness/         # 各类守护脚本
```

**依赖规则**（`check-architecture` 强制）：
- `lyo-core` 不得依赖 `tauri`、`axum` 或任何网络运行时，网络传输通过 trait 注入；
- `packages/editor` 不得访问 `window.__TAURI__`，也不得 import `@tauri-apps/*`；
- `packages/*` 之间不得循环依赖；
- `apps/` 只能依赖 `packages/` 和 `crates/` 的公开 API。

---

## 3. Layer 1：上下文与契约

### 3.1 根 `AGENTS.md` 草稿（落地时原样使用）
```markdown
# Lyo — Agent 宪章
Lyo 是 local-first 的个人多端笔记（Tauri v2 + Rust lyo-core + ProseMirror/Loro）。权威文档：docs/prd/PRD.md、docs/arch/ARCHITECTURE.md、docs/adr/。

## 会话协议（必须执行）
开始：1) `just doctor` 2) 读 docs/PROGRESS.md 最后 3 条和 docs/roadmap/features.json 3) `just status` 取下一个任务 4) 读对应 spec 和相关子目录 AGENTS.md
执行：主控 Agent 细化 spec、接口契约与文件边界，通过 T3 `delegate_task` 委派 GPT-6.2 Sol（`codex` / `icodeproxy/gpt-6.2-sol`）落地代码与测试；主控独立审查 diff 并复跑门禁验收。
结束：1) 主控跑与改动匹配的门禁并逐条核验 AC 2) 更新 features.json（状态和证据）3) 追加 PROGRESS.md 一条 4) 提交（commit 规范见下）
一次会话只推进一个 feature。发现的新问题记到 features.json 的 backlog，不要顺手修。

## 红线（违反即视为失败）
1. 零丢数：lyo-core 和 sync 生产路径禁用 unwrap/expect/panic；所有写操作都在事务内；不得删除或绕过迁移测试和 Fuzz。
2. 单一写者：已打开文档的 LoroDoc 只在前端；PeerID 每个会话随机生成；loro 的 npm 和 crate 版本必须一致。
3. Schema 只做加法演进：改 doc-schema 必须走 docs/playbooks/change-doc-schema.md；未知节点必须原样保留。
4. 固定美学：样式只能引用 design-tokens；禁止硬编码颜色、字号、行高、间距。
5. 离线不变量：除同步域名和 Koofr 外，禁止任何网络请求；Mermaid、PlantUML、KaTeX、Typst 不得进入启动路径。
6. 单一来源：IPC 类型来自 packages/bindings（生成）；序列化（MD/Typst/纯文本）只在 Rust 里实现。
7. 证据先于完成：没有主控亲自复跑通过的门禁输出就不算完成。
8. 职责分离：主控 Agent 不直接编写功能代码、测试与脚本（仅可直接改文档/spec/features.json/PROGRESS.md 及极小的审查修补），代码执行统一委派 GPT-6.2 Sol；模型不可用时中止并告知用户，禁止静默换模型或主控代写。

## 命令
just check（每次改动）· just test（提交前）· just verify（推送前）· just nightly（深度）· just status / just doctor

## 何时必须写 ADR
新增依赖或升级大版本；改动同步协议或存储格式；改 doc-schema 节点语义；推翻已有决策（直接改写原 ADR）。

## 目录导航
crates/lyo-core/AGENTS.md · packages/editor/AGENTS.md · crates/lyo-sync-server/AGENTS.md · packages/diagrams/AGENTS.md
```

### 3.2 子目录 `AGENTS.md`（只写本领域规则）
| 位置 | 核心内容 |
|---|---|
| `crates/lyo-core/` | SQLite PRAGMA、事务模板、迁移规范、投影必须可重建、错误类型（thiserror）、日志脱敏（禁止记录正文） |
| `packages/editor/` | Schema 冻结与生成规则、Enter/Backspace/Tab 状态矩阵、IME 规则（组合期间暂缓远端更新）、粘贴管线顺序、禁用 PM history |
| `packages/diagrams/` | 懒加载边界、沙箱 iframe 通信协议、缓存键组成、SVG 清洗配置 |
| `crates/lyo-sync-server/` | 只追加日志不可修改、batch 幂等、最低版本闸门、鉴权、备份和心跳 |

### 3.3 长周期状态延续（持续交付的核心）
**`docs/roadmap/features.json`**：唯一的功能状态源，由 `just status` 读取。
```json
{
  "id": "F-012",
  "title": "Excel 粘贴保真（合并单元格）",
  "phase": "P1",
  "spec": "docs/specs/012-excel-paste.md",
  "status": "todo | in_progress | blocked | done",
  "depends_on": ["F-008"],
  "acceptance": ["AC-012-01", "AC-012-02", "AC-012-03"],
  "evidence": { "executor": "codex/icodeproxy/gpt-6.2-sol", "commands": ["just test-editor"], "summary": "37 passed", "commit": "abc123", "date": "2026-12-10" },
  "notes": ""
}
```
- **`docs/PROGRESS.md`**：每次会话追加一条，内容包括日期、主控与执行模型、处理的 feature、做了什么、主控验收的门禁结果、下一步和遗留问题。只保留最近 20 条，更早的由 git 历史保存。
- **`just status`**：输出当前阶段、正在进行的 feature，以及“依赖都已完成”的下一个候选。
- **`just doctor`**：检查工具链版本、依赖安装、hooks 是否安装、软链是否完好、私有语料是否存在。

### 3.4 Spec 驱动
- 中大型 feature 开工前，用模板 `docs/specs/_template.md` 建 spec。模板包含：目标、**非目标**、用户可见行为、数据模型或状态机变更、失败模式、性能影响、**验收条款**（`AC-<nnn>-<k>`，每条注明测试层级：unit / fuzz / e2e-web / smoke）。
- 测试名或注释里**必须带上 AC 编号**，例如 `#[test] fn ac_012_02_rowspan_preserved()`、`test("AC-012-02 …")`，由 `check-specs` 机械校验。

### 3.5 ADR（首批，P0 落地）
ADR 只记录当前有效的决策。决策变化时直接改写原 ADR，旧内容留在 git 历史里。

| ADR | 主题 |
|---|---|
| 0001 | Local-first：SQLite + Loro，不采用文件型存储 |
| 0002 | 前端 LoroDoc 单一写者，PeerID 每个会话随机 |
| 0003 | doc-schema 单一来源，代码生成 |
| 0004 | 序列化只在 Rust 实现 |
| 0005 | 双通道同步（VPS seq 日志 + Koofr 追加日志） |
| 0006 | schema 版本闸门与 `unknown_block` |
| 0007 | PDF 使用 Typst |
| 0008 | Mermaid 主线程懒渲染，PlantUML 沙箱 iframe |
| 0009 | FTS5 自定义分词器（单字 + jieba 同位） |
| 0010 | 备份采用 restic + rclone |
| 0011 | 三层 E2E 策略 |
| 0012 | 自签发布与密钥保管 |

### 3.6 Playbooks（AI 可复用的操作清单）
| Playbook | 用途 |
|---|---|
| `add-editor-block.md` | doc-schema → 生成 → InputRule/斜杠菜单 → NodeView → Rust 序列化（MD/Typst/纯文本）→ Token 样式 → 粘贴映射 → 视觉样板页 → 测试 |
| `change-doc-schema.md` | 只做加法；提升 `schema_version`；N-1 兼容测试；更新 `unknown_block` 测试 |
| `add-db-migration.md` | 幂等 SQL；冻结样本库升级测试；迁移前快照；投影重建验证 |
| `change-sync-protocol.md` | 提升协议版本；新旧客户端互通矩阵；Fuzz 回归；双通道一致性 |
| `release.md` / `release-smoke.md` | 三端构建、签名、升级清单发布；Mac 和 Android 人工冒烟清单 |
| `disaster-recovery.md` | 从 restic 恢复到新 VPS 的逐步命令，以及恢复后的校验 |
| `escaped-bug.md` | 线上或人工发现缺陷后：先写失败测试，再修复，然后判断能否新增一条守护规则 |

---

## 4. Layer 2：机械式静态护栏

### 4.1 规则清单（`just check` 全部执行）
| 规则 | 实现 | 守护目标 |
|---|---|---|
| `check-tokens` | 脚本扫描 `packages/{editor,ui,diagrams}` 和 `apps/*/src` 中的 css/tsx/ts | 禁止 `#hex`、`rgb()`、`hsl()`、`px` 字号、行高魔数、`font-family` 字面量，只允许 `var(--lyo-*)` 或 Token 常量 |
| `check-architecture` | 依赖图加 import 扫描，Cargo 依赖检查 | §2 的依赖规则 |
| `check-bindings` | 重新生成 specta 绑定后 `git diff --exit-code` | IPC 类型零漂移 |
| `check-doc-schema` | 重新生成 TS 和 Rust 的 schema 后比较 diff；schema.json 只做加法的规则（与上一个 tag 对比） | 模型单一来源、只增不改 |
| `check-specs` | 解析 spec 中的 AC 编号，在测试中查找引用；同时检查 `features.json` 引用的 AC 是否存在 | AC↔测试可追溯，无孤儿 |
| `check-deps` | 比较 `loro-crdt`（npm）和 `loro`（crate）的版本；对 `tauri-specta` 等 RC 依赖锁定精确版本；运行 `cargo-deny`（许可证和安全通告） | 编码兼容与供应链 |
| `check-offline` | 扫描构建产物中的外部 URL（白名单之外即失败）；校验 Tauri CSP 的 `connect-src` 白名单，并确认主帧没有 `unsafe-eval` | 离线不变量 |
| `check-startup-imports` | 分析入口 chunk 的依赖图，若包含 mermaid、plantuml、katex 则失败 | 冷启动预算 |
| `check-agents` | 检查 `CLAUDE.md` 等是否是指向 `AGENTS.md` 的软链；AGENTS.md 是否 ≤ 150 行；子目录 AGENTS.md 是否存在 | 多 Agent 统一入口 |
| Rust lints | 工作区开启 `clippy::{unwrap_used,expect_used,panic,indexing_slicing}` = deny（仅生产代码）、`unsafe_code` = deny（FTS 分词器 FFI 模块单独豁免并写明理由） | 不崩溃、不越界 |
| TS | `tsc --noEmit`（strict、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`）加 Biome | 类型与风格 |

### 4.2 守护规则自测（防止 Harness 失效）
- `tests/fixtures/harness/must-fail/<rule>/` 下为每条规则放一个违规样本，`just check-harness` 断言每条规则都**会**报错。
- 新增规则时必须同时提交它的必失败夹具，`check-harness` 会检查规则数量与夹具数量一致。

---

## 5. Layer 3：测试体系

### 5.1 测试金字塔与归属
| 层 | 工具 | 覆盖 |
|---|---|---|
| Rust 单元与属性测试 | `cargo nextest`、`proptest` | storage、迁移、投影重建、序列化、搜索、同步状态机、备份 |
| 确定性同步仿真 | `crates/lyo-sim` | 多设备 × 双通道 × 故障注入（§5.2） |
| 编辑器单元测试 | Vitest + jsdom/happy-dom | 按键矩阵、InputRules、ClipboardNormalizer、IME 事件序列、表格规范化 |
| Web E2E | Playwright（Chromium 与 WebKit），内存 HostBridge | 全链路用户流程、断网、图表、视觉回归 |
| 桌面集成 | tauri-driver（Windows） | 真实应用冒烟：启动、编辑、重启后数据仍在、同步 |
| 人工冒烟 | `tests/smoke/*.md` 加 adb 脚本 | Mac 和 Android 发版前；IME 真机矩阵 |
| 性能 | criterion、Playwright 性能打点、adb 启动计时 | §6 的性能红线 |

### 5.2 同步仿真（`just fuzz-sync`）
- **拓扑**：3–5 台设备，一个 VPS 节点，一个 Koofr（模拟 WebDAV，可以注入延迟、503、半截上传、PROPFIND 列表延迟）。
- **操作**：
  - 并发文本编辑和格式修改；
  - 表格合并、拆分，以及插入和删除行列；
  - 跨设备移动同一页面；
  - 删除、恢复，以及删除后另一端又编辑；
  - 大批量删除；
  - 附件引用；
  - **schema N 与 N-1 两种客户端混跑**。
- **故障注入**：网络分区、消息乱序、重复、截断；进程在任意持久化点被杀（崩溃点注入）；VPS 整体宕机后改由 Koofr 单通道恢复；时钟偏移。
- **不变量**（每轮都断言）：
  1. 网络恢复后所有节点收敛，文档 JSON 与页面树完全相等；
  2. 树结构无环、无孤儿；
  3. 没有被显式删除的字符和页面一个都不少（与“操作意图账本”对比）；
  4. 未知块字节保持不变（schema 兼容）；
  5. 表格 TableMap 合法，规范化在 ≤ 2 轮内稳定；
  6. 任意 batch 重复投递 10 次，状态不变；
  7. 每个节点的 SQLite 都通过 `integrity_check`，投影重建结果与增量投影一致；
  8. Koofr 通道上没有任何文件被属主以外的设备修改或删除。
- **规模**：PR 级 64 组；nightly 10,000 组（种子轮换）。失败种子写进 `proptest-regressions/` 并提交入库。

### 5.3 编辑器与粘贴
- **契约矩阵**：（Enter、Shift+Enter、Backspace、Delete、Tab、Shift+Tab）×（段落、H1–H4、各类列表、待办、引用、Callout、折叠块、代码块、表格单元格）× 光标位置（首、中、尾、空块）。测试用数据驱动生成，期望结果写在 `tests/fixtures/editor/keymatrix.yaml`。
- **IME 序列**：用 composition 事件模拟拼音组合、联想替换、组合中退格，以及组合期间到达的远端 update，断言没有断字或重复上屏。
- **粘贴黄金语料**（`tests/fixtures/paste/<source>.html`）：
  - 来源：Excel Windows（class 样式）、Excel Mac、WPS、飞书表格、飞书文档、wolai、Chrome 网页、微信公众号；
  - 断言：合并结构、颜色映射、无残留样式、`doc.check()` 通过。
- **表格并发规范化 Fuzz**：随机并发表格操作后，两端分别规范化，断言结果收敛。

### 5.4 导入导出黄金测试
- **Markdown**：文档 JSON 经序列化后，与 `.md` 黄金快照比较；再导入回来，断言块语义等价（往返测试只用于导出范围内的块）。
- **PDF（Typst）**：不比较像素。断言三点：书签条目与标题一致；能提取出预期的中文文本；页数在预期范围内，且表格没有出现在页尾孤行。
- **wolai**：用逆向得到的格式样本（公开部分脱敏后放进 `tests/fixtures/import/wolai/`），加上 `tests/fixtures/private/` 中的真实数据做本地回归。

### 5.5 迁移与灾难恢复演练
- **迁移**：`tests/fixtures/db-versions/v{1..n}.sqlite` 逐版本升级到最新，然后执行投影重建，并对内容哈希抽样比对。
- **`just verify-recovery`**：
  1. 本地启动 `rclone serve webdav` 模拟 Koofr；
  2. 生成示例数据，执行服务端备份流程（`VACUUM INTO` → restic → 镜像同步）；
  3. 删除全部数据后，按 `disaster-recovery.md` 的步骤恢复；
  4. 断言文档数、内容哈希、blob 完整性，以及镜像可读性。
- 同一流程每周在 VPS 上对真实备份执行一次（服务端定时任务），结果写进健康报告。

### 5.6 E2E 与视觉回归
- **断网用例**：Playwright 拦截所有非本地请求，出现任何外部请求即判失败。流程：新建文档 → Markdown 唤出各类块 → Mermaid 和 PlantUML 编辑并重绘 → 刷新后从缓存秒开 → 搜索命中。
- **视觉基线**：
  - “飞书样板页”（包含全部块类型）× 浅色与深色 × 1280 与 390 宽度；
  - **只在固定的 Docker 镜像（Linux Chromium 加固定字体）里生成和比较**，避免跨平台字体造成误报；
  - 平台真实观感交给人工样板页签收。

---

## 6. Layer 4：性能与发布门禁
- **预算**见 PRD §4.1，测量脚本放在 `tests/bench/`：
  - 冷启动：Rust 打点（进程启动 → `first-paint` → `editor-ready`），通过 IPC 汇报；
  - 键入延迟：在 Web 层用 Event Timing 采集 P95；
  - 搜索：criterion 跑 1 万篇合成语料，另用 `--private` 跑真实规模；
  - Android：`adb shell am start -W` 测冷启动。
- **回退阈值**：nightly 结果比基线差 10% 以上就报警，超出红线就失败。基线存在 `tests/bench/baseline.json`，更新需要单独提交并写明原因。
- **发布门禁**（`just release <platform>`）：
  - `verify` 加 `nightly` 最近一次全部通过；
  - 迁移测试通过；
  - 人工冒烟清单已勾选（清单文件提交进 git）；
  - 签名完成；
  - 更新清单生成完毕。

---

## 7. 门禁分级与本地执行

### 7.1 命令契约（`justfile`）
| 命令 | 内容 | 预算 |
|---|---|---|
| `just check` | §4.1 全部静态规则加 fmt | ≤ 15 s（增量） |
| `just test` | Rust 单测、编辑器单测、迁移、`fuzz-sync` 64 组 | ≤ 90 s |
| `just verify` | check、test、Web E2E（Chromium 与 WebKit）、`check-harness` | ≤ 3 min |
| `just nightly` | verify、`fuzz-sync` 10k 组、`cargo-mutants`（只针对 sync、storage）、bench、verify-recovery、视觉回归 | 不限，后台执行 |
| `just status` / `just doctor` | §3.3 | 秒级 |
| `just fuzz-sync N=…`、`just bench`、`just verify-recovery`、`just test-e2e` | 单项深度测试 | — |

### 7.2 Git hooks（lefthook，`just doctor` 检查已安装）
- **pre-commit**：对暂存文件执行 `just check` 的增量子集（fmt、lint、tokens、architecture、agents）。
- **commit-msg**：
  - 使用 Conventional Commits，并带 `Feature: F-xxx`（纯文档提交可写 `Feature: none`）和 `Executor:` trailer；
  - 改动代码/测试/脚本/构建配置（`crates/`、`packages/`、`apps/`、`tests/`、`scripts/`、`justfile`、`spikes/`）的提交必须写 `Executor: codex/icodeproxy/gpt-6.2-sol`（或经用户确认切换后的 GPT-6.2 Sol 标识）；纯文档或元信息提交写 `Executor: none`；
  - **改动高风险路径时必须带 `Risk-Review:` trailer**，见 §7.3。
- **“完成”闸门（本地无 push，所以放在 commit 阶段执行）**：
  - 当本次提交把 `features.json` 中某个 feature 改为 `done` 时，pre-commit 会自动执行 `just verify`，不通过就拒绝提交；
  - `check-specs` 还会校验证据中的 commit 和日期不早于相关代码的最后一次改动。
- **pre-push**：以后有远端时启用，执行 `just verify`。

### 7.3 高风险路径的第二道审查
- **高风险路径**：`crates/lyo-core/src/{storage,sync,crdt}`、`crates/lyo-sync-*`、`packages/doc-schema`、迁移文件。
- **要求**：代码由 GPT-6.2 Sol 实现后，提交前必须由**异构模型**完成独立 diff 审查（默认由主控 Agent 执行深度审查；涉及重大存储/同步协议变更时可额外新起 `delegate_task(role: "review")` 复核），并将审查结论摘要写入 `Risk-Review: <审查结论摘要>` trailer，要点写入提交说明正文，不另存文档。
- `commit-msg` hook 检查 trailer 存在且非空。

### 7.4 Nightly 本地调度
- 用 macOS LaunchAgent 每天 02:00 执行 `just nightly`，前提是插着电源。由 `just install-nightly` 安装。
- 报告文件写到 `tests/reports/nightly/`（gitignore）。失败时发送 macOS 通知，可选推送飞书机器人。
- 每次会话开始时，`just status` 会显示最近一次 nightly 的结果；**nightly 失败时，Agent 必须先处理失败，再推进新功能**。

### 7.5 以后接入 CI
- 只是在 CI 上调用同一组 `just` 命令：PR 跑 `verify`，定时任务跑 `nightly`，打 tag 跑 `release`。
- 唯一需要新增的是 macOS 和 Windows runner，以及签名所需的 secret。

---

## 8. Agent 工作流（设计与执行分离）

### 8.1 角色分工与模型路由
所有开发与 Spike 任务均采用**主控（Orchestrator）+ 执行（Executor）**双角色协作，禁止混岗：

| 角色 | 负责内容 | 边界与约束 |
|---|---|---|
| **主控 Agent（Orchestrator）** | 架构与方案设计、拆解 feature 与编写 `docs/specs/`（含接口契约、边界条件、AC 编号）、撰写委派任务书、审查 `git diff`、亲自复跑门禁与逐条验收 AC、维护 `features.json` / `PROGRESS.md` 并执行 `git commit` | **不直接编写功能代码、测试、脚本或构建配置**；仅可直接修改文档（`docs/`、`AGENTS.md`）、状态文件及验收审查中发现的极小修补（如 typo、单点 lint） |
| **执行 Agent（Executor：GPT-6.2 Sol）** | 严格按 spec 与委派任务书编写代码、先写带 AC 编号的失败测试、完成实现与本地自测（`just check` / `just test`），回报改动清单与验证结果 | **不得修改 `docs/prd/`、`docs/adr/` 与 `features.json` 的完成状态**；不得跳过/放宽门禁；不得直接 `git commit`；不得擅自扩展非目标范围 |

**委派机制与路由规则（T3 Code `delegate_task`）**：
- **可用性确认**：每条主线程首次委派前调用一次 `orchestrator_capabilities` 核对目标可用。
- **模型路由**：
  - 首选：`providerInstanceId: "codex"`、`model: "icodeproxy/gpt-6.2-sol"`；
  - 若首选通道不可用，必须立即向用户报告原因（如需切到同样提供 GPT-6.2 Sol 的 `acpRegistry_github_copilot` / `gpt-6.2-sol`，须由用户确认），**严禁静默降级为其他模型，也严禁由主控绕过委派直接代写代码**。
- **推理档位（`target.options.reasoningEffort`）**：
  - 常规代码实现、编辑器功能、UI 与测试：`high`；
  - 高风险路径（`storage`、`sync`、`crdt`、`doc-schema`、迁移、`lyo-sim` Fuzz、复杂根因定位）：`xhigh`；
  - 只读探索或轻量核对：`low` / `medium`。
- **工作区隔离**：单任务串行修改使用 `isolation: "shared"`；仅当拆分为互不重叠目录的并行子任务时使用 `isolation: "worktree"`，完成后由主控逐个审查合并。
- **委派任务书（Brief）必填项**：1) 对应 feature ID、spec 路径与全部 AC 编号；2) 精确的文件改动边界与接口/Schema 契约；3) 禁止触碰的路径与非目标项；4) 本地必跑命令及回报格式（改动文件列表、命令结果、遗留风险）。
- **返工规则**：主控审查 diff 或复跑门禁发现未达标（非极小修补）时，整理具体失败项与期望行为，**发起新的 `delegate_task` 返工**（不向已完成的旧子线程续发消息），保持干净上下文。

### 8.2 Feature 生命周期
```mermaid
flowchart LR
  A["[主控] just status 选 F-xxx"] --> B["[主控] 写/细化 spec 与委派任务书"]
  B --> C["[GPT-6.2 Sol] 先写失败测试（带 AC 编号）再实现"]
  C --> D["[GPT-6.2 Sol] 本地自跑 just check / just test"]
  D --> E["[主控] 审查 git diff 对照 spec 与红线"]
  E -->|未达标| B2["[主控] 列出缺陷，新起 delegate_task 返工"]
  B2 --> C
  E -->|高风险路径| R["[主控/异构审查] 形成 Risk-Review 结论"]
  R --> F
  E -->|达标| F["[主控] 亲自复跑 just verify 验收全部 AC"]
  F --> G["[主控] 更新 features.json 证据与 PROGRESS.md"]
  G --> H["[主控] git commit（Feature / Executor / Risk-Review）"]
```
- **Definition of Done**：
  - 所有 AC 都有测试并由**主控亲自复跑**通过（不采信执行者单方面声明）；
  - 门禁通过且 `git diff` 经主控按 spec 与红线逐项核验；
  - 文档同步更新（spec 状态、ARCHITECTURE 或 ADR，如有）；
  - 视觉相关改动附有截图，并由你签收；
  - `features.json` 已写入包含 `executor` 字段的验证证据。
- **阶段复核**：每个 Phase 结束时，由主控（或独立审查 Agent）对照 PRD 做一次需求覆盖检查，差异直接写入 `features.json` 的 backlog，不单独产出复核文档。
- **逃逸缺陷闭环**：你在使用中发现的每个缺陷，都按 `escaped-bug.md` 处理：主控定位根因并给出修复规格 → 委派 GPT-6.2 Sol 先写复现测试再修复（并补守护规则与必失败夹具） → 主控复跑验收并在 `PROGRESS.md` 记录。

---

## 9. Phase 0.5 Spike 规格（go/no-go 标准）
每个 Spike 都在 `spikes/<name>/` 下独立完成，测量数据和结论写进对应 ADR。结论确定后删除 `spikes/<name>/`，或把可用代码迁入正式目录。
| # | Spike | 通过标准 | 退路 |
|---|---|---|---|
| ① | loro-prosemirror | 双端并发编辑后收敛；合并单元格的随机并发场景 200 组，收敛率 100%（允许经过一轮规范化）；Undo 不撤销远端修改；**未知节点不丢失**（或可以通过补丁实现）；拼音组合期间收到远端更新时不断字、不重复上屏（Chromium 与 WebKit）；15 KB 加 5 张表的文档每次按键事务 P95 ≤ 8 ms | 自研块级绑定（LoroMovableList 存块、LoroMap 存属性、LoroText 存行内内容），或 fork loro-prosemirror |
| ② | PlantUML 与 Mermaid | 主帧 CSP 不含 `unsafe-eval` 时仍可渲染；WasmGC 和 JS 回退在 Chromium 与 WebKit 上都可用；首次预热 ≤ 3 s，热渲染 ≤ 300 ms；零外部请求 | PlantUML 改用 module Worker；主应用只放开 `wasm-unsafe-eval` |
| ③ | Typst PDF | 中文、合并表格、SVG、书签、目录都正确；15 KB 文档渲染 ≤ 1.5 s；能交叉编译到 Android；能防注入 | 分平台 WebView 打印（降级：无书签） |
| ④ | FTS5 分词器 | 1–2 字和子串召回率 100%；1 万篇 P95 ≤ 30 ms；片段为原文；用 bundled SQLite 在三端都能编译 | trigram 加短查询扫描 |
| ⑤ | Tauri Android（P4 执行） | 空壳加编辑器在中端机上冷启动 ≤ 1.5 s；`visibilitychange` 时 flush 可靠 | 优化首屏（静态 HTML）、延迟挂载编辑器 |

---

## 10. 发布 Harness（自签，本地构建）
| 平台 | 构建 | 签名 | 分发与升级 |
|---|---|---|---|
| macOS（arm64） | `just release mac`（`tauri build`） | ad-hoc 签名；首次打开需右键“打开” | Tauri updater，清单托管在 VPS（`/updates/latest.json`，各平台条目都在其中，用 updater 私钥签名） |
| Windows（x64） | `just release win`：用 `cargo-xwin` 交叉编译出 NSIS 安装包，或在 Windows 机器上构建 | 自签证书（SmartScreen 提示需手动放行） | 同上 |
| Android | `just release android`（签名 APK） | 自建 keystore | 侧载 APK，应用内检查 VPS 上的版本清单并引导下载；WebView 随 Play 更新，只需检测最低 Chromium 版本 |

- **密钥清单**（`docs/playbooks/release.md` 中有一个勾选表）：
  - Android keystore 及其密码；
  - Tauri updater 私钥；
  - Windows 自签证书；
  - restic 仓库密码；
  - 同步服务的管理员凭据。
  
  每一项都要**存两份**：密码管理器一份，restic 备份一份（加密）。发版前 `just doctor --release` 会核对以下几项：
  - 文件存在；
  - 指纹与 `docs/release/keys.lock` 中记录的公钥指纹一致；
  - 最近一次备份时间。
- **版本与兼容**：
  - 每次发版都在 `docs/release/CHANGELOG.md` 写明 `schema_version` 与 `protocol_version`；
  - 若提升了 `min_client_version`，要先发客户端，确认各设备都已升级，再更新服务端闸门。这一顺序写在 `release.md` 中。
- **发版冒烟**：`tests/smoke/release-<platform>.md` 是逐条勾选清单，覆盖以下项目，勾选结果随发版提交：
  - 安装和覆盖升级；
  - 升级后数据完整；
  - 断网启动；
  - 同步；
  - 导出 PDF/MD；
  - 中文输入法输入；
  - 大文档滚动。

---

## 11. Harness 自身的演进规则
1. **逃逸缺陷驱动**：每个逃逸缺陷都必须回答“哪条测试或规则本该拦住它”。如果没有，就新增一条，并附上它的必失败夹具。
2. **规则必须可执行**：AGENTS.md 或 playbook 里，写不出检查命令的条目，要么想办法机械化，要么放进会话结束清单。不允许只写“注意 xxx”。
3. **预算守护**：
   - pre-commit 超过 15 s、`just verify` 超过 3 min 时，必须先优化（增量化、并行化、把检查下放到 nightly），再继续加规则；
   - 门禁变慢不能靠跳过来解决。
4. **禁止静默放宽**：
   - 删除或放宽规则、提高性能基线、修改黄金快照，都必须单独提交，并写明原因；
   - 涉及零丢数的项（同步不变量、迁移测试、备份演练），必须先写 ADR。
5. **定期复核**：每个 Phase 结束时，做一次 Harness 复核，内容包括：
   - 哪些规则从未触发（考虑删除或合并）；
   - 哪些缺陷是人工才发现的（考虑补自动化）；
   - nightly 的耗时趋势。
   
   结论直接体现为规则的增删改（按第 4 条单独提交），不单独写复核文档。
6. **上下文预算**：根 AGENTS.md 不超过 150 行，单个子目录 AGENTS.md 不超过 120 行，超出就下沉到 playbook。`check-agents` 会强制检查。
