import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CustomAgentRuntime } from "../src/runtime.ts";
import { startCustomAgentServer } from "../src/server.ts";
import { InMemoryCustomSessionStore } from "../src/session.ts";

describe("Custom Agent HTTP server", () => {
	it("lists agents and runs an agent through the local API", async () => {
		const models = createModels();
		const provider = fauxProvider({ provider: "faux-server" });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({ models, sessionStore: new InMemoryCustomSessionStore() });
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Return a direct answer.",
		});
		provider.setResponses([fauxAssistantMessage("served")]);
		const server = await startCustomAgentServer({ runtime, port: 0 });
		try {
			const agents = await fetch(`${server.address}/agents`);
			expect(agents.status).toBe(200);
			expect(await agents.json()).toEqual([expect.objectContaining({ id: "assistant" })]);

			const run = await fetch(`${server.address}/agents/assistant/runs`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ prompt: "Hello" }),
			});
			expect(run.status).toBe(200);
			expect(await run.json()).toMatchObject({ output: "served", agentId: "assistant" });
		} finally {
			await server.close();
			await runtime.dispose();
		}
	});

	it("requires bearer authentication when configured and rejects unauthenticated public binds", async () => {
		const models = createModels();
		const provider = fauxProvider({ provider: "faux-server-auth" });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({ models, sessionStore: new InMemoryCustomSessionStore() });
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Return a direct answer.",
		});
		await expect(startCustomAgentServer({ runtime, host: "0.0.0.0", port: 0 })).rejects.toMatchObject({
			code: "config_invalid",
		});
		const server = await startCustomAgentServer({ runtime, port: 0, authorizationToken: "test-token" });
		try {
			const anonymous = await fetch(`${server.address}/agents`);
			expect(anonymous.status).toBe(401);
			const authenticated = await fetch(`${server.address}/agents`, {
				headers: { authorization: "Bearer test-token" },
			});
			expect(authenticated.status).toBe(200);
		} finally {
			await server.close();
			await runtime.dispose();
		}
	});

	it("returns an HTTP error when SSE session initialization fails", async () => {
		const models = createModels();
		const provider = fauxProvider({ provider: "faux-server-stream-error" });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({ models, sessionStore: new InMemoryCustomSessionStore() });
		const server = await startCustomAgentServer({ runtime, port: 0 });
		try {
			const response = await fetch(`${server.address}/agents/missing/runs/stream`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ prompt: "Hello" }),
			});
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({ error: { code: "agent_not_found" } });
		} finally {
			await server.close();
			await runtime.dispose();
		}
	});
});
