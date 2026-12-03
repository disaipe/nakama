# Agents

Chat with AI agents that speak the Agent Client Protocol (ACP): pi through the `pi-acp` adapter first, others later. The agent runs on this computer as a process kept by nakama.

## Features

- **Space «Agents»** with the agent's sessions on the left, grouped by project folder, newest first. Right click on a session: copy the folder path or the session id, delete the session (the agent deletes it with its history, after a confirmation).
- **New session** (`+` in «Sessions»): choose the project folder (type the path or «Choose…»); the agent works in this folder.
- **Chat**: replies stream as they are written, tool calls are cards (click: arguments, changes and result), reasoning is shown on request, the time of each message is visible.
- **Above the chat**: the model and the reasoning level of the session (a list with search), full width, show or hide tool calls and reasoning, context usage.
- **Commands**: type `/` to see the agent's commands (`/compact`, `/name`, skills…); ↑↓ and Tab choose.
- **Images**: paste an image into the message field (Ctrl+V).
- **Stop** stops the current turn; a message sent while the agent is answering waits in the agent's queue.
- **The agent is not ready** (no model or key): a notice above the chat with «Agent settings» and «Restart the agent».

The first start asks for permission in a nakama dialog: what program runs and which environment file it gets. Changing the program, arguments or environment file asks again.

## Settings

- **Agent name**, **Program**, **Arguments**: how to start the ACP agent. For pi: program `node`, arguments: the path to `pi-acp/dist/index.js`.
- **Environment file**: `KEY=VALUE` lines with the agent's keys and tokens (for example, `ANTHROPIC_OAUTH_TOKEN`); nakama reads it on every start, the plugin does not see the values.
- **Time format**: 24-hour or 12-hour.

Not yet: the catalog of agents with installation, several agents at once, sign-in through a terminal, files and previews from the agent's replies.

## Development

```bash
npm run build -w plugins/agents        # typecheck, tests, build into dist/agents
```

The chat model and the ACP driver live in `packages/agent-chat` (`acp-chat.ts`), the agent process in the nakama core (`apps/desktop/src-tauri/src/acp/`, `ctx.agents`). Plan: `docs/plans/agent-chat.md`.
