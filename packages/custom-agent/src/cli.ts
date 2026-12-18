#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
	type AgentRunResult,
	type CustomAgentSession,
	createCustomAgentRuntimeFromConfig,
	type ExecutionEnvFactory,
	loadCustomAgentConfig,
	PiAuthJsonCredentialStore,
	startCustomAgentServer,
} from "./index.ts";

interface CliArguments {
	configPath: string;
	cwd?: string;
	host?: string;
	authTokenEnv?: string;
	json: boolean;
	port?: number;
	sessionId?: string;
	positionals: string[];
}

function usage(): string {
	return [
		"Usage: pi-agent <command> [options]",
		"",
		"Commands:",
		"  validate                  Validate configuration",
		"  agents                    List configured agents",
		"  inspect <agent>           Print one resolved agent definition",
		"  run <agent> <prompt>      Run an agent once",
		"  chat <agent>              Start a persistent terminal chat",
		"  sessions                  List durable sessions",
		"  serve                     Start the HTTP and SSE API",
		"",
		"Options:",
		"  --config <path>           Configuration path (default: pi-agent.yaml)",
		"  --cwd <path>              Execution working directory",
		"  --session <id>            Resume a durable session",
		"  --json                    Emit JSON",
		"  --host <host>             HTTP bind host (default: 127.0.0.1)",
		"  --port <number>           HTTP bind port (default: 8787)",
		"  --auth-token-env <name>   Bearer token environment variable for non-local HTTP binds",
	].join("\n");
}

function parseArguments(args: string[]): CliArguments {
	const result: CliArguments = { configPath: "pi-agent.yaml", json: false, positionals: [] };
	for (let index = 0; index < args.length; index++) {
		const argument = args[index]!;
		if (
			argument === "--config" ||
			argument === "--cwd" ||
			argument === "--host" ||
			argument === "--auth-token-env" ||
			argument === "--port" ||
			argument === "--session"
		) {
			const value = args[++index];
			if (!value) throw new Error(`${argument} requires a value`);
			if (argument === "--config") result.configPath = value;
			if (argument === "--cwd") result.cwd = value;
			if (argument === "--host") result.host = value;
			if (argument === "--auth-token-env") result.authTokenEnv = value;
			if (argument === "--session") result.sessionId = value;
			if (argument === "--port") {
				const port = Number(value);
				if (!Number.isInteger(port) || port < 1 || port > 65535)
					throw new Error("--port must be an integer from 1 to 65535");
				result.port = port;
			}
			continue;
		}
		if (argument === "--json") {
			result.json = true;
			continue;
		}
		if (argument === "--help" || argument === "-h") {
			result.positionals = ["help"];
			continue;
		}
		if (argument.startsWith("-")) throw new Error(`Unknown option: ${argument}`);
		result.positionals.push(argument);
	}
	return result;
}

function print(value: unknown, json: boolean): void {
	if (json) {
		process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
		return;
	}
	if (typeof value === "string") process.stdout.write(`${value}\n`);
	else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printRun(result: AgentRunResult, json: boolean): void {
	if (json) {
		const { trace: _trace, ...summary } = result;
		print(summary, true);
		return;
	}
	process.stdout.write(`${result.output}\n`);
	printRunMetadata(result);
}

function printRunMetadata(result: AgentRunResult): void {
	process.stdout.write(`session: ${result.sessionId}\nrun: ${result.runId}\n`);
	if (result.artifacts.trace) process.stdout.write(`trace: ${result.artifacts.trace}\n`);
}

/**
 * Run a prompt with live streaming output: text deltas are printed as they
 * arrive, reasoning deltas in dim gray, and tool executions on their own line.
 */
async function runStreaming(session: CustomAgentSession, prompt: string): Promise<AgentRunResult> {
	let printed = false;
	const unsubscribe = session.subscribe(({ event }) => {
		if (event.type === "message_update") {
			const assistantEvent = event.assistantMessageEvent;
			if (assistantEvent.type === "text_delta") {
				process.stdout.write(assistantEvent.delta);
				printed = true;
			} else if (assistantEvent.type === "thinking_delta") {
				process.stdout.write(`\x1b[90m${assistantEvent.delta}\x1b[0m`);
				printed = true;
			}
		} else if (event.type === "tool_execution_start") {
			process.stdout.write(`[工具: ${event.toolName}]\n`);
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			if (printed) process.stdout.write("\n");
			printed = false;
		}
	});
	try {
		return await session.run({ prompt });
	} finally {
		unsubscribe();
	}
}

async function printStreamedRun(session: CustomAgentSession, prompt: string): Promise<void> {
	const result = await runStreaming(session, prompt);
	if (result.error) process.stdout.write(`(状态: ${result.error.code})\n`);
	printRunMetadata(result);
}

async function chat(
	runtime: Awaited<ReturnType<typeof createCustomAgentRuntimeFromConfig>>,
	agentId: string,
	options: CliArguments,
): Promise<void> {
	const session = await runtime.createSession({ agentId, cwd: options.cwd, sessionId: options.sessionId });
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	try {
		while (true) {
			let input: string;
			try {
				input = (await readline.question("you> ")).trim();
			} catch {
				return; // 输入流关闭（EOF / Ctrl-D）时退出
			}
			if (input === ":quit" || input === ":exit") return;
			if (!input) continue;
			if (options.json) {
				const result = await session.run({ prompt: input });
				printRun(result, true);
				continue;
			}
			await printStreamedRun(session, input);
		}
	} finally {
		readline.close();
		if (!options.sessionId) await session.dispose();
	}
}

export async function main(
	args = process.argv.slice(2),
	runtimeOptions: { executionEnvFactory?: ExecutionEnvFactory } = {},
): Promise<void> {
	const options = parseArguments(args);
	const [command, agentId, ...rest] = options.positionals;
	if (!command || command === "help") {
		print(usage(), false);
		return;
	}
	if (command === "validate") {
		const config = await loadCustomAgentConfig(options.configPath);
		print({ configPath: config.configPath, agents: config.agents.map((agent) => agent.id) }, options.json);
		if (!options.json) process.stdout.write("Configuration is valid.\n");
		return;
	}

	const runtime = await createCustomAgentRuntimeFromConfig({
		configPath: options.configPath,
		models: builtinModels({ credentials: new PiAuthJsonCredentialStore() }),
		cwd: options.cwd,
		executionEnvFactory: runtimeOptions.executionEnvFactory,
	});
	try {
		if (command === "agents") {
			print(
				runtime.listAgents().map((agent) => ({ id: agent.id, description: agent.description, model: agent.model })),
				options.json,
			);
			return;
		}
		if (command === "inspect") {
			if (!agentId) throw new Error("inspect requires <agent>");
			print(runtime.getAgent(agentId), true);
			return;
		}
		if (command === "sessions") {
			print(await runtime.listSessions(), options.json);
			return;
		}
		if (command === "run") {
			if (!agentId || rest.length === 0) throw new Error("run requires <agent> <prompt>");
			if (options.json) {
				const result = await runtime.run(
					agentId,
					{ prompt: rest.join(" ") },
					{ cwd: options.cwd, sessionId: options.sessionId },
				);
				printRun(result, true);
				return;
			}
			const session = await runtime.createSession({ agentId, cwd: options.cwd, sessionId: options.sessionId });
			try {
				await printStreamedRun(session, rest.join(" "));
			} finally {
				if (!options.sessionId) await session.dispose();
			}
			return;
		}
		if (command === "chat") {
			if (!agentId) throw new Error("chat requires <agent>");
			await chat(runtime, agentId, options);
			return;
		}
		if (command === "serve") {
			const authorizationToken = options.authTokenEnv ? process.env[options.authTokenEnv] : undefined;
			if (options.authTokenEnv && !authorizationToken) {
				throw new Error(`Environment variable ${options.authTokenEnv} is not set`);
			}
			const server = await startCustomAgentServer({
				runtime,
				host: options.host,
				port: options.port,
				authorizationToken,
			});
			process.stdout.write(`Listening on ${server.address}\n`);
			await new Promise<void>((resolve) => {
				const stop = (): void => {
					process.off("SIGINT", stop);
					process.off("SIGTERM", stop);
					void server.close().then(resolve);
				};
				process.on("SIGINT", stop);
				process.on("SIGTERM", stop);
			});
			return;
		}
		throw new Error(`Unknown command: ${command}`);
	} finally {
		await runtime.dispose();
	}
}

export function isMainModule(moduleUrl: string, entrypoint: string | undefined): boolean {
	return entrypoint !== undefined && realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entrypoint);
}

const entrypoint = process.argv[1];
if (isMainModule(import.meta.url, entrypoint)) {
	void main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
