# Agent 评测系统技术方案

## 1. 系统定位与整体架构

`packages/agent-eval` 是独立单节点的 Agent 评测控制平面，用于对「自定义 Agent（pi-agent.yaml 配置）」进行批量评测。它不依赖 Coding Agent 评测体系，独立运行。

```
┌─────────────────────────────────────────────────────────────┐
│                         Dashboard 前端                        │
│        Vite + React（8 个页面：总览/数据集/评分器/标准/        │
│           任务/运行记录/人工审核/在线对话）                     │
└──────────────────────────┬──────────────────────────────────┘
                           │ REST + SSE
┌──────────────────────────▼──────────────────────────────────┐
│                     HTTP 服务层（http.ts）                    │
│    REST API / SSE 事件推送 / 聊天流式 / 静态托管 dashboard     │
└──────────────────────────┬──────────────────────────────────┘
┌──────────────────────────▼──────────────────────────────────┐
│              业务平台层（platform.ts AgentEvalPlatform）       │
│  数据集 / 评分器 / 评测标准 / 任务 / 实验 / 样本 / 审核 / 迁移  │
└──────────────────────────┬──────────────────────────────────┘
┌──────────────────────────▼──────────────────────────────────┐
│        执行与评分层                                           │
│  custom-agent-adapter（跑被测 Agent）                          │
│  evaluators（规则评分 + 质量 Judge 调用）                      │
└──────────────────────────┬──────────────────────────────────┘
┌──────────────────────────▼──────────────────────────────────┐
│              存储层（store.ts）                               │
│   单文件原子替换 JSON 数据库 + schema 版本迁移（migrate.ts）    │
└─────────────────────────────────────────────────────────────┘
```

核心设计原则：
- **执行与评分分离**：先跑出样本（输出 + 归一化 trace + 产物引用），再独立评分；历史样本可重评分而不重跑 Agent。
- **评测标准是组合而非内联**：维度引用版本化评分器，任务只是执行契约，不在任务里定义质量标准。
- **产物治理**：trace 只存 trace.jsonl，result.json 只存摘要与路径，不重复落盘。

## 2. 数据模型总览（types.ts）

核心实体及其关系：

```
Dataset ── 1:N ── DatasetVersion（不可变 + contentHash）
          ── 1:N ── ImportBatch（导入批次状态机）

Evaluator（QualityEvaluator | RuleEvaluator）
   ├─ QualityEvaluator ── 1:N ── ScoreDimension（1-4 分制维度）
   │                              └─ JudgeConfig（agent/provider/model/提示词版本）
   └─ RuleEvaluator ── ruleType + config

EvaluationSuite（评分表 = 质量评分器快照 + 维度覆盖 + 规则快照 + 通过线 + 审核触发条件）

EvalTask（目标 Agent 快照 + 数据集版本 + 评测标准 + 执行协议）
   └─ ExperimentRun ── 1:N ── SampleRun ── 1:N ── ScoringRun
                                   │
                                   ├─ SampleAssessment（rule/ai/human/final 四份独立数据）
                                   └─ ReviewItem（人工审核队列项）
```

Schema 版本：`EVAL_SCHEMA_VERSION = 2`，启动时按版本迁移。

## 3. 功能模块拆分与实现方案

### 3.1 数据集管理模块

| 子功能 | 实现方案 |
|---|---|
| 数据集 CRUD | 创建/编辑/删除数据集，维护名称、描述、标签、`source`（manual/import/failed_sample/online_sanitized） |
| 版本管理 | 数据集下挂多个版本；版本不可变，发布后冻结；以 contentHash 标识内容一致性；发布后才可被任务引用 |
| 单条用例编辑 | 降级为补充能力：数据集详情页提供「补充单条」，表单录入问题/上下文/参考结果/标签 |
| 批量导入向导 | 分步流程：上传文件 → 字段映射 → 数据预览（前 20 条）→ 格式校验 → 错误行处理 → 去重 → 生成版本 → 发布 |
| 格式解析 | 前端解析 xlsx（SheetJS）/csv/jsonl，转成统一的 rows 数组提交后端校验 |
| 字段映射 | 用户把源列映射到 问题/上下文/参考结果/标签/难度/风险 等目标字段（`ImportFieldMapping`） |
| 校验与错误处理 | 后端 `validateImport` 逐行校验必填、类型、去重（caseDedupeKey）；输出 stats（总/有效/无效/重复）+ 错误行明细（行号、原因、原始行）；支持下载错误文件 |
| 导入批次 | `ImportBatch` 记录 fileName/format/status（uploaded→mapped→validated→committed→failed）/mapping/stats/errors |
| 模板下载 | `GET /api/datasets/import-template?format=csv|jsonl` 返回标准模板 |
| 失败样本导入 | `POST /api/datasets/import-failed-samples`：选实验运行 → 勾选失败样本 → 转为数据集版本 |
| 线上脱敏导入 | 预留入口 + 手动 JSONL 上传 |

### 3.2 评分器管理模块

评分器分两类：结果质量评分器（语义评分）与规则评分器（硬性规则）。

**结果质量评分器（QualityEvaluator）**
- 一次 Judge 模型调用返回全部维度 1-4 分。
- 维度（ScoreDimension）配置项：名称、说明、评测对象（output/trace/output_and_trace）、评分方式（model/human/model_then_human）、权重（合计 100%）、四级含义（1/2/3/4 文本）、通过分、关键门槛开关、理由/证据必填开关。
- Judge 配置：agentId、provider、modelId、提示词版本（随评分器版本固化）。
- 实时校验：权重合计=100%、四级标准非空、维度名唯一；底部实时预览评分表。

**规则评分器（RuleEvaluator）**
- 8 种规则类型：禁止内容（forbidden_content）、必含关键词（required_terms）、格式检查（format_check）、必填字段（required_fields）、工具要求（tool_requirement）、延迟（latency）、Token 预算（token_budget）、成本预算（cost_budget）。
- 每种规则类型独立参数表单（关键词列表、正则、字段列表、工具名、阈值等）。
- 确定性执行，快速失败标记。

**版本固化**：评分器每次编辑生成新版本；任务/标准引用创建时快照（QualitySnapshot/RuleSnapshot），历史结果可复现。

### 3.3 评测标准管理模块（评分表）

- 主体为评分表：表格行 = 维度，列 = 评分方式、权重、通过分、关键门槛、四级标准（悬停/展开）。
- 支持选择质量评分器后继承其维度，标准级可覆盖权重/通过分（`dimensionOverrides`）。
- 附加规则区：勾选要执行的规则评分器。
- 综合通过线：1-4 制步进（如 ≥3.0）。
- 人工审核触发条件（`reviewTriggers`）：关键门槛失败 / AI 置信度低于阈值 / 人工裁决比例 / 抽检比例。
- 编辑即产生新版本，运行中实验引用创建时快照。

### 3.4 评测任务模块

- 任务 = 目标 Agent（pi-agent.yaml 路径 + agentId）+ 数据集版本 + 评测标准 + 执行协议（并发数、每样本重复次数）。
- Agent 目标发现：扫描目录树找 `pi-agent.yaml`，列出可用 agentId 供选择（`discoverAgents`）。
- 任务快照：创建时固化 Agent 定义、标准定义 hash、Judge 配置，保证可复现。
- 任务 CRUD + 运行入口。

### 3.5 执行引擎模块

- 实验（ExperimentRun）：快照任务与目标定义，为每个样本 × 重复次数创建 SampleRun。
- SampleRun 状态机：queued → preparing → generating → generated → scoring → completed；启动时自动恢复未完成任务（断点续跑）。
- Custom Agent Adapter：用 pi-agent.yaml 创建真实 Custom Agent 运行时，一个样本的所有轮次在一个持久会话内执行；保存 Agent 产物引用、归一化 trace 事件、token/成本、结果、错误。
- 并发控制：`withConcurrency` 限制并行样本数。
- 过程指标：从 trace 计算工具/MCP/子 Agent 活动、调用次数、成功率、完成率、端到端延迟。
- 执行失败样本：不进模型评分，结论为「执行失败」，与质量不通过分开统计。

### 3.6 评分引擎模块

- 评分流程拆分两条链：
  - `runRuleEvaluators`：硬规则快速执行，任一失败即标记门槛失败。
  - `runQualityJudge`：一次 Judge 调用，提示词自动渲染维度定义 + 四级标准 + 浓缩 trace，返回全维度 1-4 分 + 理由 + 置信度。
- Judge 输出解析：从模型输出提取 JSON（容错处理，支持代码块包裹/前置文本），字段缺失时回退。
- 综合分：Σ(维度分 × 权重) → 1-4 制；通过判定 = 综合分 ≥ passLine 且全部 gate 维度 ≥ 各自 passScore 且规则全过。
- 评分明细落盘：aiScores 保存 judge 快照 + 模型原始输出（rawResponse），支持事后审计。
- 重评分：ScoringRun 独立于生成，可对历史样本换标准重评分而不重跑 Agent。

### 3.7 人工审核模块

- 审核队列：按触发原因入队（gate 失败 / 置信度低 / 抽检命中 / 维度 method=model_then_human 必审）；区分待审/已审、裁决/抽检模式。
- 审核工作台：左侧队列列表，右侧审核面板：
  - 场景、环境、参考结果、Agent 回答；
  - AI 各维度评分 + 理由 + 证据 + 置信度（只读）；
  - 规则检查与过程指标摘要；
  - 与 AI 相同的评分表逐维度打 1-4 分，可引用回答/Trace 片段作证据，填审核理由；
  - 操作：提交裁决 / 跳过 / 转交 / 升级专家。
- 模式：
  - 人工裁决：写入 humanScores，重算 final（source=human/mixed）。
  - 人工抽检：仅校准记录，不改 final。
- 审核人：提交时填昵称（本地记住上次）；转交/升级 = 状态 + 备注文本，不建用户系统。
- rule / ai / human / final 四份数据独立保存（SampleAssessment）。

### 3.8 运行详情与结果展示模块

- 第一屏 = 最终结果：最终评分（X/4）、最终结论（通过/不通过/执行失败）、最终来源（rule/ai/human/mixed）、AI 初评、人工分、规则门槛失败数、评分模型信息。
- 逐维度对比表：维度 | AI 分 | 人工分 | 最终分 | 权重 | 评分原因。
- 往下依次：Agent 回答、过程指标、轨迹。
- 执行失败样本单独分类统计，不与质量不通过混同。

### 3.9 运行轨迹模块

- 归一化 Trace：sample 保留标准 trace 事件（保留 run/parent-run/session/Agent 标识）。
- Span 树投影：后端把事件合并为 Span 树 —— 用户输入 → Agent/模型信息 → 模型调用 Span → 工具/MCP Span（参数、结果摘要、耗时，start/end 合并）→ 子 Agent 父子嵌套 → 最终回答；错误/重试/超时高亮；流式消息聚合为一条；展示 Token 与成本。
- 两种视图：过程分析（默认）与原始 Trace（默认收起的 JSONL 视图）。
- 前端只渲染投影结果，投影函数在后端。

### 3.10 存储与数据迁移模块

- 单文件原子替换 JSON 数据库：全量加载到内存，变更后原子写回，进程崩溃不损坏数据。
- schema 版本号控制（EVAL_SCHEMA_VERSION=2），启动时检测并迁移。
- 迁移规则：
  - 旧规则类 evaluator → RuleEvaluator；
  - 旧 ai_rubric → 单维度 QualityEvaluator；
  - 旧 suite.dimensions → 新评分表维度；
  - 旧数据集 reference 中的 forbiddenContent 等评分配置剥离，转存为对应规则评分器；
  - 旧 Score（0-1 制）与旧二元复核 annotation 全部丢弃，历史运行保留样本/输出/trace，评分区显示「历史数据，未按新标准评分」。

### 3.11 HTTP 服务与 API 模块

REST 接口（按资源分组）：
- 状态：`GET /api/state`（全量数据库，前端状态源）
- Agent 发现：`GET /api/agents`
- 聊天：`POST /api/chat/stream`（SSE 流式，在线调试被测 Agent）
- 数据集：`POST /api/datasets`、`POST /api/datasets/validate-import`、`POST /api/datasets/import`、`POST /api/datasets/import-failed-samples`、`GET /api/datasets/import-template`、版本创建/发布
- 评分器、评测标准、任务、实验、样本评估（rule/ai/human/final 聚合）、审核裁决/抽检/跳过/转交/升级

非 REST 能力：
- SSE 事件推送（PlatformEvent）：页面实时刷新运行/评分进度。
- 静态托管：生产态由后端托管 dashboard 构建产物，`GET /` 返回 index.html（替代旧 ui.ts）。
- Agent 目录扫描：跳过 .data/.git/dist/node_modules。

### 3.12 前端应用模块（dashboard）

- 工程：Vite + React + TypeScript 独立工程；开发态 vite 代理 `/api`、`/events` 到 8791；生产态构建产物由后端托管。
- 路由/布局：侧边导航 + 8 个页面。
- 页面拆分：
  - 总览（Home）：统计卡片、入口聚合；
  - 数据集（Datasets）：列表、详情、导入向导（分步表单）、版本管理、单条补充；
  - 评分器（Evaluators）：质量评分器维度编辑器（折叠卡片 + 实时校验 + 预览）、规则评分器表单；
  - 评测标准（Standards）：评分表编辑器（表格行=维度、覆盖权重、附加规则、通过线、触发条件折叠区）；
  - 评测任务（Tasks）：任务 CRUD + 运行入口；
  - 运行记录（Runs）：运行列表 → 运行详情（最终结果首屏 → 维度对比 → 回答 → 指标 → 轨迹）；
  - 人工审核（Reviews）：队列 + 审核工作台；
  - 在线对话（Chat）：与单个 Agent 流式对话调试。
- 支撑模块：api.ts（REST 客户端封装）、types.ts（前端类型）、styles.css（样式系统）、components.tsx（通用组件）。

### 3.13 命令行工具模块（cli）

- `serve`：启动 HTTP 服务（host/port/data 文件路径）。
- `run <task-id>`：命令行运行评测任务（无界面执行）。
- `status`：查看任务/运行状态。

## 4. 关键流程串联

```
创建数据集 → 导入发布版本
创建评分器（质量 + 规则）→ 创建评测标准（评分表）
创建任务（选 Agent + 数据集版本 + 标准 + 协议）→ 运行
执行引擎：逐样本跑 Agent，产出输出/trace/指标
评分引擎：规则快速失败 + Judge 多维评分
触发条件命中 → 入人工审核队列
裁决/抽检 → 生成 final → 运行详情展示最终结果
```

## 5. 扩展方向（P2+）

- 评分一致性分析（同一维度不同样本的 AI 分波动）
- 趋势分析（跨版本/跨评分器版本对比）
- 失败聚类（按规则失败原因聚合相似失败样本）
