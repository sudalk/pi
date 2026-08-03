import { useEffect, useState } from "react";
import { api, formatDate, METHOD_LABELS, percentOf4, scoreText } from "../api";
import type { PageProps } from "../App";
import { Empty, Field, PageHead, Pagination, ScoreBadge, StatusPill } from "../components";
import type { DatasetCase, DimensionScore, EvaluationSuite, ReviewItem, SampleAssessment, SampleRun, ScoreDimension } from "../types";

function effectiveDimsForSuite(suite: EvaluationSuite): ScoreDimension[] {
	if (!suite.quality) return [];
	return suite.quality.dimensions.map((d) => {
		const ov = suite.dimensionOverrides.find((o) => o.dimensionId === d.id);
		return { ...d, weight: ov?.weight ?? d.weight, passScore: ov?.passScore ?? d.passScore, gate: ov?.gate ?? d.gate };
	});
}

export function ReviewsPage({ db, refresh }: PageProps) {
	const PAGE_SIZE = 10;
	const verdictItems = db.reviewItems.filter((item) => item.mode === "verdict");
	const samplingItems = db.reviewItems.filter((item) => item.mode === "sampling");
	const [selectedId, setSelectedId] = useState(
		verdictItems.find((i) => ["open", "reserved"].includes(i.status))?.id ?? verdictItems[0]?.id ?? samplingItems[0]?.id ?? "",
	);
	const [tab, setTab] = useState<"verdict" | "sampling">("verdict");
	const [page, setPage] = useState(1);
	const items = tab === "verdict" ? verdictItems : samplingItems;
	// 切 tab、或当前项完成/跳过/转交后，自动选中列表里下一个待审核项，避免右侧详情与列表不一致，也避免把上一个样本的评分提交给下一个。
	useEffect(() => {
		if (items.length === 0) return;
		const current = items.find((i) => i.id === selectedId);
		const currentDone = current !== undefined && !["open", "reserved"].includes(current.status);
		if (currentDone || current === undefined) {
			const next = items.find((i) => ["open", "reserved"].includes(i.status));
			if (next && next.id !== selectedId) setSelectedId(next.id);
		}
	}, [items, selectedId, tab]);
	const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
	const currentPage = Math.min(page, totalPages);
	const pageItems = items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
	const item = db.reviewItems.find((i) => i.id === selectedId);
	const sample = item ? db.samples.find((s) => s.id === item.sampleRunId) : undefined;
	const experiment = item ? db.experiments.find((e) => e.id === item.experimentRunId) : undefined;
	const assessment = sample ? db.assessments.find((a) => a.sampleRunId === sample.id) : undefined;
	const suite = assessment ? db.suites.find((s) => s.id === assessment.suiteId) : undefined;
	const datasetVersion = experiment ? (() => { for (const ds of db.datasets) { const v = ds.versions.find(v => v.id === experiment.datasetVersionId); if (v) return { dataset: ds, version: v }; } })() : undefined;
	const testCase = sample && datasetVersion ? datasetVersion.version.cases.find((c) => c.id === sample.caseId) : undefined;
	const dims = suite ? effectiveDimsForSuite(suite) : [];

	return (
		<div>
			<PageHead title="人工审核" description="使用与 AI 相同的评分表逐维度打分；裁决影响最终结论，抽检仅用于校准。" />
			<div className="tabs" style={{ marginBottom: 20 }}>
				<button type="button" className={tab === "verdict" ? "active" : ""} onClick={() => { setTab("verdict"); setPage(1); }}>
					人工裁决（{verdictItems.length}）
				</button>
				<button type="button" className={tab === "sampling" ? "active" : ""} onClick={() => { setTab("sampling"); setPage(1); }}>
					人工抽检（{samplingItems.length}）
				</button>
			</div>
			{items.length === 0 ? (
				<Empty title="没有待审核项" description="评测标准开启人工审核后，符合条件的样本会出现在这里。" />
			) : (
				<div className="review-layout">
					<div className="review-list">
						{pageItems.map((i) => {
							const exp = db.experiments.find((e) => e.id === i.experimentRunId);
							return (
								<div key={i.id} className={`review-item ${i.id === selectedId ? "active" : ""}`} onClick={() => setSelectedId(i.id)}>
									<div className="cell-main">{exp?.taskSnapshot.name ?? "评测样本"}</div>
									<div className="cell-sub">
										<StatusPill value={i.status} /> · {formatDate(i.createdAt)}
									</div>
								</div>
							);
						})}
						<Pagination total={items.length} page={currentPage} pageSize={PAGE_SIZE} onChange={setPage} />
					</div>
					<div style={{ flex: 1 }}>
						{item && sample && assessment && suite ? (
							<ReviewEditor
								key={item.id}
								item={item}
								sample={sample}
								assessment={assessment}
								dims={dims}
								testCase={testCase}
								refresh={refresh}
							/>
						) : (
							<div className="card card-pad muted" style={{ textAlign: "center", padding: 36 }}>选择左侧样本查看详情</div>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

function ReviewEditor({
	item,
	sample,
	assessment,
	dims,
	testCase,
	refresh,
}: {
	item: ReviewItem;
	sample: SampleRun;
	assessment: SampleAssessment;
	dims: ScoreDimension[];
	testCase?: DatasetCase;
	refresh: () => Promise<void>;
}) {
	const [reviewer, setReviewer] = useState(localStorage.getItem("eval-reviewer") ?? "");
	const [dimensionScores, setDimensionScores] = useState<Record<string, { score: number | null; reason: string }>>(() => {
		const init: Record<string, { score: number | null; reason: string }> = {};
		for (const dim of dims) {
			const aiScore = assessment.ai?.dimensions.find((d) => d.dimensionId === dim.id);
			init[dim.id] = { score: aiScore?.score ?? null, reason: aiScore?.reason ?? "" };
		}
		return init;
	});
	const [reason, setReason] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const allScored = dims.every((d) => dimensionScores[d.id]?.score !== null);
	const canSubmit = reviewer.trim().length > 0 && reason.trim().length > 0 && allScored;

	const submit = async () => {
		setBusy(true);
		setError("");
		try {
			localStorage.setItem("eval-reviewer", reviewer.trim());
			const dimensions: DimensionScore[] = dims.map((dim) => {
				const entry = dimensionScores[dim.id]!;
				return {
					dimensionId: dim.id,
					score: entry.score,
					passed: entry.score !== null && entry.score >= dim.passScore,
					reason: entry.reason,
					evidence: [],
				};
			});
			await api(`/api/reviews/${item.id}/submit`, "POST", { reviewer: reviewer.trim(), dimensions, reason: reason.trim() });
			await refresh();
			setBusy(false);
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	const skip = async () => {
		setBusy(true);
		try {
			await api(`/api/reviews/${item.id}/status`, "POST", { action: "skip", note: "跳过审核" });
			await refresh();
			setBusy(false);
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	return (
		<div className="card" style={{ overflow: "auto", maxHeight: "85vh" }}>
			<div style={{ padding: "14px 18px", borderBottom: "1px solid var(--border)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
				<div>
					<span className="cell-main" style={{ fontSize: 15 }}>审核样本</span>
					<span className="pill" style={{ marginLeft: 10 }}>
						{item.mode === "verdict" ? "裁决模式" : "抽检模式"}
					</span>
				</div>
				<StatusPill value={item.status} />
			</div>
			{item.status === "completed" ? (
				<div style={{ padding: 18 }}>
					<div className="summary-row"><span>审核人</span><span>{item.reviewer ?? "—"}</span></div>
					<div className="summary-row"><span>完成时间</span><span>{formatDate(item.completedAt)}</span></div>
					{assessment.human ? (
						<>
							<div className="summary-row"><span>人工加权分</span><span>{scoreText(assessment.human.weighted)}</span></div>
							<div className="summary-row"><span>审核理由</span><span className="pre-wrap">{assessment.human.reason}</span></div>
						</>
					) : null}
				</div>
			) : (
				<div style={{ padding: 18 }}>
					{error ? <div className="alert">{error}</div> : null}
					{/* 场景与回答 */}
					<div className="section-head"><h3>场景</h3></div>
					{testCase?.input.turns.map((turn, i) => (
						<div key={i} className="summary-row"><span>用户 {i + 1}</span><span className="pre-wrap">{turn.content}</span></div>
					))}
					{testCase?.context?.business ? <div className="summary-row"><span>业务上下文</span><span className="pre-wrap">{testCase.context.business}</span></div> : null}
					{testCase?.reference?.expectedOutcome ? <div className="summary-row"><span>预期结果</span><span className="pre-wrap">{testCase.reference.expectedOutcome}</span></div> : null}
					<div className="summary-row"><span>Agent 回答</span><span className="pre-wrap" style={{ maxHeight: 150, overflow: "auto" }}>{sample.output ?? "无输出"}</span></div>

					{/* AI 评分展示 */}
					{assessment.ai ? (
						<div style={{ marginTop: 16 }}>
							<div className="section-head"><h3>AI 评分</h3><span className="muted">评分模型：{assessment.ai.judge.agentId} · {assessment.ai.judge.provider}/{assessment.ai.judge.modelId}</span></div>
							<div className="table-wrap" style={{ boxShadow: "none" }}>
								<table>
									<thead><tr><th>维度</th><th>AI 分</th><th>置信度</th><th>评分理由</th></tr></thead>
									<tbody>
										{assessment.ai.dimensions.map((d) => {
											const dim = dims.find(dd => dd.id === d.dimensionId);
											return (
												<tr key={d.dimensionId}>
													<td className="cell-main">{dim?.name ?? d.dimensionId}</td>
													<td><ScoreBadge score={d.score} /> <span className="muted" style={{ fontSize: 11 }}>({percentOf4(d.score)})</span></td>
													<td>{d.confidence !== undefined ? `${Math.round(d.confidence * 100)}%` : "—"}</td>
													<td className="muted" style={{ maxWidth: 280 }}>{d.reason}</td>
												</tr>
											);
										})}
									</tbody>
								</table>
							</div>
						</div>
					) : null}

					{/* 规则检查 */}
					{assessment.rules.length > 0 ? (
						<div style={{ marginTop: 12 }}>
							<div className="section-head"><h3>规则检查</h3></div>
							{assessment.rules.map((r) => (
								<div key={r.ruleId} className="summary-row">
									<span>{r.name}</span>
									<span><StatusPill value={r.passed ? "pass" : "failed"} /> <span className="muted">{r.detail}</span></span>
								</div>
							))}
						</div>
					) : null}

					{/* 人工打分表 */}
					<div style={{ marginTop: 18 }}>
						<div className="section-head"><h3>人工打分</h3><span className="muted">使用与 AI 相同的评分表逐维度打分</span></div>
						<Field label="审核人昵称" required>
							<input className="control" value={reviewer} onChange={(e) => setReviewer(e.target.value)} placeholder="你的昵称（本地记住）" />
						</Field>
						{dims.map((dim) => {
							const entry = dimensionScores[dim.id]!;
							return (
								<div key={dim.id} className="dim-card">
									<div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
										<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
											<strong style={{ fontSize: 13.5 }}>{dim.name}</strong>
											<span className="muted" style={{ fontSize: 12 }}>
												{METHOD_LABELS[dim.method]} · 权重 {dim.weight}% · 通过分 ≥ {dim.passScore}{dim.gate ? " · 关键" : ""}
											</span>
										</div>
										<div style={{ fontSize: 12, color: "var(--text-2)", margin: "4px 0 8px" }}>
											4:{dim.scale[4]} | 3:{dim.scale[3]} | 2:{dim.scale[2]} | 1:{dim.scale[1]}
										</div>
										<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
											{[4, 3, 2, 1].map((score) => (
												<button key={score} type="button" className={`btn sm ${entry.score === score ? "primary" : ""}`} onClick={() => setDimensionScores({ ...dimensionScores, [dim.id]: { ...entry, score } })}>
													{score} 分
												</button>
											))}
											{entry.score !== null ? <ScoreBadge score={entry.score} /> : <span className="muted-3">未选择</span>}
										</div>
										<Field label="评分理由" hint="引用回答或轨迹原文作为证据。">
											<textarea
												className="control"
												style={{ minHeight: 48, marginTop: 8 }}
												value={entry.reason}
												onChange={(e) => setDimensionScores({ ...dimensionScores, [dim.id]: { ...entry, reason: e.target.value } })}
											/>
										</Field>
									</div>
								</div>
							);
						})}
						<Field label="整体审核理由" required>
							<textarea className="control" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="整体判断依据，例如：模型评分偏高/偏低的原因" />
						</Field>
					</div>
					<div className="form-actions">
						<button type="button" className="btn" disabled={busy} onClick={() => void skip()}>跳过</button>
						<button type="button" className="btn primary" disabled={!canSubmit || busy} onClick={() => void submit()}>
							{busy ? "提交中…" : item.mode === "verdict" ? "提交裁决" : "提交抽检评分"}
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
