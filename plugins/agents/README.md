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
- **The agent is not ready** (no model or key): a notice above the chat with «Sign in in the terminal» (the agent's own sign-in, in pi: `/login`, in the built-in terminal), «Agents» and «Restart the agent».
- **The agent asks** (a pi extension asks for text, a choice or a confirmation): a card above the message field with the fields, «Send» and «Decline».

## The «Agents» page

Open it with «Agents» at the bottom of the left panel (or the button on the notice above the chat).

- **pi** (the `pi-acp` adapter, nakama build from `disaipe/pi-acp`): «Install» shows a nakama dialog with the release, its `sha256`, the folder and the command; nakama downloads the archive, checks the sum and installs it into its data folder. «Update to …» appears when a newer release exists (checked when the space opens, at most every 6 hours, or with «Check for updates»); only the current version is kept. «Remove» removes the installation; conversations stay with pi.
- pi itself and Node.js (version from the release) are installed separately: the card tells what is missing.
- **Environment file** of each agent: `KEY=VALUE` lines with its keys and tokens (for example, `ANTHROPIC_OAUTH_TOKEN`); nakama reads it on every start, the plugin does not see the values.
- **Own command**: an agent that is not in the list (program, arguments, environment file). Its first start asks for permission in a nakama dialog; any change asks again.
- **Use in the chat**: one agent works in the chat at a time; by default the installed one.

## Settings

- **Time format**: 24-hour or 12-hour.

- **Pictures from the agent** (a screenshot, an image file the agent read): under the reply or the tool card; a click opens the picture over the whole window.

Not yet: the ACP catalog (Claude Code, Codex and others), several agents at once, opening files mentioned in the agent's replies, the agent's plan.

## Development

```bash
npm run build -w plugins/agents        # typecheck, tests, build into dist/agents
```

The chat model and the ACP driver live in `packages/agent-chat` (`acp-chat.ts`), the agent process in the nakama core (`apps/desktop/src-tauri/src/acp/`, `ctx.agents`). Plan: `docs/plans/agent-chat.md`.
