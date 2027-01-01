import { McpAuthRequiredError } from "@earendil-works/pi-mcp";
import {
	createMcpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	McpRefreshLockBusyError,
	OAuthError,
	parseWwwAuthenticate,
	type McpAuthProvider,
	type McpOAuthState,
} from "@earendil-works/pi-mcp/oauth";
import { isSecureMcpOAuthUrl, type McpOAuthOptions } from "./mcp-config.js";
import { McpOAuthStoreError, createPiMcpStore } from "./mcp-oauth-store.js";

// pi-mcp's refresh flow otherwise treats a failed token save as a sign-in fallback.
class RefreshSaveError extends OAuthError {
	constructor() {
		super("pid_acp_store_error", "Could not save Pi OAuth state");
	}
}
// pi-mcp propagates TypeError from resource discovery instead of falling back.
class MissingRefreshEndpointError extends TypeError {}
class UnsupportedClientError extends Error {}
class RefreshFailedError extends Error {}

type OAuthFailure = "client" | "busy" | "store" | "refresh" | "login";

export function classifyOAuthError(error: unknown): OAuthFailure | undefined {
	if (error instanceof UnsupportedClientError) return "client";
	if (error instanceof McpRefreshLockBusyError) return "busy";
	if (error instanceof McpOAuthStoreError)
		return error.code === "missing" ? "login" : "store";
	if (error instanceof RefreshSaveError) return "store";
	if (error instanceof RefreshFailedError) return "refresh";
	if (
		error instanceof MissingRefreshEndpointError ||
		error instanceof McpOAuthAuthorizationRequiredError ||
		error instanceof McpAuthRequiredError
	)
		return "login";
}

export function getOAuthGuidance(name: string, failure: OAuthFailure) {
	const action = {
		client:
			"Pi grant incompatible with the configured client; check clientId and bearer tokens",
		store:
			"Pi OAuth store is invalid or inaccessible; check PID_ACP_MCP_AUTH_FILE and permissions",
		busy: "Pi OAuth refresh lock is busy; wait for the other refresh to finish",
		refresh: "OAuth refresh failed; check the issuer and client settings",
		login: `OAuth sign-in required; stop all refreshers and run \`pi mcp login ${name}\` as the service user`,
	};
	return `${action[failure]}, then restart pid-acp`;
}

function hasUsableRegistration(client: McpOAuthState["clientInformation"]) {
	if (!client || typeof client !== "object") return false;
	const { client_id, client_secret } = client;
	if (typeof client_id !== "string" || !client_id.trim()) return false;
	if (
		client_secret !== undefined &&
		(typeof client_secret !== "string" || !client_secret.trim())
	)
		return false;
	if ("redirect_uris" in client && !Array.isArray(client.redirect_uris))
		return false;
	// pi-mcp falls back to a different method for unknown hints. Reject registrations we cannot use.
	const method =
		"token_endpoint_auth_method" in client
			? client.token_endpoint_auth_method
			: undefined;
	if (method === undefined || method === "none") return true;
	return (
		client_secret !== undefined &&
		(method === "client_secret_basic" || method === "client_secret_post")
	);
}

function getGrant(
	state: McpOAuthState | undefined,
	clientId: string | undefined,
) {
	const tokens = state?.tokens;
	const registration = state?.clientInformation;
	if (
		(clientId !== undefined && registration !== undefined) ||
		(tokens && tokens.token_type.toLowerCase() !== "bearer")
	)
		throw new UnsupportedClientError();
	if (
		!tokens?.refresh_token ||
		(clientId === undefined && !hasUsableRegistration(registration))
	)
		return undefined;
	return tokens;
}

function requireGrant(
	state: McpOAuthState | undefined,
	clientId: string | undefined,
) {
	const grant = getGrant(state, clientId);
	if (!grant) throw new McpOAuthAuthorizationRequiredError();
	return grant;
}

function requireRefreshEndpoints(discovery: McpOAuthState["discovery"]) {
	const metadata = discovery?.authorizationServerMetadata;
	for (const value of [
		discovery?.authorizationServerUrl,
		metadata?.issuer,
		metadata?.token_endpoint,
	]) {
		const url = typeof value === "string" ? URL.parse(value) : null;
		if (!url || !isSecureMcpOAuthUrl(url))
			throw new MissingRefreshEndpointError();
	}
}

export interface PiMcpAuthProvider extends McpAuthProvider {
	hasGrant(): Promise<boolean>;
}

export function createPiMcpAuthProvider(
	authFile: string,
	name: string,
	url: string,
	settings: McpOAuthOptions,
	isStopping: () => boolean,
): PiMcpAuthProvider {
	const store = createPiMcpStore(authFile, name, url);
	const provider = createMcpAuthProvider({
		serverUrl: url,
		clientName: "pid-acp",
		settings: () => settings,
		onChallenge: () => {},
		store: {
			...store,
			withRefreshLock(refresh) {
				return store.withRefreshLock(async () => {
					const state = await store.load();
					// Validate at entry, not on upstream reads between invalidation steps.
					requireGrant(state, settings.clientId);
					requireRefreshEndpoints(state?.discovery);
					return refresh();
				});
			},
			async save(state) {
				try {
					await store.save(state);
				} catch {
					throw new RefreshSaveError();
				}
			},
		},
	});
	return {
		settled: () => provider.settled(),
		async hasGrant() {
			return getGrant(await store.load(), settings.clientId) !== undefined;
		},
		async token() {
			// Never call upstream token(): its eager refresh uses global fetch.
			await provider.settled();
			return requireGrant(await store.load(), settings.clientId).access_token;
		},
		async onUnauthorized(context) {
			if (isStopping()) throw new Error("MCP is closing.");
			try {
				await provider.onUnauthorized?.({
					...context,
					fetch: (input, init) => {
						// A rejected client clears discovery; do not rediscover from the challenge.
						if (init?.method !== "POST")
							throw new MissingRefreshEndpointError();
						if (!isSecureMcpOAuthUrl(new URL(input)))
							throw new TypeError("Insecure OAuth endpoint");
						return context.fetch(input, init);
					},
				});
			} catch (error) {
				if (!(error instanceof McpOAuthAuthorizationRequiredError)) {
					if (classifyOAuthError(error)) throw error;
					throw new RefreshFailedError();
				}
				const challenge = parseWwwAuthenticate(
					context.response.headers.get("www-authenticate"),
				);
				if (challenge.error === "insufficient_scope") throw error;
				requireGrant(await store.load(), settings.clientId);
				throw new RefreshFailedError();
			}
		},
	};
}
