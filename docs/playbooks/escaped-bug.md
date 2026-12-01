# Playbook: 逃逸缺陷闭环

1. 主控 Agent 复现问题并定位根因，确认影响范围与涉及的 spec/AC。
2. 明确回答“哪条测试或守护规则本应拦住该缺陷”。
3. 委派 GPT-6.2 Sol：**先写必失败的复现测试**（标注 bug/AC 编号），再实现最小修复。
4. 如属于规范或架构类逃逸，同步新增或加固一条静态守护规则，并补齐 `scripts/harness/fixtures/must-fail/<rule>/` 必失败夹具。
5. 主控 Agent 审查 diff、复跑 `just verify`、追加记录到 `docs/PROGRESS.md` 并提交。
