import assert from "node:assert/strict"
import { test } from "node:test"

import type { HermesEvent } from "@nakama/plugin-api"
import { applyEvent, applySnapshot, emptyChat } from "../src/model.ts"

const ev = (type: string, payload: Record<string, unknown>): HermesEvent => ({ type, session_id: "s1", seq: 1, payload }) as HermesEvent

test("модель и рассуждения сессии: из снимка и session.info", () => {
  let s = applySnapshot(emptyChat(), { info: { model: "claude-opus-5-5", provider: "anthropic", reasoning_effort: "medium" } })
  assert.deepEqual([s.model, s.provider, s.reasoning], ["claude-opus-5-5", "anthropic", "medium"])
  s = applyEvent(s, ev("session.info", { model: "claude-opus-4-8", reasoning_effort: "high" }))
  assert.deepEqual([s.model, s.provider, s.reasoning], ["claude-opus-4-8", "anthropic", "high"])
  s = applyEvent(s, ev("session.info", { running: true }))
  assert.equal(s.model, "claude-opus-4-8")
})
