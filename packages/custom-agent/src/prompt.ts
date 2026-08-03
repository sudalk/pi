import { formatSkillsForSystemPrompt, type Skill } from "@earendil-works/pi-agent-core";
import type { CustomAgentTool, ResolvedAgentDefinition } from "./types.ts";

export function buildSystemPrompt(options: {
	definition: ResolvedAgentDefinition;
	skills: Skill[];
	tools: CustomAgentTool[];
	cwd: string;
}): string {
	const parts = [options.definition.systemPrompt.trim()];
	const skillBlock = formatSkillsForSystemPrompt(options.skills);
	if (skillBlock) parts.push(skillBlock);

	if (options.tools.length > 0) {
		parts.push(
			["Available tools:", ...options.tools.map((tool) => `- ${tool.name}: ${tool.description}`)].join("\n"),
		);
	}

	if ((options.definition.subagents?.length ?? 0) > 0) {
		parts.push(
			`You can delegate isolated tasks with the delegate tool to: ${options.definition.subagents!.join(", ")}.`,
		);
	}

	parts.push(`Current working directory: ${options.cwd}`);
	return parts.filter((part) => part.length > 0).join("\n\n");
}
