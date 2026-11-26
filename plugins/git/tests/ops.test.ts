// Тесты src/ops.ts: что предложить в плашке ошибки сетевой операции.
import assert from "node:assert/strict"
import { test } from "node:test"

import { actionsFor, pickTarget, pushFlagList, togglePushFlag } from "../src/ops.ts"

test("no upstream: publish to each remote (up to 3), nothing on detached HEAD", () => {
  assert.deepEqual(actionsFor("no_upstream", { remotes: ["origin", "fork"], branch: "main" }), [
    { kind: "publish", remote: "origin" },
    { kind: "publish", remote: "fork" },
  ])
  assert.equal(actionsFor("no_upstream", { remotes: ["a", "b", "c", "d"], branch: "x" }).length, 3)
  assert.deepEqual(actionsFor("no_upstream", { remotes: ["origin"], branch: null }), [])
})

test("rejected, diverged, conflict, other", () => {
  const c = { remotes: [], branch: "main" }
  assert.deepEqual(actionsFor("rejected", c).map((a) => a.kind), ["pullAndPush", "forcePush"])
  assert.deepEqual(actionsFor("diverged", c), [
    { kind: "pull", mode: "rebase" },
    { kind: "pull", mode: "merge" },
  ])
  assert.deepEqual(actionsFor("conflict", c), [{ kind: "showChanges" }])
  assert.deepEqual(actionsFor("auth", c), [])
  assert.deepEqual(actionsFor("failed", c), [])
})

test("pickTarget: upstream, single remote, choose, none, explicit", () => {
  assert.deepEqual(pickTarget("origin/main", ["origin", "fork"]), { kind: "upstream" })
  assert.deepEqual(pickTarget(null, ["origin"]), { kind: "remote", remote: "origin", setUpstream: true })
  assert.deepEqual(pickTarget(null, ["origin", "fork"]), { kind: "choose", remotes: ["origin", "fork"] })
  assert.deepEqual(pickTarget(null, []), { kind: "none" })
  // Явный выбор: свой удалённый — как обычно; другой — без смены отслеживаемой ветки.
  assert.deepEqual(pickTarget("origin/main", [], "origin"), { kind: "upstream" })
  assert.deepEqual(pickTarget("origin/main", [], "fork"), { kind: "remote", remote: "fork", setUpstream: false })
  assert.deepEqual(pickTarget(null, [], "fork"), { kind: "remote", remote: "fork", setUpstream: true })
})

test("push flags: combine, untoggle, git order", () => {
  let f = togglePushFlag({}, "followTags")
  f = togglePushFlag(f, "forceWithLease")
  assert.deepEqual(f, { forceWithLease: true, followTags: true })
  assert.deepEqual(pushFlagList(f), ["--force-with-lease", "--follow-tags"])
  f = togglePushFlag(f, "forceWithLease")
  assert.deepEqual(f, { followTags: true })
  assert.deepEqual(pushFlagList(togglePushFlag(f, "followTags")), [])
})
