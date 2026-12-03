# packages/editor — 领域规范

本包封装受约束的 ProseMirror / Tiptap 块编辑器、Loro 绑定、ClipboardNormalizer、IME 协调与交互契约。

## 硬约束
1. **零 Tauri 耦合**：禁止访问 `window.__TAURI__` 或 import `@tauri-apps/*`，所有宿主能力必须经由 `@lyo/host-bridge` 注入。
2. **Schema 单一来源与冻结**：ProseMirror 节点/属性定义必须由 `@lyo/doc-schema` 生成；禁止手写漂移的节点属性；未知节点保留为 `unknown_block`。
3. **固定飞书设计语言**：严禁提供自由字号、自由字体、自由行距、RGB 拾色器；样式文件只能使用 `var(--lyo-*)` Token（受 `check-tokens` 机械检查）。
4. **唯一写者与 Undo**：已打开文档的 `LoroDoc` 只在前端创建与写入，每会话随机 `PeerID`；必须禁用 ProseMirror 内置 `history`，改用 Loro `UndoManager`（只撤销本会话本机操作）。
5. **中文 IME 护栏**：`compositionstart` 至 `compositionend` 期间暂缓应用远端 Loro update，且禁止触发 Markdown InputRules，组合结束后原子合并。
6. **按键与粘贴确定性**：任何修改 Enter/Shift+Enter/Backspace/Tab 行为必须同步更新 `tests/fixtures/editor/keymatrix.yaml`；`ClipboardNormalizer` 保持纯函数，展开 `<style>` class 样式并保留 `rowspan`/`colspan` 与 CIELAB ΔE 语义色映射。
7. **无源码模式**：Markdown 仅作单向 InputRule 与粘贴解析，不实现源码切换模式，不在前端实现 Markdown/PDF 导出序列化。
