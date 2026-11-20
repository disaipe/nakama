import assert from "node:assert/strict"
import { test } from "node:test"

import { errorKey, headLabel, shortOid, tracking } from "../src/format.ts"

const OID = "177c659b1a029b025ebd2036ba3d24619d813743"

test("headLabel: ветка, detached HEAD, пустой ответ", () => {
  assert.deepEqual(headLabel({ oid: OID, branch: "main" }), { kind: "branch", text: "main" })
  assert.deepEqual(headLabel({ oid: null, branch: "main" }), { kind: "branch", text: "main" })
  assert.deepEqual(headLabel({ oid: OID, branch: null }), { kind: "detached", text: "177c659" })
  assert.deepEqual(headLabel({ oid: null, branch: null }), { kind: "unknown", text: "" })
  assert.equal(shortOid(OID), "177c659")
})

test("tracking: нет upstream, удалён, совпадает, расходится", () => {
  assert.deepEqual(tracking(null), { kind: "none" })
  assert.deepEqual(tracking({ name: "origin/x", ahead: 0, behind: 0, gone: true }), { kind: "gone", upstream: "origin/x" })
  assert.deepEqual(tracking({ name: "origin/main", ahead: 0, behind: 0, gone: false }), {
    kind: "synced",
    upstream: "origin/main",
  })
  assert.deepEqual(tracking({ name: "origin/main", ahead: 2, behind: 1, gone: false }), {
    kind: "diverged",
    upstream: "origin/main",
    ahead: 2,
    behind: 1,
  })
})

test("errorKey: известные коды переводятся, остальные — сообщение git", () => {
  assert.equal(errorKey("not_installed"), "error.notInstalled")
  assert.equal(errorKey("not_repo"), "error.notRepo")
  assert.equal(errorKey("denied"), "error.denied")
  assert.equal(errorKey("timeout"), "error.timeout")
  assert.equal(errorKey("auth"), "error.auth")
  assert.equal(errorKey("no_upstream"), "error.noUpstream")
  assert.equal(errorKey("failed"), null)
  assert.equal(errorKey(undefined), null)
})
