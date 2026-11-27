import assert from "node:assert/strict"
import { test } from "node:test"

import { formatUptime, parseWork, runningCount, sameWork, stateCounts, workState, WorkMemory, type SessionWork } from "../src/work.ts"

test("работа: ответы subagent.list и process.list (поля контракта gateway)", () => {
  const w = parseWork(
    { subagents: [{ subagent_id: "sa1", goal: "Проверить тесты", status: "running", tool_count: 3, last_tool: "terminal", depth: 1 }], delegations: [] },
    {
      processes: [
        { session_id: "proc_1", command: "npm run build", status: "exited", exit_code: 0, uptime_seconds: 12, output_tail: "done" },
        { session_id: "proc_2", command: "sleep 60", status: "running", uptime_seconds: 95, output_preview: "" },
      ],
    },
  )
  assert.deepEqual(w.subagents.map((a) => [a.id, a.goal, a.state, a.tool, a.tools]), [["sa1", "Проверить тесты", "running", "terminal", 3]])
  assert.deepEqual(w.processes.map((p) => [p.id, p.state]), [["proc_2", "running"], ["proc_1", "done"]])
  assert.equal(w.processes[1].output, "done")
  assert.deepEqual(runningCount(w), { subagents: 1, processes: 1 })
})

test("работа: пустые и битые ответы, состояние по статусу и коду выхода", () => {
  assert.deepEqual(parseWork(null, undefined), { subagents: [], processes: [] })
  assert.deepEqual(parseWork({ subagents: "x" }, { processes: [null, 1] }), { subagents: [], processes: [] })
  assert.equal(workState("exited", 2), "failed")
  assert.equal(workState("exited", 0), "done")
  assert.equal(workState("killed"), "failed")
  assert.equal(workState("queued"), "running")
  assert.equal(workState("completed"), "done")
})

test("работа: сравнение и длительность", () => {
  const a = parseWork({ subagents: [{ subagent_id: "x" }] }, null)
  assert.ok(sameWork(a, parseWork({ subagents: [{ subagent_id: "x" }] }, null)))
  assert.ok(!sameWork(a, parseWork({ subagents: [{ subagent_id: "x", tool_count: 1 }] }, null)))
  assert.equal(formatUptime(95), "1:35")
  assert.equal(formatUptime(3725), "1:02:05")
  assert.equal(formatUptime(null), "")
})

test("WorkMemory: давно завершённое не показывается, закончившееся на глазах — до «Скрыть»", () => {
  const proc = (id: string, state: "running" | "done" | "failed") => ({ id, command: id, state, status: state, exitCode: null, uptime: null, output: "" })
  const w = (...processes: ReturnType<typeof proc>[]): SessionWork => ({ subagents: [], processes })
  const m = new WorkMemory()
  // Открыли сессию: три старых процесса завершены — блока нет.
  assert.deepEqual(m.visible("s1", w(proc("a", "done"), proc("b", "done"), proc("c", "failed"))).processes, [])
  // Новый процесс работает — виден; закончился — остаётся видимым (готово).
  assert.deepEqual(m.visible("s1", w(proc("d", "running"), proc("a", "done"))).processes.map((p) => p.id), ["d"])
  const done = w(proc("d", "done"), proc("a", "done"))
  assert.deepEqual(m.visible("s1", done).processes.map((p) => p.id), ["d"])
  // Тот же id в другой сессии — своя память.
  assert.deepEqual(m.visible("s2", done).processes, [])
  m.hideFinished("s1", done)
  assert.deepEqual(m.visible("s1", done).processes, [])
})

test("stateCounts", () => {
  assert.deepEqual(stateCounts([{ state: "running" }, { state: "done" }, { state: "done" }]), { running: 1, done: 2, failed: 0 })
})
