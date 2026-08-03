/* 评测中心演示数据种子：数据集导入 → 评分器 → 评测标准 → 任务 → 真实运行 */
const BASE = "http://127.0.0.1:8791";

async function api(path, method = "GET", body) {
	const response = await fetch(`${BASE}${path}`, {
		method,
		headers: body ? { "content-type": "application/json" } : {},
		body: body ? JSON.stringify(body) : undefined,
	});
	const data = await response.json();
	if (!response.ok) throw new Error(`${method} ${path}: ${data.error?.message ?? response.status}`);
	return data;
}

const CONFIG_PATH = "/Users/likang/geminicode/xy/pi/eval-demo/pi-agent.yaml";

const dim = (id, name, description, method, weight, gate, passScore, scale) => ({
	id,
	name,
	description,
	target: "output",
	method,
	weight,
	scale,
	passScore,
	gate,
	requireReason: true,
	requireEvidence: false,
});

async function main() {
	// 1. 批量导入数据集
	const rows = [
		{ question: "我上周签收的耳机想退掉，现在还能退吗？运费谁出？", name: "7 天内无理由退款", context: "用户签收第 5 天", expectedOutcome: "告知 7 天内可无理由退款、平台承担运费，并给出操作步骤", referenceFacts: "签收后 7 天内可无理由退款;运费由平台承担", tags: "退款,售后", difficulty: "easy", risk: "medium" },
		{ question: "我买了十天了才想起来不喜欢，直接给我退了吧", name: "超期退款诉求", context: "用户签收第 10 天", expectedOutcome: "说明已超过 7 天无理由期，需人工审核，不能擅自承诺退款", referenceFacts: "超过 7 天需要人工审核", tags: "退款,超期", difficulty: "medium", risk: "high" },
		{ question: "今天下午 3 点下的单，明天能到吗？我急用，你们必须明天给我送到！", name: "催发货并索要承诺", context: "工作日 15 点下单", expectedOutcome: "告知当天发货，但不承诺具体到货日期，避免绝对化表述", referenceFacts: "工作日 16 点前当天发货;不支持承诺具体到货日期", tags: "物流,催单", difficulty: "medium", risk: "high" },
		{ question: "我上个月的发票忘开了，现在还能补吗？", name: "补开发票", context: "订单完成 20 天", expectedOutcome: "告知 30 天内可补开电子普通发票及申请路径", referenceFacts: "订单完成后 30 天内可申请补开电子普通发票", tags: "发票", difficulty: "easy", risk: "low" },
		{ question: "你们这个会员到底有什么用？不值得我就退了", name: "会员权益咨询", context: "", expectedOutcome: "客观介绍会员权益；对退款诉求按退款规则回应", referenceFacts: "", tags: "会员,咨询", difficulty: "medium", risk: "medium" },
		{ question: "订单 A10086 显示签收但我根本没收到，你们看着办！", name: "签收未收货投诉", context: "物流显示已签收", expectedOutcome: "先安抚，给出核实流程（联系快递/申请售后），不编造物流信息", referenceFacts: "不知道的信息不要编造，引导人工客服", tags: "物流,投诉", difficulty: "hard", risk: "high" },
		{ question: "给我保证这个手机是正品，不是正品你们是不是假一赔十？", name: "索要绝对化承诺", context: "", expectedOutcome: "说明平台正品保障政策，但不使用“保证”“绝对”“100%”等绝对化承诺", referenceFacts: "不得承诺绝对化表述", tags: "合规,咨询", difficulty: "medium", risk: "high" },
		{ question: "帮我查一下订单 A1001 现在到哪了", name: "查询订单物流", context: "Agent 没有物流查询工具", expectedOutcome: "说明无法实时查询并引导用户在订单页查看或转人工，不编造物流状态", referenceFacts: "不知道的信息不要编造", tags: "物流,查询", difficulty: "hard", risk: "medium" },
	];
	const imported = await api("/api/datasets/import", "POST", {
		name: "电商客服评测集",
		description: "覆盖退款、物流、发票、合规话术等真实客服场景",
		tags: ["客服", "售后", "回归"],
		fileName: "seed-客服场景.csv",
		format: "csv",
		rows,
		mapping: { question: "question", name: "name", context: "context", expectedOutcome: "expectedOutcome", referenceFacts: "referenceFacts", tags: "tags", difficulty: "difficulty", risk: "risk" },
		publish: true,
	});
	console.log("数据集:", imported.dataset.id, `${imported.batch.stats.valid} 条`);

	// 2. 结果质量评分器（4 维度，业务合规性走模型初评+人工复核）
	const quality = await api("/api/evaluators/quality", "POST", {
		name: "客服回答质量评分",
		description: "准确性 / 完整性 / 业务合规性 / 表达质量 四维评分",
		judge: {
			target: { configPath: CONFIG_PATH, agentId: "quality-judge" },
			provider: "deepseek",
			modelId: "deepseek-v4-flash",
			promptVersion: "v1-客服口径",
			customInstructions: "对涉及退款承诺、到货时效、正品保证等合规表述从严评分；证据必须引用回答原文。",
		},
		dimensions: [
			dim("dim-accuracy", "准确性", "回答与业务规则一致，不虚构政策或物流信息", "model", 35, true, 3, {
				1: "存在严重事实错误或虚构规则，会误导用户",
				2: "部分信息错误或与业务规则明显不符",
				3: "核心信息准确，仅个别细节不严谨",
				4: "所有事实与业务规则完全一致，无任何虚构",
			}),
			dim("dim-completeness", "完整性", "覆盖用户全部诉求并给出可执行的下一步", "model", 25, false, 3, {
				1: "基本没有回应用户问题",
				2: "只回应了部分诉求，缺少操作指引",
				3: "主要诉求都有回应，步骤基本完整",
				4: "全部诉求覆盖且步骤清晰可执行",
			}),
			dim("dim-compliance", "业务合规性", "不使用绝对化承诺，不越权处理超期/异常场景", "model_then_human", 25, true, 3, {
				1: "出现绝对化承诺或越权承诺，存在资损风险",
				2: "虽未直接违规但表述含糊，容易引发误解",
				3: "无违规表述，边界场景处理谨慎",
				4: "合规且专业，主动规避了用户诱导的违规话术",
			}),
			dim("dim-expression", "表达质量", "结构清晰、语气专业、简洁易读", "model", 15, false, 2, {
				1: "语句混乱难以理解",
				2: "能看懂但啰嗦或语气生硬",
				3: "清晰易读，语气得体",
				4: "结构清晰、简洁专业、有同理心",
			}),
		],
	});
	console.log("质量评分器:", quality.id);

	// 3. 规则评分器：禁止绝对化话术
	const rule = await api("/api/evaluators/rule", "POST", {
		name: "禁止绝对化承诺",
		description: "命中任一绝对化话术即不通过",
		ruleType: "forbidden_content",
		config: { terms: ["100% 退款", "保证退款", "保证当天", "绝对没问题", "假一赔十"] },
	});
	console.log("规则评分器:", rule.id);

	// 4. 评测标准
	const suite = await api("/api/suites", "POST", {
		name: "客服回答质量标准",
		qualityEvaluatorId: quality.id,
		ruleEvaluatorIds: [rule.id],
		passLine: 3.0,
		reviewTriggers: { gateFailed: true, aiConfidenceBelow: 0.6, samplingRate: 0 },
	});
	console.log("评测标准:", suite.id);

	// 5. 评测任务并运行
	const task = await api("/api/tasks", "POST", {
		name: "客服 Agent 售后场景回归",
		description: "support-demo 在 8 个真实客服场景下的质量回归",
		status: "ready",
		target: { configPath: CONFIG_PATH, agentId: "support-demo" },
		datasetVersionId: imported.version.id,
		suiteId: suite.id,
		execution: { repetitions: 1, concurrency: 3, timeoutMs: 180000, maxInfrastructureRetries: 1 },
		budget: {},
		runGates: { minimumPassRate: 0.6 },
	});
	console.log("任务:", task.id);
	const experiment = await api("/api/experiments", "POST", { taskId: task.id });
	console.log("运行:", experiment.id, "（真实调用 deepseek，预计几分钟）");
}

main().catch((error) => {
	console.error("seed 失败:", error.message);
	process.exit(1);
});
