#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { startAgentEvalServer } from "./http.ts";
import { AgentEvalPlatform } from "./platform.ts";

interface CliArguments {
	command?: string;
	dataPath: string;
	host: string;
	port: number;
	taskId?: string;
}

function usage(): string {
	return [
		"Usage: pi-agent-eval <command> [options]",
		"",
		"Commands:",
		"  init                 Create the evaluation data directory",
		"  serve                Start the web console and control API",
		"  run <task-id>        Start one evaluation task and wait for it",
		"  status               Print persisted platform state",
		"",
		"Options:",
		"  --data <path>        Data file (default: .agent-eval/data.json)",
		"  --host <host>        Bind host (default: 127.0.0.1)",
		"  --port <number>      Bind port (default: 8791)",
	].join("\n");
}

function parseArguments(args: string[]): CliArguments {
	const parsed: CliArguments = { dataPath: ".agent-eval/data.json", host: "127.0.0.1", port: 8791 };
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const argument = args[index]!;
		if (argument === "--data" || argument === "--host" || argument === "--port") {
			const value = args[++index];
			if (!value) throw new Error(`${argument} requires a value`);
			if (argument === "--data") parsed.dataPath = value;
			if (argument === "--host") parsed.host = value;
			if (argument === "--port") {
				const port = Number(value);
				if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1 through 65535");
				parsed.port = port;
			}
			continue;
		}
		if (argument === "--help" || argument === "-h") return { ...parsed, command: "help" };
		if (argument.startsWith("-")) throw new Error(`Unknown option ${argument}`);
		positionals.push(argument);
	}
	parsed.command = positionals[0];
	parsed.taskId = positionals[1];
	return parsed;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
	const options = parseArguments(args);
	if (!options.command || options.command === "help") {
		process.stdout.write(`${usage()}\n`);
		return;
	}
	const dataPath = resolve(options.dataPath);
	if (options.command === "init") {
		await mkdir(dirname(dataPath), { recursive: true });
		const platform = new AgentEvalPlatform({ dataPath });
		await platform.database();
		process.stdout.write(`Initialized ${dataPath}\n`);
		return;
	}
	const platform = new AgentEvalPlatform({ dataPath });
	if (options.command === "status") {
		process.stdout.write(`${JSON.stringify(await platform.database(), null, 2)}\n`);
		return;
	}
	if (options.command === "run") {
		if (!options.taskId) throw new Error("run requires <task-id>");
		const experiment = await platform.startExperiment(options.taskId);
		await platform.waitForExperiment(experiment.id);
		const completed = (await platform.database()).experiments.find((entry) => entry.id === experiment.id);
		process.stdout.write(`${JSON.stringify(completed, null, 2)}\n`);
		return;
	}
	if (options.command === "serve") {
		await platform.resumePending();
		const server = await startAgentEvalServer({ platform, host: options.host, port: options.port });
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
	throw new Error(`Unknown command ${options.command}`);
}

void main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
