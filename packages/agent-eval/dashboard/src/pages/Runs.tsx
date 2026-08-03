import { useMemo, useState } from "react";
import { percentOf4, scoreText, SOURCE_LABELS } from "../api";
import type { PageProps } from "../App";
import { ExperimentTable } from "./Home";
import { Empty, PageHead, Pagination, ScoreBadge, StatusPill } from "../components";
import type { SampleAssessment, ScoreDimension, TraceEvent } from "../types";

// ---------------------------------------------------------------------------
// 执行轨迹（Trajectory）：按时间顺序的内容流
// ---------------------------------------------------------------------------

interface TrajectoryStep {
	id: string;
	kind: "user" | "model" | "tool" | "subagent" | "final" | "error";
	title: string;
	atMs: number;
	durationMs?: number;
	meta: string[];
	content?: string;
	sections?: Array<{ label: string; text: string; mono?: boolean }>;
	children?: TrajectoryStep[];
}

function payloadOf(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	if ("payload" in value) {
		const payload = (value as { payload: unknown }).payload;
		return typeof payload === "object" && payload !== null && !Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: {};
	}
	return value as Record<string, unknown>;
}

function kindOf(event: TraceEvent): string {
	const payload = payloadOf(event);
	return typeof payload.type === "string" ? payload.type : event.type;
}

function messageText(message: unknown): string {
	const msg = typeof message === "object" && message !== null ? (message as Record<string, unknown>) : {};
	const content = msg.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part !== "object" || part === null) return "";
				const record = part as Record<string, unknown>;
				if (record.type === "text" && typeof record.text === "string") return record.text;
				if (record.type === "toolCall") return `[调用工具] ${JSON.stringify(record)}`;
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function usageMeta(usage: unknown): string[] {
	const u = typeof usage === "object" && usage !== null ? (usage as Record<string, unknown>) : {};
	const cost = typeof u.cost === "object" && u.cost !== null ? (u.cost as Record<string, unknown>) : {};
	const parts: string[] = [];
	if (typeof u.input === "number") parts.push(`输入 ${u.input}`);
	if (typeof u.output === "number") parts.push(`输出 ${u.output}`);
	if (typeof u.totalTokens === "number") parts.push(`共 ${u.totalTokens} tokens`);
	if (typeof cost.total === "number") parts.push(`$${cost.total.toFixed(5)}`);
	return parts;
}

function payloadDetail(payload: Record<string, unknown>, skipKeys: string[]): string | undefined {
	const entries = Object.entries(payload).filter(
		([key, value]) => !skipKeys.includes(key) && value !== null && value !== undefined && value !== "",
	);
	if (entries.length === 0) return undefined;
	for (const [key, value] of entries) {
		if (typeof value === "string" && value.length > 0 && ["result", "output", "content", "error", "args", "arguments", "input", "params"].includes(key)) {
			return typeof value === "string" ? value : JSON.stringify(value, null, 2);
		}
	}
	const json = JSON.stringify(Object.fromEntries(entries), null, 2);
	return json.length > 1500 ? `${json.slice(0, 1500)}\n…（已截断）` : json;
}

function buildTrajectory(trace: TraceEvent[]): TrajectoryStep[] {
	if (trace.length === 0) return [];
	const t0 = trace[0]!.timestamp;
	const byParent = new Map<string, TraceEvent[]>();
	for (const event of trace) {
		if (event.parentRunId) {
			const list = byParent.get(event.parentRunId) ?? [];
			list.push(event);
			byParent.set(event.parentRunId, list);
		}
	}
	const walk = (events: TraceEvent[]): TrajectoryStep[] => {
		const steps: TrajectoryStep[] = [];
		let index = 0;
		while (index < events.length) {
			const event = events[index]!;
			const kind = kindOf(event);
			const payload = payloadOf(event);
			const atMs = event.timestamp - t0;
			if (kind === "message_end" && payloadOf(payload.message).role === "user") {
				steps.push({
					id: `t${steps.length}`,
					kind: "user",
					title: "用户输入",
					atMs,
					meta: [],
					content: messageText(payload.message),
				});
				index++;
			} else if (kind === "turn_start") {
				// turn_start 后先出现的 user message_end 是本轮输入，assistant message_end 是本轮输出
				const userIdx = events.findIndex(
					(e, i) => i > index && kindOf(e) === "message_end" && payloadOf(payloadOf(e).message).role === "user",
				);
				const endIdx = events.findIndex(
					(e, i) => i > index && kindOf(e) === "message_end" && payloadOf(payloadOf(e).message).role === "assistant",
				);
				if (userIdx > index && (endIdx === -1 || userIdx < endIdx)) {
					const userEvent = events[userIdx]!;
					steps.push({
						id: `t${steps.length}`,
						kind: "user",
						title: "用户输入",
						atMs: userEvent.timestamp - t0,
						meta: [],
						content: messageText(payloadOf(userEvent).message),
					});
				}
				const endEvent = endIdx > index ? events[endIdx] : undefined;
				const message = endEvent ? payloadOf(endEvent).message : undefined;
				const msgRecord = payloadOf(message);
				const model = typeof msgRecord.model === "string" ? msgRecord.model : "";
				const provider = typeof msgRecord.provider === "string" ? msgRecord.provider : "";
				steps.push({
					id: `t${steps.length}`,
					kind: "model",
					title: `模型调用${model ? `：${model}` : ""}`,
					atMs,
					durationMs: endEvent ? Math.max(0, endEvent.timestamp - event.timestamp) : undefined,
					meta: [provider, ...usageMeta(msgRecord.usage)].filter(Boolean),
					content: endEvent ? messageText(message) : "（等待模型响应）",
				});
				index = Math.max(userIdx, endIdx) > index ? Math.max(userIdx, endIdx) + 1 : index + 1;
			} else if (kind === "message_end") {
				index++; // 已被模型步骤吸收
			} else if (kind === "tool_execution_start" || kind === "mcp") {
				const name =
					[payload.toolName, payload.name, payload.serverName, payload.mcpName].find(
						(v): v is string => typeof v === "string" && v.length > 0,
					) ?? "未知工具";
				const endIdx = events.findIndex((e, i) => {
					if (i <= index || kindOf(e) !== "tool_execution_end") return false;
					const p = payloadOf(e);
					const endName = [p.toolName, p.name].find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
					return endName === name;
				});
				const endEvent = endIdx > index ? events[endIdx] : undefined;
				const endPayload = endEvent ? payloadOf(endEvent) : {};
				const isError = endPayload.isError === true;
				const args = payloadDetail(payload, ["type", "toolName", "name", "serverName", "mcpName"]);
				const result = endEvent ? payloadDetail(endPayload, ["type", "toolName", "name", "isError"]) : undefined;
				const sections: Array<{ label: string; text: string; mono?: boolean }> = [];
				if (args) sections.push({ label: "调用参数", text: args, mono: true });
				if (result) sections.push({ label: isError ? "错误信息" : "执行结果", text: result, mono: true });
				steps.push({
					id: `t${steps.length}`,
					kind: isError ? "error" : "tool",
					title: `${kind === "mcp" ? "MCP 调用" : "工具调用"}：${name}`,
					atMs,
					durationMs: endEvent ? Math.max(0, endEvent.timestamp - event.timestamp) : undefined,
					meta: [isError ? "执行失败" : "执行成功"],
					sections,
					content: !args && !result ? "（无参数与结果记录）" : undefined,
				});
				index = endIdx > index ? endIdx + 1 : index + 1;
			} else if (kind === "tool_execution_end") {
				index++;
			} else if (kind === "subagent" && event.runId) {
				const children = walk(byParent.get(event.runId) ?? []);
				const name = [payload.agentId, payload.name, event.agentId].find(
					(v): v is string => typeof v === "string" && v.length > 0,
				);
				steps.push({
					id: `t${steps.length}`,
					kind: "subagent",
					title: `子 Agent：${name ?? event.runId}`,
					atMs,
					durationMs: children.length ? Math.max(...children.map((c) => c.atMs + (c.durationMs ?? 0))) - atMs : undefined,
					meta: [`${children.length} 个子步骤`],
					children,
				});
				index++;
			} else if (kind === "abort") {
				steps.push({
					id: `t${steps.length}`,
					kind: "error",
					title: "执行中止 / 超时",
					atMs,
					meta: [],
					content: payloadDetail(payload, ["type"]) ?? "运行被中止",
				});
				index++;
			} else if (kind === "run_end") {
				// 从轨迹中取最后一条 assistant 消息作为最终回答内容，避免「最终回答」步骤无内容
				let finalContent: string | undefined;
				for (let cursor = index - 1; cursor >= 0; cursor--) {
					const candidate = events[cursor]!;
					if (kindOf(candidate) !== "message_end") continue;
					if (payloadOf(payloadOf(candidate).message).role === "assistant") {
						finalContent = messageText(payloadOf(candidate).message);
						break;
					}
				}
				steps.push({
					id: `t${steps.length}`,
					kind: "final",
					title: "最终回答",
					atMs,
					meta: [
						typeof payload.stopReason === "string" ? `stopReason: ${payload.stopReason}` : "",
						...usageMeta(payloadOf(payload.usage).total),
					].filter(Boolean),
					content: finalContent,
				});
				index++;
			} else {
				index++;
			}
		}
		return steps;
	};
	return walk(trace.filter((event) => !event.parentRunId));
}

function TrajectoryText({ text, mono }: { text: string; mono?: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const long = text.length > 320;
	return (
		<div>
			<div className={`traj-text ${long && !expanded ? "clamped" : ""} ${mono ? "mono" : ""}`}>{text}</div>
			{long ? (
				<button type="button" className="traj-toggle" onClick={() => setExpanded(!expanded)}>
					{expanded ? "收起" : "展开全部"}
				</button>
			) : null}
		</div>
	);
}

function TrajectoryStepView({ step }: { step: TrajectoryStep }) {
	return (
		<div className="traj-step">
			<div className="traj-time">+{(step.atMs / 1000).toFixed(2)}s</div>
			<div className={`traj-dot ${step.kind}`} />
			<div className={`traj-card ${step.kind === "error" ? "error" : ""}`}>
				<div className="traj-card-head">
					<span>{step.title}</span>
					{step.durationMs !== undefined ? <span className="pill running">{step.durationMs} 毫秒</span> : null}
					{step.meta.length > 0 ? <span className="traj-meta">{step.meta.join(" · ")}</span> : null}
				</div>
				{step.content !== undefined || step.sections?.length || step.children?.length ? (
					<div className="traj-card-body">
						{step.content !== undefined ? <TrajectoryText text={step.content} /> : null}
						{step.sections?.map((section) => (
							<div key={section.label} className="traj-section">
								<div className="traj-label">{section.label}</div>
								<TrajectoryText text={section.text} mono={section.mono} />
							</div>
						))}
						{step.children?.length ? (
							<div className="traj-children">
								{step.children.map((child) => (
									<TrajectoryStepView key={child.id} step={child} />
								))}
							</div>
						) : null}
					</div>
				) : null}
			</div>
		</div>
	);
}

function TrajectoryView({ trace }: { trace: TraceEvent[] }) {
	const steps = useMemo(() => buildTrajectory(trace), [trace]);
	if (steps.length === 0) {
		return <Empty title="没有执行轨迹" description="Agent 开始执行后，这里会按时间顺序展示用户输入、模型调用、工具调用与最终回答的完整内容。" />;
	}
	const toolCount = steps.filter((s) => s.kind === "tool" || s.kind === "error").length;
	const modelCount = steps.filter((s) => s.kind === "model").length;
	const subCount = steps.filter((s) => s.kind === "subagent").length;
	const totalMs = Math.max(...steps.map((s) => s.atMs + (s.durationMs ?? 0)));
	return (
		<div>
			<div className="wf-legend">
				<span>
					共 {steps.length} 个步骤 · 模型调用 {modelCount} 次 · 工具调用 {toolCount} 次 · 子 Agent {subCount} 个 · 总耗时{" "}
					<b>{(totalMs / 1000).toFixed(2)} 秒</b>
				</span>
				<span style={{ marginLeft: "auto" }}>
					<i style={{ background: "#818cf8" }} />用户 <i style={{ background: "#a78bfa" }} />模型{" "}
					<i style={{ background: "#38bdf8" }} />工具 <i style={{ background: "#f0abfc" }} />子 Agent{" "}
					<i style={{ background: "#34d399" }} />回答 <i style={{ background: "var(--danger)" }} />错误
				</span>
			</div>
			<div className="traj">
				{steps.map((step) => (
					<TrajectoryStepView key={step.id} step={step} />
				))}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 最终结果英雄区 + 逐维度对比
// ---------------------------------------------------------------------------

function FinalResultHero({ assessment }: { assessment: SampleAssessment }) {
	const { final } = assessment;
	const cls =
		final.conclusion === "pass" ? "" : final.conclusion === "pending" ? "pending" : final.conclusion === "fail" || final.conclusion === "execution_failed" ? "fail" : "neutral";
	return (
		<div className={`final-hero ${cls}`}>
			<div>
				<div className="score">
					{final.score !== null ? final.score.toFixed(1) : "—"}
					<small> / 4</small>
				</div>
				<div className="conclusion">
					{final.conclusion === "pass" ? "通过" : final.conclusion === "fail" ? "不通过" : final.conclusion === "execution_failed" ? "执行失败" : "待裁决"}
				</div>
				<div style={{ fontSize: 13, opacity: 0.85 }}>最终来源：{SOURCE_LABELS[final.source] ?? final.source}</div>
			</div>
			<div className="hero-divider" />
			<div className="meta">
				<div>
					<b>AI 初评</b> {scoreText(assessment.ai?.weighted)}
				</div>
				<div>
					<b>人工评分</b> {assessment.human ? scoreText(assessment.human.weighted) : "未裁决"}
				</div>
				<div>
					<b>规则门槛</b> {final.failedRules > 0 ? `${final.failedRules} 项失败` : "全部通过"}
				</div>
				{assessment.ai ? (
					<div>
						<b>评分模型</b> {assessment.ai.judge.agentId} · {assessment.ai.judge.provider}/{assessment.ai.judge.modelId}
					</div>
				) : null}
			</div>
		</div>
	);
}

function DimensionComparison({ assessment, dims }: { assessment: SampleAssessment; dims: ScoreDimension[] }) {
	const aiByDim = new Map(assessment.ai?.dimensions.map((d) => [d.dimensionId, d]) ?? []);
	const humanByDim = new Map(assessment.human?.dimensions.map((d) => [d.dimensionId, d]) ?? []);
	return (
		<div className="table-wrap">
			<table>
				<thead>
					<tr>
						<th>维度</th>
						<th>AI</th>
						<th>人工</th>
						<th>最终</th>
						<th>权重</th>
						<th>评分原因</th>
					</tr>
				</thead>
				<tbody>
					{dims.map((dim) => {
						const ai = aiByDim.get(dim.id);
						const human = humanByDim.get(dim.id);
						const effective = human ?? ai;
						return (
							<tr key={dim.id}>
								<td>
									<div className="cell-main">{dim.name}</div>
									<div className="cell-sub">
										{dim.method === "model" ? "模型评分" : dim.method === "human" ? "人工评分" : "模型初评+人工复核"}
										{dim.gate ? " · 关键" : ""}
									</div>
								</td>
								<td>
									<ScoreBadge score={ai?.score} /> {ai ? `(${percentOf4(ai.score)})` : ""}
								</td>
								<td>{human ? <ScoreBadge score={human.score} /> : <span className="muted-3">—</span>}</td>
								<td>
									<ScoreBadge score={effective?.score} />
								</td>
								<td>{dim.weight}%</td>
								<td className="muted" style={{ maxWidth: 320 }}>
									{effective?.reason ?? "—"}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 运行列表 + 详情（左侧样本列表 / 右侧详情）
// ---------------------------------------------------------------------------

export function RunsPage({ db, go }: PageProps) {
	return (
		<div>
			<PageHead title="运行记录" description="查看每次评测的最终结果、维度评分、回答与运行轨迹。" actions={<button type="button" className="btn primary" onClick={() => go({ name: "tasks" })}>新建评测任务</button>} />
			{db.experiments.length ? <ExperimentTable db={db} experiments={db.experiments.slice().reverse()} go={go} /> : <Empty title="还没有运行记录" description="从一个已保存的评测任务开始运行。" action={<button type="button" className="btn" onClick={() => go({ name: "tasks" })}>查看评测任务</button>} />}
		</div>
	);
}

export function RunDetailPage({ db, experimentId, go }: PageProps & { experimentId: string }) {
	const experiment = db.experiments.find((e) => e.id === experimentId);
	const samples = useMemo(() => db.samples.filter((s) => s.experimentRunId === experimentId), [db, experimentId]);
	const assessments = useMemo(() => db.assessments.filter((a) => a.experimentRunId === experimentId), [db, experimentId]);
	const suite = useMemo(() => db.suites.find((s) => s.id === experiment?.suiteId), [db, experiment]);
	const [selectedSample, setSelectedSample] = useState("");
	const [detailTab, setDetailTab] = useState<"answer" | "scores" | "process" | "trace">("answer");
	const [samplePage, setSamplePage] = useState(1);
	const SAMPLE_PAGE_SIZE = 10;
	const sampleTotalPages = Math.max(1, Math.ceil(samples.length / SAMPLE_PAGE_SIZE));
	const currentSamplePage = Math.min(samplePage, sampleTotalPages);
	const pageSamples = samples.slice((currentSamplePage - 1) * SAMPLE_PAGE_SIZE, currentSamplePage * SAMPLE_PAGE_SIZE);

	const effectiveSelected = selectedSample || samples[0]?.id || "";
	const sample = samples.find((s) => s.id === effectiveSelected);
	const sampleAssessment = sample ? assessments.find((a) => a.sampleRunId === sample.id) : undefined;

	if (!experiment) return <Empty title="找不到这次运行" description="运行记录可能已被删除。" action={<button type="button" className="btn" onClick={() => go({ name: "runs" })}>返回</button>} />;

	const datasetVersion = (() => {
		for (const ds of db.datasets) {
			const v = ds.versions.find((v) => v.id === experiment.datasetVersionId);
			if (v) return { dataset: ds, version: v };
		}
	})();
	const sampleCase = sample && datasetVersion ? datasetVersion.version.cases.find((c) => c.id === sample.caseId) : undefined;
	const effectiveDims = suite
		? (suite.quality?.dimensions ?? []).map((d) => {
				const ov = suite.dimensionOverrides.find((o) => o.dimensionId === d.id);
				return { ...d, weight: ov?.weight ?? d.weight, passScore: ov?.passScore ?? d.passScore, gate: ov?.gate ?? d.gate };
			})
		: [];
	const concluded = assessments.filter((a) => a.final.conclusion !== "pending");
	const passRate = concluded.length ? Math.round((concluded.filter((a) => a.final.passed).length / concluded.length) * 100) : 0;
	const durationSec = sample?.startedAt && sample?.endedAt ? ((Date.parse(sample.endedAt) - Date.parse(sample.startedAt)) / 1000).toFixed(1) : "—";

	return (
		<div>
			<div className="page-head">
				<div>
					<div className="actions" style={{ marginBottom: 6 }}>
						<StatusPill value={experiment.status} />
						<span className="muted">{experiment.startedAt ? new Date(experiment.startedAt).toLocaleString("zh-CN") : ""}</span>
					</div>
					<h1>{experiment.taskSnapshot.name}</h1>
					<p className="desc">被测 Agent：{experiment.taskSnapshot.target.agentId} · 通过率 {passRate}% · 样本 {samples.length} 个</p>
				</div>
				<div className="actions">
					<button type="button" className="btn" onClick={() => go({ name: "runs" })}>返回</button>
				</div>
			</div>
			{experiment.error ? <div className="alert">{experiment.error.message}</div> : null}

			<div className="run-layout">
				{/* 左侧：样本列表 */}
				<div className="sample-list">
					{pageSamples.map((s) => {
						const assessment = assessments.find((a) => a.sampleRunId === s.id);
						const caseName = datasetVersion?.version.cases.find((c) => c.id === s.caseId)?.name ?? "场景";
						const dur = s.startedAt && s.endedAt ? ((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 1000).toFixed(1) : null;
						const active = s.id === effectiveSelected;
						return (
							<div key={s.id} className={`sample-row ${active ? "active" : ""}`} onClick={() => setSelectedSample(s.id)}>
								<div className="row-line">
									<span className="row-name">{caseName}</span>
									<StatusPill value={s.status} />
								</div>
								<div className="row-meta">
									<span>{assessment ? scoreText(assessment.final.score) : "评分中"}</span>
									{assessment ? <StatusPill value={assessment.final.conclusion} /> : null}
									{dur ? <span style={{ marginLeft: "auto" }}>{dur}s</span> : null}
								</div>
							</div>
						);
					})}
					<Pagination total={samples.length} page={currentSamplePage} pageSize={SAMPLE_PAGE_SIZE} onChange={setSamplePage} />
				</div>

				{/* 右侧：样本详情 */}
				<div style={{ minWidth: 0 }}>
					{sample && sampleAssessment ? (
						<>
							<FinalResultHero assessment={sampleAssessment} />
							{effectiveDims.length > 0 ? (
								<div style={{ marginTop: 18 }}>
									<div className="section-head"><h2>逐维度对比</h2></div>
									<DimensionComparison assessment={sampleAssessment} dims={effectiveDims} />
								</div>
							) : null}
							{sampleAssessment.rules.length > 0 ? (
								<div style={{ marginTop: 14 }}>
									<div className="section-head"><h2>规则检查</h2></div>
									<div className="table-wrap">
										<table>
											<thead><tr><th>规则</th><th>结果</th><th>详情</th></tr></thead>
											<tbody>
												{sampleAssessment.rules.map((r) => (
													<tr key={r.ruleId}>
														<td className="cell-main">{r.name}</td>
														<td><StatusPill value={r.passed ? "pass" : "failed"} /></td>
														<td className="muted">{r.detail}</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								</div>
							) : null}
							<div style={{ marginTop: 18 }}>
								<div className="tabs">
									{(["answer", "scores", "process", "trace"] as const).map((tab) => (
										<button key={tab} type="button" className={detailTab === tab ? "active" : ""} onClick={() => setDetailTab(tab)}>
											{{ answer: "回答", scores: "评分详情", process: "过程指标", trace: "执行轨迹" }[tab]}
										</button>
									))}
								</div>
								{detailTab === "answer" ? (
									<div className="card card-pad">
										{sampleCase?.input.turns.map((turn, i) => (
											<div key={i} className="summary-row">
												<span>用户 {i + 1}</span>
												<span className="pre-wrap">{turn.content}</span>
											</div>
										))}
										<div className="summary-row">
											<span>Agent</span>
											<span className="pre-wrap">{sample.output ?? sample.error?.message ?? "没有返回内容"}</span>
										</div>
									</div>
								) : null}
								{detailTab === "scores" ? (
									sampleAssessment.ai ? (
										<div className="card card-pad">
											<div className="summary-row"><span>评分模型</span><span>{sampleAssessment.ai.judge.agentId} · {sampleAssessment.ai.judge.provider}/{sampleAssessment.ai.judge.modelId}</span></div>
											<div className="summary-row"><span>提示词版本</span><span>{sampleAssessment.ai.judge.promptVersion}</span></div>
											<div className="summary-row"><span>AI 加权分</span><span>{scoreText(sampleAssessment.ai.weighted)}</span></div>
											{sampleAssessment.human ? (
												<>
													<div className="summary-row"><span>人工裁决</span><span>{sampleAssessment.human.reviewer} · {scoreText(sampleAssessment.human.weighted)}</span></div>
													<div className="summary-row"><span>审核理由</span><span className="pre-wrap">{sampleAssessment.human.reason}</span></div>
												</>
											) : null}
											<details style={{ marginTop: 12 }}>
												<summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>模型原始输出</summary>
												<pre style={{ marginTop: 8, background: "var(--surface-2)", padding: 12, borderRadius: 7, fontSize: 12, overflow: "auto", maxHeight: 300 }}>{sampleAssessment.ai.rawResponse}</pre>
											</details>
										</div>
									) : (
										<div className="card card-pad muted" style={{ textAlign: "center", padding: 24 }}>
											该评测标准没有模型评分维度，此样本没有 AI 评分记录。
										</div>
									)
								) : null}
								{detailTab === "process" ? (
									<div className="card card-pad">
										<div className="summary-row"><span>耗时</span><span>{durationSec} 秒</span></div>
										<div className="summary-row"><span>输入 Tokens</span><span>{sample.usage?.inputTokens.toLocaleString() ?? "—"}</span></div>
										<div className="summary-row"><span>输出 Tokens</span><span>{sample.usage?.outputTokens.toLocaleString() ?? "—"}</span></div>
										<div className="summary-row"><span>成本</span><span>${sample.usage?.costUsd.toFixed(4) ?? "—"}</span></div>
									</div>
								) : null}
								{detailTab === "trace" ? <TrajectoryView trace={sample.trace} /> : null}
							</div>
						</>
					) : sample ? (
						<div className="card card-pad" style={{ textAlign: "center", padding: 32 }}>
							{sample.status === "succeeded" ? "评分中，请稍后刷新查看结果。" : "样本尚未完成执行。"}
						</div>
					) : (
						<Empty title="没有样本" description="该运行还没有产生样本。" />
					)}
				</div>
			</div>
		</div>
	);
}
