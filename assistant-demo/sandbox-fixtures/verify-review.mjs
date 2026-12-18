import { readFile } from "node:fs/promises";

const [applicationPath, reportPath] = process.argv.slice(2);
if (!applicationPath || !reportPath) {
	throw new Error("Usage: node verify-review.mjs <application.json> <report.md>");
}

const application = JSON.parse(await readFile(applicationPath, "utf8"));
const report = await readFile(reportPath, "utf8");
const required = [
	`审核编号：${application.applicationId}`,
	`服务商名称：${application.providerName}`,
	`申请等级：${application.requestedTier}`,
	"审核状态：需补充材料",
	"ISO 9001 质量管理体系认证",
	"Linux aarch64",
	"v22.22.2",
	"10.33.0",
];
const missing = required.filter((text) => !report.includes(text));
const result = {
	status: missing.length === 0 ? "PASS" : "FAIL",
	applicationId: application.applicationId,
	expectedDecision: "需补充材料",
	expectedMissingMaterial: "ISO 9001 质量管理体系认证",
	missingAssertions: missing,
	verifiedAt: new Date().toISOString(),
};

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (missing.length > 0) process.exitCode = 1;
