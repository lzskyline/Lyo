# Playbook: 发布与冒烟（macOS 先行）

1. 运行 `just doctor` 与 `just verify`，确认所有门禁及最近一次深度测试全部通过。
2. 核对密钥清单与公钥指纹（Tauri updater 私钥、restic 密码、服务端凭据均双份备份）。
3. 更新 `docs/release/CHANGELOG.md`，写明 `schema_version` 与 `protocol_version`；若提升 `min_client_version`，必须先发客户端并确认所有设备升级后再更新服务端闸门。
4. 执行 `just release mac`，生成 `dist/mac/Lyo.app`、`dist/mac/updates-latest.json` 与 `dist/server/lyo-sync-server`。
5. 按 `tests/smoke/release-mac.md` 逐项勾选冒烟项（安装升级、数据完整、断网启动、同步、PDF/MD 导出、中文 IME、大文档滚动）并随发版提交。
