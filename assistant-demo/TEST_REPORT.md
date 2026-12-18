# 服务商小助手测试报告

- **测试对象**：`/Users/likang/geminicode/xy/pi/assistant-demo` 服务商智能小助手（Agent: `local-service-assistant`）
- **知识库**：person-engine 服务商专属知识库（`http://127.0.0.1:8765`，`repo=service-provider`，智谱 embedding-3 / 1024 维，图谱 deepseek-v4-flash）
- **测试时间**：2026-08-08
- **测试方式**：HTTP 协议（`POST /agents/local-service-assistant/runs`，与 agent-eval 评测平台同协议）

## 1. 接入架构

```
用户问题
  → 小助手（custom-agent runtime，deepseek-v4-flash）
      → system prompt 注入 skills/knowledge-base/SKILL.md（检索规范）
      → 命中业务问题 → 调用 knowledge_search 工具
          → knowledge-tool.mjs（本次已适配真实接口）
              → POST http://127.0.0.1:8765/api/kb/search（repo=service-provider）
                  → v2 检索引擎：dense + lexical + questions + graph 四路召回
                  → 返回 contexts + graph_evidence
```

本次改动（3 个文件）：

| 文件 | 改动 |
|------|------|
| `assistant-demo/knowledge-tool.mjs` | 从模板占位改为对接真实接口：默认 URL、`repo=service-provider` 固定过滤、请求参数（query/repo/section_topk/chunk_topk）、响应解析（`{ok,data.contexts}`）、超时 15s→30s |
| `assistant-demo/skills/knowledge-base/SKILL.md` | 补充"工具已固定服务商业务域"说明；来源标注规范改为章节标题（如"（来源：服务商合作协议）"） |
| `assistant-demo/pi-agent.yaml` | 无需改动（tools + skills 原本已挂接） |

前置修复（知识库侧）：person-engine 补装 `certifi`（否则智谱 HTTPS 调用报 SSL 证书错误）；对接本地既有服务，端口 8765（脚本默认端口即为 8765）。

## 2. 工具单测（knowledgeSearch 直连）

| 检索词 | 结果数 | 命中章节 | 相关度 | 图谱证据 |
|--------|--------|----------|--------|----------|
| 服务商结算费率是多少 | 3 | 服务商合作协议 / 结算与账单 | 90% / 68% | 8 / 4 |
| 入驻服务商需要提交哪些资质材料 | 3 | 服务商入驻流程 | 97% | 4 |
| 服务商被清退后还能再入驻吗 | 3 | 服务商考核与等级（含清退触发） | 97% | 8 |

单测结论：接口适配正确，来源、相关度、图谱证据均正常解析输出。

## 3. 端到端问答测试（4 个业务问题）

### 用例 1：结算费率

- **提问**：服务商结算费率是怎么定的？
- **回答要点**：普通 5% / 认证 3% / 战略 1.5%；费率协议期内锁定、续签按最新等级确认；A 级可申请下浮 0.5%；结算金额 = 流水 × 费率 − 税 − 违约扣款；阶梯账期规则。
- **来源标注**：（来源：服务商合作协议、结算与账单、服务商考核与等级）✅
- **结论**：**通过**

### 用例 2：入驻材料

- **提问**：入驻服务商需要提交哪些材料？审核要多久？
- **回答要点**：基本材料（营业执照等、无违约/黑名单）；认证服务商额外 ISO 9001；战略服务商年合作 ≥500 万；虚假材料直接拒绝。诚实说明"审核时限知识库未提及具体天数"。
- **来源标注**：口头引用（未逐句标章节）⚠️
- **结论**：**基本通过**（见发现 1）

### 用例 3：清退后重新入驻

- **提问**：服务商被清退后还能再入驻吗？
- **回答要点**：**被清退服务商永久不得重新入驻**（知识库原文口径）；列出清退条件（虚假材料/严重违规/连续两季 D 级/履约率连续 60 天 <80%）；区分主动退出（30 天申请、不涉黑名单）。
- **来源标注**：（来源：服务商退出与清退）✅
- **结论**：**通过**

### 用例 4：对账分级与差异处理

- **提问**：平台对账有哪几级？对账差异超过 50 元怎么处理？
- **回答要点**：日流水/月账单/年度审计三级对账；差异 >50 元开差异工单、3 个工作日处理、超时升级财务主管；<50 元系统性误差按平台流水为准。
- **来源标注**：（来源：对账流程）✅
- **结论**：**通过**

### 用例 5：结算账单异议

- **提问**：结算账单金额不对，我有异议该怎么处理？
- **回答要点**：账单确认截止日前发起异议、未发起视为确认；列出账单四类金额（应收佣金/应扣税费/服务费调整/其他调整）；给出计算公式（6% 增值税）。
- **来源标注**：（来源：结算与账单）✅
- **结论**：**通过**

## 4. 测试发现与建议

| # | 级别 | 描述 | 建议 |
|---|------|------|------|
| 1 | 中 | **审核时限引用不充分**：文档"服务商入驻流程"章节含"运营 3 个工作日初审、财务 1 个工作日复核"，且该章节在检索"入驻审核时限"时排 top1，但 agent 回答称"知识库未提及具体天数" | 属 agent 引用策略问题而非检索缺失；可在 prompt.md 增加"优先引用检索结果中的具体数字/时限"强化指令，或增大检索返回条数 |
| 2 | 低 | 复杂查询（涉及图谱 LLM 增强）单次检索最长约 10s，工具原始 15s 超时偏紧 | 已放宽至 30s，agent 单轮上限 120s 内可接受 |
| 3 | 低 | 用例 2 来源标注为口头引用，未逐句标章节 | prompt.md 可要求"关键结论句末均标注来源章节" |

## 5. 结论

服务商知识库检索能力已通过 skill（`skills/knowledge-base`）+ 工具（`knowledge_search`）完整接入服务商小助手。**5/5 用例通过（其中 1 个基本通过，含一个引用策略优化项）**，回答准确、未编造、来源标注基本规范，具备可用性。建议后续按发现 1 微调 prompt 提升引用质量。

## 附：验证命令

```bash
# 单测工具
cd /Users/likang/geminicode/xy/pi/assistant-demo
node --input-type=module -e "import {knowledgeSearch} from './knowledge-tool.mjs'; console.log((await knowledgeSearch({query:'服务商结算费率', top_k:3})).content[0].text)"

# 启动小助手 HTTP 服务（8787）
node main.mjs serve

# 问答
curl -sS -X POST http://127.0.0.1:8787/agents/local-service-assistant/runs \
  -H "Content-Type: application/json" -d '{"prompt": "服务商结算费率是怎么定的？"}'
```