/**
 * knowledge_search 的 MCP stdio 服务，供 pi-agent CLI 加载。
 *
 * pi-agent 只注册内置工具（read/write/edit/bash），自定义工具需要通过
 * pi-agent.yaml 的 mcpServers 配置以 MCP 方式接入。本文件把
 * knowledge-tool.mjs 的检索能力包装成 MCP 工具。
 *
 * 启动（由 pi-agent 自动拉起，无需手动运行）：
 *   pi-agent chat local-service-assistant --config pi-agent.yaml
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { knowledgeSearch } from "./knowledge-tool.mjs";

const server = new Server(
	{ name: "knowledge-base", version: "1.0.0" },
	{ capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: "knowledge_search",
			description:
				"检索业务知识库（政策规则、办理流程、收费标准、常见问题），返回相关条目。回答政策、流程、收费、时限类问题前必须先调用。",
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "检索词，建议为核心实体+意图，如“退款 时效 运费”" },
					top_k: { type: "number", description: "返回条数，默认 5" },
				},
				required: ["query"],
			},
		},
	],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
	if (request.params.name !== "knowledge_search") {
		throw new Error(`Unknown tool: ${request.params.name}`);
	}
	const args = request.params.arguments ?? {};
	const result = await knowledgeSearch({
		query: String(args.query ?? ""),
		top_k: Number(args.top_k ?? 5),
	});
	return { content: result.content, structuredContent: result.details };
});

await server.connect(new StdioServerTransport());
