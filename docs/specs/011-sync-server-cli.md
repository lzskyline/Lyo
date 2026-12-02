# Spec 011: `lyo-sync-proto` 与 `lyo-sync-server`（纯 CLI 账号注册与设备管理、无 Web 后台、Docker Compose 部署）

- **Feature**: `F-011`
- **Phase**: `P3`
- **状态**: `ready`

## 1. 目标
严格遵循 `PRD.md` §0/§5、`ARCHITECTURE.md` §5.2、`ADR-0005`、`ADR-0006` 与 `crates/lyo-sync-server/AGENTS.md`，落地客户端与服务端共享的协议 crate `crates/lyo-sync-proto`，以及极简、零 Web 管理台的 Rust Axum + SQLite WAL 单二进制同步服务端 `crates/lyo-sync-server`（含纯 CLI 账号注册与设备配对/吊销、不可变追加 `updates` 日志与全局单调 `seq`、HTTP/WebSocket 同步与 CAS blob 接口、版本闸门、静态更新清单、基于 `lyo-core` 的增量 Markdown 镜像导出命令，以及 Docker Compose + Caddy 自动 HTTPS 部署清单）。

## 2. 非目标
- **严禁开发任何 Web 管理后台、登录网页或前端面板**（所有账号与设备管理严格仅通过 CLI 完成）。
- 不在本任务中实现客户端双通道同步引擎、Koofr `.lseg` 传输层与 `lyo-sim` 多端 Fuzzing（留待 `F-012`）。
- 不在本任务中实现宿主机定时 restic/rclone 演练脚本与客户端同步设置 UI（留待 `F-013`）。

## 3. 接口与产品契约
1. **共享同步协议 crate（`crates/lyo-sync-proto`）**：
   - 定义与版本化（`PROTOCOL_VERSION = 1`）前后端共用的强类型协议结构（`serde` JSON / 二进制字段用 base64 或原始二进制通道明确约定）：
     - `SyncBatch { batch_id, device_id, entries: Vec<SyncEntry>, blob_refs: Vec<String> }`
     - `SyncEntry { doc_id, update_bytes }`
     - `Handshake { protocol_version, client_version, device_id }`、`HandshakeAck { protocol_version, min_client_version, latest_seq, server_time_ms, read_only }`
     - `PairRequest { pairing_code, device_name, client_version }`、`PairResponse { workspace_id, device_id, token, min_client_version }`
     - `PushRequest { batch: SyncBatch }`、`PushResponse { seq: i64, batch_id: String, deduplicated: bool }`
     - `PullResponse { events: Vec<SequencedBatch>, latest_seq: i64, has_more: bool }`、`SequencedBatch { seq: i64, created_at: i64, batch: SyncBatch }`
     - `WsClientMessage` / `WsServerMessage`（`Handshake`、`Push`、`Pull { after_seq, limit }`、`Ping` / `Ack`、`PushAck`、`Batch`、`PullResult`、`Pong`、`Error`）
     - `HealthStatus { ok, workspace_id, latest_seq, device_count, min_client_version, db_integrity }`
     - `UpdateManifest`（供 `/updates/latest.json` 返回自签客户端版本元数据）
   - 提供纯函数 semver 版本比较 `is_client_version_allowed(client_version, min_client_version) -> bool`（校验 `MAJOR.MINOR.PATCH` 格式，非法版本一律拒绝）。
2. **纯 CLI 运维子命令（`crates/lyo-sync-server`）**：
   - 全局参数支持 `--data-dir <PATH>`（环境变量 `LYO_SERVER_DATA_DIR`，默认 `./data`）与 `--min-client-version <SEMVER>`（环境变量 `LYO_MIN_CLIENT_VERSION`，默认 `0.1.0`）：
     - `lyo-sync-server account register --username <NAME>`：
       - 初始化单人账号与唯一 `workspace_id`（若账号已存在返回明确非零错误，防止二次注册覆盖）；
       - 自动签发一个一次性、带过期时间（默认 15 分钟）的初始设备配对码并输出到 stdout（数据库仅保存 Argon2id 哈希，绝不落盘明文）。
     - `lyo-sync-server device add <NAME>`：为已注册账号签发新的限时一次性设备配对码（仅存 Argon2id 哈希）。
     - `lyo-sync-server device list`：列出全部设备（`device_id`、`name`、`created_at`、`last_seen_at`、`revoked_at`），严禁打印任何 token 或哈希。
     - `lyo-sync-server device revoke <DEVICE_ID>`：立即吊销指定设备，后续 HTTP/WS 请求立即可被 `401 Unauthorized` 拒绝。
     - `lyo-sync-server serve [--bind 0.0.0.0:8080] [--updates-manifest <PATH>]`：启动 Axum HTTP + WebSocket 同步服务（无任何 HTML 管理页面路由）。
     - `lyo-sync-server backup-mirror --output <DIR>`：直接复用 `crates/lyo-core`（将服务端累积的 Loro updates 物化到临时/本地 `VaultStorage` 并调用 `export_subtree_markdown(None, output, blobs_root)`）导出工作区可读 Markdown 镜像（严格遵循 `ADR-0004` 零重复序列化逻辑）。
     - `lyo-sync-server health`：本地执行 SQLite `PRAGMA integrity_check` 并输出 JSON 健康摘要（返回 0/非 0 退出码供容器 `HEALTHCHECK` 与运维脚本调用）。
3. **服务端存储与鉴权安全（SQLite WAL + Argon2id）**：
   - SQLite 连接强制 `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`；
   - 核心表：`accounts`、`pairing_codes`（存 `code_id` + Argon2id `code_hash` + `expires_at` + `used_at`）、`devices`（存 `device_id` + `name` + Argon2id `token_hash` + `revoked_at`）、`updates`（**不可变追加日志**：`seq INTEGER PRIMARY KEY AUTOINCREMENT`、`batch_id TEXT NOT NULL UNIQUE`、`device_id`、`payload BLOB NOT NULL`、`created_at INTEGER NOT NULL`，原始记录至少保留 90 天，严禁 UPDATE/DELETE 既有日志）、`blobs`（SHA-256 校验，文件存于 `<data_dir>/blobs/<prefix>/<sha256>` 原子写入）；
   - 配对码格式 `<code_id>.<secret>`，设备 Bearer Token 格式 `<device_id>.<secret>`：按前缀索引记录后执行 Argon2id 校验，兼顾安全强度与高并发低延迟；所有错误与日志绝不打印 token、配对码、哈希或文档正文。
4. **HTTP + WebSocket 同步 API**：
   - `GET /v1/health`：轻量健康检查（不暴露敏感数据）。
   - `GET /updates/latest.json`：静态返回客户端更新清单（从 `--updates-manifest` 读取或返回内置空/默认版本清单）。
   - `POST /v1/pair`：校验一次性配对码（未过期、未使用）→ 在事务内标记配对码已使用、创建设备记录（存 token Argon2id 哈希）并返回 `PairResponse`。
   - 以下接口全部强制 `Authorization: Bearer <device_id>.<secret>`（匿名或已吊销设备返回 `401`），并检验 `X-Lyo-Client-Version` 请求头：
     - `POST /v1/sync/push`：校验 `min_client_version`（过旧客户端返回 `426 Upgrade Required` 拒绝推送）、校验 `batch.device_id` 与鉴权设备一致、校验所引用 `blob_refs` 已存在（缺失返回 `409 Conflict` 提示先传 blob）、在事务中按 `batch_id` 幂等落盘：首次写入分配单调递增 `seq`；重复 `batch_id` 返回既有 `seq` 与 `deduplicated: true`（严禁重复写入或覆盖）；并广播通知在线 WS 会话；
     - `GET /v1/sync/pull?after_seq=<N>&limit=<M>`：允许旧客户端拉取（`ADR-0006`），按 `seq > after_seq ORDER BY seq ASC` 返回增量批次与 `latest_seq`/`has_more`；
     - `PUT /v1/blobs/:sha256` & `GET /v1/blobs/:sha256`：校验 64 位小写十六进制 SHA-256 与请求体真实哈希一致（不匹配返回 `400`），先写 `.tmp` 再原子 `rename`（幂等，若已存在且哈希一致直接返回 `200`）；`PUT` 同样受 `min_client_version` 写闸门约束；
     - `GET /v1/sync/ws`：鉴权后升级为 WebSocket，先完成 `Handshake` / `HandshakeAck`（若版本低于 `min_client_version` 则标记 `read_only: true` 仅允许拉取与接收广播，拒绝 `Push`），支持实时推送、拉取与多设备在线秒级广播。
5. **生产部署资产（`deploy/`）**：
   - `deploy/Dockerfile`（多阶段构建极简 `lyo-sync-server` 二进制，带健康检查）、`deploy/docker-compose.yml`（`caddy` + `lyo-sync-server` 卷挂载与重启策略）、`deploy/Caddyfile`（自动 HTTPS 反代至 `lyo-sync-server:8080`）、`deploy/README.md`（首账号注册 `account register`、设备配对与运维命令说明）。

## 4. 文件边界
- 改动限于：`Cargo.toml`、`Cargo.lock`、`crates/lyo-sync-proto/`、`crates/lyo-sync-server/`、`deploy/`（若在 `crates/lyo-core` 需导出少量公共只读辅助函数供 `backup-mirror` 复用，仅限最小增量且不破坏已有 API）。
- 严禁修改 `docs/`（除主控验收后更新 ADR/进度）、`AGENTS.md`、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`、`apps/lyo-app/`。
- 所有新增 Rust 依赖（如 `axum`、`tokio`、`argon2`、`rand`、`base64`、`tower-http` 等）必须通过 `cargo deny check`（MIT/Apache-2.0，零高危通告）。

## 5. 失败模式与安全边界
- **零 Web 管理台**：不得暴露 `/admin`、`/login` 或 HTML 管理界面。
- **零明文凭据**：数据库与日志中绝不出现明文配对码、明文设备 token 或文档正文。
- **不可变日志**：`updates` 表禁止 UPDATE/DELETE 既有行；相同 `batch_id` 重复提交严格返回原 `seq`。
- **版本闸门**：低于 `min_client_version` 的客户端可拉取不可推送（HTTP `426` / WS `Error`）。
- **零 Panic**：`lyo-sync-proto` 与 `lyo-sync-server` 生产路径严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。

## 6. 性能影响
- `lyo-sync-server` 常驻内存轻量（无额外数据库中间件，单 SQLite WAL），配对码与 token 仅在握手/请求校验时做安全哈希（Argon2id 参数在保证安全性的同时避免阻塞 Tokio 异步线程——密码哈希必须走 `tokio::task::spawn_blocking`）。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-011-01` | `lyo-sync-proto` 完整定义协议结构体、序列化往返与 semver 版本比较；`lyo-sync-server` 纯 CLI 完整实现 `account register`（防重复注册）、`device add/list/revoke`、`health`、`backup-mirror`（复用 `lyo-core` 导出 Markdown 镜像），且数据库零明文配对码/token | unit |
| `AC-011-02` | HTTP 同步闭环实测通过：一次性配对码换取设备 token（过期/二次使用拒绝）、匿名与吊销设备返回 `401`、`PUT/GET /v1/blobs/:sha256` 哈希校验与原子落盘、`POST /v1/sync/push` 校验 blob 存在并按 `batch_id` 幂等分配单调 `seq`、`GET /v1/sync/pull` 分页增量拉取与 `/updates/latest.json` | integration |
| `AC-011-03` | WebSocket `/v1/sync/ws` 双设备实时同步广播与版本闸门实测通过：低于 `min_client_version` 的旧客户端可完成握手（`read_only: true`）并拉取更新，但 HTTP 与 WS 推送均被拒绝（`426` / WS error） | integration |
| `AC-011-04` | `deploy/` 下 `Dockerfile`、`docker-compose.yml`、`Caddyfile` 与运维说明完备且不含 Web 管理台路由；`cargo deny check`、`cargo clippy`、`cargo build -p lyo-sync-server` 与全量 `just verify` 通过 | integration |
