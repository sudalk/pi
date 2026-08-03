import { useState } from "react";
import { api, formatDate, METHOD_LABELS, RULE_TYPE_LABELS, TARGET_LABELS } from "../api";
import type { PageProps } from "../App";
import { Empty, Field, PageHead, Segmented, Switch } from "../components";
import type { QualityEvaluator, RuleConfig, RuleEvaluator, RuleType, ScoreDimension, ScoringMethod, ScoringTarget } from "../types";

function newDimension(index: number): ScoreDimension {
	return {
		id: `dim-${crypto.randomUUID()}`,
		name: "",
		description: "",
		target: "output",
		method: "model",
		weight: index === 0 ? 100 : 0,
		scale: { 1: "", 2: "", 3: "", 4: "" },
		passScore: 3,
		gate: false,
		requireReason: true,
		requireEvidence: false,
	};
}

const PRESET_DIMENSIONS: Array<Pick<ScoreDimension, "name" | "description">> = [
	{ name: "准确性", description: "回答内容与事实一致，不虚构信息" },
	{ name: "完整性", description: "覆盖用户问题的所有要点，不遗漏关键信息" },
	{ name: "帮助性", description: "回答对用户有实际帮助，能指导下一步行动" },
	{ name: "业务合规性", description: "符合业务规范与政策，不越权承诺" },
	{ name: "表达质量", description: "结构清晰、语言通顺、易于理解" },
	{ name: "是否解决问题", description: "用户的原始问题是否被真正解决" },
];

// ---------------------------------------------------------------------------
// 结果质量评分器编辑器
// ---------------------------------------------------------------------------

function QualityForm({ agents, onDone, onCancel }: { agents: PageProps["agents"]; onDone: () => void; onCancel: () => void }) {
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [judgeKey, setJudgeKey] = useState(agents[0] ? `${agents[0].configPath}::${agents[0].id}` : "");
	const [promptVersion, setPromptVersion] = useState("v1");
	const [customInstructions, setCustomInstructions] = useState("");
	const [dimensions, setDimensions] = useState<ScoreDimension[]>([newDimension(0)]);
	const [openDim, setOpenDim] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const totalWeight = dimensions.reduce((total, dimension) => total + (dimension.weight || 0), 0);
	const weightOk = Math.abs(totalWeight - 100) < 0.001;

	const update = (index: number, patch: Partial<ScoreDimension>) => {
		setDimensions(dimensions.map((dimension, i) => (i === index ? { ...dimension, ...patch } : dimension)));
	};

	const addPreset = (preset: (typeof PRESET_DIMENSIONS)[number]) => {
		if (dimensions.some((dimension) => dimension.name === preset.name)) return;
		setDimensions([...dimensions, { ...newDimension(dimensions.length), name: preset.name, description: preset.description, weight: 0 }]);
		setOpenDim(dimensions.length);
	};

	const dimensionIssues = (dimension: ScoreDimension): string[] => {
		const issues: string[] = [];
		if (!dimension.name.trim()) issues.push("缺少名称");
		for (const level of [1, 2, 3, 4] as const) if (!dimension.scale[level].trim()) issues.push(`缺少 ${level} 分标准`);
		return issues;
	};
	const allIssues = dimensions.flatMap((dimension, index) =>
		dimensionIssues(dimension).map((issue) => `维度 ${index + 1}（${dimension.name || "未命名"}）：${issue}`),
	);
	const canSave = name.trim().length > 0 && judgeKey.length > 0 && dimensions.length > 0 && weightOk && allIssues.length === 0;

	const save = async () => {
		setBusy(true);
		setError("");
		try {
			const agent = agents.find((entry) => `${entry.configPath}::${entry.id}` === judgeKey);
			if (!agent) throw new Error("请选择评分 Agent");
			await api("/api/evaluators/quality", "POST", {
				name: name.trim(),
				description: description.trim(),
				judge: {
					target: { configPath: agent.configPath, agentId: agent.id },
					provider: agent.model.provider,
					modelId: agent.model.modelId,
					promptVersion: promptVersion.trim() || "v1",
					customInstructions: customInstructions.trim() || undefined,
				},
				dimensions,
			});
			onDone();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	return (
		<div>
			<PageHead
				title="新建结果质量评分器"
				description="一个评分器包含多个评分维度，评测时一次模型调用返回全部维度结果。"
				actions={
					<span className={`weight-total ${weightOk ? "ok" : "bad"}`}>权重合计 {Math.round(totalWeight * 10) / 10}%（需等于 100%）</span>
				}
			/>
			{error ? <div className="alert">{error}</div> : null}
			<div className="card card-pad">
				<div className="form-grid">
					<Field label="评分器名称" required>
						<input className="control" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客服回答质量评分" />
					</Field>
					<Field label="评分 Agent" required hint="评分 Agent 与被测 Agent 相互独立；评分时会固化 Agent、Provider 与模型。">
						<select className="control" value={judgeKey} onChange={(event) => setJudgeKey(event.target.value)}>
							{agents.map((agent) => (
								<option key={`${agent.configPath}::${agent.id}`} value={`${agent.configPath}::${agent.id}`}>
									{agent.id} · {agent.model.provider}/{agent.model.modelId}
								</option>
							))}
						</select>
					</Field>
					<Field label="说明">
						<input className="control" value={description} onChange={(event) => setDescription(event.target.value)} />
					</Field>
					<Field label="提示词版本" hint="随评分器版本固化，用于评分结果追溯。">
						<input className="control" value={promptVersion} onChange={(event) => setPromptVersion(event.target.value)} />
					</Field>
				</div>
				<Field label="附加评分要求" hint="平台会用内置模板自动组装维度定义与四级标准；此处填写补充指令，会一并注入评分提示词。">
					<textarea className="control" value={customInstructions} onChange={(event) => setCustomInstructions(event.target.value)} placeholder="例如：对涉及金额的表述需要格外严格；证据必须引用回答原文。" />
				</Field>
			</div>

			<div className="section-head" style={{ marginTop: 22 }}>
				<h2>评分维度（{dimensions.length}）</h2>
				<div className="actions">
					{PRESET_DIMENSIONS.filter((preset) => !dimensions.some((dimension) => dimension.name === preset.name)).map((preset) => (
						<button key={preset.name} type="button" className="btn sm ghost" onClick={() => addPreset(preset)}>
							+ {preset.name}
						</button>
					))}
					<button
						type="button"
						className="btn sm"
						onClick={() => {
							setDimensions([...dimensions, newDimension(dimensions.length)]);
							setOpenDim(dimensions.length);
						}}
					>
						+ 自定义维度
					</button>
				</div>
			</div>
			{dimensions.map((dimension, index) => {
				const issues = dimensionIssues(dimension);
				const isOpen = openDim === index;
				return (
					<div key={dimension.id} className="dim-card">
						<div className="dim-head" onClick={() => setOpenDim(isOpen ? -1 : index)}>
							<span className="score-badge">{index + 1}</span>
							<strong>{dimension.name || "未命名维度"}</strong>
							<span className="muted" style={{ fontSize: 12 }}>
								{METHOD_LABELS[dimension.method]} · {TARGET_LABELS[dimension.target]} · 权重 {dimension.weight}% · 通过分 {dimension.passScore} 分
								{dimension.gate ? " · 关键门槛" : ""}
							</span>
							{issues.length > 0 ? <span className="pill danger">{issues.length} 项待完善</span> : null}
							<span style={{ marginLeft: "auto" }} className="muted-3">
								{isOpen ? "▾" : "▸"}
							</span>
							<button
								type="button"
								className="btn ghost sm danger"
								disabled={dimensions.length === 1}
								onClick={(event) => {
									event.stopPropagation();
									setDimensions(dimensions.filter((_, i) => i !== index));
								}}
							>
								删除
							</button>
						</div>
						{isOpen ? (
							<div className="dim-body">
								<div className="form-grid">
									<Field label="维度名称" required>
										<input className="control" value={dimension.name} onChange={(event) => update(index, { name: event.target.value })} />
									</Field>
									<Field label="维度说明">
										<input
											className="control"
											value={dimension.description}
											onChange={(event) => update(index, { description: event.target.value })}
										/>
									</Field>
									<Field label="评测对象">
										<select
											className="control"
											value={dimension.target}
											onChange={(event) => update(index, { target: event.target.value as ScoringTarget })}
										>
											<option value="output">最终回答</option>
											<option value="trace">执行轨迹</option>
											<option value="output_and_trace">回答与轨迹</option>
										</select>
									</Field>
									<Field label="评分方式">
										<Segmented<ScoringMethod>
											value={dimension.method}
											options={[
												{ value: "model", label: "模型评分" },
												{ value: "human", label: "人工评分" },
												{ value: "model_then_human", label: "模型初评+人工复核" },
											]}
											onChange={(value) => update(index, { method: value })}
										/>
									</Field>
									<Field label="权重（%）" required>
										<input
											className="control"
											type="number"
											min={0}
											max={100}
											step={5}
											value={dimension.weight}
											onChange={(event) => update(index, { weight: Number(event.target.value) })}
										/>
									</Field>
									<Field label="通过分">
										<select
											className="control"
											value={dimension.passScore}
											onChange={(event) => update(index, { passScore: Number(event.target.value) as 1 | 2 | 3 | 4 })}
										>
											{[1, 2, 3, 4].map((score) => (
												<option key={score} value={score}>
													≥ {score} 分通过
												</option>
											))}
										</select>
									</Field>
								</div>
								<div style={{ display: "flex", gap: 26, marginBottom: 14 }}>
									<Switch checked={dimension.gate} onChange={(value) => update(index, { gate: value })} label="关键门槛（未达标则整体不通过）" />
									<Switch checked={dimension.requireReason} onChange={(value) => update(index, { requireReason: value })} label="评分理由必填" />
									<Switch checked={dimension.requireEvidence} onChange={(value) => update(index, { requireEvidence: value })} label="评分证据必填" />
								</div>
								<Field label="四级评分标准" required hint="每个分数档的明确含义会注入评分提示词，也是人工审核的打分依据。">
									<div className="scale-grid">
										{([4, 3, 2, 1] as const).map((level) => (
											<div key={level}>
												<span className="field-label">{level} 分</span>
												<textarea
													className="control"
													style={{ minHeight: 56 }}
													value={dimension.scale[level]}
													placeholder={`${level} 分的具体表现`}
													onChange={(event) => update(index, { scale: { ...dimension.scale, [level]: event.target.value } })}
												/>
											</div>
										))}
									</div>
								</Field>
							</div>
						) : null}
					</div>
				);
			})}
			{allIssues.length > 0 ? (
				<div className="alert warning">
					{allIssues.map((issue) => (
						<div key={issue}>{issue}</div>
					))}
				</div>
			) : null}
			<div className="form-actions">
				<button type="button" className="btn" onClick={onCancel}>
					取消
				</button>
				<button type="button" className="btn primary" disabled={!canSave || busy} onClick={() => void save()}>
					{busy ? "创建中…" : "创建评分器"}
				</button>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 规则评分器编辑器
// ---------------------------------------------------------------------------

function ruleSummary(ruleType: RuleType, config: RuleConfig): string {
	switch (ruleType) {
		case "forbidden_content":
			return `${config.terms?.length ?? 0} 个禁止词`;
		case "required_terms":
			return `${config.terms?.length ?? 0} 个必含词`;
		case "format_check":
			return config.pattern ? "正则格式" : "JSON 可解析";
		case "required_fields":
			return `${config.fields?.length ?? 0} 个必需字段`;
		case "tool_requirement": {
			const parts: string[] = [];
			if (config.terms?.length) parts.push(`${config.terms.length} 个期望调用${config.requireSequence ? "（有序）" : ""}`);
			if (config.maximumCalls !== undefined) parts.push(`≤ ${config.maximumCalls} 次`);
			if (config.minimumSuccessRate !== undefined) parts.push(`成功率 ≥ ${Math.round(config.minimumSuccessRate * 100)}%`);
			return parts.join(" · ") || "未配置";
		}
		case "latency":
			return `≤ ${config.maximumLatencyMs ?? 0} 毫秒`;
		case "token_budget":
			return `≤ ${config.maxTotalTokens ?? 0} tokens`;
		case "cost_budget":
			return `≤ $${config.maxCostUsd ?? 0}`;
	}
}

function RuleForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
	const [name, setName] = useState("");
	const [ruleType, setRuleType] = useState<RuleType>("forbidden_content");
	const [terms, setTerms] = useState("");
	const [fields, setFields] = useState("");
	const [pattern, setPattern] = useState("");
	const [maximumCalls, setMaximumCalls] = useState("");
	const [minimumSuccessRate, setMinimumSuccessRate] = useState("");
	const [requireSequence, setRequireSequence] = useState(false);
	const [maximumLatencyMs, setMaximumLatencyMs] = useState("");
	const [maxTotalTokens, setMaxTotalTokens] = useState("");
	const [maxCostUsd, setMaxCostUsd] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const split = (value: string) => value.split(/\n/).map((item) => item.trim()).filter(Boolean);
	const canSave = name.trim().length > 0;

	const save = async () => {
		setBusy(true);
		setError("");
		try {
			const config: RuleConfig = {};
			if (["forbidden_content", "required_terms", "tool_requirement"].includes(ruleType)) config.terms = split(terms);
			if (ruleType === "format_check" && pattern.trim()) config.pattern = pattern.trim();
			if (ruleType === "required_fields") config.fields = split(fields);
			if (ruleType === "tool_requirement") {
				if (maximumCalls) config.maximumCalls = Number(maximumCalls);
				if (minimumSuccessRate) config.minimumSuccessRate = Number(minimumSuccessRate) / 100;
				if (requireSequence) config.requireSequence = true;
			}
			if (ruleType === "latency") config.maximumLatencyMs = Number(maximumLatencyMs || 0);
			if (ruleType === "token_budget") config.maxTotalTokens = Number(maxTotalTokens || 0);
			if (ruleType === "cost_budget") config.maxCostUsd = Number(maxCostUsd || 0);
			await api("/api/evaluators/rule", "POST", { name: name.trim(), description: "", ruleType, config });
			onDone();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	return (
		<div>
			<PageHead title="新建规则评分器" description="规则只做硬性判断（禁止内容、格式、结构字段、工具调用、耗时、Token、成本），不做语义质量评分。" />
			{error ? <div className="alert">{error}</div> : null}
			<div className="card card-pad">
				<div className="form-grid">
					<Field label="规则名称" required>
						<input className="control" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：退款场景禁止承诺时效" />
					</Field>
					<Field label="规则类型" required>
						<select className="control" value={ruleType} onChange={(event) => setRuleType(event.target.value as RuleType)}>
							{Object.entries(RULE_TYPE_LABELS).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</Field>
				</div>
				{["forbidden_content", "required_terms"].includes(ruleType) ? (
					<Field label={ruleType === "forbidden_content" ? "禁止内容（每行一个）" : "必含内容（每行一个）"} required>
						<textarea className="control" value={terms} onChange={(event) => setTerms(event.target.value)} />
					</Field>
				) : null}
				{ruleType === "format_check" ? (
					<Field label="格式正则" hint="留空则检查回答是否为合法 JSON。">
						<input className="control" value={pattern} onChange={(event) => setPattern(event.target.value)} placeholder="例如：^【总结】" />
					</Field>
				) : null}
				{ruleType === "required_fields" ? (
					<Field label="必需字段（每行一个）" hint="回答需为 JSON 对象，并包含这些顶层字段。" required>
						<textarea className="control" value={fields} onChange={(event) => setFields(event.target.value)} placeholder={"orderId\nrefundStatus"} />
					</Field>
				) : null}
				{ruleType === "tool_requirement" ? (
					<>
						<Field label="期望的工具 / MCP / 子 Agent（每行一个）">
							<textarea className="control" value={terms} onChange={(event) => setTerms(event.target.value)} />
						</Field>
						<div className="form-grid">
							<Field label="最大调用次数" hint="留空不限制。">
								<input className="control" type="number" min={0} value={maximumCalls} onChange={(event) => setMaximumCalls(event.target.value)} />
							</Field>
							<Field label="最低成功率（%）" hint="按工具结束事件统计。">
								<input className="control" type="number" min={0} max={100} value={minimumSuccessRate} onChange={(event) => setMinimumSuccessRate(event.target.value)} />
							</Field>
						</div>
						<Switch checked={requireSequence} onChange={setRequireSequence} label="要求按填写顺序调用" />
					</>
				) : null}
				{ruleType === "latency" ? (
					<Field label="耗时上限（毫秒）" required>
						<input className="control" type="number" min={1} value={maximumLatencyMs} onChange={(event) => setMaximumLatencyMs(event.target.value)} />
					</Field>
				) : null}
				{ruleType === "token_budget" ? (
					<Field label="Token 预算（总 tokens）" required>
						<input className="control" type="number" min={1} value={maxTotalTokens} onChange={(event) => setMaxTotalTokens(event.target.value)} />
					</Field>
				) : null}
				{ruleType === "cost_budget" ? (
					<Field label="成本预算（美元）" required>
						<input className="control" type="number" min={0} step={0.01} value={maxCostUsd} onChange={(event) => setMaxCostUsd(event.target.value)} />
					</Field>
				) : null}
				<div className="form-actions">
					<button type="button" className="btn" onClick={onCancel}>
						取消
					</button>
					<button type="button" className="btn primary" disabled={!canSave || busy} onClick={() => void save()}>
						{busy ? "创建中…" : "创建规则"}
					</button>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 列表页 + 详情
// ---------------------------------------------------------------------------

function QualityDetail({ evaluator, onBack }: { evaluator: QualityEvaluator; onBack: () => void }) {
	return (
		<div>
			<div className="detail-head">
				<div>
					<div className="breadcrumb" onClick={onBack}>← 评分器列表</div>
					<h1 style={{ fontSize: 22 }}>{evaluator.name}</h1>
					<p className="desc muted" style={{ marginTop: 4 }}>{evaluator.description || "结果质量评分器"} · v{evaluator.version} · 创建于 {formatDate(evaluator.createdAt)}</p>
				</div>
			</div>
			<div className="card card-pad" style={{ marginBottom: 18 }}>
				<div className="section-head"><h2>评分执行配置（每次评分固化到结果）</h2></div>
				<div className="summary-row"><span>评分 Agent</span><span>{evaluator.judge.target.agentId}</span></div>
				<div className="summary-row"><span>Provider / 模型</span><span>{evaluator.judge.provider} / {evaluator.judge.modelId}</span></div>
				<div className="summary-row">
					<span>提示词版本</span>
					<span>
						{evaluator.judge.promptVersion}
						<span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
							（评分提示词 = 平台模板自动渲染维度与四级标准 + 附加指令；该版本标识评分口径，每次评分固化到结果，用于追溯「这批分是哪个口径打的」）
						</span>
					</span>
				</div>
				{evaluator.judge.customInstructions ? (
					<div className="summary-row"><span>附加评分要求</span><span className="pre-wrap">{evaluator.judge.customInstructions}</span></div>
				) : null}
			</div>
			<div className="section-head"><h2>评分维度（{evaluator.dimensions.length}）</h2></div>
			{evaluator.dimensions.map((dimension, index) => (
				<div key={dimension.id} className="dim-card">
					<div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
						<span className="score-badge">{index + 1}</span>
						<strong>{dimension.name}</strong>
						<span className="muted" style={{ fontSize: 12 }}>{dimension.description}</span>
						<span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
							<span className="pill info">{METHOD_LABELS[dimension.method]}</span>
							<span className="pill">{TARGET_LABELS[dimension.target]}</span>
							<span className="pill">权重 {dimension.weight}%</span>
							<span className="pill">通过 ≥ {dimension.passScore}</span>
							{dimension.gate ? <span className="pill danger">关键门槛</span> : null}
							{dimension.requireReason ? <span className="pill">理由必填</span> : null}
							{dimension.requireEvidence ? <span className="pill">证据必填</span> : null}
						</span>
					</div>
					<div className="scale-grid" style={{ padding: "12px 16px" }}>
						{([4, 3, 2, 1] as const).map((level) => (
							<div key={level} style={{ display: "flex", gap: 8 }}>
								<span className={`score-badge s${level}`}>{level}</span>
								<span style={{ fontSize: 13 }}>{dimension.scale[level]}</span>
							</div>
						))}
					</div>
				</div>
			))}
		</div>
	);
}

function RuleDetail({ evaluator, onBack }: { evaluator: RuleEvaluator; onBack: () => void }) {
	return (
		<div>
			<div className="detail-head">
				<div>
					<div className="breadcrumb" onClick={onBack}>← 评分器列表</div>
					<h1 style={{ fontSize: 22 }}>{evaluator.name}</h1>
					<p className="desc muted" style={{ marginTop: 4 }}>规则评分器 · {RULE_TYPE_LABELS[evaluator.ruleType]} · 创建于 {formatDate(evaluator.createdAt)}</p>
				</div>
			</div>
			<div className="card card-pad">
				<div className="section-head"><h2>判定配置</h2></div>
				<div className="summary-row"><span>规则类型</span><span>{RULE_TYPE_LABELS[evaluator.ruleType]}</span></div>
				<div className="summary-row"><span>判定内容</span><span>{ruleSummary(evaluator.ruleType, evaluator.config)}</span></div>
				{evaluator.config.terms?.length ? (
					<div className="summary-row"><span>词条</span><span>{evaluator.config.terms.map((term) => <span key={term} className="tag">{term}</span>)}</span></div>
				) : null}
				{evaluator.config.fields?.length ? (
					<div className="summary-row"><span>必需字段</span><span>{evaluator.config.fields.map((field) => <span key={field} className="tag">{field}</span>)}</span></div>
				) : null}
				{evaluator.config.pattern ? <div className="summary-row"><span>格式正则</span><span className="mono">{evaluator.config.pattern}</span></div> : null}
				<details style={{ marginTop: 10 }}>
					<summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600 }}>原始配置</summary>
					<pre style={{ marginTop: 8, background: "var(--surface-2)", padding: 12, borderRadius: 7, fontSize: 12 }}>{JSON.stringify(evaluator.config, null, 2)}</pre>
				</details>
			</div>
		</div>
	);
}

export function EvaluatorsPage({ db, agents, refresh }: PageProps) {
	const [form, setForm] = useState<"none" | "quality" | "rule">("none");
	const [detailId, setDetailId] = useState("");
	const quality = db.evaluators.filter((evaluator): evaluator is QualityEvaluator => evaluator.kind === "quality");
	const rules = db.evaluators.filter((evaluator): evaluator is RuleEvaluator => evaluator.kind === "rule");

	if (form === "quality")
		return <QualityForm agents={agents} onDone={() => { setForm("none"); void refresh(); }} onCancel={() => setForm("none")} />;
	if (form === "rule") return <RuleForm onDone={() => { setForm("none"); void refresh(); }} onCancel={() => setForm("none")} />;
	if (detailId) {
		const evaluator = db.evaluators.find((entry) => entry.id === detailId);
		if (evaluator?.kind === "quality") return <QualityDetail evaluator={evaluator} onBack={() => setDetailId("")} />;
		if (evaluator?.kind === "rule") return <RuleDetail evaluator={evaluator} onBack={() => setDetailId("")} />;
	}

	return (
		<div>
			<PageHead
				title="评分器"
				description="结果质量评分器定义多维度四级评分；规则评分器只做硬性判断。评测标准把两者组合成评分表。"
				actions={
					<>
						<button type="button" className="btn" onClick={() => setForm("rule")}>新建规则评分器</button>
						<button type="button" className="btn primary" onClick={() => setForm("quality")}>新建结果质量评分器</button>
					</>
				}
			/>
			<section>
				<div className="section-head"><h2>结果质量评分器（{quality.length}）</h2></div>
				{quality.length === 0 ? (
					<Empty
						title="还没有结果质量评分器"
						description="结果质量是主要评测对象。创建包含准确性、完整性等维度的评分器，每个维度配 1-4 分标准。"
						action={<button type="button" className="btn primary" onClick={() => setForm("quality")}>新建结果质量评分器</button>}
					/>
				) : (
					<div className="table-wrap">
						<table>
							<thead>
								<tr>
									<th>评分器</th>
									<th>维度数</th>
									<th>评分 Agent</th>
									<th>提示词版本</th>
									<th>创建时间</th>
									<th style={{ width: 90 }}>操作</th>
								</tr>
							</thead>
							<tbody>
								{quality.slice().reverse().map((evaluator) => (
									<tr key={evaluator.id} className="clickable" onClick={() => setDetailId(evaluator.id)}>
										<td>
											<div className="cell-main">{evaluator.name}</div>
											{evaluator.description ? <div className="cell-sub">{evaluator.description}</div> : null}
										</td>
										<td>{evaluator.dimensions.length}</td>
										<td className="nowrap">{evaluator.judge.target.agentId} · {evaluator.judge.provider}/{evaluator.judge.modelId}</td>
										<td>{evaluator.judge.promptVersion}</td>
										<td className="nowrap">{formatDate(evaluator.createdAt)}</td>
										<td>
											<button type="button" className="btn sm" onClick={(event) => { event.stopPropagation(); setDetailId(evaluator.id); }}>查看详情</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
			<section className="section">
				<div className="section-head"><h2>规则评分器（{rules.length}）</h2></div>
				{rules.length === 0 ? (
					<Empty
						title="还没有规则评分器"
						description="规则用于硬性判断：禁止内容、格式检查、必需字段、工具调用要求、耗时 / Token / 成本预算。"
						action={<button type="button" className="btn" onClick={() => setForm("rule")}>新建规则评分器</button>}
					/>
				) : (
					<div className="table-wrap">
						<table>
							<thead>
								<tr>
									<th>规则</th>
									<th>类型</th>
									<th>判定内容</th>
									<th>创建时间</th>
									<th style={{ width: 90 }}>操作</th>
								</tr>
							</thead>
							<tbody>
								{rules.slice().reverse().map((evaluator) => (
									<tr key={evaluator.id} className="clickable" onClick={() => setDetailId(evaluator.id)}>
										<td className="cell-main">{evaluator.name}</td>
										<td>{RULE_TYPE_LABELS[evaluator.ruleType]}</td>
										<td className="muted">{ruleSummary(evaluator.ruleType, evaluator.config)}</td>
										<td className="nowrap">{formatDate(evaluator.createdAt)}</td>
										<td>
											<button type="button" className="btn sm" onClick={(event) => { event.stopPropagation(); setDetailId(evaluator.id); }}>查看详情</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
		</div>
	);
}
