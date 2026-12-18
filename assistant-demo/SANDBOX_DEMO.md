# 服务商助手 Sandbox 完整测试

本示例使用 `provider-sandbox-assistant` 审核一份“认证服务商”申请。申请缺少 ISO 9001 认证，预期结论是“需补充材料”。

Agent 必须在同一个 Linux microVM 中依次使用：

```text
read -> bash -> write -> edit -> bash -> read
```

## 最简操作

只需要在本目录执行：

```bash
cd /Users/likang/geminicode/xy/pi/assistant-demo
npm run sandbox
```

出现 `you>` 后输入：

```text
请审核样例服务商申请
```

另开一个终端查看结果：

```bash
cd /Users/likang/geminicode/xy/pi/assistant-demo
npm run sandbox:show
```

测试结束后：

```bash
npm run sandbox:clean
```

其他命令：

```bash
npm run sandbox:status  # 查看 sandbox 状态
npm run sandbox:watch   # 实时查看 sandbox 日志
```

## 0. 路径变量

打开终端 A：

```bash
cd /Users/likang/geminicode/xy/pi/assistant-demo

ADAPTER=/Users/likang/geminicode/xy/msb-agent-box/adapter-custom-agent
MSB=$ADAPTER/node_modules/@superradcompany/microsandbox-darwin-arm64/bin/msb
```

确认环境：

```bash
$MSB context
$MSB doctor
$MSB image list
```

预期看到：

```text
Backend    local
Host setup is ready
pi-agent-node22:local
```

## 1. 启动 Agent 并保留 Sandbox

终端 A 执行：

```bash
MSB_KEEP_SANDBOX=1 \
npm --prefix "$ADAPTER" start -- \
  chat provider-sandbox-assistant \
  --config "$PWD/pi-agent-sandbox.yaml" \
  --cwd "$PWD"
```

启动后会显示类似：

```text
[microsandbox] pi-agent-provider-sandbox-assistant-019... ready; cwd=/workspace
you>
```

此时 sandbox 已创建，项目快照与 Skill Bundle 已分别上传，但 Agent 还没有调用工具。

初始化顺序如下：

```text
创建 microVM
  -> 上传项目快照到 /workspace
  -> 上传 Skill Bundle 到 /opt/pi/skills/<name>/<sha256>
  -> 将 Skill 路径映射为 Sandbox 内路径
  -> 显示 you>
```

## 2. 查找 Sandbox

打开终端 B：

```bash
ADAPTER=/Users/likang/geminicode/xy/msb-agent-box/adapter-custom-agent
MSB=$ADAPTER/node_modules/@superradcompany/microsandbox-darwin-arm64/bin/msb

$MSB list --running
```

记下以 `pi-agent-provider-sandbox-assistant-` 开头的名称：

```bash
BOX=<sandbox-name>
```

查看配置和资源：

```bash
$MSB inspect "$BOX"
$MSB metrics "$BOX"
```

确认输入文件已经上传：

```bash
$MSB exec "$BOX" -- find /workspace/sandbox-fixtures -maxdepth 1 -type f -print
$MSB exec "$BOX" -- cat /workspace/sandbox-fixtures/provider-application.json
```

确认 Skill Bundle 独立上传且只读：

```bash
$MSB exec "$BOX" -- find /opt/pi/skills/provider-onboarding-audit -type f -print
$MSB exec "$BOX" -- sh -c 'test "$(stat -c "%A" "$(find /opt/pi/skills/provider-onboarding-audit -name SKILL.md | head -1)" | cut -c 3,6,9)" = "---"'
```

确认宿主还没有输出：

```bash
test ! -e /Users/likang/geminicode/xy/pi/assistant-demo/output/provider-review.md \
  && echo "HOST_CLEAN"
```

## 3. 让 Agent 执行 Skill

回到终端 A，在 `you>` 后输入：

```text
请使用 provider-onboarding-audit Skill 审核样例服务商申请。严格执行全部步骤，生成报告并完成校验。
```

终端 A 会依次出现工具提示：

```text
[工具: read]
[工具: read]
[工具: bash]
[工具: write]
[工具: edit]
[工具: bash]
[工具: read]
```

工具次数可能因模型自检增加，但四类工具都必须出现。

## 4. 实时观察

Agent 执行期间，在终端 B 查看实时日志：

```bash
$MSB logs "$BOX" --follow --timestamps --source all
```

另开终端 C 查看适配器日志：

```bash
tail -f ~/.pi/agent/microsandbox-custom.log
```

应看到 `workspace.sync`、`skill.sync`、`fs.read`、`fs.readText`、`fs.write` 和 `exec`。

随时检查 sandbox 内输出：

```bash
$MSB exec "$BOX" -- find /workspace/output -maxdepth 1 -type f -print
$MSB exec "$BOX" -- cat /workspace/output/provider-review.md
$MSB exec "$BOX" -- cat /workspace/output/verification.json
```

预期校验结果：

```json
{
  "status": "PASS",
  "expectedDecision": "需补充材料",
  "expectedMissingMaterial": "ISO 9001 质量管理体系认证"
}
```

确认宿主仍没有 Agent 输出：

```bash
test ! -e /Users/likang/geminicode/xy/pi/assistant-demo/output/provider-review.md \
  && echo "HOST_STILL_CLEAN"
```

## 5. 导出结果

因为当前采用强隔离，sandbox 文件不会自动回写宿主。需要时手动导出：

```bash
mkdir -p /tmp/provider-sandbox-result

$MSB copy \
  "$BOX:/workspace/output/provider-review.md" \
  /tmp/provider-sandbox-result/provider-review.md

$MSB copy \
  "$BOX:/workspace/output/verification.json" \
  /tmp/provider-sandbox-result/verification.json

cat /tmp/provider-sandbox-result/verification.json
```

## 6. 观察生命周期

回到终端 A 输入：

```text
:exit
```

由于启动时设置了 `MSB_KEEP_SANDBOX=1`，终端会提示 sandbox 被保留。

终端 B 再检查：

```bash
$MSB list --running
```

删除本次实例：

```bash
$MSB remove --force "$BOX"
```

再次确认：

```bash
$MSB list --running
```

## 7. 验收标准

- Agent 终端出现 `read/write/edit/bash` 四类工具。
- `/workspace` 包含项目快照，`/opt/pi/skills/provider-onboarding-audit/<sha256>` 包含只读 Skill Bundle。
- Agent 通过 Skill Bundle 中的 `scripts/collect-sandbox-evidence.sh` 获取环境证据。
- `verification.json` 的 `status` 为 `PASS`。
- `/workspace/output/provider-review.md` 的状态为“需补充材料”。
- 报告包含 Linux、Node、pnpm 的真实版本证据。
- 导出前宿主 `assistant-demo/output/` 不存在报告。
- `:exit` 后保留模式下 sandbox 仍在。
- 执行 `msb remove --force` 后本次 sandbox 消失。
