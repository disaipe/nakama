import assert from "node:assert/strict"
import { test } from "node:test"

import type { Item } from "../src/chat-model.ts"
import {
  CHUNK,
  COMMAND_TTL_MS,
  FIELD_LIMIT,
  LOG_LIMIT,
  MODEL_LIMIT,
  PRESENCE_MS,
  PROTOCOL,
  SESSION_LIMIT,
  checkCommand,
  hostModels,
  hostOnline,
  newerProtocol,
  projectOf,
  chunkItems,
  inboxEntry,
  inside,
  parseCommand,
  pathKey,
  pushDone,
  pushLog,
  selectSessions,
  trimItem,
  fileId,
  type Command,
  type Policy,
} from "../src/companion-model.ts"

test("ключ сессии в путь канала: только разрешённые знаки, без точки в начале, однозначно", () => {
  assert.equal(pathKey("claude/0b1c-2d"), "claude=2F0b1c-2d")
  assert.equal(pathKey(".x/a.b"), "=2Ex=2Fa.b")
  assert.equal(pathKey("hermes-local/сес"), "hermes-local=2F=D1=81=D0=B5=D1=81")
  assert.match(pathKey("a/b c!(*)~'"), /^[A-Za-z0-9._=-]+$/)
  assert.notEqual(pathKey("a/b"), pathKey("a=2Fb"), "знак = тоже кодируется")
})

test("путь команды: устройство и id", () => {
  assert.deepEqual(inboxEntry("inbox/dev1/c123.json"), { device: "dev1", id: "c123" })
  assert.equal(inboxEntry("inbox/c123.json"), null)
  assert.equal(inboxEntry("outbox/x.json"), null)
})

test("папка внутри проекта: границы по компонентам пути", () => {
  assert.ok(inside("/home/u/Dev/nakama", "/home/u/Dev/nakama"))
  assert.ok(inside("/home/u/Dev/nakama/apps", "/home/u/Dev/nakama/"))
  assert.ok(!inside("/home/u/Dev/nakama-old", "/home/u/Dev/nakama"))
  assert.ok(!inside("/home/u", ""))
})

test("элемент ленты: длинные поля обрезаны, data:-картинки не передаются", () => {
  const long = "x".repeat(FIELD_LIMIT + 10)
  const tool = trimItem({ kind: "tool", id: "t", name: "bash", context: "ls", result: long, args: { cmd: long }, images: ["data:image/png;base64,AA", "https://e.com/a.png"], state: "done" })
  assert.equal((tool as { result: string }).result.length, FIELD_LIMIT)
  assert.equal(typeof (tool as { args: unknown }).args, "string")
  assert.equal(tool.truncated, true)
  assert.deepEqual((tool as { images: string[] }).images, ["https://e.com/a.png"])
  assert.equal(tool.imagesOmitted, 1)
  const short = trimItem({ kind: "assistant", id: "a", text: "ok", streaming: false })
  assert.equal(short.truncated, undefined)
  assert.equal(short.imagesOmitted, undefined)
  const user = trimItem({ kind: "user", id: "u", text: "hi", images: ["/home/u/pic.png"] })
  assert.equal("images" in user, false, "пути ПК не уходят на телефон")
})

test("картинки: свои копии ссылкой nakama-media, ошибки причиной, неготовые счётом", () => {
  const ref = (src: string) => (src === "data:a" ? "nakama-media:" + "a".repeat(32) : src === "/bad.png" ? { error: "нет файла" } : undefined)
  const user = trimItem({ kind: "user", id: "u", text: "hi", images: ["data:a", "https://e.com/x.png", "/bad.png", "data:later"] }, ref)
  assert.deepEqual((user as { images: string[] }).images, ["nakama-media:" + "a".repeat(32), "https://e.com/x.png"])
  assert.deepEqual(user.imagesFailed, ["нет файла"])
  assert.equal(user.imagesOmitted, 1)
  const chunks = chunkItems([{ kind: "user", id: "u", text: "", images: ["data:a"] }], ref)
  assert.deepEqual((chunks[0][0] as { images: string[] }).images, ["nakama-media:" + "a".repeat(32)])
})

test("команда media: только id из 32 шестнадцатеричных знаков", () => {
  const now = Date.now()
  const id = "0123456789abcdef0123456789abcdef"
  assert.deepEqual(parseCommand({ id: "c0001", createdAt: now, kind: "media", session: "a/1", media: id }, "c0001"), { id: "c0001", createdAt: now, kind: "media", session: "a/1", media: id })
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "media", session: "a/1", media: "../x" }, "c0001"), null)
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "media", media: id }, "c0001"), null)
})

test("команда file: путь как в ответе, id одинаков на ПК и телефоне", async () => {
  const now = Date.now()
  assert.deepEqual(parseCommand({ id: "c0001", createdAt: now, kind: "file", session: "a/1", path: "src/x.ts" }, "c0001"), { id: "c0001", createdAt: now, kind: "file", session: "a/1", path: "src/x.ts" })
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "file", session: "a/1", path: "  " }, "c0001"), null)
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "file", session: "a/1", path: "x".repeat(5000) }, "c0001"), null)
  const id = await fileId("a/1", "src/x.ts")
  assert.match(id, /^[0-9a-f]{32}$/)
  assert.equal(await fileId("a/1", "src/x.ts"), id)
  assert.notEqual(await fileId("a/2", "src/x.ts"), id)
})

test("лента кусками по CHUNK", () => {
  const items: Item[] = Array.from({ length: CHUNK * 2 + 3 }, (_, i) => ({ kind: "notice", id: `n${i}`, text: "x", tone: "info" }))
  const chunks = chunkItems(items)
  assert.deepEqual(chunks.map((c) => c.length), [CHUNK, CHUNK, 3])
  assert.equal(chunks[2][2].id, `n${CHUNK * 2 + 2}`)
  assert.deepEqual(chunkItems([]), [])
})

test("сессии для телефона: агент и проект разрешены, новые сверху, предел", () => {
  const rows = [
    { key: "a/1", agent: "a", title: "", cwd: "/p/x", updated: 1 },
    { key: "a/2", agent: "a", title: "", cwd: "/p/x/sub", updated: 3 },
    { key: "b/1", agent: "b", title: "", cwd: "/p/x", updated: 5 },
    { key: "a/3", agent: "a", title: "", cwd: "/q", updated: 9 },
  ]
  assert.deepEqual(selectSessions(rows, ["a"], ["/p/x"]).map((r) => r.key), ["a/2", "a/1"])
  assert.deepEqual(selectSessions(rows, [], ["/p/x"]), [])
  const many = Array.from({ length: SESSION_LIMIT + 5 }, (_, i) => ({ key: `a/${i}`, agent: "a", title: "", cwd: "/p", updated: i }))
  assert.equal(selectSessions(many, ["a"], ["/p"]).length, SESSION_LIMIT)
})

test("разбор команды: форма, id совпадает с файлом, пустой текст", () => {
  const now = 1000
  assert.deepEqual(parseCommand({ id: "c0001", createdAt: now, kind: "new", agent: "a", project: "/p", text: "сделай" }, "c0001"), {
    id: "c0001",
    createdAt: now,
    kind: "new",
    agent: "a",
    project: "/p",
    text: "сделай",
  })
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "new", agent: "a", project: "/p", text: "сделай" }, "c0002"), null)
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "prompt", session: "a/1", text: "   " }, "c0001"), null)
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "rm", session: "a/1" }, "c0001"), null)
  assert.equal(parseCommand({ id: "c0001", kind: "cancel", session: "a/1" }, "c0001"), null, "без времени")
  assert.equal(parseCommand({ id: "../x", createdAt: now, kind: "cancel", session: "a/1" }, "../x"), null)
  const perm = parseCommand({ id: "c0001", createdAt: now, kind: "respond", session: "a/1", answer: { kind: "permission", requestId: "r", optionId: null } }, "c0001")
  assert.equal(perm?.kind, "respond")
  const q = parseCommand({ id: "c0001", createdAt: now, kind: "respond", session: "a/1", answer: { kind: "question", key: "k", answer: { answers: { q1: "да", q2: null } } } }, "c0001")
  assert.deepEqual(q?.kind === "respond" && q.answer, { kind: "question", key: "k", answer: { answers: { q1: "да", q2: null } } })
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "respond", session: "a/1", answer: { kind: "form", requestId: "r", answer: { n: 1 } } }, "c0001"), null)
})

test("проверка команды: повтор, срок, агент, проект, сессия, ответы", () => {
  const now = 10 * COMMAND_TTL_MS
  const p: Policy = { now, agents: ["a"], projects: ["/p"], sessions: new Set(["a/1"]), done: new Set(["old1"]), respond: true }
  const base = { createdAt: now - 1000 }
  const cmd = (c: Partial<Command> & { kind: Command["kind"] }) => ({ id: "c0001", ...base, ...c }) as Command
  assert.equal(checkCommand(cmd({ kind: "new", agent: "a", project: "/p", text: "x" }), p), null)
  assert.equal(checkCommand(cmd({ kind: "new", agent: "b", project: "/p", text: "x" }), p), "agent")
  assert.equal(checkCommand(cmd({ kind: "new", agent: "a", project: "/p/sub", text: "x" }), p), "project", "только отмеченный проект целиком")
  assert.equal(checkCommand(cmd({ kind: "prompt", session: "a/2", text: "x" }), p), "session")
  assert.equal(checkCommand(cmd({ kind: "cancel", session: "a/1" }), p), null)
  assert.equal(checkCommand({ ...cmd({ kind: "cancel", session: "a/1" }), id: "old1" }, p), "repeat")
  assert.equal(checkCommand({ ...cmd({ kind: "cancel", session: "a/1" }), createdAt: now - COMMAND_TTL_MS - 1 }, p), "expired")
  assert.equal(checkCommand({ ...cmd({ kind: "cancel", session: "a/1" }), createdAt: now + COMMAND_TTL_MS + 1 }, p), "expired", "часы телефона впереди")
  const respond = cmd({ kind: "respond", session: "a/1", answer: { kind: "permission", requestId: "r", optionId: "ok" } })
  assert.equal(checkCommand(respond, p), null)
  assert.equal(checkCommand(respond, { ...p, respond: false }), "respond")
})

test("модель новой сессии: только из списка агента, без модели: как на ПК", () => {
  const now = 10 * COMMAND_TTL_MS
  const p: Policy = { now, agents: ["a", "b"], projects: ["/p"], sessions: new Set(), done: new Set(), respond: true, models: new Map([["a", ["x/fast", "x/slow"]]]) }
  const cmd = (model?: string, agent = "a") => ({ id: "c0001", createdAt: now, kind: "new", agent, project: "/p", text: "t", ...(model === undefined ? {} : { model }) }) as Command
  assert.equal(checkCommand(cmd(), p), null)
  assert.equal(checkCommand(cmd("x/slow"), p), null)
  assert.equal(checkCommand(cmd("x/other"), p), "model")
  assert.equal(checkCommand(cmd("x/fast", "b"), p), "model", "у агента нет списка моделей")
  assert.equal(checkCommand(cmd("x/fast"), { ...p, models: undefined }), "model")
  const parsed = parseCommand({ id: "c0001", createdAt: now, kind: "new", agent: "a", project: "/p", text: "t", model: "x/fast" }, "c0001")
  assert.equal(parsed?.kind === "new" ? parsed.model : null, "x/fast")
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "new", agent: "a", project: "/p", text: "t", model: "" }, "c0001"), null)
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "new", agent: "a", project: "/p", text: "t", model: 5 }, "c0001"), null)
})

test("модели для host.json: настройка модели, одинаковые подписи с значением, предел", () => {
  assert.equal(hostModels(null), null)
  assert.equal(hostModels([{ id: "mode", name: "Mode", currentValue: "a", options: [{ value: "a", name: "A" }] }]), null)
  const r = hostModels([
    { id: "thought", name: "T", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "low" }] },
    { id: "model", name: "Model", category: "model", currentValue: "p1/m", options: [{ value: "p1/m", name: "m" }, { value: "p2/m", name: "m" }, { value: "p1/k", name: "k" }] },
  ])
  assert.deepEqual(r, { model: "p1/m", models: [{ value: "p1/m", name: "m (p1/m)" }, { value: "p2/m", name: "m (p2/m)" }, { value: "p1/k", name: "k" }] })
  const many = Array.from({ length: MODEL_LIMIT + 5 }, (_, i) => ({ value: `v${i}`, name: `n${i}` }))
  assert.equal(hostModels([{ id: "model", name: "M", currentValue: "", options: many }])?.models.length, MODEL_LIMIT)
  assert.equal(hostModels([{ id: "model", name: "M", currentValue: "", options: many }])?.model, null)
})

test("журнал и выполненные id: пределы и замена", () => {
  let log = pushLog([], { id: "a", at: 1, device: "d", kind: "new", state: "accepted" })
  log = pushLog(log, { id: "a", at: 2, device: "d", kind: "new", state: "done" })
  assert.deepEqual(log.map((e) => e.state), ["done"])
  for (let i = 0; i < LOG_LIMIT + 3; i++) log = pushLog(log, { id: `x${i}`, at: i, device: "d", kind: "cancel", state: "done" })
  assert.equal(log.length, LOG_LIMIT)
  assert.equal(log[0].id, `x${LOG_LIMIT + 2}`)
  let done: string[] = []
  for (let i = 0; i < 600; i++) done = pushDone(done, `id${i}`)
  assert.equal(done.length, 500)
  assert.equal(done.at(-1), "id599")
})

test("телефон: ПК в сети по свежей метке, проект по самой глубокой папке, новый формат", () => {
  const now = 1_000_000_000
  assert.equal(hostOnline(null, now), false)
  assert.equal(hostOnline({ seen: now - PRESENCE_MS }, now), true)
  assert.equal(hostOnline({ seen: now - PRESENCE_MS - 1 }, now), false)
  assert.equal(hostOnline({ seen: now + 30_000 }, now), true, "часы телефона отстают")
  const projects = [
    { path: "/home/u/dev", name: "dev" },
    { path: "/home/u/dev/app", name: "app" },
  ]
  assert.equal(projectOf("/home/u/dev/app/src", projects)?.name, "app")
  assert.equal(projectOf("/home/u/dev/apple", projects)?.name, "dev", "app не префикс apple")
  assert.equal(projectOf("/home/u/other", projects), null)
  assert.equal(newerProtocol({ protocol: PROTOCOL }), false)
  assert.equal(newerProtocol({ protocol: PROTOCOL + 1 }), true)
  assert.equal(newerProtocol(null), false)
})
