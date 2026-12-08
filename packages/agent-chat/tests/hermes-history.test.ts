import assert from "node:assert/strict"
import { test } from "node:test"

import { loadChat, loadHistory, type HermesRequest } from "../src/hermes/client.ts"

type Row = Record<string, unknown>

const tools = (from: number, n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ row_id: from + i, role: i % 2 ? "tool" : "assistant", text: "", tool_call_id: `t${from + i}`, name: "terminal" }))

/** Транскрипт страницами: ключ: курсор (`""`: последняя страница), значение: строки и следующий курсор. */
const stub = (pages: Record<string, { rows: Row[]; next: string | null }>) => {
  const cursors: (string | undefined)[] = []
  const request: HermesRequest = async <T>(method: string, params?: object) => {
    if (method === "session.resume") return {} as T
    const cursor = (params as { cursor?: string }).cursor
    cursors.push(cursor)
    const p = pages[cursor ?? ""]
    return { rows: p.rows, next_cursor: p.next } as T
  }
  return { cursors, request }
}

test("loadChat догружает страницы до сообщения пользователя, с которого начался ход", async () => {
  const { cursors, request } = stub({
    "": { rows: tools(200, 60), next: "c2" },
    c2: { rows: [...tools(140, 59), { row_id: 199, role: "assistant", text: "делаю" }], next: "c3" },
    c3: { rows: [...tools(80, 59), { row_id: 139, role: "user", text: "задача" }], next: "c4" },
  })
  const r = await loadChat(request, "s")
  assert.deepEqual(cursors, [undefined, "c2", "c3"])
  assert.equal(r.older, "c4")
  const user = r.state.items.findIndex((it) => it.kind === "user")
  const reply = r.state.items.findIndex((it) => it.kind === "assistant" && it.text === "делаю")
  assert.ok(user >= 0 && user < reply, "сначала ранние страницы, потом поздние")
})

test("loadHistory: одной страницы хватает, если в ней есть ход человека или служебное уведомление", async () => {
  const { cursors, request } = stub({ c1: { rows: [{ row_id: 1, role: "user", text: "привет" }, ...tools(2, 59)], next: "c0" } })
  const r = await loadHistory(request, "s", "c1")
  assert.deepEqual(cursors, ["c1"])
  assert.equal(r.older, "c0")
})

test("loadHistory останавливается в начале истории и на пределе страниц", async () => {
  const short = stub({ "": { rows: tools(1, 10), next: null } })
  assert.equal((await loadHistory(short.request, "s", null)).older, null)
  assert.equal(short.cursors.length, 1)

  const pages: Record<string, { rows: Row[]; next: string | null }> = {}
  for (let i = 0; i < 50; i++) pages[i ? `c${i}` : ""] = { rows: tools(1000 - i * 60, 60), next: `c${i + 1}` }
  const long = stub(pages)
  const r = await loadHistory(long.request, "s", null)
  assert.equal(long.cursors.length, 10)
  assert.equal(r.older, "c10")
})
