import { useCallback, useEffect, useMemo, useState } from "react";
import { type AppState, loadState } from "./api";
import { ChatPage } from "./pages/Chat";
import { DatasetsPage } from "./pages/Datasets";
import { EvaluatorsPage } from "./pages/Evaluators";
import { HomePage } from "./pages/Home";
import { ReviewsPage } from "./pages/Reviews";
import { RunDetailPage, RunsPage } from "./pages/Runs";
import { StandardsPage } from "./pages/Standards";
import { TasksPage } from "./pages/Tasks";
import type { EvalDatabase } from "./types";

export type View =
	| { name: "home" }
	| { name: "chat" }
	| { name: "datasets" }
	| { name: "evaluators" }
	| { name: "standards" }
	| { name: "tasks" }
	| { name: "runs" }
	| { name: "run-detail"; experimentId: string }
	| { name: "reviews" };

export interface PageProps {
	db: EvalDatabase;
	agents: AppState["agents"];
	go: (view: View) => void;
	refresh: () => Promise<void>;
}

const NAV: Array<{ group: string; items: Array<{ id: View["name"]; label: string }> }> = [
	{
		group: "工作台",
		items: [
			{ id: "home", label: "总览" },
			{ id: "chat", label: "对话" },
		],
	},
	{
		group: "资源",
		items: [
			{ id: "datasets", label: "数据集" },
			{ id: "evaluators", label: "评分器" },
			{ id: "standards", label: "评测标准" },
		],
	},
	{
		group: "评测",
		items: [
			{ id: "tasks", label: "评测任务" },
			{ id: "runs", label: "运行记录" },
			{ id: "reviews", label: "人工审核" },
		],
	},
];

const TITLES: Record<string, string> = {
	home: "总览",
	chat: "Agent 对话",
	datasets: "数据集",
	evaluators: "评分器",
	standards: "评测标准",
	tasks: "评测任务",
	runs: "运行记录",
	"run-detail": "运行详情",
	reviews: "人工审核",
};

export function App() {
	const [state, setState] = useState<AppState | null>(null);
	const [view, setView] = useState<View>({ name: "home" });
	const [connection, setConnection] = useState<"ok" | "bad" | "init">("init");

	const refresh = useCallback(async () => {
		try {
			setState(await loadState());
			setConnection("ok");
		} catch {
			setConnection("bad");
		}
	}, []);

	useEffect(() => {
		void refresh();
		const stream = new EventSource("/events");
		stream.onmessage = () => void refresh();
		stream.onopen = () => setConnection("ok");
		stream.onerror = () => setConnection("bad");
		return () => stream.close();
	}, [refresh]);

	const go = useCallback((next: View) => {
		setView(next);
		window.scrollTo({ top: 0 });
	}, []);

	const pendingReviews = useMemo(
		() =>
			state?.database.reviewItems.filter(
				(item) => item.mode === "verdict" && ["open", "reserved"].includes(item.status),
			).length ?? 0,
		[state],
	);

	const page = state ? (
		view.name === "home" ? (
			<HomePage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "chat" ? (
			<ChatPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "datasets" ? (
			<DatasetsPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "evaluators" ? (
			<EvaluatorsPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "standards" ? (
			<StandardsPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "tasks" ? (
			<TasksPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "runs" ? (
			<RunsPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		) : view.name === "run-detail" ? (
			<RunDetailPage db={state.database} agents={state.agents} go={go} refresh={refresh} experimentId={view.experimentId} />
		) : (
			<ReviewsPage db={state.database} agents={state.agents} go={go} refresh={refresh} />
		)
	) : (
		<div className="empty" style={{ marginTop: 80 }}>
			<h2>{connection === "bad" ? "连接失败" : "正在加载…"}</h2>
			<p>{connection === "bad" ? "无法连接评测服务，请确认 pi-agent-eval serve 已启动。" : "正在读取评测数据。"}</p>
		</div>
	);

	return (
		<div className="shell">
			<aside className="sidebar">
				<div className="brand">
					<span className="brand-mark">AE</span>
					<span>Agent 评测中心</span>
				</div>
				{NAV.map((group) => (
					<div key={group.group}>
						<div className="nav-group">{group.group}</div>
						<nav className="nav">
							{group.items.map((item) => (
								<button
									key={item.id}
									type="button"
									className={
										view.name === item.id || (item.id === "runs" && view.name === "run-detail") ? "active" : ""
									}
									onClick={() => go({ name: item.id } as View)}
								>
									{item.label}
									{item.id === "reviews" && pendingReviews > 0 ? <span className="badge">{pendingReviews}</span> : null}
								</button>
							))}
						</nav>
					</div>
				))}
				<div className={`connection ${connection === "ok" ? "ok" : connection === "bad" ? "bad" : ""}`}>
					{connection === "ok" ? "服务正常" : connection === "bad" ? "连接失败" : "正在连接"}
				</div>
			</aside>
			<div className="workspace">
				<header className="topbar">
					<span className="top-title">{TITLES[view.name]}</span>
					<button type="button" className="btn primary" onClick={() => go({ name: "tasks" })}>
						新建评测任务
					</button>
				</header>
				<main className="content">{page}</main>
			</div>
		</div>
	);
}
