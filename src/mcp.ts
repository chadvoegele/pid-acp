import {
	defineTool,
	type ConversationId,
	type ToolRegistration,
	type ToolNamespace,
} from "@earendil-works/pi-durable";
import { createMcpToolName, mcpNamespace } from "@earendil-works/pi-mcp";
import type { McpConfiguration } from "./mcp-config.js";
import { McpServer } from "./mcp-server.js";
import { MCP_ENVELOPE_SCHEMA, type McpDescriptor } from "./mcp-tools.js";

export type McpRegistration = {
	readonly tools: readonly ToolRegistration[];
	readonly namespaces: readonly ToolNamespace[];
};

export class McpAdapter {
	private readonly servers: McpServer[];
	private stopped = false;
	private closing?: Promise<void>;

	constructor({ servers, oauthFile }: McpConfiguration) {
		this.servers = servers.map(
			(entry) => new McpServer(entry, oauthFile, () => this.stopped),
		);
	}

	private get activeServers() {
		return this.servers.filter((server) => server.enabled);
	}

	get enabled() {
		return this.servers.length > 0;
	}

	async discover(cwd: string): Promise<McpRegistration> {
		const tools: ToolRegistration[] = [];
		const namespaces: ToolNamespace[] = [];
		const taken = new Map<string, string>();
		for (const server of this.activeServers) {
			const { name, description } = server.config;
			try {
				const descriptors = await server.discover(cwd);
				if (!descriptors) continue;
				const namespace = {
					name: mcpNamespace(name),
					description: description ?? `MCP server ${name}`,
				};
				tools.push(...this.createTools(server, namespace, descriptors, taken));
				namespaces.push(namespace);
			} catch (error) {
				throw server.createDiscoveryError(error);
			}
		}
		return { tools, namespaces };
	}

	async prepare(id: ConversationId, cwd: string) {
		if (this.stopped) throw new Error("MCP is closing.");
		await Promise.all(
			this.activeServers.map((server) => server.prepare(id, cwd)),
		);
	}

	private createTools(
		server: McpServer,
		namespace: ToolNamespace,
		descriptors: readonly McpDescriptor[],
		taken: Map<string, string>,
	) {
		const { name: serverName } = server.config;
		return descriptors
			.toSorted((a, b) => a.original.localeCompare(b.original))
			.map((descriptor) => {
				const identity = `${serverName}\0${descriptor.original}`;
				const name = createMcpToolName(
					serverName,
					descriptor.original,
					(name) => taken.has(name) && taken.get(name) !== identity,
				);
				taken.set(name, identity);
				return defineTool({
					name,
					namespace,
					description: descriptor.description,
					parameters: descriptor.parameters,
					structuredOutputSchema: MCP_ENVELOPE_SCHEMA,
					callers: ["tools"],
					deferred: true,
					replay: "unsafe",
					execute: (args, api, context) =>
						server.execute(descriptor.original, args, api, context),
				});
			});
	}

	getStatus(id: ConversationId) {
		return this.servers.map((server) => server.getStatus(id));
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
		const results = await Promise.allSettled(
			this.servers.map((server) => server.close()),
		);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}
}
