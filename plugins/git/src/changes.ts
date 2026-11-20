/**
 * Изменённые файлы: группы как в git-клиентах и дерево папок — чистая логика без React
 * и ctx (тесты в Node). Типы повторяют `GitFileStatus` структурно.
 */

export interface FileLike {
  path: string
  origPath: string | null
  index: string
  worktree: string
  kind: "changed" | "renamed" | "unmerged" | "untracked"
}

export type Group = "conflicts" | "staged" | "unstaged" | "untracked"
export const GROUPS: readonly Group[] = ["conflicts", "staged", "unstaged", "untracked"]

/** Файл в группе: `code` — буква состояния именно для этой группы. */
export interface Entry<F extends FileLike = FileLike> {
  file: F
  group: Group
  code: string
}

/**
 * Файл может быть в двух группах сразу: часть изменений подготовлена, часть нет (`MM`).
 * Конфликтные и новые — только в своей группе.
 */
export function groupChanges<F extends FileLike>(files: readonly F[]): Record<Group, Entry<F>[]> {
  const out: Record<Group, Entry<F>[]> = { conflicts: [], staged: [], unstaged: [], untracked: [] }
  for (const file of files) {
    if (file.kind === "unmerged") {
      out.conflicts.push({ file, group: "conflicts", code: "U" })
    } else if (file.kind === "untracked") {
      out.untracked.push({ file, group: "untracked", code: "?" })
    } else {
      if (file.index !== ".") out.staged.push({ file, group: "staged", code: file.index })
      if (file.worktree !== ".") out.unstaged.push({ file, group: "unstaged", code: file.worktree })
    }
  }
  for (const g of GROUPS) out[g].sort((a, b) => comparePaths(a.file.path, b.file.path))
  return out
}

/** Сравнение путей по сегментам: `a/b` раньше `a-b` и `a.txt`, регистр не важен. */
export function comparePaths(a: string, b: string): number {
  const pa = a.split("/")
  const pb = b.split("/")
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    // Папка раньше файла на том же уровне.
    const aDir = i < pa.length - 1
    const bDir = i < pb.length - 1
    if (aDir !== bDir) return aDir ? -1 : 1
    const c = pa[i].localeCompare(pb[i], undefined, { sensitivity: "base", numeric: true })
    if (c !== 0) return c
  }
  return pa.length - pb.length
}

/** Цвет буквы состояния. */
export type Tone = "added" | "modified" | "deleted" | "renamed" | "conflict"

export function toneOf(code: string): Tone {
  switch (code) {
    case "A":
    case "?":
      return "added"
    case "D":
      return "deleted"
    case "R":
    case "C":
      return "renamed"
    case "U":
      return "conflict"
    default:
      return "modified"
  }
}

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1)
export const dirName = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")

export type TreeNode<F extends FileLike = FileLike> =
  | { kind: "dir"; name: string; path: string; children: TreeNode<F>[] }
  | { kind: "file"; name: string; entry: Entry<F> }

/**
 * Дерево папок из файлов группы. Цепочки папок с единственной вложенной папкой
 * склеиваются (`src/plugins/ui`), как в IDE. Папки — сверху, всё по имени.
 */
export function buildTree<F extends FileLike>(entries: readonly Entry<F>[]): TreeNode<F>[] {
  type Dir = { dirs: Map<string, Dir>; files: Entry<F>[] }
  const root: Dir = { dirs: new Map(), files: [] }
  for (const entry of entries) {
    const parts = entry.file.path.split("/")
    let dir = root
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part)
      if (!next) dir.dirs.set(part, (next = { dirs: new Map(), files: [] }))
      dir = next
    }
    dir.files.push(entry)
  }
  const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })
  const toNodes = (dir: Dir, prefix: string): TreeNode<F>[] => {
    const dirs = [...dir.dirs.entries()]
      .sort(([a], [b]) => cmp(a, b))
      .map(([name, sub]): TreeNode<F> => {
        let label = name
        let path = prefix ? `${prefix}/${name}` : name
        // Папка без файлов с единственной вложенной папкой — склеиваем.
        while (sub.files.length === 0 && sub.dirs.size === 1) {
          const [childName, child] = [...sub.dirs.entries()][0]
          label = `${label}/${childName}`
          path = `${path}/${childName}`
          sub = child
        }
        return { kind: "dir", name: label, path, children: toNodes(sub, path) }
      })
    const files = [...dir.files]
      .sort((a, b) => cmp(fileName(a.file.path), fileName(b.file.path)))
      .map((entry): TreeNode<F> => ({ kind: "file", name: fileName(entry.file.path), entry }))
    return [...dirs, ...files]
  }
  return toNodes(root, "")
}
