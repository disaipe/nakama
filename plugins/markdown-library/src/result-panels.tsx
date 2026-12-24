/** Поиск по библиотеке (левая панель) и «Ссылки на файл» (правая): документы со строками совпадений. */
import { useEffect, useRef, useState } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ChevronRightIcon, FileTextIcon } from "lucide-react"

import type { Library, ResultGroup } from "./library"
import { useObservable } from "./observable"
import { parseQuery, snippet, type Match } from "./search"
import { Spinner } from "@nakama/plugin-api/ui"

const row =
  "flex w-full min-w-0 items-start gap-1.5 rounded-md px-2 py-1 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"

export function createResultPanels(ctx: PluginContext, library: Library) {
  /** Группы по документам: заголовок свёртывается, строка совпадения открывает документ на ней. */
  function Results({ groups, query, testId }: { groups: ResultGroup[]; query?: string; testId: string }) {
    const tr = useT(ctx)
    const [closed, setClosed] = useState<Set<string>>(new Set())
    // `tag:имя` в тексте документа нет: в просмотре подсвечивается остальной текст запроса или сам тег.
    const shown = (m: Match) => query && (parseQuery(query).text || m.text.slice(m.col, m.col + m.length))
    const multiRoot = library.roots.length > 1
    return (
      <div className="flex flex-col gap-0.5" data-testid={testId}>
        {groups.map((g) => {
          const key = `${g.file.root}\0${g.file.path}`
          const open = !closed.has(key)
          const rootName = library.roots.find((r) => r.info.path === g.file.root)?.info.name ?? ""
          const toggle = () => {
            const next = new Set(closed)
            if (open) next.add(key)
            else next.delete(key)
            setClosed(next)
          }
          return (
            <div key={key} data-ml-result={g.file.path}>
              <button
                type="button"
                className={cn(row, "items-center font-medium")}
                title={multiRoot ? `${rootName} / ${g.file.path}` : g.file.path}
                aria-expanded={open}
                onClick={() => (g.matches.length ? toggle() : library.open(g.file))}
              >
                <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90", !g.matches.length && "invisible")} />
                <FileTextIcon className="size-4 shrink-0 opacity-60" />
                <span className="min-w-0 flex-1 truncate">{g.file.path.replace(/\.(md|markdown)$/i, "")}</span>
                <span className="shrink-0 text-xs font-normal text-sidebar-foreground/60 tabular-nums">
                  {g.matches.length || tr("search.byName")}
                </span>
              </button>
              {open &&
                g.matches.map((m, i) => {
                  const s = snippet(m)
                  return (
                    <button
                      key={i}
                      type="button"
                      className={cn(row, "pl-8 text-xs text-sidebar-foreground/80")}
                      data-ml-result-line={m.line}
                      onClick={(e) => library.openAt(g.file, m, shown(m), e.ctrlKey ? "new" : "browse")}
                      onDoubleClick={() => library.openAt(g.file, m, shown(m), "keep")}
                    >
                      <span className="min-w-0 break-words">
                        {s.before}
                        <mark className="rounded-sm bg-highlight/50 px-px text-inherit">{s.hit}</mark>
                        {s.after}
                      </span>
                    </button>
                  )
                })}
            </div>
          )
        })}
      </div>
    )
  }

  /** Секция «Поиск»: поле (ввод с задержкой), Esc: закрыть, результаты. */
  function SearchPanel() {
    const tr = useT(ctx)
    useObservable(library)
    const { query, running, results, truncated, focus, preset } = library.search
    const [value, setValue] = useState(query)
    const input = useRef<HTMLInputElement>(null)
    useEffect(() => {
      input.current?.focus()
      input.current?.select()
    }, [focus])
    // Запрос задали снаружи (щелчок по тегу).
    useEffect(() => setValue(library.search.query), [preset])
    useEffect(() => {
      if (value === library.search.query) return
      const timer = setTimeout(() => void library.runSearch(value), 250)
      return () => clearTimeout(timer)
    }, [value])
    const files = results.length
    const lines = results.reduce((n, g) => n + g.matches.length, 0)
    return (
      <div className="flex flex-col gap-2 px-2" data-testid="ml-search">
        <div className="relative">
          <input
            ref={input}
            value={value}
            placeholder={tr("search.placeholder")}
            aria-label={tr("search.title")}
            data-ml-search-input
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault()
                library.closeSearch()
              } else if (e.key === "Enter") {
                void library.runSearch(value)
              }
            }}
            className="h-8 w-full rounded-md border border-sidebar-border bg-background px-2 pr-7 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          />
          {running && <Spinner className="absolute top-2 right-2 size-4 opacity-60" />}
        </div>
        {query.trim() && !running && (
          <p className="text-xs text-sidebar-foreground/60" data-ml-search-summary>
            {files ? tr("search.summary", { files, lines }) : tr("search.none")}
            {truncated && ` ${tr("search.truncated")}`}
          </p>
        )}
        <Results groups={results} query={query.trim()} testId="ml-search-results" />
      </div>
    )
  }

  /** Секция «Ссылки на файл» в правой панели. */
  function BacklinksPanel() {
    const tr = useT(ctx)
    useObservable(library)
    const b = library.backlinks
    if (!b) return null
    const name = b.target.path.split("/").pop() ?? b.target.path
    return (
      <div className="flex flex-col gap-2 px-2" data-testid="ml-backlinks" data-target={b.target.path}>
        <p className="truncate text-xs text-sidebar-foreground/60" title={b.target.path}>
          {b.running ? tr("backlinks.searching") : b.results.length ? tr("backlinks.count", { count: b.results.length, name }) : tr("backlinks.none", { name })}
        </p>
        <Results groups={b.results} testId="ml-backlinks-results" />
      </div>
    )
  }

  return { SearchPanel, BacklinksPanel }
}
