import {
	createInMemorySessionStore,
	createJsonlSessionStore,
	createSessionRepository,
	type JsonlSessionMetadata,
	NodeExecutionEnv,
	type Session,
	type SessionMetadata,
} from "@earendil-works/pi-agent-core/node";
import { CustomAgentError } from "./errors.ts";
import type { CustomSessionStore, SessionBinding, SessionDescriptor } from "./types.ts";

function sessionBinding(metadata: Record<string, unknown> | undefined, cwd: string): SessionBinding | undefined {
	if (!metadata) return undefined;
	const agentId = metadata.agentId;
	const definitionHash = metadata.definitionHash;
	if (typeof agentId !== "string" || typeof definitionHash !== "string") return undefined;
	return { agentId, definitionHash, cwd };
}

export class InMemoryCustomSessionStore implements CustomSessionStore {
	private readonly store = createInMemorySessionStore();
	private readonly repository = createSessionRepository({ store: this.store });
	private readonly descriptors = new Map<string, SessionDescriptor>();
	private readonly bindings = new Map<string, SessionBinding>();

	async create(options: {
		cwd: string;
		id?: string;
		parentSessionId?: string;
		metadata?: Record<string, unknown>;
	}): Promise<Session> {
		const session = await this.repository.create({ id: options.id });
		const metadata = await session.getMetadata();
		this.descriptors.set(metadata.id, {
			id: metadata.id,
			createdAt: metadata.createdAt,
			cwd: options.cwd,
			parentSessionId: options.parentSessionId,
		});
		const binding = sessionBinding(options.metadata, options.cwd);
		if (binding) this.bindings.set(metadata.id, binding);
		return session;
	}

	async open(id: string): Promise<Session> {
		return await this.repository.open(await this.find(id));
	}

	async fork(
		parentSessionId: string,
		options: { cwd: string; id?: string; metadata?: Record<string, unknown> },
	): Promise<Session> {
		const session = await this.repository.fork(await this.find(parentSessionId), { id: options.id });
		const metadata = await session.getMetadata();
		this.descriptors.set(metadata.id, {
			id: metadata.id,
			createdAt: metadata.createdAt,
			cwd: options.cwd,
			parentSessionId,
		});
		const parentBinding = this.bindings.get(parentSessionId);
		const binding =
			sessionBinding(options.metadata, options.cwd) ??
			(parentBinding ? { ...parentBinding, cwd: options.cwd } : undefined);
		if (binding) this.bindings.set(metadata.id, binding);
		return session;
	}

	async getBinding(id: string): Promise<SessionBinding | undefined> {
		await this.find(id);
		return this.bindings.get(id);
	}

	async list(): Promise<SessionDescriptor[]> {
		return [...this.descriptors.values()];
	}

	async dispose(): Promise<void> {
		await this.store[Symbol.asyncDispose]();
		this.descriptors.clear();
		this.bindings.clear();
	}

	private async find(id: string): Promise<SessionMetadata> {
		const metadata = (await this.repository.list()).find((candidate) => candidate.id === id);
		if (!metadata) throw new CustomAgentError("session_not_found", `Unknown session: ${id}`);
		return metadata;
	}
}

export class JsonlCustomSessionStore implements CustomSessionStore {
	private readonly env: NodeExecutionEnv;
	private readonly store;
	private readonly repository;

	constructor(options: { cwd: string; sessionsDirectory: string }) {
		this.env = new NodeExecutionEnv({ cwd: options.cwd });
		this.store = createJsonlSessionStore({ fs: this.env, sessionsRoot: options.sessionsDirectory });
		this.repository = createSessionRepository({ store: this.store });
	}

	async create(options: {
		cwd: string;
		id?: string;
		parentSessionId?: string;
		metadata?: Record<string, unknown>;
	}): Promise<Session> {
		const parent = options.parentSessionId ? await this.find(options.parentSessionId) : undefined;
		return await this.repository.create({
			cwd: options.cwd,
			id: options.id,
			metadata: options.metadata,
			parentSessionPath: parent?.path,
		});
	}

	async open(id: string): Promise<Session> {
		return await this.repository.open(await this.find(id));
	}

	async fork(
		parentSessionId: string,
		options: { cwd: string; id?: string; metadata?: Record<string, unknown> },
	): Promise<Session> {
		const parent = await this.find(parentSessionId);
		return await this.repository.fork(parent, {
			cwd: options.cwd,
			id: options.id,
			metadata: options.metadata,
			parentSessionPath: parent.path,
		});
	}

	async getBinding(id: string): Promise<SessionBinding | undefined> {
		const metadata = await this.find(id);
		return sessionBinding(metadata.metadata, metadata.cwd);
	}

	async list(): Promise<SessionDescriptor[]> {
		const metadata = await this.repository.list();
		const pathToId = new Map(metadata.map((entry) => [entry.path, entry.id]));
		return metadata.map((entry) => ({
			id: entry.id,
			createdAt: entry.createdAt,
			cwd: entry.cwd,
			parentSessionId: entry.parentSessionPath ? pathToId.get(entry.parentSessionPath) : undefined,
		}));
	}

	async dispose(): Promise<void> {
		await this.store[Symbol.asyncDispose]();
		await this.env.cleanup();
	}

	private async find(id: string): Promise<JsonlSessionMetadata> {
		const metadata = (await this.repository.list()).find((candidate) => candidate.id === id);
		if (!metadata) throw new CustomAgentError("session_not_found", `Unknown session: ${id}`);
		return metadata;
	}
}
