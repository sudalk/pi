# Agent Eval

Standalone evaluation control plane for Custom Agent configurations. It does not use or modify `packages/evals`, which remains the Coding Agent evaluation system.

## Run

```bash
pi-agent-eval serve --data .agent-eval/data.json --port 8791
```

Open `http://127.0.0.1:8791`. The console separates reusable resources from execution: create datasets, scoring rules, and evaluation standards independently; an evaluation task only composes an Agent, a published dataset version, a standard, and an execution protocol. A task points to an existing Custom Agent `pi-agent.yaml` file and an `agentId` from that file.

Use the same credentials that `pi-agent` uses. For DeepSeek, put its key in `~/.pi/agent/auth.json` under the provider id expected by the selected model.

```bash
pi-agent-eval run <task-id> --data .agent-eval/data.json
pi-agent-eval status --data .agent-eval/data.json
```

## Execution Model

- Dataset versions are immutable case collections selected by task.
- An Experiment snapshots the task and target Agent definition, then creates one Sample Run per case and repetition.
- Generation saves Custom Agent artifact references and normalized trace events. Scoring is a separate Scoring Run, so historical samples can be rescored without new Agent calls.
- Built-in evaluators cover required facts, forbidden content, AI rubric scoring, required trace calls, call sequence, tool success rate, call limits, and latency limits. AI rubric scoring can judge the final answer, the execution trace, or both through a separately configured judge Agent.
- The run detail separates final-result scores from process scores. Process metrics are calculated from normalized Custom Agent Trace events, including tool, MCP, and sub-Agent activity.
- Failed gates, low AI confidence, and random audits create human review queue items.

## Artifact Contract

Custom Agent `result.json` contains a result summary, `traceSummary`, and artifact paths. It intentionally does not duplicate `trace`; complete events are only in `trace.jsonl`. Optional properties are omitted rather than serialized as the literal string `"undefined"`.
