import { useState } from "react";
import { formatDate } from "../api";
import type { PageProps } from "../App";
import { Empty, PageHead, Pagination, StatusPill } from "../components";
import type { ExperimentRun } from "../types";

export function experimentSamples(db: PageProps["db"], experimentId: string) {
	return db.samples.filter((sample) => sample.experimentRunId === experimentId);
}

export function ExperimentTable({ db, experiments, go }: { db: PageProps["db"]; experiments: ExperimentRun[]; go: PageProps["go"] }) {
	const PAGE_SIZE = 10;
	const [page, setPage] = useState(1);
	const totalPages = Math.max(1, Math.ceil(experiments.length / PAGE_SIZE));
	const currentPage = Math.min(page, totalPages);
	const pageItems = experiments.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
	return (
		<div>
		<div className="table-wrap">
			<table>
				<thead>
					<tr>
						<th>评测任务</th>
						<th>Agent</th>
						<th>状态</th>
						<th>样本</th>
						<th>通过率</th>
						<th>开始时间</th>
					</tr>
				</thead>
				<tbody>
					{pageItems.map((experiment) => {
						const samples = experimentSamples(db, experiment.id);
						const done = samples.filter((sample) => ["succeeded", "failed", "canceled"].includes(sample.status)).length;
						const assessments = db.assessments.filter((a) => a.experimentRunId === experiment.id && a.final.conclusion !== "pending");
						const passRate = assessments.length
							? `${Math.round((assessments.filter((a) => a.final.passed).length / assessments.length) * 100)}%`
							: "—";
						return (
							<tr key={experiment.id} className="clickable" onClick={() => go({ name: "run-detail", experimentId: experiment.id })}>
								<td>
									<div className="cell-main">{experiment.taskSnapshot.name}</div>
									{experiment.error ? <div className="cell-sub">{experiment.error.message}</div> : null}
								</td>
								<td>{experiment.taskSnapshot.target.agentId}</td>
								<td>
									<StatusPill value={experiment.status} />
								</td>
								<td>{samples.length ? `${done} / ${samples.length}` : "准备中"}</td>
								<td>{passRate}</td>
								<td className="nowrap">{formatDate(experiment.startedAt ?? experiment.createdAt)}</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
		<Pagination total={experiments.length} page={currentPage} pageSize={PAGE_SIZE} onChange={setPage} />
		</div>
	);
}

export function HomePage({ db, go }: PageProps) {
	const running = db.experiments.filter((item) =>
		["queued", "preparing", "generating", "generated", "scoring"].includes(item.status),
	).length;
	const pending = db.reviewItems.filter((item) => item.mode === "verdict" && ["open", "reserved"].includes(item.status)).length;
	const recent = db.experiments.slice().reverse().slice(0, 6);
	return (
		<div>
			<PageHead
				title="评测工作台"
				description="以数据集为输入，用四级评分表衡量结果质量，人工裁决兜底最终结论。"
				actions={
					<button type="button" className="btn primary" onClick={() => go({ name: "tasks" })}>
						新建评测任务
					</button>
				}
			/>
			<div className="stats">
				<div className="stat">
					<strong>{db.datasets.length}</strong>
					<span>数据集</span>
				</div>
				<div className="stat">
					<strong>{db.evaluators.length}</strong>
					<span>评分器</span>
				</div>
				<div className="stat">
					<strong>{db.suites.length}</strong>
					<span>评测标准</span>
				</div>
				<div className="stat">
					<strong>{running}</strong>
					<span>正在运行</span>
				</div>
			</div>
			{pending > 0 ? (
				<div className="alert warning section" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
					<span>有 {pending} 个样本等待人工审核，最终结论将在裁决后产生。</span>
					<button type="button" className="btn sm" onClick={() => go({ name: "reviews" })}>
						去审核
					</button>
				</div>
			) : null}
			<section className="section">
				<div className="section-head">
					<h2>最近运行</h2>
					<button type="button" className="btn ghost" onClick={() => go({ name: "runs" })}>
						查看全部
					</button>
				</div>
				{recent.length ? (
					<ExperimentTable db={db} experiments={recent} go={go} />
				) : (
					<Empty
						title="还没有运行记录"
						description="先批量导入数据集、创建评分器和评测标准，再组合成评测任务。"
						action={
							<button type="button" className="btn primary" onClick={() => go({ name: "datasets" })}>
								导入数据集
							</button>
						}
					/>
				)}
			</section>
		</div>
	);
}
