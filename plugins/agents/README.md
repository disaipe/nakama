# Agents

Chat with AI agents that speak the Agent Client Protocol (ACP): pi through the `pi-acp` adapter and Claude Code through `claude-agent-acp`, others later. All agents of the «Agents» page run at the same time on this computer, each as a process kept by nakama; their sessions are in one list. Hermes of this computer (when the Hermes connection is set up in nakama) is one more agent in the same list and the same chat.

## Features

- **Space «Agents»** with the sessions of all agents on the left (the same tree as in the Hermes plugin):
  - **groups by project folder**: the folder with the latest activity first, inside pinned sessions first, then by last activity; a click on the group header collapses it (remembered), «+» on it (or «New session in this folder» in its menu): the new session form with this folder; «Copy path» in its menu;
  - in a group the three latest sessions are visible and always the pinned, working, open in a tab, waiting and unread ones; «Show N more» opens the whole group, «Show less»: back (remembered). «View» (the button next to the search) → «Sessions in groups»: «Recent and active» (the default), «Only pinned and active» or «All sessions»; with several agents, «View» → «Agents»: a check box per agent (an unchecked agent's sessions are hidden everywhere, also in the search, except the one of the current tab; the «View» button is highlighted) and «Show all»;
  - **search** (name and folder of the session): groups with matches open, «Nothing found» otherwise; the header with the search does not scroll with the list;
  - **session row**: the name, on the right the agent's icon when there are several agents (the logos of pi and Claude Code, the first letter of the name for your own commands), then a spinner while the agent works or a status dot: yellow: the session waits for your answer (a permission or a form of the agent); green and a bold name: a new reply you have not seen yet (read when its tab is visible and the window is focused; on the first start all sessions count as read). A collapsed group shows the loudest dot of its hidden sessions on its header;
  - click: open in a tab; middle click or «Open in new tab»: always a new tab; F2 or double click: rename right in the row (Enter saves, Esc cancels; an empty name returns the agent's one); the menu: «Pin»/«Unpin», «Mark as read»/«Mark as unread», copy the folder path or the session id, «Delete» (Del; the agent deletes the session with its history, after a confirmation). ACP has no names and pins: the plugin keeps them in its settings;
  - **the «Agents» space shortcut** (pinned from the menu of any tab of the space) and the space switcher show the number of sessions working or waiting for an answer, the number is filled while one waits, the icon spins while one works; the tooltip: «1 session working, 1 waiting for your answer».
- **Hermes**: the sessions of Hermes (desktop, telegram, cron…) in the same tree: Hermes projects are groups with their name, icon and color (sessions of any agent in a project folder go there too), worktrees of a project are lanes inside it, branches are indented under their parent, sessions of other sources (telegram…) and «Cron» are groups of their own at the end. «View» → «Sources» hides a source (also «Hide» in the menu of its group), «Separate groups for sources» and «Group sessions by worktree» switch these groups off. A Hermes chat is the same chat: history, model and reasoning level (an expensive model asks for a confirmation), «Stop»; a message sent during a turn waits in the queue of Hermes itself (the cross under the bubble takes it back; Enter during a turn follows the Hermes `busy` setting: a correction for the running turn or the queue, the hint in the field says which). Hermes asks in the chat: a card to allow a command (once, for the session, always, deny) or its questions with choices; the session row shows the yellow «waiting» dot. Hermes commands work as in the Hermes plugin: `/` suggests them, the answers are lines in the chat (`/agents`, `/compress`, `/rollback`, `/btw`…), `/undo` puts the removed message into the field, `/model` opens the model window, `/branch` opens the branch in a new tab.
- **New session** (`+` in «Sessions»): the agent (with several agents: a button with a list; the choice is remembered and is the same as «Default for new sessions» on the «Agents» page), the project folder (type the path or «Choose…»; the agent works in this folder) and the first message in the same message field as in a chat (attachments, a draft): Enter creates the session and sends the message.
- **Chat**: replies stream as they are written, tool calls are cards (click: arguments, changes and result), reasoning is shown on request, the time of each message is visible. Long sessions stay fast: only the visible messages are drawn; the chat keeps to the bottom while new text arrives and keeps your place when you scrolled up.
- **Above the chat**: the model button (model and reasoning level of the session) opens the model window: search over all models, models in groups by provider (the current one first, with a check mark), arrows and Enter choose, Esc closes; the reasoning level at the bottom applies at once and keeps the window open. Other settings of the session (mode…) are lists with search. Full width, show or hide tool calls and reasoning, context usage.
- **Message actions** (visible on hover): «Copy» on your messages and on the last reply of each turn; «Branch into a new session» on the last reply when the agent can fork sessions (ACP `session/fork`: the whole session is copied with its history and opens in a new tab). Right click on a message: «Copy» / «Copy as Markdown» (and «Branch…»).
- **Files in replies**: inline code and Markdown links that look like a file path (`` `src/a.ts:43` ``, `[plan](docs/plan.md)`) and files the agent links (`resource_link`) become links with a file icon; a relative path counts from the session folder. Click: the file opens on the nakama «File» page next to the chat (`:43` and `:43-55` scroll to the lines), binary documents: in their default program. Right click: «View», «Open in default program», «Copy path». Pictures the agent gives by file path are shown under the reply. nakama reads such files only inside the session folders of the plugin's agents (and never starts executables).
- **Shell blocks** (`bash`, `sh`, `console`…) in replies: «To terminal» puts the command into the prompt of the built-in terminal (in the session folder, not run; right click: choose the terminal), «Run» also runs it.
- **Right panel «Session»** (the panel button at the top right, on the chat page): the agent, the session name, model, reasoning, context (tokens of the window and a bar, when the agent reports it), folder (click: copy the path) and id (click: copy).
- **Message field** (the same as in the Hermes plugin): Enter sends, Shift+Enter: new line.
  - **Autocomplete**: the agent's commands after `/` (`/compact`, `/name`, skills…), files and folders of the session folder after `@` (`@src/`, then the next level; hidden files after `@.`). Arrows choose, Tab or Enter insert, Esc closes. If the word is typed in full, Enter sends the message.
  - **Attachments**: the paperclip: files in the system dialog (several at once), Ctrl+V: a picture from the clipboard or files copied in the file manager. Attachments are shown above the field, the cross removes one. Pictures (png, jpg, gif, webp; up to 20 MB) go to the model if the agent accepts pictures, other files go to the agent as links (`resource_link`, the agent reads the file itself). Only files chosen in the dialog or copied by you can be attached by path.
  - **Draft**: the unsent text of each session (and of the new session form) survives switching tabs and restarting nakama.
  - **While the agent works**: a line above the field «Working · → tool»; a message sent meanwhile waits in the queue and goes to the agent when the turn ends (a bubble «queued» under the chat, the cross removes it; it moves into the chat when its turn starts). «Stop» (the square in place of «Send» while the field is empty) or Esc stops the turn; with typed text that place holds «Queue the message».
- **The agent is not ready** (no model or key): a notice above the chat with «Sign in in the terminal» (the agent's own sign-in, in pi: `/login`, in the built-in terminal; Claude Code has two: «Sign in: Claude Subscription» and «Sign in: Anthropic Console»), «Agents» and «Restart the agent». Claude Code tells right away that it has no sign-in, before the first message.
- **The agent asks** (a pi extension asks for text, a choice or a confirmation; the agent asks for permission): a card at the end of the chat with the fields, «Send» and «Decline» (or the agent's options).

## The «Agents» page

Open it with «Agents» at the bottom of the left panel (or the button on the notice above the chat).

- **pi** (the `pi-acp` adapter, nakama build from `disaipe/pi-acp`): «Install» shows a nakama dialog with the release, its `sha256`, the folder and the command; nakama downloads the archive, checks the sum and installs it into its data folder; the card shows a progress bar with the stage (downloading with a percentage, checking, unpacking, npm dependencies with the size so far). «Update to …» appears when a newer release exists (checked when the space opens, at most every 6 hours, or with «Check for updates»); only the current version is kept. «Remove» removes the installation; conversations stay with pi.
- pi itself and Node.js (version from the release) are installed separately: the card tells what is missing.
- **Claude Code** (the official ACP adapter `@agentclientprotocol/claude-agent-acp` from npm): «Install» shows a nakama dialog with the package version and its `sha512`; nakama downloads the package, checks the sum, then `npm install --omit=dev --ignore-scripts` installs its dependencies (about 475 MB: Claude Code itself comes with them). Node.js and npm are needed. Sign in with a Claude subscription or the Anthropic Console in the terminal, or put `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` into the environment file of the card. The permission mode (Manual, Accept edits, Plan, Auto, Bypass permissions) and the other session settings of Claude are buttons above the chat.
- **Environment file** of each agent: `KEY=VALUE` lines with its keys and tokens (for example, `ANTHROPIC_OAUTH_TOKEN`); nakama reads it on every start, the plugin does not see the values.
- **Own command**: an agent that is not in the list (program, arguments, environment file). Its first start asks for permission in a nakama dialog; any change asks again.
- **All agents run at once**: each card shows its own state («running, sessions: N», «sign-in needed»…) and «Restart»; restarting one agent does not touch the chats of the others. A tab remembers the agent of its session.
- **Default for new sessions**: the agent the new session form starts with; by default the installed one.

## Settings

- **Time format**: 24-hour or 12-hour.

## Pictures

- **Pictures from the agent** (a screenshot, an image file the agent read): under the reply or the tool card; a click opens the picture over the whole window.

Not yet: other agents of the ACP catalog (Codex and others), the agent's plan, «Retry» and rewinding to a message (ACP has no rewind).

## Development

```bash
npm run build -w plugins/agents        # typecheck, tests, build into dist/agents
```

The chat model and the ACP driver live in `packages/agent-chat` (`acp-chat.ts`), the agent process in the nakama core (`apps/desktop/src-tauri/src/acp/`, `ctx.agents`). Plan: `docs/plans/agent-chat.md`.

The logos of pi (from pi.dev, MIT) and Claude Code (from Simple Icons, CC0) belong to their owners and only mark the agent.
