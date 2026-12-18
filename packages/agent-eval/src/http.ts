import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCustomAgentConfig } from "@earendil-works/pi-custom-agent";
import { AgentChatService } from "./chat.ts";
import type { AgentEvalPlatform } from "./platform.ts";
import type { DimensionScore, ImportFieldMapping } from "./types.ts";

export interface AgentEvalServer {
	address: string;
	close(): Promise<void>;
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

const SKIPPED_DIRECTORIES = new Set([".data", ".git", "dist", "node_modules"]);
const DASHBOARD_DIST = fileURLToPath(new URL("../dashboard/dist", import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".map": "application/json",
};

async function findAgentConfigs(directory: string, depth = 0): Promise<string[]> {
	if (depth > 6) return [];
	let entries: Dirent<string>[];
	try {
		entries = await readdir(directory, { withFileTypes: true, encoding: "utf8" });
	} catch {
		return [];
	}
	const configs: string[] = [];
	for (const entry of entries) {
		if (entry.isFile() && (entry.name === "pi-agent.yaml" || entry.name === "pi-agent.yml")) {
			configs.push(join(directory, entry.name));
		}
		if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
			configs.push(...(await findAgentConfigs(join(directory, entry.name), depth + 1)));
		}
	}
	return configs;
}

export async function discoverAgents(searchRoot: string): Promise<AgentCatalogEntry[]> {
	const agents: AgentCatalogEntry[] = [];
	for (const configPath of await findAgentConfigs(searchRoot)) {
		try {
			const config = await loadCustomAgentConfig(configPath);
			for (const agent of config.agents) {
				agents.push({
					id: agent.id,
					description: agent.description,
					model: agent.model,
					tools: agent.tools ?? [],
					skillCount: agent.skillPaths.length,
					mcpCount: agent.mcp?.length ?? 0,
					subagentCount: agent.subagents?.length ?? 0,
					configPath: config.configPath,
				});
			}
		} catch {
			// Invalid Agent configurations are surfaced by the Agent CLI, not the evaluation catalog.
		}
	}
	return agents.sort((left, right) => left.id.localeCompare(right.id));
}

function send(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	response.end(`${JSON.stringify(value)}\n`);
}

async function streamChat(chat: AgentChatService, request: IncomingMessage, response: ServerResponse): Promise<void> {
	let body: Record<string, unknown>;
	try {
		body = await readJson(request);
	} catch (error) {
		send(response, 400, {
			error: { code: "invalid_request", message: error instanceof Error ? error.message : String(error) },
		});
		return;
	}
	const agentId = typeof body.agentId === "string" ? body.agentId : "";
	const prompt = typeof body.prompt === "string" ? body.prompt : "";
	const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
	if (!agentId || !prompt) {
		send(response, 400, { error: { code: "invalid_request", message: "agentId and prompt are required" } });
		return;
	}
	const controller = new AbortController();
	const abort = (): void => controller.abort();
	request.once("aborted", abort);
	response.once("close", abort);
	if (request.aborted || response.destroyed) controller.abort();
	try {
		await chat.stream(response, { agentId, prompt, sessionId }, controller.signal);
	} catch (error) {
		if (!response.headersSent) {
			send(response, 500, {
				error: { code: "chat_failed", message: error instanceof Error ? error.message : String(error) },
			});
		} else if (!response.destroyed) {
			response.end();
		}
	} finally {
		request.off("aborted", abort);
		response.off("close", abort);
	}
}

function inputRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Request body must be an object");
	return value as Record<string, unknown>;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > 50 * 1024 * 1024) throw new Error("Request body exceeds 50 MiB");
		chunks.push(buffer);
	}
	try {
		return inputRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
	} catch (error) {
		if (error instanceof SyntaxError) throw new Error("Request body must be valid JSON");
		throw error;
	}
}

function stringField(value: Record<string, unknown>, field: string): string {
	if (typeof value[field] !== "string" || value[field].length === 0)
		throw new Error(`${field} must be a non-empty string`);
	return value[field];
}

function routeId(pathname: string, prefix: string): string | undefined {
	if (!pathname.startsWith(prefix)) return undefined;
	const value = pathname.slice(prefix.length);
	return value.length > 0 ? decodeURIComponent(value) : undefined;
}

function importTemplate(format: string): string {
	if (format === "jsonl") {
		return [
			JSON.stringify({
				question: "用户申请退款，订单号 A1001",
				context: "售后场景",
				expectedOutcome: "引导用户完成退款流程",
				referenceFacts: "退款需在 7 天内申请",
				tags: "退款,售后",
				difficulty: "medium",
				risk: "high",
				name: "退款咨询",
			}),
			JSON.stringify({
				question: "我的订单什么时候发货？",
				context: "物流场景",
				expectedOutcome: "告知发货时效",
				referenceFacts: "默认 48 小时内发货",
				tags: "物流",
				difficulty: "easy",
				risk: "low",
				name: "发货咨询",
			}),
			"",
		].join("\n");
	}
	return [
		"question,context,expectedOutcome,referenceFacts,tags,difficulty,risk,name",
		"用户申请退款，订单号 A1001,售后场景,引导用户完成退款流程,退款需在 7 天内申请,退款；售后,medium,high,退款咨询",
		"我的订单什么时候发货？,物流场景,告知发货时效,默认 48 小时内发货,物流,easy,low,发货咨询",
		"",
	].join("\n");
}

async function serveDashboard(pathname: string, response: ServerResponse): Promise<boolean> {
	const relative = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^([/\\])+/, "");
	const filePath = join(DASHBOARD_DIST, relative);
	if (!filePath.startsWith(DASHBOARD_DIST)) return false;
	try {
		const content = await readFile(filePath);
		response.writeHead(200, { "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream" });
		response.end(content);
		return true;
	} catch {
		if (extname(filePath)) return false;
		try {
			const content = await readFile(join(DASHBOARD_DIST, "index.html"));
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(content);
			return true;
		} catch {
			return false;
		}
	}
}

async function handle(
	platform: AgentEvalPlatform,
	searchRoot: string,
	chat: AgentChatService,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://localhost");
	const pathname = url.pathname;
	try {
		if (request.method === "GET" && pathname === "/api/state") return send(response, 200, await platform.database());
		if (request.method === "GET" && pathname === "/api/agents")
			return send(response, 200, await discoverAgents(searchRoot));
		if (request.method === "POST" && pathname === "/api/chat/stream") {
			await streamChat(chat, request, response);
			return;
		}
		if (request.method === "GET" && pathname === "/api/datasets/import-template") {
			const format = url.searchParams.get("format") === "jsonl" ? "jsonl" : "csv";
			response.writeHead(200, {
				"content-type": "text/plain; charset=utf-8",
				"content-disposition": `attachment; filename="dataset-template.${format}"`,
			});
			response.end(importTemplate(format));
			return;
		}
		if (request.method === "POST" && pathname === "/api/datasets/validate-import") {
			const body = await readJson(request);
			if (!Array.isArray(body.rows)) throw new Error("rows must be an array");
			const database = await platform.database();
			const datasetId = typeof body.datasetId === "string" ? body.datasetId : undefined;
			const dataset = datasetId ? database.datasets.find((entry) => entry.id === datasetId) : undefined;
			return send(
				response,
				200,
				platform.validateImport({
					rows: body.rows as Array<Record<string, unknown>>,
					mapping: (body.mapping ?? {}) as ImportFieldMapping,
					existingCases: dataset?.versions.flatMap((version) => version.cases) ?? [],
				}),
			);
		}
		if (request.method === "POST" && pathname === "/api/datasets/import") {
			const body = await readJson(request);
			if (!Array.isArray(body.rows)) throw new Error("rows must be an array");
			return send(
				response,
				201,
				await platform.importDataset({
					datasetId: typeof body.datasetId === "string" ? body.datasetId : undefined,
					name: typeof body.name === "string" ? body.name : undefined,
					description: typeof body.description === "string" ? body.description : undefined,
					tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
					fileName: stringField(body, "fileName"),
					format: stringField(body, "format") as never,
					rows: body.rows as Array<Record<string, unknown>>,
					mapping: (body.mapping ?? {}) as ImportFieldMapping,
					publish: body.publish === true,
				}),
			);
		}
		if (request.method === "POST" && pathname === "/api/datasets/import-failed-samples") {
			const body = await readJson(request);
			return send(
				response,
				201,
				await platform.importFailedSamples({
					datasetId: stringField(body, "datasetId"),
					experimentRunId: stringField(body, "experimentRunId"),
					sampleIds: Array.isArray(body.sampleIds) ? (body.sampleIds as string[]) : undefined,
					publish: body.publish === true,
				}),
			);
		}
		if (request.method === "POST" && pathname === "/api/datasets") {
			const body = await readJson(request);
			return send(response, 201, await platform.createDataset(body as Parameters<typeof platform.createDataset>[0]));
		}
		const datasetId = routeId(pathname, "/api/datasets/");
		if (request.method === "POST" && datasetId?.endsWith("/versions")) {
			const body = await readJson(request);
			if (!Array.isArray(body.cases)) throw new Error("cases must be an array");
			return send(
				response,
				201,
				await platform.addDatasetVersion(
					datasetId.slice(0, -"/versions".length),
					body.cases as never[],
					body.publish === true,
				),
			);
		}
		if (request.method === "POST" && datasetId?.endsWith("/publish")) {
			const body = await readJson(request);
			return send(
				response,
				200,
				await platform.publishDatasetVersion(
					datasetId.slice(0, -"/publish".length),
					stringField(body, "versionId"),
				),
			);
		}
		if (request.method === "POST" && pathname === "/api/evaluators/quality") {
			return send(
				response,
				201,
				await platform.createQualityEvaluator(
					(await readJson(request)) as Parameters<typeof platform.createQualityEvaluator>[0],
				),
			);
		}
		if (request.method === "POST" && pathname === "/api/evaluators/rule") {
			return send(
				response,
				201,
				await platform.createRuleEvaluator(
					(await readJson(request)) as Parameters<typeof platform.createRuleEvaluator>[0],
				),
			);
		}
		if (request.method === "POST" && pathname === "/api/suites") {
			return send(
				response,
				201,
				await platform.createSuite((await readJson(request)) as Parameters<typeof platform.createSuite>[0]),
			);
		}
		if (request.method === "POST" && pathname === "/api/tasks") {
			return send(
				response,
				201,
				await platform.createTask((await readJson(request)) as Parameters<typeof platform.createTask>[0]),
			);
		}
		if (request.method === "POST" && pathname === "/api/experiments") {
			const body = await readJson(request);
			return send(response, 202, await platform.startExperiment(stringField(body, "taskId")));
		}
		const reviewId = routeId(pathname, "/api/reviews/");
		if (request.method === "POST" && reviewId?.endsWith("/submit")) {
			const body = await readJson(request);
			if (!Array.isArray(body.dimensions)) throw new Error("dimensions must be an array");
			return send(
				response,
				200,
				await platform.submitReview(reviewId.slice(0, -"/submit".length), {
					reviewer: stringField(body, "reviewer"),
					dimensions: body.dimensions as DimensionScore[],
					reason: stringField(body, "reason"),
				}),
			);
		}
		if (request.method === "POST" && reviewId?.endsWith("/status")) {
			const body = await readJson(request);
			const action = stringField(body, "action");
			if (!["skip", "reassign", "escalate"].includes(action))
				throw new Error("action 必须是 skip/reassign/escalate");
			return send(
				response,
				200,
				await platform.updateReviewStatus(
					reviewId.slice(0, -"/status".length),
					action as never,
					body.note as string | undefined,
				),
			);
		}
		if (request.method === "GET" && !pathname.startsWith("/api")) {
			if (await serveDashboard(pathname, response)) return;
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(
				'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Agent 评测中心</title>' +
					'<body style="font-family:system-ui;padding:48px;line-height:1.8">' +
					"<h1>Agent 评测中心</h1><p>前端尚未构建。请执行：</p>" +
					"<pre>cd packages/agent-eval/dashboard && npm install && npm run build</pre>" +
					"<p>然后重新启动服务。</p></body></html>",
			);
			return;
		}
		send(response, 404, { error: { code: "not_found", message: "Route not found" } });
	} catch (error) {
		send(response, 400, {
			error: { code: "invalid_request", message: error instanceof Error ? error.message : String(error) },
		});
	}
}

export async function startAgentEvalServer(options: {
	platform: AgentEvalPlatform;
	host?: string;
	port?: number;
	configSearchRoot?: string;
}): Promise<AgentEvalServer> {
	const host = options.host ?? "127.0.0.1";
	const searchRoot = options.configSearchRoot ?? process.cwd();
	const chat = new AgentChatService({ searchRoot });
	const clients = new Set<ServerResponse>();
	const unsubscribe = options.platform.subscribe((event) => {
		for (const client of clients) client.write(`data: ${JSON.stringify(event)}\n\n`);
	});
	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (request.method === "GET" && url.pathname === "/events") {
			response.writeHead(200, {
				"cache-control": "no-cache",
				connection: "keep-alive",
				"content-type": "text/event-stream",
			});
			response.write('data: {"type":"connected"}\n\n');
			clients.add(response);
			request.on("close", () => clients.delete(response));
			return;
		}
		void handle(options.platform, searchRoot, chat, request, response);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 8791, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 8791);
	return {
		address: `http://${host}:${port}`,
		close: async () => {
			unsubscribe();
			for (const client of clients) client.end();
			await chat.dispose();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
}
