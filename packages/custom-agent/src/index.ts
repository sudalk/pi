export { createConfig, loadCustomAgentConfig, promptSource } from "./config.ts";
export { PiAuthJsonCredentialStore } from "./credentials.ts";
export { CustomAgentError, toCustomAgentError } from "./errors.ts";
export { McpManager, NodeMcpConnectionFactory } from "./mcp.ts";
export { buildSystemPrompt } from "./prompt.ts";
export { CustomAgentRuntime, CustomAgentSession, createCustomAgentRuntime, skillPrompt } from "./runtime.ts";
export { startCustomAgentServer } from "./server.ts";
export { InMemoryCustomSessionStore, JsonlCustomSessionStore } from "./session.ts";
export { addUsage, emptyUsage, extractTranscript, persistArtifacts, summarizeTrace, TraceRecorder } from "./trace.ts";
export type {
	ActiveRunContext,
	AgentArtifacts,
	AgentDefinition,
	AgentInput,
	AgentLimits,
	AgentModelSelection,
	AgentRunOptions,
	AgentRunOutcome,
	AgentRunResult,
	AgentRuntimeSnapshot,
	AgentSessionMessage,
	AgentTraceEvent,
	AgentTraceSummary,
	CreateSessionOptions,
	CustomAgentConfig,
	CustomAgentEvent,
	CustomAgentEventListener,
	CustomAgentRuntimeOptions,
	CustomAgentTool,
	CustomAgentToolContext,
	CustomSessionStore,
	ExecutionEnvFactory,
	ExecutionEnvFactoryResult,
	LoadedSkill,
	McpCallResult,
	McpConnection,
	McpConnectionFactory,
	McpEnvironmentValue,
	McpPromptDefinition,
	McpResourceDefinition,
	McpServerDefinition,
	McpServerSelection,
	McpToolDefinition,
	ResolvedAgentDefinition,
	ResolvedCustomAgentConfig,
	SessionBinding,
	SessionDescriptor,
	SkillBundle,
	SkillBundleFile,
	SystemPromptSource,
	TraceEventType,
	TranscriptEvent,
} from "./types.ts";

import type { Models } from "@earendil-works/pi-ai";
import { loadCustomAgentConfig } from "./config.ts";
import { CustomAgentRuntime } from "./runtime.ts";
import { InMemoryCustomSessionStore, JsonlCustomSessionStore } from "./session.ts";
import type { ExecutionEnvFactory, McpConnectionFactory, ResolvedCustomAgentConfig } from "./types.ts";

export interface CreateCustomAgentRuntimeFromConfigOptions {
	config?: ResolvedCustomAgentConfig;
	configPath?: string;
	models: Models;
	cwd?: string;
	executionEnvFactory?: ExecutionEnvFactory;
	mcpConnectionFactory?: McpConnectionFactory;
}

export async function createCustomAgentRuntimeFromConfig(
	options: CreateCustomAgentRuntimeFromConfigOptions,
): Promise<CustomAgentRuntime> {
	const config = options.config ?? (await loadCustomAgentConfig(options.configPath ?? "pi-agent.yaml"));
	const sessionStore =
		config.storage.backend === "memory"
			? new InMemoryCustomSessionStore()
			: new JsonlCustomSessionStore({
					cwd: options.cwd ?? process.cwd(),
					sessionsDirectory: config.storage.directory,
				});
	const runtime = new CustomAgentRuntime({
		models: options.models,
		sessionStore,
		executionEnvFactory: options.executionEnvFactory,
		mcpServers: config.mcpServers,
		mcpConnectionFactory: options.mcpConnectionFactory,
		traceDirectory: config.traces.directory,
	});
	try {
		runtime.registerDefaultCodingTools();
		runtime.registerAgents(config.agents);
		return runtime;
	} catch (error) {
		await runtime.dispose();
		throw error;
	}
}
