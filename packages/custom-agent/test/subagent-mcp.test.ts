import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CustomAgentRuntime } from "../src/runtime.ts";
import { InMemoryCustomSessionStore } from "../src/session.ts";
import type { McpConnection, McpConnectionFactory } from "../src/types.ts";

let providerCount = 0;

function createRuntime(factory?: McpConnectionFactory): {
	runtime: CustomAgentRuntime;
	provider: ReturnType<typeof fauxProvider>;
} {
	const models = createModels();
	const provider = fauxProvider({ provider: `faux-orchestration-${++providerCount}` });
	models.setProvider(provider.provider);
	return {
		runtime: new CustomAgentRuntime({
			models,
			sessionStore: new InMemoryCustomSessionStore(),
			mcpServers: { docs: { transport: "stdio", command: "unused" } },
			mcpConnectionFactory: factory,
		}),
		provider,
	};
}

describe("subagents and MCP", () => {
	it("delegates to an allowed subagent and records lineage and descendant usage", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgents([
			{
				id: "coordinator",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Delegate research.",
				subagents: ["researcher"],
				limits: { maxSubAgentDepth: 2 },
			},
			{
				id: "researcher",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Research the given topic.",
			},
		]);
		provider.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("delegate", { agent: "researcher", task: "Find the key fact", context: "fresh" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("The key fact is 42."),
			fauxAssistantMessage("Coordinator answer: 42."),
		]);

		const result = await runtime.run("coordinator", { prompt: "Research the key fact" });
		try {
			expect(result.output).toBe("Coordinator answer: 42.");
			expect(result.trace).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "subagent",
						payload: expect.objectContaining({ phase: "start", agentId: "researcher" }),
					}),
					expect.objectContaining({
						type: "subagent",
						payload: expect.objectContaining({ phase: "end", agentId: "researcher" }),
					}),
				]),
			);
			expect(result.usage.descendants.totalTokens).toBeGreaterThan(0);
			expect((await runtime.listSessions()).length).toBe(2);
		} finally {
			await runtime.dispose();
		}
	});

	it("truncates long subagent output before returning it to the parent", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgents([
			{
				id: "coordinator",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Delegate research.",
				subagents: ["researcher"],
			},
			{
				id: "researcher",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Research the given topic.",
			},
		]);
		const longOutput = "x".repeat(20000);
		provider.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("delegate", { agent: "researcher", task: "Find the key fact", context: "fresh" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(longOutput),
			fauxAssistantMessage("Coordinator answer."),
		]);

		const result = await runtime.run("coordinator", { prompt: "Research the key fact" });
		try {
			expect(result.output).toBe("Coordinator answer.");
			// 父级工具结果中的子 Agent 输出被截断
			const delegateResult = result.transcript.find(
				(event) => event.type === "tool_result" && event.toolName === "delegate",
			);
			expect(delegateResult?.content.length).toBeLessThan(10000);
			expect(delegateResult?.content).toContain("已截断");
		} finally {
			await runtime.dispose();
		}
	});

	it("wraps injected MCP tools and records the MCP invocation", async () => {
		let calls = 0;
		const connection: McpConnection = {
			listPrompts: async () => [],
			listResources: async () => [],
			listTools: async () => [
				{
					name: "lookup",
					description: "Look up a fact",
					inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
				},
			],
			callTool: async (name, args) => {
				calls++;
				expect(name).toBe("lookup");
				expect(args).toEqual({ query: "pi" });
				return { content: [{ type: "text", text: "Pi is a coding agent." }] };
			},
			getPrompt: async () => ({ content: [] }),
			readResource: async () => ({ content: [] }),
			close: async () => undefined,
		};
		const factory: McpConnectionFactory = { connect: async () => connection };
		const { runtime, provider } = createRuntime(factory);
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Use docs lookup when useful.",
			mcp: [{ server: "docs", tools: ["lookup"] }],
		});
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("docs__lookup", { query: "pi" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Lookup complete."),
		]);

		const result = await runtime.run("assistant", { prompt: "What is Pi?" });
		try {
			expect(calls).toBe(1);
			expect(result.output).toBe("Lookup complete.");
			expect(result.trace).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "mcp",
						payload: expect.objectContaining({ phase: "start", toolName: "lookup" }),
					}),
					expect.objectContaining({
						type: "mcp",
						payload: expect.objectContaining({ phase: "end", toolName: "lookup" }),
					}),
				]),
			);
		} finally {
			await runtime.dispose();
		}
	});

	it("propagates the root subagent depth limit through delegation", async () => {
		const { runtime, provider } = createRuntime();
		runtime.registerAgents([
			{
				id: "root",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Delegate to child.",
				subagents: ["child"],
				limits: { maxSubAgentDepth: 1 },
			},
			{
				id: "child",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Try to delegate to grandchild.",
				subagents: ["grandchild"],
			},
			{
				id: "grandchild",
				model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
				systemPrompt: "Return a result.",
			},
		]);
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { agent: "child", task: "Delegate once more" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("delegate", { agent: "grandchild", task: "Do work" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Child stayed within the depth limit."),
			fauxAssistantMessage("Root completed."),
		]);

		const result = await runtime.run("root", { prompt: "Start" });
		try {
			expect(result.output).toBe("Root completed.");
			expect(result.usage.descendants.totalTokens).toBeGreaterThan(0);
		} finally {
			await runtime.dispose();
		}
	});
});
