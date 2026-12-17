import assert from "node:assert/strict"
import { test } from "node:test"

import type { AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"

import { configSteps, defaultRoles, mergeRoles, parseRolesMd, resolveRole } from "../src/queue/roles.ts"
import { needsYou, openParents, pickNext, planOf, wouldCycle } from "../src/queue/schedule.ts"
import type { Task } from "../src/queue/task.ts"

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    status: "ready",
    kind: "task",
    role: "coder",
    agent: null,
    model: null,
    effort: null,
    parents: [],
    parentGoal: null,
    workspace: "worktree",
    priority: 0,
    attempts: [],
    waiting: null,
    resume: null,
    eventsApplied: 0,
    ...over,
  }
}

const ROLES_MD = [
  "\uFEFF# Роли проекта",
  "",
  "## coder",
  "agent: pi",
  "model: anthropic/claude-haiku-4-5",
  "",
  "Работай только в worktree.",
  "Не трогай `bun.lock`.",
  "",
  "## `tester`",
  "agent: claude-code",
  "effort: low",
  "",
].join("\r\n")

test("роли: разбор roles.md (BOM, CRLF, имя в обратных кавычках)", () => {
  assert.deepEqual(parseRolesMd(ROLES_MD), [
    { id: "coder", agent: "pi", model: "anthropic/claude-haiku-4-5", instruction: "Работай только в worktree.\nНе трогай `bun.lock`." },
    { id: "tester", agent: "claude-code", effort: "low" },
  ])
})

test("роли: проект дополняет общую роль по имени и добавляет новую", () => {
  const global = defaultRoles("ru").map((r) => (r.id === "coder" ? { ...r, agent: "claude-code", model: "sonnet", effort: "medium" } : r))
  const roles = mergeRoles(global, parseRolesMd(ROLES_MD))
  const coder = roles.find((r) => r.id === "coder")!
  assert.equal(coder.agent, "pi")
  assert.equal(coder.model, "anthropic/claude-haiku-4-5")
  assert.equal(coder.effort, "medium", "уровень не указан в проекте: из общей роли")
  assert.equal(coder.instruction, "Работай только в worktree.\nНе трогай `bun.lock`.")
  const tester = roles.find((r) => r.id === "tester")!
  assert.deepEqual(tester, { id: "tester", agent: "claude-code", model: null, effort: "low", instruction: "" })
  assert.equal(roles.find((r) => r.id === "planner")!.instruction, defaultRoles("ru")[0].instruction)
  assert.equal(roles.length, 4)
})

test("роли: агент и модель задачи важнее роли; модель роли не переносится на другого агента", () => {
  const roles = [{ id: "coder", agent: "claude-code", model: "sonnet", effort: "medium", instruction: "" }]
  assert.deepEqual(resolveRole({ role: "coder", agent: null, model: null, effort: null }, roles), { role: roles[0], agent: "claude-code", model: "sonnet", effort: "medium" })
  assert.equal((resolveRole({ role: "coder", agent: null, model: "opus", effort: null }, roles) as { model: string }).model, "opus")
  const other = resolveRole({ role: "coder", agent: "pi", model: null, effort: null }, roles)
  assert.equal((other as { agent: string }).agent, "pi")
  assert.equal((other as { model: string | null }).model, null)
  assert.equal((other as { effort: string }).effort, "medium")
  assert.deepEqual(resolveRole({ role: "nope", agent: null, model: null, effort: null }, roles), { error: "no_role", role: "nope" })
  assert.deepEqual(resolveRole({ role: "planner", agent: null, model: null, effort: null }, defaultRoles()), { error: "no_agent", role: "planner" })
})

const opt = (id: string, category: string, current: string, values: [string, string][]): AcpConfigOption => ({
  id,
  name: id,
  category,
  currentValue: current,
  options: values.map(([value, name]) => ({ value, name, description: null })),
})

test("настройки сессии: поиск по категории, по имени и по части после «/»", () => {
  // Claude Code: `model` и `effort` (категория thought_level).
  const claude = [
    opt("model", "model", "default", [
      ["default", "Default"],
      ["haiku", "Haiku"],
    ]),
    opt("effort", "thought_level", "default", [
      ["low", "Low"],
      ["max", "Max"],
    ]),
  ]
  assert.deepEqual(configSteps(claude, { model: "Haiku", effort: "low" }), {
    steps: [
      { configId: "model", value: "haiku" },
      { configId: "effort", value: "low" },
    ],
    missing: null,
  })
  // Hermes: `провайдер/модель`, уровень `reasoning`.
  const hermes = [opt("model", "model", "anthropic/claude-opus", [["anthropic/claude-opus", "claude-opus"]]), opt("reasoning", "thought_level", "", [["high", "high"]])]
  assert.deepEqual(configSteps(hermes, { model: "claude-opus", effort: "high" }), { steps: [{ configId: "reasoning", value: "high" }], missing: null })
  // Нет модели в списке агента: задача должна ждать, а не идти на модели по умолчанию.
  assert.deepEqual(configSteps(claude, { model: "gpt-9", effort: null }).missing, { category: "model", value: "gpt-9" })
  assert.deepEqual(configSteps([], { model: "haiku", effort: null }).missing, { category: "model", value: "haiku" })
  assert.deepEqual(configSteps([], { model: null, effort: null }), { steps: [], missing: null })
})

const agentOf = (t: Task) => t.agent ?? "claude-code"

test("выбор: зависимости, приоритет, номер", () => {
  const tasks = [
    task("T1", { status: "done" }),
    task("T10"),
    task("T2", { parents: ["T1"] }),
    task("T3", { parents: ["T4"] }),
    task("T4", { status: "review" }),
    task("T5", { priority: 5 }),
    task("T6", { status: "backlog" }),
  ]
  assert.deepEqual(
    pickNext(tasks, { total: 10, perAgent: 10 }, agentOf).map((t) => t.id),
    ["T5", "T2", "T10"],
  )
  assert.deepEqual(openParents(tasks[3], new Map(tasks.map((t) => [t.id, t]))), ["T4"])
  assert.deepEqual(openParents(task("T9", { parents: ["T404"] }), new Map()), ["T404"], "нет такой задачи: не закрыта")
})

test("выбор: лимиты всего и на агента, занятые места, пауза", () => {
  const busy = task("T1", { status: "waiting", attempts: [{ n: 1, agent: "claude-code", model: null, session: null, worktree: null, started: null, ended: null, outcome: null, summary: null }] })
  const tasks = [busy, task("T2"), task("T3"), task("T4", { agent: "pi" }), task("T5", { agent: "pi" })]
  assert.deepEqual(
    pickNext(tasks, { total: 3, perAgent: 2 }, agentOf).map((t) => t.id),
    ["T2", "T4"],
  )
  assert.deepEqual(
    pickNext(tasks, { total: 10, perAgent: 1 }, agentOf).map((t) => t.id),
    ["T4"],
  )
  assert.deepEqual(pickNext(tasks, { total: 10, perAgent: 10, paused: true }, agentOf), [])
  assert.deepEqual(
    pickNext(tasks, { total: 10, perAgent: 10 }, (t) => (t.id === "T2" ? null : agentOf(t))).map((t) => t.id),
    ["T3", "T4", "T5"],
    "без агента задача пропускается",
  )
})

test("план цели, циклы, число «ждут вас»", () => {
  const tasks = [
    task("T10", { kind: "goal", role: "planner", status: "review" }),
    task("T11", { status: "backlog", parentGoal: "T10" }),
    task("T12", { status: "backlog", parentGoal: "T10", parents: ["T11"] }),
    task("T13", { status: "ready", parentGoal: "T10" }),
    task("T14", { status: "waiting" }),
  ]
  assert.deepEqual(
    planOf(tasks, "T10").map((t) => t.id),
    ["T11", "T12"],
  )
  assert.ok(wouldCycle(tasks, "T12", "T11"), "T12 уже ждёт T11")
  assert.ok(wouldCycle(tasks, "T11", "T11"))
  assert.ok(!wouldCycle(tasks, "T11", "T13"))
  assert.equal(needsYou(tasks), 2)
})

test("цель в review ждёт вас только на стадиях «План» и «Итог»", () => {
  const goal = task("T10", { kind: "goal", role: "planner", status: "review" })
  // План одобрен и идёт: задачи в очереди, в работе и сделанные. Ждать нечего.
  const work = [
    goal,
    task("T11", { status: "done", parentGoal: "T10" }),
    task("T12", { status: "running", parentGoal: "T10" }),
    task("T13", { status: "ready", parentGoal: "T10", parents: ["T12"] }),
  ]
  assert.equal(needsYou(work), 0)
  // Задача плана ждёт ответа: считается она, а не цель.
  assert.equal(needsYou([...work.slice(0, 2), task("T12", { status: "waiting", parentGoal: "T10" }), work[3]]), 1)
  // План составлен, не запущен.
  assert.equal(needsYou([goal, task("T11", { status: "backlog", parentGoal: "T10" })]), 1)
  // Все задачи закрыты: цель ждёт приёмки.
  assert.equal(needsYou([goal, task("T11", { status: "done", parentGoal: "T10" }), task("T12", { status: "failed", parentGoal: "T10" })]), 1)
  // Планировщик кончил ход без плана.
  assert.equal(needsYou([goal]), 1)
})
