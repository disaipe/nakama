import { test } from "node:test"
import assert from "node:assert/strict"

import { favoritesFirst, renamed } from "../src/favorites.ts"

test("favoritesFirst: избранные сверху, порядок внутри частей сохраняется", () => {
  const refs = ["refs/heads/a", "refs/heads/b", "refs/heads/c", "refs/heads/d"].map((name) => ({ name }))
  const fav = new Set(["refs/heads/d", "refs/heads/b"])
  assert.deepEqual(
    favoritesFirst(refs, fav).map((r) => r.name),
    ["refs/heads/b", "refs/heads/d", "refs/heads/a", "refs/heads/c"],
  )
  assert.deepEqual(favoritesFirst(refs, new Set()), refs)
})

test("renamed: отметка переезжает на новое имя", () => {
  assert.deepEqual(renamed(["refs/heads/x", "refs/heads/y"], "refs/heads/x", "refs/heads/z"), ["refs/heads/z", "refs/heads/y"])
  assert.deepEqual(renamed(["refs/heads/y"], "refs/heads/x", "refs/heads/z"), ["refs/heads/y"])
})
