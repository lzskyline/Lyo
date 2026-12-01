# packages/diagrams — 领域规范

本包提供 100% 离线 Mermaid 与 PlantUML 渲染封装，零外部网络请求。

## 硬约束
1. **禁止进入启动路径**：本包及 `mermaid`、`@plantuml/core` 只能通过动态 `import()` 懒加载，绝不可出现在主入口 chunk（由 `check-startup-imports` 机械校验）。
2. **零外网请求**：所有脚本、WASM、字体与渲染资源全部本地打包，运行期禁止发起任何外部 HTTP 请求。
3. **Mermaid 规则**：主线程视口可见时懒渲染，强制 `htmlLabels: false` 输出纯 SVG（无 `foreignObject`）。
4. **PlantUML 隔离**：在独立沙箱 iframe（或 Spike ② 确认的 module Worker 退路）运行 `@plantuml/core`，优先 WasmGC、不可用时回退 JS；主帧 CSP 严禁出现 `unsafe-eval`。
5. **安全清洗与缓存**：全部输出 SVG 必须经 DOMPurify SVG profile 清洗；缓存键固定为 `sha256(engine|engine_version|theme|font_stack|source)`；编辑防抖 250ms，语法出错保留上一次成功 SVG 并标注错误行。
