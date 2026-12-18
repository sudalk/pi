import type { ServerResponse } from "node:http";
import { dirname } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
	type CustomAgentRuntime,
	createCustomAgentRuntimeFromConfig,
	PiAuthJsonCredentialStore,
} from "@earendil-works/pi-custom-agent";
import { type AgentCatalogEntry, discoverAgents } from "./http.ts";

export interface ChatStreamRequest {
	agentId: string;
	prompt: string;
	sessionId?: string;
}

function sendSse(response: ServerResponse, event: string, value: unknown): void {
	response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
}

/**
 * Streaming chat over a Custom Agent runtime. Runtimes are cached per config
 * file so the first request pays the config/model/MCP setup cost and later
 * requests reuse it. Sessions are per chat request unless a sessionId is
 * supplied.
 */
export class AgentChatService {
	private readonly searchRoot: string;
	private readonly runtimes = new Map<string, Promise<CustomAgentRuntime>>();

	constructor(options: { searchRoot: string }) {
		this.searchRoot = options.searchRoot;
	}

	async agents(): Promise<AgentCatalogEntry[]> {
		return await discoverAgents(this.searchRoot);
	}

	async stream(response: ServerResponse, request: ChatStreamRequest, signal: AbortSignal): Promise<void> {
		const catalog = await this.agents();
		const entry = catalog.find((agent) => agent.id === request.agentId);
		if (!entry) throw new Error(`Agent ${request.agentId} was not found in the catalog`);
		const runtime = await this.runtimeFor(entry.configPath);
		const cwd = dirname(entry.configPath);
		let session: Awaited<ReturnType<CustomAgentRuntime["createSession"]>> | undefined;
		let unsubscribe: (() => void) | undefined;
		try {
			session = await runtime.createSession({ agentId: entry.id, cwd, sessionId: request.sessionId });
			if (signal.aborted) throw new Error("Client disconnected during session setup");
			unsubscribe = session.subscribe((event) => sendSse(response, "event", event));
			response.writeHead(200, {
				"cache-control": "no-cache",
				connection: "keep-alive",
				"content-type": "text/event-stream; charset=utf-8",
			});
			try {
				const result = await session.run({ prompt: request.prompt }, { signal });
				if (!response.destroyed) sendSse(response, "result", result);
			} catch (error) {
				if (!response.destroyed) {
					sendSse(response, "error", {
						error: {
							code: error instanceof Error && "code" in error ? String(error.code) : "run_failed",
							message: error instanceof Error ? error.message : String(error),
						},
					});
				}
			}
		} finally {
			unsubscribe?.();
			if (session && !request.sessionId) await session.dispose();
			if (!response.destroyed && response.headersSent) response.end();
		}
	}

	async dispose(): Promise<void> {
		const runtimes = await Promise.allSettled([...this.runtimes.values()]);
		this.runtimes.clear();
		await Promise.all(runtimes.flatMap((result) => (result.status === "fulfilled" ? [result.value.dispose()] : [])));
	}

	private runtimeFor(configPath: string): Promise<CustomAgentRuntime> {
		let promise = this.runtimes.get(configPath);
		if (!promise) {
			promise = createCustomAgentRuntimeFromConfig({
				configPath,
				models: builtinModels({ credentials: new PiAuthJsonCredentialStore() }),
				cwd: dirname(configPath),
			}).catch((error: unknown) => {
				this.runtimes.delete(configPath);
				throw error;
			});
			this.runtimes.set(configPath, promise);
		}
		return promise;
	}
}
