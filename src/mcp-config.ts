import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	mcpNamespace,
	validateMcpServerConfig,
	type McpOAuthConfig,
	type McpHttpServerConfig,
	type McpStdioServerConfig,
	type StdioTransportOptions,
} from "@earendil-works/pi-mcp";

export type McpConfigPath = { path: string; required: boolean };
type McpExposure = "codemode" | "hidden";

export type McpOAuthOptions = Pick<
	McpOAuthConfig,
	"clientId" | "scope" | "callbackPort" | "callbackUrl"
>;
export type McpServerConfig = Readonly<
	{
		name: string;
		exposure: McpExposure;
		toolExposure?: Record<string, McpExposure>;
	} & (
		| (McpStdioServerConfig & { type: "stdio"; inheritEnv?: boolean })
		| (McpHttpServerConfig & { type: "http"; oauth?: McpOAuthOptions })
	)
>;

export type McpServerEntry = {
	readonly config: McpServerConfig;
	readonly disabledReason?: string;
};

export type McpConfiguration = {
	servers: McpServerEntry[];
	oauthFile?: string;
};

export class McpConfigurationError extends Error {}

function rejectConfig(message: string): never {
	throw new McpConfigurationError(
		`MCP configuration: ${message} Correct the selected mcp.json or set PID_ACP_MCP_CONFIG empty to disable MCP.`,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateExposure(value: unknown) {
	if (
		value !== undefined &&
		value !== "codemode" &&
		value !== "codemode-deferred" &&
		value !== "hidden"
	)
		rejectConfig("Only codemode or hidden exposure is supported.");
}

function normalizeExposure(value: unknown): McpExposure {
	return value === "hidden" ? "hidden" : "codemode";
}

function resolveVariables(
	values: Record<string, string> | undefined,
	env: NodeJS.ProcessEnv,
	field: "headers" | "env",
): { values?: Record<string, string>; disabledReason?: string } {
	if (!values) return {};
	const entries = Object.entries(values);
	if (entries.some(([, value]) => value.trimStart().startsWith("!")))
		rejectConfig(`${field} command helpers are unsupported.`);
	let missing = false;
	function replaceVariable(match: string, name: string) {
		const replacement = Object.hasOwn(env, name) ? env[name] : undefined;
		if (replacement !== undefined) return replacement;
		missing = true;
		return match;
	}
	const expanded = entries.map(([key, value]) => [
		key,
		value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, replaceVariable),
	]);
	if (missing)
		return {
			disabledReason: `Server disabled: missing launch environment variable in ${field}. Set the variable and restart.`,
		};
	return { values: Object.fromEntries(expanded) };
}

async function readConfig(
	selection: McpConfigPath | undefined,
): Promise<unknown> {
	if (!selection) return { mcpServers: {} };
	let source: string;
	try {
		source = await readFile(selection.path, "utf8");
	} catch (error) {
		if (
			!selection.required &&
			(error as NodeJS.ErrnoException).code === "ENOENT"
		)
			return { mcpServers: {} };
		return rejectConfig("Could not read the selected trusted file.");
	}
	try {
		return JSON.parse(source);
	} catch {
		return rejectConfig("Expected valid JSON (parser details withheld).");
	}
}

export function isSecureMcpOAuthUrl(url: URL) {
	return (
		!url.username &&
		!url.password &&
		!url.href.includes("#") &&
		(url.protocol === "https:" ||
			(url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
	);
}

function validateOAuthPolicy(server: ReturnType<typeof validateServer>) {
	if (server.config.oauth === undefined) return;
	if (
		server.kind !== "http" ||
		!isSecureMcpOAuthUrl(new URL(server.config.url))
	)
		rejectConfig(
			"OAuth requires a streamable HTTP URL over HTTPS or loopback HTTP, without userinfo or a fragment.",
		);
	const { oauth, headers } = server.config;
	if (
		Object.keys(headers ?? {}).some(
			(key) => key.trim().toLowerCase() === "authorization",
		)
	)
		rejectConfig("OAuth cannot be combined with an Authorization header.");
	const { clientId, scope, ...options } = oauth;
	if (
		(clientId !== undefined && !clientId.trim()) ||
		[clientId, scope].some(
			(value) =>
				value !== undefined &&
				(value.trimStart().startsWith("!") || value.includes("${")),
		) ||
		Object.keys(options).some(
			(key) => key !== "callbackPort" && key !== "callbackUrl",
		)
	)
		rejectConfig(
			"OAuth accepts only a literal optional clientId, scope, callbackPort and callbackUrl.",
		);
}

function validateLocalFields(config: Record<string, unknown>) {
	if (
		["auth", "authProvider", "roots"].some((key) => config[key] !== undefined)
	)
		rejectConfig("Custom auth providers and configured roots are unsupported.");
	if (config.inheritEnv !== undefined && typeof config.inheritEnv !== "boolean")
		rejectConfig("inheritEnv must be a boolean when supplied.");
	validateExposure(config.exposure);
	if (config.toolExposure === undefined) return;
	if (!isRecord(config.toolExposure))
		rejectConfig(
			"toolExposure must map tool names/patterns to exposure modes.",
		);
	for (const mode of Object.values(config.toolExposure)) validateExposure(mode);
}

function validateServer(name: string, raw: unknown) {
	const checked = validateMcpServerConfig(name, raw);
	if (checked.kind === "invalid") {
		const prefix = `server "${name}"`;
		rejectConfig(
			checked.error.startsWith(prefix)
				? checked.error.slice(prefix.length).replace(/^:? /, "")
				: "Server names require letters, digits, underscores or dashes.",
		);
	}
	validateLocalFields(checked.config);
	return checked;
}

function bindServer(
	name: string,
	server: ReturnType<typeof validateServer>,
	env: NodeJS.ProcessEnv,
): McpServerEntry {
	const { config } = server;
	const exposure = normalizeExposure(config.exposure);
	const toolExposure = isRecord(config.toolExposure)
		? Object.fromEntries(
				Object.entries(config.toolExposure).map(([tool, mode]) => [
					tool,
					normalizeExposure(mode),
				]),
			)
		: undefined;
	const common = { name, exposure, toolExposure };
	if (server.kind === "http") {
		const { values: headers, disabledReason } = resolveVariables(
			server.config.headers,
			env,
			"headers",
		);
		return {
			config: { ...server.config, ...common, type: "http", headers },
			disabledReason,
		};
	}
	const { values, disabledReason } = resolveVariables(
		server.config.env,
		env,
		"env",
	);
	return {
		config: { ...server.config, ...common, type: "stdio", env: values },
		disabledReason,
	};
}

export async function loadMcpConfig(
	selection: McpConfigPath | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Promise<McpConfiguration> {
	const config = await readConfig(selection);
	if (!isRecord(config) || !isRecord(config.mcpServers))
		rejectConfig("Expected an object containing an mcpServers object.");
	if (
		config.autoEnableCodemode !== undefined &&
		config.autoEnableCodemode !== true
	)
		rejectConfig("autoEnableCodemode must be true when supplied.");

	const servers: McpConfiguration["servers"] = [];
	const namespaces = new Map<string, boolean>();
	for (const [name, raw] of Object.entries(config.mcpServers).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (isRecord(raw) && raw.enabled === false) continue;
		const server = validateServer(name, raw);
		validateOAuthPolicy(server);
		const usesOAuth = server.config.oauth !== undefined;
		const namespace = mcpNamespace(name);
		const previous = namespaces.get(namespace);
		if (previous !== undefined && (previous || usesOAuth))
			rejectConfig(
				"Enabled server names cannot share a namespace when either uses OAuth.",
			);
		namespaces.set(namespace, usesOAuth);
		servers.push(bindServer(name, server, env));
	}
	return { servers };
}

export function resolveMcpStdioOptions(
	server: Extract<McpServerConfig, { type: "stdio" }>,
	canonicalCwd: string,
): StdioTransportOptions {
	return {
		command: server.command,
		args: server.args,
		env: server.env,
		cwd: resolve(canonicalCwd, server.cwd ?? "."),
		inheritEnv: server.inheritEnv === false ? false : undefined,
	};
}

export function getMcpToolExposure(
	server: McpServerConfig,
	tool: string,
): McpExposure {
	const modes = server.toolExposure;
	if (!modes) return server.exposure;
	if (Object.hasOwn(modes, tool)) return modes[tool];
	for (const [pattern, mode] of Object.entries(modes)) {
		if (!pattern.includes("*")) continue;
		const escaped = pattern
			.split("*")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*");
		if (new RegExp(`^${escaped}$`, "s").test(tool)) return mode;
	}
	return server.exposure;
}
