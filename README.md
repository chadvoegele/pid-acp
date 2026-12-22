## Overview

pid-acp connects ACP clients to Pi Durable.

![ACP clients connect to pid-acp, which embeds Pi Durable, pi-mcp, pi-codemode, and pi-ai](docs/overview.svg)

## Quickstart

```sh
npm ci && npm run build
PID_ACP_PROVIDERS=/provider.mts PID_ACP_MODEL=example-model node dist/main.js
```

## Features

- Skills
- `AGENTS.md`
- MCP
- Codemode
- User extensions
- ACP v1 (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`)
- Steering (`_session/steering`)
- Session titles (`session_info_update`)
- Tools (`bash`, `read`, `write`, `edit`)
- Transport (stdio, Unix socket)

## ACP → Durable SDK

| ACP method | Durable SDK call |
| --- | --- |
| `initialize` | None |
| `session/new` | `harness.createConversation()`, then `conversation.watch()` |
| `session/load` | `harness.snapshot()` and `harness.conversation()`, then `conversation.context()` and `conversation.watch()` |
| `session/prompt` | `conversation.submit({ type: "input", content, whenBusy: "followUp" }, context)`, then `submission.wait()` |
| `session/cancel` (notification) | `conversation.abort()` |
| `_session/steering` | `conversation.submit({ type: "input", content, whenBusy: "steer", whenIdle: "reject" }, context)` |

## Configuration

| Environment variable | Description |
| --- | --- |
| `PID_ACP_PROVIDERS` | Absolute path or nonempty JSON array of absolute paths. |
| `PID_ACP_PROVIDER` | Default provider ID; optional with one provider. |
| `PID_ACP_MODEL` | Default chat model ID registered by the selected provider. |
| `PID_ACP_THINKING` | Model thinking level; defaults to `off`. |
| `PID_ACP_TITLE_MODEL` | Session title model ID; defaults to the chat model. `off` or empty disables titles. |
| `PID_ACP_TITLE_PROVIDER` | Provider ID for `PID_ACP_TITLE_MODEL`; defaults to the chat provider. |
| `PID_ACP_INSTRUCTIONS` | Global instructions file or JSON array of absolute files, loaded in order; empty disables it. |
| `PID_ACP_SKILLS_DIR` | Global skills directory; empty disables it. |
| `PID_ACP_MCP_CONFIG` | MCP config file; empty disables MCP. |
| `PID_ACP_EXTENSIONS` | JSON array of absolute Durable extension paths. |
| `PID_ACP_SESSIONS_DIR` | Absolute directory for persistent sessions. |
| `PID_ACP_SOCKET_PATH` | Absolute Unix socket path; unset uses stdio. |

### Providers

Each trusted module default-exports one Pi AI provider. To load more than one, set `PID_ACP_PROVIDERS='["/provider.mts","/other.mts"]'`. For duplicate provider IDs, the last module wins.

Example `provider.mts`:

```ts
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

export default createProvider({
  id: "example",
  name: "Example",
  baseUrl: "https://api.example.com/v1",
  api: openAICompletionsApi(),
  models: [{ id: "example-model" /* add Pi AI model metadata */ }],
  // Add authentication if required.
});
```

### Session titles

Titles are on by default and cost one extra background request per session to the chat model. To use an inexpensive model instead, or disable titles:

```sh
PID_ACP_TITLE_MODEL=example-small-model   # same provider as the chat model
PID_ACP_TITLE_PROVIDER=other PID_ACP_TITLE_MODEL=other-small-model
PID_ACP_TITLE_MODEL=off                   # or empty
```

On the first prompt containing a letter or digit, pid-acp asks the title model, without tools or reasoning and with at most 2,000 characters of that prompt, for a 3–7 word title. Chat turns keep `PID_ACP_THINKING`. The request runs beside the answer and is not added to the transcript. If it fails, times out after 30 seconds, or returns no usable text, the title is the prompt's first seven words. The title is saved with the session, kept once set, and sent as `session_info_update` to attached clients and after history on `session/load`. Closing the server before the title is saved leaves the session untitled until its next prompt.

### User extension sketch

Set `PID_ACP_EXTENSIONS='["/absolute/path/to/todo.mts"]'`.

```ts
import { defineExtension } from "@earendil-works/pi-durable";
import { todoTool, todoSection } from "./todo-state.mts";

export default defineExtension({
  name: "user.todo",
  tools: [todoTool],
  sections: [todoSection],
});
```

## AI disclosure

Built with 6.1 Sol, 6.2 Sol, and 6.2 Astra.

Initial project prompt:

> make mr for a spec doc with a svg diagram for replacing pi rpc with pi durable in pi-acp. what's the minimal tracer bullet to poc?
