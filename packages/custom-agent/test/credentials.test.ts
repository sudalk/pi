import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PiAuthJsonCredentialStore } from "../src/credentials.ts";

describe("PiAuthJsonCredentialStore", () => {
	it("reads API-key credentials from the Coding Agent auth file", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-auth-"));
		const authPath = join(root, "auth.json");
		await writeFile(authPath, JSON.stringify({ deepseek: { type: "api_key", key: "test-key" } }));
		const store = new PiAuthJsonCredentialStore(authPath);
		expect(await store.read("deepseek")).toEqual({ type: "api_key", key: "test-key", env: undefined });
		expect(await store.list()).toEqual([{ providerId: "deepseek", type: "api_key" }]);
	});

	it("persists credential refreshes and deletions", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-auth-refresh-"));
		const authPath = join(root, "auth.json");
		const original = { type: "oauth" as const, refresh: "refresh-1", access: "access-1", expires: 1 };
		await writeFile(authPath, JSON.stringify({ provider: original }));
		const store = new PiAuthJsonCredentialStore(authPath);
		const refreshed = { type: "oauth" as const, refresh: "refresh-2", access: "access-2", expires: 2 };
		expect(
			await store.modify("provider", async (current) => (current?.type === "oauth" ? refreshed : undefined)),
		).toEqual(refreshed);
		expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({ provider: refreshed });
		await store.delete("provider");
		expect(await store.read("provider")).toBeUndefined();
	});
});
