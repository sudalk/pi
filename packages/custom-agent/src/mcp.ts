import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type TSchema, Type } from "typebox";
import { CustomAgentError } from "./errors.ts";
import type {
	CustomAgentTool,
	McpCallResult,
	McpConnection,
	McpConnectionFactory,
	McpEnvironmentValue,
	McpPromptDefinition,
	McpResourceDefinition,
	McpServerDefinition,
	McpServerSelection,
	McpToolDefinition,
} from "./types.ts";

function resolveMcpValues(values: Record<string, McpEnvironmentValue> | undefined): Record<string, string> | undefined {
	if (!values) return undefined;
	const resolved: Record<string, string> = {};
	for (const [name, value] of Object.entries(values)) {
		if (typeof value === "string") {
			resolved[name] = value;
			continue;
		}
		const environmentValue = process.env[value.fromEnv];
		if (environmentValue === undefined) {
			throw new CustomAgentError("mcp", `MCP environment variable ${value.fromEnv} is not set`);
		}
		resolved[name] = environmentValue;
	}
	return resolved;
}

function textResult(content: string, details?: unknown, isError?: boolean): McpCallResult {
	return { content: [{ type: "text", text: content }], details, isError };
}

function normalizeMcpContent(content: unknown): McpCallResult["content"] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((entry): McpCallResult["content"] => {
		if (!entry || typeof entry !== "object" || !("type" in entry)) return [];
		if (entry.type === "text" && "text" in entry && typeof entry.text === "string") {
			return [{ type: "text" as const, text: entry.text }];
		}
		if (entry.type === "image" && "data" in entry && typeof entry.data === "string" && "mimeType" in entry) {
			return typeof entry.mimeType === "string"
				? [{ type: "image" as const, data: entry.data, mimeType: entry.mimeType }]
				: [];
		}
		if (entry.type === "resource" && "resource" in entry && entry.resource && typeof entry.resource === "object") {
			const resource = entry.resource;
			if ("text" in resource && typeof resource.text === "string")
				return [{ type: "text" as const, text: resource.text }];
		}
		if (entry.type === "resource_link" && "uri" in entry && typeof entry.uri === "string") {
			return [{ type: "text" as const, text: `MCP resource: ${entry.uri}` }];
		}
		return [{ type: "text" as const, text: JSON.stringify(entry) }];
	});
}

class SdkMcpConnection implements McpConnection {
	private readonly client: Client;

	constructor(client: Client) {
		this.client = client;
	}

	async listPrompts(): Promise<McpPromptDefinition[]> {
		const prompts: McpPromptDefinition[] = [];
		let cursor: string | undefined;
		do {
			const result = await this.client.listPrompts(cursor ? { cursor } : undefined);
			prompts.push(...result.prompts.map((prompt) => ({ name: prompt.name, description: prompt.description })));
			cursor = result.nextCursor;
		} while (cursor);
		return prompts;
	}

	async listResources(): Promise<McpResourceDefinition[]> {
		const resources: McpResourceDefinition[] = [];
		let cursor: string | undefined;
		do {
			const result = await this.client.listResources(cursor ? { cursor } : undefined);
			resources.push(
				...result.resources.map((resource) => ({
					uri: resource.uri,
					name: resource.name,
					description: resource.description,
					mimeType: resource.mimeType,
				})),
			);
			cursor = result.nextCursor;
		} while (cursor);
		return resources;
	}

	async listTools(): Promise<McpToolDefinition[]> {
		const tools: McpToolDefinition[] = [];
		let cursor: string | undefined;
		do {
			const result = await this.client.listTools(cursor ? { cursor } : undefined);
			tools.push(
				...result.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema,
				})),
			);
			cursor = result.nextCursor;
		} while (cursor);
		return tools;
	}

	async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
		const result = await this.client.callTool({ name, arguments: args }, undefined, { signal });
		if (!("content" in result)) return textResult(JSON.stringify(result));
		return {
			content: normalizeMcpContent(result.content),
			details: "structuredContent" in result ? result.structuredContent : undefined,
			isError: "isError" in result && result.isError === true,
		};
	}

	async getPrompt(name: string, args: Record<string, string>, signal?: AbortSignal): Promise<McpCallResult> {
		const result = await this.client.getPrompt({ name, arguments: args }, { signal });
		return {
			content: result.messages.flatMap((message) => normalizeMcpContent([message.content])),
			details: { description: result.description },
		};
	}

	async readResource(uri: string, signal?: AbortSignal): Promise<McpCallResult> {
		const result = await this.client.readResource({ uri }, { signal });
		return {
			content: result.contents.flatMap((resource) => {
				if ("text" in resource && typeof resource.text === "string")
					return [{ type: "text" as const, text: resource.text }];
				if ("blob" in resource && typeof resource.blob === "string") {
					return [{ type: "text" as const, text: `MCP binary resource ${resource.uri}: ${resource.blob}` }];
				}
				return [];
			}),
		};
	}

	async close(): Promise<void> {
		await this.client.close();
	}
}

export class NodeMcpConnectionFactory implements McpConnectionFactory {
	async connect(_serverId: string, definition: McpServerDefinition): Promise<McpConnection> {
		const client = new Client({ name: "pi-custom-agent", version: "0.83.0" });
		if (definition.transport === "stdio") {
			if (!definition.command) throw new CustomAgentError("mcp", "stdio MCP server is missing command");
			const env = { ...getDefaultEnvironment(), ...resolveMcpValues(definition.env) };
			await client.connect(
				new StdioClientTransport({
					command: definition.command,
					args: definition.args,
					cwd: definition.cwd,
					env,
					stderr: "inherit",
				}),
			);
		} else {
			if (!definition.url) throw new CustomAgentError("mcp", "http MCP server is missing url");
			await client.connect(
				new StreamableHTTPClientTransport(new URL(definition.url), {
					requestInit: { headers: resolveMcpValues(definition.headers) },
				}),
			);
		}
		return new SdkMcpConnection(client);
	}
}

export class McpManager {
	private readonly definitions: Record<string, McpServerDefinition>;
	private readonly factory: McpConnectionFactory;
	private readonly connections = new Map<string, Promise<McpConnection>>();

	constructor(options: { definitions?: Record<string, McpServerDefinition>; factory?: McpConnectionFactory }) {
		this.definitions = options.definitions ?? {};
		this.factory = options.factory ?? new NodeMcpConnectionFactory();
	}

	async resolveTools(selections: McpServerSelection[]): Promise<CustomAgentTool[]> {
		const tools: CustomAgentTool[] = [];
		for (const selection of selections) {
			const connection = await this.connection(selection.server);
			const allowedTools = selection.tools ?? "*";
			if (allowedTools !== undefined) {
				const discovered = await connection.listTools();
				for (const tool of discovered) {
					if (allowedTools !== "*" && !allowedTools.includes(tool.name)) continue;
					tools.push(this.createTool(selection.server, tool));
				}
			}
			if (selection.resources) tools.push(this.createResourceTool(selection.server));
			if (selection.prompts) tools.push(this.createPromptTool(selection.server));
		}
		return tools;
	}

	async close(): Promise<void> {
		const connections = await Promise.allSettled(this.connections.values());
		this.connections.clear();
		await Promise.all(connections.flatMap((result) => (result.status === "fulfilled" ? [result.value.close()] : [])));
	}

	private async connection(serverId: string): Promise<McpConnection> {
		let connection = this.connections.get(serverId);
		if (!connection) {
			const definition = this.definitions[serverId];
			if (!definition) throw new CustomAgentError("mcp", `Unknown MCP server: ${serverId}`);
			connection = this.factory.connect(serverId, definition).catch((error: unknown) => {
				this.connections.delete(serverId);
				throw error;
			});
			this.connections.set(serverId, connection);
		}
		return await connection;
	}

	private createTool(serverId: string, definition: McpToolDefinition): CustomAgentTool {
		const name = `${serverId}__${definition.name}`;
		return {
			name,
			label: name,
			description: definition.description ?? `MCP tool ${definition.name} from ${serverId}`,
			parameters: Type.Unsafe<Record<string, unknown>>(definition.inputSchema as TSchema),
			execute: async (_toolCallId, params, signal, _onUpdate, context) => {
				const startedAt = Date.now();
				context.recordTrace("mcp", {
					phase: "start",
					serverName: serverId,
					toolName: definition.name,
					args: params,
				});
				try {
					const args = params as Record<string, unknown>;
					const result = await (await this.connection(serverId)).callTool(definition.name, args, signal);
					if (result.isError) {
						throw new CustomAgentError(
							"mcp",
							`MCP tool ${serverId}/${definition.name} failed: ${result.content.map((item) => (item.type === "text" ? item.text : "[image]")).join("\\n")}`,
						);
					}
					context.recordTrace("mcp", {
						phase: "end",
						serverName: serverId,
						toolName: definition.name,
						durationMs: Date.now() - startedAt,
						isError: result.isError ?? false,
					});
					return { content: result.content, details: result.details ?? { serverId, tool: definition.name } };
				} catch (error) {
					context.recordTrace("mcp", {
						phase: "error",
						serverName: serverId,
						toolName: definition.name,
						durationMs: Date.now() - startedAt,
						isError: true,
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				}
			},
		};
	}

	private createResourceTool(serverId: string): CustomAgentTool {
		const name = `${serverId}__read_resource`;
		return {
			name,
			label: name,
			description: `Read a resource exposed by MCP server ${serverId}.`,
			parameters: Type.Object({ uri: Type.String({ description: "MCP resource URI" }) }),
			execute: async (_toolCallId, params, signal, _onUpdate, context) => {
				const value = params as { uri: string };
				context.recordTrace("mcp", {
					phase: "start",
					serverName: serverId,
					toolName: "read_resource",
					method: "resources/read",
					uri: value.uri,
				});
				const result = await (await this.connection(serverId)).readResource(value.uri, signal);
				if (result.isError) throw new CustomAgentError("mcp", `MCP resource ${value.uri} failed`);
				context.recordTrace("mcp", {
					phase: "end",
					serverName: serverId,
					toolName: "read_resource",
					method: "resources/read",
					uri: value.uri,
				});
				return { content: result.content, details: result.details ?? { serverId, uri: value.uri } };
			},
		};
	}

	private createPromptTool(serverId: string): CustomAgentTool {
		const name = `${serverId}__get_prompt`;
		return {
			name,
			label: name,
			description: `Get a prompt exposed by MCP server ${serverId}.`,
			parameters: Type.Object({
				name: Type.String({ description: "MCP prompt name" }),
				arguments: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Prompt arguments" })),
			}),
			execute: async (_toolCallId, params, signal, _onUpdate, context) => {
				const value = params as { name: string; arguments?: Record<string, string> };
				context.recordTrace("mcp", {
					phase: "start",
					serverName: serverId,
					toolName: "get_prompt",
					method: "prompts/get",
					name: value.name,
				});
				const result = await (await this.connection(serverId)).getPrompt(value.name, value.arguments ?? {}, signal);
				if (result.isError) throw new CustomAgentError("mcp", `MCP prompt ${value.name} failed`);
				context.recordTrace("mcp", {
					phase: "end",
					serverName: serverId,
					toolName: "get_prompt",
					method: "prompts/get",
					name: value.name,
				});
				return { content: result.content, details: result.details ?? { serverId, name: value.name } };
			},
		};
	}
}
