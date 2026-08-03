import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { CustomAgentRuntime } from "../src/runtime.ts";
import { InMemoryCustomSessionStore, JsonlCustomSessionStore } from "../src/session.ts";
import { redactTraceValue } from "../src/trace.ts";
import type { CustomAgentTool } from "../src/types.ts";

let providerCount = 0;

function createRuntime(traceDirectory?: string): {
	runtime: CustomAgentRuntime;
	provider: ReturnType<typeof fauxProvider>;
} {
	const models = createModels();
	const provider = fauxProvider({ provider: `faux-runtime-${++providerCount}` });
	models.setProvider(provider.provider);
	return {
		runtime: new CustomAgentRuntime({ models, sessionStore: new InMemoryCustomSessionStore(), traceDirectory }),
		provider,
	};
}

describe("CustomAgentRuntime", () => {
	it("runs configured tools and persists an isolated trace artifact", async () => {
		const traceDirectory = await mkdtemp(join(tmpdir(), "pi-custom-agent-trace-"));
		const { runtime, provider } = createRuntime(traceDirectory);
		const echoSchema = Type.Object({ value: Type.String() });
		const echo: CustomAgentTool = {
			name: "echo",
			label: "echo",
			description: "Echo a value",
			parameters: echoSchema,
			execute: async (_toolCallId, params) => {
				const value = params as { value: string };
				return { content: [{ type: "text", text: `echo:${value.value}` }], details: { echoed: value.value } };
			},
		};
		runtime.registerTool(echo);
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Use the echo tool when asked.",
			tools: ["echo"],
		});
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { value: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Echo completed."),
		]);

		const result = await runtime.run("assistant", { prompt: "Echo hello" });
		try {
			expect(result.output).toBe("Echo completed.");
			expect(result.transcript).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "user", content: "Echo hello" }),
					expect.objectContaining({ type: "tool_result", toolName: "echo", content: "echo:hello" }),
				]),
			);
			expect(result.trace.some((event) => event.type === "agent")).toBe(true);
			expect(result.usage.self.totalTokens).toBeGreaterThan(0);
			expect(result.artifacts.trace).toBeDefined();
			const trace = await readFile(result.artifacts.trace!, "utf8");
			expect(trace).toContain("run_start");
			expect(trace).toContain("run_end");
			expect(trace).not.toContain('"error":"undefined"');
			const artifactResult = JSON.parse(await readFile(result.artifacts.result!, "utf8")) as Record<string, unknown>;
			expect(artifactResult.trace).toBeUndefined();
			expect(artifactResult.outcome).toBe("success");
			expect((artifactResult.traceSummary as { eventCount: number }).eventCount).toBe(result.trace.length);
		} finally {
			await runtime.dispose();
		}
	});

	it("resumes an explicit session without retaining transcript from the prior run result", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Reply concisely.",
		});
		provider.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		const first = await runtime.run("assistant", { prompt: "one" });
		try {
			const second = await runtime.run("assistant", { prompt: "two" }, { sessionId: first.sessionId });
			expect(second.output).toBe("second");
			expect(second.transcript).toEqual(
				expect.arrayContaining([expect.objectContaining({ type: "user", content: "two" })]),
			);
			expect(second.transcript.some((entry) => entry.content === "one")).toBe(false);
		} finally {
			await runtime.dispose();
		}
	});

	it("rejects reopening a session with a different Agent definition", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgents([
			{
				id: "first",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "First Agent.",
			},
			{
				id: "second",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Second Agent.",
			},
		]);
		provider.setResponses([fauxAssistantMessage("first")]);
		const first = await runtime.run("first", { prompt: "Hello" });
		try {
			await expect(runtime.run("second", { prompt: "Hello" }, { sessionId: first.sessionId })).rejects.toMatchObject(
				{
					code: "invalid_argument",
					message: expect.stringContaining("does not match"),
				},
			);
		} finally {
			await runtime.dispose();
		}
	});

	it("persists the Agent binding in JSONL sessions", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-session-binding-"));
		const models = createModels();
		const provider = fauxProvider({ provider: `faux-session-binding-${++providerCount}` });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({
			models,
			sessionStore: new JsonlCustomSessionStore({ cwd: root, sessionsDirectory: join(root, "sessions") }),
		});
		runtime.registerAgents([
			{
				id: "first",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "First Agent.",
			},
			{
				id: "second",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Second Agent.",
			},
		]);
		provider.setResponses([fauxAssistantMessage("first")]);
		const first = await runtime.run("first", { prompt: "Hello" });
		try {
			await expect(runtime.createSession({ agentId: "second", sessionId: first.sessionId })).rejects.toMatchObject({
				code: "invalid_argument",
			});
		} finally {
			await runtime.dispose();
		}
	});

	it("restores the persisted cwd and rejects a conflicting cwd", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-session-cwd-"));
		const workspace = join(root, "workspace");
		await mkdir(workspace);
		const models = createModels();
		const provider = fauxProvider({ provider: `faux-session-cwd-${++providerCount}` });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({
			models,
			sessionStore: new JsonlCustomSessionStore({ cwd: root, sessionsDirectory: join(root, "sessions") }),
		});
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Answer.",
		});
		provider.setResponses([fauxAssistantMessage("first")]);
		const first = await runtime.run("assistant", { prompt: "Hello" }, { cwd: workspace });
		try {
			const resumed = await runtime.createSession({ agentId: "assistant", sessionId: first.sessionId });
			expect(resumed.cwd).toBe(workspace);
			await resumed.dispose();
			await expect(
				runtime.createSession({ agentId: "assistant", sessionId: first.sessionId, cwd: root }),
			).rejects.toMatchObject({ code: "invalid_argument", message: expect.stringContaining("is bound to") });
		} finally {
			await runtime.dispose();
		}
	});

	it("reports limits.timeoutMs expiry with error code timeout", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgent({
			id: "slow",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Answer.",
			limits: { timeoutMs: 10 },
		});
		provider.setResponses([
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 100));
				return fauxAssistantMessage("too late");
			},
		]);
		try {
			const result = await runtime.run("slow", { prompt: "Hello" });
			expect(result.error).toMatchObject({ code: "timeout" });
			expect(result.error?.message).toContain("10 ms");
			expect(result.outcome).toBe("aborted");
		} finally {
			await runtime.dispose();
		}
	});

	it("does not call the provider for a pre-aborted run", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Answer.",
		});
		provider.setResponses([fauxAssistantMessage("must not be used")]);
		const controller = new AbortController();
		controller.abort();
		try {
			await expect(
				runtime.run("assistant", { prompt: "Hello" }, { signal: controller.signal }),
			).rejects.toMatchObject({
				code: "aborted",
			});
		} finally {
			await runtime.dispose();
		}
	});

	it("invalidates programmatic Agent sessions when skill content changes", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-programmatic-skill-"));
		const skillDirectory = join(root, "research");
		await mkdir(skillDirectory);
		const skillPath = join(skillDirectory, "SKILL.md");
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version one."].join("\n"),
		);
		const { runtime, provider } = createRuntime();
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Answer.",
			skills: [skillDirectory],
		});
		provider.setResponses([fauxAssistantMessage("first")]);
		const first = await runtime.run("assistant", { prompt: "Hello" });
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version two."].join("\n"),
		);
		try {
			await expect(
				runtime.createSession({ agentId: "assistant", sessionId: first.sessionId }),
			).rejects.toMatchObject({
				code: "invalid_argument",
				message: expect.stringContaining("does not match"),
			});
		} finally {
			await runtime.dispose();
		}
	});

	it("redacts sensitive trace fields without redacting token usage", () => {
		expect(
			redactTraceValue({
				"X-Api-Key": "secret-key",
				"X-Access-Token": "access-token",
				"X-Refresh-Token": "refresh-token",
				Authorization: "Bearer secret-token",
				cookie: "session=secret",
				usage: { totalTokens: 42 },
			}),
		).toEqual({
			"X-Api-Key": "[REDACTED]",
			"X-Access-Token": "[REDACTED]",
			"X-Refresh-Token": "[REDACTED]",
			Authorization: "[REDACTED]",
			cookie: "[REDACTED]",
			usage: { totalTokens: 42 },
		});
	});

	it("omits undefined trace properties instead of serializing their string representation", () => {
		expect(redactTraceValue({ error: undefined, nested: { optional: undefined } })).toEqual({ nested: {} });
	});
});
