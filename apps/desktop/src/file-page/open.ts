/**
 * Открыть файл на странице «Файл» ядра (вкладка; ресурс: абсолютный путь). Строки из ссылки
 * (`a.ts:43-55`) страница берёт отсюда при показе: у вкладки ресурс только путь, одна на файл.
 */
import { Store } from "@/lib/store"
import { FILE_PAGE } from "@/plugins/host"
import { openTab } from "@/plugins/tabs"
import { fileName } from "./format"

export interface OpenFileOptions {
  line?: number
  endLine?: number
  /** В соседней группе вкладок (область делится). */
  side?: boolean
}

const reveals = new Map<string, { line: number; endLine?: number }>()
/** Растёт при каждом открытии со строкой: открытая страница перечитывает `peekReveal`. */
export const revealRevision = new Store(0)

export function openFile(path: string, o: OpenFileOptions = {}) {
  if (!path.startsWith("/")) throw new Error(`openFile: absolute path expected: ${path}`)
  if (o.line) {
    reveals.set(path, { line: o.line, ...(o.endLine ? { endLine: o.endLine } : {}) })
    revealRevision.update((n) => n + 1)
  } else reveals.delete(path)
  openTab({ page: FILE_PAGE, resource: path, title: fileName(path), tooltip: path }, "keep", { side: o.side })
}

/** Строки, с которыми файл открыли последний раз (открытие без строки их забывает). */
export function peekReveal(path: string) {
  return reveals.get(path) ?? null
}
