/**
 * 本地生活服务商智能小助手入口。
 *
 * 用法：
 *   node main.mjs             终端聊天
 *   node main.mjs serve       启动 HTTP/SSE 服务（供评测平台 agent-eval 调用）
 *
 * 前置：根目录已构建 packages/custom-agent 与 packages/ai（npm run build）
 */
import { createInterface } from "node:readline/promises";
import {
	createCustomAgentRuntimeFromConfig,
	loadCustomAgentConfig,
	PiAuthJsonCredentialStore,
	startCustomAgentServer,
} from "../packages/custom-agent/dist/index.js";
import { builtinModels } from "../packages/ai/dist/providers/all.js";
import { Type } from "typebox";
import { knowledgeSearch } from "./knowledge-tool.mjs";

const CONFIG_PATH = new URL("./pi-agent.yaml", import.meta.url).pathname;

const knowledgeSearchTool = {
	name: "knowledge_search",
	label: "知识库检索",
	description:
		"检索业务知识库（政策规则、办理流程、收费标准、常见问题），返回相关条目。回答政策、流程、收费、时限类问题前必须先调用。",
	parameters: Type.Object({
		query: Type.String({ description: "检索词，建议为核心实体+意图，如“退款 时效 运费”" }),
		top_k: Type.Optional(Type.Number({ description: "返回条数，默认 5" })),
	}),
	execute: async (_toolCallId, params) => await knowledgeSearch(params),
};

async function createRuntime() {
	const config = await loadCustomAgentConfig(CONFIG_PATH);
	const runtime = await createCustomAgentRuntimeFromConfig({
		config,
		models: builtinModels({ credentials: new PiAuthJsonCredentialStore() }),
		cwd: new URL(".", import.meta.url).pathname,
	});
	runtime.registerTool(knowledgeSearchTool);
	return runtime;
}

async function chat() {
	const runtime = await createRuntime();
	try {
		const session = await runtime.createSession({ agentId: "local-service-assistant" });
		const readline = createInterface({ input: process.stdin, output: process.stdout });
		console.log("小助手已就绪，输入问题开始对话（:quit 退出）。");
		try {
			while (true) {
				let input;
				try {
					input = (await readline.question("you> ")).trim();
				} catch {
					return; // 输入流关闭（EOF / Ctrl-D）时退出
				}
				if (input === ":quit" || input === ":exit") return;
				if (!input) continue;
				const result = await session.run({ prompt: input });
				console.log(`assistant> ${result.output}`);
				if (result.error) console.log(`(状态: ${result.error.code})`);
			}
		} finally {
			readline.close();
			await session.dispose();
		}
	} finally {
		await runtime.dispose();
	}
}

async function serve() {
	const runtime = await createRuntime();
	try {
		const server = await startCustomAgentServer({ runtime, host: "127.0.0.1", port: 8787 });
		console.log(`小助手服务已启动：${server.address}（Agent: local-service-assistant）`);
		await new Promise((resolve) => {
			const stop = () => {
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
				void server.close().then(resolve);
			};
			process.on("SIGINT", stop);
			process.on("SIGTERM", stop);
		});
	} finally {
		await runtime.dispose();
	}
}

const command = process.argv[2];
if (command === "serve") {
	await serve();
} else {
	await chat();
}
