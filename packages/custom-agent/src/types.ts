import type {
	AgentHarnessEvent,
	AgentHarnessTool,
	AgentMessage,
	ExecutionEnv,
	Session,
	Skill,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Models, Usage } from "@earendil-works/pi-ai";
import type { CustomAgentRuntime, CustomAgentSession } from "./runtime.ts";

export type SystemPromptSource = string | { file: string };

export interface AgentModelSelection {
	provider: string;
	modelId: string;
}

export interface AgentLimits {
	maxParallelSubAgents?: number;
	maxSubAgentDepth?: number;
	maxTokens?: number;
	maxTurns?: number;
	timeoutMs?: number;
}

export interface McpEnvReference {
	fromEnv: string;
}

export type McpEnvironmentValue = string | McpEnvReference;

export interface McpServerDefinition {
	transport: "http" | "stdio";
	url?: string;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, McpEnvironmentValue>;
	headers?: Record<string, McpEnvironmentValue>;
}

export interface McpServerSelection {
	server: string;
	tools?: "*" | string[];
	resources?: boolean;
	prompts?: boolean;
}

export interface AgentDefinition {
	id: string;
	description?: string;
	model: AgentModelSelection;
	thinkingLevel?: ThinkingLevel;
	systemPrompt: SystemPromptSource;
	tools?: string[];
	skills?: string[];
	mcp?: McpServerSelection[];
	subagents?: string[];
	limits?: AgentLimits;
}

export interface ResolvedAgentDefinition extends Omit<AgentDefinition, "systemPrompt" | "skills"> {
	systemPrompt: string;
	skillPaths: string[];
	definitionHash: string;
	sourcePath?: string;
}

export interface CustomAgentConfig {
	agents: AgentDefinition[];
	agentFiles?: string[];
	mcpServers?: Record<string, McpServerDefinition>;
	storage?: {
		backend?: "jsonl" | "memory";
		directory?: string;
	};
	traces?: {
		directory?: string;
	};
}

export interface ResolvedCustomAgentConfig {
	agents: ResolvedAgentDefinition[];
	mcpServers: Record<string, McpServerDefinition>;
	storage: {
		backend: "jsonl" | "memory";
		directory: string;
	};
	traces: {
		directory: string;
	};
	configPath: string;
}

export interface CustomAgentToolContext {
	runtime: CustomAgentRuntime;
	session: CustomAgentSession;
	run: ActiveRunContext;
	env: ExecutionEnv;
	recordTrace(type: AgentTraceEvent["type"], payload: unknown): void;
}

export type CustomAgentTool = AgentHarnessTool<CustomAgentToolContext>;

export interface SkillBundleFile {
	/** POSIX-style path relative to the Skill bundle root. */
	relativePath: string;
	/** Immutable file contents captured while preparing the session. */
	content: Uint8Array;
	/** Source POSIX permission bits. */
	mode: number;
	/** Source file size in bytes. */
	size: number;
	/** SHA-256 digest of the source file contents. */
	sha256: string;
}

export interface SkillBundle {
	name: string;
	/** Absolute host path containing the Skill file and its relative resources. */
	sourceDirectory: string;
	/** Absolute host path to the model-visible Skill definition file. */
	sourceFile: string;
	/** Path to the Skill definition file relative to sourceDirectory. */
	entryPath: string;
	/** SHA-256 digest covering every bundled path and file digest. */
	sha256: string;
	files: SkillBundleFile[];
}

export interface ExecutionEnvFactoryResult {
	env: ExecutionEnv;
	/** Maps host Skill definition paths to their corresponding paths inside env. */
	skillFilePaths: Record<string, string>;
}

export type ExecutionEnvFactory = (options: {
	agentId: string;
	cwd: string;
	sessionId: string;
	skillBundles: SkillBundle[];
}) => ExecutionEnv | ExecutionEnvFactoryResult | Promise<ExecutionEnv | ExecutionEnvFactoryResult>;

export interface CreateSessionOptions {
	agentId: string;
	cwd?: string;
	sessionId?: string;
	parentRunId?: string;
	parentSessionId?: string;
	depth?: number;
	maxSubAgentDepth?: number;
}

export interface AgentInput {
	prompt: string;
	images?: ImageContent[];
}

export interface AgentRunOptions {
	signal?: AbortSignal;
}

export interface ActiveRunContext {
	runId: string;
	parentRunId?: string;
	depth: number;
	maxSubAgentDepth?: number;
	childRuns: AgentRunResult[];
	startedAt: number;
}

export interface TranscriptEvent {
	type: "assistant" | "tool_result" | "user";
	timestamp: number;
	content: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

export type TraceEventType = "agent" | "mcp" | "run_end" | "run_start" | "subagent";

export interface AgentTraceEvent {
	sequence: number;
	timestamp: number;
	type: TraceEventType;
	runId: string;
	parentRunId?: string;
	agentId: string;
	sessionId: string;
	payload: unknown;
}

export interface AgentArtifacts {
	definition?: string;
	result?: string;
	trace?: string;
	transcript?: string;
}

export type AgentRunOutcome = "success" | "failed" | "aborted";

export interface AgentTraceSummary {
	eventCount: number;
	firstSequence?: number;
	lastSequence?: number;
	sha256: string;
}

export interface AgentRunResult {
	runId: string;
	parentRunId?: string;
	agentId: string;
	sessionId: string;
	output: string;
	stopReason: AssistantMessage["stopReason"];
	outcome: AgentRunOutcome;
	transcript: TranscriptEvent[];
	trace: AgentTraceEvent[];
	traceSummary: AgentTraceSummary;
	usage: {
		self: Usage;
		descendants: Usage;
		total: Usage;
	};
	timing: {
		startedAt: number;
		endedAt: number;
		durationMs: number;
	};
	artifacts: AgentArtifacts;
	error?: {
		code: string;
		message: string;
	};
}

export interface SessionDescriptor {
	id: string;
	createdAt: string;
	cwd: string;
	parentSessionId?: string;
}

export interface SessionBinding {
	agentId: string;
	definitionHash: string;
	cwd: string;
}

export interface CustomSessionStore {
	create(options: {
		cwd: string;
		id?: string;
		parentSessionId?: string;
		metadata?: Record<string, unknown>;
	}): Promise<Session>;
	open(id: string): Promise<Session>;
	fork(
		parentSessionId: string,
		options: { cwd: string; id?: string; metadata?: Record<string, unknown> },
	): Promise<Session>;
	getBinding(id: string): Promise<SessionBinding | undefined>;
	list(): Promise<SessionDescriptor[]>;
	dispose(): Promise<void>;
}

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
}

export interface McpPromptDefinition {
	name: string;
	description?: string;
}

export interface McpCallResult {
	content: Array<{ type: "image"; data: string; mimeType: string } | { type: "text"; text: string }>;
	details?: unknown;
	isError?: boolean;
}

export interface McpConnection {
	listPrompts(): Promise<McpPromptDefinition[]>;
	listResources(): Promise<McpResourceDefinition[]>;
	listTools(): Promise<McpToolDefinition[]>;
	callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
	getPrompt(name: string, args: Record<string, string>, signal?: AbortSignal): Promise<McpCallResult>;
	readResource(uri: string, signal?: AbortSignal): Promise<McpCallResult>;
	close(): Promise<void>;
}

export interface McpConnectionFactory {
	connect(serverId: string, definition: McpServerDefinition): Promise<McpConnection>;
}

export interface CustomAgentRuntimeOptions {
	models: Models;
	sessionStore: CustomSessionStore;
	executionEnvFactory?: ExecutionEnvFactory;
	mcpConnectionFactory?: McpConnectionFactory;
	mcpServers?: Record<string, McpServerDefinition>;
	traceDirectory?: string;
}

export interface CustomAgentEvent {
	runId: string;
	parentRunId?: string;
	agentId: string;
	sessionId: string;
	event: AgentHarnessEvent;
}

export type CustomAgentEventListener = (event: CustomAgentEvent) => void | Promise<void>;

export interface AgentRuntimeSnapshot {
	agents: ResolvedAgentDefinition[];
	models: Models;
	tools: CustomAgentTool[];
	sessionStore: CustomSessionStore;
}

export type AgentSessionMessage = AgentMessage;
export type LoadedSkill = Skill;
