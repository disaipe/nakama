import assert from "node:assert/strict"
import { test } from "node:test"

import { fileInRoots, findInRoots } from "../src/external.ts"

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

test("поиск документа по имени: лучшее совпадение выше, только markdown, без дублей вложенных папок", () => {
  const tree = [
    { name: "Работа", path: "Работа", kind: "dir" as const, children: [
      { name: "TODO.md", path: "Работа/TODO.md", kind: "file" as const },
      { name: "todo-old.md", path: "Работа/todo-old.md", kind: "file" as const },
      { name: "мой todo.markdown", path: "Работа/мой todo.markdown", kind: "file" as const },
      { name: "todo.png", path: "Работа/todo.png", kind: "file" as const },
    ] },
    { name: "todo", path: "todo", kind: "dir" as const, children: [{ name: "план.md", path: "todo/план.md", kind: "file" as const }] },
    { name: "Ten old docs.md", path: "Ten old docs.md", kind: "file" as const },
    { name: "TODO.md", path: "TODO.md", kind: "file" as const },
  ]
  const nested = [{ name: "TODO.md", path: "TODO.md", kind: "file" as const }]
  const roots = [
    { path: "/home/u/Notes/", name: "Notes", tree },
    { path: "/home/u/Notes/Работа", name: "Работа", tree: nested },
    { path: "/home/u/Gone", name: "Gone", tree: null },
  ]
  const found = findInRoots(roots, "TODO")
  assert.deepEqual(
    found.map((f) => f.path),
    [
      "/home/u/Notes/TODO.md",
      "/home/u/Notes/Работа/TODO.md",
      "/home/u/Notes/Работа/todo-old.md",
      "/home/u/Notes/Работа/мой todo.markdown",
      "/home/u/Notes/todo/план.md",
      "/home/u/Notes/Ten old docs.md",
    ],
  )
  assert.deepEqual(found[0], { path: "/home/u/Notes/TODO.md", name: "TODO.md", folder: "Notes", rel: "TODO.md" })
  assert.deepEqual(findInRoots(roots, "работа/план"), [])
  assert.equal(findInRoots(roots, "todo/пл")[0].rel, "todo/план.md")
  assert.deepEqual(findInRoots(roots, "  "), [])
  assert.equal(findInRoots(roots, "todo", 2).length, 2)
})
