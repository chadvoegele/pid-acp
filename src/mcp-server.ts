import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	ToolExecutionApi,
} from "@earendil-works/pi-durable";
import {
	McpClient,
	StdioTransport,
	StreamableHttpTransport,
	mcpNamespace,
	type McpTransport,
} from "@earendil-works/pi-mcp";
import type { McpAuthProvider } from "@earendil-works/pi-mcp/oauth";
import {
	McpConfigurationError,
	getMcpToolExposure,
	resolveMcpStdioOptions,
	type McpServerEntry,
	type McpServerConfig,
} from "./mcp-config.js";
import {
	classifyOAuthError,
	createPiMcpAuthProvider,
	getOAuthGuidance,
	type PiMcpAuthProvider,
} from "./mcp-oauth.js";
import { convertMcpResult, describeMcpTool } from "./mcp-tools.js";

function createUnavailableError(
	server: string,
	reason: "call failed" | "unavailable",
	guidance = "Check its configuration and current tools, then restart pid-acp",
) {
	const message = `MCP server ${server}: ${reason}. ${guidance}.`;
	if (reason === "unavailable") return new Error(message);
	return new Error(
		`${message} An interrupted external effect may have occurred; inspect the external system before retrying.`,
	);
}

function createMcpTransport(
	server: McpServerConfig,
	cwd: string,
	authProvider: McpAuthProvider | undefined,
): McpTransport {
	if (server.type === "stdio")
		return new StdioTransport(resolveMcpStdioOptions(server, cwd));
	return new StreamableHttpTransport({
		url: server.url,
		headers: server.headers,
		authProvider,
		fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
	});
}

type ConnectionState = {
	client?: McpClient;
	guidance?: string;
};

export class McpServer {
	private entry: McpServerEntry;
	private readonly authProvider?: PiMcpAuthProvider;
	private readonly connections = new Map<ConversationId, ConnectionState>();
	private readonly isStopping: () => boolean;

	constructor(
		entry: McpServerEntry,
		oauthFile: string | undefined,
		isStopping: () => boolean,
	) {
		this.entry = entry;
		this.isStopping = isStopping;
		const { config } = entry;
		if (!this.enabled || config.type !== "http" || !config.oauth) return;
		if (!oauthFile)
			throw new McpConfigurationError(
				"Missing Pi MCP OAuth store configuration.",
			);
		this.authProvider = createPiMcpAuthProvider(
			oauthFile,
			config.name,
			config.url,
			config.oauth,
			isStopping,
		);
	}

	get config() {
		return this.entry.config;
	}

	get enabled() {
		return this.entry.disabledReason === undefined;
	}

	async discover(cwd: string) {
		if (this.authProvider && !(await this.authProvider.hasGrant())) {
			const guidance = getOAuthGuidance(this.config.name, "login");
			this.entry = {
				...this.entry,
				disabledReason: `Server disabled: ${guidance}.`,
			};
			return;
		}
		const client = this.createClient(cwd);
		try {
			await this.connect(client, cwd);
			const definitions = client.serverCapabilities?.tools
				? await client.listTools()
				: [];
			return definitions
				.filter(
					(tool) => getMcpToolExposure(this.config, tool.name) !== "hidden",
				)
				.map(describeMcpTool);
		} finally {
			await client.close();
		}
	}

	private getFailureGuidance(error: unknown) {
		if (!this.authProvider) return;
		const failure = classifyOAuthError(error);
		if (failure) return getOAuthGuidance(this.config.name, failure);
	}

	createDiscoveryError(error: unknown) {
		const { name } = this.config;
		const guidance = this.getFailureGuidance(error);
		const fallback =
			"Check the connection and tool schemas. Discovery runs from the launch directory; set an absolute server cwd if needed, then restart pid-acp";
		return new McpConfigurationError(
			`MCP server ${name}: startup discovery failed. ${guidance ?? fallback}.`,
		);
	}

	async prepare(id: ConversationId, cwd: string) {
		if (this.connections.has(id)) return;
		const client = this.createClient(cwd);
		this.connections.set(id, { client });
		try {
			await this.connect(client, cwd);
		} catch (error) {
			this.connections.set(id, {
				guidance: this.getFailureGuidance(error),
			});
		}
	}

	private createClient(cwd: string) {
		return new McpClient({
			name: "pid-acp",
			version: "0.1.0",
			capabilities: { roots: { listChanged: false } },
			roots: [{ uri: pathToFileURL(cwd).href }],
		});
	}

	private async connect(client: McpClient, cwd: string) {
		if (this.isStopping()) throw new Error("MCP is closing.");
		await client.connect(
			createMcpTransport(this.config, cwd, this.authProvider),
		);
	}

	getStatus(id: ConversationId) {
		const { name, description } = this.config;
		const { disabledReason } = this.entry;
		if (disabledReason !== undefined)
			return { name, description: "", status: disabledReason };
		const state = this.connections.get(id);
		return {
			name: mcpNamespace(name),
			description: description ?? name,
			status:
				state?.guidance ??
				state?.client?.connectionState ??
				(state ? "unavailable; restart pid-acp" : "not connected"),
		};
	}

	async execute(
		original: string,
		args: unknown,
		api: ToolExecutionApi,
		context: Context,
	) {
		const { config: server, connections } = this;
		const state = connections.get(api.conversationId);
		const client = state?.client;
		if (this.isStopping() || !client)
			throw createUnavailableError(server.name, "unavailable", state?.guidance);
		try {
			const result = await client.callTool(
				original,
				args as Record<string, unknown>,
				{
					signal: context.abortSignal,
					timeoutMs: (server.timeout ?? 60) * 1000,
					onProgress: ({ progress, total }) => {
						if (!context.abortSignal?.aborted)
							api.output(
								`MCP ${server.name}: ${progress}${typeof total === "number" ? `/${total}` : ""}\n`,
							);
					},
				},
			);
			state.guidance = undefined;
			return await convertMcpResult(result);
		} catch (error) {
			state.guidance = this.getFailureGuidance(error);
			throw createUnavailableError(server.name, "call failed", state.guidance);
		}
	}

	async close() {
		const results = await Promise.allSettled(
			[...this.connections.values()].map(({ client }) => client?.close()),
		);
		await this.authProvider?.settled();
		this.connections.clear();
		if (results.some((result) => result.status === "rejected"))
			throw new Error(
				`Could not close MCP connections for ${this.config.name}.`,
			);
	}
}
