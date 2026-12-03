import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  applySessionSetup,
  applyUpdate,
  authRequired,
  emptyAcpChat,
  finishReplay,
  finishTurn,
  parseSessions,
  setConfigValue,
  startTurn,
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
