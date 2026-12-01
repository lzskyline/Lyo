# Lyo — PRD 与系统架构

> 配套：[工程 Harness](lyo-engineering-harness.md)

## 0. 关键决策

| 决策 | 结论 |
|---|---|
| 平台 | macOS、Windows、Android（不做 iOS、Linux、Web） |
| 编辑器形态 | 飞书式块编辑器；Markdown 只用来唤出块，**不提供源码模式**；固定设计语言 |
| 数据底座 | Local-first：SQLite + Loro CRDT；预留索引和 AI 扩展 |
| 同步 | VPS 主通道（秒级）+ Koofr 追加日志降级通道（分钟级），两条通道同期实现 |
| 图表 | Mermaid 与 PlantUML 100% 客户端离线渲染 |
| 加密 | 不做 E2EE；TLS 加强鉴权；restic 备份自带加密 |
| PDF | Rust 内嵌 Typst |
| Android | 有 Google Play，系统 WebView 会自动更新（Chrome ≥ 119 可以假定成立） |
| 签名 | 三端都自签 |
| 代码托管 | 只用本地 git，暂不接 CI；Harness 门禁全部在本地运行 |
| wolai 迁移 | 先逆向 wolai 的导出格式、本地数据和接口；走不通再手工导出 |

---

## 1. 产品定位与原则

**一句话**：一款像飞书一样好看好写、像原生应用一样秒开离线可用、数据在自己手里且不会丢的个人多端知识库。

**要解决的问题**：
- 飞书：本质是网页，冷启动慢，不支持离线阅读，与飞书绑定、没有独立客户端；
- Typora：本地运行体验好，但加载大文件卡顿；
- 自建 VPS 有丢数据风险；WebDAV 网盘适合同步 Markdown 文件，直接同步数据库文件容易冲突。

**产品原则（冲突时按顺序取舍）**
1. **不丢数据、不错乱**：优先级高于一切功能和性能。
2. **克制统一的美观**：用户无法把版面弄乱。
3. **秒开与离线**：任何时候打开就能读、能写、能搜。
4. **易用**：键盘优先，交互对齐飞书和 wolai 的习惯。
5. **可迁移、不锁定**：随时可以导出人类可读的 Markdown，Koofr 上永远有一份可直接打开的镜像。

**明确不做**：
- 多人协同、评论、权限分享；
- 多维表格、白板、模板中心；
- 源码模式、自由字号字体行距和 RGB 取色；
- iOS、Linux、Web 端；
- 一期不接 LLM（只预留扩展接口）。

---

## 2. 参考产品结论（含 wolai 实测）

| 维度 | 飞书文档 | Typora | wolai 桌面端（本机实测） | Lyo |
|---|---|---|---|---|
| 运行形态 | Web 容器，冷启动慢，离线弱 | 本地原生，Markdown 源码往返 | Electron 壳加载 Web 应用；Service Worker 缓存应用壳（73 MB），HTTP 缓存 299 MB | Tauri v2 + Rust 内核，资源全部打包在本地 |
| 本地数据 | 弱 | `.md` 文件 | IndexedDB 中有 `wolai.block` 块记录（带 `parent_id`）和离线 `operations` 队列 | SQLite（WAL）+ 每个文档一个 LoroDoc |
| 同步模型 | 云端权威 | 无（依赖网盘，容易冲突） | **块级记录 + 操作队列 + 服务端权威排序**（推断同字段后写者胜） | CRDT（无论离线多久都能无损合并）+ 双通道 |
| 美观一致性 | 极好，强约束 | 容易出现空行、双回车错乱 | 好 | 强约束 Token + 机械化守护 |

**从 wolai 借鉴的两点**：
1. 块粒度的数据模型是它稳定的原因，Lyo 用 CRDT 做到更强的合并保证；
2. **让同步状态可见**，用户才不会焦虑，见 §3.6。

---

## 3. 产品需求（PRD）

### 3.1 端侧定位
- **macOS / Windows（主力创作端）**：三栏布局，依次是页面树、编辑区、大纲与反链（可折叠）；键盘优先。
- **Android（阅读与碎片记录）**：
  - 秒开阅读全部离线内容，**图片默认全量离线**（可改为仅 Wi-Fi 或按需）；
  - 支持轻量编辑：追加记录、待办勾选、拍照和相册插图、粘贴；
  - 接收系统分享（Share Intent），文本、链接、图片进入“收件箱”页面；
  - 不做复杂的拖拽重排和表格结构编辑（表格可以编辑单元格文字）。

### 3.2 设计语言（固定，用户不可改）
- **所有视觉数值来自 `design-tokens`**。Phase 0 实测飞书文档后锁定，每个 Token 标注实测来源。下列数值是待实测的占位值：

  | 项目 | 占位值 |
  |---|---|
  | 正文字号 | 15–16px（移动端 +1） |
  | 行高 | ≈ 1.7 |
  | 段间距 | 固定 |
  | 标题 | H1–H4 四级阶梯 |
  | 内容宽度 | 标准 / 全宽两档 |

- **色板**：文字色为“默认 + 7 色”（灰、红、橙、黄、绿、蓝、紫），背景色为“无 + 7 浅色”，浅色和深色主题各有一套映射。
- **字体策略**：

  | 平台 | 字体 |
  |---|---|
  | macOS | 苹方 PingFang SC |
  | Windows | 微软雅黑 Microsoft YaHei UI |
  | Android | Noto Sans CJK |

  西文和代码各有独立的字体栈 Token。
- **间距由结构语义决定**：不存在“空段落撑间距”。连续空段落在粘贴和导入时会被折叠。
- 深色模式跟随系统，也可以手动设置。

### 3.3 编辑交互（对齐飞书）
| 类别 | 需求 |
|---|---|
| Markdown 唤出 | `#`～`####` 加空格、`-`/`*`、`1.`、`[]`/`[x]`、`>`、`---`、```` ``` ````（含 `lang`、`mermaid`、`plantuml`）、`**`、`*`、`~~`、`` ` ``、`[t](u)`、`$…$`/`$$`；粘贴 Markdown 文本时自动结构化 |
| 斜杠菜单 `/` | 所有块类型，支持拼音和首字母检索（如 `/bg` 命中“表格”） |
| 块手柄 ⋮⋮ | 悬停时出现；支持拖拽排序；块菜单包括转换为、文字色和背景色、复制块链接、复制、删除 |
| 选区浮动工具栏 | 粗体、斜体、下划线、删除线、行内代码、链接、颜色、转为块 |
| 按键确定性 | `Enter` 新建同类语义块，空列表项退出列表，标题末尾回到正文；`Shift+Enter` 块内换行；块首 `Backspace` 先降级格式、再与上一块合并；`Tab`/`Shift+Tab` 缩进或反缩进；在代码块内按 Tab 插入缩进 |
| 链接 | `@` / `[[` 引用页面，可以链接到**标题锚点**；反链面板 |
| 图片 | 粘贴或拖入、宽度拖拽、对齐、图注、灯箱预览 |
| 富文本粘贴清洗 | 来自飞书、wolai、网页、微信、Excel/WPS 的内容：保留结构，样式收敛到 Token，丢弃字号、字体和非法颜色 |
| 撤销 | 只撤销本机本次会话的操作，绝不撤销其他设备同步过来的修改 |

### 3.4 块能力边界
| 能力域 | 范围内 | 范围外 |
|---|---|---|
| 文本 | 段落、H1–H4、粗、斜、下划线、删除线、行内代码、链接、行内公式、语义色 | 自由字号、字体、行距、RGB |
| 结构块 | 有序/无序列表、待办、引用、Callout（图标 + 语义底色）、折叠块、分割线、代码块（高亮、复制、换行切换） | 自由画布、iframe 嵌入 |
| 表格 | 合并/拆分单元格、表头行/列、单元格语义底色、列宽拖拽、Excel/WPS/飞书粘贴保真 | 排序、筛选、公式、多维表格 |
| 图表 | Mermaid、PlantUML：源码与预览分栏、实时预览、错误行提示、缩放查看、离线缓存 | 白板 |
| 公式 | KaTeX，本地离线 | — |
| 附件 | 图片（内容寻址去重，大图可选 WebP 压缩）、通用文件卡片 | 音视频转码 |

### 3.5 组织、检索与历史
- **无限层级页面树**：拖拽、图标、收藏置顶、最近访问、面包屑、大纲目录。
- **`Cmd/Ctrl+K`**：标题和中文全文搜索，原文高亮片段；最近访问优先排序。
- **回收站**：删除即移入回收站，保留 30 天。如果某页面在另一台设备上删除后又被离线编辑过，修改随页面一起保留，并标记“删除后有修改”。
- **历史版本**：
  - 自动保留粒度：48 小时内按小时，90 天内按天；
  - 也可以手动打版本；
  - 支持块级 Diff；
  - **恢复操作作为一次新的修改写入**，各端一致。

### 3.6 同步与数据安全体验（让用户看得见）
- **状态栏常驻**：已同步 / N 条待同步 / 离线，加上最后同步时间和最后备份时间；点击展开通道详情（VPS、Koofr）。
- **备份健康页**：每层备份最后一次成功的时间、Koofr 用量；“立即备份”和“恢复演练报告”。
- **大批量删除保护**：一分钟内删除 ≥ 20 个页面，或单个文档删除 ≥ 50% 内容（≥ 500 字）时，先自动打一个版本，并提示“可一键撤销”。
- **旧版本客户端保护**：遇到更新版本 schema 写入的文档时只读，并提示升级（见 §6.1）。

### 3.7 导入与导出
- **导出 Markdown**：`.md` 文件加相对路径 `assets/`，单篇或整棵子树（文件夹结构与页面树一致）。块映射规范见 §11.1。
- **导出 PDF**：飞书风格版式，包含书签、目录和页码，表格尽量不跨页截断，图表为矢量。
- **导入**：
  - wolai：数据路径由逆向分析决定，见 §11.3；
  - 标准 Markdown 文件夹或 ZIP；
  - 导入前自动打 `pre_import` 版本。

### 3.8 未来扩展（仅预留，一期不做 UI）
- 文档分块投影表（标题路径加文本），记录内容哈希用于增量更新；
- 未来接入 `sqlite-vec` 或远端 Embedding、AI 摘要。

---

## 4. 非功能需求

### 4.1 性能预算（红线，自动测量）
| 指标 | macOS | Windows | Android（中端机） |
|---|---|---|---|
| 冷启动到上次文档首屏可读 | ≤ 600 ms | ≤ 900 ms | ≤ 1.5 s |
| 冷启动到可输入 | ≤ 800 ms | ≤ 1.2 s | ≤ 2.0 s |
| 切换打开 15 KB 文档 | ≤ 50 ms | ≤ 80 ms | ≤ 150 ms |
| 键入延迟 P95（Event Timing） | ≤ 16 ms | ≤ 16 ms | ≤ 33 ms |
| 搜索 1 万篇 P95 | ≤ 30 ms | ≤ 30 ms | ≤ 100 ms |
| 已缓存图表显示 | ≤ 5 ms | ≤ 5 ms | ≤ 10 ms |
| 在线双端同步延迟 | ≤ 1 s | ≤ 1 s | ≤ 2 s（前台） |
| Koofr 降级通道延迟 | ≤ 2 min | ≤ 2 min | 前台 ≤ 2 min |

**手段**：
- 启动路径禁止加载 Mermaid、PlantUML、KaTeX 和 Typst，由守护规则保证；
- 首屏先显示 Rust 缓存的“上次文档静态 HTML”，编辑器在后台挂载；
- 图表进入视口时才渲染。

### 4.2 可靠性目标
| 目标 | 值 |
|---|---|
| 已提交数据 | **永不丢失**（RPO = 0，以本设备为准） |
| 未提交窗口 | ≤ 300 ms；切后台、失焦、关闭时立即落盘 |
| 跨设备 RPO | VPS 在线时 ≤ 1 s；VPS 宕机时 ≤ 2 min（Koofr 通道） |
| 灾难恢复 RTO | 从 Koofr 恢复到全新 VPS ≤ 30 min（按演练脚本） |
| 数据副本数 | 每台设备完整副本 + VPS + Koofr 同步日志 + Koofr restic 快照 + Koofr Markdown 镜像 + 本地滚动快照 |

### 4.3 离线、安全与体积
- **离线不变量**：
  - 除自己的同步域名和 Koofr 外，**零外部请求**；
  - 通过 CSP 的 `connect-src` 白名单和构建产物 URL 扫描，机械化保证。
- **安全**：
  - 每台设备一个可撤销 token，存在系统钥匙串或 Android Keystore；
  - 服务端只存 token 的哈希（argon2）；
  - 全链路 TLS（Caddy）；
  - 禁止匿名访问。
- **体积**：
  - 桌面安装包目标 ≤ 40 MB（含 PlantUML 约 10 MB、Mermaid 约 3 MB）；
  - Android APK ≤ 60 MB。

---

## 5. 系统架构

### 5.1 总览
```mermaid
flowchart TB
  subgraph Client["客户端（单一 Tauri v2 代码库：macOS / Windows / Android）"]
    UI["UI Shell（React + TS，Token 驱动）"]
    ED["受约束编辑器（ProseMirror / Tiptap v3）\n+ loro-prosemirror（前端 LoroDoc = 唯一写者）"]
    MM["Mermaid（主线程懒渲染，htmlLabels=false）"]
    PU["PlantUML 沙箱 iframe（独立 CSP，WasmGC，回退 JS）"]
    subgraph Core["Rust 内核 crates/lyo-core（与 Tauri 解耦）"]
      ST["Storage：SQLite WAL + 迁移 + 版本历史"]
      PJ["Projection：纯文本 / FTS / 双链 / 分块"]
      EX["Export：Markdown / Typst PDF（唯一实现）"]
      BL["Blobs：SHA-256 内容寻址附件 + 图表 SVG 缓存"]
      SY["Sync 状态机（与网络解耦）"]
      TR1["Transport：VPS WebSocket/HTTP"]
      TR2["Transport：Koofr WebDAV 追加日志"]
      BK["本地滚动快照"]
    end
  end
  subgraph VPS["自建 VPS（Docker Compose）"]
    CA["Caddy（自动 HTTPS）"]
    SS["lyo-sync-server（Axum）\n不可变 update 日志 + 文档合并 + Markdown 镜像生成"]
    DB[("SQLite WAL + blobs/")]
    BJ["备份任务：VACUUM INTO + blobs → restic；镜像 → rclone"]
    HC["健康心跳 → 飞书机器人告警"]
  end
  subgraph Koofr["Koofr（WebDAV）"]
    KS["/lyo/sync/v1/：设备追加日志 + blobs"]
    KR["/lyo/backup/restic/：加密去重快照"]
    KM["/lyo/mirror/：人类可读 Markdown 镜像"]
  end
  UI --> ED --> MM & PU
  ED <-->|"二进制 IPC（Loro update 原始字节）"| ST
  ST --> PJ & EX & BL & BK
  ST <--> SY
  SY <--> TR1 <-->|"WSS"| CA --> SS <--> DB
  SY <--> TR2 <-->|"WebDAV"| KS
  SS <-->|"读写，作为一个对等节点"| KS
  DB --> BJ --> KR & KM
  BJ --> HC
```

### 5.2 技术选型
| 层 | 选型 | 理由与约束 |
|---|---|---|
| 跨端外壳 | Tauri v2（2.13.x） | 一套代码覆盖三端，WebView 不随应用打包，体积和内存小。Android 的 Share Intent 用自写 Kotlin 插件 |
| 前端 | React + TypeScript（strict）+ Vite | — |
| 编辑器 | ProseMirror 加 Tiptap v3 headless 封装，`prosemirror-tables` | Schema 强约束天然匹配固定设计语言；必须禁用 PM history，改用 Loro Undo |
| CRDT | Loro（npm `loro-crdt` 与 crate `loro` **锁定同一版本**，当前 1.19.x），`loro-prosemirror`（0.4.x，**Spike 验证**） | 富文本 CRDT 加可移动树 `LoroTree`；Rust 与 WASM 同源。若 Spike 不通过，退路是自研块级绑定层（见 Harness §9） |
| IPC | Tauri v2 command：二进制数据用 raw body / `Response` 传 `Vec<u8>`；结构化数据用 specta 生成的 TS 类型 | 禁止用 JSON 数组传字节；`tauri-specta` v2 仍是 RC 版，**锁定精确版本**并写入 ADR |
| 本地库 | SQLite（`rusqlite` bundled，三端同一版本）：WAL、`synchronous=FULL`、`foreign_keys=ON` | 可靠、单文件，支持 `VACUUM INTO` 生成一致性快照 |
| 搜索 | FTS5 自定义 Rust 分词器：CJK 单字 + jieba 词同位 token | 子串召回 100%，片段显示原文，见 §10 |
| 图表 | Mermaid 12.x（主线程懒渲染）；`@plantuml/core` 1.2026.x（MIT，内置 Graphviz/viz.js），在沙箱 iframe 中运行 | Mermaid 依赖 DOM；PlantUML 需要 `unsafe-eval`，只在隔离帧内放开 |
| PDF | Typst 作为库嵌入 `lyo-core::export::pdf` | 三端一致，支持书签、目录、合并单元格和 SVG，可以做黄金测试 |
| 服务端 | Rust Axum 单二进制 + SQLite + Caddy，Docker Compose 部署 | 常驻内存 < 50 MB，无需外部中间件 |
| 备份 | restic（rclone Koofr 后端）+ rclone sync（镜像） | 成熟的去重、加密、校验和保留策略，不自研 |

### 5.3 关键架构决策（每条都对应 ADR）
1. **单一写者**：已打开文档的 LoroDoc 只存在于前端 WASM。它通过 `export({mode:"update", from})` 把增量字节发给 Rust；Rust 只 import 和持久化。未打开的文档（导入、恢复、同步合并）由 Rust 直接操作。Rust 在前端打开文档期间收到的远端 update，转发给前端 import。
2. **PeerID 每个会话随机生成**，从不持久化，也不复用。
3. **文档模型 Schema 单一来源**：`packages/doc-schema/schema.json`（节点、属性、枚举、Loro 映射、Markdown/Typst 映射）。它**生成** TS 的 ProseMirror schema 和 Rust 的类型与访问器，漂移由门禁检查。
4. **序列化单一实现**：Markdown、纯文本、Typst、分块全部在 Rust 里实现。客户端导出和 VPS 镜像共用同一个 crate。
5. **同步状态机与传输解耦**：VPS 和 Koofr 只是两个 `Transport` 实现，确定性仿真测试覆盖两者及其组合。
6. **核心库零 GUI 依赖**：`lyo-core` 禁止依赖 `tauri`；`packages/editor` 禁止直接调用 Tauri，必须通过 `HostBridge` 接口。

---

## 6. 数据模型

### 6.1 文档模型与 schema 版本
- **工作区 LoroDoc**：用 `LoroTree` 存页面层级与顺序。节点 meta 是标题、图标、置顶、删除标记、删除时间和 `doc_id` 的**唯一来源**。正文中的 H1 不作为标题，标题区独立。
- **页面 LoroDoc**：每个页面一个，由 loro-prosemirror 映射正文。根 meta 包含 `schema_version`、`doc_id`、`created_at`。
- **schema 版本闸门**：
  - 客户端支持的版本低于文档的 `schema_version` 时，文档只读，并提示升级；
  - 服务端有 `min_client_version`，拒绝过旧客户端推送；
  - 未知节点映射为 `unknown_block` 占位，**原样保留，绝不丢弃**。
- **Schema 只做加法演进**：删除或改名节点类型必须走迁移方案，并写 ADR。

### 6.2 本地 SQLite（核心表）
```sql
PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;

CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);          -- db_schema_version, device_id, last_backup_at …
CREATE TABLE docs (                                                        -- 工作区 + 页面，统一存储
  doc_id TEXT PRIMARY KEY,            -- ULID；工作区文档固定为 'workspace'
  kind TEXT NOT NULL CHECK (kind IN ('workspace','page')),
  snapshot BLOB NOT NULL,             -- Loro 快照（定期压缩）
  snapshot_vv BLOB NOT NULL,
  schema_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE doc_updates (                                                 -- 增量日志：写入只追加
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES docs(doc_id),
  batch_id TEXT NOT NULL,             -- ULID，推送幂等键
  bytes BLOB NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('local','vps','koofr','import','restore')),
  created_at INTEGER NOT NULL
);
CREATE TABLE outbox (                                                      -- 每个通道独立确认
  batch_id TEXT NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('vps','koofr')),
  acked_at INTEGER, ack_ref TEXT,     -- VPS 返回的 seq / Koofr 段文件名
  PRIMARY KEY (batch_id, channel)
);
CREATE TABLE sync_cursors (channel TEXT, peer TEXT, cursor TEXT NOT NULL, PRIMARY KEY (channel, peer));
CREATE TABLE page_index (                                                  -- 投影：由 LoroTree 与正文生成，可随时重建
  doc_id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL, icon TEXT,
  pinned INTEGER NOT NULL, deleted_at INTEGER, plain_text TEXT NOT NULL,
  content_hash TEXT NOT NULL, opened_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE revisions (rev_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, reason TEXT NOT NULL,
  frontiers BLOB NOT NULL, snapshot BLOB, title TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE links (src TEXT, dst TEXT, anchor TEXT, PRIMARY KEY (src, dst, anchor));
CREATE TABLE blobs (sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER, height INTEGER, present INTEGER NOT NULL, uploaded_vps INTEGER NOT NULL DEFAULT 0,
  uploaded_koofr INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE diagram_cache (cache_key TEXT PRIMARY KEY,   -- sha256(engine|engine_version|theme|font_stack|source)
  engine TEXT NOT NULL, svg TEXT NOT NULL, last_used_at INTEGER NOT NULL);
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading_path TEXT NOT NULL,
  ord INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL, embedding BLOB);  -- AI 预留
-- FTS 表见 §10
```

**规则**：
- **投影表都可以从 `docs` 加 `doc_updates` 完全重建**（`lyo-core rebuild-projections`），出问题时有自愈路径；
- 所有写操作都在事务内完成；
- 已被**所有通道**确认，且已被 snapshot 吸收的 `doc_updates` 才能压缩删除；
- 每个文档 revision 只记录 Loro frontiers（很轻），每日一次带 snapshot。

### 6.3 本地文件布局
```text
<AppData>/Lyo/
  lyo.db (+ -wal, -shm)
  blobs/ab/abcdef…            # SHA-256 内容寻址，不可变
  snapshots/                  # 本地滚动快照：每小时 VACUUM INTO + zstd，保留 48 份小时快照和 14 份日快照
  cache/first-paint.html      # 上次文档的静态首屏
  logs/
```

---

## 7. 同步设计

### 7.1 通用语义
- **同步单位**：`Batch {batch_id(ULID), device_id, entries:[{doc_id, update_bytes}], blob_refs:[sha256]}`。
- **CRDT 合并满足交换律、结合律和幂等**。同一个 batch 从两条通道重复到达也安全，按 `batch_id` 去重，并通过 Loro 自身的幂等保证。
- **先传附件后传引用**：batch 引用的 blob 必须先在该通道上传成功，再推送 batch。
- **完整修复路径**：任何时候都可以按文档比较版本向量，补齐缺失的更新，用于修复和新设备首次同步。

### 7.2 VPS 主通道（秒级）
- **握手**：`hello{protocol_version, client_version, schema_version_max, device_id, cursor}`。服务端校验最低版本，不满足就只允许拉取、拒绝推送。
- **推送**：WebSocket 发送 batch；服务端在事务里写入**只追加的不可变 `updates` 日志**，分配一个工作区内单调递增的 `seq`，然后 ack `{batch_id, seq}`。重复的 `batch_id` 直接返回原来的 seq。
- **拉取**：客户端持有 `cursor = 最后看到的 seq`，服务端推送 `seq > cursor` 的全部 batch。断线重连后从 cursor 继续。
- **服务端合并**：服务端维护每个文档的合并快照，用于新设备首次同步和生成 Markdown 镜像。**原始 updates 至少保留 90 天**，之后只压缩成 snapshot，不删除 revision 锚点。
- **前后台策略**：
  - 前台保持 WebSocket 连接；
  - Android 切后台前 flush 一次；回到前台时立即拉取；
  - 后台用 WorkManager 每 15 分钟尽力同步一次。
- **设备配对**：在 VPS 上执行 `lyo-sync-server device add <name>`，生成一次性配对码。客户端输入服务器地址和配对码，换取设备 token。设备可以列出和撤销。

### 7.3 Koofr 追加日志通道（分钟级，降级与冗余）
**设计原则**：每台设备**只写自己的目录**，文件**一旦写成就不再修改**。所以 WebDAV 上永远不会出现写冲突。

```text
koofr:/lyo/sync/v1/<workspace_id>/
  devices/<device_id>/
    segments/<seq:012>-<batch_id>.lseg      # zstd 压缩的 Batch，不可变
    checkpoints/<ts>-<docset_hash>.lckp     # 定期全量快照，方便新设备加速
    cursors.json                            # 本设备已消费到各对端的哪个 seq（只有本设备写它）
  blobs/ab/<sha256>                         # 内容寻址；同名文件内容必然相同，多端写入也不冲突
```
- **写入**：先 PUT 到 `…/.tmp-<uuid>`，再 MOVE 成正式文件名，最后用 PROPFIND 校验大小。整段文件带 SHA-256 尾校验。
- **读取**：每 60 秒对其他设备的 `segments/` 做一次 PROPFIND，发现新段就下载、校验、合并，再推进本地 cursor。VPS 在线时降频到每 10 分钟一次，只作冗余。
- **VPS 也是一个对等节点**：服务端以 `device_id=server` 读写 Koofr 通道。这样“只能连上 Koofr 的设备”和“只能连上 VPS 的设备”的修改最终会在两边汇合。
- **清理**：只有段文件的属主设备可以删除自己的旧段，而且必须在**所有已知设备**的 `cursors.json` 都越过该段、并已写出更新的 checkpoint 之后。被撤销的设备不计入。
- **传输**：Koofr 通道本身不额外加密（与 Markdown 镜像是明文这一点保持一致），只依赖 TLS。如需加密，以后可以按工作区密钥加一层，作为预留。

---

## 8. 数据安全与容灾

### 8.1 威胁模型与对策
| 威胁 | 对策 |
|---|---|
| 应用崩溃或断电 | 未提交窗口 ≤ 300 ms；生命周期事件立即 flush；WAL + `synchronous=FULL` |
| 本地数据库损坏 | 启动时执行 `quick_check`；本地滚动快照；可以从 VPS 或 Koofr 全量重建 |
| 离线并发修改 | CRDT 无损合并；Fuzz 不变量测试 |
| 并发改表格合并结构 | 远端 apply 后做确定性的 `fixTables` 规范化，并有 Fuzz 覆盖 |
| **旧客户端丢弃未知块** | schema 版本闸门、`unknown_block` 原样保留、`min_client_version` |
| **误操作或 bug 清空内容，并被同步到所有端** | 大批量删除保护、revision、服务端不可变日志（≥ 90 天）、restic 历史快照 |
| VPS 宕机或彻底丢失 | Koofr 通道继续同步；每台设备都有完整副本；从 restic 恢复到新 VPS 的演练脚本 |
| Koofr 丢失 | VPS 加每台设备的副本；Markdown 镜像也可以从任意设备重新生成 |
| **备份静默失败** | 心跳超过 26 小时没有成功就推送飞书机器人告警；客户端显示最后成功备份时间；每周执行 `restic check` |
| 数据库迁移出错 | 迁移前自动打 `pre_migration` 快照；有冻结的历史版本样本库做迁移测试 |
| 签名密钥丢失（之后无法升级应用） | Android keystore 与 updater 私钥纳入 restic 备份，同时存入密码管理器 |

### 8.2 备份层（VPS 上执行）
1. **每小时**：`VACUUM INTO` 生成一致性快照，执行 `integrity_check`，再与 `blobs/` 一起做 `restic backup`。
   - 目标：`rclone:koofr:/lyo/backup/restic`；
   - 保留策略 `--keep-hourly 48 --keep-daily 30 --keep-weekly 12 --keep-monthly 24`。
2. **每小时**：从服务端合并快照生成 Markdown 镜像（只增量更新 `content_hash` 变化的页面），再用 `rclone sync` 同步到 `koofr:/lyo/mirror/`。
   - 加上 `--backup-dir koofr:/lyo/mirror-trash/<date>`，镜像里被删除或覆盖的文件也能找回。
3. **每周**：执行 `restic check --read-data-subset=5%`，加一次**自动恢复演练**：把最新快照恢复到临时目录，启动只读服务端，比对文档数和抽样内容哈希。结果写进健康报告。
4. **restic 仓库密码**：存在 VPS 环境变量和你的密码管理器里。**恢复手册 `docs/playbooks/disaster-recovery.md` 是必备交付物。**

### 8.3 客户端侧
- 每台设备都是完整副本，并保留本地滚动快照（§6.3）。
- Phase 1 在同步上线之前，桌面端提供“定时把快照上传到 Koofr 的 `/lyo/backup/devices/<device>/`”功能。这样可以**提前开始日常使用（dogfood）**。

---

## 9. 编辑器专题

### 9.1 中文输入法（IME）
- IME 组合输入期间（`compositionstart` 到 `compositionend`）**暂缓应用远端 update**，组合结束后再统一应用。
- 输入规则（InputRules）在组合输入期间不触发。
- 测试矩阵需要覆盖：

  | 平台 | 输入法 |
  |---|---|
  | macOS | 系统拼音 |
  | Windows | 微软拼音 |
  | Android | Gboard、搜狗、讯飞（真机人工清单） |

### 9.2 表格与粘贴管线
`ClipboardNormalizer` 是纯函数，由黄金语料测试覆盖。处理顺序：
1. 优先读 `text/html`；
2. **先解析 `<style>` 样式表，把 class 样式（例如 Windows Excel 的 `.xl65`）展开到单元格上**；
3. 保留 `rowspan`/`colspan`，把不规则的行补齐；
4. 背景色用 CIELAB ΔE 映射到最近的语义底色，接近白色的视为“无底色”；
5. 去掉字号、字体、`mso-*` 等样式；
6. 生成合法的 TableMap，并通过 `doc.check()`。

纯文本 TSV 作为回退。来源样本至少要覆盖 Excel（Win 和 Mac）、WPS、飞书表格、飞书文档、wolai、Chrome 网页。

### 9.3 图表管线
| 方面 | Mermaid | PlantUML |
|---|---|---|
| 运行位置 | 主线程，空闲时懒渲染 | 隔离的 `sandbox` iframe，独立 CSP，用 postMessage 通信 |
| 加载时机 | 首次遇到图表块时动态 `import()` | 首次遇到时预热；优先 WasmGC，通过 `isWasmGCSupported()` 检测，macOS 旧版 WebKit 回退到 `plantuml.js` |
| 输出 | `htmlLabels:false`，纯 SVG，没有 `foreignObject` | `renderToString` 得到 SVG |

**共同规则**：
- 输出经过 DOMPurify（SVG profile）清洗。
- 缓存键为 `sha256(engine|engine_version|theme|font_stack|source)`。
- 编辑态防抖 250 ms；出错时保留上一次成功的渲染结果，并标出错误行。
- 主应用 CSP **不包含** `unsafe-eval`。Tauri 下按帧设置 CSP 的可行性，由 Spike ② 验证。

### 9.4 撤销与历史
- 使用 loro-prosemirror 的 Undo 插件（Loro UndoManager），只回滚本机本次会话的修改。
- 历史恢复的做法：按 frontiers checkout 出旧版本，计算出“当前 → 旧版”的变更，作为一次新提交应用。
- Diff 按块级展示，基于 Markdown 序列化后按块对比。

---

## 10. 搜索

- **目标方案**：FTS5 加一个用 Rust 实现、注册进 SQLite 的自定义分词器。
  - **CJK 连续字符**：逐字输出单字 token；同时把 jieba 搜索模式切出的词作为**同位 token**（FTS5_TOKEN_COLOCATED）输出。
  - **西文**：小写词，支持前缀匹配。
  - **查询端**：CJK 查询串转成单字短语查询，也就是精确子串语义，1–2 字也能 100% 召回；西文按词或前缀。
  - **排序**：bm25，标题权重 ×5，最近打开过的文档加权。
  - **片段**：表中存原文，用 `snippet()` 生成高亮片段。
- **退路**：如果 Spike ④ 显示自定义分词器注册或可移植性不可行，就改用 `trigram`，对少于 3 个字的查询用 `instr` 扫描投影表并加缓存。
- 投影表随文档保存，异步增量更新（每个文档防抖 1 s）。

---

## 11. 导入与导出

### 11.1 Markdown 映射规范（Rust 唯一实现）
| 块 | Markdown |
|---|---|
| 标题、列表、待办、引用、代码、分割线、公式 | 标准 GFM 与 `$`/`$$` |
| Callout | `> [!NOTE]` 系列（GitHub Alerts），图标和颜色写在 HTML 注释里 |
| 折叠块 | `<details><summary>` |
| 表格 | 没有合并单元格时用 GFM 表格；有合并单元格时用 HTML `<table>` |
| Mermaid / PlantUML | 围栏代码块；同时可选导出 `assets/<hash>.svg` 并以图片引用 |
| 文字色 / 底色 | `<span data-color>`（可配置为丢弃） |
| 页面链接 | 相对路径 `.md` 链接 |

### 11.2 PDF（Typst）
- **生成路径**：文档 AST → **数据注入**（JSON 虚拟文件交给 Typst 模板，不拼接标记文本，避免注入）→ 生成 PDF。模板变量由 design-tokens 生成。
- **字体**：使用系统 CJK 字体（各平台字体栈同 §3.2）。测试环境使用固定的开源字体，保证结果确定。
- **导出前**：确保所有图表 SVG 都已经在缓存里，没有的先触发渲染。
- **版式**：表格用 `breakable` 加表头重复；图表和图片 `break-inside: avoid`。

### 11.3 wolai 迁移（逆向分析，Phase 2 开始时做）
按顺序评估三条路径，选保真度最高、可重复执行的一条：
1. **官方导出格式**（Markdown 或 HTML ZIP）：分析 app.asar 前端里的导出逻辑和格式特征，写出对应的解析器；
2. **本地 IndexedDB 块缓存**：解析 `wolai.block` 记录，直接还原块树。前提是数据已经缓存到本机，所以需要先评估覆盖率；
3. **wolai 接口**：用你自己的登录会话，只读拉取全部空间。需要分析接口和限流。

只处理你本人的数据，只做只读操作。实在走不通，再请你手工导出。导入器要做到幂等（按 wolai block id 映射），可以重复执行，适合增量迁移。

---

## 12. 发布与升级

- **签名（自签）**：
  - macOS 用 ad-hoc 签名，首次打开需要右键“打开”放行；
  - Windows 用自签证书（会有 SmartScreen 提示）；
  - Android 用自建 keystore。
- **密钥保管**：keystore、Tauri updater 私钥、restic 密码都纳入备份清单（§8.1）。
- **升级**：
  - 桌面端用 Tauri updater，更新清单托管在 VPS 上（`/updates/latest.json`，由 sync-server 静态提供）；
  - Android 在应用内检查更新，下载 APK 后交给系统安装器；
  - 客户端升级前自动打快照；数据库迁移前也会打快照。
- **构建**（无 CI 时）：
  - macOS 在本机构建；
  - Windows 用 `cargo-xwin` 交叉编译 NSIS 安装包，再在 Windows 真机或虚拟机上冒烟；
  - Android 在本机装好 SDK 和 NDK 后构建。

---

## 13. 路线图（每个阶段都要通过对应门禁）

| 阶段 | 目标 | 完成标准（DoD） |
|---|---|---|
| **P0 工程底座与 Harness** | 仓库骨架加全部门禁 | `just check` 通过；AGENTS 体系、features.json、PROGRESS 就绪；doc-schema 生成链路通；**实测飞书 Token**；每条守护规则的“必失败”夹具都能拦住 |
| **P0.5 技术验证** | 五个高风险点的 go/no-go | ① loro-prosemirror：合并表格、Undo、未知节点、IME ② PlantUML 沙箱 iframe、CSP、WasmGC/回退及耗时 ③ Typst 中文 PDF ④ 自定义 FTS5 分词器 ⑤ Tauri Android 冷启动。每项产出一份 ADR，不通过就切换退路 |
| **P1 桌面编辑器与本地知识库** | Mac 上可以开始日常使用 | 页面树、全部块类型、飞书式交互、Excel 粘贴、搜索、回收站、历史、双链、本地滚动快照、上传快照到 Koofr、同步状态 UI 骨架 |
| **P2 图表与导入导出** | 断网全功能，可以迁入迁出 | Mermaid 与 PlantUML、Markdown 和 PDF 导出、wolai 迁移（逆向分析）、Markdown 导入 |
| **P3 双通道同步与容灾** | 多端一致，零丢数闭环 | sync-server、VPS 通道、**Koofr 追加日志通道**、设备配对、schema 闸门、大批量删除保护、restic 备份、Markdown 镜像、心跳告警、恢复演练、灾难恢复手册 |
| **P4 Windows 与 Android** | 三端闭环 | Windows 交叉构建与真机冒烟；Android 构建、阅读和速记 UI、Share Intent、IME 真机矩阵、图片离线、三端性能红线 |

---

## 14. 风险登记
| 风险 | 级别 | 缓解 |
|---|---|---|
| loro-prosemirror 尚未到 1.0，合并表格和未知节点的行为未知 | 高 | P0.5 ①；退路是自研块级绑定层 |
| Android 上 ProseMirror 与国产输入法的兼容 | 高 | P0.5 ① 加 P4 真机矩阵；必要时针对 Android 做输入适配层 |
| Tauri 下按帧设置 CSP 与 PlantUML 隔离 | 中 | P0.5 ②；退路是 PlantUML 跑在 module Worker 中，主应用 CSP 只放开 `wasm-unsafe-eval` |
| Typst 中文排版质量与体积 | 中 | P0.5 ③ |
| FTS5 自定义分词器跨平台 FFI | 中 | P0.5 ④；退路是 trigram |
| `tauri-specta` v2 仍是 RC | 低 | 锁定精确版本；退路是 specta 手工导出 |
| 无 CI，门禁可能被绕过 | 中 | 本地 hook 加 `just` 契约、Agent 会话协议、nightly 本地调度（见 Harness） |
