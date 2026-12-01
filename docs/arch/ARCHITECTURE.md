# Lyo — 系统架构文档

> 配套：[产品需求 (PRD)](../prd/PRD.md) · [工程 Harness](../lyo-engineering-harness.md) · [ADRs](../adr/)

## 1. 系统总览

```mermaid
flowchart TB
  subgraph Client["客户端（单一 Tauri v2 代码库：macOS 先行，兼容 Windows / Android）"]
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
  subgraph VPS["自建 VPS（Docker Compose，纯 CLI 运维无 Web 管理台）"]
    CA["Caddy（自动 HTTPS）"]
    SS["lyo-sync-server（Axum + CLI）\n账号/设备 CLI + 不可变日志 + 合并 + Markdown 镜像"]
    DB[("SQLite WAL + blobs/")]
    BJ["备份任务：VACUUM INTO + blobs → restic；镜像 → rclone"]
    HC["健康心跳 → 告警 Webhook"]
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

## 2. 技术选型与锁定版本

| 层 | 选型与锁定版本 | 理由与约束 |
|---|---|---|
| 跨端外壳 | Tauri v2（`tauri 2.13.0` / `@tauri-apps/api 2.13.0`） | 一套代码覆盖三端，原生 WebView，低冷启动与低内存 |
| 前端 | React 19 + TypeScript（strict）+ Vite | — |
| 编辑器 | ProseMirror + Tiptap v3（`3.35.1`）+ `prosemirror-tables` | Schema 强约束；禁用 PM history，改用 Loro Undo |
| CRDT | Loro（crate `loro = "=1.19.1"` 与 npm `loro-crdt = "1.19.1"` 严格锁同版本），`loro-prosemirror = "0.4.4"`（Spike ① 验证） | 富文本 CRDT + 可移动树 `LoroTree`；Rust 与 WASM 同源 |
| IPC | Tauri v2 command：二进制用 raw body/`Response` 传 `Vec<u8>`；结构化用 `tauri-specta = "=2.0.0-rc.29"` 生成 TS 类型 | 禁止 JSON 数组传字节 |
| 本地库 | SQLite（`rusqlite` bundled）：WAL、`synchronous=FULL`、`foreign_keys=ON` | 单文件一致备份与高可靠写入 |
| 搜索 | FTS5 自定义 Rust 分词器（CJK 单字 + jieba 同位 token，Spike ④ 验证） | 1–2 字子串 100% 召回，原文高亮片段 |
| 图表 | `mermaid 12.4.0`（主线程懒渲染）；`@plantuml/core 1.2026.10`（沙箱 iframe，Spike ② 验证） | 100% 离线，主帧 CSP 无 `unsafe-eval` |
| PDF | `typst 0.15.1` / `typst-pdf 0.15.1` 嵌入 `lyo-core`（Spike ③ 验证） | 跨端一致，支持书签/目录/合并表格/矢量 SVG |
| 服务端 | Rust Axum 单二进制 + SQLite WAL + Caddy + 纯 CLI（无 Web 管理台） | 常驻内存 < 50 MB，无外部中间件 |
| 备份 | `restic`（rclone Koofr 后端）+ `rclone sync`（Markdown 镜像） | 成熟加密去重与保留策略 |

## 3. 核心架构不变量（对应 ADR-0001 ~ ADR-0012）
1. **单一写者（ADR-0002）**：已打开文档的 `LoroDoc` 仅存在于前端 WASM，增量 update 经二进制 IPC 送 Rust 持久化；未打开文档（导入/恢复/后台合并）由 Rust 直接操作；打开期间收到远端 update 由 Rust 转发前端 import。
2. **随机 PeerID（ADR-0002）**：每会话随机生成，不持久化、不复用。
3. **文档 Schema 单一来源（ADR-0003）**：`packages/doc-schema/schema.json` 生成 TS ProseMirror Schema 与 Rust AST/校验类型，只做加法演进，未知节点保留为 `unknown_block`。
4. **序列化唯一实现（ADR-0004）**：Markdown、Typst 数据 JSON、纯文本、分词预处理与 AI 分块只在 `lyo-core` 实现。
5. **传输与状态机解耦（ADR-0005）**：VPS 与 Koofr 均实现同一 `Transport` trait，支持 `crates/lyo-sim` 确定性网络仿真。
6. **核心零 GUI 耦合**：`lyo-core` 不依赖 `tauri`/`axum`；`packages/editor` 仅通过 `HostBridge` 交互。

## 4. 数据模型

### 4.1 工作区与页面模型
- **工作区 `LoroDoc`（`doc_id = 'workspace'`）**：以 `LoroTree` 存页面树结构，节点 meta 为 `title`、`icon`、`pinned`、`deleted_at`、`edited_after_delete`、`doc_id` 的唯一权威源。
- **页面 `LoroDoc`（`doc_id = ULID`）**：由 `loro-prosemirror` 映射正文；根 meta 记录 `schema_version`、`doc_id`、`created_at`。
- **Schema 版本闸门（ADR-0006）**：文档 `schema_version > CLIENT_MAX_SCHEMA_VERSION` 时前端只读并提示升级；服务端维护 `min_client_version`。

### 4.2 本地 SQLite 核心表
```sql
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;

CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
CREATE TABLE docs (
  doc_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('workspace','page')),
  snapshot BLOB NOT NULL,
  snapshot_vv BLOB NOT NULL,
  schema_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE doc_updates (
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES docs(doc_id),
  batch_id TEXT NOT NULL,
  bytes BLOB NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('local','vps','koofr','import','restore')),
  created_at INTEGER NOT NULL
);
CREATE TABLE outbox (
  batch_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('vps','koofr')),
  acked_at INTEGER,
  ack_ref TEXT,
  PRIMARY KEY (batch_id, channel)
);
CREATE TABLE sync_cursors (channel TEXT, peer TEXT, cursor TEXT NOT NULL, PRIMARY KEY (channel, peer));
CREATE TABLE page_index (
  doc_id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL, icon TEXT,
  pinned INTEGER NOT NULL, deleted_at INTEGER, edited_after_delete INTEGER NOT NULL DEFAULT 0,
  plain_text TEXT NOT NULL, content_hash TEXT NOT NULL, opened_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE revisions (
  rev_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, reason TEXT NOT NULL,
  frontiers BLOB NOT NULL, snapshot BLOB, title TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE links (src TEXT, dst TEXT, anchor TEXT, PRIMARY KEY (src, dst, anchor));
CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER, height INTEGER, present INTEGER NOT NULL,
  uploaded_vps INTEGER NOT NULL DEFAULT 0, uploaded_koofr INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE diagram_cache (
  cache_key TEXT PRIMARY KEY, engine TEXT NOT NULL, svg TEXT NOT NULL, last_used_at INTEGER NOT NULL
);
CREATE TABLE chunks (
  chunk_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading_path TEXT NOT NULL,
  ord INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL, embedding BLOB
);
```
所有衍生表（`page_index`、`links`、`chunks`、`doc_fts`）必须可经 `rebuild_projections()` 完全重建；已获全通道 ack 且合入 snapshot 的 `doc_updates` 方可压缩清理。

### 4.3 本地文件布局
```text
<AppData>/Lyo/
  lyo.db (+ -wal, -shm)
  blobs/ab/abcdef…
  snapshots/                # 每小时 VACUUM INTO + zstd（48 小时 + 14 天）
  cache/first-paint.html
  logs/
```

## 5. 双通道同步与极简服务端

### 5.1 同步通用语义
- 同步单元：`Batch { batch_id(ULID), device_id, entries:[{doc_id, update_bytes}], blob_refs:[sha256] }`。
- 先传 blob 后传 batch；CRDT 合并天然幂等且满足交换律/结合律；支持按文档版本向量全量补齐修复。

### 5.2 VPS 主通道（秒级）与纯 CLI 服务端
- **无 Web 后台**，仅提供以下 CLI 与同步/更新 HTTP/WS API：
  - `lyo-sync-server account register --username <name>`：注册首个账号、初始化工作区并输出初始设备配对码；
  - `lyo-sync-server device add <name>` / `device list` / `device revoke <device_id>`；
  - `lyo-sync-server serve`：提供 `/v1/pair`、`/v1/sync/ws`、`/v1/sync/pull`、`/v1/sync/push`、`/v1/blobs/:sha256`、`/v1/health`、`/updates/latest.json`；
  - `lyo-sync-server backup-mirror`：增量导出工作区 Markdown 镜像。
- 推送按 `batch_id` 幂等落盘至不可变 `updates` 日志并分配全局单调 `seq`（保留 ≥ 90 天）；握手检验 `min_client_version`。

### 5.3 Koofr 追加日志通道（分钟级降级与冗余）
```text
koofr:/lyo/sync/v1/<workspace_id>/
  devices/<device_id>/
    segments/<seq:012>-<batch_id>.lseg      # zstd 压缩 Batch + SHA-256 尾校验，写后不可变
    checkpoints/<ts>-<docset_hash>.lckp
    cursors.json                            # 仅属主设备写
  blobs/ab/<sha256>                         # 内容寻址
```
每台设备只写自身目录（先 PUT `.tmp-<uuid>` 再 `MOVE` 并校验大小），VPS 也作为 `device_id=server` 对等读写，彻底消除 WebDAV 写冲突。

## 6. 编辑器、图表、搜索与导入导出专题
- **IME 保护**：`compositionstart`~`compositionend` 暂缓应用远端 update 与 InputRules。
- **粘贴清洗**：`ClipboardNormalizer` 展开 `<style>` class，保真 `rowspan`/`colspan`，CIELAB ΔE 吸附语义色，剔除脏样式，通过 `doc.check()`。
- **图表**：Mermaid 主线程懒渲染（`htmlLabels:false`）；PlantUML 沙箱 iframe（或 Spike ② 确认的 module Worker），DOMPurify 清洗 + SQLite 缓存。
- **搜索**：FTS5 自定义 Rust 分词器（CJK 单字 + jieba 同位 token，bm25 标题权重 ×5 + 最近访问加权）；Spike ④ 不通时回退 trigram + 短词扫描。
- **导出**：Rust 唯一实现 Markdown（合并表格降级 HTML `<table>`，Callout 用 GitHub Alerts，折叠块用 `<details>`）与 Typst PDF（JSON 数据注入，防标记注入）。
- **wolai 迁移**：按官方文档导出 ZIP/HTML/MD → 本地 IndexedDB 缓存 → 只读接口顺序评估，实现按 `wolai block id` 幂等导入。
- **备份容灾**：VPS 每小时 `VACUUM INTO` + `integrity_check` → `restic`（Koofr）+ 增量 Markdown 镜像（`rclone sync --backup-dir`）；每周自动恢复演练与心跳告警。
