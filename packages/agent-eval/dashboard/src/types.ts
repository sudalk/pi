// 与后端 packages/agent-eval/src/types.ts 对齐的前端类型镜像
export type JsonValue = boolean | null | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface DatasetCase {
	id: string;
	name: string;
	input: { turns: Array<{ role: "user"; content: string }> };
	context?: { business?: string; environment?: Record<string, string>; fixture?: string };
	reference?: { expectedOutcome?: string; referenceFacts?: string[] };
	labels: { tags: string[]; difficulty?: "easy" | "medium" | "hard"; risk?: "low" | "medium" | "high" };
	source: { kind: "manual" | "import" | "failed_sample" | "online_sanitized"; ref?: string };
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

export interface ImportBatch {
	id: string;
	datasetId?: string;
	datasetVersionId?: string;
	fileName: string;
	format: "xlsx" | "csv" | "jsonl" | "failed_samples" | "online_sanitized";
	status: "committed" | "failed";
	fieldMapping: Record<string, string>;
	stats: { total: number; valid: number; invalid: number; duplicate: number };
	errors: Array<{ row: number; reason: string }>;
	createdAt: string;
}

export type ScoringMethod = "model" | "human" | "model_then_human";
export type ScoringTarget = "output" | "trace" | "output_and_trace";

export interface ScoreDimension {
	id: string;
	name: string;
	description: string;
	target: ScoringTarget;
	method: ScoringMethod;
	weight: number;
	scale: { 1: string; 2: string; 3: string; 4: string };
	passScore: 1 | 2 | 3 | 4;
	gate: boolean;
	requireReason: boolean;
	requireEvidence: boolean;
}

export interface JudgeConfig {
	target: { configPath: string; agentId: string };
	provider: string;
	modelId: string;
	promptVersion: string;
	customInstructions?: string;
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

export interface SuiteDimensionOverride {
	dimensionId: string;
	weight?: number;
	passScore?: 1 | 2 | 3 | 4;
	gate?: boolean;
}

export interface EvaluationSuite {
	id: string;
	name: string;
	version: number;
	createdAt: string;
	quality?: { evaluatorId: string; name: string; judge: JudgeConfig; dimensions: ScoreDimension[] };
	dimensionOverrides: SuiteDimensionOverride[];
	rules: Array<{ evaluatorId: string; name: string; ruleType: RuleType; config: RuleConfig }>;
	passLine: number;
	reviewTriggers: {
		gateFailed?: boolean;
		aiConfidenceBelow?: number;
		verdictRate?: number;
		samplingRate?: number;
	};
}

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
	execution: { repetitions: number; concurrency: number; timeoutMs: number; maxInfrastructureRetries: number };
	budget: { maxTotalTokens?: number; maxEstimatedCostUsd?: number };
	runGates: { minimumPassRate?: number; maximumPolicyViolationRate?: number; maximumP95LatencyMs?: number };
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

export interface EvalDatabase {
	schemaVersion: number;
	datasets: Dataset[];
	importBatches: ImportBatch[];
	evaluators: Evaluator[];
	suites: EvaluationSuite[];
	tasks: EvalTask[];
	experiments: ExperimentRun[];
	samples: SampleRun[];
	scoringRuns: Array<{ id: string; experimentRunId: string; status: string }>;
	assessments: SampleAssessment[];
	reviewItems: ReviewItem[];
}

export interface AgentCatalogEntry {
	id: string;
	description?: string;
	model: { provider: string; modelId: string };
	tools: string[];
	skillCount: number;
	mcpCount: number;
	subagentCount: number;
	configPath: string;
}
