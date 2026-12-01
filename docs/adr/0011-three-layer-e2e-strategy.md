# ADR-0011: 三层 E2E 策略

- **状态**：已采纳
- **决策**：
  1. Web E2E（Playwright Chromium + WebKit + 内存 `HostBridge`）：覆盖编辑器核心交互、断网图表渲染、视觉回归与主要用户流，作为 `just verify` 核心门禁。
  2. 桌面集成冒烟（macOS 本地应用启动/打包验证；Windows `tauri-driver` 归入 P4）：验证真实 Tauri 二进制、SQLite 落盘与重启持久化。
  3. 人工冒烟清单（`tests/smoke/release-*.md`）：发版前核验真机中文 IME、原生观感与大文档滚动。
- **理由**：兼顾高速自动化回归与跨端真机保真。
