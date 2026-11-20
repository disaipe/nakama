import { test } from "node:test"
import assert from "node:assert/strict"

import { baseName, dirName, freeName, parentOf, targetOf } from "../src/worktrees.ts"

test("dirName: ветка → одно имя каталога", () => {
  assert.equal(dirName("feature/x"), "feature-x")
  assert.equal(dirName("  fix  bug "), "fix-bug")
  assert.equal(dirName("../evil"), "evil")
  assert.equal(dirName(".hidden"), "hidden")
  assert.equal(dirName("a//b\\c"), "a-b-c")
  assert.equal(dirName("x:y*?"), "xy")
  assert.equal(dirName("/"), "")
})

test("freeName: занятое имя получает номер", () => {
  assert.equal(freeName("x", "/b", ["/b/y"]), "x")
  assert.equal(freeName("x", "/b", ["/b/x", "/b/x-2"]), "x-3")
})

test("parentOf / baseName", () => {
  assert.equal(parentOf("/a/b/c"), "/a/b")
  assert.equal(parentOf("/a/"), "/")
  assert.equal(baseName("/a/b/c/"), "c")
})

test("targetOf: что передать в addWorktree", () => {
  assert.deepEqual(targetOf({ kind: "branch", name: "main" }, "ignored"), { branch: "main" })
  assert.deepEqual(targetOf({ kind: "remote", short: "origin/x" }, " x "), { newBranch: "x", remote: "origin/x" })
  assert.equal(targetOf({ kind: "remote", short: "origin/x" }, ""), null)
  assert.deepEqual(targetOf({ kind: "commit", oid: "abc1234" }, ""), { from: "abc1234" })
  assert.deepEqual(targetOf({ kind: "commit", oid: "abc1234" }, "fix"), { newBranch: "fix", from: "abc1234" })
})
