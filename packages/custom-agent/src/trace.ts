import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentHarnessEvent, Session, SessionTreeEntry } from "@earendil-works/pi-agent-core";
import { contentText, type Usage } from "@earendil-works/pi-ai";
import type { AgentArtifacts, AgentTraceEvent, AgentTraceSummary, TranscriptEvent } from "./types.ts";

const REDACTED_KEYS = new Set([
	"api_key",
	"apikey",
	"authorization",
	"bearer",
	"cookie",
	"credential",
	"password",
	"secret",
	"set-cookie",
	"token",
]);

function isRedactedKey(key: string): boolean {
	const normalized = key.toLowerCase();
	if (REDACTED_KEYS.has(normalized) || normalized.includes("authorization")) return true;
	const compact = normalized.replace(/[^a-z0-9]/g, "");
	return (
		compact.endsWith("apikey") ||
		compact.endsWith("authtoken") ||
		compact.endsWith("accesstoken") ||
		compact.endsWith("refreshtoken") ||
		compact.endsWith("idtoken") ||
		compact.endsWith("clientsecret") ||
		compact === "credential" ||
		compact === "cookie" ||
		compact === "setcookie"
	);
}

export function redactTraceValue(value: unknown, key?: string): unknown {
	if (key && isRedactedKey(key)) return "[REDACTED]";
	if (value === undefined) return undefined;
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string")
		return value;
	if (typeof value === "bigint") return value.toString();
	if (Array.isArray(value)) return value.map((entry) => redactTraceValue(entry));
	if (typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [entryKey, entryValue] of Object.entries(value)) {
			const redacted = redactTraceValue(entryValue, entryKey);
			if (redacted !== undefined) result[entryKey] = redacted;
		}
		return result;
	}
	return String(value);
}

export function summarizeTrace(trace: AgentTraceEvent[]): AgentTraceSummary {
	const serialized = trace.map((event) => JSON.stringify(event)).join("\n");
	return {
		eventCount: trace.length,
		...(trace[0] ? { firstSequence: trace[0].sequence } : {}),
		...(trace.at(-1) ? { lastSequence: trace.at(-1)!.sequence } : {}),
		sha256: createHash("sha256").update(serialized).digest("hex"),
	};
}

export class TraceRecorder {
	private sequence = 0;
	private readonly events: AgentTraceEvent[] = [];
	private readonly context: { runId: string; parentRunId?: string; agentId: string; sessionId: string };

	constructor(context: { runId: string; parentRunId?: string; agentId: string; sessionId: string }) {
		this.context = context;
	}

	record(type: AgentTraceEvent["type"], payload: unknown): AgentTraceEvent {
		const event: AgentTraceEvent = {
			sequence: ++this.sequence,
			timestamp: Date.now(),
			type,
			runId: this.context.runId,
			parentRunId: this.context.parentRunId,
			agentId: this.context.agentId,
			sessionId: this.context.sessionId,
			payload: redactTraceValue(payload),
		};
		this.events.push(event);
		return event;
	}

	recordHarnessEvent(event: AgentHarnessEvent): AgentTraceEvent {
		return this.record("agent", event);
	}

	snapshot(): AgentTraceEvent[] {
		return this.events.map((event) => ({ ...event }));
	}
}

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function addUsage(...usages: Array<Usage | undefined>): Usage {
	const total = emptyUsage();
	for (const usage of usages) {
		if (!usage) continue;
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.totalTokens += usage.totalTokens;
		total.cost.input += usage.cost.input;
		total.cost.output += usage.cost.output;
		total.cost.cacheRead += usage.cost.cacheRead;
		total.cost.cacheWrite += usage.cost.cacheWrite;
		total.cost.total += usage.cost.total;
	}
	return total;
}

export async function extractTranscript(session: Session, afterEntrySeq?: number): Promise<TranscriptEvent[]> {
	const entries = await session.getEntries(afterEntrySeq === undefined ? undefined : { afterEntrySeq });
	return entries.flatMap((entry) => entryToTranscript(entry));
}

function entryToTranscript(entry: SessionTreeEntry): TranscriptEvent[] {
	if (entry.type !== "message") return [];
	const message = entry.message;
	if (message.role === "user") {
		return [{ type: "user", timestamp: message.timestamp, content: contentText(message.content, "") }];
	}
	if (message.role === "assistant") {
		return [{ type: "assistant", timestamp: message.timestamp, content: contentText(message.content, "") }];
	}
	if (message.role === "toolResult") {
		return [
			{
				type: "tool_result",
				timestamp: message.timestamp,
				content: contentText(message.content, ""),
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
			},
		];
	}
	return [];
}

export async function persistArtifacts(options: {
	directory?: string;
	runId: string;
	definition: unknown;
	result: unknown;
	trace: AgentTraceEvent[];
	transcript: TranscriptEvent[];
}): Promise<AgentArtifacts> {
	if (!options.directory) return {};
	const root = join(options.directory, options.runId);
	await mkdir(root, { recursive: true });
	const definition = join(root, "definition.json");
	const result = join(root, "result.json");
	const trace = join(root, "trace.jsonl");
	const transcript = join(root, "transcript.json");
	const artifacts = { definition, result, trace, transcript };
	const persistedResult =
		typeof options.result === "object" && options.result !== null && !Array.isArray(options.result)
			? { ...options.result, artifacts }
			: options.result;
	await Promise.all([
		writeFile(definition, `${JSON.stringify(redactTraceValue(options.definition), null, 2)}\n`),
		writeFile(result, `${JSON.stringify(redactTraceValue(persistedResult), null, 2)}\n`),
		writeFile(
			trace,
			options.trace.map((event) => JSON.stringify(event)).join("\n") + (options.trace.length > 0 ? "\n" : ""),
		),
		writeFile(transcript, `${JSON.stringify(options.transcript, null, 2)}\n`),
	]);
	return artifacts;
}
