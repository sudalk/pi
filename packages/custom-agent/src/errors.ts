export type CustomAgentErrorCode =
	| "aborted"
	| "agent_not_found"
	| "busy"
	| "config_invalid"
	| "invalid_argument"
	| "mcp"
	| "model_not_found"
	| "session_not_found"
	| "subagent"
	| "timeout"
	| "tool_not_found"
	| "unknown";

export class CustomAgentError extends Error {
	public readonly code: CustomAgentErrorCode;

	constructor(code: CustomAgentErrorCode, message: string, cause?: Error) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "CustomAgentError";
		this.code = code;
	}
}

export function toCustomAgentError(error: unknown, fallback: CustomAgentErrorCode = "unknown"): CustomAgentError {
	if (error instanceof CustomAgentError) return error;
	if (error instanceof Error) return new CustomAgentError(fallback, error.message, error);
	return new CustomAgentError(fallback, String(error));
}
