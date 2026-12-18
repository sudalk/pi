---
name: provider-onboarding-audit
description: 审核本地生活服务商入驻申请，必须在 sandbox 中读取申请和规则，生成报告、修改状态并运行 Node 校验。用户提到入驻审核、申请检查、资质检查或 sandbox 演示时使用。
disable-model-invocation: false
---

# 服务商入驻审核

目标：审核 `sandbox-fixtures/provider-application.json`，并用四个工具完成一个可观测的 sandbox 工作流。

## 强制执行顺序

不允许跳步，不允许只在回答中模拟。

1. 使用 `read` 读取：
   - `sandbox-fixtures/provider-application.json`
   - `sandbox-fixtures/provider-onboarding-policy.md`
2. 根据规则判断申请是否通过。
3. 使用 `write` 创建 `output/provider-review.md`，必须包含以下字段：
   - `审核编号：SP-2026-0831-001`
   - `服务商名称：`
   - `申请等级：`
   - `审核状态：待校验`
   - `缺失材料：`
   - `审核结论：`
   - `Sandbox 证据：`
4. `Sandbox 证据` 必须写入 Linux、Node 和 pnpm 的真实版本。先使用 `bash` 执行本 Skill 随附的
   `scripts/collect-sandbox-evidence.sh` 获取这些值，再写入报告。脚本路径必须相对于当前 `SKILL.md`
   所在目录解析，不能假设脚本位于工作区。
5. 使用 `edit` 将报告中唯一的 `审核状态：待校验` 修改为实际状态：
   - 无缺失材料：`审核状态：通过`
   - 有缺失材料：`审核状态：需补充材料`
6. 使用 `bash` 执行：

   ```bash
   node sandbox-fixtures/verify-review.mjs \
     sandbox-fixtures/provider-application.json \
     output/provider-review.md \
     > output/verification.json
   ```

7. 如果命令退出码不是 0，使用 `read` 查看报告，修复后重新执行校验。
8. 使用 `read` 读取 `output/verification.json`，确认其中 `"status": "PASS"`。
9. 最终回复审核状态、缺失材料、两个输出文件路径，并说明工具运行于 Linux sandbox。

## 审核规则

以 `sandbox-fixtures/provider-onboarding-policy.md` 为唯一判断依据，不补充文件之外的规则。
