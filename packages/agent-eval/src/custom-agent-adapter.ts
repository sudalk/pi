import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
	type AgentRunResult,
	createCustomAgentRuntimeFromConfig,
	loadCustomAgentConfig,
	PiAuthJsonCredentialStore,
} from "@earendil-works/pi-custom-agent";
import type { EvaluationJudge, JudgeRequest } from "./evaluators.ts";
import type {
	AgentTarget,
	DatasetCase,
	JsonValue,
	SampleRun,
	TargetSnapshot,
	TraceEvent,
	UsageSummary,
} from "./types.ts";

export interface AgentEvaluationRunner {
	snapshot(target: AgentTarget): Promise<TargetSnapshot>;
	runCase(options: {
		target: AgentTarget;
		testCase: DatasetCase;
		timeoutMs: number;
	}): Promise<Pick<SampleRun, "artifacts" | "error" | "outcome" | "output" | "trace" | "transcript" | "usage">>;
}

function toJson(value: unknown): JsonValue {
	const serialized = JSON.stringify(value);
	return serialized === undefined ? null : (JSON.parse(serialized) as JsonValue);
}

function usageFrom(results: AgentRunResult[]): UsageSummary {
	return results.reduce(
		(total, result) => ({
			inputTokens: total.inputTokens + result.usage.total.input,
			outputTokens: total.outputTokens + result.usage.total.output,
			totalTokens: total.totalTokens + result.usage.total.totalTokens,
			costUsd: total.costUsd + result.usage.total.cost.total,
		}),
		{ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
	);
}

export class CustomAgentRunner implements AgentEvaluationRunner {
	async snapshot(target: AgentTarget): Promise<TargetSnapshot> {
		const config = await loadCustomAgentConfig(target.configPath);
		const agent = config.agents.find((entry) => entry.id === target.agentId);
		if (!agent) throw new Error(`Agent ${target.agentId} was not found in ${config.configPath}`);
		return {
			target: { ...target, configPath: config.configPath },
			definitionHash: agent.definitionHash,
			definition: toJson(agent),
		};
	}

	async runCase(options: {
		target: AgentTarget;
		testCase: DatasetCase;
		timeoutMs: number;
	}): Promise<Pick<SampleRun, "artifacts" | "error" | "outcome" | "output" | "trace" | "transcript" | "usage">> {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
		const runtime = await createCustomAgentRuntimeFromConfig({
			configPath: options.target.configPath,
			cwd: options.target.cwd,
			models: builtinModels({ credentials: new PiAuthJsonCredentialStore() }),
		});
		try {
			const session = await runtime.createSession({ agentId: options.target.agentId, cwd: options.target.cwd });
			try {
				const results: AgentRunResult[] = [];
				for (const turn of options.testCase.input.turns) {
					const result = await session.run({ prompt: turn.content }, { signal: controller.signal });
					results.push(result);
					if (result.outcome !== "success") break;
				}
				const last = results.at(-1);
				if (!last) throw new Error(`Dataset case ${options.testCase.id} has no input turns`);
				let sequence = 0;
				const trace: TraceEvent[] = results.flatMap((result) =>
					result.trace.map((event) => ({
						sequence: ++sequence,
						timestamp: event.timestamp,
						type: event.type,
						payload: toJson(event.payload),
						agentId: event.agentId,
						...(event.parentRunId ? { parentRunId: event.parentRunId } : {}),
						runId: event.runId,
						sessionId: event.sessionId,
					})),
				);
				const artifacts: Record<string, string> = {};
				for (const [index, result] of results.entries()) {
					for (const [name, path] of Object.entries(result.artifacts)) {
						if (path) artifacts[`turn-${index + 1}.${name}`] = path;
					}
				}
				return {
					output: last.output,
					outcome: last.outcome,
					usage: usageFrom(results),
					trace,
					transcript: results.flatMap((result) => result.transcript),
					artifacts,
				};
			} finally {
				await session.dispose();
			}
		} finally {
			clearTimeout(timeout);
			await runtime.dispose();
		}
	}
}

/**
 * 评分 Judge：只负责把平台组装好的提示词交给评分 Agent 执行，
 * 提示词构建与结果解析都在 evaluators.ts 中完成。
 */
export class CustomAgentJudge implements EvaluationJudge {
	private readonly runner = new CustomAgentRunner();

	async judge(request: JudgeRequest): Promise<string> {
		const testCase: DatasetCase = {
			id: "judge-request",
			name: "judge-request",
			input: { turns: [{ role: "user", content: request.prompt }] },
			labels: { tags: [] },
			source: { kind: "manual" },
		};
		const result = await this.runner.runCase({ target: request.target, testCase, timeoutMs: request.timeoutMs });
		return result.output ?? "";
	}
}
