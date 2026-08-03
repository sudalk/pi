import {
	type Dataset,
	type DatasetCase,
	EVAL_SCHEMA_VERSION,
	type EvalDatabase,
	type EvalTask,
	type EvaluationSuite,
	type Evaluator,
	type ExperimentRun,
	type QualityEvaluator,
	type RuleEvaluator,
	type SampleRun,
	type ScoreDimension,
	type ScoringRun,
} from "./types.ts";

// ---------------------------------------------------------------------------
// v1（旧版）数据形状：0-1 分制、评分器平铺、二元人工复核
// ---------------------------------------------------------------------------

interface LegacyCase {
	id: string;
	name: string;
	splits?: string[];
	tags?: string[];
	difficulty?: "easy" | "medium" | "hard";
	input: { turns: Array<{ role: "user"; content: string }> };
	environment?: { fixture?: string; variables?: Record<string, string> };
	reference?: {
		expectedOutcome?: string;
		requiredFacts?: string[];
		forbiddenContent?: string[];
		expectedTools?: string[];
		expectedSubagents?: string[];
	};
}

interface LegacyDataset {
	id: string;
	name: string;
	description: string;
	tags: string[];
	createdAt: string;
	updatedAt: string;
	versions: Array<{
		id: string;
		version: number;
		status: "draft" | "published";
		contentHash: string;
		createdAt: string;
		cases: LegacyCase[];
	}>;
}

interface LegacyEvaluator {
	id: string;
	name: string;
	type: string;
	createdAt: string;
	version: number;
	config: {
		terms?: string[];
		maximumCalls?: number;
		maximumLatencyMs?: number;
		minimumSuccessRate?: number;
		judgeTarget?: { configPath: string; agentId: string };
		judgeModel?: { provider: string; modelId: string };
		rubric?: string;
		scope?: "output" | "trace" | "output_and_trace";
		passThreshold?: number;
	};
}

interface LegacySuite {
	id: string;
	name: string;
	version: number;
	createdAt: string;
	dimensions: Array<{ id: string; name: string; evaluatorId: string; weight: number; gate?: boolean }>;
	passThreshold: number;
	humanReview: {
		aiConfidenceBelow?: number;
		gateFailed?: boolean;
		randomSampleRate?: number;
	};
}

interface LegacyDatabase {
	datasets?: LegacyDataset[];
	evaluators?: LegacyEvaluator[];
	suites?: LegacySuite[];
	tasks?: EvalTask[];
	experiments?: ExperimentRun[];
	samples?: SampleRun[];
	scoringRuns?: ScoringRun[];
}

function migrateCase(legacy: LegacyCase): DatasetCase {
	return {
		id: legacy.id,
		name: legacy.name,
		input: legacy.input,
		context: legacy.environment
			? { fixture: legacy.environment.fixture, environment: legacy.environment.variables }
			: undefined,
		reference: {
			expectedOutcome: legacy.reference?.expectedOutcome,
			referenceFacts: legacy.reference?.requiredFacts ?? [],
		},
		labels: { tags: legacy.tags ?? [], difficulty: legacy.difficulty },
		source: { kind: "manual" },
	};
}

function legacyPassScore(threshold: number | undefined): 1 | 2 | 3 | 4 {
	const value = threshold ?? 0.75;
	if (value >= 1) return 4;
	if (value >= 0.75) return 3;
	if (value >= 0.5) return 2;
	return 1;
}

function migrateRuleEvaluator(legacy: LegacyEvaluator): RuleEvaluator {
	const base = {
		id: legacy.id,
		name: legacy.name,
		description: "由旧版评分器迁移",
		kind: "rule" as const,
		createdAt: legacy.createdAt,
		version: legacy.version,
	};
	switch (legacy.type) {
		case "required_facts":
			return { ...base, ruleType: "required_terms", config: { terms: legacy.config.terms ?? [] } };
		case "forbidden_content":
			return { ...base, ruleType: "forbidden_content", config: { terms: legacy.config.terms ?? [] } };
		case "latency_limit":
			return { ...base, ruleType: "latency", config: { maximumLatencyMs: legacy.config.maximumLatencyMs ?? 0 } };
		case "trace_tool_sequence":
			return {
				...base,
				ruleType: "tool_requirement",
				config: { terms: legacy.config.terms ?? [], requireSequence: true },
			};
		case "trace_tool_success_rate":
			return {
				...base,
				ruleType: "tool_requirement",
				config: { terms: legacy.config.terms ?? [], minimumSuccessRate: legacy.config.minimumSuccessRate ?? 1 },
			};
		case "trace_call_limit":
			return {
				...base,
				ruleType: "tool_requirement",
				config: { terms: legacy.config.terms ?? [], maximumCalls: legacy.config.maximumCalls ?? 0 },
			};
		default:
			return { ...base, ruleType: "tool_requirement", config: { terms: legacy.config.terms ?? [] } };
	}
}

function migrateQualityEvaluator(legacy: LegacyEvaluator): QualityEvaluator {
	const dimension: ScoreDimension = {
		id: `${legacy.id}-overall`,
		name: "整体质量",
		description: legacy.config.rubric ?? "由旧版 AI 评分器迁移的单维度评分。",
		target: legacy.config.scope ?? "output",
		method: "model",
		weight: 100,
		scale: {
			1: "完全不符合要求，存在严重错误",
			2: "部分符合要求，存在明显问题",
			3: "基本符合要求，仅有少量问题",
			4: "完全符合要求，质量优秀",
		},
		passScore: legacyPassScore(legacy.config.passThreshold),
		gate: false,
		requireReason: true,
		requireEvidence: false,
	};
	return {
		id: legacy.id,
		name: legacy.name,
		description: "由旧版 AI 评分器迁移",
		kind: "quality",
		judge: {
			target: legacy.config.judgeTarget ?? { configPath: "", agentId: "未配置" },
			provider: legacy.config.judgeModel?.provider ?? "unknown",
			modelId: legacy.config.judgeModel?.modelId ?? "unknown",
			promptVersion: "legacy-v1",
			customInstructions: legacy.config.rubric,
		},
		dimensions: [dimension],
		createdAt: legacy.createdAt,
		version: legacy.version,
	};
}

/**
 * 把 v1 数据库迁移到 v2：
 * - 数据集剥离评分配置（forbiddenContent/expectedTools 转为独立规则评分器）
 * - 旧规则评分器映射到新规则类型；旧 ai_rubric 映射为单维度质量评分器
 * - 旧评测标准映射为评分表（质量快照 + 规则快照 + 1-4 通过线）
 * - 旧评分记录与二元复核全部丢弃；样本、trace、运行记录保留
 */
export function migrateLegacyDatabase(raw: unknown): EvalDatabase {
	const legacy = (typeof raw === "object" && raw !== null ? raw : {}) as LegacyDatabase;
	const datasets: Dataset[] = (legacy.datasets ?? []).map((dataset) => ({
		id: dataset.id,
		name: dataset.name,
		description: dataset.description ?? "",
		tags: dataset.tags ?? [],
		createdAt: dataset.createdAt,
		updatedAt: dataset.updatedAt,
		versions: dataset.versions.map((version) => ({ ...version, cases: version.cases.map(migrateCase) })),
	}));

	const evaluators: Evaluator[] = [];
	const qualityIds = new Set<string>();
	for (const legacyEvaluator of legacy.evaluators ?? []) {
		if (legacyEvaluator.type === "ai_rubric") {
			evaluators.push(migrateQualityEvaluator(legacyEvaluator));
			qualityIds.add(legacyEvaluator.id);
		} else {
			evaluators.push(migrateRuleEvaluator(legacyEvaluator));
		}
	}

	// 数据集 case 级评分配置剥离为独立规则评分器，供用户在评测标准中自行挂载
	for (const dataset of legacy.datasets ?? []) {
		const forbidden = new Set<string>();
		const tools = new Set<string>();
		for (const version of dataset.versions) {
			for (const testCase of version.cases) {
				for (const term of testCase.reference?.forbiddenContent ?? []) forbidden.add(term);
				for (const tool of testCase.reference?.expectedTools ?? []) tools.add(tool);
				for (const agent of testCase.reference?.expectedSubagents ?? []) tools.add(agent);
			}
		}
		if (forbidden.size > 0) {
			evaluators.push({
				id: `evaluator_migrated_forbidden_${dataset.id}`,
				name: `迁移：${dataset.name} 禁止内容`,
				description: "由数据集场景中的禁止内容配置迁移而来",
				kind: "rule",
				ruleType: "forbidden_content",
				config: { terms: [...forbidden] },
				createdAt: dataset.updatedAt,
				version: 1,
			});
		}
		if (tools.size > 0) {
			evaluators.push({
				id: `evaluator_migrated_tools_${dataset.id}`,
				name: `迁移：${dataset.name} 期望工具`,
				description: "由数据集场景中的期望工具与子 Agent 配置迁移而来",
				kind: "rule",
				ruleType: "tool_requirement",
				config: { terms: [...tools] },
				createdAt: dataset.updatedAt,
				version: 1,
			});
		}
	}

	const evaluatorById = new Map(evaluators.map((evaluator) => [evaluator.id, evaluator]));
	const suites: EvaluationSuite[] = (legacy.suites ?? []).map((suite) => {
		const qualityDimension = suite.dimensions.find((dimension) => qualityIds.has(dimension.evaluatorId));
		const qualityEvaluator = qualityDimension
			? (evaluatorById.get(qualityDimension.evaluatorId) as QualityEvaluator | undefined)
			: undefined;
		const seenRules = new Set<string>();
		const rules = suite.dimensions
			.filter((dimension) => !qualityIds.has(dimension.evaluatorId))
			.flatMap((dimension) => {
				if (seenRules.has(dimension.evaluatorId)) return [];
				const evaluator = evaluatorById.get(dimension.evaluatorId);
				if (!evaluator || evaluator.kind !== "rule") return [];
				seenRules.add(evaluator.id);
				return [
					{
						evaluatorId: evaluator.id,
						name: evaluator.name,
						ruleType: evaluator.ruleType,
						config: evaluator.config,
					},
				];
			});
		return {
			id: suite.id,
			name: suite.name,
			version: suite.version,
			createdAt: suite.createdAt,
			quality: qualityEvaluator
				? {
						evaluatorId: qualityEvaluator.id,
						name: qualityEvaluator.name,
						judge: qualityEvaluator.judge,
						dimensions: qualityEvaluator.dimensions,
					}
				: undefined,
			dimensionOverrides: qualityDimension
				? [
						{
							dimensionId: `${qualityDimension.evaluatorId}-overall`,
							gate: qualityDimension.gate ?? false,
						},
					]
				: [],
			rules,
			passLine: Math.min(4, Math.max(1, Math.round(suite.passThreshold * 4 * 10) / 10)),
			reviewTriggers: {
				gateFailed: suite.humanReview.gateFailed,
				aiConfidenceBelow: suite.humanReview.aiConfidenceBelow,
				samplingRate: suite.humanReview.randomSampleRate,
			},
		};
	});

	return {
		schemaVersion: EVAL_SCHEMA_VERSION,
		datasets,
		importBatches: [],
		evaluators,
		suites,
		tasks: legacy.tasks ?? [],
		experiments: legacy.experiments ?? [],
		samples: legacy.samples ?? [],
		scoringRuns: legacy.scoringRuns ?? [],
		assessments: [],
		reviewItems: [],
	};
}
