import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isMainModule } from "../src/cli.ts";

describe("custom agent CLI", () => {
	it("recognizes an npm-style symbolic link as the executable entrypoint", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-custom-agent-cli-"));
		const target = join(root, "cli.js");
		const entrypoint = join(root, "pi-agent");
		await writeFile(target, "");
		await symlink(target, entrypoint);

		expect(isMainModule(pathToFileURL(target).href, entrypoint)).toBe(true);
	});
});
