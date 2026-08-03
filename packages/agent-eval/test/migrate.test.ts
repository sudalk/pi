import { describe, expect, it } from "vitest";
import { migrateLegacyDatabase } from "../src/migrate.ts";
import { EVAL_SCHEMA_VERSION, type QualityEvaluator, type RuleEvaluator } from "../src/types.ts";

describe("migrateLegacyDatabase", () => {
	it("把 v1 数据映射到 v2，丢弃评分与复核，保留样本", () => {
		const legacy = {
			datasets: [
				{
					id: "dataset_1",
					name: "客服集",
					description: "",
					tags: ["客服"],
					createdAt: "2024-01-01T00:00:00Z",
					updatedAt: "2024-01-01T00:00:00Z",
					versions: [
						{
							id: "dv_1",
							version: 1,
							status: "published",
							contentHash: "h",
							createdAt: "2024-01-01T00:00:00Z",
							cases: [
								{
									id: "case_1",
									name: "退款",
									splits: ["regression"],
									tags: ["退款"],
									difficulty: "medium",
									input: { turns: [{ role: "user", content: "怎么退款" }] },
									reference: {
										expectedOutcome: "引导退款",
										requiredFacts: ["7 天内"],
										forbiddenContent: ["保证退款"],
										expectedTools: ["query_order"],
									},
								},
							],
						},
					],
				},
			],
			evaluators: [
				{
					id: "ev_rule",
					name: "必含关键词",
					type: "required_facts",
					createdAt: "2024-01-01T00:00:00Z",
					version: 1,
					config: { terms: ["退款"], passThreshold: 1 },
				},
				{
					id: "ev_ai",
					name: "AI 质量",
					type: "ai_rubric",
					createdAt: "2024-01-01T00:00:00Z",
					version: 1,
					config: {
						rubric: "回答准确",
						scope: "output",
						passThreshold: 0.8,
						judgeTarget: { configPath: "/tmp/j.yaml", agentId: "judge" },
						judgeModel: { provider: "deepseek", modelId: "v4" },
					},
				},
			],
			suites: [
				{
					id: "suite_1",
					name: "旧标准",
					version: 1,
					createdAt: "2024-01-01T00:00:00Z",
					dimensions: [
						{ id: "d1", name: "必含", evaluatorId: "ev_rule", weight: 1, gate: true },
						{ id: "d2", name: "AI", evaluatorId: "ev_ai", weight: 2 },
					],
					passThreshold: 0.8,
					humanReview: { gateFailed: true, aiConfidenceBelow: 0.7 },
				},
			],
			tasks: [],
			experiments: [],
			samples: [{ id: "sample_1" }],
			scoringRuns: [],
			scores: [{ id: "score_1", value: 0.9 }],
			queues: [{ id: "queue_1" }],
			reviewItems: [{ id: "review_1", annotation: { value: 1 } }],
		};
		const migrated = migrateLegacyDatabase(legacy);
		expect(migrated.schemaVersion).toBe(EVAL_SCHEMA_VERSION);

		// 数据集：剥离评分配置，保留参考事实
		const migratedCase = migrated.datasets[0]!.versions[0]!.cases[0]!;
		expect(migratedCase.reference?.referenceFacts).toEqual(["7 天内"]);
		expect(migratedCase.reference?.expectedOutcome).toBe("引导退款");
		expect(migratedCase.labels).toMatchObject({ tags: ["退款"], difficulty: "medium" });
		expect("forbiddenContent" in (migratedCase.reference ?? {})).toBe(false);

		// 评分器：规则映射 + ai_rubric 变单维度质量评分器 + 数据集禁止内容剥离
		const rule = migrated.evaluators.find((e) => e.id === "ev_rule") as RuleEvaluator;
		expect(rule).toMatchObject({ kind: "rule", ruleType: "required_terms" });
		const quality = migrated.evaluators.find((e) => e.id === "ev_ai") as QualityEvaluator;
		expect(quality.kind).toBe("quality");
		expect(quality.dimensions).toHaveLength(1);
		expect(quality.dimensions[0]).toMatchObject({ weight: 100, method: "model", passScore: 3 });
		expect(quality.judge).toMatchObject({ provider: "deepseek", modelId: "v4" });
		const datasetRule = migrated.evaluators.find(
			(e) => e.id === "evaluator_migrated_forbidden_dataset_1",
		) as RuleEvaluator;
		expect(datasetRule).toMatchObject({ ruleType: "forbidden_content", config: { terms: ["保证退款"] } });

		// 评测标准：规则快照 + 质量快照 + 0-1 通过线映射到 1-4
		const suite = migrated.suites[0]!;
		expect(suite.rules).toHaveLength(1);
		expect(suite.quality?.evaluatorId).toBe("ev_ai");
		expect(suite.passLine).toBeCloseTo(3.2);
		expect(suite.reviewTriggers).toMatchObject({ gateFailed: true, aiConfidenceBelow: 0.7 });

		// 样本保留，评分与复核丢弃
		expect(migrated.samples).toHaveLength(1);
		expect(migrated.assessments).toEqual([]);
		expect(migrated.reviewItems).toEqual([]);
	});
});
