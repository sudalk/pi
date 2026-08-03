import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvaluationRunner } from "../src/custom-agent-adapter.ts";
import type { EvaluationJudge } from "../src/evaluators.ts";
import { AgentEvalPlatform } from "../src/platform.ts";
import { JsonEvalStore } from "../src/store.ts";
import type { DatasetCase, ScoreDimension } from "../src/types.ts";

const runner: AgentEvaluationRunner = {
	async snapshot(target) {
		return { target, definitionHash: "fake-definition", definition: { id: target.agentId } };
	},
	async runCase({ testCase }) {
		return {
			output: `Answer for ${testCase.id}: refund policy`,
			outcome: "success",
			usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, costUsd: 0.001 },
			trace: [{ sequence: 1, timestamp: Date.now(), type: "run_end", payload: { tool: "lookup" } }],
			transcript: [{ type: "user", content: testCase.input.turns[0]!.content, timestamp: Date.now() }],
			artifacts: { trace: "/tmp/trace.jsonl" },
		};
	},
};

const judge: EvaluationJudge = {
	async judge() {
		return '{"dimensions":[{"dimensionId":"d1","score":4,"reason":"完全准确","confidence":0.9}]}';
	},
};

function makeCase(id: string): DatasetCase {
	return {
		id,
		name: id,
		input: { turns: [{ role: "user", content: "How do refunds work?" }] },
		reference: { expectedOutcome: "解释退款政策" },
		labels: { tags: [] },
		source: { kind: "manual" },
	};
}

function makeDimension(method: ScoreDimension["method"] = "model"): ScoreDimension {
	return {
		id: "d1",
		name: "准确性",
		description: "",
		target: "output",
		method,
		weight: 100,
		scale: { 1: "差", 2: "一般", 3: "好", 4: "优" },
		passScore: 3,
		gate: true,
		requireReason: true,
		requireEvidence: false,
	};
}

async function setup(platform: AgentEvalPlatform, dimensionMethod: ScoreDimension["method"] = "model") {
	const dataset = await platform.createDataset({
		name: "Support",
		description: "",
		tags: [],
		cases: [makeCase("refund")],
	});
	const quality = await platform.createQualityEvaluator({
		name: "质量评分",
		description: "",
		judge: {
			target: { configPath: "/tmp/judge.yaml", agentId: "judge" },
			provider: "test",
			modelId: "judge-model",
			promptVersion: "v1",
		},
		dimensions: [makeDimension(dimensionMethod)],
	});
	const rule = await platform.createRuleEvaluator({
		name: "必含退款",
		description: "",
		ruleType: "required_terms",
		config: { terms: ["refund"] },
	});
	const suite = await platform.createSuite({
		name: "标准",
		qualityEvaluatorId: quality.id,
		ruleEvaluatorIds: [rule.id],
		passLine: 3,
		reviewTriggers: {},
	});
	const task = await platform.createTask({
		name: "任务",
		description: "",
		status: "ready",
		target: { configPath: "/tmp/pi-agent.yaml", agentId: "support" },
		datasetVersionId: dataset.versions[0]!.id,
		suiteId: suite.id,
		execution: { repetitions: 1, concurrency: 1, timeoutMs: 1000, maxInfrastructureRetries: 0 },
		budget: {},
		runGates: {},
	});
	return { dataset, quality, rule, suite, task };
}

describe("AgentEvalPlatform", () => {
	it("完整流程：生成 → 规则+AI 评分 → 自动出最终结论", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		const { task } = await setup(platform);
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		const database = await platform.database();
		expect(database.experiments.find((e) => e.id === experiment.id)?.status).toBe("completed");
		const assessment = database.assessments.find((a) => a.experimentRunId === experiment.id);
		expect(assessment?.rules).toHaveLength(1);
		expect(assessment?.rules[0]?.passed).toBe(true);
		expect(assessment?.ai?.dimensions[0]).toMatchObject({ dimensionId: "d1", score: 4 });
		expect(assessment?.ai?.judge).toMatchObject({ agentId: "judge", modelId: "judge-model", promptVersion: "v1" });
		expect(assessment?.final).toMatchObject({ conclusion: "pass", source: "mixed", score: 4 });
		expect(database.reviewItems).toHaveLength(0);
	});

	it("model_then_human 维度必进人工队列，裁决后人工分覆盖 AI 分", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-review-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		const { task } = await setup(platform, "model_then_human");
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		const pending = await platform.database();
		expect(pending.experiments.find((e) => e.id === experiment.id)?.status).toBe("awaiting_review");
		const assessment = pending.assessments[0]!;
		expect(assessment.ai?.dimensions[0]?.score).toBe(4);
		expect(assessment.final.conclusion).toBe("pending");
		const item = pending.reviewItems[0]!;
		expect(item.mode).toBe("verdict");

		await platform.submitReview(item.id, {
			reviewer: "测试员",
			dimensions: [{ dimensionId: "d1", score: 2, passed: false, reason: "AI 评分偏高", evidence: [] }],
			reason: "存在明显事实错误",
		});
		const completed = await platform.database();
		expect(completed.experiments.find((e) => e.id === experiment.id)?.status).toBe("completed");
		const finalAssessment = completed.assessments[0]!;
		expect(finalAssessment.ai?.dimensions[0]?.score).toBe(4);
		expect(finalAssessment.human?.dimensions[0]?.score).toBe(2);
		expect(finalAssessment.final).toMatchObject({ conclusion: "fail", source: "human", score: 2 });
		expect(finalAssessment.humanHistory).toHaveLength(1);
	});

	it("执行失败的样本标记 execution_failed，不进入评分", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-fail-"));
		const failingRunner: AgentEvaluationRunner = {
			...runner,
			async runCase() {
				return {
					output: undefined,
					outcome: "failed" as const,
					usage: undefined,
					trace: [],
					transcript: [],
					artifacts: {},
				};
			},
		};
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner: failingRunner, judge });
		const { task } = await setup(platform);
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		const database = await platform.database();
		const assessment = database.assessments[0]!;
		expect(assessment.final.conclusion).toBe("execution_failed");
		expect(assessment.ai).toBeUndefined();
		expect(assessment.rules).toHaveLength(0);
	});

	it("批量导入：校验、去重、生成版本与批次记录", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-import-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		const rows = [
			{ question: "如何退款？", expected: "引导退款" },
			{ question: "运费谁承担？", expected: "说明规则" },
			{ question: "如何退款？", expected: "重复行" },
			{ question: "", expected: "空问题" },
		];
		const validation = platform.validateImport({
			rows,
			mapping: { question: "question", expectedOutcome: "expected" },
		});
		expect(validation.stats).toEqual({ total: 4, valid: 2, invalid: 1, duplicate: 1 });
		expect(validation.errors[0]).toMatchObject({ row: 4, reason: "问题列为空" });

		const result = await platform.importDataset({
			name: "导入集",
			fileName: "cases.csv",
			format: "csv",
			rows,
			mapping: { question: "question", expectedOutcome: "expected" },
			publish: true,
		});
		expect(result.dataset.versions[0]?.cases).toHaveLength(2);
		expect(result.batch.stats.valid).toBe(2);
		expect(result.batch.status).toBe("committed");

		// 再次导入相同数据到同一数据集：全部去重
		const again = platform.validateImport({
			rows,
			mapping: { question: "question", expectedOutcome: "expected" },
			existingCases: result.dataset.versions[0]!.cases,
		});
		expect(again.stats.duplicate).toBe(3);
	});

	it("权重合计非 100% 时拒绝创建质量评分器", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-weight-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		await expect(
			platform.createQualityEvaluator({
				name: "坏评分器",
				description: "",
				judge: {
					target: { configPath: "/tmp/j.yaml", agentId: "j" },
					provider: "t",
					modelId: "m",
					promptVersion: "v1",
				},
				dimensions: [{ ...makeDimension(), weight: 50 }],
			}),
		).rejects.toThrow("100%");
	});

	it("resumePending 恢复中断实验时不重复生成/评分", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-resume-"));
		const dataPath = join(root, "data.json");
		let calls = 0;
		const countingRunner: AgentEvaluationRunner = {
			...runner,
			async runCase(options) {
				calls++;
				return await runner.runCase(options);
			},
		};
		const platform = new AgentEvalPlatform({ dataPath, runner: countingRunner, judge });
		const { task } = await setup(platform);
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		// 模拟崩溃：实验停留在 generating（评分未执行），但样本已生成成功
		await new JsonEvalStore(dataPath).update((database) => {
			const current = database.experiments.find((entry) => entry.id === experiment.id)!;
			current.status = "generating";
			current.endedAt = undefined;
			current.error = undefined;
		});
		await platform.resumePending();
		await platform.waitForExperiment(experiment.id);
		const database = await platform.database();
		// 已成功的样本不重跑，评分不重复
		expect(calls).toBe(1);
		expect(database.scoringRuns.filter((entry) => entry.experimentRunId === experiment.id)).toHaveLength(1);
		expect(database.assessments.filter((entry) => entry.experimentRunId === experiment.id)).toHaveLength(1);
	});

	it("人工审核完成后复查运行门槛，未达标的实验标记 failed", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-gate-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		const base = await setup(platform, "model_then_human");
		const task = await platform.createTask({
			name: "带门槛任务",
			description: "",
			status: "ready",
			target: { configPath: "/tmp/pi-agent.yaml", agentId: "support" },
			datasetVersionId: base.dataset.versions[0]!.id,
			suiteId: base.suite.id,
			execution: { repetitions: 1, concurrency: 1, timeoutMs: 1000, maxInfrastructureRetries: 0 },
			budget: {},
			runGates: { minimumPassRate: 0.8 },
		});
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		const pending = await platform.database();
		expect(pending.experiments.find((e) => e.id === experiment.id)?.status).toBe("awaiting_review");
		const item = pending.reviewItems[0]!;
		await platform.submitReview(item.id, {
			reviewer: "测试员",
			dimensions: [{ dimensionId: "d1", score: 2, passed: false, reason: "事实错误", evidence: [] }],
			reason: "裁决不通过",
		});
		const completed = await platform.database();
		const finalExperiment = completed.experiments.find((e) => e.id === experiment.id)!;
		// 通过率 0/1 < 0.8，审核完成后应标记 failed 而不是 completed
		expect(finalExperiment.status).toBe("failed");
		expect(finalExperiment.error?.code).toBe("run_gate_failed");
	});

	it("人工审核通过后复查门槛通过，实验 completed 且清除评分阶段的失败信息", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-gate-pass-"));
		const platform = new AgentEvalPlatform({ dataPath: join(root, "data.json"), runner, judge });
		const base = await setup(platform, "model_then_human");
		const task = await platform.createTask({
			name: "带门槛任务",
			description: "",
			status: "ready",
			target: { configPath: "/tmp/pi-agent.yaml", agentId: "support" },
			datasetVersionId: base.dataset.versions[0]!.id,
			suiteId: base.suite.id,
			execution: { repetitions: 1, concurrency: 1, timeoutMs: 1000, maxInfrastructureRetries: 0 },
			budget: {},
			runGates: { minimumPassRate: 0.8 },
		});
		const experiment = await platform.startExperiment(task.id);
		await platform.waitForExperiment(experiment.id);
		const pending = await platform.database();
		expect(pending.experiments.find((e) => e.id === experiment.id)?.status).toBe("awaiting_review");
		// 待审核期间不应断言门槛失败（未裁决样本不计入通过率）
		expect(pending.experiments.find((e) => e.id === experiment.id)?.error).toBeUndefined();
		const item = pending.reviewItems[0]!;
		await platform.submitReview(item.id, {
			reviewer: "测试员",
			dimensions: [{ dimensionId: "d1", score: 4, passed: true, reason: "质量达标", evidence: [] }],
			reason: "裁决通过",
		});
		const completed = await platform.database();
		const finalExperiment = completed.experiments.find((e) => e.id === experiment.id)!;
		// 通过率 1/1 = 100% >= 0.8：completed 且不再残留失败信息
		expect(finalExperiment.status).toBe("completed");
		expect(finalExperiment.error).toBeUndefined();
	});
});
