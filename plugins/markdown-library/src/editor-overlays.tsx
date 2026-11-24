/**
 * Панели поверх редактора: карточка ссылки под курсором (открыть, изменить, копировать,
 * убрать), окно ссылки (Ctrl+K, «/ссылка», «/картинка») и панель таблицы.
 * Положение — от координат текста в CodeMirror, относительно обёртки редактора.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  AlignCenterIcon,
  AlignLeftIcon,
  AlignRightIcon,
  BetweenHorizontalEndIcon,
  BetweenHorizontalStartIcon,
  BetweenVerticalEndIcon,
  BetweenVerticalStartIcon,
  CodeIcon,
  CopyIcon,
  ExternalLinkIcon,
  PencilIcon,
  TableIcon,
  Trash2Icon,
  UnlinkIcon,
  WandSparklesIcon,
} from "lucide-react"
import type { EditorView } from "@codemirror/view"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { relativePath } from "./attachments"
import type { DocSession } from "./document"
import { glyphOf } from "./link-complete"
import { displayUrl, linkAt, linkEditSpec, unescapeLabel, unlinkSpec } from "./link-edit"
import type { Library } from "./library"
import { useObservable } from "./observable"
import { fileKind, isExternal } from "./paths"
import { splitRow, textLine } from "./table"
import { runTableOp, tableAt, type TableContext, type TableOp } from "./table-edit"
import { focusCell, isRawTable, setRawTable } from "./table-widget"

interface Box {
  top: number
  left: number
}

/** Координаты позиции документа относительно обёртки (под строкой или над ней). */
function place(view: EditorView, wrap: HTMLElement, pos: number, side: "below" | "above"): Box | null {
  const c = view.coordsAtPos(pos)
  if (!c) return null
  const r = wrap.getBoundingClientRect()
  return { top: (side === "below" ? c.bottom : c.top) - r.top, left: Math.max(0, c.left - r.left) }
}

/** Фокус в тексте редактора (не в ячейке таблицы и не в другом месте страницы). */
const editorFocused = (view: EditorView) => document.activeElement === view.contentDOM

/** Фокус в ячейке таблицы-виджета этого редактора. */
const cellFocused = (view: EditorView) => !!document.activeElement?.closest("[data-ml-cell]") && view.contentDOM.contains(document.activeElement)

/** Кнопки панелей не забирают фокус у редактора. */
const keepFocus = (e: React.MouseEvent) => e.preventDefault()

export function createEditorOverlays(ctx: PluginContext, library: Library) {
  function LinkCard({ session, view, wrap }: { session: DocSession; view: EditorView; wrap: HTMLElement }) {
    const t = useT(ctx)
    const { state } = view
    const main = state.selection.main
    if (!main.empty || state.selection.ranges.length > 1 || !editorFocused(view)) return null
    const link = linkAt(state, main.head)
    if (!link) return null
    const box = place(view, wrap, link.from, "below")
    if (!box) return null
    const target = library.linkPath(session.file, link)
    const missing = target === null
    const label = link.kind === "wiki" ? link.url : displayUrl(link.url)
    const open = (newTab: boolean) => library.openLink(session.file, link, newTab)
    const action = (name: string, title: string, icon: React.ReactNode, run: () => void) => (
      <Button variant="ghost" size="icon-xs" title={title} aria-label={title} data-ml-link-action={name} onMouseDown={keepFocus} onClick={run}>
        {icon}
      </Button>
    )
    return (
      <div
        className="absolute z-20 flex max-w-[min(32rem,100%)] items-center gap-1 rounded-lg border bg-popover py-0.5 pr-0.5 pl-2 text-xs text-popover-foreground shadow-md"
        style={{ top: box.top + 4, left: box.left }}
        data-ml-link-card={link.kind}
        data-missing={missing ? "" : undefined}
        onMouseDown={keepFocus}
      >
        <button
          type="button"
          className={cn("min-w-0 truncate text-left hover:underline", missing ? "text-destructive" : "text-muted-foreground")}
          title={missing ? t("link.notFound") : label}
          onClick={(e) => void open(e.ctrlKey)}
          data-ml-link-url
        >
          {missing ? `${label} — ${t("link.notFound")}` : label || t("link.empty")}
        </button>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-border" />
        {action("open", `${t("link.open")} (Ctrl+${t("link.click")})`, <ExternalLinkIcon />, () => void open(false))}
        {action("edit", `${t("link.edit")} (Ctrl+K)`, <PencilIcon />, () => {
          session.ui.openLink({
            mode: link.kind === "image" ? "image" : "link",
            info: link,
            from: link.from,
            to: link.to,
            text: link.kind === "link" || link.kind === "image" ? unescapeLabel(link.text) : link.text,
            url: displayUrl(link.url),
          })
        })}
        {action("copy", t("link.copy"), <CopyIcon />, () => void library.copyText(link.url, "link.copied"))}
        {link.kind !== "image" &&
          action("unlink", t("link.unlink"), <UnlinkIcon />, () => {
            view.dispatch(unlinkSpec(link))
            view.focus()
          })}
      </div>
    )
  }

  function LinkEditor({ session, view, wrap }: { session: DocSession; view: EditorView; wrap: HTMLElement }) {
    const t = useT(ctx)
    const req = session.ui.link!
    const [text, setText] = useState(req.text)
    const [url, setUrl] = useState(req.url)
    // Подсветка в списке файлов: -1 — нет (Enter записывает ссылку).
    const [active, setActive] = useState(-1)
    const [files, setFiles] = useState<string[]>(() => library.assets.files(session.file.root) ?? [])
    const panel = useRef<HTMLDivElement>(null)
    const urlInput = useRef<HTMLInputElement>(null)
    const image = req.mode === "image"
    useEffect(() => {
      let live = true
      void library.assets.ready(session.file.root).then((f) => live && setFiles(f))
      urlInput.current?.focus()
      return () => {
        live = false
      }
    }, [session])
    const close = (focus = true) => {
      session.ui.closeLink()
      if (focus) view.focus()
    }
    // Клик мимо окна — закрыть без изменений.
    useEffect(() => {
      const onDown = (e: MouseEvent) => {
        if (panel.current && !panel.current.contains(e.target as Node)) session.ui.closeLink()
      }
      document.addEventListener("mousedown", onDown, true)
      return () => document.removeEventListener("mousedown", onDown, true)
    }, [session])
    const doc = session.file.path
    const suggestions = useMemo(() => {
      if (isExternal(url.trim()) || url.includes("#")) return []
      const q = url.trim().toLowerCase()
      const pool = files.filter((f) => f !== doc && (!image || fileKind(f) === "image"))
      const rank = (f: string) => (fileKind(f) === "note" ? 0 : 1)
      return pool
        .filter((f) => !q || f.toLowerCase().includes(q) || relativePath(doc, f).toLowerCase().includes(q))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
        .slice(0, 8)
    }, [files, url, doc, image])
    const pick = (path: string) => {
      setUrl(relativePath(doc, path))
      if (!text && !image) setText((path.split("/").pop() ?? path).replace(/\.(md|markdown)$/i, ""))
      setActive(-1)
      urlInput.current?.focus()
    }
    const apply = () => {
      const info = req.info
      // Адрес не трогали — записанный вид (`%20`, `<…>`) остаётся как был.
      const value = info && url === displayUrl(info.url) ? info.url : url
      const spec = linkEditSpec(view.state, info, { from: req.from, to: req.to }, { text, url: value }, image)
      if (spec) view.dispatch(spec)
      close()
    }
    const onKey = (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        close()
      } else if (e.key === "Enter") {
        e.preventDefault()
        if (e.currentTarget === urlInput.current && active >= 0 && suggestions[active]) pick(suggestions[active])
        else apply()
      } else if (e.currentTarget === urlInput.current && (e.key === "ArrowDown" || e.key === "ArrowUp") && suggestions.length) {
        e.preventDefault()
        const n = suggestions.length
        setActive((i) => (e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n))
      }
    }
    const box = place(view, wrap, req.from, "below") ?? { top: 0, left: 0 }
    return (
      <div
        ref={panel}
        className="absolute z-30 flex w-[min(24rem,100%)] flex-col gap-2 rounded-lg border bg-popover p-2 text-sm text-popover-foreground shadow-lg"
        style={{ top: box.top + 4, left: Math.min(box.left, Math.max(0, wrap.clientWidth - 384)) }}
        role="dialog"
        aria-label={t(image ? "link.imageTitle" : req.info ? "link.editTitle" : "link.newTitle")}
        data-ml-link-editor={req.info ? "edit" : "new"}
      >
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{t("link.url")}</span>
          <Input
            ref={urlInput}
            value={url}
            placeholder={t(image ? "link.imagePlaceholder" : "link.urlPlaceholder")}
            onChange={(e) => {
              setUrl(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKey}
            data-ml-link-url-input
          />
        </label>
        {suggestions.length > 0 && (
          <ul className="-mt-1 flex max-h-56 flex-col overflow-y-auto rounded-md border py-1" role="listbox" data-ml-link-suggestions>
            {suggestions.map((f, i) => (
              <li
                key={f}
                role="option"
                aria-selected={i === active}
                className={cn("flex cursor-pointer items-center gap-2 px-2 py-1 text-xs", i === active && "bg-accent text-accent-foreground")}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(f)
                }}
                onMouseEnter={() => setActive(i)}
                data-ml-link-suggestion={f}
              >
                <span className="w-4 shrink-0 text-center text-muted-foreground">{glyphOf(f)}</span>
                <span className="min-w-0 truncate">{f}</span>
              </li>
            ))}
          </ul>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{t(image ? "link.alt" : "link.text")}</span>
          <Input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} data-ml-link-text-input />
        </label>
        <div className="flex items-center justify-end gap-2">
          {req.info && req.info.kind !== "image" && (
            <Button
              variant="ghost"
              size="sm"
              className="mr-auto"
              onClick={() => {
                view.dispatch(unlinkSpec(req.info!))
                close()
              }}
              data-ml-link-remove
            >
              <UnlinkIcon /> {t("link.unlink")}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => close()}>
            {t("link.cancel")}
          </Button>
          <Button size="sm" disabled={!url.trim()} onClick={apply} data-ml-link-apply>
            {t(req.info ? "link.save" : "link.insert")}
          </Button>
        </div>
      </div>
    )
  }

  function TableToolbar({ session, view, wrap }: { session: DocSession; view: EditorView; wrap: HTMLElement }) {
    const t = useT(ctx)
    const { state } = view
    const main = state.selection.main
    // Фокус в ячейке таблицы-виджета — панель для неё; иначе — для таблицы-разметки под курсором.
    const cell = session.ui.cell && cellFocused(view) ? session.ui.cell : null
    let table: TableContext | null = null
    if (cell) {
      const at = tableAt(state, cell.table)
      table = at && { ...at, row: cell.row, col: cell.col }
    } else if (
      state.selection.ranges.length === 1 &&
      state.doc.lineAt(main.from).number === state.doc.lineAt(main.to).number &&
      editorFocused(view)
    ) {
      table = tableAt(state, main.head)
    }
    if (!table) return null
    const box = place(view, wrap, table.from, "above")
    if (!box) return null
    const live = view.dom.classList.contains("ml-live")
    const raw = !cell && isRawTable(state, table.from)
    const align = table.model.aligns[table.col]
    const target = table
    const run = (op: TableOp) => {
      if (cell) {
        const at = runTableOp(view, op, target, false)
        if (at) focusCell(view, target.from, at.row, at.col)
      } else {
        runTableOp(view, op)
        view.focus()
      }
    }
    /** «Разметка»: таблица текстом (курсор — в эту ячейку) или снова таблицей. */
    const toggleRaw = () => {
      if (raw) {
        view.dispatch({ effects: setRawTable.of({ pos: target.from, on: false }) })
        focusCell(view, target.from, target.row, target.col)
        return
      }
      const line = state.doc.line(state.doc.lineAt(target.from).number + textLine(target.row))
      const c = splitRow(line.text.slice(target.prefix.length))[target.col]
      const pos = line.from + target.prefix.length + (c ? c.textTo : 0)
      view.dispatch({ effects: setRawTable.of({ pos: target.from, on: true }), selection: { anchor: pos } })
      view.focus()
    }
    const btn = (op: TableOp, title: string, icon: React.ReactNode, pressed?: boolean) => (
      <Button
        variant="ghost"
        size="icon-xs"
        title={title}
        aria-label={title}
        aria-pressed={pressed}
        className="size-5! aria-pressed:bg-muted"
        data-ml-table-op={op}
        onMouseDown={keepFocus}
        onClick={() => run(op)}
      >
        {icon}
      </Button>
    )
    const sep = <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
    return (
      <div
        // Высотой с пустую строку над таблицей (22 px): текст выше не закрывает.
        className="absolute z-20 flex h-[22px] items-center gap-px rounded-md border bg-popover px-px text-popover-foreground shadow-sm"
        style={{ top: Math.max(0, box.top - 23), left: box.left }}
        data-ml-table-toolbar
        onMouseDown={keepFocus}
      >
        {btn("rowAbove", t("table.rowAbove"), <BetweenHorizontalStartIcon />)}
        {btn("rowBelow", `${t("table.rowBelow")} (Enter)`, <BetweenHorizontalEndIcon />)}
        {btn("deleteRow", t("table.deleteRow"), <Trash2Icon />)}
        {sep}
        {btn("colLeft", t("table.colLeft"), <BetweenVerticalStartIcon />)}
        {btn("colRight", t("table.colRight"), <BetweenVerticalEndIcon />)}
        {btn("deleteCol", t("table.deleteCol"), <Trash2Icon className="rotate-90" />)}
        {sep}
        {btn("align-left", t("table.alignLeft"), <AlignLeftIcon />, align === "left")}
        {btn("align-center", t("table.alignCenter"), <AlignCenterIcon />, align === "center")}
        {btn("align-right", t("table.alignRight"), <AlignRightIcon />, align === "right")}
        {sep}
        {btn("format", t("table.format"), <WandSparklesIcon />)}
        {live && (
          <>
            {sep}
            <Button
              variant="ghost"
              size="icon-xs"
              title={t(raw ? "table.showTable" : "table.showSource")}
              aria-label={t(raw ? "table.showTable" : "table.showSource")}
              aria-pressed={raw}
              className="size-5! aria-pressed:bg-muted"
              data-ml-table-raw={raw ? "on" : "off"}
              onMouseDown={keepFocus}
              onClick={toggleRaw}
            >
              {raw ? <TableIcon /> : <CodeIcon />}
            </Button>
          </>
        )}
      </div>
    )
  }

  /** Все панели редактора; перерисовываются при движении курсора и правках. */
  return function EditorOverlays({ session }: { session: DocSession }) {
    useObservable(session.ui)
    // Вид подключает страница; обёртка (position: relative) — родитель узла, куда он встроен.
    const v = session.editorView
    const w = v?.dom.parentElement?.parentElement
    if (!v || !w) return null
    if (session.ui.link) return <LinkEditor key={`${session.ui.link.from}:${session.ui.link.mode}`} session={session} view={v} wrap={w} />
    return (
      <>
        <LinkCard session={session} view={v} wrap={w} />
        <TableToolbar session={session} view={v} wrap={w} />
      </>
    )
  }
}
