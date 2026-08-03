import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { type AgentEvaluationRunner, CustomAgentJudge, CustomAgentRunner } from "./custom-agent-adapter.ts";
import {
	buildJudgePrompt,
	type EvaluationJudge,
	evaluateRule,
	JUDGE_PROMPT_VERSION,
	type ParsedJudgeResult,
	parseJudgeResponse,
	weightedAverage,
} from "./evaluators.ts";
import { JsonEvalStore } from "./store.ts";
import type {
	Dataset,
	DatasetCase,
	DatasetVersion,
	DimensionScore,
	EvalDatabase,
	EvalTask,
	EvaluationSuite,
	ExperimentRun,
	FinalResult,
	HumanAssessment,
	ImportBatch,
	ImportFieldMapping,
	ImportFormat,
	ImportRowError,
	PlatformEvent,
	QualityEvaluator,
	ReviewItem,
	RuleEvaluator,
	SampleAssessment,
	SampleRun,
	ScoreDimension,
	ScoringRun,
} from "./types.ts";

type NewDataset = Omit<Dataset, "createdAt" | "id" | "updatedAt" | "versions"> & { cases: DatasetCase[] };
type NewTask = Omit<EvalTask, "createdAt" | "id" | "updatedAt">;

function now(): string {
	return new Date().toISOString();
}

function id(prefix: string): string {
	return `${prefix}_${randomUUID()}`;
}

function stableJson(value: unknown): string {
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
	if (typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
			.join(",")}}`;
	}
	return JSON.stringify(String(value));
}

function hash(value: unknown): string {
	let result = 2166136261;
	for (const character of stableJson(value)) result = Math.imul(result ^ character.charCodeAt(0), 16777619);
	return `fnv1a-${(result >>> 0).toString(16)}`;
}

function getById<T extends { id: string }>(items: T[], entity: string, entityId: string): T {
	const item = items.find((candidate) => candidate.id === entityId);
	if (!item) throw new Error(`${entity} ${entityId} was not found`);
	return item;
}

async function withConcurrency<T>(jobs: Array<() => Promise<T>>, maximum: number): Promise<T[]> {
	const results: T[] = new Array(jobs.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			const index = next++;
			if (index >= jobs.length) return;
			results[index] = await jobs[index]!();
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(maximum, jobs.length)) }, () => worker()));
	return results;
}

function text(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (typeof value === "number") return String(value);
	return "";
}

function listText(value: unknown): string[] {
	if (Array.isArray(value)) return value.map((entry) => text(entry)).filter(Boolean);
	return text(value)
		.split(/[，,;；\n]/)
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function caseDedupeKey(testCase: DatasetCase): string {
	return testCase.input.turns.map((turn) => turn.content).join("\n–––\n");
}

export interface ImportValidation {
	cases: DatasetCase[];
	stats: ImportBatch["stats"];
	errors: ImportRowError[];
}

export class AgentEvalPlatform {
	private readonly events = new EventEmitter();
	private readonly runner: AgentEvaluationRunner;
	private readonly judge: EvaluationJudge;
	private readonly activeExperiments = new Map<string, Promise<void>>();

	constructor(options: { dataPath: string; runner?: AgentEvaluationRunner; judge?: EvaluationJudge }) {
		this.store = new JsonEvalStore(options.dataPath);
		this.runner = options.runner ?? new CustomAgentRunner();
		this.judge = options.judge ?? new CustomAgentJudge();
	}

	private readonly store: JsonEvalStore;

	async database(): Promise<EvalDatabase> {
		return await this.store.read();
	}

	subscribe(listener: (event: PlatformEvent) => void): () => void {
		this.events.on("platform", listener);
		return () => this.events.off("platform", listener);
	}

	// -----------------------------------------------------------------------
	// Dataset
	// -----------------------------------------------------------------------

	async createDataset(input: NewDataset): Promise<Dataset> {
		if (input.cases.length === 0) throw new Error("A dataset must contain at least one case");
		const timestamp = now();
		const dataset: Dataset = {
			id: id("dataset"),
			name: input.name,
			description: input.description,
			tags: input.tags,
			createdAt: timestamp,
			updatedAt: timestamp,
			versions: [
				{
					id: id("dataset_version"),
					version: 1,
					status: "published",
					contentHash: hash(input.cases),
					createdAt: timestamp,
					cases: input.cases,
				},
			],
		};
		return await this.store.update((database) => {
			database.datasets.push(dataset);
			return dataset;
		});
	}

	async addDatasetVersion(datasetId: string, cases: DatasetCase[], publish = false): Promise<DatasetVersion> {
		if (cases.length === 0) throw new Error("A dataset version must contain at least one case");
		return await this.store.update((database) => {
			const dataset = getById(database.datasets, "Dataset", datasetId);
			const version: DatasetVersion = {
				id: id("dataset_version"),
				version: Math.max(0, ...dataset.versions.map((entry) => entry.version)) + 1,
				status: publish ? "published" : "draft",
				contentHash: hash(cases),
				createdAt: now(),
				cases,
			};
			dataset.versions.push(version);
			dataset.updatedAt = now();
			return version;
		});
	}

	async publishDatasetVersion(datasetId: string, versionId: string): Promise<DatasetVersion> {
		return await this.store.update((database) => {
			const dataset = getById(database.datasets, "Dataset", datasetId);
			const version = dataset.versions.find((entry) => entry.id === versionId);
			if (!version) throw new Error(`Dataset version ${versionId} was not found`);
			version.status = "published";
			dataset.updatedAt = now();
			return version;
		});
	}

	// -----------------------------------------------------------------------
	// Import
	// -----------------------------------------------------------------------

	/**
	 * 把前端解析好的行记录按字段映射转成测试用例，并做格式校验与去重。
	 * 纯函数式校验，不写入任何数据。
	 */
	validateImport(options: {
		rows: Array<Record<string, unknown>>;
		mapping: ImportFieldMapping;
		existingCases?: DatasetCase[];
		source?: DatasetCase["source"];
	}): ImportValidation {
		const { rows, mapping } = options;
		if (!mapping.question) throw new Error("字段映射至少需要包含「问题」列");
		const errors: ImportRowError[] = [];
		const cases: DatasetCase[] = [];
		const seen = new Set<string>();
		for (const key of options.existingCases?.map(caseDedupeKey) ?? []) seen.add(key);
		let duplicate = 0;
		rows.forEach((row, index) => {
			const rowNumber = index + 1;
			const question = text(row[mapping.question!]);
			if (!question) {
				errors.push({ row: rowNumber, reason: "问题列为空" });
				return;
			}
			const difficulty = mapping.difficulty ? text(row[mapping.difficulty]) : "";
			const risk = mapping.risk ? text(row[mapping.risk]) : "";
			const testCase: DatasetCase = {
				id: id("case"),
				name: (mapping.name ? text(row[mapping.name]) : "") || question.slice(0, 30) || `导入场景 ${rowNumber}`,
				input: { turns: [{ role: "user", content: question }] },
				context:
					mapping.context && text(row[mapping.context]) ? { business: text(row[mapping.context]) } : undefined,
				reference: {
					expectedOutcome: mapping.expectedOutcome ? text(row[mapping.expectedOutcome]) || undefined : undefined,
					referenceFacts: mapping.referenceFacts ? listText(row[mapping.referenceFacts]) : [],
				},
				labels: {
					tags: mapping.tags ? listText(row[mapping.tags]) : [],
					difficulty: ["easy", "medium", "hard"].includes(difficulty)
						? (difficulty as DatasetCase["labels"]["difficulty"])
						: undefined,
					risk: ["low", "medium", "high"].includes(risk) ? (risk as DatasetCase["labels"]["risk"]) : undefined,
				},
				source: options.source ?? { kind: "import" },
			};
			const key = caseDedupeKey(testCase);
			if (seen.has(key)) {
				duplicate++;
				return;
			}
			seen.add(key);
			cases.push(testCase);
		});
		return {
			cases,
			errors,
			stats: { total: rows.length, valid: cases.length, invalid: errors.length, duplicate },
		};
	}

	async importDataset(options: {
		datasetId?: string;
		name?: string;
		description?: string;
		tags?: string[];
		fileName: string;
		format: ImportFormat;
		rows: Array<Record<string, unknown>>;
		mapping: ImportFieldMapping;
		publish: boolean;
	}): Promise<{ batch: ImportBatch; dataset: Dataset; version: DatasetVersion }> {
		const database = await this.store.read();
		const existing = options.datasetId ? getById(database.datasets, "Dataset", options.datasetId) : undefined;
		const existingCases = existing?.versions.flatMap((version) => version.cases) ?? [];
		const validation = this.validateImport({ rows: options.rows, mapping: options.mapping, existingCases });
		if (validation.cases.length === 0) {
			const batch: ImportBatch = {
				id: id("import"),
				datasetId: options.datasetId,
				fileName: options.fileName,
				format: options.format,
				status: "failed",
				fieldMapping: options.mapping,
				stats: validation.stats,
				errors: validation.errors,
				createdAt: now(),
			};
			await this.store.update((state) => {
				state.importBatches.push(batch);
			});
			throw new Error(`导入失败：${validation.stats.total} 行数据全部无效或重复`);
		}
		if (existing) {
			const base = existing.versions.at(-1)?.cases ?? [];
			const version = await this.addDatasetVersion(existing.id, [...base, ...validation.cases], options.publish);
			const batch: ImportBatch = {
				id: id("import"),
				datasetId: existing.id,
				datasetVersionId: version.id,
				fileName: options.fileName,
				format: options.format,
				status: "committed",
				fieldMapping: options.mapping,
				stats: validation.stats,
				errors: validation.errors,
				createdAt: now(),
			};
			await this.store.update((state) => {
				state.importBatches.push(batch);
			});
			const dataset = getById((await this.store.read()).datasets, "Dataset", existing.id);
			return { batch, dataset, version };
		}
		if (!options.name?.trim()) throw new Error("新建数据集必须填写名称");
		const dataset = await this.createDataset({
			name: options.name.trim(),
			description: options.description?.trim() ?? "",
			tags: options.tags ?? [],
			cases: validation.cases,
		});
		let version = dataset.versions[0]!;
		if (!options.publish) {
			await this.store.update((state) => {
				const current = getById(state.datasets, "Dataset", dataset.id);
				current.versions[0]!.status = "draft";
			});
			version = { ...version, status: "draft" };
		}
		const batch: ImportBatch = {
			id: id("import"),
			datasetId: dataset.id,
			datasetVersionId: version.id,
			fileName: options.fileName,
			format: options.format,
			status: "committed",
			fieldMapping: options.mapping,
			stats: validation.stats,
			errors: validation.errors,
			createdAt: now(),
		};
		await this.store.update((state) => {
			state.importBatches.push(batch);
		});
		return { batch, dataset: { ...dataset, versions: [version] }, version };
	}

	/** 从历史运行的失败样本导入为数据集新版本 */
	async importFailedSamples(options: {
		datasetId: string;
		experimentRunId: string;
		sampleIds?: string[];
		publish?: boolean;
	}): Promise<{ batch: ImportBatch; version: DatasetVersion }> {
		const database = await this.store.read();
		const dataset = getById(database.datasets, "Dataset", options.datasetId);
		const experiment = getById(database.experiments, "Experiment", options.experimentRunId);
		const sourceVersion = this.lookupDatasetVersion(database, experiment.datasetVersionId);
		const failed = database.samples.filter(
			(sample) =>
				sample.experimentRunId === experiment.id &&
				sample.status === "failed" &&
				(!options.sampleIds || options.sampleIds.includes(sample.id)),
		);
		if (failed.length === 0) throw new Error("该运行没有失败的样本可以导入");
		const rows = failed.map((sample) => {
			const testCase = sourceVersion.cases.find((entry) => entry.id === sample.caseId);
			return {
				question: testCase?.input.turns.map((turn) => turn.content).join("\n") ?? "",
				name: `${testCase?.name ?? "失败样本"}（重跑）`,
				tags: [...(testCase?.labels.tags ?? []), "失败回归"].join("，"),
				context: testCase?.context?.business ?? "",
				expectedOutcome: testCase?.reference?.expectedOutcome ?? "",
			};
		});
		const validation = this.validateImport({
			rows,
			mapping: {
				question: "question",
				name: "name",
				tags: "tags",
				context: "context",
				expectedOutcome: "expectedOutcome",
			},
			existingCases: dataset.versions.flatMap((version) => version.cases),
			source: { kind: "failed_sample", ref: experiment.id },
		});
		if (validation.cases.length === 0) throw new Error("失败样本与现有数据全部重复，没有可导入的内容");
		const base = dataset.versions.at(-1)?.cases ?? [];
		const version = await this.addDatasetVersion(
			dataset.id,
			[...base, ...validation.cases],
			options.publish ?? false,
		);
		const batch: ImportBatch = {
			id: id("import"),
			datasetId: dataset.id,
			datasetVersionId: version.id,
			fileName: `failed-samples-${experiment.id}`,
			format: "failed_samples",
			status: "committed",
			fieldMapping: {},
			stats: validation.stats,
			errors: validation.errors,
			createdAt: now(),
		};
		await this.store.update((state) => {
			state.importBatches.push(batch);
		});
		return { batch, version };
	}

	// -----------------------------------------------------------------------
	// Evaluator / Suite
	// -----------------------------------------------------------------------

	async createQualityEvaluator(
		input: Omit<QualityEvaluator, "createdAt" | "id" | "kind" | "version">,
	): Promise<QualityEvaluator> {
		this.assertDimensions(input.dimensions);
		const evaluator: QualityEvaluator = {
			...input,
			kind: "quality",
			id: id("evaluator"),
			createdAt: now(),
			version: 1,
		};
		return await this.store.update((database) => {
			database.evaluators.push(evaluator);
			return evaluator;
		});
	}

	async createRuleEvaluator(
		input: Omit<RuleEvaluator, "createdAt" | "id" | "kind" | "version">,
	): Promise<RuleEvaluator> {
		const evaluator: RuleEvaluator = {
			...input,
			kind: "rule",
			id: id("evaluator"),
			createdAt: now(),
			version: 1,
		};
		return await this.store.update((database) => {
			database.evaluators.push(evaluator);
			return evaluator;
		});
	}

	private assertDimensions(dimensions: ScoreDimension[]): void {
		if (dimensions.length === 0) throw new Error("结果质量评分器至少需要一个评分维度");
		const names = new Set<string>();
		for (const dimension of dimensions) {
			if (!dimension.name.trim()) throw new Error("维度名称不能为空");
			if (names.has(dimension.name)) throw new Error(`维度名称重复：${dimension.name}`);
			names.add(dimension.name);
			for (const level of [1, 2, 3, 4] as const) {
				if (!dimension.scale[level]?.trim()) throw new Error(`维度「${dimension.name}」缺少 ${level} 分标准`);
			}
		}
		const totalWeight = dimensions.reduce((total, dimension) => total + dimension.weight, 0);
		if (Math.abs(totalWeight - 100) > 0.001) throw new Error(`维度权重合计必须为 100%，当前为 ${totalWeight}%`);
	}

	async createSuite(input: {
		name: string;
		qualityEvaluatorId?: string;
		dimensionOverrides?: EvaluationSuite["dimensionOverrides"];
		ruleEvaluatorIds?: string[];
		passLine: number;
		reviewTriggers?: EvaluationSuite["reviewTriggers"];
	}): Promise<EvaluationSuite> {
		if (input.passLine < 1 || input.passLine > 4) throw new Error("综合通过线必须在 1 到 4 之间");
		const suite: EvaluationSuite = await this.store.update((database) => {
			const quality = input.qualityEvaluatorId
				? (() => {
						const evaluator = getById(database.evaluators, "Evaluator", input.qualityEvaluatorId!);
						if (evaluator.kind !== "quality")
							throw new Error(`Evaluator ${evaluator.id} is not a quality evaluator`);
						return {
							evaluatorId: evaluator.id,
							name: evaluator.name,
							judge: evaluator.judge,
							dimensions: evaluator.dimensions,
						};
					})()
				: undefined;
			const rules = (input.ruleEvaluatorIds ?? []).map((evaluatorId) => {
				const evaluator = getById(database.evaluators, "Evaluator", evaluatorId);
				if (evaluator.kind !== "rule") throw new Error(`Evaluator ${evaluator.id} is not a rule evaluator`);
				return {
					evaluatorId: evaluator.id,
					name: evaluator.name,
					ruleType: evaluator.ruleType,
					config: evaluator.config,
				};
			});
			if (!quality && rules.length === 0) throw new Error("评测标准至少需要一个评分维度或一条规则");
			const created: EvaluationSuite = {
				id: id("suite"),
				name: input.name,
				version: 1,
				createdAt: now(),
				quality,
				dimensionOverrides: input.dimensionOverrides ?? [],
				rules,
				passLine: input.passLine,
				reviewTriggers: input.reviewTriggers ?? {},
			};
			database.suites.push(created);
			return created;
		});
		return suite;
	}

	async createTask(input: NewTask): Promise<EvalTask> {
		const task: EvalTask = { ...input, id: id("task"), createdAt: now(), updatedAt: now() };
		return await this.store.update((database) => {
			this.lookupDatasetVersion(database, task.datasetVersionId);
			getById(database.suites, "Suite", task.suiteId);
			database.tasks.push(task);
			return task;
		});
	}

	// -----------------------------------------------------------------------
	// Experiment generation（与上一版一致）
	// -----------------------------------------------------------------------

	async startExperiment(taskId: string): Promise<ExperimentRun> {
		const database = await this.store.read();
		const task = getById(database.tasks, "Task", taskId);
		if (task.status !== "ready") throw new Error(`Task ${taskId} is not ready`);
		const experiment: ExperimentRun = {
			id: id("experiment"),
			taskId: task.id,
			createdAt: now(),
			status: "queued",
			taskSnapshot: structuredClone(task),
			datasetVersionId: task.datasetVersionId,
			suiteId: task.suiteId,
		};
		await this.store.update((state) => {
			state.experiments.push(experiment);
		});
		this.startBackground(experiment.id);
		return experiment;
	}

	async resumePending(): Promise<void> {
		const database = await this.store.read();
		for (const experiment of database.experiments) {
			if (["queued", "preparing", "generating", "generated", "scoring"].includes(experiment.status)) {
				this.startBackground(experiment.id);
			}
		}
	}

	async waitForExperiment(experimentId: string): Promise<void> {
		await this.activeExperiments.get(experimentId);
	}

	private startBackground(experimentId: string): void {
		if (this.activeExperiments.has(experimentId)) return;
		const execution = this.executeExperiment(experimentId).finally(() => this.activeExperiments.delete(experimentId));
		this.activeExperiments.set(experimentId, execution);
	}

	private async executeExperiment(experimentId: string): Promise<void> {
		try {
			await this.updateExperiment(experimentId, (experiment) => {
				experiment.status = "preparing";
				experiment.startedAt ??= now();
			});
			const before = await this.store.read();
			const experiment = getById(before.experiments, "Experiment", experimentId);
			const targetSnapshot = await this.runner.snapshot(experiment.taskSnapshot.target);
			await this.updateExperiment(experimentId, (current) => {
				current.targetSnapshot = targetSnapshot;
				current.status = "generating";
			});
			const state = await this.store.read();
			const current = getById(state.experiments, "Experiment", experimentId);
			const version = this.lookupDatasetVersion(state, current.datasetVersionId);
			const samples = await this.createSamples(current, version);
			await withConcurrency(
				samples.map((sample) => async () => await this.generateSample(experimentId, sample.id)),
				current.taskSnapshot.execution.concurrency,
			);
			await this.updateExperiment(experimentId, (entry) => {
				entry.status = "generated";
			});
			await this.scoreExperiment(experimentId);
		} catch (error) {
			await this.updateExperiment(experimentId, (experiment) => {
				experiment.status = "failed";
				experiment.endedAt = now();
				experiment.error = {
					code: "execution_failed",
					message: error instanceof Error ? error.message : String(error),
				};
			});
		}
	}

	private async createSamples(experiment: ExperimentRun, version: DatasetVersion): Promise<SampleRun[]> {
		return await this.store.update((database) => {
			const existing = database.samples.filter((sample) => sample.experimentRunId === experiment.id);
			if (existing.length > 0) return existing;
			const samples = version.cases.flatMap((testCase) =>
				Array.from({ length: experiment.taskSnapshot.execution.repetitions }, (_, index) => ({
					id: id("sample"),
					experimentRunId: experiment.id,
					caseId: testCase.id,
					repetition: index + 1,
					attempt: 0,
					createdAt: now(),
					status: "queued" as const,
					trace: [],
					transcript: [],
					artifacts: {},
				})),
			);
			database.samples.push(...samples);
			return samples;
		});
	}

	private async generateSample(experimentId: string, sampleId: string): Promise<void> {
		const initial = await this.store.read();
		const experiment = getById(initial.experiments, "Experiment", experimentId);
		const sample = getById(initial.samples, "Sample", sampleId);
		if (sample.status === "succeeded") return;
		const testCase = this.lookupDatasetVersion(initial, experiment.datasetVersionId).cases.find((entry) => {
			return entry.id === sample.caseId;
		});
		if (!testCase) throw new Error(`Case for sample ${sampleId} was not found`);
		for (let attempt = 0; attempt <= experiment.taskSnapshot.execution.maxInfrastructureRetries; attempt++) {
			await this.updateSample(sampleId, (sample) => {
				sample.status = "running";
				sample.startedAt ??= now();
				sample.attempt = attempt + 1;
			});
			try {
				const result = await this.runner.runCase({
					target: experiment.taskSnapshot.target,
					testCase,
					timeoutMs: experiment.taskSnapshot.execution.timeoutMs,
				});
				await this.updateSample(sampleId, (sample) => {
					sample.status = result.outcome === "success" ? "succeeded" : "failed";
					sample.endedAt = now();
					Object.assign(sample, result);
					if (result.outcome !== "success") {
						sample.error = result.error
							? { code: result.error.code, message: result.error.message }
							: { code: result.outcome ?? "failed", message: "Agent did not complete successfully" };
					}
				});
				return;
			} catch (error) {
				if (attempt === experiment.taskSnapshot.execution.maxInfrastructureRetries) {
					await this.updateSample(sampleId, (sample) => {
						sample.status = "failed";
						sample.endedAt = now();
						sample.error = {
							code: "generation_failed",
							message: error instanceof Error ? error.message : String(error),
						};
					});
					return;
				}
			}
		}
	}

	// -----------------------------------------------------------------------
	// Scoring
	// -----------------------------------------------------------------------

	private effectiveDimensions(suite: EvaluationSuite): ScoreDimension[] {
		if (!suite.quality) return [];
		return suite.quality.dimensions.map((dimension) => {
			const override = suite.dimensionOverrides.find((entry) => entry.dimensionId === dimension.id);
			return override
				? {
						...dimension,
						weight: override.weight ?? dimension.weight,
						passScore: override.passScore ?? dimension.passScore,
						gate: override.gate ?? dimension.gate,
					}
				: dimension;
		});
	}

	private async scoreExperiment(experimentId: string): Promise<void> {
		const state = await this.store.read();
		const experiment = getById(state.experiments, "Experiment", experimentId);
		const suite = getById(state.suites, "Suite", experiment.suiteId);
		const samples = state.samples.filter((sample) => sample.experimentRunId === experimentId);
		const existingScoringRun = state.scoringRuns.find((entry) => entry.experimentRunId === experimentId);
		// 恢复中断的评分：已完成或已存在评分时不再重复打分，避免重复的 scoring run 与 assessment。
		if (existingScoringRun?.status === "completed") return;
		const scoringRun: ScoringRun = existingScoringRun ?? {
			id: id("scoring"),
			experimentRunId: experimentId,
			suiteId: suite.id,
			createdAt: now(),
			startedAt: now(),
			status: "running",
			sampleRunIds: samples.map((sample) => sample.id),
		};
		if (!existingScoringRun) {
			await this.store.update((database) => database.scoringRuns.push(scoringRun));
		}
		await this.updateExperiment(experimentId, (entry) => {
			entry.status = "scoring";
		});
		const assessedSampleIds = new Set(
			state.assessments.filter((entry) => entry.experimentRunId === experimentId).map((entry) => entry.sampleRunId),
		);
		for (const sample of samples) {
			if (assessedSampleIds.has(sample.id)) continue;
			const testCase = this.lookupDatasetVersion(state, experiment.datasetVersionId).cases.find(
				(entry) => entry.id === sample.caseId,
			);
			if (!testCase) throw new Error(`Case ${sample.caseId} was not found`);
			await this.scoreSample(experiment, suite, sample, testCase);
		}
		await this.store.update((database) => {
			const current = getById(database.scoringRuns, "Scoring run", scoringRun.id);
			current.status = "completed";
			current.endedAt = now();
		});
		await this.finishExperiment(experimentId);
	}

	private async scoreSample(
		experiment: ExperimentRun,
		suite: EvaluationSuite,
		sample: SampleRun,
		testCase: DatasetCase,
	): Promise<void> {
		const dimensions = this.effectiveDimensions(suite);
		const assessment: SampleAssessment = {
			id: id("assessment"),
			sampleRunId: sample.id,
			experimentRunId: experiment.id,
			suiteId: suite.id,
			rules: [],
			humanHistory: [],
			final: { score: null, passed: false, conclusion: "pending", source: "none", failedRules: 0 },
			updatedAt: now(),
		};
		if (sample.status !== "succeeded" || sample.outcome !== "success") {
			assessment.final = {
				score: null,
				passed: false,
				conclusion: "execution_failed",
				source: "none",
				failedRules: 0,
				concludedAt: now(),
			};
			await this.store.update((database) => database.assessments.push(assessment));
			return;
		}
		assessment.rules = suite.rules.map((rule) => evaluateRule(rule, sample));
		const modelDimensions = dimensions.filter((dimension) => dimension.method !== "human");
		if (suite.quality && modelDimensions.length > 0) {
			const prompt = buildJudgePrompt({
				dimensions: modelDimensions,
				testCase,
				sample,
				customInstructions: suite.quality.judge.customInstructions,
			});
			// Judge 调用与解析失败时重试，避免单次瞬时失败（网络抖动、非 JSON 输出）炸掉整个实验。
			let parsed: ParsedJudgeResult | undefined;
			let judgeError: unknown;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const rawResponse = await this.judge.judge({
						target: suite.quality.judge.target,
						prompt,
						timeoutMs: 120000,
					});
					parsed = parseJudgeResponse(rawResponse, modelDimensions);
					break;
				} catch (error) {
					judgeError = error;
				}
			}
			if (!parsed) throw judgeError instanceof Error ? judgeError : new Error(String(judgeError));
			assessment.ai = {
				dimensions: parsed.dimensions,
				weighted: weightedAverage(parsed.dimensions, modelDimensions),
				judge: {
					agentId: suite.quality.judge.target.agentId,
					provider: suite.quality.judge.provider,
					modelId: suite.quality.judge.modelId,
					promptVersion: suite.quality.judge.promptVersion || JUDGE_PROMPT_VERSION,
				},
				rawResponse: parsed.rawResponse,
				createdAt: now(),
			};
		}
		await this.store.update((database) => database.assessments.push(assessment));
		const needsVerdictReview = dimensions.some((dimension) => dimension.method !== "model");
		const reviewMode = await this.decideReviewMode(suite, assessment, needsVerdictReview);
		if (reviewMode) {
			await this.createReviewItem(experiment, sample, reviewMode);
			if (reviewMode === "verdict") {
				await this.store.update((database) => {
					getById(database.assessments, "Assessment", assessment.id).updatedAt = now();
				});
				return;
			}
		}
		await this.finalizeAssessment(assessment.id, suite);
	}

	private async decideReviewMode(
		suite: EvaluationSuite,
		assessment: SampleAssessment,
		needsVerdictReview: boolean,
	): Promise<"verdict" | "sampling" | undefined> {
		if (needsVerdictReview) return "verdict";
		const triggers = suite.reviewTriggers;
		if (triggers.verdictRate !== undefined && Math.random() < triggers.verdictRate) return "verdict";
		const autoFailed = this.autoConclusion(assessment, this.effectiveDimensions(suite), suite);
		if (triggers.gateFailed === true && !autoFailed.passed) return "verdict";
		if (triggers.aiConfidenceBelow !== undefined) {
			const confidences = (assessment.ai?.dimensions ?? [])
				.map((dimension) => dimension.confidence)
				.filter((confidence): confidence is number => confidence !== undefined);
			if (confidences.some((confidence) => confidence < triggers.aiConfidenceBelow!)) return "verdict";
		}
		if (triggers.samplingRate !== undefined && Math.random() < triggers.samplingRate) return "sampling";
		return undefined;
	}

	private autoConclusion(
		assessment: SampleAssessment,
		dimensions: ScoreDimension[],
		suite: EvaluationSuite,
	): { passed: boolean; score: number | null; failedRules: number } {
		const failedRules = assessment.rules.filter((rule) => !rule.passed).length;
		const aiScores = assessment.ai?.dimensions ?? [];
		const gatesPassed = dimensions.every((dimension) => {
			if (!dimension.gate) return true;
			const score = aiScores.find((entry) => entry.dimensionId === dimension.id);
			return score?.passed === true;
		});
		const score = assessment.ai
			? weightedAverage(
					aiScores,
					dimensions.filter((d) => d.method !== "human"),
				)
			: null;
		const passed = failedRules === 0 && gatesPassed && (score === null || score >= suite.passLine);
		return { passed, score, failedRules };
	}

	private async finalizeAssessment(assessmentId: string, suite: EvaluationSuite): Promise<void> {
		await this.store.update((database) => {
			const assessment = getById(database.assessments, "Assessment", assessmentId);
			assessment.final = this.computeFinal(assessment, suite);
			assessment.updatedAt = now();
		});
	}

	/**
	 * 计算最终结果：人工裁决维度覆盖 AI 维度；规则必须全部通过；
	 * 综合分 ≥ 通过线且关键维度全部达标。
	 */
	private computeFinal(assessment: SampleAssessment, suite: EvaluationSuite): FinalResult {
		if (assessment.final.conclusion === "execution_failed") return assessment.final;
		const dimensions = this.effectiveDimensions(suite);
		const failedRules = assessment.rules.filter((rule) => !rule.passed).length;
		const verdict = assessment.human?.mode === "verdict" ? assessment.human : undefined;
		const merged = new Map<string, DimensionScore>();
		for (const score of assessment.ai?.dimensions ?? []) merged.set(score.dimensionId, score);
		if (verdict) for (const score of verdict.dimensions) merged.set(score.dimensionId, score);
		const scoredDimensions = dimensions.filter((dimension) => merged.has(dimension.id));
		const score = scoredDimensions.length ? weightedAverage([...merged.values()], scoredDimensions) : null;
		const gatesPassed = dimensions.every((dimension) => {
			if (!dimension.gate) return true;
			return merged.get(dimension.id)?.passed === true;
		});
		const unresolvedHuman = dimensions.some((dimension) => dimension.method !== "model" && !merged.has(dimension.id));
		if (unresolvedHuman) {
			return { score: null, passed: false, conclusion: "pending", source: "none", failedRules };
		}
		const passed = failedRules === 0 && gatesPassed && (score === null || score >= suite.passLine);
		const source: FinalResult["source"] = verdict
			? "human"
			: assessment.rules.length > 0 && assessment.ai
				? "mixed"
				: assessment.ai
					? "ai"
					: assessment.rules.length > 0
						? "rule"
						: "none";
		return { score, passed, conclusion: passed ? "pass" : "fail", source, failedRules, concludedAt: now() };
	}

	private async createReviewItem(
		experiment: ExperimentRun,
		sample: SampleRun,
		mode: ReviewItem["mode"],
	): Promise<void> {
		await this.store.update((database) => {
			const item: ReviewItem = {
				id: id("review"),
				sampleRunId: sample.id,
				experimentRunId: experiment.id,
				mode,
				status: "open",
				createdAt: now(),
			};
			database.reviewItems.push(item);
			this.emit({ type: "review_created", experimentRunId: experiment.id, payload: { reviewItemId: item.id } });
		});
	}

	// -----------------------------------------------------------------------
	// Review
	// -----------------------------------------------------------------------

	async submitReview(
		reviewId: string,
		input: { reviewer: string; dimensions: DimensionScore[]; reason: string },
	): Promise<ReviewItem> {
		if (!input.reviewer.trim()) throw new Error("请填写审核人昵称");
		if (!input.reason.trim()) throw new Error("请填写审核理由");
		const updated = await this.store.update((database) => {
			const item = getById(database.reviewItems, "Review item", reviewId);
			if (item.status === "completed") throw new Error("该审核项已完成");
			const assessment = database.assessments.find((entry) => entry.sampleRunId === item.sampleRunId);
			if (!assessment) throw new Error("找不到该样本的评分记录");
			const suite = getById(database.suites, "Suite", assessment.suiteId);
			const dimensions = this.effectiveDimensions(suite);
			const human: HumanAssessment = {
				mode: item.mode,
				reviewer: input.reviewer.trim(),
				dimensions: input.dimensions,
				weighted: weightedAverage(input.dimensions, dimensions),
				reason: input.reason.trim(),
				createdAt: now(),
			};
			assessment.human = human;
			item.status = "completed";
			item.reviewer = human.reviewer;
			item.completedAt = now();
			if (item.mode === "verdict") {
				assessment.final = this.computeFinal(assessment, suite);
			}
			assessment.updatedAt = now();
			assessment.humanHistory.push({ ...human });
			this.maybeFinishAfterReview(database, item.experimentRunId);
			this.emit({
				type: "review_updated",
				experimentRunId: item.experimentRunId,
				payload: { reviewItemId: item.id },
			});
			return item;
		});
		return updated;
	}

	async updateReviewStatus(
		reviewId: string,
		action: "skip" | "reassign" | "escalate",
		note?: string,
	): Promise<ReviewItem> {
		return await this.store.update((database) => {
			const item = getById(database.reviewItems, "Review item", reviewId);
			if (item.status === "completed") throw new Error("该审核项已完成");
			item.status = action === "skip" ? "skipped" : action === "reassign" ? "reassigned" : "escalated";
			item.note = note?.trim() || undefined;
			if (item.mode === "verdict" && action === "skip") {
				const assessment = database.assessments.find((entry) => entry.sampleRunId === item.sampleRunId);
				if (assessment) {
					const suite = getById(database.suites, "Suite", assessment.suiteId);
					assessment.final = this.computeFinal({ ...assessment, human: undefined }, suite);
					assessment.updatedAt = now();
				}
			}
			this.maybeFinishAfterReview(database, item.experimentRunId);
			this.emit({
				type: "review_updated",
				experimentRunId: item.experimentRunId,
				payload: { reviewItemId: item.id },
			});
			return item;
		});
	}

	private maybeFinishAfterReview(database: EvalDatabase, experimentId: string): void {
		const experiment = database.experiments.find((entry) => entry.id === experimentId);
		if (!experiment || experiment.status !== "awaiting_review") return;
		const pending = database.reviewItems.some(
			(item) =>
				item.experimentRunId === experimentId &&
				item.mode === "verdict" &&
				["open", "reserved"].includes(item.status),
		);
		if (pending) return;
		// 审核完成后复查运行门槛：待审核期间的结论变化可能改变通过率。
		const gate = this.gateFailure(
			experiment,
			this.concludedPassRate(database, experimentId),
			this.p95LatencyMs(database, experimentId),
		);
		experiment.status = gate.failed ? "failed" : "completed";
		experiment.endedAt = now();
		if (gate.failed) {
			experiment.error = { code: "run_gate_failed", message: gate.message };
		} else {
			// 门槛复查通过时清除评分阶段可能残留的失败信息。
			experiment.error = undefined;
		}
	}

	private async finishExperiment(experimentId: string): Promise<void> {
		await this.store.update((database) => {
			const experiment = getById(database.experiments, "Experiment", experimentId);
			const passRate = this.concludedPassRate(database, experimentId);
			const p95Latency = this.p95LatencyMs(database, experimentId);
			const gate = this.gateFailure(experiment, passRate, p95Latency);
			const reviewsOpen = database.reviewItems.some(
				(item) =>
					item.experimentRunId === experimentId &&
					item.mode === "verdict" &&
					["open", "reserved"].includes(item.status),
			);
			experiment.status = reviewsOpen ? "awaiting_review" : gate.failed ? "failed" : "completed";
			experiment.endedAt = now();
			if (reviewsOpen) {
				// 待审核样本尚未产生结论，此时不判定门槛，避免「通过率 0%」的误导；等审核完成后再复查。
				experiment.error = undefined;
			} else if (gate.failed) {
				experiment.error = { code: "run_gate_failed", message: gate.message };
			}
		});
	}

	private concludedPassRate(database: EvalDatabase, experimentId: string): number {
		const assessments = database.assessments.filter((entry) => entry.experimentRunId === experimentId);
		const concluded = assessments.filter((entry) => entry.final.conclusion !== "pending");
		return concluded.length === 0 ? 0 : concluded.filter((entry) => entry.final.passed).length / concluded.length;
	}

	private p95LatencyMs(database: EvalDatabase, experimentId: string): number {
		const relatedSamples = database.samples.filter((sample) => sample.experimentRunId === experimentId);
		return (
			relatedSamples
				.map((sample) =>
					sample.startedAt && sample.endedAt ? Date.parse(sample.endedAt) - Date.parse(sample.startedAt) : 0,
				)
				.sort((left, right) => left - right)[Math.max(0, Math.ceil(relatedSamples.length * 0.95) - 1)] ?? 0
		);
	}

	private gateFailure(
		experiment: ExperimentRun,
		passRate: number,
		p95Latency: number,
	): { failed: boolean; message: string } {
		const gates = experiment.taskSnapshot.runGates;
		const failed =
			(gates.minimumPassRate !== undefined && passRate < gates.minimumPassRate) ||
			(gates.maximumP95LatencyMs !== undefined && p95Latency > gates.maximumP95LatencyMs);
		return {
			failed,
			message: failed
				? `本次评测通过率为 ${Math.round(passRate * 100)}%，P95 耗时为 ${p95Latency} 毫秒，未达到方案要求。`
				: "",
		};
	}

	// -----------------------------------------------------------------------
	// Helpers
	// -----------------------------------------------------------------------

	private lookupDatasetVersion(database: EvalDatabase, versionId: string): DatasetVersion {
		for (const dataset of database.datasets) {
			const version = dataset.versions.find((entry) => entry.id === versionId);
			if (version) return version;
		}
		throw new Error(`Dataset version ${versionId} was not found`);
	}

	private async updateExperiment(experimentId: string, mutate: (experiment: ExperimentRun) => void): Promise<void> {
		await this.store.update((database) => {
			const experiment = getById(database.experiments, "Experiment", experimentId);
			mutate(experiment);
			this.emit({
				type: "experiment_updated",
				experimentRunId: experimentId,
				payload: { status: experiment.status },
			});
		});
	}

	private async updateSample(sampleId: string, mutate: (sample: SampleRun) => void): Promise<void> {
		await this.store.update((database) => {
			const sample = getById(database.samples, "Sample", sampleId);
			mutate(sample);
			this.emit({
				type: "sample_updated",
				experimentRunId: sample.experimentRunId,
				payload: { sampleRunId: sample.id, status: sample.status },
			});
		});
	}

	private emit(event: PlatformEvent): void {
		this.events.emit("platform", event);
	}
}
