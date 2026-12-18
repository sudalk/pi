/**
 * 知识检索工具：对接 zvec-knowledge 业务知识库检索接口（服务商专属实例）。
 *
 * 默认指向 http://127.0.0.1:8765/api/kb/search（本地 Zvec Knowledge 服务），并固定按服务商业务域过滤（repo=service-provider），
 * 保证检索结果只来自服务商知识库。
 *
 * 可用环境变量覆盖：
 *   KB_API_URL   检索接口地址（默认 http://127.0.0.1:8765/api/kb/search）
 *   KB_REPO      仓库/业务系统过滤（默认 service-provider）
 *   KB_MODULE    模块过滤（可选，默认空）
 *   KB_DOMAIN    业务域过滤（可选，默认空）
 *   KB_API_KEY   鉴权 token（可选，走 Authorization: Bearer）
 *
 * 请求：POST { query, repo, module, domain, section_topk, chunk_topk }
 * 响应：{ ok: true, data: { contexts: [...] } }
 *   contexts[].section_title / content / path / scores.final / graph_evidence
 */
const DEFAULT_KB_URL = "http://127.0.0.1:8765/api/kb/search";

export async function knowledgeSearch({ query, top_k = 5 }) {
	const url = process.env.KB_API_URL || DEFAULT_KB_URL;
	const repo = process.env.KB_REPO || "service-provider";
	const module = process.env.KB_MODULE || "";
	const domain = process.env.KB_DOMAIN || "";

	const controller = new AbortController();
	// v2 检索引擎对复杂查询会做 LLM 增强（query rewrite / HyDE / 图谱问答），实测单次检索最长约 10s，留足余量
	const timeout = setTimeout(() => controller.abort(), 30000);
	try {
		const response = await fetch(url, {
			method: "POST",
			signal: controller.signal,
			headers: {
				"content-type": "application/json",
				...(process.env.KB_API_KEY ? { authorization: `Bearer ${process.env.KB_API_KEY}` } : {}),
			},
			body: JSON.stringify({
				query,
				repo,
				module,
				domain,
				section_topk: Math.max(3, Math.ceil(top_k * 1.6)),
				chunk_topk: Math.max(top_k, 10),
			}),
		});
		if (!response.ok) throw new Error(`知识库接口返回 ${response.status}: ${await response.text()}`);

		const data = await response.json();
		// 兼容 { ok: true, data: { contexts } } 与直接 { contexts } 两种响应形态
		const payload = data && data.ok === true && data.data ? data.data : data;
		const contexts = Array.isArray(payload?.contexts) ? payload.contexts : [];

		const items = contexts.slice(0, top_k).map((item, index) => ({
			title: item.section_title ?? item.title ?? `结果${index + 1}`,
			content: item.content ?? item.context ?? "",
			source: item.path ?? "知识库",
			score: item.scores?.final ?? item.score ?? 0,
			evidence: Array.isArray(item.graph_evidence) ? item.graph_evidence.length : 0,
		}));

		const text =
			items.length === 0
				? "知识库中没有检索到相关内容。"
				: items
						.map(
							(item, index) =>
								`[${index + 1}] ${item.title}（来源：${item.source}${item.evidence > 0 ? `，图谱证据 ${item.evidence} 条` : ""}，相关度 ${Math.round(item.score * 100)}%）\n${item.content}`,
						)
						.join("\n\n");
		return {
			content: [{ type: "text", text }],
			details: {
				query,
				repo,
				count: items.length,
				results: items.map((item) => ({ title: item.title, source: item.source, score: item.score })),
			},
		};
	} finally {
		clearTimeout(timeout);
	}
}