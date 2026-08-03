import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startAgentEvalServer } from "../src/http.ts";
import { AgentEvalPlatform } from "../src/platform.ts";

describe("Agent Eval HTTP server", () => {
	it("discovers configured Agents without requiring paths in the browser", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-agent-eval-http-"));
		await writeFile(
			join(root, "pi-agent.yaml"),
			[
				"agents:",
				"  support:",
				"    description: Support helper",
				"    model:",
				"      provider: faux",
				"      modelId: faux-model",
				"    systemPrompt: Help the user.",
			].join("\n"),
		);
		const platform = new AgentEvalPlatform({ dataPath: join(root, "eval-data.json") });
		const server = await startAgentEvalServer({ platform, port: 0, configSearchRoot: root });
		try {
			const response = await fetch(`${server.address}/api/agents`);
			const agents = (await response.json()) as Array<{ id: string; description?: string; configPath: string }>;
			expect(response.status).toBe(200);
			expect(agents).toEqual([
				expect.objectContaining({
					id: "support",
					description: "Support helper",
					configPath: join(root, "pi-agent.yaml"),
				}),
			]);
		} finally {
			await server.close();
		}
	});
});
