# Customer Service Agent

This example runs a tool-free Chinese customer-service agent with DeepSeek. Authentication is read from `DEEPSEEK_API_KEY`; the key is not stored in the Agent configuration or trace.

```bash
export DEEPSEEK_API_KEY="<your-key>"

npx tsx packages/custom-agent/src/cli.ts validate \
  --config packages/custom-agent/examples/customer-service/pi-agent.yaml

npx tsx packages/custom-agent/src/cli.ts chat customer-service \
  --config packages/custom-agent/examples/customer-service/pi-agent.yaml
```

Single-run smoke test:

```bash
npx tsx packages/custom-agent/src/cli.ts run customer-service \
  "你好，我购买的会员无法登录，应该怎么排查？" \
  --config packages/custom-agent/examples/customer-service/pi-agent.yaml \
  --json
```

Sessions and traces are written under `.data/` next to this file.
