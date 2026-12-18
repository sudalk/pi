import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
	AgentHarness,
	type AgentHarnessEvent,
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
	type ExecutionEnv,
	formatSkillsForSystemPrompt,
	loadSkills,
	type Session,
	type Skill,
	uuidv7,
} from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { type AssistantMessage, contentText, type Models, type Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CustomAgentError, toCustomAgentError } from "./errors.ts";
import { McpManager } from "./mcp.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { addUsage, emptyUsage, extractTranscript, persistArtifacts, summarizeTrace, TraceRecorder } from "./trace.ts";
import type {
	ActiveRunContext,
	AgentDefinition,
	AgentInput,
	AgentRunOptions,
	AgentRunResult,
	CreateSessionOptions,
	CustomAgentEvent,
	CustomAgentEventListener,
	CustomAgentRuntimeOptions,
	CustomAgentTool,
	CustomAgentToolContext,
	CustomSessionStore,
	ExecutionEnvFactory,
	ExecutionEnvFactoryResult,
	ResolvedAgentDefinition,
	SkillBundle,
	SkillBundleFile,
} from "./types.ts";

type DelegationContext = "fork" | "fresh" | "summary";

interface DelegationRequest {
	agent: string;
	task: string;
	context?: DelegationContext;
}

interface DelegationResult {
	agentId: string;
	runId: string;
	sessionId: string;
	output: string;
	stopReason: string;
}

const delegationTaskSchema = Type.Object({
	agent: Type.String({ description: "Registered subagent id" }),
	task: Type.String({ description: "Task delegated to the subagent" }),
	context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("summary"), Type.Literal("fork")])),
});

const delegateSchema = Type.Object({
	agent: Type.Optional(Type.String({ description: "Registered subagent id" })),
	task: Type.Optional(Type.String({ description: "Task delegated to the subagent" })),
	context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("summary"), Type.Literal("fork")])),
	tasks: Type.Optional(Type.Array(delegationTaskSchema, { description: "Parallel delegation requests" })),
	chain: Type.Optional(Type.Array(delegationTaskSchema, { description: "Sequential delegation requests" })),
});

function usageFromAssistant(message: AssistantMessage): Usage {
	return message.usage;
}

function normalizeAssistantError(message: AssistantMessage): AgentRunResult["error"] | undefined {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	return {
		code: message.stopReason === "aborted" ? "aborted" : "unknown",
		message: message.errorMessage ?? `Agent stopped with ${message.stopReason}`,
	};
}

function hashDefinition(definition: AgentDefinition): string {
	return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

function isExecutionEnvFactoryResult(
	value: ExecutionEnv | ExecutionEnvFactoryResult,
): value is ExecutionEnvFactoryResult {
	return "env" in value;
}

function skillRelativePath(root: string, path: string): string {
	const value = relative(root, path);
	if (value === "" || value.startsWith("..") || isAbsolute(value)) {
		throw new CustomAgentError("config_invalid", `Skill resource ${path} is outside ${root}`);
	}
	return value.split(sep).join("/");
}

async function collectSkillBundle(env: ExecutionEnv, skill: Skill): Promise<SkillBundle> {
	const sourceDirectory = dirname(skill.filePath);
	const files: SkillBundleFile[] = [];
	const visit = async (directory: string): Promise<void> => {
		const listed = await env.listDir(directory);
		if (!listed.ok) {
			throw new CustomAgentError(
				"config_invalid",
				`Failed to list Skill resources at ${directory}: ${listed.error.message}`,
			);
		}
		for (const entry of listed.value.sort((left, right) => left.name.localeCompare(right.name))) {
			if (entry.kind === "directory") {
				if (entry.name === ".git" || entry.name === "node_modules") continue;
				await visit(entry.path);
				continue;
			}
			if (entry.kind === "symlink") {
				throw new CustomAgentError(
					"config_invalid",
					`Skill ${skill.name} contains unsupported symlink ${entry.path}`,
				);
			}
			let handle: Awaited<ReturnType<typeof open>> | undefined;
			try {
				handle = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW);
				const [content, metadata] = await Promise.all([handle.readFile(), handle.stat()]);
				files.push({
					relativePath: skillRelativePath(sourceDirectory, entry.path),
					content,
					mode: metadata.mode & 0o777,
					size: content.byteLength,
					sha256: createHash("sha256").update(content).digest("hex"),
				});
			} catch (error) {
				throw new CustomAgentError(
					"config_invalid",
					`Failed to read Skill resource ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				await handle?.close();
			}
		}
	};
	await visit(sourceDirectory);
	files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
	const digest = createHash("sha256");
	for (const file of files) {
		digest
			.update(file.relativePath)
			.update("\0")
			.update(file.mode.toString(8))
			.update("\0")
			.update(file.sha256)
			.update("\0");
	}
	return {
		name: skill.name,
		sourceDirectory,
		sourceFile: skill.filePath,
		entryPath: skillRelativePath(sourceDirectory, skill.filePath),
		sha256: digest.digest("hex"),
		files,
	};
}

function asResolvedDefinition(definition: AgentDefinition): ResolvedAgentDefinition {
	const systemPrompt = typeof definition.systemPrompt === "string" ? definition.systemPrompt : "";
	if (!systemPrompt) {
		throw new CustomAgentError(
			"invalid_argument",
			`Agent ${definition.id} must use a resolved string system prompt when registered programmatically`,
		);
	}
	return {
		...definition,
		systemPrompt,
		skillPaths: definition.skills ?? [],
		definitionHash: hashDefinition(definition),
	};
}

async function runWithConcurrency<T>(tasks: Array<() => Promise<T>>, maximum: number): Promise<T[]> {
	const results: T[] = new Array(tasks.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			const index = next++;
			if (index >= tasks.length) return;
			results[index] = await tasks[index]!();
		}
	};
	await Promise.all(Array.from({ length: Math.min(maximum, tasks.length) }, () => worker()));
	return results;
}

export class CustomAgentSession {
	public id = "";
	public readonly agentId: string;
	public readonly cwd: string;
	private readonly runtime: CustomAgentRuntime;
	private readonly definition: ResolvedAgentDefinition;
	private readonly session: Session;
	private readonly env: ExecutionEnv;
	private readonly harness: AgentHarness<CustomAgentToolContext, Skill, never, CustomAgentTool>;
	private readonly listeners = new Set<CustomAgentEventListener>();
	private readonly activeChildren = new Set<CustomAgentSession>();
	private readonly parentRunId: string | undefined;
	private readonly depth: number;
	private readonly maxSubAgentDepth: number | undefined;
	private activeRun: ActiveRunContext | undefined;
	private activeTrace: TraceRecorder | undefined;
	private disposed = false;

	constructor(options: {
		runtime: CustomAgentRuntime;
		definition: ResolvedAgentDefinition;
		session: Session;
		cwd: string;
		env: ExecutionEnv;
		tools: CustomAgentTool[];
		skills: Skill[];
		parentRunId?: string;
		depth: number;
		maxSubAgentDepth?: number;
	}) {
		this.runtime = options.runtime;
		this.definition = options.definition;
		this.session = options.session;
		this.cwd = options.cwd;
		this.agentId = options.definition.id;
		this.parentRunId = options.parentRunId;
		this.depth = options.depth;
		this.maxSubAgentDepth = options.maxSubAgentDepth;
		this.env = options.env;
		const activeToolNames = options.tools.map((tool) => tool.name);
		this.harness = new AgentHarness({
			models: this.runtime.models,
			session: options.session,
			model: this.runtime.resolveModel(options.definition),
			thinkingLevel: options.definition.thinkingLevel ?? "off",
			tools: options.tools,
			activeToolNames,
			resources: { skills: options.skills },
			toolContext: () => this.toolContext(),
			systemPrompt: ({ resources, activeTools }) =>
				buildSystemPrompt({
					definition: this.definition,
					skills: resources.skills ?? [],
					tools: activeTools,
					cwd: this.env.cwd,
				}),
		});
		this.harness.subscribe(async (event) => await this.handleHarnessEvent(event));
	}

	async initialize(): Promise<void> {
		const metadata = await this.session.getMetadata();
		this.id = metadata.id;
	}

	get definitionHash(): string {
		return this.definition.definitionHash;
	}

	get isRunning(): boolean {
		return this.activeRun !== undefined;
	}

	get delegationDepthLimit(): number | undefined {
		return this.maxSubAgentDepth;
	}

	subscribe(listener: CustomAgentEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async run(input: AgentInput, options: AgentRunOptions = {}): Promise<AgentRunResult> {
		if (this.disposed) throw new CustomAgentError("invalid_argument", `Session ${this.id} is disposed`);
		if (this.activeRun) throw new CustomAgentError("busy", `Session ${this.id} is already running`);
		if (options.signal?.aborted) throw new CustomAgentError("aborted", "Agent run was aborted before it started");
		const startedAt = Date.now();
		const run: ActiveRunContext = {
			runId: uuidv7(),
			parentRunId: this.parentRunId,
			depth: this.depth,
			maxSubAgentDepth: this.maxSubAgentDepth,
			childRuns: [],
			startedAt,
		};
		this.activeRun = run;
		this.activeTrace = new TraceRecorder({
			runId: run.runId,
			parentRunId: run.parentRunId,
			agentId: this.agentId,
			sessionId: this.id,
		});
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const abortOnSignal = (): void => {
			void this.abort();
		};
		try {
			options.signal?.addEventListener("abort", abortOnSignal, { once: true });
			if (options.signal?.aborted) {
				await this.abort();
				throw new CustomAgentError("aborted", "Agent run was aborted before it started");
			}
			this.activeTrace.record("run_start", { definitionHash: this.definition.definitionHash, input: input.prompt });
			const entryCountBeforeRun = (await this.session.getEntries()).length;
			await this.session.appendCustomEntry("custom_agent_run_start", {
				runId: run.runId,
				agentId: this.agentId,
				definitionHash: this.definition.definitionHash,
				startedAt,
			});
			if (options.signal?.aborted) {
				await this.abort();
				throw new CustomAgentError("aborted", "Agent run was aborted before the model request");
			}
			if (this.definition.limits?.timeoutMs) {
				timeout = setTimeout(() => {
					timedOut = true;
					abortOnSignal();
				}, this.definition.limits.timeoutMs);
			}

			let assistant: AssistantMessage;
			try {
				assistant = await this.harness.prompt(input.prompt, { images: input.images });
			} catch (error) {
				const failure = toCustomAgentError(error);
				assistant = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: this.runtime.resolveModel(this.definition).api,
					provider: this.definition.model.provider,
					model: this.definition.model.modelId,
					stopReason: options.signal?.aborted ? "aborted" : "error",
					errorMessage: failure.message,
					timestamp: Date.now(),
					usage: emptyUsage(),
				};
			}

			const endedAt = Date.now();
			const transcript = await extractTranscript(this.session, entryCountBeforeRun);
			const descendants = addUsage(...run.childRuns.map((child) => child.usage.total));
			const self = this.usageFromTrace();
			const error = timedOut
				? {
						code: "timeout" as const,
						message: `Agent run exceeded the ${this.definition.limits?.timeoutMs} ms limit`,
					}
				: normalizeAssistantError(assistant);
			const result: AgentRunResult = {
				runId: run.runId,
				parentRunId: run.parentRunId,
				agentId: this.agentId,
				sessionId: this.id,
				output: contentText(assistant.content, ""),
				stopReason: assistant.stopReason,
				outcome:
					assistant.stopReason === "stop" ? "success" : assistant.stopReason === "aborted" ? "aborted" : "failed",
				transcript,
				trace: [],
				traceSummary: { eventCount: 0, sha256: "" },
				usage: { self, descendants, total: addUsage(self, descendants) },
				timing: { startedAt, endedAt, durationMs: endedAt - startedAt },
				artifacts: {},
				...(error ? { error } : {}),
			};
			this.activeTrace.record("run_end", {
				stopReason: result.stopReason,
				usage: result.usage,
				durationMs: result.timing.durationMs,
				...(result.error ? { error: result.error } : {}),
			});
			result.trace = this.activeTrace.snapshot();
			result.traceSummary = summarizeTrace(result.trace);
			// 辅助持久化失败不应丢弃已成功的运行结果：记录告警并返回结果。
			try {
				const { artifacts: _artifacts, trace: _trace, ...resultSummary } = result;
				result.artifacts = await persistArtifacts({
					directory: this.runtime.traceDirectory,
					runId: result.runId,
					definition: this.definition,
					result: resultSummary,
					trace: result.trace,
					transcript: result.transcript,
				});
			} catch (error) {
				result.artifacts = {};
				console.error(
					`Failed to persist artifacts for run ${result.runId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			try {
				await this.session.appendCustomEntry("custom_agent_run_end", {
					runId: result.runId,
					stopReason: result.stopReason,
					endedAt,
					artifacts: result.artifacts,
				});
			} catch (error) {
				console.error(
					`Failed to persist run_end entry for run ${result.runId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return result;
		} finally {
			if (timeout) clearTimeout(timeout);
			options.signal?.removeEventListener("abort", abortOnSignal);
			this.activeRun = undefined;
			this.activeTrace = undefined;
		}
	}

	async abort(): Promise<void> {
		await Promise.all([...this.activeChildren].map(async (child) => await child.abort()));
		await this.harness.abort();
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		await this.abort();
		this.harness.requestShutdown();
		await this.harness.waitForShutdown();
		await this.env.cleanup();
		this.disposed = true;
		this.runtime.forgetSession(this.id);
	}

	async summary(): Promise<string> {
		const transcript = await extractTranscript(this.session);
		return transcript
			.map((event) => `${event.type}: ${event.content}`)
			.join("\n")
			.slice(-12000);
	}

	addChild(session: CustomAgentSession): void {
		this.activeChildren.add(session);
	}

	removeChild(session: CustomAgentSession): void {
		this.activeChildren.delete(session);
	}

	private toolContext(): CustomAgentToolContext {
		if (!this.activeRun || !this.activeTrace)
			throw new CustomAgentError("busy", "Tool context requested outside an active run");
		return {
			runtime: this.runtime,
			session: this,
			run: this.activeRun,
			env: this.env,
			recordTrace: (type, payload) => {
				this.activeTrace?.record(type, payload);
			},
		};
	}

	private async handleHarnessEvent(event: AgentHarnessEvent): Promise<void> {
		if (!this.activeRun || !this.activeTrace) return;
		this.activeTrace.recordHarnessEvent(event);
		if (event.type === "turn_start" && this.definition.limits?.maxTurns) {
			const turns = this.activeTrace.snapshot().filter((traceEvent) => {
				if (traceEvent.type !== "agent" || !traceEvent.payload || typeof traceEvent.payload !== "object")
					return false;
				return "type" in traceEvent.payload && traceEvent.payload.type === "turn_start";
			}).length;
			if (turns > this.definition.limits.maxTurns) void this.abort();
		}
		if (event.type === "message_end" && event.message.role === "assistant" && this.definition.limits?.maxTokens) {
			const usage = this.usageFromTrace();
			if (usage.totalTokens > this.definition.limits.maxTokens) void this.abort();
		}
		const emitted: CustomAgentEvent = {
			runId: this.activeRun.runId,
			parentRunId: this.activeRun.parentRunId,
			agentId: this.agentId,
			sessionId: this.id,
			event,
		};
		for (const listener of this.listeners) await listener(emitted);
	}

	private usageFromTrace(): Usage {
		const assistantUsages: Usage[] = [];
		for (const event of this.activeTrace?.snapshot() ?? []) {
			if (event.type !== "agent" || !event.payload || typeof event.payload !== "object") continue;
			const payload = event.payload;
			if (
				"type" in payload &&
				payload.type === "message_end" &&
				"message" in payload &&
				this.isAssistantMessage(payload.message)
			) {
				assistantUsages.push(usageFromAssistant(payload.message));
			}
			if ("type" in payload && payload.type === "tool_result" && "usage" in payload && this.isUsage(payload.usage)) {
				assistantUsages.push(payload.usage);
			}
		}
		return addUsage(...assistantUsages);
	}

	private isUsage(value: unknown): value is Usage {
		return (
			typeof value === "object" &&
			value !== null &&
			"input" in value &&
			typeof value.input === "number" &&
			"totalTokens" in value &&
			typeof value.totalTokens === "number"
		);
	}

	private isAssistantMessage(value: unknown): value is AssistantMessage {
		return (
			typeof value === "object" &&
			value !== null &&
			"role" in value &&
			value.role === "assistant" &&
			"usage" in value
		);
	}
}

export class CustomAgentRuntime {
	public readonly models: Models;
	public readonly traceDirectory: string | undefined;
	private readonly sessionStore: CustomSessionStore;
	private readonly definitions = new Map<string, ResolvedAgentDefinition>();
	private readonly tools = new Map<string, CustomAgentTool>();
	private readonly sessions = new Map<string, CustomAgentSession>();
	private readonly mcpManager: McpManager;
	private readonly executionEnvFactory: ExecutionEnvFactory;

	constructor(options: CustomAgentRuntimeOptions) {
		this.models = options.models;
		this.sessionStore = options.sessionStore;
		this.traceDirectory = options.traceDirectory;
		this.executionEnvFactory =
			options.executionEnvFactory ?? ((factoryOptions) => new NodeExecutionEnv({ cwd: factoryOptions.cwd }));
		this.mcpManager = new McpManager({ definitions: options.mcpServers, factory: options.mcpConnectionFactory });
	}

	registerAgent(definition: ResolvedAgentDefinition | AgentDefinition): void {
		const resolved = "definitionHash" in definition ? definition : asResolvedDefinition(definition);
		if (this.definitions.has(resolved.id))
			throw new CustomAgentError("invalid_argument", `Duplicate agent id: ${resolved.id}`);
		this.definitions.set(resolved.id, resolved);
	}

	registerAgents(definitions: Array<ResolvedAgentDefinition | AgentDefinition>): void {
		for (const definition of definitions) this.registerAgent(definition);
		this.validateAgentReferences();
	}

	registerTool(tool: CustomAgentTool): void {
		if (this.tools.has(tool.name))
			throw new CustomAgentError("invalid_argument", `Duplicate tool name: ${tool.name}`);
		this.tools.set(tool.name, tool);
	}

	registerDefaultCodingTools(): void {
		this.registerTool(createReadTool<CustomAgentToolContext>());
		this.registerTool(createWriteTool<CustomAgentToolContext>());
		this.registerTool(createEditTool<CustomAgentToolContext>());
		this.registerTool(createBashTool<CustomAgentToolContext>());
	}

	listAgents(): ResolvedAgentDefinition[] {
		return [...this.definitions.values()];
	}

	getAgent(id: string): ResolvedAgentDefinition {
		const definition = this.definitions.get(id);
		if (!definition) throw new CustomAgentError("agent_not_found", `Unknown agent: ${id}`);
		return definition;
	}

	resolveModel(definition: ResolvedAgentDefinition) {
		const model = this.models.getModel(definition.model.provider, definition.model.modelId);
		if (!model) {
			throw new CustomAgentError(
				"model_not_found",
				`Unknown model ${definition.model.provider}/${definition.model.modelId} for ${definition.id}`,
			);
		}
		return model;
	}

	async createSession(options: CreateSessionOptions): Promise<CustomAgentSession> {
		this.validateAgentReferences();
		const registeredDefinition = this.getAgent(options.agentId);
		const requestedCwd = resolve(options.cwd ?? process.cwd());
		let cwd = requestedCwd;
		let active: CustomAgentSession | undefined;
		let binding: Awaited<ReturnType<CustomSessionStore["getBinding"]>>;
		if (options.sessionId) {
			active = this.sessions.get(options.sessionId);
			if (active) {
				if (active.agentId !== registeredDefinition.id) {
					throw new CustomAgentError(
						"invalid_argument",
						`Session ${options.sessionId} does not match the requested Agent definition`,
					);
				}
				if (options.cwd !== undefined && active.cwd !== requestedCwd) {
					throw new CustomAgentError(
						"invalid_argument",
						`Session ${options.sessionId} is bound to ${active.cwd}, not ${requestedCwd}`,
					);
				}
				cwd = active.cwd;
			} else {
				binding = await this.sessionStore.getBinding(options.sessionId);
				if (!binding) {
					throw new CustomAgentError(
						"invalid_argument",
						`Session ${options.sessionId} has no Custom Agent binding`,
					);
				}
				if (binding.agentId !== registeredDefinition.id) {
					throw new CustomAgentError(
						"invalid_argument",
						`Session ${options.sessionId} does not match the requested Agent definition`,
					);
				}
				if (options.cwd !== undefined && binding.cwd !== requestedCwd) {
					throw new CustomAgentError(
						"invalid_argument",
						`Session ${options.sessionId} is bound to ${binding.cwd}, not ${requestedCwd}`,
					);
				}
				cwd = binding.cwd;
			}
		}
		const prepared = await this.prepareDefinition(registeredDefinition, cwd);
		const definition = prepared.definition;
		if (active) {
			if (active.definitionHash !== definition.definitionHash) {
				throw new CustomAgentError(
					"invalid_argument",
					`Session ${options.sessionId} does not match the requested Agent definition`,
				);
			}
			return active;
		}
		if (binding && binding.definitionHash !== definition.definitionHash) {
			throw new CustomAgentError(
				"invalid_argument",
				`Session ${options.sessionId} does not match the requested Agent definition`,
			);
		}
		const session = options.sessionId
			? await this.sessionStore.open(options.sessionId)
			: await this.sessionStore.create({
					cwd,
					parentSessionId: options.parentSessionId,
					metadata: { agentId: definition.id, definitionHash: definition.definitionHash },
				});
		return await this.createSessionFromCoreSession({
			definition,
			session,
			cwd,
			parentRunId: options.parentRunId,
			depth: options.depth ?? 0,
			maxSubAgentDepth: this.minimumDepthLimit(options.maxSubAgentDepth, definition.limits?.maxSubAgentDepth),
			skills: prepared.skills,
			skillBundles: prepared.skillBundles,
		});
	}

	async run(
		agentId: string,
		input: AgentInput,
		options: AgentRunOptions & { cwd?: string; sessionId?: string } = {},
	): Promise<AgentRunResult> {
		const session = await this.createSession({ agentId, cwd: options.cwd, sessionId: options.sessionId });
		try {
			return await session.run(input, options);
		} finally {
			if (!options.sessionId) await session.dispose();
		}
	}

	async listSessions() {
		return await this.sessionStore.list();
	}

	async runSubAgent(
		parent: CustomAgentSession,
		context: CustomAgentToolContext,
		request: DelegationRequest,
	): Promise<AgentRunResult> {
		const parentDefinition = this.getAgent(parent.agentId);
		if (!(parentDefinition.subagents ?? []).includes(request.agent)) {
			throw new CustomAgentError("subagent", `${parent.agentId} cannot delegate to ${request.agent}`);
		}
		const depth = context.run.depth + 1;
		const childDefinition = this.getAgent(request.agent);
		const maxSubAgentDepth = this.minimumDepthLimit(
			parent.delegationDepthLimit,
			childDefinition.limits?.maxSubAgentDepth,
		);
		if (maxSubAgentDepth !== undefined && depth > maxSubAgentDepth) {
			throw new CustomAgentError("subagent", `Subagent depth exceeds ${maxSubAgentDepth}`);
		}
		const mode = request.context ?? "fresh";
		let child: CustomAgentSession;
		if (mode === "fork") {
			const prepared = await this.prepareDefinition(childDefinition, parent.cwd);
			const session = await this.sessionStore.fork(parent.id, {
				cwd: parent.cwd,
				metadata: {
					agentId: prepared.definition.id,
					definitionHash: prepared.definition.definitionHash,
					parentRunId: context.run.runId,
				},
			});
			child = await this.createSessionFromCoreSession({
				definition: prepared.definition,
				session,
				cwd: parent.cwd,
				parentRunId: context.run.runId,
				depth,
				maxSubAgentDepth,
				skills: prepared.skills,
				skillBundles: prepared.skillBundles,
			});
		} else {
			child = await this.createSession({
				agentId: request.agent,
				cwd: parent.cwd,
				parentRunId: context.run.runId,
				parentSessionId: parent.id,
				depth,
				maxSubAgentDepth,
			});
		}
		parent.addChild(child);
		context.recordTrace("subagent", {
			phase: "start",
			agentId: request.agent,
			context: mode,
			childSessionId: child.id,
		});
		try {
			const prompt =
				mode === "summary"
					? `Parent session summary:\n${await parent.summary()}\n\nDelegated task:\n${request.task}`
					: request.task;
			const result = await child.run({ prompt });
			context.run.childRuns.push(result);
			context.recordTrace("subagent", {
				phase: "end",
				agentId: request.agent,
				childRunId: result.runId,
				childSessionId: result.sessionId,
				stopReason: result.stopReason,
			});
			return result;
		} finally {
			parent.removeChild(child);
			await child.dispose();
		}
	}

	async dispose(): Promise<void> {
		await Promise.all([...this.sessions.values()].map(async (session) => await session.dispose()));
		await this.mcpManager.close();
		await this.sessionStore.dispose();
	}

	forgetSession(id: string): void {
		this.sessions.delete(id);
	}

	private async createSessionFromCoreSession(options: {
		definition: ResolvedAgentDefinition;
		session: Session;
		cwd: string;
		parentRunId?: string;
		depth: number;
		maxSubAgentDepth?: number;
		skills: Skill[];
		skillBundles: SkillBundle[];
	}): Promise<CustomAgentSession> {
		const localTools = (options.definition.tools ?? []).map((name) => {
			const tool = this.tools.get(name);
			if (!tool) throw new CustomAgentError("tool_not_found", `Unknown tool ${name} for ${options.definition.id}`);
			return tool;
		});
		const mcpTools = await this.mcpManager.resolveTools(options.definition.mcp ?? []);
		const delegate = (options.definition.subagents?.length ?? 0) > 0 ? [this.createDelegateTool()] : [];
		const tools = [...localTools, ...mcpTools, ...delegate];
		const duplicate = tools.find(
			(tool, index) => tools.findIndex((candidate) => candidate.name === tool.name) !== index,
		);
		if (duplicate) throw new CustomAgentError("invalid_argument", `Duplicate resolved tool ${duplicate.name}`);
		const metadata = await options.session.getMetadata();
		const createdEnv = await this.executionEnvFactory({
			agentId: options.definition.id,
			cwd: options.cwd,
			sessionId: metadata.id,
			skillBundles: options.skillBundles,
		});
		const env = isExecutionEnvFactoryResult(createdEnv) ? createdEnv.env : createdEnv;
		try {
			const skillFilePaths = isExecutionEnvFactoryResult(createdEnv) ? createdEnv.skillFilePaths : undefined;
			const skills = options.skills.map((skill) => {
				const filePath = skillFilePaths?.[skill.filePath];
				if (skillFilePaths && !filePath) {
					throw new CustomAgentError(
						"config_invalid",
						`Execution environment did not map Skill ${skill.name} at ${skill.filePath}`,
					);
				}
				return filePath ? { ...skill, filePath } : skill;
			});
			const session = new CustomAgentSession({ ...options, skills, runtime: this, tools, env });
			await session.initialize();
			this.sessions.set(session.id, session);
			return session;
		} catch (error) {
			await env.cleanup();
			throw error;
		}
	}

	private createDelegateTool(): CustomAgentTool {
		return {
			name: "delegate",
			label: "delegate",
			description:
				"Delegate isolated work to configured subagents. Supports one request, parallel tasks, or a sequential chain.",
			parameters: delegateSchema,
			execute: async (_toolCallId, params, signal, _onUpdate, context) => {
				const value = params as {
					agent?: string;
					task?: string;
					context?: DelegationContext;
					tasks?: DelegationRequest[];
					chain?: DelegationRequest[];
				};
				const modes =
					Number(Boolean(value.agent && value.task)) +
					Number((value.tasks?.length ?? 0) > 0) +
					Number((value.chain?.length ?? 0) > 0);
				if (modes !== 1)
					throw new CustomAgentError("subagent", "Provide exactly one of agent/task, tasks, or chain");
				// 子 Agent 输出可能很长，截断后再拼进父上下文，避免撑爆上下文窗口。
				const MAX_DELEGATION_OUTPUT_LENGTH = 8000;
				const truncateOutput = (output: string): string =>
					output.length > MAX_DELEGATION_OUTPUT_LENGTH
						? `${output.slice(0, MAX_DELEGATION_OUTPUT_LENGTH)}\n…（输出过长，已截断）`
						: output;
				const makeResult = (result: AgentRunResult): DelegationResult => ({
					agentId: result.agentId,
					runId: result.runId,
					sessionId: result.sessionId,
					output: truncateOutput(result.output),
					stopReason: result.stopReason,
				});
				let results: DelegationResult[];
				if (value.tasks?.length) {
					const maximum =
						this.getAgent(context.session.agentId).limits?.maxParallelSubAgents ?? value.tasks.length;
					results = await runWithConcurrency(
						value.tasks.map(
							(task) => async () => makeResult(await this.runSubAgent(context.session, context, task)),
						),
						maximum,
					);
				} else if (value.chain?.length) {
					results = [];
					let previous = "";
					for (const request of value.chain) {
						if (signal?.aborted) throw new CustomAgentError("aborted", "Delegation aborted");
						const result = await this.runSubAgent(context.session, context, {
							...request,
							task: request.task.replace(/\{previous\}/g, previous),
						});
						previous = result.output;
						results.push(makeResult(result));
					}
				} else {
					results = [
						makeResult(
							await this.runSubAgent(context.session, context, {
								agent: value.agent!,
								task: value.task!,
								context: value.context,
							}),
						),
					];
				}
				return {
					content: [
						{ type: "text", text: results.map((result) => `${result.agentId}: ${result.output}`).join("\n\n") },
					],
					details: { results },
				};
			},
		};
	}

	private validateAgentReferences(): void {
		for (const definition of this.definitions.values()) {
			for (const subagent of definition.subagents ?? []) {
				if (!this.definitions.has(subagent)) {
					throw new CustomAgentError("agent_not_found", `Unknown subagent ${subagent} for ${definition.id}`);
				}
			}
		}
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const visit = (id: string): void => {
			if (visited.has(id)) return;
			if (visiting.has(id)) throw new CustomAgentError("subagent", `Subagent references form a cycle at ${id}`);
			visiting.add(id);
			for (const child of this.getAgent(id).subagents ?? []) visit(child);
			visiting.delete(id);
			visited.add(id);
		};
		for (const id of this.definitions.keys()) visit(id);
	}

	private async prepareDefinition(
		definition: ResolvedAgentDefinition,
		cwd: string,
	): Promise<{ definition: ResolvedAgentDefinition; skills: Skill[]; skillBundles: SkillBundle[] }> {
		if (definition.skillPaths.length === 0) return { definition, skills: [], skillBundles: [] };
		const resourceEnv = new NodeExecutionEnv({ cwd });
		let loaded: Awaited<ReturnType<typeof loadSkills>>;
		let skillBundles: SkillBundle[];
		try {
			loaded = await loadSkills(resourceEnv, definition.skillPaths);
			skillBundles = await Promise.all(
				loaded.skills.map(async (skill) => await collectSkillBundle(resourceEnv, skill)),
			);
		} finally {
			await resourceEnv.cleanup();
		}
		if (loaded.diagnostics.length > 0) {
			const diagnostic = loaded.diagnostics[0]!;
			throw new CustomAgentError("config_invalid", `Failed to load skill ${diagnostic.path}: ${diagnostic.message}`);
		}
		if (loaded.skills.length === 0) {
			throw new CustomAgentError("config_invalid", `No usable skills found for ${definition.id}`);
		}
		const skillDigest = createHash("sha256")
			.update(
				JSON.stringify(
					loaded.skills
						.map((skill, index) => ({
							content: skill.content,
							description: skill.description,
							disableModelInvocation: skill.disableModelInvocation,
							filePath: skill.filePath,
							name: skill.name,
							bundleSha256: skillBundles[index]!.sha256,
						}))
						.sort((left, right) => left.filePath.localeCompare(right.filePath)),
				),
			)
			.digest("hex");
		return {
			definition: {
				...definition,
				definitionHash: createHash("sha256").update(definition.definitionHash).update(skillDigest).digest("hex"),
			},
			skills: loaded.skills,
			skillBundles,
		};
	}

	private minimumDepthLimit(first: number | undefined, second: number | undefined): number | undefined {
		if (first === undefined) return second;
		if (second === undefined) return first;
		return Math.min(first, second);
	}
}

export function createCustomAgentRuntime(options: CustomAgentRuntimeOptions): CustomAgentRuntime {
	return new CustomAgentRuntime(options);
}

export function skillPrompt(skills: Skill[]): string {
	return formatSkillsForSystemPrompt(skills);
}
