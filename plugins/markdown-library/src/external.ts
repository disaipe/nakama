import type { FileRef } from "./document"

const MD = /\.(md|markdown)$/i

/**
 * Документ библиотеки по абсолютному пути (команда `markdown-library.openPath` для других плагинов):
 * markdown-файл внутри одной из папок библиотеки, самой глубокой из подходящих. Вне папок — `null`:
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
