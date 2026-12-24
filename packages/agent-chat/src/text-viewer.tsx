/**
 * Просмотр текстового файла из ответа агента (путь `` `docs/a.md` ``, `src/a.ts:43`): Markdown:
 * готовым текстом или исходником, код с подсветкой и номерами строк, строка из ссылки:
 * прокрутка и подсветка. Ctrl+F: поиск по показанному тексту (как просмотр markdown-library).
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { findInText, useT, type FindState, type PluginContext } from "@nakama/plugin-api"
import { FindBar, Spinner } from "@nakama/plugin-api/ui"
import { FileWarningIcon } from "lucide-react"
import { cn } from "cn"

import { errorCode, type AgentFiles } from "./files.ts"
import { highlight } from "./highlight.ts"
import { Markdown } from "./markdown.tsx"
import { languageOf, tokenLines } from "./path-links.ts"

export type TextMode = "rendered" | "source"

type Loaded = { text: string } | { error: string; external: boolean } | null

/** Отказ ядра → понятная строка; `external`: предложить «Открыть программой». */
function describe(t: (k: string) => string, e: unknown): { error: string; external: boolean } {
  const code = errorCode(e)
  const message = e instanceof Error ? e.message : ""
  if (code === "not_found") return { error: t("files.notFound"), external: false }
  if (code === "denied") return { error: t("viewer.textDenied"), external: true }
  if (code === "invalid" && /binary/.test(message)) return { error: t("viewer.binary"), external: true }
  if (code === "invalid" && /large/.test(message)) return { error: t("viewer.tooLarge"), external: true }
  return { error: e instanceof Error ? e.message : String(e), external: true }
}

/** Код с номерами строк; строки `line…endLine` подсвечены, первая посередине окна. */
function SourceLines({ text, path, line, endLine }: { text: string; path: string; line?: number; endLine?: number }) {
  const lines = useMemo(() => tokenLines(text, highlight(text, languageOf(path))), [text, path])
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!line) return
    box.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView({ block: "center" })
  }, [line, lines])
  const last = endLine ?? line ?? 0
  const width = `${String(lines.length).length + 1}ch`
  return (
    <div ref={box} className="py-2 font-mono text-xs leading-relaxed" data-hermes-text-lines={lines.length}>
      {lines.map((toks, i) => {
        const n = i + 1
        const on = !!line && n >= line && n <= last
        return (
          <div key={i} data-line={n} data-selected={on || undefined} className={cn("flex whitespace-pre", on && "bg-selection")}>
            <span className="shrink-0 pr-3 text-right text-muted-foreground select-none" style={{ width }}>
              {n}
            </span>
            <span className="pr-4">{toks.length ? toks.map((tok, j) => (tok.cls ? <span key={j} className={tok.cls}>{tok.text}</span> : tok.text)) : "\n"}</span>
          </div>
        )
      })}
    </div>
  )
}

/** Совпадения поиска: прямоугольники поверх текста (CSS Custom Highlight WebKitGTK не рисует). */
function FindMarks({ ctx, root, find, content }: { ctx: PluginContext; root: RefObject<HTMLDivElement | null>; find: FindState; content: string }) {
  const [ranges, setRanges] = useState<Range[]>([])
  const [marks, setMarks] = useState<{ left: number; top: number; width: number; height: number; current: boolean }[]>([])
  // Текст и раскладка: DOM после отрисовки: читать их в следующем кадре (и не держать setState в теле эффекта).
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = root.current
      const out: Range[] = []
      if (el && find.open && find.pattern instanceof RegExp) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement?.closest("[data-hermes-find-skip]")) continue
          for (const m of findInText(node.nodeValue ?? "", find.pattern)) {
            const r = document.createRange()
            r.setStart(node, m.start)
            r.setEnd(node, m.end)
            out.push(r)
          }
        }
      }
      setRanges(out)
    })
    return () => cancelAnimationFrame(frame)
  }, [find.open, find.pattern, content, root])
  const index = ranges.length ? Math.min(find.index, ranges.length - 1) : -1
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (index >= 0) ranges[index]!.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" })
      const el = root.current
      if (!el) return
      const o = el.getBoundingClientRect()
      setMarks(ranges.flatMap((r, i) => [...r.getClientRects()].map((q) => ({ left: q.left - o.left, top: q.top - o.top, width: q.width, height: q.height, current: i === index }))))
    })
    return () => cancelAnimationFrame(frame)
  }, [ranges, index, root])
  if (!find.open) return null
  const step = (d: number) => ranges.length && find.setIndex((index + d + ranges.length) % ranges.length)
  return (
    <>
      <div className="absolute top-2 right-4 z-10" data-hermes-find={ranges.length}>
        <FindBar ctx={ctx} state={find} total={ranges.length} onNext={() => step(1)} onPrev={() => step(-1)} className="w-fit max-w-full" />
      </div>
      {root.current &&
        createPortal(
          <div aria-hidden className="pointer-events-none absolute inset-0" data-hermes-find-skip>
            {marks.map((m, i) => (
              <div
                key={i}
                className={cn("absolute rounded-sm", m.current ? "bg-highlight-current/55 outline-2 outline-highlight-current" : "bg-highlight/35")}
                style={{ left: m.left, top: m.top, width: m.width, height: m.height }}
              />
            ))}
          </div>,
          root.current,
        )}
    </>
  )
}

/** Тело окна просмотра для текстового файла; `mode` у Markdown (вид/исходник), у кода всегда исходник. */
export function TextFileView({
  ctx,
  files,
  id,
  path,
  markdown,
  mode,
  line,
  endLine,
  find,
}: {
  ctx: PluginContext
  files: AgentFiles
  /** Сессия: от её папки отсчитывается относительный путь. */
  id: string
  path: string
  markdown: boolean
  mode: TextMode
  line?: number
  endLine?: number
  find: FindState
}) {
  const t = useT(ctx)
  const [loaded, setLoaded] = useState<Loaded>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let alive = true
    files.readText(path, id).then(
      (f) => alive && setLoaded({ text: f.text }),
      (e) => alive && setLoaded(describe(t, e)),
    )
    return () => {
      alive = false
    }
  }, [files, id, path, t])

  if (!loaded || "error" in loaded) {
    return (
      <div className="flex flex-col items-center gap-3 p-6 text-sm text-muted-foreground" data-hermes-viewer-state={loaded ? "error" : "loading"}>
        <div className="flex items-center gap-2">
          {loaded ? <FileWarningIcon className="size-4 shrink-0" /> : <Spinner className="size-4" />}
          {loaded && <span data-hermes-viewer-error>{loaded.error}</span>}
        </div>
        {loaded?.external && !files.remote && (
          <button type="button" className="rounded-md border px-3 py-1 text-foreground hover:bg-muted" data-hermes-viewer-external onClick={() => void files.openExternal(path)}>
            {t("viewer.external")}
          </button>
        )}
      </div>
    )
  }
  return (
    // Поиск над прокруткой (не уезжает с текстом), отметки совпадений в самом тексте.
    <div className="relative flex min-h-0 w-full flex-1 flex-col self-stretch">
      <div className="min-h-0 flex-1 overflow-auto" data-hermes-text-view={markdown && mode === "rendered" ? "rendered" : "source"}>
        <div ref={root} className={cn("relative", markdown && mode === "rendered" ? "mx-auto max-w-3xl px-6 py-4 text-sm" : "w-max min-w-full")}>
          {markdown && mode === "rendered" ? <Markdown ctx={ctx} text={loaded.text} file /> : <SourceLines text={loaded.text} path={path} line={line} endLine={endLine} />}
        </div>
      </div>
      <FindMarks ctx={ctx} root={root} find={find} content={`${mode}\0${loaded.text}`} />
    </div>
  )
}
