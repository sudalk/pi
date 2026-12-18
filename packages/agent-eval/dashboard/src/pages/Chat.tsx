import { useEffect, useRef, useState } from "react";
import type { PageProps } from "../App";
import { Empty, PageHead } from "../components";
import type { AgentCatalogEntry } from "../types";

interface ChatMessage {
	role: "user" | "assistant" | "tool";
	content: string;
	thinking?: string;
	name?: string;
	error?: boolean;
}

interface SseBlock {
	event: string;
	data: unknown;
}

function parseSse(block: string): SseBlock | undefined {
	const lines = block.split("\n");
	let event = "message";
	let data = "";
	for (const line of lines) {
		if (line.startsWith("event: ")) event = line.slice("event: ".length);
		else if (line.startsWith("data: ")) data += line.slice("data: ".length);
	}
	if (!data) return undefined;
	try {
		return { event, data: JSON.parse(data) as unknown };
	} catch {
		return undefined;
	}
}

async function streamChat(
	agentId: string,
	prompt: string,
	onEvent: (block: SseBlock) => void,
	signal: AbortSignal,
	sessionId?: string,
): Promise<void> {
	const response = await fetch("/api/chat/stream", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ agentId, prompt, sessionId }),
		signal,
	});
	if (!response.ok) {
		const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
		throw new Error(body.error?.message ?? `请求失败（${response.status}）`);
	}
	if (!response.body) throw new Error("浏览器不支持流式响应");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let index: number;
		while ((index = buffer.indexOf("\n\n")) >= 0) {
			const block = buffer.slice(0, index);
			buffer = buffer.slice(index + 2);
			const parsed = parseSse(block);
			if (parsed) onEvent(parsed);
		}
	}
}

function agentSummary(agent: AgentCatalogEntry): string {
	const parts = [`${agent.model.provider}/${agent.model.modelId}`];
	if (agent.skillCount > 0) parts.push(`${agent.skillCount} 个技能`);
	if (agent.tools.length > 0) parts.push(`${agent.tools.length} 个工具`);
	if (agent.mcpCount > 0) parts.push(`${agent.mcpCount} 个 MCP`);
	if (agent.subagentCount > 0) parts.push(`${agent.subagentCount} 个子 Agent`);
	return parts.join(" · ");
}

export function ChatPage({ agents }: PageProps) {
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [sessionId, setSessionId] = useState<string | null>(null);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [input, setInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const bottomRef = useRef<HTMLDivElement>(null);
	const abortRef = useRef<AbortController | null>(null);

	const selected = agents.find((agent) => agent.id === selectedId) ?? null;

	useEffect(() => {
		bottomRef.current?.scrollIntoView({ block: "end" });
	}, [messages]);

	useEffect(() => {
		return () => abortRef.current?.abort();
	}, []);

	const selectAgent = (agentId: string) => {
		abortRef.current?.abort();
		abortRef.current = null;
		setSelectedId(agentId);
		setSessionId(null);
		setMessages([]);
		setError("");
		setBusy(false);
	};

	const send = async () => {
		const prompt = input.trim();
		if (!prompt || !selected || busy) return;
		setInput("");
		setError("");
		setBusy(true);
		setMessages((current) => [
			...current,
			{ role: "user", content: prompt },
			{ role: "assistant", content: "", thinking: "" },
		]);
		const controller = new AbortController();
		abortRef.current = controller;
		try {
			await streamChat(
				selected.id,
				prompt,
				(block) => {
					const payload = block.data as {
						event?: { type: string; toolName?: string; assistantMessageEvent?: { type: string; delta?: string } };
					error?: { code?: string; message?: string };
					sessionId?: string;
					output?: string;
				};
				const streamEvent = payload.event;
				if (block.event === "event" && streamEvent) {
					if (streamEvent.type === "message_update" && streamEvent.assistantMessageEvent) {
						const update = streamEvent.assistantMessageEvent;
						if (update.type === "text_delta" && update.delta) {
							setMessages((current) => {
								const last = current.at(-1);
								if (!last || last.role !== "assistant") return current;
								return [...current.slice(0, -1), { ...last, content: last.content + update.delta! }];
							});
						} else if (update.type === "thinking_delta" && update.delta) {
							setMessages((current) => {
								const last = current.at(-1);
								if (!last || last.role !== "assistant") return current;
								return [...current.slice(0, -1), { ...last, thinking: (last.thinking ?? "") + update.delta! }];
							});
						}
					} else if (streamEvent.type === "tool_execution_start" && streamEvent.toolName) {
						setMessages((current) => [
							...current,
							{ role: "tool", content: "", name: streamEvent.toolName! },
						]);
					}
				} else if (block.event === "result" && payload.sessionId) {
					setSessionId(payload.sessionId);
				} else if (block.event === "error" && payload.error) {
					setError(payload.error.message ?? "对话失败");
					setSessionId(null);
					setMessages((current) => {
						const last = current.at(-1);
						if (!last || last.role !== "assistant") return current;
						return [...current.slice(0, -1), { ...last, error: true }];
					});
				}
				}, controller.signal, sessionId ?? undefined);
		} catch (problem) {
			if ((problem as Error).name !== "AbortError") {
				setError(problem instanceof Error ? problem.message : String(problem));
				setSessionId(null);
				setMessages((current) => {
					const last = current.at(-1);
					if (!last || last.role !== "assistant") return current;
					return [...current.slice(0, -1), { ...last, error: true }];
				});
			}
		} finally {
			setBusy(false);
			abortRef.current = null;
		}
	};

	return (
		<div>
			<PageHead
				title="Agent 对话"
				description="选择评测目录下配置好的 Agent 直接对话，实时流式输出，与评测执行共用同一套运行时。"
			/>
			{agents.length === 0 ? (
				<Empty
					title="没有可对话的 Agent"
					description="在服务启动目录下放置 pi-agent.yaml（或包含它的子目录），重启服务后即可在此对话。"
				/>
			) : (
				<div className="chat-layout">
					<aside className="chat-agents">
						{agents.map((agent) => (
							<button
								key={agent.id}
								type="button"
								className={`chat-agent ${agent.id === selectedId ? "active" : ""}`}
								onClick={() => selectAgent(agent.id)}
							>
								<strong>{agent.id}</strong>
								{agent.description ? <span className="chat-agent-desc">{agent.description}</span> : null}
								<span className="chat-agent-meta">{agentSummary(agent)}</span>
							</button>
						))}
					</aside>
					<div className="chat-main">
						{!selected ? (
							<div className="chat-empty">← 从左侧选择一个 Agent 开始对话</div>
						) : (
							<>
								<header className="chat-head">
									<div>
										<strong>{selected.id}</strong>
										<span className="muted" style={{ marginLeft: 10, fontSize: 12 }}>
											{agentSummary(selected)}
										</span>
									</div>
								</header>
								<div className="chat-messages">
									{messages.length === 0 ? (
										<div className="chat-empty">和「{selected.id}」打个招呼吧，它会使用配置的技能与工具回答。</div>
									) : (
										messages.map((message, index) =>
											message.role === "tool" ? (
												<div key={index} className="chat-msg tool">
													<span className="tool-line">工具调用：{message.name}</span>
												</div>
											) : (
												<div key={index} className={`chat-msg ${message.role}`}>
													<div className="bubble">
														{message.thinking ? <div className="thinking">{message.thinking}</div> : null}
														{message.content ? <div className="pre-wrap">{message.content}</div> : null}
														{!message.content && !message.thinking && !message.error ? (
															<span className="cursor-blink">▍</span>
														) : null}
														{message.error ? <div className="msg-error">（本轮回复失败）</div> : null}
													</div>
												</div>
											),
										)
									)}
									<div ref={bottomRef} />
								</div>
								{error ? <div className="alert" style={{ margin: "0 16px 10px" }}>{error}</div> : null}
								<footer className="chat-input">
									<textarea
										className="control"
										rows={3}
										value={input}
										placeholder={`向「${selected.id}」提问…（Enter 发送，Shift+Enter 换行）`}
										onChange={(event) => setInput(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter" && !event.shiftKey) {
												event.preventDefault();
												void send();
											}
										}}
										disabled={busy}
									/>
									<button type="button" className="btn primary" disabled={busy || !input.trim()} onClick={() => void send()}>
										{busy ? "回复中…" : "发送"}
									</button>
								</footer>
							</>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
