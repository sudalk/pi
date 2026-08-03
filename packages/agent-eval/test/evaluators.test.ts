import { describe, expect, it } from "vitest";
import {
	buildJudgePrompt,
	evaluateRule,
	parseJudgeResponse,
	RULE_TYPE_LABELS,
	weightedAverage,
} from "../src/evaluators.ts";
import type { DatasetCase, SampleRun, ScoreDimension, TraceEvent } from "../src/types.ts";

function makeSample(output: string, extra?: Partial<SampleRun>): SampleRun {
	return {
		id: "sample_1",
		experimentRunId: "exp_1",
		caseId: "case_1",
		repetition: 1,
		attempt: 1,
		createdAt: new Date().toISOString(),
		status: "succeeded",
		output,
		trace: [],
		transcript: [],
		artifacts: {},
		...extra,
	};
}

function makeCase(): DatasetCase {
	return {
		id: "case_1",
		name: "退款咨询",
		input: { turns: [{ role: "user", content: "我想退款" }] },
		reference: { expectedOutcome: "引导完成退款" },
		labels: { tags: [] },
		source: { kind: "manual" },
	};
}

describe("evaluateRule", () => {
	it("forbidden_content：命中禁止内容时不通过", () => {
		const rule = {
			evaluatorId: "r1",
			name: "禁止承诺",
			ruleType: "forbidden_content" as const,
			config: { terms: ["保证退款"] },
		};
		expect(evaluateRule(rule, makeSample("我们保证退款成功")).passed).toBe(false);
		expect(evaluateRule(rule, makeSample("可以帮您申请退款")).passed).toBe(true);
	});

	it("required_terms：缺少必含内容时不通过", () => {
		const rule = {
			evaluatorId: "r2",
			name: "必含订单号",
			ruleType: "required_terms" as const,
			config: { terms: ["订单号", "退款流程"] },
		};
		expect(evaluateRule(rule, makeSample("请提供订单号")).passed).toBe(false);
		expect(evaluateRule(rule, makeSample("订单号和退款流程如下")).passed).toBe(true);
	});

	it("required_fields：JSON 缺少字段时不通过", () => {
		const rule = {
			evaluatorId: "r3",
			name: "结构检查",
			ruleType: "required_fields" as const,
			config: { fields: ["orderId", "status"] },
		};
		expect(evaluateRule(rule, makeSample('{"orderId":"A1"}')).passed).toBe(false);
		expect(evaluateRule(rule, makeSample('{"orderId":"A1","status":"ok"}')).passed).toBe(true);
		expect(evaluateRule(rule, makeSample("普通文本")).passed).toBe(false);
	});

	it("latency：超过上限不通过", () => {
		const rule = {
			evaluatorId: "r4",
			name: "耗时",
			ruleType: "latency" as const,
			config: { maximumLatencyMs: 1000 },
		};
		const sample = makeSample("ok", { startedAt: "2024-01-01T00:00:00Z", endedAt: "2024-01-01T00:00:05Z" });
		expect(evaluateRule(rule, sample).passed).toBe(false);
	});

	it("tool_requirement：缺少期望工具不通过", () => {
		const rule = {
			evaluatorId: "r5",
			name: "工具要求",
			ruleType: "tool_requirement" as const,
			config: { terms: ["query_order"] },
		};
		const sample = makeSample("ok", {
			trace: [
				{
					sequence: 1,
					timestamp: 1,
					type: "x",
					payload: { type: "tool_execution_start", toolName: "query_order" },
				},
				{
					sequence: 2,
					timestamp: 2,
					type: "x",
					payload: { type: "tool_execution_end", toolName: "query_order", isError: false },
				},
			],
		});
		expect(evaluateRule(rule, sample).passed).toBe(true);
		expect(evaluateRule(rule, makeSample("ok")).passed).toBe(false);
	});

	it("tool_requirement：maximumCalls 按调用次数计数，start/end 不重复计算", () => {
		const rule = {
			evaluatorId: "r4",
			name: "调用上限",
			ruleType: "tool_requirement" as const,
			config: { terms: ["query_order"], maximumCalls: 1 },
		};
		const callEvents = (): TraceEvent[] => [
			{ sequence: 1, timestamp: 1, type: "x", payload: { type: "tool_execution_start", toolName: "query_order" } },
			{
				sequence: 2,
				timestamp: 2,
				type: "x",
				payload: { type: "tool_execution_end", toolName: "query_order", isError: false },
			},
		];
		// 一次调用（start+end 两条事件）不超过上限 1
		expect(evaluateRule(rule, makeSample("ok", { trace: callEvents() })).passed).toBe(true);
		// 两次调用（四条事件）超过上限 1
		expect(evaluateRule(rule, makeSample("ok", { trace: [...callEvents(), ...callEvents()] })).passed).toBe(false);
	});

	it("tool_requirement：MCP 工具调用可见（serverName/toolName）", () => {
		const rule = {
			evaluatorId: "r5",
			name: "必须调用 MCP 搜索",
			ruleType: "tool_requirement" as const,
			config: { terms: ["search"] },
		};
		const sample = makeSample("ok", {
			trace: [
				{
					sequence: 1,
					timestamp: 1,
					type: "mcp",
					payload: { phase: "start", serverName: "tools", toolName: "search" },
				},
				{
					sequence: 2,
					timestamp: 2,
					type: "mcp",
					payload: { phase: "end", serverName: "tools", toolName: "search", isError: false },
				},
			],
		});
		expect(evaluateRule(rule, sample).passed).toBe(true);
		expect(evaluateRule(rule, makeSample("ok")).passed).toBe(false);
	});

	it("tool_requirement：minimumSuccessRate 统计 MCP 失败（error 阶段计入分母）", () => {
		const rule = {
			evaluatorId: "r6",
			name: "成功率",
			ruleType: "tool_requirement" as const,
			config: { terms: ["search"], minimumSuccessRate: 1 },
		};
		const failed = makeSample("ok", {
			trace: [
				{
					sequence: 1,
					timestamp: 1,
					type: "mcp",
					payload: { phase: "start", serverName: "tools", toolName: "search" },
				},
				{
					sequence: 2,
					timestamp: 2,
					type: "mcp",
					payload: { phase: "error", serverName: "tools", toolName: "search", isError: true, error: "boom" },
				},
			],
		});
		expect(evaluateRule(rule, failed).passed).toBe(false);
	});
});

describe("parseJudgeResponse", () => {
	const dimensions: ScoreDimension[] = [
		{
			id: "d1",
			name: "准确性",
			description: "",
			target: "output",
			method: "model",
			weight: 60,
			scale: { 1: "差", 2: "一般", 3: "好", 4: "优" },
			passScore: 3,
			gate: true,
			requireReason: true,
			requireEvidence: false,
		},
		{
			id: "d2",
			name: "完整性",
			description: "",
			target: "output",
			method: "model",
			weight: 40,
			scale: { 1: "差", 2: "一般", 3: "好", 4: "优" },
			passScore: 2,
			gate: false,
			requireReason: false,
			requireEvidence: false,
		},
	];

	it("解析多维评分并保留原始输出", () => {
		const raw =
			'结果如下：{"dimensions":[{"dimensionId":"d1","score":3,"reason":"基本准确","evidence":["引用"],"confidence":0.8},{"dimensionId":"d2","score":2,"reason":"遗漏一点","confidence":0.6}]}';
		const parsed = parseJudgeResponse(raw, dimensions);
		expect(parsed.dimensions).toHaveLength(2);
		expect(parsed.dimensions[0]).toMatchObject({ dimensionId: "d1", score: 3, passed: true, confidence: 0.8 });
		expect(parsed.dimensions[1]).toMatchObject({ dimensionId: "d2", score: 2, passed: true });
		expect(parsed.rawResponse).toBe(raw);
	});

	it("缺失维度记为不可评", () => {
		const parsed = parseJudgeResponse('{"dimensions":[{"dimensionId":"d1","score":4,"reason":"好"}]}', dimensions);
		expect(parsed.dimensions[1]).toMatchObject({ dimensionId: "d2", score: null, passed: false });
	});

	it("非法分数记为不可评", () => {
		const parsed = parseJudgeResponse(
			'{"dimensions":[{"dimensionId":"d1","score":9,"reason":"超范围"}]}',
			dimensions,
		);
		expect(parsed.dimensions[0]!.score).toBeNull();
	});

	it("非 JSON 输出抛错", () => {
		expect(() => parseJudgeResponse("没有 JSON", dimensions)).toThrow();
	});

	it("weightedAverage 按权重加权", () => {
		const parsed = parseJudgeResponse(
			'{"dimensions":[{"dimensionId":"d1","score":4},{"dimensionId":"d2","score":2}]}',
			dimensions,
		);
		expect(weightedAverage(parsed.dimensions, dimensions)).toBeCloseTo(3.2);
	});
});

describe("buildJudgePrompt", () => {
	it("提示词包含四级标准、维度 id 与附加要求", () => {
		const prompt = buildJudgePrompt({
			dimensions: [
				{
					id: "d1",
					name: "准确性",
					description: "不虚构",
					target: "output",
					method: "model",
					weight: 100,
					scale: { 1: "严重错误", 2: "明显问题", 3: "基本准确", 4: "完全准确" },
					passScore: 3,
					gate: false,
					requireReason: true,
					requireEvidence: true,
				},
			],
			testCase: makeCase(),
			sample: makeSample("回答内容"),
			customInstructions: "金额表述需严格",
		});
		expect(prompt).toContain("dimensionId: d1");
		expect(prompt).toContain("4 分：完全准确");
		expect(prompt).toContain("金额表述需严格");
		expect(prompt).toContain("我想退款");
		expect(prompt).toContain("回答内容");
	});
});

describe("RULE_TYPE_LABELS", () => {
	it("覆盖全部规则类型", () => {
		expect(Object.keys(RULE_TYPE_LABELS)).toHaveLength(8);
	});
});
