# Custom Agent Runtime

`@earendil-works/pi-custom-agent` reuses `@earendil-works/pi-agent-core` for the model loop, Session, context management, compaction, tool execution, and Node execution environment. It adds declarative Agent definitions, MCP, delegation, durable JSONL sessions, and per-run trace artifacts without changing the coding agent.

## Configuration

Create `pi-agent.yaml`:

```yaml
storage:
  backend: jsonl
  directory: .pi-agent/sessions
traces:
  directory: .pi-agent/traces
mcpServers:
  docs:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
agents:
  coordinator:
    model:
      provider: openai
      modelId: gpt-5
    systemPrompt:
      file: prompts/coordinator.md
    tools: [read, write, edit, bash]
    skills: [skills/release]
    mcp:
      - server: docs
        tools: "*"
        resources: true
        prompts: true
    subagents: [researcher, implementer]
    limits:
      maxTurns: 30
      maxTokens: 120000
      timeoutMs: 600000
      maxSubAgentDepth: 2
      maxParallelSubAgents: 3
  researcher:
    model:
      provider: openai
      modelId: gpt-5
    systemPrompt: Research the requested topic and return evidence with concise conclusions.
    tools: [read, bash]
  implementer:
    model:
      provider: openai
      modelId: gpt-5
    systemPrompt: Implement the requested change, verify it, and report exact results.
    tools: [read, write, edit, bash]
```

`systemPrompt` may be inline or `{ file: path }`. `skills` accepts directories containing `SKILL.md` files. Skill and storage paths are resolved relative to the YAML file. MCP environment values can use `{ fromEnv: NAME }`; values are resolved only when the MCP server is connected.

## Use

```bash
pi-agent validate --config pi-agent.yaml
pi-agent agents --config pi-agent.yaml
pi-agent run coordinator "Analyze this repository" --config pi-agent.yaml
pi-agent chat coordinator --config pi-agent.yaml
pi-agent run coordinator "Continue the analysis" --session <session-id> --config pi-agent.yaml
pi-agent serve --config pi-agent.yaml --port 8787
PI_AGENT_SERVER_TOKEN=change-me pi-agent serve --config pi-agent.yaml --host 0.0.0.0 --auth-token-env PI_AGENT_SERVER_TOKEN
```

The HTTP surface is local by default. A non-loopback bind requires `--auth-token-env`; clients then send `Authorization: Bearer <token>`.

```text
GET  /agents
GET  /sessions
POST /agents/:agentId/runs
POST /agents/:agentId/runs/stream
```

Run request body:

```json
{"prompt":"Analyze this repository","sessionId":"optional-session-id","cwd":"optional-working-directory"}
```

`/runs/stream` emits SSE `event` records while the harness runs, followed by a `result` record.

## Runtime API

```ts
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createCustomAgentRuntimeFromConfig } from "@earendil-works/pi-custom-agent";

const runtime = await createCustomAgentRuntimeFromConfig({
  configPath: "pi-agent.yaml",
  models: builtinModels(),
});
const result = await runtime.run("coordinator", { prompt: "Analyze the service" });
await runtime.dispose();
```

Each run writes `definition.json`, `result.json`, `trace.jsonl`, and `transcript.json` under the configured trace directory. Trace events include harness lifecycle, MCP calls, subagent lineage, stop reason, usage, duration, and artifact locations. Sensitive API-key, authorization, token, cookie, password, secret, and credential fields are redacted before trace persistence and SSE delivery.

The CLI reads provider credentials from the Coding Agent's existing `~/.pi/agent/auth.json` by default (or `$PI_CODING_AGENT_DIR/auth.json`), while normal provider environment variables remain available as fallback. OAuth refreshes use the same file-lock protocol as the Coding Agent. Sign in and manage credentials through the Coding Agent.
