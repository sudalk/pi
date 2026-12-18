import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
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
	it("routes all default coding tools through the injected execution environment", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-custom-agent-env-"));
		const models = createModels();
		const provider = fauxProvider({ provider: `faux-execution-env-${++providerCount}` });
		models.setProvider(provider.provider);
		const calls: string[] = [];
		const factoryOptions: Array<{ agentId: string; cwd: string; sessionId: string }> = [];
		let cleanupCount = 0;
		const runtime = new CustomAgentRuntime({
			models,
			sessionStore: new InMemoryCustomSessionStore(),
			executionEnvFactory: (options) => {
				factoryOptions.push(options);
				const env = new NodeExecutionEnv({ cwd: options.cwd });
				const writeFile = env.writeFile.bind(env);
				const readBinaryFile = env.readBinaryFile.bind(env);
				const readTextFile = env.readTextFile.bind(env);
				const exec = env.exec.bind(env);
				const cleanup = env.cleanup.bind(env);
				env.writeFile = async (...args) => {
					calls.push("write");
					return await writeFile(...args);
				};
				env.readBinaryFile = async (...args) => {
					calls.push("read");
					return await readBinaryFile(...args);
				};
				env.readTextFile = async (...args) => {
					calls.push("edit");
					return await readTextFile(...args);
				};
				env.exec = async (...args) => {
					calls.push("bash");
					return await exec(...args);
				};
				env.cleanup = async () => {
					cleanupCount++;
					await cleanup();
				};
				return env;
			},
		});
		runtime.registerDefaultCodingTools();
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Use the requested tools.",
			tools: ["write", "read", "edit", "bash"],
		});
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "sandbox.txt", content: "before\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("read", { path: "sandbox.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[
					fauxToolCall("edit", {
						path: "sandbox.txt",
						edits: [{ oldText: "before", newText: "after" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("bash", { command: "cat sandbox.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("All tools completed."),
		]);

		try {
			const result = await runtime.run("assistant", { prompt: "Exercise every coding tool." }, { cwd });
			expect(result.output).toBe("All tools completed.");
			expect(factoryOptions).toEqual([
				expect.objectContaining({ agentId: "assistant", cwd, sessionId: result.sessionId }),
			]);
			expect(calls).toEqual(expect.arrayContaining(["write", "read", "edit", "bash"]));
			expect(await readFile(join(cwd, "sandbox.txt"), "utf8")).toBe("after\n");
			expect(cleanupCount).toBe(1);
		} finally {
			await runtime.dispose();
		}
	});

	it("provides complete Skill bundles to the execution environment and maps prompt paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-skill-bundle-"));
		const skillDirectory = join(root, "review-skill");
		await mkdir(join(skillDirectory, "scripts"), { recursive: true });
		await mkdir(join(skillDirectory, "references"), { recursive: true });
		await mkdir(join(skillDirectory, "assets"), { recursive: true });
		const skillPath = join(skillDirectory, "SKILL.md");
		await writeFile(
			skillPath,
			["---", "name: review-skill", "description: Review a fixture.", "---", "Run scripts/check.sh."].join("\n"),
		);
		await writeFile(join(skillDirectory, "scripts", "check.sh"), "#!/bin/sh\necho checked\n");
		await writeFile(join(skillDirectory, "references", "policy.md"), "Policy\n");
		await writeFile(join(skillDirectory, "assets", "template.json"), '{"status":"pending"}\n');

		const models = createModels();
		const provider = fauxProvider({ provider: `faux-skill-bundle-${++providerCount}` });
		models.setProvider(provider.provider);
		let capturedSystemPrompt = "";
		let receivedFiles: string[] = [];
		const runtime = new CustomAgentRuntime({
			models,
			sessionStore: new InMemoryCustomSessionStore(),
			executionEnvFactory: (options) => {
				const bundle = options.skillBundles[0];
				if (!bundle) throw new Error("missing Skill bundle");
				receivedFiles = bundle.files.map((file) => file.relativePath);
				return {
					env: new NodeExecutionEnv({ cwd: options.cwd }),
					skillFilePaths: { [bundle.sourceFile]: `/opt/pi/skills/${bundle.name}/${bundle.sha256}/SKILL.md` },
				};
			},
		});
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Use the configured Skill.",
			skills: [skillDirectory],
		});
		provider.setResponses([
			(context) => {
				capturedSystemPrompt = context.systemPrompt ?? "";
				return fauxAssistantMessage("done");
			},
		]);

		try {
			await runtime.run("assistant", { prompt: "Review" }, { cwd: root });
			expect(receivedFiles).toEqual([
				"assets/template.json",
				"references/policy.md",
				"scripts/check.sh",
				"SKILL.md",
			]);
			expect(capturedSystemPrompt).toContain("/opt/pi/skills/review-skill/");
			expect(capturedSystemPrompt).not.toContain(skillPath);
		} finally {
			await runtime.dispose();
		}
	});

	it("rejects an execution environment that omits a Skill path mapping", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-missing-skill-map-"));
		const skillDirectory = join(root, "review-skill");
		await mkdir(skillDirectory);
		await writeFile(
			join(skillDirectory, "SKILL.md"),
			["---", "name: review-skill", "description: Review a fixture.", "---", "Review."].join("\n"),
		);
		const models = createModels();
		const provider = fauxProvider({ provider: `faux-missing-skill-map-${++providerCount}` });
		models.setProvider(provider.provider);
		const runtime = new CustomAgentRuntime({
			models,
			sessionStore: new InMemoryCustomSessionStore(),
			executionEnvFactory: (options) => ({ env: new NodeExecutionEnv({ cwd: options.cwd }), skillFilePaths: {} }),
		});
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Use the configured Skill.",
			skills: [skillDirectory],
		});

		try {
			await expect(runtime.createSession({ agentId: "assistant", cwd: root })).rejects.toMatchObject({
				code: "config_invalid",
				message: expect.stringContaining("did not map Skill review-skill"),
			});
		} finally {
			await runtime.dispose();
		}
	});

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

	it("invalidates programmatic Agent sessions when a Skill resource changes", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-programmatic-skill-resource-"));
		const skillDirectory = join(root, "research");
		await mkdir(join(skillDirectory, "scripts"), { recursive: true });
		await writeFile(
			join(skillDirectory, "SKILL.md"),
			["---", "name: research", "description: Research a topic.", "---", "Run scripts/research.sh."].join("\n"),
		);
		const scriptPath = join(skillDirectory, "scripts", "research.sh");
		await writeFile(scriptPath, "#!/bin/sh\necho one\n");
		const { runtime, provider } = createRuntime();
		runtime.registerAgent({
			id: "assistant",
			model: { provider: provider.getModel().provider, modelId: provider.getModel().id },
			systemPrompt: "Answer.",
			skills: [skillDirectory],
		});
		provider.setResponses([fauxAssistantMessage("first")]);
		const first = await runtime.run("assistant", { prompt: "Hello" });
		await writeFile(scriptPath, "#!/bin/sh\necho two\n");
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
