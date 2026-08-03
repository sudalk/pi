export type JsonPrimitive = boolean | null | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Dataset：只保存评测输入与参考事实，不保存评分逻辑
// ---------------------------------------------------------------------------

export type DatasetSourceKind = "manual" | "import" | "failed_sample" | "online_sanitized";

export interface DatasetCase {
	id: string;
	name: string;
	input: { turns: Array<{ role: "user"; content: string }> };
	context?: {
		business?: string;
		environment?: Record<string, string>;
		fixture?: string;
	};
	reference?: {
		expectedOutcome?: string;
		referenceFacts?: string[];
	};
	labels: {
		tags: string[];
		difficulty?: "easy" | "medium" | "hard";
		risk?: "low" | "medium" | "high";
	};
	source: { kind: DatasetSourceKind; ref?: string };
}

export interface DatasetVersion {
	id: string;
	version: number;
	status: "draft" | "published";
	contentHash: string;
	createdAt: string;
	cases: DatasetCase[];
}

export interface Dataset {
	id: string;
	name: string;
	description: string;
	tags: string[];
	createdAt: string;
	updatedAt: string;
	versions: DatasetVersion[];
}

// ---------------------------------------------------------------------------
// Import：批量导入批次
// ---------------------------------------------------------------------------

export type ImportFormat = "xlsx" | "csv" | "jsonl" | "failed_samples" | "online_sanitized";

export interface ImportFieldMapping {
	question?: string;
	context?: string;
	expectedOutcome?: string;
	referenceFacts?: string;
	tags?: string;
	difficulty?: string;
	risk?: string;
	name?: string;
}

export interface ImportRowError {
	row: number;
	reason: string;
}

export interface ImportStats {
	total: number;
	valid: number;
	invalid: number;
	duplicate: number;
}

export interface ImportBatch {
	id: string;
	datasetId?: string;
	datasetVersionId?: string;
	fileName: string;
	format: ImportFormat;
	status: "committed" | "failed";
	fieldMapping: ImportFieldMapping;
	stats: ImportStats;
	errors: ImportRowError[];
	createdAt: string;
}

// ---------------------------------------------------------------------------
// Evaluator：结果质量评分器（多维度）与规则评分器（硬性判断）
// ---------------------------------------------------------------------------

export type ScoringMethod = "model" | "human" | "model_then_human" | "rule";
export type ScoringTarget = "output" | "trace" | "output_and_trace";

export interface ScoreDimension {
	id: string;
	name: string;
	description: string;
	target: ScoringTarget;
	method: Exclude<ScoringMethod, "rule">;
	weight: number;
	scale: { 1: string; 2: string; 3: string; 4: string };
	passScore: 1 | 2 | 3 | 4;
	gate: boolean;
	requireReason: boolean;
	requireEvidence: boolean;
}

export interface JudgeTarget {
	configPath: string;
	agentId: string;
}

export interface JudgeConfig {
	target: JudgeTarget;
	provider: string;
	modelId: string;
	promptVersion: string;
	customInstructions?: string;
}

export interface QualityEvaluator {
	id: string;
	name: string;
	description: string;
	kind: "quality";
	judge: JudgeConfig;
	dimensions: ScoreDimension[];
	createdAt: string;
	version: number;
}

export type RuleType =
	| "forbidden_content"
	| "required_terms"
	| "format_check"
	| "required_fields"
	| "tool_requirement"
	| "latency"
	| "token_budget"
	| "cost_budget";

export interface RuleConfig {
	terms?: string[];
	pattern?: string;
	fields?: string[];
	maximumLatencyMs?: number;
	maxTotalTokens?: number;
	maxCostUsd?: number;
	maximumCalls?: number;
	minimumSuccessRate?: number;
	requireSequence?: boolean;
}

export interface RuleEvaluator {
	id: string;
	name: string;
	description: string;
	kind: "rule";
	ruleType: RuleType;
	config: RuleConfig;
	createdAt: string;
	version: number;
}

export type Evaluator = QualityEvaluator | RuleEvaluator;

// ---------------------------------------------------------------------------
// Suite：评测标准 = 评分表
// ---------------------------------------------------------------------------

export interface SuiteDimensionOverride {
	dimensionId: string;
	weight?: number;
	passScore?: 1 | 2 | 3 | 4;
	gate?: boolean;
}

export interface QualitySnapshot {
	evaluatorId: string;
	name: string;
	judge: JudgeConfig;
	dimensions: ScoreDimension[];
}

export interface RuleSnapshot {
	evaluatorId: string;
	name: string;
	ruleType: RuleType;
	config: RuleConfig;
}

export interface ReviewTriggers {
	gateFailed?: boolean;
	aiConfidenceBelow?: number;
	verdictRate?: number;
	samplingRate?: number;
}

export interface EvaluationSuite {
	id: string;
	name: string;
	version: number;
	createdAt: string;
	quality?: QualitySnapshot;
	dimensionOverrides: SuiteDimensionOverride[];
	rules: RuleSnapshot[];
	passLine: number;
	reviewTriggers: ReviewTriggers;
}

// ---------------------------------------------------------------------------
// Task / Experiment / Sample
// ---------------------------------------------------------------------------

export interface AgentTarget {
	configPath: string;
	agentId: string;
	cwd?: string;
}

export interface EvalTask {
	id: string;
	name: string;
	description: string;
	status: "draft" | "ready" | "archived";
	createdAt: string;
	updatedAt: string;
	target: AgentTarget;
	datasetVersionId: string;
	suiteId: string;
	execution: {
		repetitions: number;
		concurrency: number;
		timeoutMs: number;
		maxInfrastructureRetries: number;
	};
	budget: { maxTotalTokens?: number; maxEstimatedCostUsd?: number };
	runGates: { minimumPassRate?: number; maximumPolicyViolationRate?: number; maximumP95LatencyMs?: number };
}

export interface TargetSnapshot {
	target: AgentTarget;
	definitionHash: string;
	definition: JsonValue;
}

export interface ExperimentRun {
	id: string;
	taskId: string;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	status:
		| "queued"
		| "preparing"
		| "generating"
		| "generated"
		| "scoring"
		| "awaiting_review"
		| "completed"
		| "failed"
		| "canceled";
	taskSnapshot: EvalTask;
	targetSnapshot?: TargetSnapshot;
	datasetVersionId: string;
	suiteId: string;
	error?: { code: string; message: string };
}

export interface UsageSummary {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	costUsd: number;
}

export interface TraceEvent {
	sequence: number;
	timestamp: number;
	type: string;
	payload: JsonValue;
	agentId?: string;
	parentRunId?: string;
	runId?: string;
	sessionId?: string;
}

export interface SampleRun {
	id: string;
	experimentRunId: string;
	caseId: string;
	repetition: number;
	attempt: number;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	status: "queued" | "running" | "succeeded" | "failed" | "canceled";
	output?: string;
	outcome?: "success" | "failed" | "aborted";
	usage?: UsageSummary;
	trace: TraceEvent[];
	transcript: Array<{ type: "assistant" | "tool_result" | "user"; content: string; timestamp: number }>;
	artifacts: Record<string, string>;
	error?: { code: string; message: string };
}

export interface ScoringRun {
	id: string;
	experimentRunId: string;
	suiteId: string;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	status: "queued" | "running" | "completed" | "failed";
	sampleRunIds: string[];
	error?: { code: string; message: string };
}

// ---------------------------------------------------------------------------
// Assessment：规则 / AI / 人工 / 最终 四份评分独立保存
// ---------------------------------------------------------------------------

export interface DimensionScore {
	dimensionId: string;
	score: number | null;
	passed: boolean;
	reason?: string;
	evidence: Array<{ type: string; ref: string }>;
	confidence?: number;
}

export interface RuleResult {
	ruleId: string;
	name: string;
	ruleType: RuleType;
	passed: boolean;
	detail: string;
}

export interface AiAssessment {
	dimensions: DimensionScore[];
	weighted: number;
	judge: { agentId: string; provider: string; modelId: string; promptVersion: string };
	rawResponse: string;
	createdAt: string;
}

export interface HumanAssessment {
	mode: "verdict" | "sampling";
	reviewer: string;
	dimensions: DimensionScore[];
	weighted: number;
	reason: string;
	createdAt: string;
}

export interface FinalResult {
	score: number | null;
	passed: boolean;
	conclusion: "pass" | "fail" | "execution_failed" | "pending";
	source: "rule" | "ai" | "human" | "mixed" | "none";
	failedRules: number;
	concludedAt?: string;
}

export interface SampleAssessment {
	id: string;
	sampleRunId: string;
	experimentRunId: string;
	suiteId: string;
	rules: RuleResult[];
	ai?: AiAssessment;
	human?: HumanAssessment;
	humanHistory: HumanAssessment[];
	final: FinalResult;
	updatedAt: string;
}

// ---------------------------------------------------------------------------
// Review：人工审核（裁决 / 抽检）
// ---------------------------------------------------------------------------

export interface ReviewItem {
	id: string;
	sampleRunId: string;
	experimentRunId: string;
	mode: "verdict" | "sampling";
	status: "open" | "reserved" | "completed" | "skipped" | "reassigned" | "escalated";
	reviewer?: string;
	note?: string;
	createdAt: string;
	completedAt?: string;
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

export const EVAL_SCHEMA_VERSION = 2;

export interface EvalDatabase {
	schemaVersion: number;
	datasets: Dataset[];
	importBatches: ImportBatch[];
	evaluators: Evaluator[];
	suites: EvaluationSuite[];
	tasks: EvalTask[];
	experiments: ExperimentRun[];
	samples: SampleRun[];
	scoringRuns: ScoringRun[];
	assessments: SampleAssessment[];
	reviewItems: ReviewItem[];
}

export interface PlatformEvent {
	type:
		| "experiment_progress"
		| "experiment_updated"
		| "sample_updated"
		| "scoring_updated"
		| "review_created"
		| "review_updated";
	experimentRunId?: string;
	payload: JsonValue;
}
