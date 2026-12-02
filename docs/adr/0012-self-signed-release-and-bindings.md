# ADR-0012: 自签发布、IPC 绑定锁定与密钥保管

- **状态**：已采纳（`F-013` 已落地 `just release mac`、`Lyo.app` ad-hoc `codesign --verify`、`updates-latest.json`、`tests/smoke/release-mac.md` 与 `docs/release/CHANGELOG.md`）
- **决策**：
  1. 三端均采用自签发布（macOS ad-hoc 签名；Windows 自签证书与 Android keystore 归入 P4），Tauri updater 清单托管于自建 VPS `/updates/latest.json`。
  2. `tauri-specta` 锁定精确版本 `=2.0.0-rc.29`，退路为直接调用 `specta` 手工导出 TS 类型，并通过 `check-bindings` 保证前后端零漂移。
  3. 全部签名与运维密钥（updater 私钥、restic 密码、同步管理员凭据等）在密码管理器与加密备份中各存一份，公钥指纹记录于 `docs/release/keys.lock`。
