import assert from "node:assert/strict"
import { test } from "node:test"

import type { AgentsStore } from "../src/store.ts"
import { storeAgents } from "../src/queue/store-agents.ts"

type State = "starting" | "connected" | "failed" | "closed"

/** Подключение агента, как его видит порт: состояние связи, запуск, открытые чаты. */
class FakeStore {
  conns = new Map<string, { connecting: boolean; status: { state: State } | null; readonly connected: boolean; needsLogin: boolean }>()
  listeners = new Set<() => void>()
  connects = 0
  created: string[] = []
  /** Что `connect` оставляет после себя (Hermes: `starting`, связь поднимается в фоне). */
  afterConnect: State = "starting"
  conn(agent: string) {
    let c = this.conns.get(agent)
    if (!c) {
      c = {
        connecting: false,
        status: null,
        needsLogin: false,
        get connected() {
          return this.status?.state === "connected"
        },
      }
      this.conns.set(agent, c)
    }
    return c
  }
  connOf(key: string) {
    return this.conn(key.split("/")[0])
  }
  setState(agent: string, state: State) {
    this.conn(agent).status = { state }
    for (const fn of [...this.listeners]) fn()
  }
  async connect(agent: string) {
    this.connects++
    this.setState(agent, this.afterConnect)
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  openChat() {
    return { loaded: true, error: null, state: { running: true, items: [] }, permissions: [], forms: [] }
  }
  async open() {}
  async newSession(agent: string) {
    this.created.push(agent)
    return `${agent}/s1`
  }
}

const agentsOf = (s: FakeStore) => storeAgents(s as unknown as AgentsStore)
const TASKS = { project: "/home/u/my-project", task: "T1", attempt: 1, tools: "planner" as const }

test("Hermes переподключается (starting): сессия идущей попытки не считается потерянной", () => {
  const s = new FakeStore()
  s.setState("hermes-local", "starting")
  const v = agentsOf(s).view("hermes-local/sid")
  assert.equal(v?.pending, true)
  s.setState("hermes-local", "failed")
  const lost = agentsOf(s).view("hermes-local/sid")
  assert.equal(lost?.pending, undefined)
  assert.equal(lost?.connected, false)
})

test("create ждёт, пока связь с Hermes поднимется, а не отвечает null сразу", async () => {
  const s = new FakeStore()
  const key = agentsOf(s).create("hermes-local", "/home/u/my-project", { title: "T1", tasks: TASKS })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(s.created, [])
  s.setState("hermes-local", "connected")
  assert.equal(await key, "hermes-local/s1")
  assert.equal(s.connects, 1)
})

test("create во время переподключения не запускает агента второй раз", async () => {
  const s = new FakeStore()
  s.setState("hermes-local", "starting")
  const key = agentsOf(s).create("hermes-local", "/home/u/my-project", { title: "T1", tasks: TASKS })
  s.setState("hermes-local", "connected")
  assert.equal(await key, "hermes-local/s1")
  assert.equal(s.connects, 0)
})

test("create: агент не поднялся (failed): null без ожидания", async () => {
  const s = new FakeStore()
  s.afterConnect = "failed"
  assert.equal(await agentsOf(s).create("hermes-local", "/home/u/my-project", { title: "T1", tasks: TASKS }), null)
  assert.deepEqual(s.created, [])
})
