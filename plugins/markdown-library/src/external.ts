import type { FileNode } from "@nakama/plugin-api"

import type { FileRef } from "./document"

const MD = /\.(md|markdown)$/i

/**
 * Документ библиотеки по абсолютному пути (команда `markdown-library.openPath` для других плагинов):
 * markdown-файл внутри одной из папок библиотеки, самой глубокой из подходящих. Вне папок `null`:
 * ядро пускает библиотеку только в выбранные пользователем папки.
 */
export function fileInRoots(abs: string, roots: readonly string[]): FileRef | null {
  if (!MD.test(abs) || abs.split("/").includes("..")) return null
  let best: string | null = null
  for (const root of roots) {
    const base = root.replace(/\/+$/, "")
    if (abs.startsWith(base + "/") && (!best || base.length > best.length)) best = base
  }
  return best === null ? null : { root: best, path: abs.slice(best.length + 1) }
}

/** Документ, найденный по имени (команда `markdown-library.findFiles`). */
export interface FoundFile {
  /** Абсолютный путь. */
  path: string
  name: string
  /** Имя папки библиотеки. */
  folder: string
  /** Путь внутри папки библиотеки. */
  rel: string
}

/** Буквы запроса по порядку (`tdo` в `todo`). */
function subsequence(text: string, query: string): boolean {
  let i = 0
  for (const ch of text) if (ch === query[i] && ++i === query.length) return true
  return false
}

/**
 * Markdown-документы библиотеки по запросу без учёта регистра: имя без расширения целиком, начало
 * имени, часть имени, часть пути внутри папки, буквы пути по порядку. Ближе к началу списка: лучшее
 * совпадение, затем более короткий путь. Пустой запрос: ничего (иначе вся библиотека).
 */
export function findInRoots(roots: readonly { path: string; name: string; tree: readonly FileNode[] | null }[], query: string, limit = 20): FoundFile[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const found: (FoundFile & { score: number })[] = []
  const seen = new Set<string>()
  const walk = (root: (typeof roots)[number], nodes: readonly FileNode[]) => {
    for (const node of nodes) {
      if (node.kind === "dir") {
        if (node.children) walk(root, node.children)
        continue
      }
      if (!MD.test(node.name)) continue
      const name = node.name.toLowerCase()
      const stem = name.replace(MD, "")
      const rel = node.path.toLowerCase()
      const score =
        stem === q ? 0 : stem.startsWith(q) ? 1 : name.includes(q) ? 2 : rel.includes(q) ? 3 : subsequence(rel, q) ? 4 : -1
      if (score < 0) continue
      const path = `${root.path.replace(/\/+$/, "")}/${node.path}`
      // Вложенные папки библиотеки: один файл виден в обеих.
      if (seen.has(path)) continue
      seen.add(path)
      found.push({ path, name: node.name, folder: root.name, rel: node.path, score })
    }
  }
  for (const root of roots) if (root.tree) walk(root, root.tree)
  found.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel))
  return found.slice(0, limit).map(({ score: _, ...f }) => f)
}
