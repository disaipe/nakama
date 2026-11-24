// Тесты src/favorites.ts: node --test tests/favorites.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { isFavorite, movedFavorites, removedFavorites, toggleFavorite, type Favorite } from "../src/favorites.ts"

const f = (root: string, path: string, kind: Favorite["kind"] = "file"): Favorite => ({ root, path, kind })
const LIST = [f("/n", "a.md"), f("/n", "Папка", "dir"), f("/n", "Папка/b.md"), f("/w", "a.md"), f("/n", "Папка2/c.md")]

test("toggleFavorite: в конец и обратно, корни различаются", () => {
  const added = toggleFavorite([f("/n", "a.md")], f("/w", "a.md"))
  assert.deepEqual(added, [f("/n", "a.md"), f("/w", "a.md")])
  assert.ok(isFavorite(added, "/w", "a.md"))
  assert.deepEqual(toggleFavorite(added, f("/n", "a.md")), [f("/w", "a.md")])
})

test("movedFavorites: папка и всё внутри, соседняя папка с общим началом имени — нет", () => {
  assert.deepEqual(movedFavorites(LIST, "/n", "Папка", "Новая"), [
    f("/n", "a.md"),
    f("/n", "Новая", "dir"),
    f("/n", "Новая/b.md"),
    f("/w", "a.md"),
    f("/n", "Папка2/c.md"),
  ])
  assert.deepEqual(movedFavorites(LIST, "/n", "a.md", "z.md")[0], f("/n", "z.md"))
  assert.deepEqual(movedFavorites(LIST, "/n", "a.md", "z.md")[3], f("/w", "a.md"))
})

test("removedFavorites: папка с содержимым; весь корень", () => {
  assert.deepEqual(removedFavorites(LIST, "/n", "Папка"), [f("/n", "a.md"), f("/w", "a.md"), f("/n", "Папка2/c.md")])
  assert.deepEqual(removedFavorites(LIST, "/n", ""), [f("/w", "a.md")])
})
