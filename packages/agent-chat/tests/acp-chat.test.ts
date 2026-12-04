import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  applySessionSetup,
  applyUpdate,
  authRequired,
  blockImage,
  blockLink,
  emptyAcpChat,
  finishReplay,
  finishTurn,
  formContent,
  parseForm,
  parseSessions,
  setConfigValue,
  shellLine,
  startTurn,
  terminalLogin,
  terminalLogins,
  authState,
  type AcpChat,
} from "../src/acp-chat.ts"
import { addUserInput, type ToolItem } from "../src/chat-model.ts"

/** Настоящие кадры `regadas/pi-acp` из опыта этапа 1 (пути заменены на `/home/u`). */
const fx = JSON.parse(readFileSync(new URL("./fixtures/pi-acp.json", import.meta.url), "utf8")) as {
  turn: unknown[]
  replay: unknown[]
  newResult: unknown
  loadResult: unknown
  listResult: unknown
}

const run = (s: AcpChat, updates: unknown[], replay = false) => updates.reduce<AcpChat>((acc, u) => applyUpdate(acc, u, replay), s)

test("ход pi: инструменты по порядку, ответ после них, команды, контекст, заголовок", () => {
  let s = startTurn(addUserInput(emptyAcpChat(), "create hello.txt", "in1"))
  s = run(s, fx.turn)
  s = finishTurn(s, "end_turn")
  const kinds = s.items.map((i) => i.kind)
  assert.deepEqual(kinds, ["user", "tool", "tool", "assistant"])
  const [write, bash] = s.items.slice(1, 3) as ToolItem[]
  assert.equal(write.name, "write")
  assert.equal(write.context, "hello.txt")
  assert.deepEqual(write.args, { content: "hi", path: "hello.txt" })
  assert.equal(write.state, "done")
  assert.match(write.diff ?? "", /\+\+\+ \/home\/u\/.*hello\.txt\nhi/)
  assert.equal(bash.name, "bash")
  assert.equal(bash.context, "cat hello.txt")
  // Аргументов bash pi-acp во время хода не шлёт (только заголовок); вывод без обёртки ```console.
  assert.equal(bash.args, undefined)
  assert.equal(bash.result, "hi")
  const answer = s.items[3]
  assert.ok(answer.kind === "assistant" && answer.text === "done." && !answer.streaming && answer.time !== undefined && !answer.outcome)
  assert.ok(s.commands.some((c) => c.name === "compact" && c.hint === "optional custom instructions"))
  assert.ok(s.usage && s.usage.contextLength === 1_000_000 && s.usage.contextTokens > 0)
  assert.equal(s.running, false)
})

test("настройки сессии: модель и уровень рассуждений из configOptions, выбор применяется сразу", () => {
  let s = applySessionSetup(emptyAcpChat(), fx.newResult)
  assert.deepEqual(
    s.configOptions.map((o) => o.id),
    ["model", "thought_level"],
  )
  assert.ok(s.model && /Opus 5\.5/.test(s.model))
  assert.equal(s.reasoning !== null, true)
  const other = s.configOptions[0].options.find((o) => o.value !== s.configOptions[0].currentValue)!
  s = setConfigValue(s, "model", other.value)
  assert.equal(s.model, other.name)
  s = applyUpdate(s, { sessionUpdate: "config_option_update", configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "x/y", options: [{ value: "x/y", name: "X Y" }] }] })
  assert.equal(s.model, "X Y")
  assert.equal(s.reasoning, null)
})

test("повтор истории (session/load): сообщения пользователя, инструменты, рассуждения и ответы", () => {
  let s = run(emptyAcpChat(), fx.replay, true)
  s = finishReplay(applySessionSetup(s, fx.loadResult))
  const kinds = s.items.map((i) => i.kind)
  assert.deepEqual(kinds, ["user", "tool", "tool", "assistant", "user", "assistant"])
  assert.match(s.items[0].kind === "user" ? s.items[0].text : "", /hello\.txt/)
  const last = s.items[5]
  assert.ok(last.kind === "assistant" && !!last.reasoning && !!last.text && !last.streaming)
  assert.ok(s.items.every((i) => i.kind !== "tool" || i.state !== "running"))
})

test("сообщение пользователя кусками склеивается; во время хода эхо пользователя не дублируется", () => {
  const chunk = (text: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } })
  let s = run(emptyAcpChat(), [chunk("при"), chunk("вет")], true)
  assert.equal(s.items.length, 1)
  assert.equal(s.items[0].kind === "user" && s.items[0].text, "привет")
  s = run(emptyAcpChat(), [chunk("эхо")], false)
  assert.equal(s.items.length, 0)
})

test("конец хода: отмена и ошибка видны; уведомление агента строкой", () => {
  let s = startTurn(addUserInput(emptyAcpChat(), "q", "in"))
  s = applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "част" } })
  s = applyUpdate(s, { sessionUpdate: "notice", severity: "info", title: "Message queued", description: "Position 1 in queue." })
  s = finishTurn(s, "cancelled")
  const a = s.items.find((i) => i.kind === "assistant")
  assert.ok(a?.kind === "assistant" && a.outcome === "cancelled")
  const n = s.items.find((i) => i.kind === "notice")
  assert.ok(n?.kind === "notice" && n.text === "Message queued: Position 1 in queue." && n.tone === "info")
  s = finishTurn(startTurn(s), null, "401 invalid token")
  assert.ok(s.items.at(-1)?.kind === "notice" && (s.items.at(-1) as { tone: string }).tone === "error")
})

test("список сессий и признак «нужен вход»", () => {
  const { sessions, nextCursor } = parseSessions(fx.listResult)
  assert.equal(nextCursor, null)
  assert.equal(sessions.length, 2)
  assert.equal(sessions[0].title, "Creating and reading hello.txt file")
  assert.ok(sessions[0].cwd.startsWith("/home/u/"))
  assert.ok(sessions[0].updatedAt && sessions[0].updatedAt > sessions[1].updatedAt!)
  assert.equal(authRequired({ code: -32000, data: { authMethods: [{ id: "pi_terminal_login" }] } }), true)
  assert.equal(authRequired({ code: -32000, data: {} }), false)
  assert.equal(authRequired(null), false)
})

test("аргументы по частям: целый JSON становится аргументами, оборванный нет", () => {
  let s = applyUpdate(emptyAcpChat(), { sessionUpdate: "tool_call", toolCallId: "t", name: "bash", title: "bash", status: "pending" })
  s = applyUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { partialArgs: '{"command": "ls' } })
  assert.equal((s.items[0] as ToolItem).args, undefined)
  s = applyUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { partialArgs: '{"command": "ls -la"}' } })
  assert.deepEqual((s.items[0] as ToolItem).args, { command: "ls -la" })
  assert.equal((s.items[0] as ToolItem).context, "ls -la")
})

test("незнакомое событие не меняет состояние", () => {
  const s = emptyAcpChat()
  assert.equal(applyUpdate(s, { sessionUpdate: "plan", entries: [] }), s)
  assert.equal(applyUpdate(s, null), s)
})

test("форма агента: поле ввода pi (input) и простые типы схемы", () => {
  // Так pi-acp переводит ctx.ui.input расширения pi.
  const pi = parseForm({
    sessionId: "s",
    mode: "form",
    message: "Ваше имя",
    requestedSchema: { type: "object", properties: { value: { type: "string", title: "Имя", description: "как к вам обращаться", default: "Аня" } }, required: ["value"] },
  })
  assert.deepEqual(pi, {
    message: "Ваше имя",
    fields: [{ name: "value", title: "Имя", description: "как к вам обращаться", kind: "string", options: [], default: "Аня", required: true }],
  })
  assert.deepEqual(formContent(pi!, { value: "  Алиса " }), { content: { value: "  Алиса " } })
  assert.deepEqual(formContent(pi!, { value: " " }), { error: "value" })

  const form = parseForm({
    message: "m",
    requestedSchema: {
      properties: {
        n: { type: "integer" },
        f: { type: "number" },
        ok: { type: "boolean", default: true },
        color: { type: "string", enum: ["r", "g"], enumNames: ["Красный", "Зелёный"] },
        size: { type: "string", oneOf: [{ const: "s", title: "Маленький" }] },
      },
    },
  })!
  assert.deepEqual(
    form.fields.map((f) => [f.name, f.kind, f.options.map((o) => o.label).join("|")]),
    [
      ["n", "integer", ""],
      ["f", "number", ""],
      ["ok", "boolean", ""],
      ["color", "enum", "Красный|Зелёный"],
      ["size", "enum", "Маленький"],
    ],
  )
  assert.deepEqual(formContent(form, { n: "3", f: "2.5", ok: true, color: "g" }), { content: { n: 3, f: 2.5, ok: true, color: "g" } })
  assert.deepEqual(formContent(form, { n: "3.5" }), { error: "n" })
  // Показать нельзя: отказ.
  assert.equal(parseForm({ mode: "url", url: "https://example.com" }), null)
  assert.equal(parseForm({ requestedSchema: { properties: { list: { type: "array" } } } }), null)
})

test("вход через терминал: программа агента с аргументами способа terminal", () => {
  const methods = [{ id: "pi_terminal_login", name: "Launch pi", type: "terminal", args: ["--terminal-login"], env: { PI_X: "a b" } }]
  assert.equal(
    terminalLogin(methods, "/usr/bin/node", ["/home/u/.local/share/ru.disaipe.nakama/agents/pi/pi-acp/index.js"]),
    "PI_X='a b' /usr/bin/node /home/u/.local/share/ru.disaipe.nakama/agents/pi/pi-acp/index.js --terminal-login",
  )
  assert.equal(terminalLogin([{ id: "x", name: "agent" }], "/usr/bin/node", []), null)
  assert.equal(terminalLogin(null, "/usr/bin/node", []), null)
  assert.equal(shellLine(["a'b", "c d", "plain-1.js"]), "'a'\\''b' 'c d' plain-1.js")
})

test("картинки ACP: в ответе, в результате инструмента и в повторе сообщения пользователя", () => {
  const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
  const url = "data:image/png;base64,iVBORw0KGgo="
  assert.equal(blockImage(png), url)
  assert.equal(blockImage({ type: "image", mimeType: "text/html", data: "PGI+" }), null)
  // Файл: путь, его читает ядро (только в папках сессий агента).
  assert.equal(blockImage({ type: "image", uri: "file:///home/u/my%20project/dot.png" }), "/home/u/my project/dot.png")
  assert.equal(blockImage({ type: "image", uri: "file://host/etc/x.png" }), null)
  assert.equal(blockImage({ type: "image", uri: "https://example.com/a.png" }), "https://example.com/a.png")

  let s = startTurn(emptyAcpChat())
  s = applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Вот снимок:" } })
  s = applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: png })
  const answer = s.items.at(-1) as { kind: string; text: string; images?: string[] }
  assert.equal(answer.kind, "assistant")
  assert.equal(answer.text, "Вот снимок:")
  assert.deepEqual(answer.images, [url])

  s = applyUpdate(s, { sessionUpdate: "tool_call", toolCallId: "t", title: "read shot.png", status: "pending" })
  s = applyUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content: [{ type: "content", content: { type: "text", text: "Read image" } }, { type: "content", content: png }] })
  const tool = s.items.at(-1) as { kind: string; result?: string; images?: string[] }
  assert.equal(tool.result, "Read image")
  assert.deepEqual(tool.images, [url])
  // Последующее обновление без содержимого картинки не теряет.
  s = applyUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" })
  assert.deepEqual((s.items.at(-1) as { images?: string[] }).images, [url])

  // Повтор истории: текст и картинка одного сообщения пользователя.
  let r = emptyAcpChat()
  r = applyUpdate(r, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "что на картинке?" } }, true)
  r = applyUpdate(r, { sessionUpdate: "user_message_chunk", content: png }, true)
  assert.equal(r.items.length, 1)
  assert.deepEqual(r.items[0], { ...r.items[0], kind: "user", text: "что на картинке?", images: [url] })
})

test("ссылки на файлы в ответе: resource_link и resource становятся Markdown-ссылками", () => {
  assert.equal(blockLink({ type: "resource_link", uri: "file:///home/u/my%20project/out.html", name: "out.html" }), "[out.html](/home/u/my%20project/out.html)")
  assert.equal(blockLink({ type: "resource", resource: { uri: "file:///home/u/a.md", text: "# A" } }), "[a.md](/home/u/a.md)")
  assert.equal(blockLink({ type: "resource_link", uri: "https://example.com/a.md", name: "a" }), null)
  assert.equal(blockLink({ type: "text", text: "x" }), null)
  let s = startTurn(emptyAcpChat())
  s = applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Готово:" } })
  s = applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "resource_link", uri: "file:///home/u/w/report.md", name: "report.md" } })
  const last = s.items.at(-1)
  assert.equal(last?.kind, "assistant")
  assert.ok(last?.kind === "assistant" && last.text.includes("[report.md](/home/u/w/report.md)"))
})

test("вход Claude Code: два способа в терминале и состояние из auth/status_update", () => {
  const methods = [
    { id: "claude-ai-login", name: "Claude Subscription", type: "terminal", args: ["--cli", "auth", "login", "--claudeai"] },
    { id: "console-login", name: "Anthropic Console", type: "terminal", args: ["--cli", "auth", "login", "--console"] },
    { id: "key", name: "Key", type: "env_var" },
  ]
  const got = terminalLogins(methods, "/usr/bin/node", ["/a b/index.js"])
  assert.deepEqual(
    got.map((m) => [m.id, m.name]),
    [
      ["claude-ai-login", "Claude Subscription"],
      ["console-login", "Anthropic Console"],
    ],
  )
  assert.equal(got[1].command, "/usr/bin/node '/a b/index.js' --cli auth login --console")
  assert.equal(terminalLogin(methods, "/usr/bin/node", []), "/usr/bin/node --cli auth login --claudeai")
  assert.equal(authState("auth/status_update", { state: "unauthenticated" }), false)
  assert.equal(authState("auth/status_update", { state: "authenticated" }), true)
  assert.equal(authState("auth/status_update", { state: "?" }), null)
  assert.equal(authState("session/update", { state: "authenticated" }), null)
})
