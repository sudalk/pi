import type {
	DatasetCase,
	DimensionScore,
	JudgeTarget,
	RuleConfig,
	RuleResult,
	RuleSnapshot,
	RuleType,
	SampleRun,
	ScoreDimension,
	TraceEvent,
} from "./types.ts";

export const RULE_TYPE_LABELS: Record<RuleType, string> = {
	forbidden_content: "禁止内容",
	required_terms: "必含内容",
	format_check: "格式检查",
	required_fields: "必需字段",
	tool_requirement: "工具调用要求",
	latency: "耗时上限",
	token_budget: "Token 预算",
	cost_budget: "成本预算",
};

export interface JudgeRequest {
	target: JudgeTarget;
	prompt: string;
	timeoutMs: number;
}

export interface EvaluationJudge {
	judge(request: JudgeRequest): Promise<string>;
}

// ---------------------------------------------------------------------------
// Trace 摘要工具（规则评分与 judge 提示词共用）
// ---------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function eventKind(event: TraceEvent): string {
	const payload = record(event.payload);
	return typeof payload.type === "string" ? payload.type : event.type;
}

function activityName(event: TraceEvent): string | undefined {
	const payload = record(event.payload);
	for (const key of ["toolName", "agentId", "name", "serverName", "mcpName"]) {
		if (typeof payload[key] === "string" && payload[key].length > 0) return payload[key];
	}
	return event.type === "subagent" ? event.agentId : undefined;
}

export interface ProcessActivity {
	name: string;
	kind: string;
	/**
	 * 一次调用的阶段："start" 表示开始，"end"/"error" 表示结束（含失败）。
	 * tool_execution_start/end 事件按事件类型归一化；subagent/mcp 事件取自 payload.phase。
	 */
	phase: "start" | "end" | "error";
	isError: boolean;
	timestamp: number;
}

export function processActivities(sample: SampleRun): ProcessActivity[] {
	return sample.trace.flatMap((event) => {
		const kind = eventKind(event);
		const name = activityName(event);
		if (!name || !["tool_execution_start", "tool_execution_end", "subagent", "mcp"].includes(kind)) return [];
		const payload = record(event.payload);
		const phase =
			kind === "tool_execution_start"
				? "start"
				: kind === "tool_execution_end"
					? "end"
					: payload.phase === "start" || payload.phase === "end" || payload.phase === "error"
						? payload.phase
						: "start";
		return [{ name, kind, phase, isError: payload.isError === true, timestamp: event.timestamp }];
	});
}

export function sampleDurationMs(sample: SampleRun): number {
	if (sample.startedAt && sample.endedAt)
		return Math.max(0, Date.parse(sample.endedAt) - Date.parse(sample.startedAt));
	if (sample.trace.length < 2) return 0;
	return Math.max(0, sample.trace.at(-1)!.timestamp - sample.trace[0]!.timestamp);
}

function includesTerms(text: string, terms: string[]): string[] {
	const lower = text.toLocaleLowerCase();
	return terms.filter((term) => lower.includes(term.toLocaleLowerCase()));
}

function cleanTerms(terms: string[] | undefined): string[] {
	return (terms ?? []).map((term) => term.trim()).filter((term) => term.length > 0);
}

function extractJsonCandidate(text: string): unknown | undefined {
	const candidate = text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? text.match(/\{[\s\S]*\}/)?.[0] ?? text;
	try {
		return JSON.parse(candidate);
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// 规则评分：只做硬性判断，不做语义质量评分
// ---------------------------------------------------------------------------

function evaluateForbiddenContent(config: RuleConfig, sample: SampleRun): Pick<RuleResult, "detail" | "passed"> {
	const terms = cleanTerms(config.terms);
	const found = includesTerms(sample.output ?? "", terms);
	return {
		passed: found.length === 0,
		detail:
			found.length === 0
				? terms.length === 0
					? "未配置禁止内容，默认通过。"
					: "回答中未发现禁止内容。"
				: `回答中出现禁止内容：${found.join("、")}。`,
	};
}

function evaluateFormatCheck(config: RuleConfig, sample: SampleRun): Pick<RuleResult, "detail" | "passed"> {
	const output = sample.output ?? "";
	if (config.pattern) {
		let regex: RegExp;
		try {
			regex = new RegExp(config.pattern, "m");
		} catch {
			return { passed: false, detail: `格式正则无效：${config.pattern}` };
		}
		return regex.test(output)
			? { passed: true, detail: "回答匹配要求的格式。" }
			: { passed: false, detail: "回答未匹配要求的格式。" };
	}
	return extractJsonCandidate(output) !== undefined
		? { passed: true, detail: "回答可以解析为 JSON。" }
		: { passed: false, detail: "回答不是合法的 JSON。" };
}

function evaluateRequiredFields(config: RuleConfig, sample: SampleRun): Pick<RuleResult, "detail" | "passed"> {
	const fields = cleanTerms(config.fields);
	if (fields.length === 0) return { passed: true, detail: "未配置必需字段，默认通过。" };
	const parsed = extractJsonCandidate(sample.output ?? "");
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { passed: false, detail: "回答不是 JSON 对象，无法检查必需字段。" };
	}
	const missing = fields.filter((field) => !Object.hasOwn(parsed as Record<string, unknown>, field));
	return missing.length === 0
		? { passed: true, detail: `必需字段全部存在（${fields.length} 个）。` }
		: { passed: false, detail: `缺少必需字段：${missing.join("、")}。` };
}

function evaluateToolRequirement(config: RuleConfig, sample: SampleRun): Pick<RuleResult, "detail" | "passed"> {
	const terms = cleanTerms(config.terms);
	const activities = processActivities(sample);
	// 一次调用只计一次：start 事件计数，end/error 事件评估成功率。
	const starts = activities.filter((activity) => activity.phase === "start");
	const ends = activities.filter((activity) => activity.phase === "end" || activity.phase === "error");
	const names = starts.map((activity) => activity.name);
	if (config.maximumCalls !== undefined && config.maximumCalls >= 0) {
		const related = terms.length === 0 ? names : names.filter((name) => includesTerms(name, terms).length > 0);
		if (related.length > config.maximumCalls) {
			return { passed: false, detail: `过程调用 ${related.length} 次，超过上限 ${config.maximumCalls} 次。` };
		}
	}
	if (config.minimumSuccessRate !== undefined) {
		const relevant = terms.length === 0 ? ends : ends.filter((a) => includesTerms(a.name, terms).length > 0);
		if (relevant.length > 0) {
			const succeeded = relevant.filter((activity) => !activity.isError).length;
			const rate = succeeded / relevant.length;
			if (rate < config.minimumSuccessRate) {
				return {
					passed: false,
					detail: `工具调用成功率 ${Math.round(rate * 100)}%（${succeeded}/${relevant.length}），低于要求的 ${Math.round(config.minimumSuccessRate * 100)}%。`,
				};
			}
		}
	}
	if (terms.length > 0) {
		if (config.requireSequence) {
			let cursor = 0;
			for (const name of names) {
				if (terms[cursor] && name.toLocaleLowerCase().includes(terms[cursor]!.toLocaleLowerCase())) cursor++;
			}
			if (cursor < terms.length) {
				return { passed: false, detail: `调用顺序不符合预期，按顺序仅匹配 ${cursor}/${terms.length} 个步骤。` };
			}
		} else {
			const missing = terms.filter((term) => includesTerms(names.join("\n"), [term]).length === 0);
			if (missing.length > 0) {
				return { passed: false, detail: `缺少预期的工具或子 Agent 调用：${missing.join("、")}。` };
			}
		}
	}
	return { passed: true, detail: "工具调用要求全部满足。" };
}

export function evaluateRule(rule: RuleSnapshot, sample: SampleRun): RuleResult {
	const base = { ruleId: rule.evaluatorId, name: rule.name, ruleType: rule.ruleType };
	let outcome: Pick<RuleResult, "detail" | "passed">;
	switch (rule.ruleType) {
		case "forbidden_content":
			outcome = evaluateForbiddenContent(rule.config, sample);
			break;
		case "required_terms": {
			const terms = cleanTerms(rule.config.terms);
			const found = includesTerms(sample.output ?? "", terms);
			outcome =
				terms.length === 0
					? { passed: true, detail: "未配置必含内容，默认通过。" }
					: found.length === terms.length
						? { passed: true, detail: `必含内容全部命中（${terms.length} 个）。` }
						: {
								passed: false,
								detail: `缺少必含内容：${terms.filter((term) => !found.includes(term)).join("、")}。`,
							};
			break;
		}
		case "format_check":
			outcome = evaluateFormatCheck(rule.config, sample);
			break;
		case "required_fields":
			outcome = evaluateRequiredFields(rule.config, sample);
			break;
		case "tool_requirement":
			outcome = evaluateToolRequirement(rule.config, sample);
			break;
		case "latency": {
			const duration = sampleDurationMs(sample);
			const maximum = rule.config.maximumLatencyMs ?? 0;
			outcome =
				maximum === 0 || duration <= maximum
					? { passed: true, detail: `耗时 ${duration} 毫秒，上限 ${maximum || "未设置"} 毫秒。` }
					: { passed: false, detail: `耗时 ${duration} 毫秒，超过上限 ${maximum} 毫秒。` };
			break;
		}
		case "token_budget": {
			const used = sample.usage?.totalTokens ?? 0;
			const maximum = rule.config.maxTotalTokens ?? 0;
			outcome =
				maximum === 0 || used <= maximum
					? { passed: true, detail: `消耗 ${used} tokens，预算 ${maximum || "未设置"}。` }
					: { passed: false, detail: `消耗 ${used} tokens，超过预算 ${maximum}。` };
			break;
		}
		case "cost_budget": {
			const used = sample.usage?.costUsd ?? 0;
			const maximum = rule.config.maxCostUsd ?? 0;
			outcome =
				maximum === 0 || used <= maximum
					? { passed: true, detail: `成本 $${used.toFixed(4)}，预算 $${maximum || "未设置"}。` }
					: { passed: false, detail: `成本 $${used.toFixed(4)}，超过预算 $${maximum}。` };
			break;
		}
	}
	return { ...base, ...outcome };
}

// ---------------------------------------------------------------------------
// 结果质量评分：平台模板渲染维度定义，一次调用返回全部维度
// ---------------------------------------------------------------------------

export const JUDGE_PROMPT_VERSION = "v1";

function condensedTrace(sample: SampleRun, maximumLength = 6000): string {
	const activities = processActivities(sample);
	const lines: string[] = [];
	let previous: string | undefined;
	let count = 0;
	const flush = (): void => {
		if (previous !== undefined) lines.push(count > 1 ? `- ${previous}（×${count}）` : `- ${previous}`);
	};
	for (const activity of activities) {
		const label = `${activity.kind} · ${activity.name}${activity.isError ? " · 失败" : ""}`;
		if (label === previous) {
			count++;
		} else {
			flush();
			previous = label;
			count = 1;
		}
	}
	flush();
	const callCount = activities.filter((activity) => activity.phase === "start").length;
	const summary = `共 ${callCount} 个过程步骤：\n${lines.join("\n")}`;
	return summary.length > maximumLength ? `${summary.slice(0, maximumLength)}\n…（已截断）` : summary;
}

export function buildJudgePrompt(options: {
	dimensions: ScoreDimension[];
	testCase: DatasetCase;
	sample: SampleRun;
	customInstructions?: string;
}): string {
	const { dimensions, testCase, sample } = options;
	const needOutput = dimensions.some((dimension) => dimension.target !== "trace");
	const needTrace = dimensions.some((dimension) => dimension.target !== "output");
	const dimensionBlocks = dimensions
		.map((dimension, index) => {
			const targetLabel =
				dimension.target === "output" ? "最终回答" : dimension.target === "trace" ? "执行轨迹" : "回答与轨迹";
			return [
				`### 维度 ${index + 1}：${dimension.name}（dimensionId: ${dimension.id}）`,
				`评测对象：${targetLabel}`,
				dimension.description ? `维度说明：${dimension.description}` : undefined,
				`评分标准：`,
				`- 4 分：${dimension.scale[4]}`,
				`- 3 分：${dimension.scale[3]}`,
				`- 2 分：${dimension.scale[2]}`,
				`- 1 分：${dimension.scale[1]}`,
			]
				.filter(Boolean)
				.join("\n");
		})
		.join("\n\n");
	const sections = [
		"你是一个严格、客观的评测专家。请根据下面的评分表，对候选 Agent 的表现逐维度打分。",
		`## 测试场景\n${testCase.name}`,
		`## 用户输入\n${testCase.input.turns.map((turn, index) => `第 ${index + 1} 轮：${turn.content}`).join("\n")}`,
		testCase.context?.business ? `## 业务上下文\n${testCase.context.business}` : undefined,
		testCase.reference?.expectedOutcome ? `## 预期结果\n${testCase.reference.expectedOutcome}` : undefined,
		testCase.reference?.referenceFacts?.length
			? `## 参考事实\n${testCase.reference.referenceFacts.map((fact) => `- ${fact}`).join("\n")}`
			: undefined,
		needOutput ? `## 候选回答\n${sample.output ?? "（无输出）"}` : undefined,
		needTrace ? `## 候选执行轨迹摘要\n${condensedTrace(sample)}` : undefined,
		`## 评分表\n${dimensionBlocks}`,
		options.customInstructions ? `## 附加评分要求\n${options.customInstructions}` : undefined,
		[
			"## 输出要求",
			"只返回一个 JSON 对象，不要输出任何其他内容。格式：",
			'{"dimensions":[{"dimensionId":"维度 id","score":1到4的整数,"reason":"中文评分理由","evidence":["从回答或轨迹中引用的原文片段"],"confidence":0到1的置信度}]}',
			"必须为评分表中的每个维度都返回一条结果，dimensionId 与评分表一致；reason 与 evidence 使用中文。",
		].join("\n"),
	];
	return sections.filter(Boolean).join("\n\n");
}

export interface ParsedJudgeResult {
	dimensions: DimensionScore[];
	rawResponse: string;
}

export function parseJudgeResponse(rawResponse: string, dimensions: ScoreDimension[]): ParsedJudgeResult {
	const parsed = extractJsonCandidate(rawResponse);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("评分 Agent 没有返回 JSON 结果");
	}
	const list = (parsed as Record<string, unknown>).dimensions;
	if (!Array.isArray(list)) throw new Error("评分 Agent 返回的 JSON 缺少 dimensions 数组");
	const byDimension = new Map<string, Record<string, unknown>>();
	for (const entry of list) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const item = entry as Record<string, unknown>;
		if (typeof item.dimensionId === "string") byDimension.set(item.dimensionId, item);
	}
	const results: DimensionScore[] = dimensions.map((dimension) => {
		const item = byDimension.get(dimension.id);
		if (!item) {
			return {
				dimensionId: dimension.id,
				score: null,
				passed: false,
				reason: "评分 Agent 未返回该维度的结果。",
				evidence: [],
			};
		}
		const rawScore = typeof item.score === "number" ? Math.round(item.score) : Number.NaN;
		const valid = Number.isInteger(rawScore) && rawScore >= 1 && rawScore <= 4;
		const score = valid ? rawScore : null;
		const confidence = typeof item.confidence === "number" ? Math.max(0, Math.min(1, item.confidence)) : undefined;
		const evidence = Array.isArray(item.evidence)
			? item.evidence
					.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
					.slice(0, 5)
					.map((ref) => ({ type: "quote" as const, ref }))
			: [];
		return {
			dimensionId: dimension.id,
			score,
			passed: score !== null && score >= dimension.passScore,
			reason: typeof item.reason === "string" && item.reason.length > 0 ? item.reason : "评分 Agent 未提供理由。",
			evidence,
			confidence,
		};
	});
	return { dimensions: results, rawResponse };
}

export function weightedAverage(scores: DimensionScore[], dimensions: ScoreDimension[]): number {
	let total = 0;
	let weight = 0;
	for (const dimension of dimensions) {
		const score = scores.find((entry) => entry.dimensionId === dimension.id);
		if (score?.score == null) continue;
		total += score.score * dimension.weight;
		weight += dimension.weight;
	}
	return weight === 0 ? 0 : total / weight;
}
