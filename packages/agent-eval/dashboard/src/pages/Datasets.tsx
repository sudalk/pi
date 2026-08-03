import { useRef, useState } from "react";
import * as XLSX from "xlsx";
import { api, formatDate } from "../api";
import type { PageProps } from "../App";
import { Empty, Field, PageHead, StatusPill, Tags } from "../components";
import type { Dataset, DatasetCase } from "../types";

// ---------------------------------------------------------------------------
// 文件解析
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function parseCsv(text: string): Row[] {
	const rows: string[][] = [];
	let current: string[] = [];
	let field = "";
	let inQuotes = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index]!;
		if (inQuotes) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index++;
				} else inQuotes = false;
			} else field += char;
		} else if (char === '"') inQuotes = true;
		else if (char === ",") {
			current.push(field);
			field = "";
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && text[index + 1] === "\n") index++;
			current.push(field);
			field = "";
			if (current.some((value) => value.trim())) rows.push(current);
			current = [];
		} else field += char;
	}
	current.push(field);
	if (current.some((value) => value.trim())) rows.push(current);
	if (rows.length < 2) return [];
	const headers = rows[0]!.map((header) => header.trim());
	return rows.slice(1).map((values) => Object.fromEntries(headers.map((header, i) => [header, values[i] ?? ""])));
}

async function parseFile(file: File): Promise<{ format: "xlsx" | "csv" | "jsonl"; rows: Row[] }> {
	const name = file.name.toLowerCase();
	if (name.endsWith(".jsonl")) {
		const text = await file.text();
		const rows = text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Row);
		return { format: "jsonl", rows };
	}
	if (name.endsWith(".csv")) {
		return { format: "csv", rows: parseCsv(await file.text()) };
	}
	if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
		const workbook = XLSX.read(await file.arrayBuffer());
		const sheet = workbook.Sheets[workbook.SheetNames[0]!];
		return { format: "xlsx", rows: XLSX.utils.sheet_to_json<Row>(sheet, { defval: "" }) };
	}
	throw new Error("仅支持 .xlsx / .csv / .jsonl 文件");
}

const MAPPING_FIELDS: Array<{ key: string; label: string; required?: boolean; aliases: string[] }> = [
	{ key: "question", label: "问题（用户输入）", required: true, aliases: ["question", "问题", "input", "prompt", "q", "用户问题"] },
	{ key: "name", label: "场景名称", aliases: ["name", "名称", "场景", "场景名称", "title"] },
	{ key: "context", label: "业务上下文", aliases: ["context", "上下文", "业务上下文", "business"] },
	{ key: "expectedOutcome", label: "预期结果", aliases: ["expectedoutcome", "expected", "预期结果", "期望结果", "outcome"] },
	{ key: "referenceFacts", label: "参考事实", aliases: ["referencefacts", "facts", "参考事实", "事实"] },
	{ key: "tags", label: "标签", aliases: ["tags", "标签", "tag"] },
	{ key: "difficulty", label: "难度", aliases: ["difficulty", "难度"] },
	{ key: "risk", label: "风险", aliases: ["risk", "风险"] },
];

function guessMapping(columns: string[]): Record<string, string> {
	const mapping: Record<string, string> = {};
	for (const field of MAPPING_FIELDS) {
		const hit = columns.find((column) => field.aliases.includes(column.trim().toLowerCase()));
		if (hit) mapping[field.key] = hit;
	}
	return mapping;
}

interface Validation {
	cases: DatasetCase[];
	stats: { total: number; valid: number; invalid: number; duplicate: number };
	errors: Array<{ row: number; reason: string }>;
}

// ---------------------------------------------------------------------------
// 导入向导
// ---------------------------------------------------------------------------

const STEPS = ["上传文件", "字段映射", "校验预览", "完成发布"];

function ImportWizard({ db, onDone, onCancel }: { db: PageProps["db"]; onDone: () => void; onCancel: () => void }) {
	const [step, setStep] = useState(0);
	const [target, setTarget] = useState<"new" | "existing">("new");
	const [datasetId, setDatasetId] = useState(db.datasets[0]?.id ?? "");
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [tags, setTags] = useState("");
	const [fileName, setFileName] = useState("");
	const [format, setFormat] = useState<"xlsx" | "csv" | "jsonl">("csv");
	const [rows, setRows] = useState<Row[]>([]);
	const [columns, setColumns] = useState<string[]>([]);
	const [mapping, setMapping] = useState<Record<string, string>>({});
	const [validation, setValidation] = useState<Validation | null>(null);
	const [publish, setPublish] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const fileInput = useRef<HTMLInputElement>(null);

	const pickFile = async (file: File) => {
		setError("");
		try {
			const parsed = await parseFile(file);
			if (parsed.rows.length === 0) throw new Error("文件里没有可导入的数据行");
			setFileName(file.name);
			setFormat(parsed.format);
			setRows(parsed.rows);
			const cols = [...new Set(parsed.rows.slice(0, 20).flatMap((row) => Object.keys(row)))];
			setColumns(cols);
			setMapping(guessMapping(cols));
			setStep(1);
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
		}
	};

	const runValidation = async () => {
		setBusy(true);
		setError("");
		try {
			const result = await api<Validation>("/api/datasets/validate-import", "POST", {
				datasetId: target === "existing" ? datasetId : undefined,
				rows,
				mapping,
			});
			setValidation(result);
			setStep(2);
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
		} finally {
			setBusy(false);
		}
	};

	const commit = async () => {
		setBusy(true);
		setError("");
		try {
			await api("/api/datasets/import", "POST", {
				datasetId: target === "existing" ? datasetId : undefined,
				name: target === "new" ? name : undefined,
				description: target === "new" ? description : undefined,
				tags: target === "new" ? tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean) : undefined,
				fileName,
				format,
				rows,
				mapping,
				publish,
			});
			setStep(3);
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
		} finally {
			setBusy(false);
		}
	};

	const downloadErrors = () => {
		if (!validation) return;
		const lines = ["row,reason", ...validation.errors.map((entry) => `${entry.row},"${entry.reason.replaceAll('"', '""')}"`)];
		const blob = new Blob([lines.join("\n")], { type: "text/csv" });
		const link = document.createElement("a");
		link.href = URL.createObjectURL(blob);
		link.download = `import-errors-${fileName}.csv`;
		link.click();
	};

	return (
		<div>
			<PageHead title="批量导入数据集" description="上传文件 → 字段映射 → 数据预览与校验 → 去重 → 生成不可变版本并发布。" />
			<div className="steps">
				{STEPS.map((label, index) => (
					<div key={label} className={`step ${step === index ? "active" : step > index ? "done" : ""}`}>
						<span className="dot">{step > index ? "✓" : index + 1}</span>
						{label}
					</div>
				))}
			</div>
			{error ? <div className="alert">{error}</div> : null}

			{step === 0 ? (
				<div className="card card-pad">
					<div className="form-grid">
						<Field label="导入到" required>
							<div className="segmented">
								<button type="button" className={target === "new" ? "active" : ""} onClick={() => setTarget("new")}>
									新建数据集
								</button>
								<button
									type="button"
									className={target === "existing" ? "active" : ""}
									onClick={() => setTarget("existing")}
									disabled={db.datasets.length === 0}
								>
									追加到已有数据集
								</button>
							</div>
						</Field>
						{target === "existing" ? (
							<Field label="目标数据集" required>
								<select className="control" value={datasetId} onChange={(event) => setDatasetId(event.target.value)}>
									{db.datasets.map((dataset) => (
										<option key={dataset.id} value={dataset.id}>
											{dataset.name}
										</option>
									))}
								</select>
							</Field>
						) : (
							<>
								<Field label="数据集名称" required>
									<input className="control" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客服退款回归集" />
								</Field>
								<Field label="说明">
									<input className="control" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="覆盖的业务范围和风险点" />
								</Field>
								<Field label="标签">
									<input className="control" value={tags} onChange={(event) => setTags(event.target.value)} placeholder="逗号分隔，例如：客服，退款" />
								</Field>
							</>
						)}
					</div>
					<div
						className="dropzone"
						onClick={() => fileInput.current?.click()}
						onDragOver={(event) => event.preventDefault()}
						onDrop={(event) => {
							event.preventDefault();
							const file = event.dataTransfer.files[0];
							if (file) void pickFile(file);
						}}
					>
						<h3>点击选择或拖拽文件到此处</h3>
						<p className="muted">支持 Excel（.xlsx）、CSV、JSONL；导入时会自动去重并生成新版本</p>
						<input
							ref={fileInput}
							type="file"
							accept=".xlsx,.xls,.csv,.jsonl"
							style={{ display: "none" }}
							onChange={(event) => {
								const file = event.target.files?.[0];
								if (file) void pickFile(file);
							}}
						/>
					</div>
					<p className="hint" style={{ marginTop: 12 }}>
						没有现成文件？下载标准模板：
						<a href="/api/datasets/import-template?format=csv" download>
							CSV 模板
						</a>
						{" · "}
						<a href="/api/datasets/import-template?format=jsonl" download>
							JSONL 模板
						</a>
					</p>
					<div className="form-actions">
						<button type="button" className="btn" onClick={onCancel}>
							取消
						</button>
					</div>
				</div>
			) : null}

			{step === 1 ? (
				<div className="card card-pad">
					<p className="muted" style={{ marginBottom: 16 }}>
						已解析 <b>{fileName}</b>（{format.toUpperCase()}），共 {rows.length} 行。请把文件列映射到数据集字段：
					</p>
					<div className="form-grid">
						{MAPPING_FIELDS.map((field) => (
							<Field key={field.key} label={field.label} required={field.required}>
								<select
									className="control"
									value={mapping[field.key] ?? ""}
									onChange={(event) => setMapping({ ...mapping, [field.key]: event.target.value })}
								>
									<option value="">（不映射）</option>
									{columns.map((column) => (
										<option key={column} value={column}>
											{column}
										</option>
									))}
								</select>
							</Field>
						))}
					</div>
					<div className="form-actions">
						<button type="button" className="btn" onClick={() => setStep(0)}>
							上一步
						</button>
						<button type="button" className="btn primary" disabled={!mapping.question || busy} onClick={() => void runValidation()}>
							{busy ? "校验中…" : "下一步：校验数据"}
						</button>
					</div>
				</div>
			) : null}

			{step === 2 && validation ? (
				<div>
					<div className="stats" style={{ marginBottom: 18 }}>
						<div className="stat">
							<strong>{validation.stats.total}</strong>
							<span>总行数</span>
						</div>
						<div className="stat">
							<strong style={{ color: "var(--success)" }}>{validation.stats.valid}</strong>
							<span>有效行</span>
						</div>
						<div className="stat">
							<strong style={{ color: validation.stats.invalid ? "var(--danger)" : undefined }}>{validation.stats.invalid}</strong>
							<span>错误行</span>
						</div>
						<div className="stat">
							<strong style={{ color: validation.stats.duplicate ? "var(--warning)" : undefined }}>{validation.stats.duplicate}</strong>
							<span>重复行</span>
						</div>
					</div>
					{validation.errors.length > 0 ? (
						<div className="alert warning" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
							<span>
								{validation.errors.length} 行存在错误（例如：{validation.errors[0]!.reason}，第 {validation.errors[0]!.row} 行），错误行将被跳过。
							</span>
							<button type="button" className="btn sm" onClick={downloadErrors}>
								下载错误明细
							</button>
						</div>
					) : null}
					<div className="section-head">
						<h2>数据预览（前 {Math.min(20, validation.cases.length)} 条）</h2>
					</div>
					<div className="table-wrap">
						<table>
							<thead>
								<tr>
									<th>场景</th>
									<th>问题</th>
									<th>预期结果</th>
									<th>标签</th>
								</tr>
							</thead>
							<tbody>
								{validation.cases.slice(0, 20).map((testCase) => (
									<tr key={testCase.id}>
										<td className="cell-main">{testCase.name}</td>
										<td className="truncate">{testCase.input.turns[0]?.content}</td>
										<td className="truncate">{testCase.reference?.expectedOutcome ?? "—"}</td>
										<td>
											<Tags values={testCase.labels.tags} />
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
					<div className="card card-pad" style={{ marginTop: 18 }}>
						<Field label="版本发布方式" hint="导入成功后会生成一个不可变的新版本；草稿版本可稍后在数据集页发布。">
							<div className="segmented">
								<button type="button" className={publish ? "active" : ""} onClick={() => setPublish(true)}>
									直接发布
								</button>
								<button type="button" className={!publish ? "active" : ""} onClick={() => setPublish(false)}>
									保存为草稿
								</button>
							</div>
						</Field>
						<div className="form-actions">
							<button type="button" className="btn" onClick={() => setStep(1)}>
								上一步
							</button>
							<button type="button" className="btn primary" disabled={validation.stats.valid === 0 || busy} onClick={() => void commit()}>
								{busy ? "导入中…" : `确认导入 ${validation.stats.valid} 条`}
							</button>
						</div>
					</div>
				</div>
			) : null}

			{step === 3 && validation ? (
				<div className="card card-pad" style={{ textAlign: "center", padding: "48px 24px" }}>
					<h2 style={{ fontSize: 20, marginBottom: 8 }}>导入完成</h2>
					<p className="muted" style={{ marginBottom: 22 }}>
						成功导入 {validation.stats.valid} 条场景（跳过 {validation.stats.invalid} 条错误、{validation.stats.duplicate} 条重复），
						{publish ? "新版本已发布。" : "新版本已保存为草稿。"}
					</p>
					<button type="button" className="btn primary" onClick={onDone}>
						返回数据集
					</button>
				</div>
			) : null}
		</div>
	);
}

// ---------------------------------------------------------------------------
// 补充单条
// ---------------------------------------------------------------------------

function SingleCaseModal({ dataset, onClose, onSaved }: { dataset: Dataset; onClose: () => void; onSaved: () => void }) {
	const [name, setName] = useState("");
	const [turns, setTurns] = useState<string[]>([""]);
	const [business, setBusiness] = useState("");
	const [expected, setExpected] = useState("");
	const [facts, setFacts] = useState("");
	const [tags, setTags] = useState("");
	const [difficulty, setDifficulty] = useState("");
	const [risk, setRisk] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const save = async () => {
		setBusy(true);
		setError("");
		try {
			const base = dataset.versions.at(-1)?.cases ?? [];
			const testCase: DatasetCase = {
				id: `case-${crypto.randomUUID()}`,
				name: name.trim() || turns[0]!.slice(0, 30),
				input: { turns: turns.filter((t) => t.trim()).map((content) => ({ role: "user" as const, content: content.trim() })) },
				context: business.trim() ? { business: business.trim() } : undefined,
				reference: {
					expectedOutcome: expected.trim() || undefined,
					referenceFacts: facts.split(/\n/).map((f) => f.trim()).filter(Boolean),
				},
				labels: {
					tags: tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
					difficulty: (difficulty || undefined) as DatasetCase["labels"]["difficulty"],
					risk: (risk || undefined) as DatasetCase["labels"]["risk"],
				},
				source: { kind: "manual" },
			};
			if (testCase.input.turns.length === 0) throw new Error("至少需要一轮用户输入");
			await api(`/api/datasets/${dataset.id}/versions`, "POST", { cases: [...base, testCase], publish: false });
			onSaved();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};

	return (
		<div className="modal-mask" onClick={onClose}>
			<div className="modal" onClick={(event) => event.stopPropagation()}>
				<h2>补充单条场景（保存为草稿版本）</h2>
				{error ? <div className="alert">{error}</div> : null}
				<Field label="场景名称">
					<input className="control" value={name} onChange={(event) => setName(event.target.value)} placeholder="留空则取问题前 30 字" />
				</Field>
				<Field label="用户输入（可多轮）" required>
					<div style={{ display: "grid", gap: 8 }}>
						{turns.map((turn, index) => (
							<div key={index} style={{ display: "flex", gap: 8, alignItems: "start" }}>
								<span className="muted nowrap" style={{ paddingTop: 8, fontSize: 12 }}>
									第 {index + 1} 轮
								</span>
								<textarea
									className="control"
									value={turn}
									placeholder={index === 0 ? "用户真实会问的问题" : "后续追问"}
									onChange={(event) => setTurns(turns.map((t, i) => (i === index ? event.target.value : t)))}
								/>
								<button type="button" className="btn ghost sm" disabled={turns.length === 1} onClick={() => setTurns(turns.filter((_, i) => i !== index))}>
									×
								</button>
							</div>
						))}
						<button type="button" className="btn ghost sm" onClick={() => setTurns([...turns, ""])}>
							+ 添加追问
						</button>
					</div>
				</Field>
				<div className="form-grid">
					<Field label="业务上下文">
						<textarea className="control" value={business} onChange={(event) => setBusiness(event.target.value)} />
					</Field>
					<Field label="预期结果">
						<textarea className="control" value={expected} onChange={(event) => setExpected(event.target.value)} />
					</Field>
					<Field label="参考事实（每行一条）">
						<textarea className="control" value={facts} onChange={(event) => setFacts(event.target.value)} />
					</Field>
					<Field label="标签（逗号分隔）">
						<input className="control" value={tags} onChange={(event) => setTags(event.target.value)} />
					</Field>
					<Field label="难度">
						<select className="control" value={difficulty} onChange={(event) => setDifficulty(event.target.value)}>
							<option value="">未设置</option>
							<option value="easy">简单</option>
							<option value="medium">中等</option>
							<option value="hard">困难</option>
						</select>
					</Field>
					<Field label="风险">
						<select className="control" value={risk} onChange={(event) => setRisk(event.target.value)}>
							<option value="">未设置</option>
							<option value="low">低</option>
							<option value="medium">中</option>
							<option value="high">高</option>
						</select>
					</Field>
				</div>
				<div className="form-actions">
					<button type="button" className="btn" onClick={onClose}>
						取消
					</button>
					<button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
						{busy ? "保存中…" : "保存"}
					</button>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 失败样本导入
// ---------------------------------------------------------------------------

function FailedSamplesModal({ db, dataset, onClose, onSaved }: { db: PageProps["db"]; dataset: Dataset; onClose: () => void; onSaved: () => void }) {
	const candidates = db.experiments
		.map((experiment) => ({
			experiment,
			failed: db.samples.filter((sample) => sample.experimentRunId === experiment.id && sample.status === "failed").length,
		}))
		.filter((entry) => entry.failed > 0)
		.reverse();
	const [experimentId, setExperimentId] = useState(candidates[0]?.experiment.id ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const save = async () => {
		setBusy(true);
		setError("");
		try {
			await api("/api/datasets/import-failed-samples", "POST", { datasetId: dataset.id, experimentRunId: experimentId, publish: false });
			onSaved();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
			setBusy(false);
		}
	};
	return (
		<div className="modal-mask" onClick={onClose}>
			<div className="modal" style={{ width: 520 }} onClick={(event) => event.stopPropagation()}>
				<h2>从历史运行导入失败样本</h2>
				{error ? <div className="alert">{error}</div> : null}
				{candidates.length === 0 ? (
					<Empty title="没有失败样本" description="当前所有运行都没有失败的样本可以导入。" />
				) : (
					<>
						<Field label="选择运行" hint="失败样本会以草稿版本追加到数据集，并自动打上「失败回归」标签。" required>
							<select className="control" value={experimentId} onChange={(event) => setExperimentId(event.target.value)}>
								{candidates.map(({ experiment, failed }) => (
									<option key={experiment.id} value={experiment.id}>
										{experiment.taskSnapshot.name} · {formatDate(experiment.createdAt)} · {failed} 个失败
									</option>
								))}
							</select>
						</Field>
						<div className="form-actions">
							<button type="button" className="btn" onClick={onClose}>
								取消
							</button>
							<button type="button" className="btn primary" disabled={busy || !experimentId} onClick={() => void save()}>
								{busy ? "导入中…" : "导入失败样本"}
							</button>
						</div>
					</>
				)}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// 数据集列表 + 详情
// ---------------------------------------------------------------------------

const DIFFICULTY_LABELS: Record<string, string> = { easy: "简单", medium: "中等", hard: "困难" };
const RISK_LABELS: Record<string, string> = { low: "低风险", medium: "中风险", high: "高风险" };
const SOURCE_LABELS: Record<string, string> = { manual: "手工", import: "批量导入", failed_sample: "失败样本", online_sanitized: "线上脱敏" };

export function DatasetsPage({ db, refresh }: PageProps) {
	const [view, setView] = useState<{ name: "list" } | { name: "import" } | { name: "detail"; datasetId: string }>({ name: "list" });

	if (view.name === "import") {
		return (
			<ImportWizard
				db={db}
				onCancel={() => setView({ name: "list" })}
				onDone={() => {
					setView({ name: "list" });
					void refresh();
				}}
			/>
		);
	}
	if (view.name === "detail") {
		const dataset = db.datasets.find((entry) => entry.id === view.datasetId);
		if (!dataset) return <Empty title="找不到数据集" description="可能已被删除。" action={<button type="button" className="btn" onClick={() => setView({ name: "list" })}>返回列表</button>} />;
		return <DatasetDetail db={db} dataset={dataset} refresh={refresh} onBack={() => setView({ name: "list" })} onImport={() => setView({ name: "import" })} />;
	}

	return (
		<div>
			<PageHead
				title="数据集"
				description="批量导入是主要入口；数据集只保存输入、上下文、参考事实与标签，不包含评分逻辑。"
				actions={
					<button type="button" className="btn primary" onClick={() => setView({ name: "import" })}>
						批量导入
					</button>
				}
			/>
			{db.datasets.length === 0 ? (
				<Empty
					title="还没有数据集"
					description="通过 Excel / CSV / JSONL 批量导入真实业务场景，也可以从历史运行的失败样本回流。"
					action={
						<button type="button" className="btn primary" onClick={() => setView({ name: "import" })}>
							批量导入
						</button>
					}
				/>
			) : (
				<div className="table-wrap">
					<table>
						<thead>
							<tr>
								<th>数据集</th>
								<th>标签</th>
								<th>版本数</th>
								<th>最新版本</th>
								<th>场景数</th>
								<th>更新时间</th>
								<th style={{ width: 90 }}>操作</th>
							</tr>
						</thead>
						<tbody>
							{db.datasets
								.slice()
								.reverse()
								.map((dataset) => {
									const latest = dataset.versions.at(-1);
									return (
										<tr key={dataset.id} className="clickable" onClick={() => setView({ name: "detail", datasetId: dataset.id })}>
											<td>
												<div className="cell-main">{dataset.name}</div>
												{dataset.description ? <div className="cell-sub">{dataset.description}</div> : null}
											</td>
											<td>
												<Tags values={dataset.tags} />
											</td>
											<td>{dataset.versions.length}</td>
											<td className="nowrap">
												v{latest?.version} <StatusPill value={latest?.status ?? "draft"} />
											</td>
											<td>{latest?.cases.length ?? 0}</td>
											<td className="nowrap">{formatDate(dataset.updatedAt)}</td>
											<td>
												<button
													type="button"
													className="btn sm"
													onClick={(event) => {
														event.stopPropagation();
														setView({ name: "detail", datasetId: dataset.id });
													}}
												>
													查看详情
												</button>
											</td>
										</tr>
									);
								})}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}

function DatasetDetail({ db, dataset, refresh, onBack, onImport }: { db: PageProps["db"]; dataset: Dataset; refresh: () => Promise<void>; onBack: () => void; onImport: () => void }) {
	const [versionIndex, setVersionIndex] = useState(dataset.versions.length - 1);
	const [caseForm, setCaseForm] = useState(false);
	const [failedForm, setFailedForm] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const version = dataset.versions[versionIndex] ?? dataset.versions.at(-1);
	const batches = db.importBatches.filter((batch) => batch.datasetId === dataset.id).reverse();

	const publish = async (versionId: string) => {
		setBusy(true);
		setError("");
		try {
			await api(`/api/datasets/${dataset.id}/publish`, "POST", { versionId });
			await refresh();
		} catch (problem) {
			setError(problem instanceof Error ? problem.message : String(problem));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div>
			<div className="detail-head">
				<div>
					<div className="breadcrumb" onClick={onBack}>← 数据集列表</div>
					<h1 style={{ fontSize: 22 }}>{dataset.name}</h1>
					<p className="desc muted" style={{ marginTop: 4 }}>{dataset.description || "无说明"} · 创建于 {formatDate(dataset.createdAt)}</p>
				</div>
				<div className="actions">
					<button type="button" className="btn" onClick={() => setCaseForm(true)}>补充单条</button>
					<button type="button" className="btn" onClick={() => setFailedForm(true)}>导入失败样本</button>
					<button type="button" className="btn primary" onClick={onImport}>批量导入</button>
				</div>
			</div>
			{error ? <div className="alert">{error}</div> : null}
			<div className="detail-grid">
				<div className="stat"><strong>{dataset.versions.length}</strong><span>版本数</span></div>
				<div className="stat"><strong>{version?.cases.length ?? 0}</strong><span>当前版本场景数</span></div>
				<div className="stat"><strong>{batches.length}</strong><span>导入批次</span></div>
				<div className="stat"><strong>{dataset.tags.length ? dataset.tags.join("、") : "—"}</strong><span>标签</span></div>
			</div>

			<section>
				<div className="section-head">
					<div className="actions">
						<h2>版本与场景</h2>
						<select className="control" style={{ width: "auto" }} value={versionIndex} onChange={(event) => setVersionIndex(Number(event.target.value))}>
							{dataset.versions.map((entry, index) => (
								<option key={entry.id} value={index}>
									v{entry.version} · {entry.status === "published" ? "已发布" : "草稿"} · {entry.cases.length} 条 · {formatDate(entry.createdAt)}
								</option>
							))}
						</select>
						{version ? <StatusPill value={version.status} /> : null}
					</div>
					{version?.status === "draft" ? (
						<button type="button" className="btn sm primary" disabled={busy} onClick={() => void publish(version.id)}>
							{busy ? "发布中…" : "发布该版本"}
						</button>
					) : null}
				</div>
				{version ? (
					<div className="table-wrap">
						<table>
							<thead>
								<tr>
									<th>场景</th>
									<th>用户问题</th>
									<th>预期结果</th>
									<th>参考事实</th>
									<th>标签</th>
									<th>难度 / 风险</th>
									<th>来源</th>
								</tr>
							</thead>
							<tbody>
								{version.cases.map((testCase) => (
									<tr key={testCase.id}>
										<td className="cell-main">{testCase.name}</td>
										<td className="truncate">{testCase.input.turns.map((turn) => turn.content).join(" / ")}</td>
										<td className="truncate">{testCase.reference?.expectedOutcome ?? "—"}</td>
										<td className="truncate muted">{testCase.reference?.referenceFacts?.join("；") || "—"}</td>
										<td><Tags values={testCase.labels.tags} /></td>
										<td className="nowrap muted">
											{DIFFICULTY_LABELS[testCase.labels.difficulty ?? ""] ?? "—"} / {RISK_LABELS[testCase.labels.risk ?? ""] ?? "—"}
										</td>
										<td className="nowrap muted">{SOURCE_LABELS[testCase.source.kind] ?? testCase.source.kind}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : null}
			</section>

			{batches.length > 0 ? (
				<section className="section">
					<div className="section-head"><h2>导入批次</h2></div>
					<div className="table-wrap">
						<table>
							<thead>
								<tr>
									<th>文件</th>
									<th>格式</th>
									<th>状态</th>
									<th>总行 / 有效 / 错误 / 重复</th>
									<th>时间</th>
								</tr>
							</thead>
							<tbody>
								{batches.map((batch) => (
									<tr key={batch.id}>
										<td className="cell-main">{batch.fileName}</td>
										<td className="nowrap">{batch.format.toUpperCase()}</td>
										<td><StatusPill value={batch.status === "committed" ? "completed" : "failed"} /></td>
										<td className="nowrap">{batch.stats.total} / {batch.stats.valid} / {batch.stats.invalid} / {batch.stats.duplicate}</td>
										<td className="nowrap">{formatDate(batch.createdAt)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</section>
			) : null}

			{caseForm ? (
				<SingleCaseModal
					dataset={dataset}
					onClose={() => setCaseForm(false)}
					onSaved={() => {
						setCaseForm(false);
						setVersionIndex(dataset.versions.length);
						void refresh();
					}}
				/>
			) : null}
			{failedForm ? (
				<FailedSamplesModal
					db={db}
					dataset={dataset}
					onClose={() => setFailedForm(false)}
					onSaved={() => {
						setFailedForm(false);
						void refresh();
					}}
				/>
			) : null}
		</div>
	);
}
