import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { loadCustomAgentConfig } from "../src/config.ts";
import { createCustomAgentRuntimeFromConfig } from "../src/index.ts";

describe("loadCustomAgentConfig", () => {
	it("resolves prompt, storage, trace, and skill paths relative to the configuration", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-config-"));
		await writeFile(join(root, "prompt.md"), "You are a coordinator.\n");
		await mkdir(join(root, "skills", "research"), { recursive: true });
		await writeFile(
			join(root, "skills", "research", "SKILL.md"),
			["---", "name: research", "description: Research a topic.", "---", "Gather evidence."].join("\n"),
		);
		await writeFile(
			join(root, "pi-agent.yaml"),
			[
				"storage:",
				"  backend: memory",
				"  directory: state",
				"traces:",
				"  directory: traces",
				"agents:",
				"  coordinator:",
				"    model:",
				"      provider: faux-config",
				"      modelId: faux-1",
				"    systemPrompt:",
				"      file: prompt.md",
				"    skills: [skills/research]",
				"    subagents: [worker]",
				"  worker:",
				"    model:",
				"      provider: faux-config",
				"      modelId: faux-1",
				"    systemPrompt: Return concise findings.",
			].join("\n"),
		);

		const config = await loadCustomAgentConfig(join(root, "pi-agent.yaml"));
		expect(config.storage).toEqual({ backend: "memory", directory: join(root, "state") });
		expect(config.traces.directory).toBe(join(root, "traces"));
		expect(config.agents[0]).toMatchObject({
			id: "coordinator",
			systemPrompt: "You are a coordinator.\n",
			skillPaths: [join(root, "skills/research")],
			subagents: ["worker"],
		});
		expect(config.agents[0]?.definitionHash).toHaveLength(64);
	});

	it("includes skill content in the Agent definition hash", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-skill-hash-"));
		await mkdir(join(root, "skills", "research"), { recursive: true });
		const skillPath = join(root, "skills", "research", "SKILL.md");
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version one."].join("\n"),
		);
		const configPath = join(root, "pi-agent.yaml");
		await writeFile(
			configPath,
			[
				"agents:",
				"  assistant:",
				"    model: { provider: faux-config, modelId: faux-1 }",
				"    systemPrompt: Answer.",
				"    skills: [skills/research]",
			].join("\n"),
		);

		const first = await loadCustomAgentConfig(configPath);
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version two."].join("\n"),
		);
		const second = await loadCustomAgentConfig(configPath);
		expect(second.agents[0]?.definitionHash).not.toBe(first.agents[0]?.definitionHash);
	});

	it("includes direct root markdown skills in the Agent definition hash", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-root-skill-hash-"));
		const skillDirectory = join(root, "skills", "research");
		await mkdir(skillDirectory, { recursive: true });
		const skillPath = join(skillDirectory, "guide.md");
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version one."].join("\n"),
		);
		const configPath = join(root, "pi-agent.yaml");
		await writeFile(
			configPath,
			[
				"agents:",
				"  assistant:",
				"    model: { provider: faux-config, modelId: faux-1 }",
				"    systemPrompt: Answer.",
				"    skills: [skills/research]",
			].join("\n"),
		);

		const first = await loadCustomAgentConfig(configPath);
		await writeFile(
			skillPath,
			["---", "name: research", "description: Research a topic.", "---", "Version two."].join("\n"),
		);
		const second = await loadCustomAgentConfig(configPath);
		expect(second.agents[0]?.definitionHash).not.toBe(first.agents[0]?.definitionHash);
	});

	it("rejects missing skill directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-skill-path-"));
		const configPath = join(root, "pi-agent.yaml");
		await writeFile(
			configPath,
			[
				"agents:",
				"  assistant:",
				"    model: { provider: faux-config, modelId: faux-1 }",
				"    systemPrompt: Answer.",
				"    skills: [skills/missing]",
			].join("\n"),
		);
		await expect(loadCustomAgentConfig(configPath)).rejects.toMatchObject({
			code: "config_invalid",
			message: expect.stringContaining("Skill directory"),
		});
	});

	it("rejects a subagent cycle before a runtime starts", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-cycle-"));
		const configPath = join(root, "pi-agent.yaml");
		await writeFile(
			configPath,
			[
				"agents:",
				"  a:",
				"    model: { provider: faux-config, modelId: faux-1 }",
				"    systemPrompt: A",
				"    subagents: [b]",
				"  b:",
				"    model: { provider: faux-config, modelId: faux-1 }",
				"    systemPrompt: B",
				"    subagents: [a]",
			].join("\n"),
		);

		await expect(loadCustomAgentConfig(configPath)).rejects.toMatchObject({
			code: "config_invalid",
			message: expect.stringContaining("cycle"),
		});
	});

	it("constructs and runs an agent from YAML configuration", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-bootstrap-"));
		const configPath = join(root, "pi-agent.yaml");
		const models = createModels();
		const provider = fauxProvider({ provider: "faux-bootstrap" });
		models.setProvider(provider.provider);
		await writeFile(
			configPath,
			[
				"storage: { backend: memory }",
				"agents:",
				"  assistant:",
				"    model: { provider: faux-bootstrap, modelId: faux-1 }",
				"    systemPrompt: Answer directly.",
			].join("\n"),
		);
		provider.setResponses([fauxAssistantMessage("configured")]);

		const runtime = await createCustomAgentRuntimeFromConfig({ configPath, models });
		try {
			expect((await runtime.run("assistant", { prompt: "Hello" })).output).toBe("configured");
		} finally {
			await runtime.dispose();
		}
	});
});
