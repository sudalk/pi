# Architecture

`packages/agent-eval` is a standalone, single-node control plane. Its durable state is one atomically replaced JSON database file. The process resumes queued, preparing, generating, generated, and scoring experiments at startup.

The domain model is:

```
Dataset -> Dataset Version -----\
Evaluator -----------------------> Evaluation Suite -> Evaluation Task -> Experiment Run
Custom Agent target ------------/                           |                 |
Execution protocol -----------------------------------------+                 v
                                                                     Sample Run -> Scoring Run -> Score
                                                                                         |             |
                                                               normalized Trace ---------+             +-> Review Item
```

The Custom Agent Adapter creates a normal Custom Agent runtime from the configured `pi-agent.yaml`; it neither imports Coding Agent evaluation code nor changes Agent Core. Each dataset case executes all user turns in one durable Custom Agent session. Samples retain output, transcript, normalized trace, token/cost usage, outcome, error, and references to the Custom Agent artifacts.

Generation and scoring are intentionally separate. An evaluator version, AI judge configuration, and target definition hash are retained with the execution record. This allows regression comparison, evaluator iteration, human adjudication, and retrospective rescoring without rerunning the candidate Agent.

Evaluation standards are compositions rather than inline task settings: each dimension references a versioned evaluator, carries a weight, and can be marked as a gate. A task is therefore a reproducible execution contract rather than a second place to define quality rules.

The adapter preserves run, parent-run, session, and Agent identifiers on normalized Trace events. Deterministic process evaluators use those events to evaluate tool/MCP/sub-Agent presence, ordering, completion success rate, call count, and end-to-end latency. AI rubric evaluators can receive the trace as their judging candidate when a qualitative process assessment is needed.
