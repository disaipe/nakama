// Тесты src/branches.ts: выбор удалённого репозитория и ветки для отслеживания.
import assert from "node:assert/strict"
import { test } from "node:test"

import { localName, pickRemote, trackCandidate } from "../src/branches.ts"

test("pickRemote: upstream remote, then origin, then first", () => {
  assert.equal(pickRemote(["fork", "origin"], "fork/main"), "fork")
  assert.equal(pickRemote(["fork", "origin"], null), "origin")
  assert.equal(pickRemote(["fork", "up"], "gone/main"), "fork")
  assert.equal(pickRemote([], null), null)
})

test("trackCandidate: same name on origin first", () => {
  const refs = [
    { kind: "remote" as const, short: "fork/feature" },
    { kind: "remote" as const, short: "origin/feature" },
    { kind: "branch" as const, short: "feature" },
  ]
  assert.equal(trackCandidate(refs, "feature", ["fork", "origin"]), "origin/feature")
  assert.equal(trackCandidate(refs.slice(0, 1), "feature", ["fork"]), "fork/feature")
  assert.equal(trackCandidate(refs, "other", ["origin"]), null)
})

test("localName strips the remote", () => {
  assert.equal(localName("origin/feature/x"), "feature/x")
})
