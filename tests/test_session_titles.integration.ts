import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { client, type SessionUpdate } from "@agentclientprotocol/sdk";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	type FauxResponseFactory,
	type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { Adapter } from "../dist/adapter.js";
import { ConversationDoc } from "../dist/conversation-resources.js";
import { logger } from "../dist/logger.js";
import { Runtime } from "../dist/runtime.js";
import type { Session } from "../dist/session.js";
import { createFallbackTitle } from "../dist/session-titles.js";
import { AcpServerFixture } from "./helpers/acp-server-fixture.ts";
import { startClient, waitFor } from "./helpers/client.ts";

async function createTitleFixture(t: TestContext, enabled = true) {
	const root = await mkdtemp(join(tmpdir(), "pid-titles-"));
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	const chat = fauxProvider();
	const titles = fauxProvider({
		provider: "titles",
		models: [{ id: "title-1" }],
	});
	const models = createModels();
	models.setProvider(chat.provider);
	models.setProvider(titles.provider);
	const errors: string[] = [];
	t.mock.method(logger, "error", (message: string) => errors.push(message));
	const owned: { close(): Promise<void> }[] = [];
	t.after(async () => {
		for (const item of owned.reverse()) await item.close().catch(() => {});
		await rm(root, { recursive: true, force: true });
	});
	const open = async () => {
		const runtime = await Runtime.open(
			models,
			{ provider: "faux", modelId: "faux-1" },
			"off",
			{ instructionsPaths: [], skillsDir: "" },
			join(root, "sessions"),
			undefined,
			[],
			enabled ? { provider: "titles", modelId: "title-1" } : undefined,
		);
		owned.push(runtime);
		return runtime;
	};
	const attach = async (session: Session, replay = false) => {
		const updates: SessionUpdate[] = [];
		const adapter = new Adapter(session);
		owned.push(adapter);
		await adapter.attach(async (update) => {
			updates.push(update);
		}, replay);
		return { adapter, updates };
	};
	return { cwd, chat, titles, errors, open, attach };
}

const collectTitles = (updates: readonly SessionUpdate[]) =>
	updates.flatMap((update) =>
		update.sessionUpdate === "session_info_update" ? [update.title] : [],
	);

const readSavedTitle = async (session: Session) =>
	(
		await session.harness.snapshot(
			ConversationDoc,
			session.conversation.id,
			context,
		)
	)?.title;

function blockTitleResponse(t: TestContext, response: FauxResponseStep) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	t.after(() => release.resolve());
	const step: FauxResponseStep = async (...args) => {
		started.resolve();
		await release.promise;
		return typeof response === "function" ? response(...args) : response;
	};
	return { step, started: started.promise, release: release.resolve };
}

test("first meaningful ACP prompt gets one generated title without delaying its answer", {
	timeout: 10000,
}, async (t) => {
	const fixture = await createTitleFixture(t);
	const requests: Parameters<FauxResponseFactory>[] = [];
	const title = blockTitleResponse(t, (...args) => {
		requests.push(args);
		return fauxAssistantMessage('"Fix the Login Bug."');
	});
	fixture.titles.setResponses([title.step]);
	fixture.chat.setResponses(
		["one", "two", "three"].map((text) => fauxAssistantMessage(text)),
	);
	const runtime = await fixture.open();
	let session: Session | undefined;
	const create = runtime.createSession.bind(runtime);
	t.mock.method(
		runtime,
		"createSession",
		async (...args: Parameters<typeof create>) => {
			session = await create(...args);
			return session;
		},
	);
	const server = new AcpServerFixture(runtime);
	const updates: SessionUpdate[] = [];
	const connection = client()
		.onNotification("session/update", ({ params }) => {
			updates.push(params.update);
		})
		.connect(server.createApp());
	t.after(async () => {
		connection.close();
		await server.close();
	});
	const { sessionId } = await connection.agent.request("session/new", {
		cwd: fixture.cwd,
		mcpServers: [],
	});
	const prompt = (text: string) =>
		connection.agent.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text }],
		});
	assert.equal((await prompt("???")).stopReason, "end_turn");
	assert.equal(fixture.titles.state.callCount, 0);
	const input = `Please fix the login bug ${"detail ".repeat(1000)}`;
	assert.equal((await prompt(input)).stopReason, "end_turn");
	await title.started;
	assert.deepEqual(collectTitles(updates), []);
	title.release();
	await waitFor(() => collectTitles(updates).length === 1);
	assert.deepEqual(collectTitles(updates), ["Fix the Login Bug"]);
	assert.equal((await prompt("Another question")).stopReason, "end_turn");
	assert.equal(fixture.titles.state.callCount, 1);
	assert.deepEqual(collectTitles(updates), ["Fix the Login Bug"]);

	const [[transcript, options]] = requests as [(typeof requests)[number]];
	assert.deepEqual(
		transcript.messages.map((message) => message.role),
		["system", "user"],
	);
	const user = transcript.messages[1];
	assert.ok(user?.role === "user" && typeof user.content === "string");
	assert.equal(user.content, input.slice(0, 2000));
	assert.doesNotMatch(JSON.stringify(transcript), /"bash"|"codemode"/);
	assert.ok(options?.signal);
	assert.equal(options?.reasoning, undefined);
	assert.ok(session);
	assert.equal(await readSavedTitle(session), "Fix the Login Bug");
	const { entries } = await session.conversation.context(context);
	const messages = entries.flatMap((entry) =>
		(entry.model ?? []).flatMap((message) =>
			message.role === "system" ? [] : [message.role],
		),
	);
	assert.doesNotMatch(JSON.stringify(entries), /Login Bug/);
	assert.deepEqual(
		messages,
		["user", "assistant", "user", "assistant", "user", "assistant"],
		"title generation adds no transcript messages",
	);
	assert.deepEqual(fixture.errors, []);
});

for (const [name, response] of [
	["provider error", () => Promise.reject(new Error("PRIVATE_TITLE_ERROR"))],
	["error stop", fauxAssistantMessage("", { stopReason: "error" })],
	["empty reply", fauxAssistantMessage("  ...  ")],
] as const)
	test(`title ${name} falls back to the prompt without logging private data`, {
		timeout: 5000,
	}, async (t) => {
		const fixture = await createTitleFixture(t);
		fixture.titles.setResponses([response]);
		fixture.chat.setResponses([fauxAssistantMessage("answer")]);
		const session = await (await fixture.open()).createSession(fixture.cwd);
		const { adapter, updates } = await fixture.attach(session);
		const input = "Deploy the staging service tonight PRIVATE_PROMPT please";
		assert.deepEqual(await adapter.prompt(session.id, input), {
			stopReason: "end_turn",
		});
		await waitFor(() => collectTitles(updates).length === 1);
		assert.deepEqual(collectTitles(updates), [createFallbackTitle(input)]);
		assert.equal(await readSavedTitle(session), createFallbackTitle(input));
		assert.match(fixture.errors.join("\n"), /generation failed \(.+\)/);
		assert.doesNotMatch(fixture.errors.join("\n"), /PRIVATE|Deploy/);
	});

test("saved titles replay once on load and are never regenerated", {
	timeout: 10000,
}, async (t) => {
	const fixture = await createTitleFixture(t);
	fixture.titles.setResponses([fauxAssistantMessage("Saved Session Title")]);
	fixture.chat.setResponses(
		["first", "second"].map((text) => fauxAssistantMessage(text)),
	);
	const runtime = await fixture.open();
	const session = await runtime.createSession(fixture.cwd);
	const first = await fixture.attach(session);
	await first.adapter.prompt(session.id, "Start a saved session");
	await waitFor(() => collectTitles(first.updates).length === 1);
	await first.adapter.close();
	await runtime.close();

	const reopened = await fixture.open();
	const loaded = await reopened.loadSession(session.id, fixture.cwd);
	const replay = await fixture.attach(loaded, true);
	assert.deepEqual(collectTitles(replay.updates), ["Saved Session Title"]);
	assert.equal(replay.updates.at(-1)?.sessionUpdate, "session_info_update");
	assert.ok(
		replay.updates.some(
			(update) => update.sessionUpdate === "agent_message_chunk",
		),
		"history replays before the title",
	);
	assert.deepEqual(await replay.adapter.prompt(loaded.id, "Continue please"), {
		stopReason: "end_turn",
	});
	assert.equal(fixture.titles.state.callCount, 1);
	assert.deepEqual(collectTitles(replay.updates), ["Saved Session Title"]);
});

test("an existing title is kept and presented to attached clients", {
	timeout: 5000,
}, async (t) => {
	const fixture = await createTitleFixture(t);
	fixture.chat.setResponses([fauxAssistantMessage("answer")]);
	const session = await (await fixture.open()).createSession(fixture.cwd);
	const { adapter, updates } = await fixture.attach(session);
	await session.conversation.commit(async (tx) => {
		(await tx.doc(ConversationDoc, session.conversation.id)).title =
			"Manual Title";
	}, context);
	await waitFor(() => collectTitles(updates).length === 1);
	await adapter.prompt(session.id, "Meaningful first prompt");
	await adapter.close();
	assert.equal(fixture.titles.state.callCount, 0);
	assert.equal(await readSavedTitle(session), "Manual Title");
	assert.deepEqual(collectTitles(updates), ["Manual Title"]);
});

test("generation outlives a detached attachment and a reattached client receives it", {
	timeout: 5000,
}, async (t) => {
	const fixture = await createTitleFixture(t);
	const title = blockTitleResponse(t, fauxAssistantMessage("Detached Title"));
	fixture.titles.setResponses([title.step]);
	fixture.chat.setResponses([fauxAssistantMessage("answer")]);
	const runtime = await fixture.open();
	const session = await runtime.createSession(fixture.cwd);
	const first = await fixture.attach(session);
	await first.adapter.prompt(session.id, "Title me after detach");
	await title.started;
	await first.adapter.close();
	title.release();
	while (!(await readSavedTitle(session))) await setTimeout(10);
	assert.deepEqual(collectTitles(first.updates), []);
	const loaded = await runtime.loadSession(session.id, fixture.cwd);
	const second = await fixture.attach(loaded, true);
	assert.deepEqual(collectTitles(second.updates), ["Detached Title"]);
});

test("runtime close cancels unsaved generation so a later prompt can title the session", {
	timeout: 5000,
}, async (t) => {
	const fixture = await createTitleFixture(t);
	const started = Promise.withResolvers<void>();
	fixture.titles.setResponses([
		(_transcript, options) =>
			new Promise((_resolve, reject) => {
				started.resolve();
				options?.signal?.addEventListener("abort", () =>
					reject(new Error("aborted")),
				);
			}),
		fauxAssistantMessage("Second Attempt"),
	]);
	fixture.chat.setResponses(
		["one", "two"].map((text) => fauxAssistantMessage(text)),
	);
	const runtime = await fixture.open();
	const session = await runtime.createSession(fixture.cwd);
	const first = await fixture.attach(session);
	await first.adapter.prompt(session.id, "First attempt");
	await started.promise;
	await first.adapter.close();
	await runtime.close();
	assert.deepEqual(fixture.errors, []);

	const reopened = await fixture.open();
	const loaded = await reopened.loadSession(session.id, fixture.cwd);
	assert.equal(await readSavedTitle(loaded), undefined);
	const second = await fixture.attach(loaded, true);
	await second.adapter.prompt(loaded.id, "Second attempt");
	await waitFor(() => collectTitles(second.updates).length === 1);
	assert.deepEqual(collectTitles(second.updates), ["Second Attempt"]);
});

test("titles are disabled when no title model is resolved", {
	timeout: 5000,
}, async (t) => {
	const fixture = await createTitleFixture(t, false);
	fixture.chat.setResponses([fauxAssistantMessage("answer")]);
	const session = await (await fixture.open()).createSession(fixture.cwd);
	const { adapter, updates } = await fixture.attach(session);
	await adapter.prompt(session.id, "Please title this");
	await adapter.close();
	assert.equal(fixture.titles.state.callCount, 0);
	assert.equal(await readSavedTitle(session), undefined);
	assert.deepEqual(collectTitles(updates), []);
});

test("production titles default to the chat model with reasoning off", {
	timeout: 15000,
}, async (t) => {
	const requests: {
		messages: { role: string; content: unknown }[];
		chat_template_kwargs: { enable_thinking: boolean };
		reasoning_effort?: string;
		tools?: unknown[];
	}[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const request = JSON.parse(body);
		requests.push(request);
		const title = JSON.stringify(request.messages).includes(
			"descriptive title",
		);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const [delta, finish_reason] of [
			[{ content: title ? "Default Model Title" : "42" }, null],
			[{}, "stop"],
		] as const)
			res.write(
				`data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
			);
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const cwd = await mkdtemp(join(tmpdir(), "pid-titles-default-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const client = await startClient({
		live: true,
		cwd,
		env: {
			PID_ACP_PROVIDERS: resolve("tests/helpers/llama-qwen.ts"),
			PID_ACP_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
			PID_ACP_MODEL: "scripted-qwen",
			PID_ACP_API_KEY: "fake-key",
			PID_ACP_THINKING: "medium",
			PID_ACP_TITLES_ENABLED: undefined,
			PID_ACP_TITLE_MODEL: undefined,
		},
	});
	t.after(() => client.close());
	assert.equal(
		(await client.prompt("What is the answer?")).stopReason,
		"end_turn",
	);
	await waitFor(() => collectTitles(client.updates).length === 1);
	assert.deepEqual(collectTitles(client.updates), ["Default Model Title"]);
	assert.equal(requests.length, 2);
	const isTitle = (request: (typeof requests)[number]) =>
		JSON.stringify(request.messages).includes("descriptive title");
	const chat = requests.find((request) => !isTitle(request));
	const title = requests.find(isTitle);
	assert.equal(chat?.chat_template_kwargs.enable_thinking, true);
	assert.equal(chat?.reasoning_effort, "medium");
	assert.equal(title?.chat_template_kwargs.enable_thinking, false);
	assert.equal(title?.reasoning_effort, "none");
	assert.equal(title?.tools, undefined);
	assert.equal(client.stderr, "");
});
