import assert from "node:assert/strict"
import { test } from "node:test"
import { HermesError } from "@nakama/plugin-api"
import { HermesLiveInfo } from "../src/hermes/live-info.ts"
import type { HermesRequest } from "../src/hermes/client.ts"

function make(answers: Record<string, () => unknown>, live = true) {
  const calls: string[] = []
  let changes = 0
  const request = (async (method: string) => {
    calls.push(method)
    const a = answers[method]
    if (!a) throw new HermesError("gateway", "unknown method", { code: -32601, message: "unknown method" })
    return a()
  }) as HermesRequest
  const info = new HermesLiveInfo({ request, changed: () => void changes++, live: () => live })
  return { info, calls, changes: () => changes }
}

test("фоновая работа: roster, субагенты и процессы сессии; одинаковый ответ не перерисовывает", async () => {
  const m = make({
    "subagent.roster": () => ({ sessions: [{ session_id: "s1", subagents: 1, background: 0 }, { session_id: "s2", subagents: 0, background: 0 }] }),
    "subagent.list": () => ({ subagents: [{ id: "a1", goal: "проверить", status: "running" }] }),
    "process.list": () => ({ processes: [{ id: "p1", command: "sleep 5", status: "exited", exit_code: 0 }] }),
  })
  assert.equal(await m.info.refreshRoster(), true)
  assert.equal(await m.info.refreshRoster(), false)
  assert.ok(m.info.hasLiveWork("s1") && !m.info.hasLiveWork("s2"))
  await m.info.refreshWork("s1")
  await m.info.refreshWork("s1")
  const w = m.info.workOf("s1")
  assert.deepEqual([w.subagents.map((a) => a.state), w.processes.map((p) => p.state)], [["running"], ["done"]])
  assert.equal(m.changes(), 2)
})

test("метода нет (старое ядро или Hermes): больше не спрашивать до переподключения; счётчики", async () => {
  const m = make({ "session.stats": () => ({ model: "m", context_tokens: 10, context_length: 100 }) })
  await m.info.refreshRoster()
  await m.info.refreshRoster()
  await m.info.refreshWork("s1")
  await m.info.refreshWork("s1")
  assert.deepEqual(m.calls.filter((c) => c === "subagent.roster").length, 1)
  assert.deepEqual(m.calls.filter((c) => c === "process.list").length, 1)
  assert.ok(!m.info.hasStats("s1"))
  await m.info.refreshStats("s1")
  assert.equal(m.info.statsOf("s1")?.contextLength, 100)
  assert.ok(m.info.hasStats("s1") && m.info.statsAvailable)
  m.info.reset()
  await m.info.refreshRoster()
  assert.equal(m.calls.filter((c) => c === "subagent.roster").length, 2)
  const off = make({}, false)
  await off.info.refreshStats("s1")
  assert.deepEqual(off.calls, [])
})

test("not_found (сессия ещё не ожила после resume): опрос не отключается и не стирает показанное", async () => {
  let alive = false
  const notFound = () => {
    throw new HermesError("gateway", "not_found", { code: 4001, message: "not_found", data: { reason: "not_found" } })
  }
  const m = make({
    "subagent.list": () => (alive ? { subagents: [] } : notFound()),
    "process.list": () => (alive ? { processes: [{ id: "p1", command: "sleep 99", status: "running" }] } : notFound()),
    "session.stats": () => (alive ? { model: "m", context_tokens: 1, context_length: 2 } : notFound()),
    "subagent.roster": () => notFound(),
  })
  await m.info.refreshWork("s1")
  await m.info.refreshStats("s1")
  await m.info.refreshRoster()
  assert.equal(m.info.workOf("s1").processes.length, 0)
  assert.ok(m.info.statsAvailable)
  alive = true
  await m.info.refreshWork("s1")
  await m.info.refreshStats("s1")
  await m.info.refreshRoster()
  assert.equal(m.info.workOf("s1").processes[0]?.state, "running")
  assert.equal(m.info.statsOf("s1")?.contextLength, 2)
  assert.equal(m.calls.filter((c) => c === "subagent.roster").length, 2)
  alive = false
  await m.info.refreshWork("s1")
  assert.equal(m.info.workOf("s1").processes.length, 1)
})
