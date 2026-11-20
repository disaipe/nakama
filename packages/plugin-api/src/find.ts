/**
 * Поиск по тексту для плагинов: разбор запроса (регистр, целое слово, регулярное выражение),
 * поиск совпадений в строке, состояние и панель поиска в стиле VS Code.
 *
 * Где искать и как подсвечивать — дело плагина: виртуальный список (diff), дерево, таблица.
 * Панель — `FindBar` (`find-bar.tsx`). Образец — `plugins/git/src/diff-view.tsx`.
 */
import { useCallback, useMemo, useState } from "react"

export interface FindOptions {
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

export const FIND_OPTIONS_DEFAULT: FindOptions = { caseSensitive: false, wholeWord: false, regex: false }

/** Совпадение в строке: `[start, end)` в символах строки. */
export interface FindRange {
  start: number
  end: number
}

/** Запрос → регулярное выражение (флаг `g`); пустой запрос — `null`, ошибка в выражении — `Error`. */
export function compileFind(query: string, options: FindOptions): RegExp | Error | null {
  if (query === "") return null
  let source = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // «Целое слово» — граница слова с учётом букв любого языка, а не только латиницы.
  if (options.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
  try {
    return new RegExp(source, `gu${options.caseSensitive ? "" : "i"}`)
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e))
  }
}

/** Все совпадения в строке; пустые совпадения (`^`, `a*`) пропускаются. */
export function findInText(text: string, re: RegExp): FindRange[] {
  const out: FindRange[] = []
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].length === 0) {
      re.lastIndex++
      continue
    }
    out.push({ start: m.index, end: m.index + m[0].length })
  }
  return out
}

export interface FindState {
  open: boolean
  query: string
  options: FindOptions
  /** Номер текущего совпадения (0…); владелец ограничивает его числом совпадений. */
  index: number
  /** Разобранный запрос (`null` — пусто, `Error` — ошибка в выражении). */
  pattern: RegExp | Error | null
  /** Растёт при каждом `show` — панель ставит фокус в поле и выделяет текст. */
  focusRequest: number
  /** Открыть панель и выделить текст поля; `initial` — текст выделения на странице. */
  show(initial?: string): void
  close(): void
  setQuery(query: string): void
  toggle(option: keyof FindOptions): void
  setIndex(index: number): void
}

/** Состояние поиска одного места (diff, список). Запрос и флаги переживают закрытие панели. */
export function useFind(initial: Partial<FindOptions> = {}): FindState {
  const [open, setOpen] = useState(false)
  const [query, setQueryState] = useState("")
  const [options, setOptions] = useState<FindOptions>({ ...FIND_OPTIONS_DEFAULT, ...initial })
  const [index, setIndex] = useState(0)
  const [focusRequest, setFocusRequest] = useState(0)
  const pattern = useMemo(() => compileFind(query, options), [query, options])
  const show = useCallback((text?: string) => {
    if (text && !text.includes("\n")) {
      setQueryState(text)
      setIndex(0)
    }
    setOpen(true)
    setFocusRequest((n) => n + 1)
  }, [])
  const close = useCallback(() => setOpen(false), [])
  const setQuery = useCallback((q: string) => {
    setQueryState(q)
    setIndex(0)
  }, [])
  const toggle = useCallback((key: keyof FindOptions) => {
    setOptions((o) => ({ ...o, [key]: !o[key] }))
    setIndex(0)
  }, [])
  return { open, query, options, index, pattern, focusRequest, show, close, setQuery, toggle, setIndex }
}

