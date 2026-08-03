import { useMemo, useState } from "react";
import { api, formatDate, METHOD_LABELS, RULE_TYPE_LABELS, scoreText } from "../api";
import type { PageProps } from "../App";
import { Empty, Field, PageHead, ScoreBadge, Switch } from "../components";
import type { EvaluationSuite, QualityEvaluator, RuleEvaluator, SuiteDimensionOverride, ScoreDimension } from "../types";

function effectiveDimensions(suite: EvaluationSuite): ScoreDimension[] {
	if (!suite.quality) return [];
	return suite.quality.dimensions.map((dimension) => {
		const override = suite.dimensionOverrides.find((entry) => entry.dimensionId === dimension.id);
		return override
			? { ...dimension, weight: override.weight ?? dimension.weight, passScore: override.passScore ?? dimension.passScore, gate: override.gate ?? dimension.gate }
			: dimension;
	});
}

// ---------------------------------------------------------------------------
// 新建评测标准
// ---------------------------------------------------------------------------

function SuiteForm({ db, onDone, onCancel }: { db: PageProps["db"]; onDone: () => void; onCancel: () => void }) {
	const quality = db.evaluators.filter((evaluator): evaluator is QualityEvaluator => evaluator.kind === "quality");
	const rules = db.evaluators.filter((evaluator): evaluator is RuleEvaluator => evaluator.kind === "rule");

	const [name, setName] = useState("");
	const [qualityId, setQualityId] = useState(quality[0]?.id ?? "");
	const [passLine, setPassLine] = useState(3.0);
	const [selectedRules, setSelectedRules] = useState<Set<string>>(new Set());
	const [gateFailed, setGateFailed] = useState(true);
	const [verdictRate, setVerdictRate] = useState(0);
	const [aiConfidenceBelow, setAiConfidenceBelow] = useState(0.7);
	const [samplingRate, setSamplingRate] = useState(0.1);
	const [overrides, setOverrides] = useState<Record<string, Partial<SuiteDimensionOverride>>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const selectedQuality = quality.find((evaluator) => evaluator.id === qualityId);
	const previewDims = useMemo(() => {
		if (!selectedQuality) return [];
		return selectedQuality.dimensions.map((dimension) => {
			const ov = overrides[dimension.id];
			return {
				...dimension,
				weight: ov?.weight ?? dimension.weight,
				passScore: (ov?.passScore ?? dimension.passScore) as ScoreDimension["passScore"],
				gate: ov?.gate ?? dimension.gate,
			};
		});
	}, [selectedQuality, overrides]);
	const totalWeight = previewDims.reduce((total, dimension) => total + dimension.weight, 0);
	const weightOk = !selectedQuality || previewDims.length === 0 || Math.abs(totalWeight - 100) < 0.001;

	const canSave = name.trim().length > 0 && (selectedQuality || selectedRules.size > 0) && passLine >= 1 && passLine <= 4 && weightOk;

	const save = async () => {
		setBusy(true);
		setError("");
		try {
			await api("/api/suites", "POST", {
				name: name.trim(),
				qualityEvaluatorId: qualityId || undefined,
				dimensionOverrides: selectedQuality
					? selectedQuality.dimensions
							.map((dimension) => {
								const ov = overrides[dimension.id];
								if (!ov) return undefined;
								return { dimensionId: dimension.id, weight: ov.weight, passScore: ov.passScore, gate: ov.gate };
							})
							.filter(Boolean)
					: [],
				ruleEvaluatorIds: [...selectedRules],
				passLine,
				reviewTriggers: { gateFailed, verdictRate: verdictRate > 0 ? verdictRate : undefined, aiConfidenceBelow, samplingRate },
			});
			onDone();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	return (
		<div>
			<PageHead title="新建评测标准" description="组合评分维度与硬性规则，形成完整的四级评分表。" />
			{error ? <div className="alert">{error}</div> : null}
			<div className="card card-pad">
				<div className="form-grid">
					<Field label="标准名称" required>
						<input className="control" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客服退款质量标准" />
					</Field>
					<Field label="综合通过线" required hint="1-4 分制，综合加权分 ≥ 此值且关键维度与规则全部通过才判通过。">
						<input
							className="control"
							type="number"
							min={1}
							max={4}
							step={0.1}
							value={passLine}
							onChange={(event) => setPassLine(Number(event.target.value))}
						/>
					</Field>
				</div>
				<Field label="引用结果质量评分器" hint="会快照当前维度定义；运行中的评测始终引用创建时的快照。">
					<select className="control" value={qualityId} onChange={(event) => { setQualityId(event.target.value); setOverrides({}); }}>
						<option value="">（不引用质量评分器）</option>
						{quality.map((evaluator) => (
							<option key={evaluator.id} value={evaluator.id}>
								{evaluator.name} · {evaluator.dimensions.length} 维度 · {evaluator.judge.target.agentId}
							</option>
						))}
					</select>
				</Field>
				{previewDims.length > 0 ? (
					<div style={{ marginBottom: 16 }}>
						<div className="section-head">
							<h3>评分表预览</h3>
							<span className={`weight-total ${weightOk ? "ok" : "bad"}`}>权重合计 {Math.round(totalWeight * 10) / 10}%</span>
						</div>
						<div className="table-wrap">
							<table>
								<thead>
									<tr>
										<th>维度</th>
										<th>评分方式</th>
										<th>评测对象</th>
										<th>权重</th>
										<th>通过分</th>
										<th>关键门槛</th>
										<th>1 分</th>
										<th>2 分</th>
										<th>3 分</th>
										<th>4 分</th>
									</tr>
								</thead>
								<tbody>
									{previewDims.map((dimension) => (
										<tr key={dimension.id}>
											<td className="cell-main">{dimension.name}</td>
											<td>{METHOD_LABELS[dimension.method]}</td>
											<td>{dimension.target === "output" ? "回答" : dimension.target === "trace" ? "轨迹" : "回答+轨迹"}</td>
											<td>
												<input
													className="control"
													type="number"
													style={{ width: 68 }}
													min={0}
													max={100}
													step={5}
													value={overrides[dimension.id]?.weight ?? dimension.weight}
													onChange={(event) =>
														setOverrides({
															...overrides,
															[dimension.id]: { ...overrides[dimension.id], weight: Number(event.target.value) },
														})
													}
												/>
												%
											</td>
											<td>
												<select
													className="control"
													style={{ width: "auto" }}
													value={overrides[dimension.id]?.passScore ?? dimension.passScore}
													onChange={(event) =>
														setOverrides({
															...overrides,
															[dimension.id]: { ...overrides[dimension.id], passScore: Number(event.target.value) as 1 | 2 | 3 | 4 },
														})
													}
												>
													{[1, 2, 3, 4].map((score) => (
														<option key={score} value={score}>
															≥ {score}
														</option>
													))}
												</select>
											</td>
											<td>
												<Switch
													checked={overrides[dimension.id]?.gate ?? dimension.gate}
													onChange={(value) =>
														setOverrides({ ...overrides, [dimension.id]: { ...overrides[dimension.id], gate: value } })
													}
												/>
											</td>
											<td className="muted" style={{ fontSize: 11, maxWidth: 80 }}>
												{dimension.scale[1].slice(0, 20)}…
											</td>
											<td className="muted" style={{ fontSize: 11, maxWidth: 80 }}>
												{dimension.scale[2].slice(0, 20)}…
											</td>
											<td className="muted" style={{ fontSize: 11, maxWidth: 80 }}>
												{dimension.scale[3].slice(0, 20)}…
											</td>
											<td className="muted" style={{ fontSize: 11, maxWidth: 80 }}>
												{dimension.scale[4].slice(0, 20)}…
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</div>
				) : null}
				<Field label="引用规则评分器（硬性门槛）" hint="规则不参与加权评分，但任一规则失败将导致整体不通过。">
					{rules.length === 0 ? (
						<p className="hint">暂无规则评分器，请先创建。</p>
					) : (
						rules.map((rule) => (
							<label key={rule.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 13 }}>
								<input
									type="checkbox"
									checked={selectedRules.has(rule.id)}
									onChange={() => {
										const next = new Set(selectedRules);
										if (next.has(rule.id)) next.delete(rule.id);
										else next.add(rule.id);
										setSelectedRules(next);
									}}
								/>
								<span>{rule.name}</span>
								<span className="muted">· {RULE_TYPE_LABELS[rule.ruleType]}</span>
							</label>
						))
					)}
				</Field>
				<details style={{ margin: "10px 0" }}>
					<summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>人工审核触发条件</summary>
					<div style={{ paddingTop: 12 }}>
						<Switch checked={gateFailed} onChange={setGateFailed} label="关键门槛未通过时进入人工裁决" />
						<Field label="随机裁决比例" hint="0-1，部分样本随机进入人工裁决（不依赖门槛/置信度触发）。">
							<input className="control" type="number" min={0} max={1} step={0.05} value={verdictRate} onChange={(event) => setVerdictRate(Number(event.target.value))} />
						</Field>
						<Field label="AI 置信度低于此值时触发人工裁决" hint="0-1，默认 0.7">
							<input className="control" type="number" min={0} max={1} step={0.05} value={aiConfidenceBelow} onChange={(event) => setAiConfidenceBelow(Number(event.target.value))} />
						</Field>
						<Field label="随机抽检比例" hint="部分样本触发人工抽检模式（不影响最终结果，用于校准模型评分）。">
							<input className="control" type="number" min={0} max={1} step={0.05} value={samplingRate} onChange={(event) => setSamplingRate(Number(event.target.value))} />
						</Field>
					</div>
				</details>
				<div className="form-actions">
					<button type="button" className="btn" onClick={onCancel}>取消</button>
					<button type="button" className="btn primary" disabled={!canSave || busy} onClick={() => void save()}>{busy ? "创建中…" : "创建评测标准"}</button>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 列表页 + 详情
// ---------------------------------------------------------------------------

function SuiteDetail({ suite, onBack }: { suite: EvaluationSuite; onBack: () => void }) {
	const dims = effectiveDimensions(suite);
	return (
		<div>
			<div className="detail-head">
				<div>
					<div className="breadcrumb" onClick={onBack}>← 评测标准列表</div>
					<h1 style={{ fontSize: 22 }}>{suite.name}</h1>
					<p className="desc muted" style={{ marginTop: 4 }}>
						v{suite.version} · 创建于 {formatDate(suite.createdAt)} · 综合通过线 {scoreText(suite.passLine)}
					</p>
				</div>
			</div>
			{suite.quality ? (
				<div className="card card-pad" style={{ marginBottom: 16 }}>
					<div className="section-head"><h2>评分执行</h2></div>
					<div className="summary-row"><span>结果质量评分器</span><span>{suite.quality.name}（快照）</span></div>
					<div className="summary-row"><span>评分 Agent</span><span>{suite.quality.judge.target.agentId} · {suite.quality.judge.provider}/{suite.quality.judge.modelId}</span></div>
					<div className="summary-row"><span>提示词版本</span><span>{suite.quality.judge.promptVersion}</span></div>
				</div>
			) : null}
			<div className="section-head"><h2>评分表（{dims.length} 个维度）</h2></div>
			<div className="table-wrap">
				<table>
					<thead>
						<tr>
							<th>维度</th><th>评分方式</th><th>评测对象</th><th>权重</th><th>通过分</th><th>关键门槛</th>
							<th>1 分</th><th>2 分</th><th>3 分</th><th>4 分</th>
						</tr>
					</thead>
					<tbody>
						{dims.map((dim) => (
							<tr key={dim.id}>
								<td className="cell-main">{dim.name}</td>
								<td>{METHOD_LABELS[dim.method]}</td>
								<td>{dim.target === "output" ? "回答" : dim.target === "trace" ? "轨迹" : "回答+轨迹"}</td>
								<td>{dim.weight}%</td>
								<td><ScoreBadge score={dim.passScore} /></td>
								<td>{dim.gate ? <span className="pill danger">关键</span> : "—"}</td>
								<td className="muted" style={{ fontSize: 12, maxWidth: 140 }}>{dim.scale[1]}</td>
								<td className="muted" style={{ fontSize: 12, maxWidth: 140 }}>{dim.scale[2]}</td>
								<td className="muted" style={{ fontSize: 12, maxWidth: 140 }}>{dim.scale[3]}</td>
								<td className="muted" style={{ fontSize: 12, maxWidth: 140 }}>{dim.scale[4]}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{suite.rules.length > 0 ? (
				<section className="section">
					<div className="section-head"><h2>硬性规则（{suite.rules.length}）</h2></div>
					<div className="table-wrap">
						<table>
							<thead><tr><th>规则</th><th>类型</th><th>配置</th></tr></thead>
							<tbody>
								{suite.rules.map((rule) => (
									<tr key={rule.evaluatorId}>
										<td className="cell-main">{rule.name}</td>
										<td>{RULE_TYPE_LABELS[rule.ruleType]}</td>
										<td className="muted mono" style={{ fontSize: 12 }}>{JSON.stringify(rule.config)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</section>
			) : null}
			<section className="section">
				<div className="section-head"><h2>人工审核触发条件</h2></div>
				<div className="card card-pad">
					<div className="summary-row"><span>关键门槛失败触发裁决</span><span>{suite.reviewTriggers.gateFailed ? "开启" : "关闭"}</span></div>
					<div className="summary-row"><span>随机裁决比例</span><span>{suite.reviewTriggers.verdictRate !== undefined ? `${Math.round(suite.reviewTriggers.verdictRate * 100)}%` : "—"}</span></div>
					<div className="summary-row"><span>AI 置信度阈值</span><span>{suite.reviewTriggers.aiConfidenceBelow ?? "—"}</span></div>
					<div className="summary-row"><span>随机抽检比例</span><span>{suite.reviewTriggers.samplingRate !== undefined ? `${Math.round(suite.reviewTriggers.samplingRate * 100)}%` : "—"}</span></div>
				</div>
			</section>
		</div>
	);
}

export function StandardsPage({ db, refresh }: PageProps) {
	const [creating, setCreating] = useState(false);
	const [detailId, setDetailId] = useState("");
	if (creating) return <SuiteForm db={db} onDone={() => { setCreating(false); void refresh(); }} onCancel={() => setCreating(false)} />;
	if (detailId) {
		const suite = db.suites.find((entry) => entry.id === detailId);
		if (suite) return <SuiteDetail suite={suite} onBack={() => setDetailId("")} />;
	}
	return (
		<div>
			<PageHead title="评测标准" description="把评分维度和硬性规则组合成评分表，设置综合通过线和人工审核触发条件。" actions={<button type="button" className="btn primary" onClick={() => setCreating(true)}>新建评测标准</button>} />
			{db.suites.length === 0 ? (
				<Empty title="还没有评测标准" description="先创建评分器和规则，再组合成可复用的评分表。" action={<button type="button" className="btn primary" onClick={() => setCreating(true)}>新建评测标准</button>} />
			) : (
				<div className="table-wrap">
					<table>
						<thead>
							<tr>
								<th>评测标准</th>
								<th>维度数</th>
								<th>规则数</th>
								<th>综合通过线</th>
								<th>版本</th>
								<th>创建时间</th>
								<th style={{ width: 90 }}>操作</th>
							</tr>
						</thead>
						<tbody>
							{db.suites.slice().reverse().map((suite) => (
								<tr key={suite.id} className="clickable" onClick={() => setDetailId(suite.id)}>
									<td className="cell-main">{suite.name}</td>
									<td>{suite.quality?.dimensions.length ?? 0}</td>
									<td>{suite.rules.length}</td>
									<td>{scoreText(suite.passLine)}</td>
									<td>v{suite.version}</td>
									<td className="nowrap">{formatDate(suite.createdAt)}</td>
									<td>
										<button type="button" className="btn sm" onClick={(event) => { event.stopPropagation(); setDetailId(suite.id); }}>查看详情</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}
