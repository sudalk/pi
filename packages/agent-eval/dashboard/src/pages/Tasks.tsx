import { useState } from "react";
import { api } from "../api";
import type { PageProps } from "../App";
import { Empty, Field, PageHead, Pagination } from "../components";

export function TasksPage({ db, agents, refresh, go }: PageProps) {
	const [creating, setCreating] = useState(false);
	const [runError, setRunError] = useState("");
	const [page, setPage] = useState(1);
	if (creating) return <TaskForm db={db} agents={agents} refresh={refresh} onDone={() => { setCreating(false); void refresh(); }} onCancel={() => setCreating(false)} go={go} />;
	const tasks = db.tasks.slice().reverse();
	const PAGE_SIZE = 10;
	const totalPages = Math.max(1, Math.ceil(tasks.length / PAGE_SIZE));
	const currentPage = Math.min(page, totalPages);
	const pageTasks = tasks.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
	return (
		<div>
			<PageHead title="评测任务" description="组合 Agent、数据集版本、评测标准和执行协议，创建后可反复运行。" actions={<button type="button" className="btn primary" onClick={() => setCreating(true)}>新建评测任务</button>} />
			{runError ? <div className="alert">{runError}</div> : null}
			{db.tasks.length === 0 ? (
				<Empty title="还没有评测任务" description="先准备数据集、评分器和评测标准，再组合成评测任务。" action={<button type="button" className="btn primary" onClick={() => setCreating(true)}>新建评测任务</button>} />
			) : (
				<div>
					<div className="table-wrap">
						<table>
							<thead><tr><th>任务</th><th>Agent</th><th>数据集</th><th>标准</th><th>操作</th></tr></thead>
							<tbody>
								{pageTasks.map((task) => {
									const datasetVersion = (() => { for (const ds of db.datasets) { const v = ds.versions.find(v => v.id === task.datasetVersionId); if (v) return `${ds.name} v${v.version}`; } return "已删除"; })();
									const suite = db.suites.find(s => s.id === task.suiteId);
									return (
										<tr key={task.id}>
											<td><div className="cell-main">{task.name}</div><div className="cell-sub">重复 {task.execution.repetitions} 次 · 并发 {task.execution.concurrency}</div></td>
											<td>{task.target.agentId}</td>
											<td>{datasetVersion}</td>
											<td>{suite?.name ?? "已删除"}</td>
											<td><button type="button" className="btn sm primary" onClick={async () => {
												setRunError("");
												try {
													const experiment = await api("/api/experiments", "POST", { taskId: task.id });
													// 先刷新再跳转，避免详情页短暂显示「找不到这次运行」
													await refresh();
													go({ name: "run-detail", experimentId: (experiment as { id: string }).id });
												} catch (problem) {
													setRunError(problem instanceof Error ? problem.message : String(problem));
												}
											}}>运行</button></td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
					<Pagination total={tasks.length} page={currentPage} pageSize={PAGE_SIZE} onChange={setPage} />
				</div>
			)}
		</div>
	);
}

function TaskForm({ db, agents, refresh, onDone, onCancel, go }: { db: PageProps["db"]; agents: PageProps["agents"]; refresh: PageProps["refresh"]; onDone: () => void; onCancel: () => void; go: PageProps["go"] }) {
	const [name, setName] = useState("");
	const [agentKey, setAgentKey] = useState(agents[0] ? `${agents[0].configPath}::${agents[0].id}` : "");
	const [datasetVersionId, setDatasetVersionId] = useState(db.datasets[0]?.versions.find(v => v.status === "published")?.id ?? "");
	const [suiteId, setSuiteId] = useState(db.suites[0]?.id ?? "");
	const [repetitions, setRepetitions] = useState("1");
	const [concurrency, setConcurrency] = useState("2");
	const [timeout, setTimeout_] = useState("120");
	const [passRate, setPassRate] = useState("80");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const save = async (run: boolean) => {
		setBusy(true); setError("");
		try {
			const agent = agents.find(a => `${a.configPath}::${a.id}` === agentKey);
			if (!agent || !datasetVersionId || !suiteId) throw new Error("请先准备 Agent、数据集和评测标准");
			const task = await api("/api/tasks", "POST", {
				name: name.trim() || "评测任务", description: "", status: "ready",
				target: { configPath: agent.configPath, agentId: agent.id },
				datasetVersionId, suiteId,
				execution: { repetitions: Math.max(1, Number(repetitions) || 1), concurrency: Math.max(1, Number(concurrency) || 1), timeoutMs: Math.max(10, Number(timeout) || 120) * 1000, maxInfrastructureRetries: 1 },
				budget: {}, runGates: { minimumPassRate: Number(passRate || 80) / 100 },
			});
			if (run) {
				const experiment = await api("/api/experiments", "POST", { taskId: (task as { id: string }).id });
				await refresh();
				go({ name: "run-detail", experimentId: (experiment as { id: string }).id });
			}
			onDone();
		} catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); setBusy(false); }
	};
	return (
		<div>
			<PageHead title="新建评测任务" description="任务绑定资源版本，创建后可反复运行。" />
			{error ? <div className="alert">{error}</div> : null}
			<div className="card card-pad">
				<div className="form-grid">
					<Field label="任务名称" required><input className="control" value={name} onChange={e => setName(e.target.value)} placeholder="例如：客服助手退款回归" /></Field>
					<Field label="被测 Agent" required>
						<select className="control" value={agentKey} onChange={e => setAgentKey(e.target.value)}>
							{agents.map(a => <option key={`${a.configPath}::${a.id}`} value={`${a.configPath}::${a.id}`}>{a.id} · {a.model.modelId}</option>)}
						</select>
					</Field>
					<Field label="数据集版本" required>
						<select className="control" value={datasetVersionId} onChange={e => setDatasetVersionId(e.target.value)}>
							{db.datasets.flatMap(ds => ds.versions.filter(v => v.status === "published").map(v => <option key={v.id} value={v.id}>{ds.name} · v{v.version}（{v.cases.length} 条）</option>))}
						</select>
					</Field>
					<Field label="评测标准" required>
						<select className="control" value={suiteId} onChange={e => setSuiteId(e.target.value)}>
							{db.suites.map(s => <option key={s.id} value={s.id}>{s.name} · v{s.version}</option>)}
						</select>
					</Field>
					<Field label="重复次数"><input className="control" type="number" min={1} max={20} value={repetitions} onChange={e => setRepetitions(e.target.value)} /></Field>
					<Field label="并发数"><input className="control" type="number" min={1} max={20} value={concurrency} onChange={e => setConcurrency(e.target.value)} /></Field>
					<Field label="超时（秒）"><input className="control" type="number" min={10} value={timeout} onChange={e => setTimeout_(e.target.value)} /></Field>
					<Field label="最小通过率（%）"><input className="control" type="number" min={0} max={100} value={passRate} onChange={e => setPassRate(e.target.value)} /></Field>
				</div>
				<div className="form-actions">
					<button type="button" className="btn" onClick={onCancel}>取消</button>
					<button type="button" className="btn" disabled={busy} onClick={() => void save(false)}>{busy ? "保存中…" : "保存"}</button>
					<button type="button" className="btn primary" disabled={busy} onClick={() => void save(true)}>{busy ? "创建中…" : "保存并运行"}</button>
				</div>
			</div>
		</div>
	);
}
