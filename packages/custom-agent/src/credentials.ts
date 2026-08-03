import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";

type AuthStorageData = Record<string, Credential>;

function defaultAuthPath(): string {
	return join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");
}

function credentialFromValue(value: unknown): Credential | undefined {
	if (!value || typeof value !== "object" || !("type" in value)) return undefined;
	if (value.type === "api_key") {
		const key = "key" in value && typeof value.key === "string" ? value.key : undefined;
		const env =
			"env" in value && value.env && typeof value.env === "object" && !Array.isArray(value.env)
				? Object.fromEntries(
						Object.entries(value.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
					)
				: undefined;
		return { type: "api_key", key, env };
	}
	if (
		value.type === "oauth" &&
		"refresh" in value &&
		typeof value.refresh === "string" &&
		"access" in value &&
		typeof value.access === "string" &&
		"expires" in value &&
		typeof value.expires === "number"
	) {
		return value as Credential;
	}
	return undefined;
}

/** Credential store compatible with the Coding Agent auth file and lock protocol. */
export class PiAuthJsonCredentialStore implements CredentialStore {
	private readonly authPath: string;

	constructor(authPath = defaultAuthPath()) {
		this.authPath = authPath;
	}

	async read(providerId: string): Promise<Credential | undefined> {
		return (await this.readAll())[providerId];
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return Object.entries(await this.readAll()).map(([providerId, credential]) => ({
			providerId,
			type: credential.type,
		}));
	}

	async modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
	): Promise<Credential | undefined> {
		return await this.withLock(async (data) => {
			const current = data[providerId];
			const next = await fn(current);
			if (next === undefined) return { result: current };
			return { result: next, next: { ...data, [providerId]: next } };
		});
	}

	async delete(providerId: string): Promise<void> {
		await this.withLock(async (data) => {
			if (!(providerId in data)) return { result: undefined };
			const next = { ...data };
			delete next[providerId];
			return { result: undefined, next };
		});
	}

	private async readAll(): Promise<AuthStorageData> {
		return await this.withLock(async (data) => ({ result: data }));
	}

	private async readUnlocked(): Promise<AuthStorageData> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(this.authPath, "utf8"));
		} catch (error: unknown) {
			if (this.errorCode(error) === "ENOENT") return {};
			throw error;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return Object.fromEntries(
			Object.entries(parsed)
				.map(([providerId, credential]) => [providerId, credentialFromValue(credential)] as const)
				.filter((entry): entry is [string, Credential] => entry[1] !== undefined),
		);
	}

	private async ensureFile(): Promise<void> {
		await mkdir(dirname(this.authPath), { recursive: true, mode: 0o700 });
		try {
			await writeFile(this.authPath, "{}\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
		} catch (error: unknown) {
			if (this.errorCode(error) !== "EEXIST") throw error;
		}
	}

	private async withLock<T>(
		fn: (data: AuthStorageData) => Promise<{ result: T; next?: AuthStorageData }>,
	): Promise<T> {
		await this.ensureFile();
		let compromised: Error | undefined;
		const release = await lockfile.lock(this.authPath, {
			realpath: false,
			retries: { retries: 10, factor: 2, minTimeout: 100, maxTimeout: 10000, randomize: true },
			stale: 30000,
			onCompromised: (error) => {
				compromised = error;
			},
		});
		try {
			if (compromised) throw compromised;
			const { result, next } = await fn(await this.readUnlocked());
			if (compromised) throw compromised;
			if (next !== undefined) {
				await writeFile(this.authPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
				await chmod(this.authPath, 0o600);
			}
			if (compromised) throw compromised;
			return result;
		} finally {
			await release().catch(() => {});
		}
	}

	private errorCode(error: unknown): string | undefined {
		return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
	}
}
