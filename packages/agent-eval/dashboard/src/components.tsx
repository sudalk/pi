import type { ReactNode } from "react";
import { STATUS_LABELS } from "./api";

export function StatusPill({ value }: { value: string }) {
	const cls = ["completed", "succeeded", "pass", "published"].includes(value)
		? "success"
		: ["failed", "canceled", "execution_failed", "escalated"].includes(value)
			? "danger"
			: ["queued", "awaiting_review", "open", "reserved", "pending", "draft", "reassigned"].includes(value)
				? "warning"
				: ["preparing", "generating", "generated", "scoring", "running"].includes(value)
					? "running"
					: "";
	return <span className={`pill ${cls}`}>{STATUS_LABELS[value] ?? value}</span>;
}

export function Field(props: {
	label: string;
	required?: boolean;
	hint?: string;
	error?: string;
	children: ReactNode;
}) {
	return (
		<div className="field">
			<span className={`field-label ${props.required ? "required" : ""}`}>{props.label}</span>
			{props.children}
			{props.error ? <div className="hint error">{props.error}</div> : props.hint ? <div className="hint">{props.hint}</div> : null}
		</div>
	);
}

export function Segmented<T extends string>(props: {
	value: T;
	options: Array<{ value: T; label: string }>;
	onChange: (value: T) => void;
}) {
	return (
		<div className="segmented">
			{props.options.map((option) => (
				<button
					key={option.value}
					type="button"
					className={props.value === option.value ? "active" : ""}
					onClick={() => props.onChange(option.value)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

export function Switch(props: { checked: boolean; onChange: (checked: boolean) => void; label?: string }) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: input 内嵌
		<label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
			<span className="switch">
				<input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.target.checked)} />
				<span className="track" />
			</span>
			{props.label ? <span>{props.label}</span> : null}
		</label>
	);
}

export function Collapse(props: {
	title: ReactNode;
	extra?: ReactNode;
	open: boolean;
	onToggle: () => void;
	children: ReactNode;
}) {
	return (
		<div className={`collapse ${props.open ? "open" : ""}`}>
			<button type="button" className="collapse-head" onClick={props.onToggle}>
				{props.title}
				{props.extra}
				<span className="chevron">▶</span>
			</button>
			{props.open ? <div className="collapse-body">{props.children}</div> : null}
		</div>
	);
}

export function Empty(props: { title: string; description: string; action?: ReactNode }) {
	return (
		<div className="empty">
			<h2>{props.title}</h2>
			<p>{props.description}</p>
			{props.action}
		</div>
	);
}

export function ScoreBadge({ score }: { score: number | null | undefined }) {
	if (score === null || score === undefined) return <span className="score-badge">—</span>;
	return <span className={`score-badge s${score}`}>{score}</span>;
}

export function PageHead(props: { title: string; description: string; actions?: ReactNode }) {
	return (
		<div className="page-head">
			<div>
				<h1>{props.title}</h1>
				<p className="desc">{props.description}</p>
			</div>
			{props.actions ? <div className="actions">{props.actions}</div> : null}
		</div>
	);
}

export function Pagination({ total, page, pageSize, onChange }: { total: number; page: number; pageSize: number; onChange: (page: number) => void }) {
	const pages = Math.max(1, Math.ceil(total / pageSize));
	const items: number[] = [];
	for (let i = 1; i <= pages; i++) {
		if (i === 1 || i === pages || Math.abs(i - page) <= 2) items.push(i);
	}
	const deduped = items.filter((value, index) => index === 0 || value !== items[index - 1]);
	return (
		<div className="pagination">
			<span className="page-info">共 {total} 条 · {pageSize} 条/页</span>
			<button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>
				‹ 上一页
			</button>
			{deduped.map((value, index) => (
				<span key={value}>
					{index > 0 && value - deduped[index - 1]! > 1 ? <span className="page-info">…</span> : null}
					<button type="button" className={value === page ? "active" : ""} onClick={() => onChange(value)}>
						{value}
					</button>
				</span>
			))}
			<button type="button" disabled={page >= pages} onClick={() => onChange(page + 1)}>
				下一页 ›
			</button>
		</div>
	);
}

export function Tags({ values }: { values: string[] }) {
	if (!values.length) return <span className="muted-3">—</span>;
	return (
		<span>
			{values.map((value) => (
				<span key={value} className="tag">
					{value}
				</span>
			))}
		</span>
	);
}
