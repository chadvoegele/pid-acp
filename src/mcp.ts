import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import {
	defineTool,
	type ConversationId,
	type ToolRegistration,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import {
	McpClient,
	StdioTransport,
	StreamableHttpTransport,
	createMcpToolName,
	mcpNamespace,
	type McpTransport,
} from "@earendil-works/pi-mcp";
import type { McpAuthProvider } from "@earendil-works/pi-mcp/oauth";
import {
	McpConfigurationError,
	getMcpToolExposure,
	resolveMcpStdioOptions,
	type BlockedMcpServer,
	type McpConfiguration,
	type McpServer,
} from "./mcp-config.js";
import { getOAuthGuidance, piMcpAuthProvider } from "./mcp-oauth.js";
import {
	MCP_ENVELOPE_SCHEMA,
	convertMcpResult,
	describeMcpTool,
	type McpDescriptor,
} from "./mcp-tools.js";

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
	server: McpServer,
	cwd: string,
	authProvider: McpAuthProvider | undefined,
): McpTransport {
	if (server.kind === "stdio")
		return new StdioTransport(resolveMcpStdioOptions(server, cwd));
	return new StreamableHttpTransport({
		url: server.config.url,
		headers: server.config.headers,
		authProvider,
		fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
	});
}

type ConnectionState = {
	client?: McpClient;
	guidance?: string;
};

type ConnectableServer = {
	server: McpServer;
	authProvider?: McpAuthProvider;
	connections: Map<ConversationId, ConnectionState>;
};

type ServerBinding = ConnectableServer | BlockedMcpServer;

export type McpRegistration = {
	readonly tools: readonly ToolRegistration[];
	readonly namespaces: readonly {
		name: string;
		prefix: string;
		description: string;
	}[];
};

export class McpAdapter {
	private readonly servers: ServerBinding[];
	private stopped = false;
	private closing?: Promise<void>;

	constructor({ servers, oauthFile }: McpConfiguration) {
		this.servers = servers.map((server) => {
			if (server.kind === "blocked") return server;
			const binding: ConnectableServer = { server, connections: new Map() };
			if (server.kind === "http" && server.config.oauth) {
				if (!oauthFile)
					throw new McpConfigurationError(
						"Missing Pi MCP OAuth store configuration.",
					);
				binding.authProvider = piMcpAuthProvider(
					oauthFile,
					server.name,
					server.config.url,
					server.config.oauth,
					() => this.stopped,
				);
			}
			return binding;
		});
	}

	get enabled() {
		return this.servers.length > 0;
	}

	async discover(cwd: string): Promise<McpRegistration> {
		const tools: ToolRegistration[] = [];
		const namespaces: McpRegistration["namespaces"][number][] = [];
		const taken = new Map<string, string>();
		for (const binding of this.servers) {
			if ("issue" in binding) continue;
			const { server, authProvider } = binding;
			const client = this.createClient(cwd);
			try {
				await this.connect(binding, client, cwd);
				const definitions = client.serverCapabilities?.tools
					? await client.listTools()
					: [];
				const descriptors = definitions
					.filter((tool) => getMcpToolExposure(server, tool.name) !== "hidden")
					.map(describeMcpTool);
				tools.push(...this.createTools(binding, descriptors, taken));
				namespaces.push({
					name: mcpNamespace(server.name),
					prefix: `${mcpNamespace(server.name)}__`,
					description: server.config.description ?? `MCP server ${server.name}`,
				});
			} catch (error) {
				const guidance = authProvider && getOAuthGuidance(server.name, error);
				const fallback =
					"Check the connection and tool schemas. Discovery runs from the launch directory; set an absolute server cwd if needed, then restart pid-acp";
				throw new McpConfigurationError(
					`MCP server ${server.name}: startup discovery failed. ${guidance ?? fallback}.`,
				);
			} finally {
				await client.close();
			}
		}
		return { tools, namespaces };
	}

	async prepare(id: ConversationId, cwd: string) {
		if (this.stopped) throw new Error("MCP is closing.");
		await Promise.all(
			this.servers.map(async (binding) => {
				if ("issue" in binding) return;
				const { authProvider, connections } = binding;
				if (connections.has(id)) return;
				const client = this.createClient(cwd);
				const state: ConnectionState = { client };
				connections.set(id, state);
				try {
					await this.connect(binding, client, cwd);
				} catch (error) {
					state.client = undefined;
					state.guidance =
						authProvider && getOAuthGuidance(binding.server.name, error);
				}
			}),
		);
	}

	private createClient(cwd: string) {
		return new McpClient({
			name: "pid-acp",
			version: "0.1.0",
			capabilities: { roots: { listChanged: false } },
			roots: [{ uri: pathToFileURL(cwd).href }],
		});
	}

	private async connect(
		{ server, authProvider }: ConnectableServer,
		client: McpClient,
		cwd: string,
	) {
		if (this.stopped) throw new Error("MCP is closing.");
		await client.connect(createMcpTransport(server, cwd, authProvider));
	}

	private createTools(
		binding: ConnectableServer,
		descriptors: readonly McpDescriptor[],
		taken: Map<string, string>,
	) {
		const { server } = binding;
		return descriptors
			.toSorted((a, b) => a.original.localeCompare(b.original))
			.map((descriptor) => {
				const identity = `${server.name}\0${descriptor.original}`;
				const name = createMcpToolName(
					server.name,
					descriptor.original,
					(name) => taken.has(name) && taken.get(name) !== identity,
				);
				taken.set(name, identity);
				return defineTool({
					name,
					description: descriptor.description,
					parameters: descriptor.parameters,
					structuredOutputSchema: MCP_ENVELOPE_SCHEMA,
					callers: ["tools"],
					deferred: true,
					replay: "unsafe",
					execute: (args, api, context) =>
						this.execute(binding, descriptor.original, args, api, context),
				});
			});
	}

	getStatus(id: ConversationId) {
		return this.servers.map((binding) => {
			if ("issue" in binding)
				return { name: binding.name, description: "", status: binding.issue };
			const { server, connections } = binding;
			const state = connections.get(id);
			return {
				name: mcpNamespace(server.name),
				description: server.config.description ?? server.name,
				status:
					state?.guidance ??
					state?.client?.connectionState ??
					(state ? "unavailable; restart pid-acp" : "not connected"),
			};
		});
	}

	private async execute(
		{ server, authProvider, connections }: ConnectableServer,
		original: string,
		args: unknown,
		api: ToolExecutionApi,
		context: Context,
	) {
		const state = connections.get(api.conversationId);
		const client = state?.client;
		if (this.stopped || !client)
			throw createUnavailableError(server.name, "unavailable", state?.guidance);
		try {
			const result = await client.callTool(
				original,
				args as Record<string, unknown>,
				{
					signal: context.abortSignal,
					timeoutMs: (server.config.timeout ?? 60) * 1000,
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
			if (authProvider) state.guidance = getOAuthGuidance(server.name, error);
			throw createUnavailableError(server.name, "call failed", state.guidance);
		}
	}

	stopAdmission() {
		this.stopped = true;
	}

	close(): Promise<void> {
		this.stopAdmission();
		this.closing ??= this.release();
		return this.closing;
	}

	private async release() {
		const servers = this.servers.filter(
			(binding): binding is ConnectableServer => !("issue" in binding),
		);
		const results = await Promise.allSettled(
			servers.flatMap(({ connections }) =>
				[...connections.values()].map(({ client }) => client?.close()),
			),
		);
		await Promise.all(
			servers.map(({ authProvider }) => authProvider?.settled()),
		);
		for (const { connections } of servers) connections.clear();
		if (results.some((result) => result.status === "rejected"))
			throw new Error("Could not close all MCP connections.");
	}
}
