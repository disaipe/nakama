import assert from "node:assert/strict"
import { test } from "node:test"

import { badgesByCommit, existingBranches, type Badge, type RefLike } from "../src/refs.ts"

const ref = (short: string, kind: RefLike["kind"], oid: string, message: string | null = null): RefLike => ({
  short,
  kind,
  oid,
  annotated: message !== null,
  message,
})

const show = (badges: Badge[] | undefined) =>
  (badges ?? []).map((b) => {
    switch (b.kind) {
      case "branch":
        return `${b.current ? "*" : ""}${b.name}${b.remotes.length ? `+${b.remotes.join("+")}` : ""}`
      case "remote":
        return `r:${b.name}`
      case "tag":
        return `t:${b.name}${b.annotated ? "!" : ""}`
      case "worktree":
        return `w:${b.name}`
      case "head":
        return "HEAD"
    }
  })

test("ветка и удалённая с тем же именем на одном коммите — одна метка; текущая первой", () => {
  const refs = [
    ref("main", "branch", "A"),
    ref("origin/main", "remote", "A"),
    ref("upstream/main", "remote", "A"),
    ref("feature/x", "branch", "A"),
    ref("origin/feature/x", "remote", "B"),
    ref("origin/other", "remote", "A"),
    ref("v1.10", "tag", "A", "Release"),
    ref("v1.9", "tag", "A"),
  ]
  const map = badgesByCommit(refs, { current: { path: "/r/main", branch: "main", head: "A" }, worktrees: [] })
  assert.deepEqual(show(map.get("A")), ["*main+origin+upstream", "feature/x", "r:origin/other", "t:v1.9", "t:v1.10!"])
  assert.deepEqual(show(map.get("B")), ["r:origin/feature/x"])
})

test("detached HEAD и другие worktree", () => {
  const map = badgesByCommit([ref("main", "branch", "A")], {
    current: { path: "/r/wt", branch: null, head: "B" },
    worktrees: [
      { path: "/r/main", head: "A" },
      { path: "/r/wt", head: "B" },
      { path: "/r/new", head: null },
    ],
  })
  assert.deepEqual(show(map.get("A")), ["main", "w:main"])
  assert.deepEqual(show(map.get("B")), ["HEAD"], "открытый worktree не помечается")
})

test("HEAD встаёт после текущей ветки, но раньше остальных", () => {
  const map = badgesByCommit([ref("a", "branch", "A"), ref("t", "tag", "A")], {
    current: { path: "/r", branch: null, head: "A" },
    worktrees: [],
  })
  assert.deepEqual(show(map.get("A")), ["HEAD", "a", "t:t"])
})

test("existingBranches: drops deleted branches and tags, keeps ref order", () => {
  const refs = [
    { name: "refs/heads/a", kind: "branch" as const },
    { name: "refs/heads/b", kind: "branch" as const },
    { name: "refs/remotes/origin/a", kind: "remote" as const },
    { name: "refs/tags/v1", kind: "tag" as const },
  ]
  assert.deepEqual(existingBranches(["refs/remotes/origin/a", "refs/heads/gone", "refs/heads/a", "refs/tags/v1"], refs), [
    "refs/heads/a",
    "refs/remotes/origin/a",
  ])
  assert.deepEqual(existingBranches([], refs), [])
})
