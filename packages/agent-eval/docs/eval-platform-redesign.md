# Agent Eval 评测页面整体重构设计

## 1. 现状与差距（代码映射）

当前实现位于 `packages/agent-eval/src/`：

| 需求问题 | 现状代码位置 |
|---|---|
| 数据集逐条手工新增 | `ui.ts` `caseEditor`/`newCase`，仅表单逐条录入 |
| 数据集混入评分配置 | `types.ts` `DatasetCase.reference` 内含 `forbiddenContent/requiredFacts/expectedTools` |
| 评分器仅 0-1 分 | `evaluators.ts` `evaluateSample` 全部输出 0-1 value；`JudgeResult.value` 单一分数 |
| 评测标准=勾选评分器+权重 | `types.ts` `EvaluationSuite.dimensions` 引用 evaluatorId；`ui.ts` `renderStandardForm` 勾选列表 |
| 无 1-4 分维度含义 | 数据模型中不存在 rubric 四级定义 |
| 人工复核二元 | `types.ts` `ReviewItem.annotation{value,label,reason}`；`ui.ts` `reviewEditor` 通过/不通过 |
| 最终结果不突出 | `ui.ts` `renderRunDetail` 第一屏是 metric-grid + 样本表，无最终评分区 |
| 轨迹为原始事件 | `ui.ts` `traceEvent` 逐条渲染 `sample.trace` |
| 配置平铺无校验 | 所有 form 无权重校验、无折叠、无分步 |

已完成的产物治理（保持）：trace 只存 trace.jsonl、result.json 仅存摘要与路径。

## 2. 目标信息架构（页面结构）

侧边导航重组为：
- 总览
- 数据集（列表 + 导入向导 + 版本管理）
- 评分器（结果质量评分器 / 规则评分器 两类）
- 评测标准（评分表编辑器 + 预览）
- 评测任务（基本沿用现状）
- 运行记录 → 运行详情（第一屏 = 最终结果）
- 人工审核（审核工作台，含裁决/抽检两种模式）

## 3. 数据模型重构（types.ts）

### 3.1 数据集（剥离评分逻辑）
```ts
interface DatasetCase {
  id: string; name: string;
  input: { turns: Array<{ role: "user"; content: string }> };
  context?: { business?: string; environment?: Record<string,string>; fixture?: string };
  reference?: { expectedOutcome?: string; referenceFacts?: string[] }; // 参考事实，仅供评分参考
  labels: { tags: string[]; difficulty?: "easy"|"medium"|"hard"; risk?: "low"|"medium"|"high" };
  source: { kind: "manual"|"import"|"failed_sample"|"online_sanitized"; ref?: string };
}
```
- 移除 `forbiddenContent / requiredFacts / expectedTools / rubric` —— 这些进入规则评分器或评分标准。
- `DatasetVersion` 保持不可变 + contentHash；导入成功生成 draft → 发布后不可变。

### 3.2 导入批次（新实体）
```ts
interface ImportBatch {
  id: string; datasetId?: string;
  fileName: string; format: "xlsx"|"csv"|"jsonl";
  status: "uploaded"|"mapped"|"validated"|"committed"|"failed";
  fieldMapping: Record<string,string>; // 问题/上下文/参考结果/标签 -> 源列
  stats: { total: number; valid: number; invalid: number; duplicate: number };
  errors: Array<{ row: number; reason: string; raw: string }>;
  createdAt: string;
}
```

### 3.3 评分器（结果质量优先）
```ts
interface ScoreDimension {
  id: string; name: string; description: string;
  target: "output"|"trace"|"output_and_trace";
  method: "model"|"human"|"model_then_human"|"rule";
  weight: number;            // 百分比，全维度合计 100
  scale: { 1: string; 2: string; 3: string; 4: string }; // 四级含义，必填
  passScore: 1|2|3|4;        // 维度通过分
  gate: boolean;             // 关键门槛
  requireReason: boolean; requireEvidence: boolean;
  ruleRef?: string;          // method=rule 时引用规则
}
interface QualityEvaluator {   // 结果质量评分器，一次模型调用返回全部维度
  id: string; name: string; version: number;
  kind: "quality";
  judge: { agentId: string; provider: string; modelId: string; promptVersion: string };
  dimensions: ScoreDimension[]; // method ∈ model/human/model_then_human
}
interface RuleEvaluator {      // 硬性规则，不做语义评分
  id: string; name: string; version: number;
  kind: "rule";
  ruleType: "forbidden_content"|"format_check"|"required_fields"|"tool_requirement"|"latency"|"token_budget"|"cost_budget";
  config: Record<string, unknown>;
}
```

### 3.4 评分记录（多来源并存，不互相覆盖）
```ts
interface DimensionScore {
  dimensionId: string;
  score?: number;        // 1-4
  passed: boolean;
  reason?: string; evidence?: Array<{ type: string; ref: string }>;
  confidence?: number;   // 模型评分
}
interface SampleAssessment {
  id: string; sampleRunId: string;
  ruleResults: Array<{ ruleId: string; passed: boolean; detail: string }>;
  aiScores?: { dimensions: DimensionScore[]; weighted: number; judgeSnapshot: { agentId: string; provider: string; modelId: string; promptVersion: string }; rawResponse: string; createdAt: string };
  humanScores?: { mode: "verdict"|"sampling"; reviewer: string; dimensions: DimensionScore[]; weighted: number; reason: string; createdAt: string };
  final: { score: number; passed: boolean; source: "rule"|"ai"|"human"|"mixed"; concludedAt: string };
}
```

### 3.5 评测标准 = 评分表
```ts
interface EvaluationSuite {
  id: string; name: string; version: number;
  qualityEvaluatorId?: string;          // 引用结果质量评分器（含维度快照）
  dimensionOverrides?: Partial<ScoreDimension>[]; // 标准级权重/通过分覆盖
  ruleEvaluatorIds: string[];
  passLine: number;                      // 综合通过线（1-4 制，如 3.0）
  reviewTriggers: { gateFailed?: boolean; aiConfidenceBelow?: number; humanVerdictRate?: number; samplingRate?: number };
}
```

## 4. 页面与交互设计

### 4.1 数据集导入向导（P0）
分步：上传文件 → 字段映射 → 数据预览（前 20 条）→ 格式校验 → 错误行处理（跳过/下载错误文件）→ 去重 → 生成版本 → 发布。
- 格式：xlsx（ SheetJS 解析）、csv、jsonl；提供标准模板下载。
- 另两个入口：从历史运行失败样本导入（选运行 → 勾选失败样本 → 转数据集）；从线上脱敏数据导入（预留接口 + 手动 JSONL 上传）。
- 导入页统计卡片：总行数 / 有效 / 错误 / 重复。
- 单条添加降级为数据集详情页的「补充单条」按钮。

### 4.2 评分器页（P0）
- 结果质量评分器编辑器：维度列表（折叠卡片），每维度配置名称/说明/评测对象（下拉）/评分方式（分段选择 模型|人工|模型+人工|规则）/权重（数字步进器）/1-4 分标准（四个文本域）/通过分/关键门槛开关/理由证据必填开关。
- 头部固化显示：评分 Agent、Provider、模型、提示词版本。
- 实时校验：权重合计=100%、四级标准非空、维度名唯一；底部实时预览最终评分表。
- 规则评分器：类型下拉 + 对应参数表单（禁止内容/格式/必填字段/工具要求/耗时/Token/成本）。

### 4.3 评测标准页（P0）
主体为评分表而非勾选列表：表格行=维度，列=评分方式、权重、通过分、关键门槛、四级标准（悬停/展开）。支持选择质量评分器后继承其维度并可覆盖权重；附加规则区；综合通过线（1-4 制步进）；人工审核触发条件区（折叠）。

### 4.4 运行详情第一屏 = 最终结果（P0）
```
最终评分 2.6 / 4   最终结论：不通过   最终来源：人工裁决
AI 初评 2.9 / 4 · 人工 2.6 / 4 · 规则门槛 1 项失败 · 评分模型 quality-judge · deepseek-v4
```
随后逐维度对比表（维度 | AI | 人工 | 最终 | 权重 | 评分原因），再往下才是回答、过程指标、轨迹。

### 4.5 人工审核工作台（P1）
- 左侧队列列表（待审/已审、模式标记），右侧审核面板：
  - 场景、环境、参考结果、Agent 回答
  - AI 各维度评分 + 理由 + 证据 + 置信度（只读展示）
  - 规则检查与过程指标摘要
  - 与 AI 相同的评分表逐维度打 1-4 分，可引用回答/Trace 片段作证据，填审核理由
  - 操作：提交裁决 / 跳过 / 转交 / 升级专家
- 模式：人工裁决（写 final）vs 人工抽检（仅校准，不改 final）。
- rule / ai / human / final 四份数据独立保存。

### 4.6 运行轨迹（P1）
- 过程分析（默认）：把 `sample.trace` 事件合并为 Span 树：用户输入 → Agent/模型信息 → 模型调用 Span → 工具/MCP Span（参数、结果摘要、耗时，start/end 合并）→ 子 Agent 父子嵌套 → 最终回答；错误/重试/超时高亮；流式消息聚合为一条；展示 Token 与成本。
- 原始 Trace：默认收起的 JSONL 视图。
- 后端新增 trace 投影函数（事件→Span），前端只渲染投影结果。

## 5. 判分流程重构（platform.ts / evaluators.ts）

- `evaluateSample` 拆分：`runRuleEvaluators`（硬规则，快速失败标记）与 `runQualityJudge`（一次 judge 调用返回全部维度 1-4 分 + 理由 + 置信度，`parseJudgeOutput` 改为解析多维 JSON）。
- 综合分 = Σ(维度分 × 权重) → 1-4 制；通过判定 = 综合分 ≥ passLine 且全部 gate 维度 ≥ 其 passScore 且规则全过。
- `completeReview` 改为提交维度级人工评分；裁决模式重算 final，抽检模式只记录。
- 评分明细落盘：aiScores.rawResponse 固化模型原始输出与 judge 快照。

## 6. API 变更（http.ts）

新增：
- `POST /api/datasets/import`（上传+映射+校验+提交，或拆为 prepare/commit 两步）
- `GET /api/datasets/import-template?format=csv|jsonl`
- `POST /api/datasets/:id/import-failed-samples`
- `POST /api/evaluators/quality`、`POST /api/evaluators/rule`
- `GET /api/samples/:id/assessment`（rule/ai/human/final 聚合）
- `POST /api/reviews/:id/verdict`（维度级裁决）、`POST /api/reviews/:id/sampling`、`POST /api/reviews/:id/skip|reassign|escalate`
- `GET /api/samples/:id/trace-analysis`（Span 投影）

## 7. 前端形态（已确认：Vite + React）

- 在 `packages/agent-eval/dashboard/` 建独立 Vite + React + TypeScript 前端工程。
- 开发态：vite dev server 代理 `/api`、`/events` 到 8791。
- 生产态：构建产物由 `http.ts` 静态托管，`GET /` 返回 dashboard 的 index.html，替代现有 `ui.ts`（`ui.ts` 最终删除）。
- UI 组件：优先使用轻量方案（自建组件 + CSS 变量，或 Ant Design，实施时定）。

## 8. 实施阶段

- P0-1 数据模型与判分流程重构（types/evaluators/platform + 测试）
- P0-2 数据集批量导入（解析、校验、向导 UI）
- P0-3 结果质量评分器 + 评测标准评分表编辑器
- P0-4 运行详情最终结果页
- P1-1 人工审核工作台（裁决/抽检）
- P1-2 语义化轨迹投影与展示
- P2 评分一致性、趋势、失败聚类分析

## 9. 旧数据兼容（已确认：迁移脚本 + 丢弃旧评分）

- 启动时检测 store 数据版本，旧版数据自动迁移到新模型并保留历史运行记录。
- 迁移规则：旧规则类 evaluator → RuleEvaluator；旧 ai_rubric → 单维度 QualityEvaluator；旧 suite.dimensions → 新评分表维度；旧数据集 reference 中的 forbiddenContent 等评分配置剥离，转存为对应规则评分器。
- 旧 Score（0-1 分制）与旧二元复核 annotation 全部丢弃，不映射进新评分表；历史运行只保留样本、输出与 trace，评分区显示「历史数据，未按新标准评分」。

## 10. 已确认决策汇总

1. 前端：Vite + React 独立工程 `packages/agent-eval/dashboard/`（dev 代理 8791，产物由 http.ts 托管，ui.ts 删除）。
2. 旧数据：启动时迁移脚本，保留样本与 trace，丢弃旧评分记录（见第 9 节）。
3. 量表：维度 1-4 分制为主，综合通过线 1-4 制（如 ≥3.0），UI 同时显示 X/4 与百分制辅助。
4. 交付：P0 四模块一次做完统一验收。
5. Judge 提示词：平台内置模板自动渲染维度定义与四级标准，用户可附加自定义指令；提示词版本随评分器版本固化；模型原始输出落盘。
6. 执行失败样本：不进模型评分，结论为「执行失败」，与质量不通过分开统计。
7. 人工审核：提交时填审核人昵称（本地记住上次）；转交/升级专家 = 状态 + 备注文本，不建用户系统。
8. 维度 method = 模型初评+人工复核 时样本必进人工队列；触发条件只约束纯模型评分维度。
9. 评测标准编辑即产生新版本，运行中实验引用创建时快照。
10. Excel 前端解析（SheetJS/xlsx）；线上脱敏数据导入 P0 仅预留入口 + 手动上传 JSONL。
