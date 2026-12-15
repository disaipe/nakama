import assert from "node:assert/strict"
import { test } from "node:test"

import type { Item } from "../src/chat-model.ts"
import { PROTOCOL, applyLive, liveFrom, overlayIndex, overlayLive, parseLiveTurn, turnStart, type HeadFile, type IndexFile, type LiveTurn } from "../src/companion-model.ts"

const user = (id: string, text = id): Item => ({ kind: "user", id, text }) as Item
const said = (id: string, text = id): Item => ({ kind: "assistant", id, text }) as Item

const turn = (over: Partial<LiveTurn>): LiveTurn => {
  const items = over.items ?? []
  const from = over.from ?? 0
  return { protocol: PROTOCOL, kind: "turn", key: "a/s1", at: 1000, from, total: from + items.length, items, running: true, status: null, model: null, error: null, permissions: [], forms: [], questions: [], queued: 0, ...over }
}

const head = (at: number | undefined, items: number): HeadFile => ({
  protocol: PROTOCOL,
  key: "a/s1",
  agent: "a",
  title: "t",
  cwd: "/home/u/p",
  running: false,
  status: null,
  model: null,
  error: null,
  updated: 1,
  items,
  chunks: 1,
  permissions: [],
  forms: [],
  questions: [],
  queued: 0,
  ...(at === undefined ? {} : { at }),
})

test("ход начинается с последнего сообщения человека", () => {
  assert.equal(turnStart([]), 0)
  assert.equal(turnStart([said("x")]), 0)
  assert.equal(turnStart([user("u1"), said("a1"), user("u2"), said("a2")]), 2)
})

test("ПК шлёт с первого изменённого элемента, без базы: с начала хода", () => {
  const a = [user("u1"), said("a1"), user("u2")]
  assert.equal(liveFrom(undefined, a), 2)
  assert.equal(liveFrom(a, a), null)
  const b = [a[0], a[1], a[2], said("a2")]
  assert.equal(liveFrom(a, b), 3)
  // Последний элемент заменён (поток текста): с него.
  const c = [a[0], a[1], a[2], said("a2", "a2 ещё")]
  assert.equal(liveFrom(b, c), 3)
  // Лента укоротилась (откат): с места расхождения.
  assert.equal(liveFrom(b, a.slice(0, 2)), 2)
})

test("сообщение живого канала проверяется по форме и версии", () => {
  assert.ok(parseLiveTurn(turn({ items: [said("a")] })))
  assert.equal(parseLiveTurn(turn({ protocol: PROTOCOL + 1 })), null)
  assert.equal(parseLiveTurn({ ...turn({ items: [said("a")] }), total: 5 }), null)
  assert.equal(parseLiveTurn({ kind: "turn" }), null)
  assert.equal(parseLiveTurn("x"), null)
})

test("сообщения складываются в живое состояние; разрыв начинает заново, старое не применяется", () => {
  let s = applyLive(undefined, turn({ from: 2, items: [user("u2"), said("a2", "при")], at: 10 }))
  assert.deepEqual([s.start, s.items.map((i) => (i as { text: string }).text)], [2, ["u2", "при"]])
  s = applyLive(s, turn({ from: 3, items: [said("a2", "привет")], at: 20 }))
  assert.deepEqual(s.items.map((i) => (i as { text: string }).text), ["u2", "привет"])
  s = applyLive(s, turn({ from: 4, items: [said("t1", "инструмент")], at: 30, running: false }))
  assert.equal(s.items.length, 3)
  assert.equal(s.running, false)
  // Старое сообщение (пришло позже нового) не применяется.
  assert.equal(applyLive(s, turn({ from: 3, items: [said("a2", "п")], at: 15 })), s)
  // Не стыкуется с накопленным: с нуля от своего места.
  const g = applyLive(s, turn({ from: 9, items: [said("z")], at: 40 }))
  assert.deepEqual([g.start, g.items.length], [9, 1])
})

test("живое состояние поверх файлов, пока новее снимка и стыкуется с его лентой", () => {
  const files = [user("u1"), said("a1"), user("u2")]
  const live = applyLive(undefined, turn({ from: 2, items: [user("u2"), said("a2", "идёт")], at: 500, questions: [] }))
  const o = overlayLive(files, head(400, 3), live)
  assert.equal(o.live, true)
  assert.deepEqual(o.items.map((i) => i.id), ["u1", "a1", "u2", "a2"])
  assert.equal(o.head?.running, true)
  assert.equal(o.head?.items, 4)
  assert.equal(o.head?.title, "t")
  // Снимок новее: только файлы.
  assert.equal(overlayLive(files, head(600, 3), live).live, false)
  // Старый ПК без метки снимка: живое новее.
  assert.equal(overlayLive(files, head(undefined, 3), live).live, true)
  // Лента файлов короче начала живого состояния: разрыв, только файлы.
  assert.equal(overlayLive(files.slice(0, 1), head(400, 1), live).live, false)
  // Сессии ещё нет в файлах (создана с телефона): лента целиком из живого канала.
  const fresh = applyLive(undefined, turn({ from: 0, items: [user("u"), said("a")], at: 700 }))
  const n = overlayLive([], null, fresh)
  assert.deepEqual([n.live, n.items.length, n.head?.key, n.head?.running], [true, 2, "a/s1", true])
})

test("список сессий: ход и ожидание из живого состояния новее файла списка", () => {
  const index: IndexFile = { protocol: PROTOCOL, updated: 500, sessions: [{ key: "a/s1", dir: "a=2Fs1", agent: "a", title: "t", cwd: "/home/u/p", updated: 1, running: false, waiting: 0, mirrored: true }] }
  const lives = new Map([["a/s1", applyLive(undefined, turn({ at: 600, permissions: [{ requestId: "r1", title: "x", options: [] }] }))]])
  const o = overlayIndex(index, lives)
  assert.deepEqual([o?.sessions[0].running, o?.sessions[0].waiting], [true, 1])
  assert.equal(overlayIndex({ ...index, updated: 700 }, lives)?.sessions[0].running, false)
  assert.equal(overlayIndex(index, new Map()), index)
})
