import assert from "node:assert/strict"
import { test } from "node:test"

import type { HermesEvent } from "@nakama/plugin-api"
import {
  addRequest,
  approvalFields,
  addUserInput,
  applyEvent,
  applySnapshot,
  emptyChat,
  fromTranscript,
  prependHistory,
  reconcileFinal,
  settleInput,
  type AssistantItem,
  type ChatState,
  type ToolItem,
  type UserItem,
} from "../src/model.ts"

let seq = 0
const ev = (type: string, payload: Record<string, unknown> = {}, extra: Partial<HermesEvent> = {}): HermesEvent => ({
  type,
  session_id: "s1",
  admission_id: "a1",
  seq: ++seq,
  replay_epoch: "e1",
  payload,
  ...extra,
})
const run = (s: ChatState, events: HermesEvent[]) => events.reduce(applyEvent, s)
const assistants = (s: ChatState) => s.items.filter((i): i is AssistantItem => i.kind === "assistant")

test("ход как в живом gateway: поток, инструмент, итог", () => {
  let s = addUserInput(emptyChat(), "Выполни echo", "i1")
  s = settleInput(s, "i1", { admissionId: "a1", queued: true })
  s = run(s, [
    ev("session.info", { pending: [{ admission_id: "a1", input_id: "i1", text: "Выполни echo", status: "started" }], running: true }),
    ev("message.start"),
    ev("thinking.delta", { text: "( ˘⌣˘) deliberating..." }),
    ev("tool.generating", { name: "terminal" }),
    ev("tool.start", { tool_id: "t1", name: "terminal", context: "echo nakama", args: { command: "echo nakama" } }),
    ev("tool.complete", { tool_id: "t1", name: "terminal", result: '{"output": "nakama"}', duration_s: 0.28, is_error: false }),
    ev("message.delta", { text: "nak" }),
    ev("message.delta", { text: "ama" }),
    ev("message.complete", { content: "nakama", outcome: "completed" }),
    ev("session.info", { pending: [], running: false }),
  ])
  assert.equal(s.running, false)
  assert.equal(s.status, null)
  const user = s.items[0] as UserItem
  assert.equal(user.queued, false)
  const tool = s.items.find((i): i is ToolItem => i.kind === "tool")!
  assert.equal(tool.state, "done")
  assert.equal(tool.result, '{"output": "nakama"}')
  assert.equal(tool.durationS, 0.28)
  assert.deepEqual(assistants(s).map((a) => [a.text, a.streaming]), [["nakama", false]])
  // Время: у своего сообщения с отправки, у ответа с конца хода.
  const now = Date.now() / 1000
  assert.ok(user.time && Math.abs(user.time - now) < 5)
  assert.ok(assistants(s)[0]!.time && Math.abs(assistants(s)[0]!.time! - now) < 5)
})

test("время сообщений из истории: у вопроса и у ответа", () => {
  const items = fromTranscript([
    { row_kind: "message", row_id: 1, role: "user", text: "Привет", timestamp: 1795774772.6 },
    { row_kind: "message", row_id: 2, role: "assistant", text: "Здравствуйте", timestamp: 1795774813.6 },
  ])
  assert.deepEqual(
    items.map((i) => (i.kind === "user" || i.kind === "assistant" ? i.time : null)),
    [1795774772.6, 1795774813.6],
  )
})

test("итог это только последний кусок: текст до инструмента не теряется и не повторяется", () => {
  const s = run(emptyChat(), [
    ev("message.start"),
    ev("message.delta", { text: "Сначала проверю. " }),
    ev("tool.start", { tool_id: "t1", name: "read_file", context: "a.txt" }),
    ev("tool.complete", { tool_id: "t1", result: "ok" }),
    ev("message.delta", { text: "Готово." }),
    ev("message.complete", { content: "Готово." }),
  ])
  assert.deepEqual(assistants(s).map((a) => a.text), ["Сначала проверю. ", "Готово."])
  // Итог совпал с уже показанным текстом до инструмента: новый блок не нужен.
  const t = run(emptyChat(), [
    ev("message.delta", { text: "Всё сделано." }),
    ev("tool.start", { tool_id: "t2", name: "todo" }),
    ev("tool.complete", { tool_id: "t2" }),
    ev("message.complete", { content: "Всё сделано." }),
  ])
  assert.deepEqual(assistants(t).map((a) => a.text), ["Всё сделано."])
})

test("итог длиннее потока дописывает хвост; поток без итога остаётся", () => {
  assert.equal(reconcileFinal("При", "Привет"), "Привет")
  assert.equal(reconcileFinal("Привет", ""), "Привет")
  assert.equal(reconcileFinal("", "Привет"), "Привет")
  assert.equal(reconcileFinal("Длинный текст. Итог", "Итог"), "Длинный текст. Итог")
})

test("повтор событий после переподключения пропускается по seq", () => {
  const start = ev("message.start")
  const a = ev("message.delta", { text: "раз" })
  const b = ev("message.delta", { text: "два" })
  let s = run(emptyChat(), [start, a, b])
  s = run(s, [a, b])
  assert.equal(assistants(s)[0].text, "раздва")
  // Новая эпоха (gateway перезапущен): нумерация заново, события принимаются.
  s = applyEvent(s, { ...ev("message.delta", { text: "три" }), seq: 1, replay_epoch: "e2" })
  assert.equal(assistants(s)[0].text, "раздватри")
})

test("прерванный ход: инструмент не остаётся выполняющимся, исход виден", () => {
  const s = run(emptyChat(), [
    ev("message.start"),
    ev("tool.start", { tool_id: "t1", name: "terminal", context: "sleep 100" }),
    // Как в живом gateway при session.interrupt.
    ev("message.complete", { text: "", content: "", outcome: "cancelled", status: "interrupted" }),
  ])
  assert.equal((s.items[0] as ToolItem).state, "error")
  assert.equal(assistants(s).length, 1)
  assert.equal(assistants(s)[0].outcome, "interrupted")
  assert.equal(assistants(s)[0].text, "")
  const e = run(emptyChat(), [ev("message.start"), ev("message.delta", { text: "x" }), ev("message.complete", { outcome: "failed", error: "rate limit" })])
  assert.equal(assistants(e)[0].outcome, "failed")
  assert.equal(assistants(e)[0].error, "rate limit")
})

test("сообщение другого клиента появляется из очереди session.info", () => {
  const s = run(emptyChat(), [
    ev("session.info", { pending: [{ admission_id: "a9", input_id: "tui-1", text: "из терминала", status: "queued" }] }),
    ev("message.start", {}, { admission_id: "a9" }),
  ])
  const u = s.items[0] as UserItem
  assert.equal(u.text, "из терминала")
  assert.equal(u.admissionId, "a9")
})

test("очередь: сообщение ждёт, пока идёт ход, и снимается с ожидания при его начале", () => {
  let s = run(emptyChat(), [ev("message.start")])
  s = addUserInput(s, "второе", "i2")
  s = settleInput(s, "i2", { admissionId: "a2", queued: true })
  assert.equal((s.items.at(-1) as UserItem).queued, true)
  s = run(s, [ev("message.complete", { content: "" }), ev("message.start", {}, { admission_id: "a2" })])
  assert.equal((s.items.find((i) => i.kind === "user") as UserItem).queued, false)
  const failed = settleInput(addUserInput(emptyChat(), "x", "i3"), "i3", { error: "busy" })
  assert.equal((failed.items[0] as UserItem).failed, "busy")
})

test("ход начался раньше ответа на prompt.submit: одно сообщение, не «в очереди»", () => {
  let s = addUserInput(emptyChat(), "почисти build", "i5")
  s = run(s, [
    ev("session.info", { pending: [{ admission_id: "a5", input_id: "other-id", text: "почисти build", status: "started" }], running: true }, { admission_id: undefined }),
    ev("message.start", {}, { admission_id: "a5" }),
  ])
  s = settleInput(s, "i5", { admissionId: "a5", queued: true })
  const users = s.items.filter((i): i is UserItem => i.kind === "user")
  assert.equal(users.length, 1)
  assert.equal(users[0].inputId, "i5")
  assert.equal(users[0].queued, false)
})

test("вопросы: запрос и событие об одном подтверждении: одна карточка; settled убирает", () => {
  let s = addRequest(emptyChat(), {
    id: "srq-1",
    method: "approval",
    params: { session_id: "s1", request_id: "p1", command: "rm -rf build", description: "recursive delete", allow_permanent: false },
  })
  assert.deepEqual(s.questions[0].choices, ["once", "session", "deny"])
  s = applyEvent(s, ev("approval.request", { prompt_id: "p1", request_id: "p1", execution_generation: 3, choices: ["once", "deny"], command: "rm -rf build" }))
  assert.equal(s.questions.length, 1)
  assert.equal(s.questions[0].rpcId, "srq-1")
  assert.equal(s.questions[0].promptId, "p1")
  assert.equal(s.questions[0].generation, 3)
  s = applyEvent(s, ev("approval.settled", { prompt_id: "p1" }))
  assert.equal(s.questions.length, 0)

  let c = addRequest(emptyChat(), {
    id: "srq-2",
    method: "clarify",
    params: { session_id: "s1", questions: [{ qid: "q1", question: "Какой вариант?", choices: ["A", "B"] }] },
  })
  assert.equal(c.questions[0].kind, "clarify")
  assert.deepEqual(c.questions[0].questions?.[0].choices, ["A", "B"])
  c = applyEvent(c, ev("request.cancel", { id: "srq-2", method: "clarify" }))
  assert.equal(c.questions.length, 0)
})

test("история из session.transcript и подгрузка старых без повторов", () => {
  const rows = [
    { role: "user", row_id: 1, row_kind: "message", text: "Привет", timestamp: 1, display_metadata: { submission_id: "i1" } },
    { role: "tool", row_kind: "message", name: "terminal", context: "ls", tool_call_id: "t1", args: { command: "ls" } },
    { role: "assistant", row_id: 3, row_kind: "message", text: "Готово", reasoning: "думал" },
    { role: "assistant", row_id: 4, row_kind: "message", text: "" },
  ]
  const items = fromTranscript(rows)
  assert.deepEqual(items.map((i) => i.kind), ["user", "tool", "assistant"])
  assert.equal((items[0] as UserItem).inputId, "i1")
  assert.equal((items[2] as AssistantItem).reasoning, "думал")
  let s: ChatState = { ...emptyChat(), items: items.slice(1) }
  s = prependHistory(s, items)
  assert.deepEqual(s.items.map((i) => i.id), ["r1", "t1", "r3"])
})

test("снимок resume: ход идёт, точка повтора, открытые вопросы", () => {
  const s = applySnapshot(emptyChat(), {
    running: true,
    last_sequence: 40,
    replay_epoch: "e7",
    info: { title: "Тест" },
    pending: [{ admission_id: "a1", text: "x", status: "started" }],
    prompts: [{ kind: "clarify", prompt_id: "p2", execution_generation: 1, question: "Да?", choices: ["да", "нет"] }],
  })
  assert.equal(s.running, true)
  assert.equal(s.lastSeq, 40)
  assert.equal(s.title, "Тест")
  assert.deepEqual(s.questions[0].questions, [{ qid: "", question: "Да?", choices: ["да", "нет"], multi: false }])
  // Событие до точки снимка уже учтено.
  const same = applyEvent(s, { type: "message.delta", seq: 39, replay_epoch: "e7", payload: { text: "старое" } })
  assert.equal(same, s)
})

test("снимок resume: заполнение контекста из info.usage", () => {
  // Вид `tui_usage` gateway (`gateway/session_usage.py`).
  const s = applySnapshot(emptyChat(), { info: { usage: { model: "m", input: 10, context_used: 30000, context_max: 200000, context_percent: 15 } } })
  assert.deepEqual(s.usage, { contextTokens: 30000, contextLength: 200000 })
  // Сохранённая строка сессии без агента: счётчики есть, контекста нет: индикатор не выдумывается.
  assert.equal(applySnapshot(emptyChat(), { info: { usage: { model: "m", input: 10 } } }).usage, null)
  assert.equal(applySnapshot(emptyChat(), { info: {} }).usage, null)
  // Живое событие после снимка свежее.
  const next = applyEvent(s, { type: "session.usage", payload: { context_tokens: 31000, context_length: 200000 } })
  assert.deepEqual(next.usage, { contextTokens: 31000, contextLength: 200000 })
})

test("подтверждение от плагина Hermes: описание показывается вместо метки команды", () => {
  const rule = approvalFields("<terminal> (plugin approval rule)", "Approve running pwd\n\nsecond line")
  assert.deepEqual(rule, { command: "Approve running pwd\n\nsecond line", description: "" })
  assert.deepEqual(approvalFields("rm -rf build", "recursive delete"), { command: "rm -rf build", description: "recursive delete" })
  assert.deepEqual(approvalFields("", "Approve pwd"), { command: "Approve pwd", description: "" })
  const s = addRequest(emptyChat(), {
    id: 7,
    method: "approval",
    params: { request_id: "r1", command: "<terminal> (plugin approval rule)", description: "Approve running pwd" },
  })
  assert.equal(s.questions[0].command, "Approve running pwd")
  assert.equal(s.questions[0].description, "")
})
