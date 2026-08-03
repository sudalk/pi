import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { migrateLegacyDatabase } from "./migrate.ts";
import { EVAL_SCHEMA_VERSION, type EvalDatabase } from "./types.ts";

function emptyDatabase(): EvalDatabase {
	return {
		schemaVersion: EVAL_SCHEMA_VERSION,
		datasets: [],
		importBatches: [],
		evaluators: [],
		suites: [],
		tasks: [],
		experiments: [],
		samples: [],
		scoringRuns: [],
		assessments: [],
		reviewItems: [],
	};
}

function validateDatabase(value: unknown): EvalDatabase {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return emptyDatabase();
	const candidate = value as Partial<EvalDatabase>;
	if (candidate.schemaVersion !== EVAL_SCHEMA_VERSION) return migrateLegacyDatabase(value);
	return {
		schemaVersion: EVAL_SCHEMA_VERSION,
		datasets: Array.isArray(candidate.datasets) ? candidate.datasets : [],
		importBatches: Array.isArray(candidate.importBatches) ? candidate.importBatches : [],
		evaluators: Array.isArray(candidate.evaluators) ? candidate.evaluators : [],
		suites: Array.isArray(candidate.suites) ? candidate.suites : [],
		tasks: Array.isArray(candidate.tasks) ? candidate.tasks : [],
		experiments: Array.isArray(candidate.experiments) ? candidate.experiments : [],
		samples: Array.isArray(candidate.samples) ? candidate.samples : [],
		scoringRuns: Array.isArray(candidate.scoringRuns) ? candidate.scoringRuns : [],
		assessments: Array.isArray(candidate.assessments) ? candidate.assessments : [],
		reviewItems: Array.isArray(candidate.reviewItems) ? candidate.reviewItems : [],
	};
}

export class JsonEvalStore {
	private database: EvalDatabase | undefined;
	private writeChain: Promise<void> = Promise.resolve();
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	async read(): Promise<EvalDatabase> {
		if (!this.database) {
			let raw: string | undefined;
			try {
				raw = await readFile(this.path, "utf8");
			} catch (error: unknown) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
					this.database = emptyDatabase();
					return structuredClone(this.database);
				}
				throw error;
			}
			const parsed: unknown = JSON.parse(raw);
			const isLegacy =
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed) &&
				(parsed as Partial<EvalDatabase>).schemaVersion !== EVAL_SCHEMA_VERSION;
			if (isLegacy) {
				await writeFile(`${this.path}.v1.bak`, raw, "utf8");
				this.database = validateDatabase(parsed);
				await this.writeDatabase(this.database);
			} else {
				this.database = validateDatabase(parsed);
			}
		}
		return structuredClone(this.database);
	}

	async update<T>(mutate: (database: EvalDatabase) => T | Promise<T>): Promise<T> {
		let resolveResult: ((value: T) => void) | undefined;
		let rejectResult: ((reason: unknown) => void) | undefined;
		const result = new Promise<T>((resolve, reject) => {
			resolveResult = resolve;
			rejectResult = reject;
		});
		this.writeChain = this.writeChain
			.catch(() => {})
			.then(async () => {
				try {
					await this.read();
					const value = await mutate(this.database!);
					await this.writeDatabase(this.database!);
					resolveResult!(value);
				} catch (error) {
					rejectResult!(error);
				}
			});
		await this.writeChain;
		return await result;
	}

	private async writeDatabase(database: EvalDatabase): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(temporary, `${JSON.stringify(database, null, 2)}\n`, "utf8");
		await rename(temporary, this.path);
	}
}
