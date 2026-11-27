import assert from "node:assert/strict"
import { test } from "node:test"

import { fileInRoots } from "../src/external.ts"

test("документ библиотеки по абсолютному пути: только markdown внутри папки, самая глубокая папка", () => {
  const roots = ["/home/u/Notes", "/home/u/Notes/Проекты", "/home/u/Dev/"]
  assert.deepEqual(fileInRoots("/home/u/Notes/a.md", roots), { root: "/home/u/Notes", path: "a.md" })
  assert.deepEqual(fileInRoots("/home/u/Notes/Проекты/x/План.MD", roots), { root: "/home/u/Notes/Проекты", path: "x/План.MD" })
  assert.deepEqual(fileInRoots("/home/u/Dev/r.markdown", roots), { root: "/home/u/Dev", path: "r.markdown" })
  assert.equal(fileInRoots("/home/u/Notes2/a.md", roots), null)
  assert.equal(fileInRoots("/home/u/Notes/a.txt", roots), null)
  assert.equal(fileInRoots("/home/u/Notes/../x.md", roots), null)
  assert.equal(fileInRoots("/tmp/a.md", roots), null)
})
