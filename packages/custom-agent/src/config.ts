import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { loadSkills } from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { parse } from "yaml";
import { CustomAgentError } from "./errors.ts";
import type {
	AgentLimits,
	CustomAgentConfig,
	McpEnvironmentValue,
	McpServerDefinition,
	McpServerSelection,
	ResolvedAgentDefinition,
	ResolvedCustomAgentConfig,
	SystemPromptSource,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
	throw new CustomAgentError("config_invalid", `${path}: ${message}`);
}

function assertKnownKeys(value: Record<string, unknown>, allowed: string[], path: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) fail(path, `Unknown field ${key}`);
	}
}

function expectString(value: unknown, path: string): string {
	if (typeof value !== "string" || value.length === 0) fail(path, "Expected a non-empty string");
	return value;
}

function optionalStringArray(value: unknown, path: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
		fail(path, "Expected an array of non-empty strings");
	}
	return value;
}

function resolveConfigPath(baseDirectory: string, path: string): string {
	return isAbsolute(path) ? resolve(path) : resolve(baseDirectory, path);
}

function stableJson(value: unknown): string {
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")} ]`;
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(String(value));
}

function hashDefinition(definition: Omit<ResolvedAgentDefinition, "definitionHash">, skillDigest: string): string {
	return createHash("sha256").update(stableJson({ definition, skillDigest })).digest("hex");
}

async function hashSkillDirectories(paths: string[], path: string): Promise<string> {
	const env = new NodeExecutionEnv({ cwd: process.cwd() });
	const skills: Array<{
		content: string;
		description: string;
		disableModelInvocation?: boolean;
		filePath: string;
		name: string;
	}> = [];
	try {
		for (const directory of paths) {
			let info: Awaited<ReturnType<typeof stat>>;
			try {
				info = await stat(directory);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				fail(path, `Skill directory ${directory}: ${message}`);
			}
			if (!info.isDirectory()) fail(path, `Skill path ${directory} must be a directory`);
			const loaded = await loadSkills(env, directory);
			if (loaded.diagnostics.length > 0) {
				const diagnostic = loaded.diagnostics[0]!;
				fail(path, `Failed to load skill ${diagnostic.path}: ${diagnostic.message}`);
			}
			if (loaded.skills.length === 0) fail(path, `Skill directory ${directory} contains no usable skill files`);
			skills.push(...loaded.skills);
		}
		return createHash("sha256")
			.update(
				stableJson(
					skills
						.sort((left, right) => left.filePath.localeCompare(right.filePath))
						.map((skill) => ({
							content: skill.content,
							description: skill.description,
							disableModelInvocation: skill.disableModelInvocation,
							filePath: skill.filePath,
							name: skill.name,
						})),
				),
			)
			.digest("hex");
	} finally {
		await env.cleanup();
	}
}

function parseLimits(value: unknown, path: string): AgentLimits | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) fail(path, "Expected an object");
	assertKnownKeys(value, ["maxParallelSubAgents", "maxSubAgentDepth", "maxTokens", "maxTurns", "timeoutMs"], path);
	for (const [key, number] of Object.entries(value)) {
		if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) {
			fail(`${path}.${key}`, "Expected a positive finite number");
		}
	}
	return value as AgentLimits;
}

function parsePrompt(value: unknown, baseDirectory: string, path: string): Promise<string> | string {
	if (typeof value === "string") return value;
	if (!isRecord(value)) fail(path, "Expected a string or { file } object");
	assertKnownKeys(value, ["file"], path);
	const file = expectString(value.file, `${path}.file`);
	return readFile(resolveConfigPath(baseDirectory, file), "utf8").catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		throw new CustomAgentError("config_invalid", `${path}.file: ${message}`);
	});
}

function parseMcpEnvironmentValue(value: unknown, path: string): McpEnvironmentValue {
	if (typeof value === "string") return value;
	if (!isRecord(value)) fail(path, "Expected a string or { fromEnv } object");
	assertKnownKeys(value, ["fromEnv"], path);
	return { fromEnv: expectString(value.fromEnv, `${path}.fromEnv`) };
}

function parseMcpServer(value: unknown, baseDirectory: string, path: string): McpServerDefinition {
	if (!isRecord(value)) fail(path, "Expected an object");
	assertKnownKeys(value, ["args", "command", "cwd", "env", "headers", "transport", "url"], path);
	const transport = value.transport;
	if (transport !== "stdio" && transport !== "http") fail(`${path}.transport`, 'Expected "stdio" or "http"');
	const definition: McpServerDefinition = {
		transport,
		args: optionalStringArray(value.args, `${path}.args`),
		cwd:
			value.cwd === undefined ? undefined : resolveConfigPath(baseDirectory, expectString(value.cwd, `${path}.cwd`)),
	};
	if (transport === "stdio") definition.command = expectString(value.command, `${path}.command`);
	if (transport === "http") definition.url = expectString(value.url, `${path}.url`);
	for (const field of ["env", "headers"] as const) {
		const raw = value[field];
		if (raw === undefined) continue;
		if (!isRecord(raw)) fail(`${path}.${field}`, "Expected an object");
		definition[field] = Object.fromEntries(
			Object.entries(raw).map(([key, entry]) => [key, parseMcpEnvironmentValue(entry, `${path}.${field}.${key}`)]),
		);
	}
	return definition;
}

function parseMcpSelections(value: unknown, path: string): McpServerSelection[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) fail(path, "Expected an array");
	return value.map((entry, index) => {
		const entryPath = `${path}[${index}]`;
		if (!isRecord(entry)) fail(entryPath, "Expected an object");
		assertKnownKeys(entry, ["prompts", "resources", "server", "tools"], entryPath);
		const tools = entry.tools;
		if (tools !== undefined && tools !== "*" && !Array.isArray(tools))
			fail(`${entryPath}.tools`, 'Expected "*" or array');
		if (Array.isArray(tools) && tools.some((tool) => typeof tool !== "string")) {
			fail(`${entryPath}.tools`, "Expected an array of strings");
		}
		for (const field of ["prompts", "resources"] as const) {
			if (entry[field] !== undefined && typeof entry[field] !== "boolean")
				fail(`${entryPath}.${field}`, "Expected boolean");
		}
		return {
			server: expectString(entry.server, `${entryPath}.server`),
			tools: tools as "*" | string[] | undefined,
			resources: entry.resources as boolean | undefined,
			prompts: entry.prompts as boolean | undefined,
		};
	});
}

async function parseAgent(
	value: unknown,
	baseDirectory: string,
	path: string,
	defaultId?: string,
): Promise<ResolvedAgentDefinition> {
	if (!isRecord(value)) fail(path, "Expected an object");
	assertKnownKeys(
		value,
		["description", "id", "limits", "mcp", "model", "skills", "subagents", "systemPrompt", "thinkingLevel", "tools"],
		path,
	);
	const id = value.id === undefined ? defaultId : expectString(value.id, `${path}.id`);
	if (!id) fail(`${path}.id`, "Expected a non-empty string");
	if (!isRecord(value.model)) fail(`${path}.model`, "Expected an object");
	assertKnownKeys(value.model, ["modelId", "provider"], `${path}.model`);
	const thinkingLevel = value.thinkingLevel;
	if (
		thinkingLevel !== undefined &&
		!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinkingLevel as string)
	) {
		fail(`${path}.thinkingLevel`, "Invalid thinking level");
	}
	const systemPrompt = await parsePrompt(value.systemPrompt, baseDirectory, `${path}.systemPrompt`);
	const skillPaths = (optionalStringArray(value.skills, `${path}.skills`) ?? []).map((skill) =>
		resolveConfigPath(baseDirectory, skill),
	);
	const skillDigest = await hashSkillDirectories(skillPaths, `${path}.skills`);
	const raw: Omit<ResolvedAgentDefinition, "definitionHash"> = {
		id,
		description: value.description === undefined ? undefined : expectString(value.description, `${path}.description`),
		model: {
			provider: expectString(value.model.provider, `${path}.model.provider`),
			modelId: expectString(value.model.modelId, `${path}.model.modelId`),
		},
		thinkingLevel: thinkingLevel as ResolvedAgentDefinition["thinkingLevel"],
		systemPrompt,
		tools: optionalStringArray(value.tools, `${path}.tools`),
		skillPaths,
		mcp: parseMcpSelections(value.mcp, `${path}.mcp`),
		subagents: optionalStringArray(value.subagents, `${path}.subagents`),
		limits: parseLimits(value.limits, `${path}.limits`),
		sourcePath: path,
	};
	return { ...raw, definitionHash: hashDefinition(raw, skillDigest) };
}

async function parseConfigFile(path: string): Promise<unknown> {
	let source: string;
	try {
		source = await readFile(path, "utf8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new CustomAgentError("config_invalid", `${path}: ${message}`);
	}
	try {
		return parse(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new CustomAgentError("config_invalid", `${path}: ${message}`);
	}
}

export async function loadCustomAgentConfig(configPath: string): Promise<ResolvedCustomAgentConfig> {
	const absolutePath = resolve(configPath);
	const baseDirectory = dirname(absolutePath);
	const raw = await parseConfigFile(absolutePath);
	if (!isRecord(raw)) fail(absolutePath, "Expected an object");
	assertKnownKeys(raw, ["agentFiles", "agents", "mcpServers", "storage", "traces"], absolutePath);

	const mcpServers: Record<string, McpServerDefinition> = {};
	if (raw.mcpServers !== undefined) {
		if (!isRecord(raw.mcpServers)) fail(`${absolutePath}.mcpServers`, "Expected an object");
		for (const [id, value] of Object.entries(raw.mcpServers)) {
			mcpServers[id] = parseMcpServer(value, baseDirectory, `${absolutePath}.mcpServers.${id}`);
		}
	}

	const agents: ResolvedAgentDefinition[] = [];
	if (raw.agents !== undefined) {
		if (Array.isArray(raw.agents)) {
			for (const [index, agent] of raw.agents.entries()) {
				agents.push(await parseAgent(agent, baseDirectory, `${absolutePath}.agents[${index}]`));
			}
		} else if (isRecord(raw.agents)) {
			for (const [id, agent] of Object.entries(raw.agents)) {
				agents.push(await parseAgent(agent, baseDirectory, `${absolutePath}.agents.${id}`, id));
			}
		} else {
			fail(`${absolutePath}.agents`, "Expected an array or object");
		}
	}

	const agentFiles = optionalStringArray(raw.agentFiles, `${absolutePath}.agentFiles`) ?? [];
	for (const agentFile of agentFiles) {
		const path = resolveConfigPath(baseDirectory, agentFile);
		agents.push(await parseAgent(await parseConfigFile(path), dirname(path), path));
	}
	if (agents.length === 0) fail(`${absolutePath}.agents`, "Configure at least one agent");

	const duplicate = agents.find(
		(agent, index) => agents.findIndex((candidate) => candidate.id === agent.id) !== index,
	);
	if (duplicate) fail(`${duplicate.sourcePath ?? absolutePath}.id`, `Duplicate agent id ${duplicate.id}`);
	const ids = new Set(agents.map((agent) => agent.id));
	for (const agent of agents) {
		for (const subagent of agent.subagents ?? []) {
			if (!ids.has(subagent)) fail(agent.sourcePath ?? agent.id, `Unknown subagent ${subagent}`);
		}
		for (const selection of agent.mcp ?? []) {
			if (!mcpServers[selection.server])
				fail(agent.sourcePath ?? agent.id, `Unknown MCP server ${selection.server}`);
		}
	}
	assertAcyclic(agents);

	const storage = raw.storage;
	if (storage !== undefined && !isRecord(storage)) fail(`${absolutePath}.storage`, "Expected an object");
	if (storage) assertKnownKeys(storage, ["backend", "directory"], `${absolutePath}.storage`);
	const backend = storage?.backend ?? "jsonl";
	if (backend !== "jsonl" && backend !== "memory")
		fail(`${absolutePath}.storage.backend`, 'Expected "jsonl" or "memory"');
	const storageDirectory = resolveConfigPath(baseDirectory, (storage?.directory as string | undefined) ?? "sessions");
	if (storage?.directory !== undefined) expectString(storage.directory, `${absolutePath}.storage.directory`);

	const traces = raw.traces;
	if (traces !== undefined && !isRecord(traces)) fail(`${absolutePath}.traces`, "Expected an object");
	if (traces) assertKnownKeys(traces, ["directory"], `${absolutePath}.traces`);
	if (traces?.directory !== undefined) expectString(traces.directory, `${absolutePath}.traces.directory`);
	const traceDirectory = resolveConfigPath(baseDirectory, (traces?.directory as string | undefined) ?? "traces");

	return {
		agents,
		mcpServers,
		storage: { backend, directory: storageDirectory },
		traces: { directory: traceDirectory },
		configPath: absolutePath,
	};
}

function assertAcyclic(agents: ResolvedAgentDefinition[]): void {
	const byId = new Map(agents.map((agent) => [agent.id, agent]));
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (id: string): void => {
		if (visited.has(id)) return;
		if (visiting.has(id)) fail(id, "Subagent references form a cycle");
		visiting.add(id);
		for (const child of byId.get(id)?.subagents ?? []) visit(child);
		visiting.delete(id);
		visited.add(id);
	};
	for (const agent of agents) visit(agent.id);
}

export function createConfig(options: CustomAgentConfig): CustomAgentConfig {
	return options;
}

export function promptSource(file: string): SystemPromptSource {
	return { file };
}
