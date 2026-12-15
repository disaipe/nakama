import assert from "node:assert/strict"
import { test } from "node:test"

import { turnWork, type Item } from "../src/chat-model.ts"
import { COMMAND_TTL_MS, applyOutcome, inboxEntry, inboxPath, newCommandId, parseCommand, placeSent, settled, type SentCommand } from "../src/companion-model.ts"

test("id команды телефона проходит проверку ПК, путь команды разбирается обратно", () => {
  const id = newCommandId(1_700_000_000_000, () => 0.5)
  assert.match(id, /^[A-Za-z0-9_-]{4,64}$/)
  assert.notEqual(newCommandId(1, () => 0.1), newCommandId(1, () => 0.2))
  assert.deepEqual(inboxEntry(inboxPath("dev-1", id)), { device: "dev-1", id })
  assert.ok(parseCommand({ id, createdAt: 1, kind: "cancel", session: "a/b" }, id))
})

const sent = (over: Partial<SentCommand> = {}): SentCommand => ({ id: "c1", createdAt: 1000, kind: "prompt", session: "a/s", text: "hi", state: "sent", ...over })

test("итог команды: принята, выполнена, отказ с причиной; окончательный не меняется", () => {
  const a = applyOutcome(sent(), { id: "c1", state: "accepted", at: 2000 }, 2000)
  assert.equal(a.state, "accepted")
  assert.equal(settled(a.state), false)
  const d = applyOutcome(a, { id: "c1", state: "done", at: 3000 }, 3000)
  assert.equal(d.state, "done")
  assert.ok(settled(d.state))
  assert.equal(applyOutcome(d, { id: "c1", state: "failed", at: 4000 }, 4000), d, "окончательный итог не пересматривается")
  const r = applyOutcome(sent(), { id: "c1", state: "rejected", reason: "expired", at: 2000 }, 2000)
  assert.deepEqual([r.state, r.reason], ["rejected", "expired"])
  assert.equal(applyOutcome(sent(), { id: "other", state: "done", at: 1 }, 2000).state, "sent", "чужой итог не трогает")
  const n = applyOutcome(sent({ kind: "new", session: undefined }), { id: "c1", state: "accepted", session: "a/new", at: 5 }, 5)
  assert.equal(n.session, "a/new", "у новой сессии ключ приходит с итогом")
})

test("без ответа ПК за срок команды: «не принята»; принятая ждёт сколько угодно", () => {
  const c = sent()
  assert.equal(applyOutcome(c, null, 1000 + COMMAND_TTL_MS), c)
  assert.equal(applyOutcome(c, null, 1001 + COMMAND_TTL_MS).state, "lost")
  const acc = sent({ state: "accepted" })
  assert.equal(applyOutcome(acc, null, 10 * COMMAND_TTL_MS), acc)
})

test("состояние команды под своим сообщением ленты, иначе пузырём под лентой", () => {
  const t0 = 1_000_000
  const items: Item[] = [
    { kind: "user", id: "u0", text: "hi", time: (t0 - 10 * COMMAND_TTL_MS) / 1000 },
    { kind: "assistant", id: "a0", text: "old", streaming: false },
    { kind: "user", id: "u1", text: " hi ", time: t0 / 1000 + 1 },
    { kind: "user", id: "u2", text: "hi" },
  ]
  const one = sent({ id: "c1", createdAt: t0, state: "done" })
  const two = sent({ id: "c2", createdAt: t0 + 5, state: "accepted" })
  const three = sent({ id: "c3", createdAt: t0 + 9, text: "other", state: "sent" })
  const four = sent({ id: "c4", createdAt: t0 + 9, text: "gone", state: "done" })
  const stop = sent({ id: "c5", kind: "cancel", text: undefined, state: "rejected" })
  const { under, loose } = placeSent(items, [two, one, three, four, stop])
  assert.equal(under.get("u1")?.id, "c1", "старое сообщение с тем же текстом не своё")
  assert.equal(under.get("u2")?.id, "c2")
  assert.equal(under.has("u0"), false)
  assert.deepEqual(
    loose.map((c) => c.id),
    ["c3"],
    "выполненная без сообщения и команды без текста не показываются",
  )
})

test("ход работы телефона: инструменты и промежуточные реплики, итог хода отдельно", () => {
  const items: Item[] = [
    { kind: "user", id: "u", text: "go" },
    { kind: "assistant", id: "a1", text: "читаю", streaming: false },
    { kind: "tool", id: "t1", name: "read", context: "a.ts", state: "done" },
    { kind: "assistant", id: "a2", text: "", reasoning: "…", streaming: false },
    { kind: "tool", id: "t2", name: "bash", context: "ls", state: "done" },
    { kind: "assistant", id: "a3", text: "готово", streaming: false },
    { kind: "user", id: "u2", text: "ещё" },
    { kind: "tool", id: "t3", name: "bash", context: "x", state: "running" },
    { kind: "assistant", id: "a4", text: "ошибка", streaming: false, outcome: "failed" },
  ]
  assert.deepEqual([...turnWork(items)].sort(), ["a1", "t1", "t2", "t3"])
})
