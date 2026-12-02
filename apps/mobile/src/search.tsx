// Поиск по библиотеке: текст во всех заметках и имена файлов (как на десктопе, `search.ts`
// markdown-library). Касание совпадения открывает заметку на этой строке.
import { useEffect, useState } from "react"
import { FileText } from "lucide-react"
import { snippet } from "../../../plugins/markdown-library/src/search"
import { Header } from "./app"
import { t } from "./i18n"
import type { MobileLibrary, SearchGroup } from "./library"
import { input } from "./ui"

/** Совпадений на заметку в списке; остальные: «ещё N». */
const PER_NOTE = 3

type Result = { query: string; groups: SearchGroup[]; truncated: boolean }

/** Последний поиск: возврат из заметки «Назад» показывает те же результаты. */
const last: { query: string; result: Result | null } = { query: "", result: null }

export function SearchScreen({ library, onBack }: { library: MobileLibrary; onBack: () => void }) {
  const [query, setQuery] = useState(last.query)
  const [result, setResult] = useState<Result | null>(last.result)
  const [running, setRunning] = useState(false)
  useEffect(() => {
    const q = query.trim()
    last.query = query
    // Возврат на экран: старые результаты видны, пока идёт новый поиск (файлы могли измениться).
    // Набор текста: искать после паузы, устаревший ответ отбрасывает сама библиотека (`null`).
    const timer = setTimeout(
      () => {
        if (!q) {
          last.result = null
          setResult(null)
          setRunning(false)
          return
        }
        setRunning(true)
        void library.search(q).then((r) => {
          if (!r) return
          last.result = { query: q, ...r }
          setResult(last.result)
          setRunning(false)
        })
      },
      q ? 250 : 0,
    )
    return () => clearTimeout(timer)
  }, [query, library])

  return (
    <>
      <Header title={t("search")} onBack={onBack} />
      <div className="shrink-0 border-b p-3">
        <input
          className={input}
          type="search"
          autoFocus={!query}
          value={query}
          placeholder={t("searchPlaceholder")}
          onChange={(e) => setQuery(e.target.value)}
          enterKeyHint="search"
          data-testid="search-input"
        />
      </div>
      <div className="safe-bottom min-h-0 flex-1 overflow-y-auto" data-testid="search-results" data-running={running} data-query={result?.query ?? ""}>
        {result && result.groups.length === 0 && !running && <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t("searchNothing")}</p>}
        {result?.truncated && <p className="px-4 pt-3 text-xs text-muted-foreground">{t("searchTruncated")}</p>}
        <ul className="py-1">
          {result?.groups.map((g) => {
            const name = g.path.split("/").pop()!.replace(/\.(md|markdown)$/i, "")
            const folder = g.path.split("/").slice(0, -1).join("/")
            return (
              <li key={g.path} className="border-b last:border-b-0" data-search-file={g.path}>
                <button className="flex w-full items-center gap-3 px-4 pt-3 pb-1 text-left active:bg-accent" onClick={() => library.openAt(g.path, g.matches[0]?.line ?? 0)}>
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                  {folder && <span className="max-w-[40%] shrink truncate text-xs text-muted-foreground">{folder}</span>}
                </button>
                {g.byName && g.matches.length === 0 && <div className="px-4 pb-3 pl-11 text-xs text-muted-foreground">{t("searchByName")}</div>}
                {g.matches.slice(0, PER_NOTE).map((m, i) => {
                  const s = snippet(m, 70)
                  return (
                    <button
                      key={i}
                      className="block w-full px-4 py-1.5 pl-11 text-left text-sm text-muted-foreground active:bg-accent"
                      data-search-line={m.line}
                      onClick={() => library.openAt(g.path, m.line)}
                    >
                      {s.before}
                      <mark className="rounded-sm bg-highlight px-0.5 text-foreground">{s.hit}</mark>
                      {s.after}
                    </button>
                  )
                })}
                {g.matches.length > PER_NOTE && <div className="px-4 pb-2 pl-11 text-xs text-muted-foreground">{t("moreMatches", { count: g.matches.length - PER_NOTE })}</div>}
                <div className="h-2" />
              </li>
            )
          })}
        </ul>
      </div>
    </>
  )
}
