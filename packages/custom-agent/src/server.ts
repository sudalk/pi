import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { CustomAgentError, toCustomAgentError } from "./errors.ts";
import type { CustomAgentRuntime } from "./runtime.ts";
import { redactTraceValue } from "./trace.ts";
import type { AgentInput, AgentRunResult } from "./types.ts";

interface RunRequest {
	prompt: string;
	sessionId?: string;
	cwd?: string;
}

export interface CustomAgentServer {
	server: Server;
	address: string;
	close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	response.end(`${JSON.stringify(value)}\n`);
}

function sendSse(response: ServerResponse, event: string, value: unknown): void {
	response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
}

function runSummary(result: AgentRunResult): Omit<AgentRunResult, "trace"> {
	const { trace: _trace, ...summary } = result;
	return summary;
}

function statusFor(error: CustomAgentError): number {
	if (error.code === "agent_not_found" || error.code === "session_not_found" || error.code === "tool_not_found")
		return 404;
	if (error.code === "busy" || error.code === "invalid_argument" || error.code === "config_invalid") return 400;
	return 500;
}

function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1" || host === "localhost";
}

function isAuthorized(request: IncomingMessage, authorizationToken: string | undefined): boolean {
	if (!authorizationToken) return true;
	const authorization = request.headers.authorization;
	if (!authorization?.startsWith("Bearer ")) return false;
	const supplied = Buffer.from(authorization.slice("Bearer ".length));
	const expected = Buffer.from(authorizationToken);
	return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function clientAbortSignal(
	request: IncomingMessage,
	response: ServerResponse,
): {
	signal: AbortSignal;
	cleanup(): void;
} {
	const controller = new AbortController();
	const abort = (): void => controller.abort();
	request.once("aborted", abort);
	response.once("close", abort);
	if (request.aborted || response.destroyed) controller.abort();
	return {
		signal: controller.signal,
		cleanup: () => {
			request.off("aborted", abort);
			response.off("close", abort);
		},
	};
}

async function readRequest(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > 1024 * 1024) throw new CustomAgentError("invalid_argument", "Request body exceeds 1 MiB");
		chunks.push(buffer);
	}
	if (chunks.length === 0) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new CustomAgentError("invalid_argument", "Request body must be valid JSON");
	}
}

function parseRunRequest(value: unknown): RunRequest {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new CustomAgentError("invalid_argument", "Request body must be an object");
	}
	const request = value as Record<string, unknown>;
	if (typeof request.prompt !== "string" || request.prompt.length === 0) {
		throw new CustomAgentError("invalid_argument", "prompt must be a non-empty string");
	}
	if (request.sessionId !== undefined && typeof request.sessionId !== "string") {
		throw new CustomAgentError("invalid_argument", "sessionId must be a string");
	}
	if (request.cwd !== undefined && typeof request.cwd !== "string") {
		throw new CustomAgentError("invalid_argument", "cwd must be a string");
	}
	return {
		prompt: request.prompt,
		sessionId: request.sessionId as string | undefined,
		cwd: request.cwd as string | undefined,
	};
}

function agentIdFromPath(pathname: string, suffix: "/runs" | "/runs/stream"): string | undefined {
	const prefix = "/agents/";
	if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return undefined;
	const encodedId = pathname.slice(prefix.length, -suffix.length);
	return encodedId ? decodeURIComponent(encodedId) : undefined;
}

async function runStream(
	runtime: CustomAgentRuntime,
	incoming: IncomingMessage,
	response: ServerResponse,
	agentId: string,
	request: RunRequest,
): Promise<void> {
	const client = clientAbortSignal(incoming, response);
	let session: Awaited<ReturnType<CustomAgentRuntime["createSession"]>> | undefined;
	let unsubscribe: (() => void) | undefined;
	try {
		session = await runtime.createSession({ agentId, cwd: request.cwd, sessionId: request.sessionId });
		if (client.signal.aborted) throw new CustomAgentError("aborted", "Client disconnected during session setup");
		unsubscribe = session.subscribe((event) => sendSse(response, "event", redactTraceValue(event)));
		response.writeHead(200, {
			"cache-control": "no-cache",
			connection: "keep-alive",
			"content-type": "text/event-stream; charset=utf-8",
		});
		try {
			const result = await session.run({ prompt: request.prompt }, { signal: client.signal });
			if (!response.destroyed) sendSse(response, "result", redactTraceValue(runSummary(result)));
		} catch (error) {
			const failure = toCustomAgentError(error);
			if (!response.destroyed) {
				sendSse(response, "error", { error: { code: failure.code, message: failure.message } });
			}
		}
	} finally {
		client.cleanup();
		unsubscribe?.();
		if (session && !request.sessionId) await session.dispose();
		if (!response.destroyed && response.headersSent) response.end();
	}
}

async function handle(
	runtime: CustomAgentRuntime,
	request: IncomingMessage,
	response: ServerResponse,
	authorizationToken: string | undefined,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://localhost");
	try {
		if (!isAuthorized(request, authorizationToken)) {
			sendJson(response, 401, { error: { code: "unauthorized", message: "Bearer token required" } });
			return;
		}
		if (request.method === "GET" && url.pathname === "/agents") {
			sendJson(
				response,
				200,
				runtime.listAgents().map((agent) => ({
					id: agent.id,
					description: agent.description,
					model: agent.model,
					subagents: agent.subagents ?? [],
					tools: agent.tools ?? [],
					mcp: agent.mcp ?? [],
				})),
			);
			return;
		}
		if (request.method === "GET" && url.pathname === "/sessions") {
			sendJson(response, 200, await runtime.listSessions());
			return;
		}
		const streamAgentId = agentIdFromPath(url.pathname, "/runs/stream");
		if (request.method === "POST" && streamAgentId) {
			await runStream(runtime, request, response, streamAgentId, parseRunRequest(await readRequest(request)));
			return;
		}
		const runAgentId = agentIdFromPath(url.pathname, "/runs");
		if (request.method === "POST" && runAgentId) {
			const body = parseRunRequest(await readRequest(request));
			const client = clientAbortSignal(request, response);
			try {
				const result = await runtime.run(runAgentId, { prompt: body.prompt } satisfies AgentInput, {
					cwd: body.cwd,
					sessionId: body.sessionId,
					signal: client.signal,
				});
				if (!response.destroyed) sendJson(response, 200, redactTraceValue(runSummary(result)));
			} finally {
				client.cleanup();
			}
			return;
		}
		sendJson(response, 404, { error: { code: "not_found", message: "Route not found" } });
	} catch (error) {
		const failure = toCustomAgentError(error);
		if (!response.headersSent)
			sendJson(response, statusFor(failure), { error: { code: failure.code, message: failure.message } });
		else response.end();
	}
}

export async function startCustomAgentServer(options: {
	runtime: CustomAgentRuntime;
	host?: string;
	port?: number;
	authorizationToken?: string;
}): Promise<CustomAgentServer> {
	const host = options.host ?? "127.0.0.1";
	if (!isLoopbackHost(host) && !options.authorizationToken) {
		throw new CustomAgentError("config_invalid", "A bearer token is required when binding to a non-loopback host");
	}
	const server = createServer((request, response) => {
		void handle(options.runtime, request, response, options.authorizationToken);
	});
	const port = options.port ?? 8787;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const bound = server.address();
	const boundPort = typeof bound === "object" && bound !== null ? bound.port : port;
	return {
		server,
		address: `http://${host}:${boundPort}`,
		close: async () => {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
}

export type { AgentRunResult };
