import type { AgentCatalogEntry, EvalDatabase } from "./types";

export class ApiError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApiError";
	}
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
	const response = await fetch(path, {
		method,
		headers: body !== undefined ? { "content-type": "application/json" } : {},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = (await response.json()) as T & { error?: { message: string } };
	if (!response.ok) throw new ApiError(data.error?.message ?? `请求失败（${response.status}）`);
	return data;
}

export interface AppState {
	database: EvalDatabase;
	agents: AgentCatalogEntry[];
}

export async function loadState(): Promise<AppState> {
	const [database, agents] = await Promise.all([api<EvalDatabase>("/api/state"), api<AgentCatalogEntry[]>("/api/agents")]);
	return { database, agents };
}

export function formatDate(value?: string): string {
	if (!value) return "-";
	return new Intl.DateTimeFormat("zh-CN", {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).format(new Date(value));
}

export const STATUS_LABELS: Record<string, string> = {
	queued: "排队中",
	preparing: "准备中",
	generating: "执行中",
	generated: "等待评分",
	scoring: "评分中",
	awaiting_review: "待人工审核",
	completed: "已完成",
	failed: "失败",
	canceled: "已取消",
	running: "运行中",
	succeeded: "成功",
	open: "待审核",
	reserved: "审核中",
	skipped: "已跳过",
	reassigned: "已转交",
	escalated: "已升级专家",
	pass: "通过",
	pending: "待结论",
	execution_failed: "执行失败",
	draft: "草稿",
	published: "已发布",
};

export const METHOD_LABELS: Record<string, string> = {
	model: "模型评分",
	human: "人工评分",
	model_then_human: "模型初评+人工复核",
	rule: "系统规则",
};

export const TARGET_LABELS: Record<string, string> = {
	output: "最终回答",
	trace: "执行轨迹",
	output_and_trace: "回答与轨迹",
};

export const RULE_TYPE_LABELS: Record<string, string> = {
	forbidden_content: "禁止内容",
	required_terms: "必含内容",
	format_check: "格式检查",
	required_fields: "必需字段",
	tool_requirement: "工具调用要求",
	latency: "耗时上限",
	token_budget: "Token 预算",
	cost_budget: "成本预算",
};

export const SOURCE_LABELS: Record<string, string> = {
	rule: "规则判定",
	ai: "AI 初评",
	human: "人工裁决",
	mixed: "规则+AI",
	none: "无",
};

export function scoreText(score: number | null | undefined): string {
	return score === null || score === undefined ? "—" : `${(Math.round(score * 10) / 10).toFixed(1)} / 4`;
}

export function percentOf4(score: number | null | undefined): string {
	return score === null || score === undefined ? "—" : `${Math.round((score / 4) * 100)}%`;
}
