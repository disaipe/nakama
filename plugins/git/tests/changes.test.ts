import assert from "node:assert/strict"
import { test } from "node:test"

import { buildTree, comparePaths, groupChanges, toneOf, type FileLike, type TreeNode } from "../src/changes.ts"

const f = (path: string, index: string, worktree: string, kind: FileLike["kind"] = "changed", origPath: string | null = null): FileLike => ({
  path,
  origPath,
  index,
  worktree,
  kind,
})

test("groupChanges: подготовленное, изменённое, новые, конфликты; MM — в двух группах", () => {
  const g = groupChanges([
    f("b.txt", "M", "M"),
    f("a.txt", ".", "M"),
    f("new.txt", "A", "."),
    f("x/conf.txt", "U", "U", "unmerged"),
    f("z.txt", "?", "?", "untracked"),
    f("dir/new-name.txt", "R", ".", "renamed", "old-name.txt"),
    f("gone.txt", ".", "D"),
  ])
  const brief = (k: keyof typeof g) => g[k].map((e) => `${e.code} ${e.file.path}`)
  assert.deepEqual(brief("conflicts"), ["U x/conf.txt"])
  assert.deepEqual(brief("staged"), ["R dir/new-name.txt", "M b.txt", "A new.txt"])
  assert.deepEqual(brief("unstaged"), ["M a.txt", "M b.txt", "D gone.txt"])
  assert.deepEqual(brief("untracked"), ["? z.txt"])
})

test("comparePaths: папки раньше файлов, числа по значению, регистр не важен", () => {
  const paths = ["b.txt", "A/z.txt", "a/b/c.txt", "file10", "file2", "B.md"]
  assert.deepEqual([...paths].sort(comparePaths), ["a/b/c.txt", "A/z.txt", "B.md", "b.txt", "file2", "file10"])
})

test("toneOf: буквы git → цвет", () => {
  assert.deepEqual(["A", "?", "M", "T", "D", "R", "C", "U"].map(toneOf), [
    "added",
    "added",
    "modified",
    "modified",
    "deleted",
    "renamed",
    "renamed",
    "conflict",
  ])
})

test("buildTree: вложенные папки, склейка цепочек, папки сверху", () => {
  const { unstaged } = groupChanges([
    f("src/plugins/ui/menu.tsx", ".", "M"),
    f("src/plugins/ui/dialog.tsx", ".", "M"),
    f("src/main.tsx", ".", "M"),
    f("README.md", ".", "M"),
    f("docs/a/b/c.md", ".", "M"),
  ])
  const show = (nodes: TreeNode[], depth = 0): string[] =>
    nodes.flatMap((n) =>
      n.kind === "dir" ? [`${"  ".repeat(depth)}${n.name}/ (${n.path})`, ...show(n.children, depth + 1)] : [`${"  ".repeat(depth)}${n.name}`],
    )
  assert.deepEqual(show(buildTree(unstaged)), [
    "docs/a/b/ (docs/a/b)",
    "  c.md",
    "src/ (src)",
    "  plugins/ui/ (src/plugins/ui)",
    "    dialog.tsx",
    "    menu.tsx",
    "  main.tsx",
    "README.md",
  ])
})
