import assert from "node:assert/strict"
import { test } from "node:test"

import type { AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"

import { Dispatcher, isOwnTool, type QueueAgents, type QueueIo, type SessionView, type TaskMcp } from "../src/queue/dispatcher.ts"
import { defaultRoles, type Role } from "../src/queue/roles.ts"
import { openParents } from "../src/queue/schedule.ts"
import { accept, approve, planGoal, retry, returnTask, stop, unapprove } from "../src/queue/state.ts"
import { parseSections, parseTask, renderNewTask, type NewTaskSpec, type Task, type TaskStatus } from "../src/queue/task.ts"

const PROJECT = "/home/u/my-project"

class FakeIo implements QueueIo {
  files = new Map<string, string>()
  worktrees: string[] = []
  async list() {
    return [...this.files.keys()].filter((p) => p.startsWith(".nakama/tasks/")).map((p) => p.slice(".nakama/tasks/".length))
  }
  async read(path: string) {
    return this.files.get(path) ?? null
  }
  async readIn(dir: string, path: string) {
    return this.files.get(`${dir}/${path}`) ?? null
  }
  async write(path: string, text: string) {
    assert.ok(this.files.has(path), `write of a missing file ${path}`)
    this.files.set(path, text)
  }
  async create(path: string, text: string) {
    if (this.files.has(path)) return false
    this.files.set(path, text)
    return true
  }
  async worktree(task: string, attempt: number) {
    const p = `/home/u/my-project.worktrees/${task}-a${attempt}`
    this.worktrees.push(p)
    return p
  }
  async goalWorktree(goal: string) {
    const p = `/home/u/my-project.worktrees/goal-${goal}`
    if (!this.worktrees.includes(p)) this.worktrees.push(p)
    return { path: p, branch: `nakama/${goal}` }
  }
  task(id: string): Task {
    return parseTask(this.files.get(`.nakama/tasks/${id}.md`)!, id)
  }
  text(id: string): string {
    return this.files.get(`.nakama/tasks/${id}.md`)!
  }
  events(id: string, ...lines: object[]) {
    const path = `.nakama/tasks/${id}.events.jsonl`
    this.files.set(path, (this.files.get(path) ?? "") + lines.map((l) => `${JSON.stringify({ v: 1, ts: "2026-12-10T20:00:00Z", task: id, ...l })}\n`).join(""))
  }
}

interface FakeSession {
  agent: string
  cwd: string
  tasks: TaskMcp
  config: Record<string, string>
  prompts: string[]
  view: SessionView
  end: (() => void) | null
}

const CLAUDE_OPTIONS: AcpConfigOption[] = [
  { id: "model", name: "Model", category: "model", currentValue: "default", options: ["default", "sonnet", "haiku"].map((v) => ({ value: v, name: v })) },
  { id: "effort", name: "Effort", category: "thought_level", currentValue: "default", options: ["default", "low", "high"].map((v) => ({ value: v, name: v })) },
]

/** Поддельный драйвер: сессии с видом, ход кончается по `endTurn`. */
class FakeAgents implements QueueAgents {
  sessions = new Map<string, FakeSession>()
  answered: { key: string; requestId: string; optionId: string | null }[] = []
  fail = false
  private n = 0
  async create(agent: string, cwd: string, o: { title: string; config?: Record<string, string>; tasks: TaskMcp }) {
    if (this.fail) return null
    const key = `${agent}/s${++this.n}`
    this.sessions.set(key, { agent, cwd, tasks: o.tasks, config: { ...(o.config ?? {}) }, prompts: [], view: { connected: true, running: false, permissions: [], forms: [], needsLogin: false, lastReply: null }, end: null })
    return key
  }
  formConfig(agent: string) {
    return agent === "hermes-local" ? CLAUDE_OPTIONS : null
  }
  configOptions() {
    return CLAUDE_OPTIONS
  }
  async setConfig(key: string, configId: string, value: string) {
    this.sessions.get(key)!.config[configId] = value
  }
  turn(key: string, text: string) {
    const s = this.sessions.get(key)!
    s.prompts.push(text)
    s.view = { ...s.view, running: true }
    return new Promise<boolean>((resolve) => {
      s.end = () => {
        s.view = { ...s.view, running: false }
        s.end = null
        resolve(true)
      }
    })
  }
  view(key: string) {
    return this.sessions.get(key)?.view ?? null
  }
  async answerPermission(key: string, requestId: string, optionId: string | null) {
    this.answered.push({ key, requestId, optionId })
    const s = this.sessions.get(key)!
    s.view = { ...s.view, permissions: s.view.permissions.filter((p) => p.requestId !== requestId) }
  }
  /** Конец хода сессии с ответом агента. */
  endTurn(key: string, reply: string | null = null) {
    const s = this.sessions.get(key)!
    s.view = { ...s.view, lastReply: reply }
    s.end?.()
  }
  only(): [string, FakeSession] {
    assert.equal(this.sessions.size, 1)
    return [...this.sessions.entries()][0]
  }
}

function roles(): Role[] {
  return defaultRoles("ru").map((r) => (r.id === "planner" ? { ...r, agent: "claude", model: "sonnet", effort: "high" } : { ...r, agent: "claude", model: "haiku", effort: "low" }))
}

function spec(over: Partial<NewTaskSpec> = {}): NewTaskSpec {
  return { title: "Экспорт в CSV", body: "Сделать экспорт истории.", role: "coder", acceptance: ["есть кнопка"], checks: ["npm test"], ...over }
}

function setup(tasks: [string, TaskStatus, Partial<NewTaskSpec>?][], limits = { total: 3, perAgent: 2 }) {
  const io = new FakeIo()
  for (const [id, status, over] of tasks) io.files.set(`.nakama/tasks/${id}.md`, renderNewTask(id, spec(over), status, []))
  const agents = new FakeAgents()
  const errors: unknown[] = []
  let clock = Date.parse("2026-12-10T20:00:00+03:00")
  const d = new Dispatcher({
    project: PROJECT,
    io,
    agents,
    roles,
    limits: () => limits,
    now: () => new Date((clock += 60_000)),
    onError: (e) => errors.push(e),
  })
  return { io, agents, d, errors }
}

/** Проход и всё, что он разбудил (конец хода запускает следующий проход в фоне). */
async function settle(d: Dispatcher) {
  for (let i = 0; i < 5; i++) {
    await d.tick()
    await new Promise((r) => setImmediate(r))
  }
}

test("запуск: worktree, сессия с сервером задач, модель и уровень роли, первый ход с постановкой", async () => {
  const { io, agents, d, errors } = setup([["T1", "ready"]])
  await settle(d)
  assert.deepEqual(errors, [])
  const [key, s] = agents.only()
  assert.equal(s.agent, "claude")
  assert.equal(s.cwd, "/home/u/my-project.worktrees/T1-a1")
  assert.deepEqual(s.tasks, { project: PROJECT, task: "T1", attempt: 1, tools: "worker" })
  assert.deepEqual(s.config, { model: "haiku", effort: "low" })
  assert.equal(s.prompts.length, 1)
  const p = s.prompts[0]
  assert.ok(p.startsWith("Следуй правилам проекта"), p)
  assert.ok(p.includes("# T1: Экспорт в CSV") && p.includes("Сделать экспорт истории.") && p.includes("есть кнопка") && p.includes("npm test"))
  assert.ok(p.includes("mcp__nakama-tasks__task_complete") && p.includes(".nakama/task/T1.result.json") && p.includes('"attempt":1'))
  const t = io.task("T1")
  assert.equal(t.status, "running")
  assert.deepEqual(
    { n: t.attempts[0].n, agent: t.attempts[0].agent, model: t.attempts[0].model, session: t.attempts[0].session, worktree: t.attempts[0].worktree, outcome: t.attempts[0].outcome },
    { n: 1, agent: "claude", model: "haiku", session: key, worktree: "/home/u/my-project.worktrees/T1-a1", outcome: null },
  )
  assert.match(parseSections(io.text("T1")).journal[0], /^\d\d:\d\d запущена попытка 1 \(coder: claude, haiku\)$/)
  // Повторный проход не запускает вторую попытку.
  await settle(d)
  assert.equal(agents.sessions.size, 1)
})

test("исход task_complete: на проверку; событие чужой попытки не применяется; текст файла сохраняется", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key] = agents.only()
  const before = io.text("T1").split("## Постановка")[1].split("## Журнал")[0]
  io.events("T1", { attempt: 7, type: "complete", summary: "чужое" }, { attempt: 1, type: "comment", text: "начал" }, { attempt: 1, type: "complete", summary: "готово", changed_files: ["a.ts"], checks_run: ["npm test"] })
  await settle(d)
  let t = io.task("T1")
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "complete")
  assert.equal(t.attempts[0].summary, "готово")
  assert.equal(t.eventsApplied, 3)
  const journal = parseSections(io.text("T1")).journal
  assert.ok(journal.some((l) => l.endsWith("агент: начал")))
  assert.ok(journal.some((l) => l.endsWith("агент: готово, попытка 1: готово")))
  assert.equal(io.text("T1").split("## Постановка")[1].split("## Журнал")[0], before)
  // Конец хода после исхода ничего не меняет.
  agents.endTurn(key, "всё сделал")
  await settle(d)
  t = io.task("T1")
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "complete")
})

test("конец хода без исхода: на проверку с последним ответом агента", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key] = agents.only()
  agents.endTurn(key, "Кажется, готово")
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "no_result")
  assert.equal(t.attempts[0].summary, "Кажется, готово")
})

test("result.json прежней версии (общий файл) читается, если своего нет", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key, s] = agents.only()
  io.files.set(`${s.cwd}/.nakama/task/result.json`, JSON.stringify({ id: "T1", attempt: 1, status: "done", summary: "через файл" }))
  agents.endTurn(key, "ответ")
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "complete")
  assert.equal(t.attempts[0].summary, "через файл")
})

test("разрешения: на свой инструмент диспетчер отвечает сам, чужое переводит в «Ждёт ответа» и обратно", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key, s] = agents.only()
  const options = [
    { optionId: "allow-once", name: "Yes", kind: "allow_once" },
    { optionId: "reject", name: "No", kind: "reject_once" },
  ]
  s.view = { ...s.view, permissions: [{ requestId: "r1", title: "nakama-tasks: task_comment", tool: "mcp__nakama-tasks__task_comment", options }] }
  await settle(d)
  assert.deepEqual(agents.answered, [{ key, requestId: "r1", optionId: "allow-once" }])
  assert.equal(io.task("T1").status, "running")
  s.view = { ...s.view, permissions: [{ requestId: "r2", title: "rm -rf build", tool: "Bash", options }] }
  await settle(d)
  let t = io.task("T1")
  assert.equal(t.status, "waiting")
  assert.equal(t.waiting, "разрешение: rm -rf build")
  assert.equal(agents.answered.length, 1)
  // Человек ответил в чате: работа продолжается.
  s.view = { ...s.view, permissions: [] }
  await settle(d)
  t = io.task("T1")
  assert.equal(t.status, "running")
  assert.equal(t.waiting, null)
  // Нужен вход: тоже ожидание.
  s.view = { ...s.view, needsLogin: true }
  await settle(d)
  assert.equal(io.task("T1").waiting, "нужен вход")
})

test("task_block: ждёт ответа; ответ человека в чате начинает ход, его конец без исхода: на проверку", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key, s] = agents.only()
  io.events("T1", { attempt: 1, type: "block", reason: "какой формат даты?", kind: "question" })
  agents.endTurn(key, "Вопрос задан")
  await settle(d)
  assert.equal(io.task("T1").status, "waiting")
  assert.equal(io.task("T1").waiting, "какой формат даты?")
  // Человек ответил в чате сессии (ход начал не диспетчер).
  s.view = { ...s.view, running: true }
  await settle(d)
  assert.equal(io.task("T1").status, "running")
  s.view = { ...s.view, running: false, lastReply: "Сделал в ISO" }
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].summary, "Сделал в ISO")
})

test("свой инструмент: по имени инструмента, без него по точному заголовку", () => {
  const p = { requestId: "1", options: [] }
  assert.equal(isOwnTool({ ...p, title: "x", tool: "mcp__nakama-tasks__task_complete" }), true)
  assert.equal(isOwnTool({ ...p, title: "nakama-tasks: task_complete", tool: "Bash" }), false)
  assert.equal(isOwnTool({ ...p, title: "nakama-tasks: task_block" }), true)
  assert.equal(isOwnTool({ ...p, title: "echo nakama-tasks: task_block" }), false)
})

test("падение агента: новая попытка в новой сессии, после третьей failed", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  for (let i = 1; i <= 3; i++) {
    const s = [...agents.sessions.values()].at(-1)!
    assert.equal(s.tasks.attempt, i)
    s.view = { ...s.view, connected: false }
    s.end?.()
    await settle(d)
  }
  const t = io.task("T1")
  assert.equal(t.status, "failed")
  assert.deepEqual(
    t.attempts.map((a) => a.outcome),
    ["crashed", "crashed", "crashed"],
  )
  assert.equal(agents.sessions.size, 3)
})

test("агент не запустился: попытка прервана и повторяется до трёх раз", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  agents.fail = true
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.status, "failed")
  assert.equal(t.attempts.length, 3)
})

test("нет модели роли у агента: «Ждёт ответа» с причиной, без хода", async () => {
  const { io, agents, d } = setup([["T1", "ready", { model: "gpt-x" }]])
  await settle(d)
  const [, s] = agents.only()
  assert.equal(s.prompts.length, 0)
  const t = io.task("T1")
  assert.equal(t.status, "waiting")
  assert.equal(t.waiting, "нет модели gpt-x")
  await settle(d)
  assert.equal(io.task("T1").status, "waiting")
})

test("Hermes: модель и уровень уходят в создание сессии", async () => {
  const { agents, d } = setup([["T1", "ready", { agent: "hermes-local", model: "sonnet", effort: "high" }]])
  await settle(d)
  const [, s] = agents.only()
  assert.deepEqual(s.config, { model: "sonnet", effort: "high" })
})

test("лимиты: не больше мест на агента, задача с открытой зависимостью ждёт", async () => {
  const { agents, d } = setup(
    [
      ["T1", "ready"],
      ["T2", "ready"],
      ["T3", "ready", { parents: ["T1"] }],
    ],
    { total: 3, perAgent: 1 },
  )
  await settle(d)
  assert.equal(agents.sessions.size, 1)
  assert.equal([...agents.sessions.values()][0].tasks.task, "T1")
})

test("проект без worktree: папка проекта", async () => {
  const { io, agents, d } = setup([["T1", "ready", { workspace: "project" }]])
  await settle(d)
  assert.equal(agents.only()[1].cwd, PROJECT)
  assert.deepEqual(io.worktrees, [])
})

test("планировщик: набор planner, задачи плана в backlog, занятый id заменён, связи без цикла", async () => {
  const { io, agents, d } = setup([
    ["T1", "ready", { kind: "goal", role: "planner", workspace: "project" }],
    ["T2", "done", { title: "Старая" }],
  ])
  await settle(d)
  const [key, s] = agents.only()
  assert.deepEqual(s.tasks, { project: PROJECT, task: "T1", attempt: 1, tools: "planner" })
  assert.deepEqual(s.config, { model: "sonnet", effort: "high" })
  assert.ok(s.prompts[0].includes("mcp__nakama-tasks__task_create"))
  io.events(
    "T1",
    { attempt: 1, type: "create", id: "T2", title: "Схема", body: "Таблица", role: "coder", parents: [], acceptance: ["есть"], checks: [] },
    { attempt: 1, type: "create", id: "T3", title: "Экспорт", body: "CSV", role: "coder", parents: ["T2"], acceptance: ["есть"], checks: ["npm test"] },
    { attempt: 1, type: "link", parent: "T3", child: "T4" },
  )
  agents.endTurn(key, "План готов")
  await settle(d)
  const goal = io.task("T1")
  assert.equal(goal.status, "review")
  // Планировщик просто закончил ход: «план готов», а не «без исхода».
  assert.equal(goal.attempts[0].outcome, "planned")
  assert.ok(parseSections(io.text("T1")).journal.some((l) => l.endsWith("план готов, попытка 1: задач 2, ждут одобрения")), io.text("T1"))
  const a = io.task("T3")
  const b = io.task("T4")
  assert.equal(a.title, "Схема")
  assert.equal(a.status, "backlog")
  assert.equal(a.parentGoal, "T1")
  assert.deepEqual(a.parents, [])
  assert.equal(b.title, "Экспорт")
  assert.deepEqual(b.parents, ["T3"])
  assert.equal(io.task("T2").title, "Старая")
  // Связь T3 → T4 из той же пачки: T3 переименована в T4, связь замкнулась бы на себя и не ставится.
  assert.equal(agents.sessions.size, 1)
})

test("возврат цели: подзадачи закрыты, ход в той же сессии планировщика с итогами, один раз", async () => {
  const { io, agents, d } = setup([["T1", "ready", { kind: "goal", role: "planner", workspace: "project" }]])
  await settle(d)
  const [key, s] = agents.only()
  io.events("T1", { attempt: 1, type: "create", id: "T2", title: "Схема", body: "x", role: "coder", parents: [], acceptance: ["есть"], checks: [] })
  agents.endTurn(key, "План готов")
  await settle(d)
  assert.equal(io.task("T2").status, "backlog")
  // Подзадачу одобрили, выполнили и приняли (как это сделает доска).
  const t2 = io.text("T2").replace("status: backlog", "status: done").replace("parents: []", "parents: []\nattempts:\n  - n: 1\n    ended: 2026-12-10T20:02:00+03:00\n    outcome: complete\n    summary: таблица есть")
  io.files.set(".nakama/tasks/T2.md", t2)
  await settle(d)
  assert.equal(agents.sessions.size, 1)
  assert.equal(s.prompts.length, 2)
  assert.ok(s.prompts[1].startsWith("Все задачи плана закрыты. Итоги:\n- T2 Схема (done): таблица есть"), s.prompts[1])
  let goal = io.task("T1")
  assert.equal(goal.status, "running")
  assert.equal(goal.attempts.length, 2)
  assert.equal(goal.attempts[1].session, key)
  assert.ok(parseSections(io.text("T1")).journal.some((l) => l.endsWith("подзадачи закрыты, цель снова у планировщика")))
  // Сервер сессии пишет с номером первой попытки: событие засчитывается текущей.
  io.events("T1", { attempt: 1, type: "comment", text: "добавлять нечего" })
  agents.endTurn(key, "Готово")
  await settle(d)
  goal = io.task("T1")
  assert.equal(goal.status, "review", io.text("T1"))
  // После возврата новых задач плана нет: обычный конец хода без исхода.
  assert.equal(goal.attempts[1].outcome, "no_result")
  assert.ok(parseSections(io.text("T1")).journal.some((l) => l.endsWith("агент: добавлять нечего")))
  // Повторно цель не возвращается.
  await settle(d)
  assert.equal(io.task("T1").status, "review")
  assert.equal(s.prompts.length, 2)
})

test("действия доски: одобрить и снять одобрение, недопустимый переход отклоняется, файл меняется только полями и журналом", async () => {
  const { io, agents, d } = setup([["T1", "backlog"]], { total: 0, perAgent: 2 })
  await settle(d)
  assert.equal(d.ready, true)
  const body = io.text("T1").split("## Постановка")[1].split("## Журнал")[0]
  await d.act("T1", approve)
  assert.equal(io.task("T1").status, "ready")
  await d.act("T1", unapprove)
  assert.equal(io.task("T1").status, "backlog")
  await assert.rejects(d.act("T1", retry), /not allowed/)
  await assert.rejects(d.act("T9", approve), /not found/)
  const journal = parseSections(io.text("T1")).journal
  assert.ok(journal[0].endsWith("одобрена, в очереди") && journal[1].endsWith("одобрение снято, снова в плане"), journal.join("|"))
  assert.equal(io.text("T1").split("## Постановка")[1].split("## Журнал")[0], body)
  assert.equal(d.textOf("T1"), io.text("T1"))
  assert.equal(agents.sessions.size, 0)
})

test("«Остановить» идущую попытку: failed, конец хода её уже не трогает; «Вернуть» продолжает ту же сессию", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key] = agents.only()
  await d.act("T1", (t) => stop(t, "2026-12-10T20:30:00+03:00"))
  agents.endTurn(key, "поздний ответ")
  await settle(d)
  let t = io.task("T1")
  assert.equal(t.status, "failed")
  assert.equal(t.attempts[0].outcome, "stopped")
  // Новая попытка: «Повторить» из failed, ход без исхода → проверка, «Вернуть» → та же сессия.
  await d.act("T1", retry)
  await settle(d)
  const key2 = io.task("T1").attempts[1].session!
  agents.endTurn(key2, "сделал")
  await settle(d)
  assert.equal(io.task("T1").status, "review")
  await d.act("T1", (x) => returnTask(x, "нет теста"))
  await settle(d)
  t = io.task("T1")
  assert.equal(t.status, "running")
  assert.equal(t.attempts[2].session, key2)
  assert.ok(agents.sessions.get(key2)!.prompts.at(-1)!.includes("нет теста"))
})

test("сессия ещё не готова (pending): попытка не считается упавшей", async () => {
  const { io, agents, d } = setup([["T1", "ready"]])
  await settle(d)
  const [key, s] = agents.only()
  s.view = { ...s.view, connected: false, pending: true }
  await settle(d)
  assert.equal(io.task("T1").status, "running")
  assert.equal(io.task("T1").attempts.length, 1)
  s.view = { ...s.view, connected: false, pending: false }
  await settle(d)
  assert.equal(io.task("T1").attempts[0].outcome, "crashed")
  assert.ok(key)
})

test("диалог «+ Цель» / «+ Задача»: следующий id, запись журнала, цель сразу у планировщика в папке проекта", async () => {
  const { io, agents, d } = setup([["T4", "done", { title: "Старая" }]])
  await settle(d)
  // Файл, появившийся мимо диспетчера, тоже занимает номер.
  io.files.set(".nakama/tasks/T5.md", renderNewTask("T5", spec({ title: "Чужая" }), "done", []))
  const task = await d.create(spec({ title: "Тесты", body: "Покрыть тестами." }), "backlog")
  assert.equal(task, "T6")
  const t6 = io.task("T6")
  assert.equal(t6.status, "backlog")
  assert.deepEqual(parseSections(io.text("T6")).journal.map((l) => l.replace(/^\d\d:\d\d /, "")), ["поставлена в план"])
  assert.equal(agents.sessions.size, 0)
  const goal = await d.create(spec({ kind: "goal", role: "planner", title: "Экспорт", workspace: "worktree" }), "ready")
  assert.equal(goal, "T7")
  await settle(d)
  const [key, s] = agents.only()
  // Планировщик цели работает в папке проекта, worktree не создаётся.
  assert.equal(s.cwd, PROJECT)
  assert.deepEqual(io.worktrees, [])
  assert.equal(s.tasks.tools, "planner")
  assert.ok(parseSections(io.text("T7")).journal[0].endsWith("поставлена, в очереди"))
  // Задачи плана получают рабочую папку цели.
  io.events("T7", { attempt: 1, type: "create", id: "T8", title: "Схема", body: "x", role: "coder", parents: [], acceptance: ["есть"], checks: [] })
  agents.endTurn(key, "План готов")
  await settle(d)
  assert.equal(io.task("T8").workspace, "worktree")
  assert.equal(io.task("T8").parentGoal, "T7")
})

test("цель с рабочей папкой «проект»: задачи плана работают в папке проекта", async () => {
  const { io, agents, d } = setup([["T1", "ready", { kind: "goal", role: "planner", workspace: "project" }]])
  await settle(d)
  const [key] = agents.only()
  io.events("T1", { attempt: 1, type: "create", id: "T2", title: "Схема", body: "x", role: "coder", parents: [], acceptance: ["есть"], checks: [] })
  agents.endTurn(key, "План готов")
  await settle(d)
  assert.equal(io.task("T2").workspace, "project")
})

test("свой result.json на задачу: исход соседа в той же папке не засчитывается", async () => {
  const { io, agents, d } = setup([["T1", "ready", { workspace: "project" }]])
  await settle(d)
  const [key] = agents.only()
  // Сосед по папке проекта записал свой файл и общий файл прежней версии.
  io.files.set(`${PROJECT}/.nakama/task/T2.result.json`, JSON.stringify({ id: "T2", attempt: 1, status: "done", summary: "чужое" }))
  io.files.set(`${PROJECT}/.nakama/task/result.json`, JSON.stringify({ id: "T2", attempt: 1, status: "done", summary: "чужое" }))
  io.files.set(`${PROJECT}/.nakama/task/T1.result.json`, JSON.stringify({ id: "T1", attempt: 1, status: "done", summary: "своё" }))
  agents.endTurn(key, "ответ")
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.attempts[0].outcome, "complete")
  assert.equal(t.attempts[0].summary, "своё")
})

test("папка проекта: задачи в ней идут по одной, worktree-задачи параллельно", async () => {
  const { io, agents, d } = setup([
    ["T1", "ready", { workspace: "project" }],
    ["T2", "ready", { workspace: "project" }],
    ["T3", "ready"],
  ])
  await settle(d)
  assert.equal(io.task("T1").status, "running")
  assert.equal(io.task("T2").status, "ready")
  assert.equal(io.task("T3").status, "running")
  const key = io.task("T1").attempts[0].session!
  agents.endTurn(key, "готово")
  await settle(d)
  assert.equal(io.task("T1").status, "review")
  assert.equal(io.task("T2").status, "running")
})

test("роль без модели: в попытку пишется модель сессии", async () => {
  const { io, d } = setup([["T1", "ready", { agent: "pi" }]])
  await settle(d)
  const t = io.task("T1")
  assert.equal(t.attempts[0].agent, "pi")
  assert.equal(t.attempts[0].model, "default")
  assert.match(parseSections(io.text("T1")).journal[0], /запущена попытка 1 \(coder: pi, default\)$/)
})

test("одобрение с открытой зависимостью: журнал называет, кого ждёт", async () => {
  const { io, d } = setup([
    ["T1", "backlog"],
    ["T2", "backlog", { parents: ["T1"] }],
  ], { total: 0, perAgent: 2 })
  await settle(d)
  const byId = () => new Map(d.list().map((x) => [x.id, x]))
  await d.act("T2", (t) => approve(t, openParents(t, byId())))
  assert.ok(parseSections(io.text("T2")).journal.at(-1)!.endsWith("одобрена, ждёт T1"))
})

const GOAL_DIR = "/home/u/my-project.worktrees/goal-T1"
const flowGoal: Partial<NewTaskSpec> = { kind: "goal", role: "planner", commits: "end", workspace: "worktree", body: "Таблицы в чате агента." }

test("цель новой версии: обсуждение в сессии цели, план в ней же, задачи в папке цели по одной, итог", async () => {
  const { io, agents, d, errors } = setup([["T1", "backlog", flowGoal]])
  await settle(d)
  const key = await d.discuss("T1")
  await settle(d)
  assert.deepEqual(errors, [])
  const [k, s] = agents.only()
  assert.equal(k, key)
  assert.equal(s.cwd, GOAL_DIR)
  assert.deepEqual(s.tasks, { project: PROJECT, task: "T1", attempt: 1, tools: "planner" })
  assert.deepEqual(s.config, { model: "sonnet", effort: "high" })
  assert.ok(s.prompts[0].startsWith("# T1: Экспорт в CSV\n\nТаблицы в чате агента.") && s.prompts[0].includes("## Сначала обсуждение"), s.prompts[0])
  let goal = io.task("T1")
  assert.deepEqual([goal.status, goal.session, goal.dir, goal.branch, goal.attempts.length], ["backlog", key, GOAL_DIR, "nakama/T1", 0])
  assert.ok(parseSections(io.text("T1")).journal.some((l) => l.endsWith("начато обсуждение цели")))
  // Конец хода обсуждения цель не трогает; повторное «Обсудить»: та же сессия без нового хода.
  agents.endTurn(key, "Какие колонки нужны?")
  await settle(d)
  assert.equal(io.task("T1").status, "backlog")
  assert.equal(await d.discuss("T1"), key)
  assert.equal(s.prompts.length, 1)
  // «Составить план»: ход в той же сессии, с инструкцией роли и способами создать задачи.
  await d.act("T1", planGoal)
  await settle(d)
  goal = io.task("T1")
  assert.equal(goal.status, "running")
  assert.equal(goal.attempts[0].session, key)
  assert.equal(goal.attempts[0].worktree, GOAL_DIR)
  assert.equal(agents.sessions.size, 1)
  assert.ok(s.prompts[1].startsWith("Обсуждение закончено, составь план по его итогам.\n\nРазбей цель") && s.prompts[1].includes("task_create") && s.prompts[1].includes('"tasks":['), s.prompts[1])
  const task = (id: string, title: string) => ({ attempt: 1, type: "create", id, title, body: "x", role: "coder", parents: [], acceptance: ["есть"], checks: [] })
  io.events("T1", task("T2", "Схема"), task("T3", "API"))
  agents.endTurn(key, "План готов")
  await settle(d)
  assert.equal(io.task("T1").status, "review")
  assert.equal(io.task("T1").attempts[0].outcome, "planned")
  for (const id of ["T2", "T3"]) await d.act(id, approve)
  await settle(d)
  // Одна папка цели: задачи без зависимостей всё равно идут по одной.
  assert.equal(io.task("T2").status, "running")
  assert.equal(io.task("T3").status, "ready")
  assert.equal(io.task("T2").attempts[0].worktree, GOAL_DIR)
  const t2 = io.task("T2").attempts[0].session!
  assert.equal(agents.sessions.get(t2)!.cwd, GOAL_DIR)
  io.events("T2", { attempt: 1, type: "complete", summary: "таблица есть" })
  await settle(d)
  // T2 на проверке держит папку цели: её изменения ещё не приняты.
  assert.equal(io.task("T2").status, "review")
  assert.equal(io.task("T3").status, "ready")
  await d.act("T2", accept)
  await settle(d)
  assert.equal(io.task("T3").status, "running")
  assert.equal(agents.sessions.get(io.task("T3").attempts[0].session!)!.cwd, GOAL_DIR)
  io.events("T3", { attempt: 1, type: "complete", summary: "API готово" })
  await settle(d)
  await d.act("T3", accept)
  await settle(d)
  // Все задачи закрыты: ход итога в сессии цели.
  goal = io.task("T1")
  assert.equal(goal.status, "running")
  assert.equal(s.prompts.length, 3)
  assert.ok(s.prompts[2].startsWith("Все задачи плана закрыты. Итоги:\n- T2 Схема (done): таблица есть\n- T3 API (done): API готово") && s.prompts[2].includes("```commit```"), s.prompts[2])
  agents.endTurn(key, "Сделано всё.\n```commit\nfeat: таблицы\n```")
  await settle(d)
  goal = io.task("T1")
  assert.equal(goal.status, "review")
  assert.equal(goal.attempts[1].outcome, "complete")
  assert.ok(parseSections(io.text("T1")).journal.some((l) => l.endsWith("итог готов, попытка 2")))
  assert.deepEqual(io.worktrees, [GOAL_DIR])
})

test("цель новой версии: задачи плана из сессии цели принимаются и между попытками (обсуждение)", async () => {
  const { io, agents, d } = setup([["T1", "backlog", flowGoal]])
  await settle(d)
  const key = await d.discuss("T1")
  await settle(d)
  io.events("T1", { attempt: 1, type: "create", id: "T2", title: "Схема", body: "x", role: "coder", parents: [], acceptance: ["есть"], checks: [] }, { attempt: 1, type: "complete", summary: "не применяется" })
  agents.endTurn(key, "Создал задачу")
  await settle(d)
  const t2 = io.task("T2")
  assert.deepEqual([t2.status, t2.parentGoal], ["backlog", "T1"])
  // Исход вне попытки не применяется: цель по-прежнему обсуждается.
  assert.equal(io.task("T1").status, "backlog")
})

test("планировщик без MCP: задачи плана из result.json (свои id планировщика), цель из идеи получает сессию", async () => {
  const { io, agents, d } = setup([["T1", "backlog", { ...flowGoal, workspace: "project" }]])
  await settle(d)
  await d.act("T1", planGoal)
  await settle(d)
  const [key, s] = agents.only()
  assert.equal(s.cwd, PROJECT)
  assert.ok(s.prompts[0].startsWith("Разбей цель"), s.prompts[0])
  assert.equal(io.task("T1").session, key)
  const plan = { id: "T1", attempt: 1, status: "done", tasks: [{ id: "P1", title: "Схема", body: "x", acceptance: ["есть"] }, { id: "P2", title: "API", body: "y", parents: ["P1"], acceptance: ["есть"] }, { id: "P3", title: "без критериев" }] }
  io.files.set(`${PROJECT}/.nakama/task/T1.result.json`, JSON.stringify(plan))
  agents.endTurn(key, "План в файле")
  await settle(d)
  assert.equal(io.task("T1").status, "review")
  assert.equal(io.task("T1").attempts[0].outcome, "planned")
  assert.deepEqual([io.task("T2").title, io.task("T3").title, io.task("T3").parents], ["Схема", "API", ["T2"]])
  assert.equal(io.files.has(".nakama/tasks/T4.md"), false)
})

/** Цель с выполненной задачей и её проверкой (роль reviewer). */
function reviewSetup(goal: Partial<NewTaskSpec> = {}) {
  return setup([
    ["T1", "review", { ...flowGoal, ...goal }],
    ["T2", "done", { parentGoal: "T1", title: "API" }],
    ["T3", "ready", { parentGoal: "T1", role: "reviewer", parents: ["T2"], title: "Проверка", checks: ["npm test -- api"] }],
  ])
}

test("проверка: запрет правок в постановке, вердикт «нужны доработки», «На доработку», повтор в той же сессии", async () => {
  const { io, agents, d, errors } = reviewSetup()
  await settle(d)
  const key = io.task("T3").attempts[0].session!
  const s = agents.sessions.get(key)!
  assert.ok(s.prompts[0].includes("Это проверка T3, попытка 1.") && s.prompts[0].includes("файлы в рабочей папке не меняй") && s.prompts[0].includes("changes_requested"), s.prompts[0])
  io.files.set(`${s.cwd}/.nakama/task/T3.result.json`, JSON.stringify({ id: "T3", attempt: 1, status: "changes_requested", summary: "Д1: IDOR в update" }))
  agents.endTurn(key, "Нужны доработки")
  await settle(d)
  let t3 = io.task("T3")
  assert.deepEqual([t3.status, t3.attempts[0].outcome, t3.attempts[0].summary], ["review", "changes_requested", "Д1: IDOR в update"])
  assert.ok(parseSections(io.text("T3")).journal.some((l) => l.endsWith("проверка: нужны доработки, попытка 1: Д1: IDOR в update")))
  // По кнопке: сама задача не появляется.
  assert.equal(io.files.has(".nakama/tasks/T4.md"), false)
  const fix = await d.requestFixes("T3", "Д1: IDOR в update (поправлено человеком)")
  await settle(d)
  assert.equal(fix, "T4")
  const t4 = io.task("T4")
  const sec = parseSections(io.text("T4"))
  assert.deepEqual([t4.role, t4.parentGoal, t4.title], ["coder", "T1", "Доработка по проверке T3: Проверка"])
  assert.ok(sec.statement.includes("Д1: IDOR в update (поправлено человеком)") && sec.checks.includes("npm test -- api"), io.text("T4"))
  t3 = io.task("T3")
  assert.deepEqual([t3.status, t3.parents, t3.fixes, t3.resume], ["ready", ["T2", "T4"], ["T4"], key])
  assert.ok(parseSections(io.text("T3")).journal.some((l) => l.endsWith("отправлена на доработку: T4, проверка повторится после неё")))
  // Доработка идёт, проверка ждёт её; после «Принять» проверка в прежней сессии.
  assert.equal(io.task("T4").status, "running")
  io.events("T4", { attempt: 1, type: "complete", summary: "владелец проверяется" })
  await settle(d)
  await d.act("T4", accept)
  await settle(d)
  t3 = io.task("T3")
  assert.equal(t3.status, "running")
  assert.equal(t3.attempts[1].session, key)
  assert.ok(s.prompts[1].startsWith("Доработка по твоим замечаниям сделана.") && s.prompts[1].includes("- T4 Доработка по проверке T3: Проверка (done): владелец проверяется") && s.prompts[1].includes("Это проверка T3, попытка 2."), s.prompts[1])
  // Вердикт через MCP: принять.
  io.events("T3", { attempt: 1, type: "complete", summary: "замечания устранены", verdict: "accept" })
  await settle(d)
  t3 = io.task("T3")
  assert.deepEqual([t3.status, t3.attempts[1].outcome], ["review", "complete"])
  assert.deepEqual(errors, [])
})

test("цель с доработками «сами»: задача ставится без кнопки, вердикт у обычной задачи не считается", async () => {
  const { io, agents, d } = reviewSetup({ reviewFixes: "auto" })
  assert.equal(io.task("T1").reviewFixes, "auto")
  await settle(d)
  const key = io.task("T3").attempts[0].session!
  io.events("T3", { attempt: 1, type: "complete", summary: "Д4: курсор пропускает вложения", verdict: "changes_requested" })
  await settle(d)
  const t4 = io.task("T4")
  assert.deepEqual([t4.parentGoal, io.task("T3").status, io.task("T3").fixes], ["T1", "ready", ["T4"]])
  assert.ok(parseSections(io.text("T4")).statement.includes("Д4: курсор пропускает вложения"))
  assert.ok(parseSections(io.text("T3")).journal.some((l) => l.endsWith("доработка поставлена сама: T4, проверка повторится после неё")))
  assert.equal(agents.sessions.get(key)!.prompts.length, 1)
  // Исполнитель с verdict: обычный исход.
  io.events("T4", { attempt: 1, type: "complete", summary: "готово", verdict: "changes_requested" })
  await settle(d)
  assert.equal(io.task("T4").attempts[0].outcome, "complete")
  // Не проверка: «На доработку» отказывает.
  await assert.rejects(d.requestFixes("T4", "x"))
})

test("итог цели: задачи плана из result.json прошлой попытки не создаются снова", async () => {
  // Цель новой версии в папке проекта: план из result.json попытки 1, задачи закрыты, ход итога.
  const { io, agents, d } = setup([["T1", "backlog", { ...flowGoal, workspace: "project" }]])
  await settle(d)
  await d.act("T1", planGoal)
  await settle(d)
  const [key] = agents.only()
  const plan = { id: "T1", attempt: 1, status: "done", tasks: [{ id: "P1", title: "Схема", body: "x", acceptance: ["есть"] }] }
  io.files.set(`${PROJECT}/.nakama/task/T1.result.json`, JSON.stringify(plan))
  agents.endTurn(key, "План в файле")
  await settle(d)
  assert.equal(io.task("T2").title, "Схема")
  // Задача закрылась после хода плана (и до хода итога).
  const ended = io.task("T1").attempts[0].ended!
  io.files.set(".nakama/tasks/T2.md", io.text("T2").replace("status: backlog", "status: done").replace("parents: []", `parents: []\nattempts:\n  - n: 1\n    ended: ${ended}\n    outcome: complete\n    summary: схема есть`))
  await settle(d)
  assert.equal(io.task("T1").attempts.length, 2)
  agents.endTurn(key, "Цель достигнута, новые задачи не нужны.")
  await settle(d)
  const goal = io.task("T1")
  assert.equal(io.files.has(".nakama/tasks/T3.md"), false, "задачи старого плана не создаются снова")
  assert.deepEqual([goal.status, goal.attempts[1].outcome, goal.attempts[1].summary], ["review", "complete", "Цель достигнута, новые задачи не нужны."])
})

test("проверка после доработки: старый result.json с вердиктом прошлой попытки не засчитывается", async () => {
  const { io, agents, d } = reviewSetup()
  await settle(d)
  const key = io.task("T3").attempts[0].session!
  const cwd = agents.sessions.get(key)!.cwd
  io.files.set(`${cwd}/.nakama/task/T3.result.json`, JSON.stringify({ id: "T3", attempt: 1, status: "changes_requested", summary: "Д1" }))
  agents.endTurn(key, "Нужны доработки")
  await settle(d)
  await d.requestFixes("T3", "Д1")
  await settle(d)
  io.events("T4", { attempt: 1, type: "complete", summary: "исправил" })
  await settle(d)
  await d.act("T4", accept)
  await settle(d)
  assert.equal(io.task("T3").status, "running")
  agents.endTurn(key, "Посмотрел")
  await settle(d)
  const t3 = io.task("T3")
  assert.deepEqual([t3.status, t3.attempts[1].outcome, t3.attempts[1].summary], ["review", "no_result", "Посмотрел"])
  // Файл этой попытки засчитывается.
  assert.equal(io.files.has(".nakama/tasks/T5.md"), false)
})
