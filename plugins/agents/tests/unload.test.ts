import assert from "node:assert/strict"
import { test } from "node:test"

import { idleSessions } from "../src/unload.ts"

const MIN = 60_000

test("простой: впервые увиденная получает время, выгружается после заданных минут", () => {
  const last = new Map<string, number>()
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 0, 10), [])
  assert.equal(last.get("a/1"), 0)
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 9 * MIN, 10), [])
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 10 * MIN, 10), ["a/1"])
})

test("простой: занятая сессия (ход, вопрос, на экране) отсчитывает заново", () => {
  const last = new Map([["a/1", 0]])
  assert.deepEqual(idleSessions([{ key: "a/1", busy: true }], last, 30 * MIN, 10), [])
  assert.equal(last.get("a/1"), 30 * MIN)
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 39 * MIN, 10), [])
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 40 * MIN, 10), ["a/1"])
})

test("простой: 0 минут не выгружает, время закрытых сессий забывается", () => {
  const last = new Map([["a/1", 0], ["a/gone", 0]])
  assert.deepEqual(idleSessions([{ key: "a/1", busy: false }], last, 999 * MIN, 0), [])
  assert.deepEqual([...last.keys()], ["a/1"])
})
