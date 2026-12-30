import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	type McpOAuthServerStore,
	type McpOAuthState,
	McpRefreshLockBusyError,
} from "@earendil-works/pi-mcp/oauth";
import lockfile from "proper-lockfile";

type StoreErrorCode =
	| "missing"
	| "unsafe-location"
	| "invalid-state"
	| "identity-mismatch"
	| "io";

export class McpOAuthStoreError extends Error {
	constructor(readonly code: StoreErrorCode) {
		super(code);
		this.name = "McpOAuthStoreError";
	}
}

function getErrorCode(error: unknown) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

function sanitizeStoreError(error: unknown): McpOAuthStoreError {
	return error instanceof McpOAuthStoreError
		? error
		: new McpOAuthStoreError("io");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const protocol = URL.parse(value)?.protocol;
	return protocol === "https:" || protocol === "http:";
}

function isNonemptyString(value: unknown) {
	return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown) {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function hasValidTokens(tokens: unknown): boolean {
	if (!isRecord(tokens)) return false;
	const { access_token, token_type, refresh_token, scope } = tokens;
	return (
		isNonemptyString(access_token) &&
		isNonemptyString(token_type) &&
		(refresh_token === undefined || isNonemptyString(refresh_token)) &&
		(scope === undefined || typeof scope === "string")
	);
}

// pi-mcp consumes cached JSON as typed state, without parsing the fields it uses.
function hasRefreshDiscovery(discovery: unknown): boolean {
	if (!isRecord(discovery) || !isHttpUrl(discovery.authorizationServerUrl))
		return false;
	const { authorizationServerMetadata: issuer, resourceMetadata: resource } =
		discovery;
	if (issuer !== undefined) {
		if (!isRecord(issuer) || !isHttpUrl(issuer.token_endpoint)) return false;
		const methods = issuer.token_endpoint_auth_methods_supported;
		if (methods !== undefined && !isStringArray(methods)) return false;
	}
	if (resource === undefined) return true;
	if (!isRecord(resource) || !isHttpUrl(resource.resource)) return false;
	return (
		resource.scopes_supported === undefined ||
		isStringArray(resource.scopes_supported)
	);
}

function validateState(
	value: unknown,
	serverUrl: string,
): asserts value is McpOAuthState {
	if (!isRecord(value) || typeof value.serverUrl !== "string")
		throw new McpOAuthStoreError("invalid-state");
	if (value.serverUrl !== serverUrl)
		throw new McpOAuthStoreError("identity-mismatch");
	const { tokens, discovery } = value;
	if (
		(tokens !== undefined && !hasValidTokens(tokens)) ||
		(discovery !== undefined && !hasRefreshDiscovery(discovery))
	)
		throw new McpOAuthStoreError("invalid-state");
}

function parseStates(bytes: Buffer): Record<string, unknown> {
	try {
		const states: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
		);
		if (isRecord(states)) return states;
	} catch {}
	throw new McpOAuthStoreError("invalid-state");
}

function readServerState(
	states: Record<string, unknown>,
	key: string,
	serverUrl: string,
): McpOAuthState | undefined {
	if (!Object.hasOwn(states, key)) return undefined;
	const state = states[key];
	validateState(state, serverUrl);
	return state;
}

function mergeServerState(current: McpOAuthState, state: McpOAuthState) {
	const next = { ...current, ...state };
	// Only Pi login can set discovery metadata. A challenge may invalidate it, never replace it.
	if (state.discovery !== undefined) next.discovery = current.discovery;
	for (const field of [
		"tokens",
		"tokensExpireAt",
		"discovery",
		"codeVerifier",
		"oauthState",
		"clientInformation",
	] as const) {
		if (state[field] === undefined) delete next[field];
	}
	return next;
}

export function isPiMcpAuthFile(path: string): boolean {
	return (
		isAbsolute(path) &&
		resolve(path) === path &&
		basename(path) === "mcp-auth.json" &&
		!path.includes("\0")
	);
}

function isPrivate(stats: Stats): boolean {
	return (stats.mode & 0o077) === 0 && stats.uid === process.getuid?.();
}

function requirePrivateFile(stats: Stats) {
	if (!stats.isFile() || stats.nlink !== 1 || !isPrivate(stats))
		throw new McpOAuthStoreError("unsafe-location");
}

async function hasPrivateAuthFile(authFile: string): Promise<boolean> {
	const directory = dirname(authFile);
	try {
		const dir = await lstat(directory);
		if (
			!dir.isDirectory() ||
			!isPrivate(dir) ||
			(await realpath(directory)) !== directory
		)
			throw new McpOAuthStoreError("unsafe-location");
		requirePrivateFile(await lstat(authFile));
		return true;
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return false;
		throw sanitizeStoreError(error);
	}
}

async function withAuthFileLock<T>(
	authFile: string,
	use: (assertAuthLockHeld: () => void) => Promise<T>,
): Promise<T> {
	let compromised = false;
	const assertAuthLockHeld = () => {
		if (compromised) throw new McpOAuthStoreError("io");
	};
	// Match Pi’s realpath lock and ten attempts 20 ms apart.
	const release = await lockfile.lock(authFile, {
		retries: { retries: 9, factor: 1, minTimeout: 20, maxTimeout: 20 },
		onCompromised: () => {
			compromised = true;
		},
	});
	try {
		const result = await use(assertAuthLockHeld);
		assertAuthLockHeld();
		return result;
	} finally {
		await release().catch((error) => {
			if (!compromised) throw error;
		});
	}
}

// Match Pi CLI's per-server refresh lease and retry window.
const refreshStaleMs = 20_000;
const refreshWaitMs = 25_000;
const refreshRetryMs = 100;

async function withServerRefreshLock<T>(
	target: string,
	use: () => Promise<T>,
): Promise<T> {
	let release: () => Promise<void>;
	try {
		release = await lockfile.lock(target, {
			realpath: false,
			stale: refreshStaleMs,
			retries: {
				retries: refreshWaitMs / refreshRetryMs,
				factor: 1,
				minTimeout: refreshRetryMs,
				maxTimeout: refreshRetryMs,
			},
			onCompromised: () => {},
		});
	} catch (error) {
		if (getErrorCode(error) === "ELOCKED") throw new McpRefreshLockBusyError();
		throw sanitizeStoreError(error);
	}
	try {
		return await use();
	} finally {
		await release().catch(() => undefined);
	}
}

async function readStates(authFile: string) {
	const file = await open(
		authFile,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		requirePrivateFile(await file.stat());
		return parseStates(await file.readFile());
	} finally {
		await file.close();
	}
}

async function withAuthFile<T>(
	authFile: string,
	transact: (
		states: Record<string, unknown>,
		assertAuthLockHeld: () => void,
	) => T | Promise<T>,
): Promise<T | undefined> {
	if (!(await hasPrivateAuthFile(authFile))) return undefined;
	try {
		return await withAuthFileLock(authFile, async (assertAuthLockHeld) =>
			transact(await readStates(authFile), assertAuthLockHeld),
		);
	} catch (error) {
		throw sanitizeStoreError(error);
	}
}

async function writeStates(
	authFile: string,
	bytes: Buffer,
	assertAuthLockHeld: () => void,
) {
	const temporary = `${authFile}.${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(bytes);
			await file.sync();
		} finally {
			await file.close();
		}
		assertAuthLockHeld();
		await rename(temporary, authFile);
	} catch (error) {
		await unlink(temporary).catch(() => undefined);
		throw error;
	}

	const directory = await open(
		dirname(authFile),
		constants.O_RDONLY | constants.O_DIRECTORY,
	);
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

export function createPiMcpStore(
	authFile: string,
	name: string,
	url: string,
): McpOAuthServerStore {
	if (!isPiMcpAuthFile(authFile))
		throw new McpOAuthStoreError("unsafe-location");
	// pi-mcp validated the configured name and URL before binding this server.
	const serverUrl = new URL(url).href;
	const key = `${mcpNamespace(name)}|${serverUrl}`;
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
	const refreshTarget = join(dirname(authFile), `mcp-auth-refresh-${hash}`);

	return {
		load: () =>
			withAuthFile(authFile, (states) =>
				readServerState(states, key, serverUrl),
			),
		async save(state) {
			validateState(state, serverUrl);
			const saved = await withAuthFile(
				authFile,
				async (states, assertAuthLockHeld) => {
					const current = readServerState(states, key, serverUrl);
					if (!current) return false;
					const next = { ...states, [key]: mergeServerState(current, state) };
					const bytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`);
					await writeStates(authFile, bytes, assertAuthLockHeld);
					return true;
				},
			);
			if (!saved) throw new McpOAuthStoreError("missing");
		},
		async withRefreshLock(use) {
			if (!(await hasPrivateAuthFile(authFile)))
				throw new McpOAuthStoreError("missing");
			return withServerRefreshLock(refreshTarget, use);
		},
	};
}
