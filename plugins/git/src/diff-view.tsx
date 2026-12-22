import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { findInText, useFind, useT, type FindState, type PluginContext } from "@nakama/plugin-api"
import { FindBar } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  FileCodeIcon,
  GitCompareIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { dirName, fileName } from "./changes.ts"
import { changedRange, countLines, lineNumberDigits, pairedLines, splitRows, type DiffLine, type FileDiff, type Hunk } from "./diff.ts"
import type { DiffStore, DiffTarget } from "./diff-store.ts"
import type { EditTarget } from "./edit-session.ts"
import type { EditMode, EditStore } from "./edits.ts"
import { createFileEditor, type EditorHandle } from "./file-editor.tsx"
import { mapSegments, type MapMark, type MapSegment } from "./diff-map.ts"
import { DiffMap } from "./diff-map.tsx"
import { highlightLines, languageFor, markRange, type Token } from "./highlight.ts"
import { useObservable } from "./observable.ts"
import { buildPatch } from "./patch.ts"
import type { Repos } from "./repos.ts"
import type { Sequence } from "./sequence.ts"
import { useVisibleRange } from "./virtual.ts"

/** Высота строки diff, px. */
const ROW = 20
/** Сверху остаётся место под закреплённую шапку diff при переходе к изменению. */
const HEADER_SPACE = 96

type Row =
  | { type: "hunk"; hunk: Hunk }
  | { type: "line"; line: DiffLine }
  | { type: "pair"; left?: DiffLine; right?: DiffLine }

const isChange = (r: Row) =>
  r.type === "line" ? r.line.kind !== "ctx" : r.type === "pair" ? r.left !== r.right : false

/** Метки строки для карты diff: одна колонка: вид строки, две: удаление слева и добавление справа. */
function mapMarks(r: Row): MapMark[] {
  if (r.type === "hunk") return [{ lane: "full", kind: "hunk" }]
  if (r.type === "line") return r.line.kind === "ctx" ? [] : [{ lane: "full", kind: r.line.kind }]
  if (r.left === r.right) return []
  const out: MapMark[] = []
  if (r.left) out.push({ lane: "old", kind: "del" })
  if (r.right) out.push({ lane: "new", kind: "add" })
  return out
}

/** Табуляция → пробелы до позиции, кратной `size` (как `tab-size` в просмотре). */
function expandTabs(text: string, size = 4) {
  if (!text.includes("\t")) return text
  let out = ""
  for (const ch of text) out += ch === "\t" ? " ".repeat(size - (out.length % size)) : ch
  return out
}

let canvas: HTMLCanvasElement | null = null

/** Ширина самой длинной строки в пикселях шрифтом `font` (canvas подбирает запасные шрифты как DOM). */
function measureLines(lines: string[], font: string): number | null {
  canvas ??= document.createElement("canvas")
  const c = canvas.getContext("2d")
  if (!c) return null
  c.font = font
  let max = 0
  const seen = new Set<string>()
  for (const line of lines) {
    if (seen.has(line)) continue
    seen.add(line)
    max = Math.max(max, c.measureText(expandTabs(line)).width)
  }
  return max
}

function buildRows(file: FileDiff, split: boolean): Row[] {
  const rows: Row[] = []
  for (const hunk of file.hunks) {
    rows.push({ type: "hunk", hunk })
    if (split && !file.combined) for (const r of splitRows(hunk)) rows.push({ type: "pair", ...r })
    else for (const line of hunk.lines) rows.push({ type: "line", line })
  }
  return rows
}

/** Подсветка обеих сторон: строка diff → токены (контекст из новой версии). */
function highlightFile(file: FileDiff): { old: Map<DiffLine, Token[]>; new: Map<DiffLine, Token[]> } {
  const sides = { old: new Map<DiffLine, Token[]>(), new: new Map<DiffLine, Token[]>() }
  if (file.combined) return sides
  for (const side of ["old", "new"] as const) {
    const language = languageFor((side === "old" ? file.oldPath : file.newPath) ?? file.newPath ?? file.oldPath ?? "")
    const lines = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "ctx" || l.kind === (side === "old" ? "del" : "add")))
    const tokens = highlightLines(
      lines.map((l) => l.text),
      language,
    )
    if (tokens) lines.forEach((l, i) => sides[side].set(l, tokens[i]))
  }
  return sides
}

/** Ближайший прокручиваемый предок (область страницы приложения). */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

/** Совпадение поиска в строке diff: в одной колонке (`line`) или в стороне двух колонок. */
interface Hit {
  row: number
  side: "line" | "old" | "new"
  start: number
  end: number
}
/** Подсветка совпадений внутри одной строки текста. */
type Marks = { start: number; end: number; current: boolean }[]

/** Колонка экрана для позиции в строке: табуляция до следующей кратной `tab`. */
function visualColumn(text: string, pos: number, tab = 4) {
  let col = 0
  for (let i = 0; i < pos && i < text.length; i++) col = text[i] === "\t" ? col + tab - (col % tab) : col + 1
  return col
}

/** Совпадения во всех строках diff (контекстная строка в двух колонках считается один раз, справа). */
function findHits(rows: Row[], re: RegExp): Hit[] {
  const hits: Hit[] = []
  rows.forEach((r, row) => {
    const add = (text: string, side: Hit["side"]) => findInText(text, re).forEach((m) => hits.push({ row, side, ...m }))
    if (r.type === "line") add(r.line.text, "line")
    else if (r.type === "pair") {
      if (r.left && r.left !== r.right) add(r.left.text, "old")
      if (r.right) add(r.right.text, "new")
    }
  })
  return hits
}

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")

/** Просмотр изменений одного файла: одна колонка или две, подсветка, переход между изменениями. */
/** Действия частичного индексирования: что можно сделать с изменениями этого diff. */
type PartialAction = "stage" | "unstage" | "discard"

/**
 * Что можно править: файл рабочего каталога (не подготовленное, не коммит и не stash), если он
 * не удалён и не двоичный. Новый файл сравнивается с пустым.
 */
function editTargetOf(target: DiffTarget | null, file: FileDiff | null): EditTarget | null {
  if (!target || target.stash || (target.kind !== "worktree" && target.kind !== "untracked")) return null
  if (file && (file.binary || file.status === "deleted")) return null
  return { path: target.path, file: target.file, base: target.kind === "untracked" ? "none" : "index" }
}

export function createDiffView(ctx: PluginContext, repos: Repos, store: DiffStore, seq: Sequence, edits: EditStore) {
  const FileEditor = createFileEditor(ctx)
  /**
   * Частичное индексирование доступно для изменений рабочего каталога и подготовленных, но не для
   * коммита, конфликта, бинарного файла и не при «без учёта пробелов» (патч разошёлся бы с файлом).
   */
  function partialActions(): PartialAction[] {
    const { target, file, header } = store
    if (!target || !file || !header || file.combined || file.binary || store.ignoreWhitespace) return []
    if (target.kind === "worktree") return ["discard", "stage"]
    if (target.kind === "staged") return ["unstage"]
    return []
  }

  /** Применить ханк или выбранные строки. */
  async function applyLines(action: PartialAction, lines: ReadonlySet<DiffLine>) {
    const { target, file, header } = store
    if (!target || !file || !header) return
    const direction = action === "stage" ? "forward" : "reverse"
    const patch = buildPatch(header, file.hunks, (l) => lines.has(l), direction)
    if (!patch) return
    const count = [...lines].filter((l) => l.kind !== "ctx").length
    if (await seq.applyPatch(target.path, target.file, patch, action, count)) void store.load()
  }

  const ACTION_ICON = { stage: PlusIcon, unstage: MinusIcon, discard: Undo2Icon } as const

  function PartialButtons({ lines, scope, size }: { lines: ReadonlySet<DiffLine>; scope: "hunk" | "lines"; size: "xs" | "sm" }) {
    const t = useT(ctx)
    return (
      <>
        {partialActions().map((a) => {
          const Icon = ACTION_ICON[a]
          const label = t(`partial.${a}.${scope}`, { n: lines.size })
          return size === "xs" ? (
            <Button
              key={a}
              variant="ghost"
              size="icon-xs"
              className="h-4"
              title={label}
              aria-label={label}
              data-git-partial={a}
              onClick={() => void applyLines(a, lines)}
            >
              <Icon />
            </Button>
          ) : (
            <Button key={a} size="sm" variant={a === "discard" ? "outline" : "secondary"} data-git-partial-lines={a} onClick={() => void applyLines(a, lines)}>
              <Icon />
              {label}
            </Button>
          )
        })}
      </>
    )
  }

  function Text({ line, tokens, pair, marks }: { line: DiffLine; tokens?: Token[]; pair?: DiffLine; marks?: Marks }) {
    const range = pair ? changedRange(line.text, pair.text) : null
    const segs = markRange(tokens ?? [{ text: line.text }], range)
    return (
      <>
        {/* Совпадения поиска подложкой под текстом: моноширинный шрифт, позиция в ch. */}
        {marks?.map((m, i) => {
          const a = visualColumn(line.text, m.start)
          const b = visualColumn(line.text, m.end)
          return (
            <span
              key={`m${i}`}
              aria-hidden
              className={cn("git-find-mark pointer-events-none absolute inset-y-0 -z-10", m.current && "git-find-current")}
              style={{ left: `${a}ch`, width: `${b - a}ch` }}
              data-find-current={m.current || undefined}
            />
          )
        })}
        {segs.map((s, i) => (
          <span key={i} className={cn(s.cls, s.mark && (line.kind === "add" ? "git-diff-add-mark" : "git-diff-del-mark"))}>
            {s.text}
          </span>
        ))}
        {line.noEol && <NoEol />}
      </>
    )
  }

  function NoEol() {
    const t = useT(ctx)
    return (
      <span className="ml-2 text-muted-foreground" title={t("diff.noEol")} aria-label={t("diff.noEol")}>
        ⏎̸
      </span>
    )
  }

  const tone = (kind?: DiffLine["kind"]) => (kind === "add" ? "git-diff-add" : kind === "del" ? "git-diff-del" : "")
  const sign = (kind?: DiffLine["kind"]) => (kind === "add" ? "+" : kind === "del" ? "−" : "")
  // Ширина колонки номеров: `--git-num` блока строк, по числу цифр самого большого номера.
  const num = "w-(--git-num) shrink-0 select-none pr-2 text-right text-muted-foreground tabular-nums"

  function HunkRow({ hunk }: { hunk: Hunk }) {
    const changes = new Set(hunk.lines.filter((l) => l.kind !== "ctx"))
    return (
      <div className="flex h-full items-center gap-2 bg-muted/60 px-2 text-muted-foreground" data-git-diff-hunk>
        <span className="min-w-0 truncate">
          @@ −{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@ {hunk.section}
        </span>
        {/* Кнопки у правого края видимой области, а не всей ширины строки. */}
        <span className="sticky right-1 ml-auto flex shrink-0 items-center gap-0.5 rounded bg-muted">
          <PartialButtons lines={changes} scope="hunk" size="xs" />
        </span>
      </div>
    )
  }

  /** Номер строки: у изменений кнопка «выбрать строку» (Shift: диапазон). */
  function Gutter({ line, value }: { line?: DiffLine; value: number | undefined | "" }) {
    const t = useT(ctx)
    if (!line || line.kind === "ctx" || partialActions().length === 0) return <span className={num}>{value ?? ""}</span>
    const on = store.selected.has(line)
    return (
      <button
        type="button"
        tabIndex={-1}
        className={cn(num, "cursor-pointer hover:text-foreground", on && "git-diff-picked text-foreground")}
        aria-pressed={on}
        title={t("partial.pickHint")}
        data-git-pick={line.kind}
        onClick={(e) => store.toggle(line, e.shiftKey)}
      >
        {value ?? ""}
      </button>
    )
  }

  /** Строка одной колонки; колонки номеров без единого номера (новый, удалённый файл) не выводятся. */
  function UnifiedRow({ line, tokens, pair, marks, cols }: { line: DiffLine; tokens?: Token[]; pair?: DiffLine; marks?: Marks; cols: { old: boolean; new: boolean } }) {
    return (
      <div className={cn("flex h-full", tone(line.kind), store.selected.has(line) && "git-diff-selected")} data-kind={line.kind}>
        {cols.old && <Gutter line={line} value={line.old ?? ""} />}
        {cols.new && <Gutter line={line} value={line.new ?? ""} />}
        <span className="w-4 shrink-0 select-none text-center text-muted-foreground">{sign(line.kind)}</span>
        <span className="relative isolate mr-4 whitespace-pre">
          <Text line={line} tokens={tokens} pair={pair} marks={marks} />
        </span>
      </div>
    )
  }

  function Side({ line, side, tokens, pair, marks }: { line?: DiffLine; side: "old" | "new"; tokens?: Token[]; pair?: DiffLine; marks?: Marks }) {
    const changed = line && line.kind !== "ctx"
    return (
      <div
        className={cn(
          "flex h-full w-1/2 min-w-0 overflow-hidden",
          line ? changed && tone(line.kind) : "git-diff-empty",
          line && store.selected.has(line) && "git-diff-selected",
        )}
      >
        <Gutter line={line} value={line ? (side === "old" ? line.old : line.new) : ""} />
        <span className="w-4 shrink-0 select-none text-center text-muted-foreground">{changed ? sign(line.kind) : ""}</span>
        {line && (
          <span className="relative isolate mr-2 min-w-0 whitespace-pre">
            <Text line={line} tokens={tokens} pair={pair} marks={marks} />
          </span>
        )}
      </div>
    )
  }

  function Toolbar({
    file,
    change,
    changes,
    go,
    find,
    hits,
    step,
    editable,
  }: {
    file: FileDiff | null
    change: number
    changes: number
    go: (d: 1 | -1) => void
    find: FindState
    hits: number
    step: (d: 1 | -1) => void
    editable: boolean
  }) {
    const t = useT(ctx)
    const target = store.target!
    const counts = file ? countLines(file) : null
    const seg = (on: boolean) => (on ? "secondary" : "ghost")
    const path = target.file
    const orig = file?.status === "renamed" || file?.status === "copied" ? file.oldPath : target.origPath
    const editing = editable && edits.mode !== "view"
    const session = editing ? edits.session : null
    const modeButton = (m: EditMode, Icon: typeof PencilIcon) => (
      <Button
        key={m}
        size="sm"
        variant={seg(edits.mode === m)}
        aria-pressed={edits.mode === m}
        title={t(`edit.mode.${m}Hint`)}
        data-git-edit-mode={m}
        onClick={() => edits.setMode(m)}
      >
        <Icon />
        {t(`edit.mode.${m}`)}
      </Button>
    )
    return (
      // Прилипает к верху прокручиваемого предка: области страницы (под верхней полосой) или своей колонки.
      <div className="sticky top-0 z-10 flex min-w-0 flex-col gap-1 border-b bg-background pb-2" data-git-diff-toolbar>
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon-sm" title={t("diff.back")} aria-label={t("diff.back")} data-git-diff-back onClick={() => store.close()}>
            <ArrowLeftIcon />
          </Button>
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <span className="truncate font-medium" title={path} data-git-diff-file={path}>
              {fileName(path)}
            </span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">{dirName(path)}</span>
            {orig && orig !== path && <span className="min-w-0 truncate text-xs text-muted-foreground">← {orig}</span>}
          </div>
          <Button variant="ghost" size="icon-xs" title={t("menu.copyRelative")} aria-label={t("menu.copyRelative")} onClick={() => void repos.copy(path)}>
            <CopyIcon />
          </Button>
          {counts && (
            <span className="shrink-0 font-mono text-xs tabular-nums" data-git-diff-counts={`${counts.added},${counts.deleted}`}>
              <span className="git-tone-added">+{counts.added}</span> <span className="git-tone-deleted">−{counts.deleted}</span>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {editable && (
            <div className="flex items-center gap-0.5" role="group" aria-label={t("edit.mode.label")} data-git-edit-modes>
              {modeButton("view", GitCompareIcon)}
              {modeButton("edit", PencilIcon)}
              {modeButton("file", FileCodeIcon)}
            </div>
          )}
          {edits.mode !== "file" || !editable ? (
            <div className="flex items-center gap-0.5" role="group" aria-label={t("diff.view")}>
              {(["unified", "split"] as const).map((m) => (
                <Button key={m} size="sm" variant={seg(store.mode === m)} aria-pressed={store.mode === m} data-git-diff-mode={m} onClick={() => store.setMode(m)}>
                  {t(`diff.${m}`)}
                </Button>
              ))}
            </div>
          ) : null}
          {(edits.mode !== "file" || !editable) && (
            <Button size="sm" variant={seg(store.fullFile)} aria-pressed={store.fullFile} data-git-diff-full onClick={() => store.setFullFile(!store.fullFile)}>
              {t("diff.fullFile")}
            </Button>
          )}
          {!editing && (
            <Button
              size="sm"
              variant={seg(store.ignoreWhitespace)}
              aria-pressed={store.ignoreWhitespace}
              data-git-diff-ws
              onClick={() => store.setIgnoreWhitespace(!store.ignoreWhitespace)}
            >
              {t("diff.ignoreWhitespace")}
            </Button>
          )}
          <div className="ml-auto flex items-center gap-1">
            {session && (
              <span className="text-xs text-muted-foreground" data-git-edit-status={session.status}>
                {t(`edit.status.${session.status}`)}
              </span>
            )}
            <span className="text-xs text-muted-foreground tabular-nums" data-git-diff-position={`${change + 1}/${changes}`}>
              {!editing && changes > 0 && t("diff.position", { n: Math.max(1, change + 1), total: changes })}
            </span>
            <Button variant="ghost" size="icon-xs" disabled={!editing && changes === 0} title={t("diff.prev")} aria-label={t("diff.prev")} data-git-diff-prev onClick={() => go(-1)}>
              <ChevronUpIcon />
            </Button>
            <Button variant="ghost" size="icon-xs" disabled={!editing && changes === 0} title={t("diff.next")} aria-label={t("diff.next")} data-git-diff-next onClick={() => go(1)}>
              <ChevronDownIcon />
            </Button>
          </div>
        </div>
        {!editing && <FindBar ctx={ctx} state={find} total={hits} onNext={() => step(1)} onPrev={() => step(-1)} />}
        {!editing && store.selected.size > 0 && partialActions().length > 0 && (
          <div className="flex flex-wrap items-center gap-2" data-testid="git-diff-selection" data-count={store.selected.size}>
            <PartialButtons lines={store.selected} scope="lines" size="sm" />
            <Button size="sm" variant="ghost" onClick={() => store.clearSelection()} data-git-partial-clear>
              <XIcon />
              {t("partial.clear")}
            </Button>
          </div>
        )}
        {!editing && store.ignoreWhitespace && (target.kind === "worktree" || target.kind === "staged") && file && !file.binary && (
          <p className="text-xs text-muted-foreground">{t("partial.noWhitespace")}</p>
        )}
        {file && (file.oldMode || file.newMode) && file.oldMode !== file.newMode && file.status === "modified" && (
          <p className="text-xs text-muted-foreground" data-git-diff-modes>
            {t("diff.mode", { from: file.oldMode ?? "", to: file.newMode ?? "" })}
          </p>
        )}
      </div>
    )
  }

  return function DiffView({ className }: { className?: string }) {
    const t = useT(ctx)
    useObservable(store)
    useObservable(edits)
    const { file, target } = store
    // Правка: открыть сессию файла (или закрыть прежнюю) при смене файла и вида.
    const editTarget = editTargetOf(target, file)
    const editable = editTarget !== null
    const editing = editable && edits.mode !== "view"
    const editKeyValue = editing ? `${editTarget.path}\0${editTarget.file}\0${editTarget.base}` : ""
    const editTargetRef = useRef(editTarget)
    editTargetRef.current = editTarget
    useEffect(() => {
      edits.sync(editKeyValue ? editTargetRef.current : null)
    }, [editKeyValue])
    useEffect(() => () => edits.sync(null), [])
    useObservable(edits.session ?? edits)
    const editor = useRef<EditorHandle | null>(null)
    const editingRef = useRef(editing)
    editingRef.current = editing
    const split = store.mode === "split" && !file?.combined
    const rows = useMemo(() => (file ? buildRows(file, split) : []), [file, split])
    const tokens = useMemo(() => (file ? highlightFile(file) : null), [file])
    const pairs = useMemo(() => {
      const m = new Map<DiffLine, DiffLine>()
      if (file && !file.combined) for (const h of file.hunks) for (const [a, b] of pairedLines(h)) m.set(a, b)
      return m
    }, [file])
    // Начала блоков изменений для перехода «следующее/предыдущее».
    const starts = useMemo(() => rows.flatMap((r, i) => (isChange(r) && (i === 0 || !isChange(rows[i - 1])) ? [i] : [])), [rows])
    const segments = useMemo(() => mapSegments(rows.map(mapMarks)), [rows])
    const digits = useMemo(() => (file ? lineNumberDigits(file) : { old: 0, new: 0 }), [file])
    const cols = useMemo(() => ({ old: digits.old > 0, new: digits.new > 0 }), [digits])
    const longest = useMemo(() => (file ? Math.max(0, ...file.hunks.flatMap((h) => h.lines.map((l) => l.text.length))) : 0), [file])
    // Точная ширина самой длинной строки в пикселях (табы, эмодзи, широкие символы); до замера по числу символов.
    const [textWidth, setTextWidth] = useState<number | null>(null)
    const [change, setChange] = useState(-1)
    const list = useRef<HTMLDivElement>(null)
    const root = useRef<HTMLDivElement>(null)
    const hasRows = rows.length > 0
    useLayoutEffect(() => {
      const el = list.current
      setTextWidth(el && file ? measureLines(file.hunks.flatMap((h) => h.lines.map((l) => l.text)), getComputedStyle(el).font) : null)
    }, [file, hasRows])
    const [start, end] = useVisibleRange(list, rows.length, ROW, 30)
    // Полоса горизонтальной прокрутки, прилипшая к низу окна, и блок diff прокручиваются вместе.
    const hbox = useRef<HTMLDivElement>(null)
    const hbar = useRef<HTMLDivElement>(null)
    const [overflowX, setOverflowX] = useState(false)
    const [hboxWidth, setHboxWidth] = useState(0)
    const syncFromBox = () => {
      if (hbar.current && hbox.current && hbar.current.scrollLeft !== hbox.current.scrollLeft) hbar.current.scrollLeft = hbox.current.scrollLeft
    }
    const syncFromBar = () => {
      if (hbar.current && hbox.current && hbox.current.scrollLeft !== hbar.current.scrollLeft) hbox.current.scrollLeft = hbar.current.scrollLeft
    }
    useLayoutEffect(() => {
      const box = hbox.current
      const inner = list.current
      if (!box || !inner) return
      const measure = () => {
        setHboxWidth(inner.offsetWidth)
        setOverflowX(inner.offsetWidth > box.clientWidth + 1)
      }
      measure()
      const ro = new ResizeObserver(measure)
      ro.observe(box)
      ro.observe(inner)
      return () => ro.disconnect()
    }, [hasRows])

    // Поиск (Ctrl+F): совпадения по данным diff, в DOM только видимые строки.
    const find = useFind()
    const hits = useMemo(() => (find.open && find.pattern instanceof RegExp ? findHits(rows, find.pattern) : []), [rows, find.open, find.pattern])
    const hit = hits.length ? Math.min(find.index, hits.length - 1) : -1
    const hitRows = useMemo(() => hits.map((h) => h.row), [hits])
    const marksOf = (row: number, side: Hit["side"]): Marks | undefined => {
      if (!hits.length) return undefined
      const out = hits.flatMap((h, k) => (h.row === row && h.side === side ? [{ start: h.start, end: h.end, current: k === hit }] : []))
      return out.length ? out : undefined
    }

    // Новый файл: к началу; фокус в просмотр, чтобы работали клавиши.
    const key = target ? `${target.path}\0${target.kind}\0${target.file}\0${target.oid ?? ""}` : ""
    useEffect(() => {
      setChange(-1)
      root.current?.focus({ preventScroll: true })
    }, [key])

    const scrollToRow = (i: number) => {
      const el = list.current
      const parent = scrollParent(el)
      if (!el || !parent) return
      const delta = el.getBoundingClientRect().top + i * ROW - parent.getBoundingClientRect().top - HEADER_SPACE
      parent.scrollBy({ top: delta })
    }
    /** Строка `i` видна в области прокрутки (под закреплённой шапкой)? */
    const rowVisible = (i: number) => {
      const el = list.current
      const parent = scrollParent(el)
      if (!el) return false
      const top = el.getBoundingClientRect().top + i * ROW
      const view = parent?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }
      return top >= view.top + HEADER_SPACE && top + ROW <= view.bottom
    }
    /** Показать совпадение: строку по вертикали, само совпадение по горизонтали. */
    const revealHit = (k: number) => {
      const h = hits[k]
      if (!h) return
      if (!rowVisible(h.row)) scrollToRow(h.row)
      // Строка появится в виртуальном списке через кадр-другой после прокрутки: ждём её, затем вбок.
      let tries = 10
      const sideways = () => {
        const mark = list.current?.querySelector("[data-find-current]")
        if (mark) mark.scrollIntoView({ block: "nearest", inline: "nearest" })
        else if (--tries > 0) requestAnimationFrame(sideways)
      }
      requestAnimationFrame(sideways)
    }
    const step = (d: 1 | -1) => {
      if (hits.length === 0) return
      const next = (hit + d + hits.length) % hits.length
      find.setIndex(next)
      revealHit(next)
    }
    const stepRef = useRef(step)
    stepRef.current = step
    // Новый запрос: первое совпадение не выше видимой области, и сразу к нему.
    const firstRef = useRef({ hits, start })
    firstRef.current = { hits, start }
    useEffect(() => {
      const { hits: all } = firstRef.current
      if (all.length === 0) return
      const k = Math.max(0, all.findIndex((h) => rowVisible(h.row) || list.current!.getBoundingClientRect().top + h.row * ROW > 0))
      find.setIndex(k)
      revealHit(k)
      // eslint-disable-next-line react-hooks/exhaustive-deps -- только при новом запросе
    }, [find.pattern, find.open])

    // Ctrl+F: поиск (с выделенным текстом), F3 / Shift+F3: следующее / предыдущее совпадение.
    const showRef = useRef(find.show)
    showRef.current = find.show
    const openRef = useRef(find.open)
    openRef.current = find.open
    useEffect(() => {
      const onKey = (e: globalThis.KeyboardEvent) => {
        if (document.querySelector("[role=dialog], [role=alertdialog]")) return
        // Правка: поиск свой у редактора (в нём Ctrl+F работает сам; фокус вне его: открыть).
        if (editingRef.current) {
          const inEditor = e.target instanceof Element && e.target.closest(".cm-editor")
          if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyF" && !inEditor) {
            e.preventDefault()
            editor.current?.openSearch()
          }
          return
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyF") {
          e.preventDefault()
          e.stopPropagation()
          const sel = window.getSelection()?.toString() ?? ""
          showRef.current(sel)
        } else if (e.code === "F3" && openRef.current) {
          e.preventDefault()
          stepRef.current(e.shiftKey ? -1 : 1)
        }
      }
      document.addEventListener("keydown", onKey, true)
      return () => document.removeEventListener("keydown", onKey, true)
    }, [])

    const go = (d: 1 | -1) => {
      if (editing) {
        editor.current?.goChunk(d)
        return
      }
      if (starts.length === 0) return
      const next = change === -1 ? (d === 1 ? 0 : starts.length - 1) : (change + d + starts.length) % starts.length
      setChange(next)
      scrollToRow(starts[next])
    }
    const goRef = useRef(go)
    goRef.current = go

    /** Карта diff: участок: переход к его блоку изменений (как F7), мимо: строка посередине видимой части. */
    const pickFromMap = (row: number, segment: MapSegment | null) => {
      if (segment) {
        let k = starts.length - 1
        while (k > 0 && starts[k] > segment.start) k--
        if (k >= 0) {
          setChange(k)
          scrollToRow(starts[k])
          return
        }
      }
      const el = list.current
      const parent = scrollParent(el)
      if (!el) return
      const view = parent?.getBoundingClientRect() ?? { top: 0, height: window.innerHeight }
      const delta = el.getBoundingClientRect().top + row * ROW - (view.top + HEADER_SPACE + (view.height - HEADER_SPACE) / 2)
      if (parent) parent.scrollBy({ top: delta })
      else window.scrollBy({ top: delta })
    }
    const toolbarOf = useCallback(() => root.current?.querySelector<HTMLElement>("[data-git-diff-toolbar]") ?? null, [])

    // F7 / Shift+F7 и Alt+↓ / Alt+↑: следующее и предыдущее изменение, где бы ни был фокус на странице.
    useEffect(() => {
      const onKey = (e: globalThis.KeyboardEvent) => {
        if (isTyping(e.target) || e.ctrlKey || e.metaKey) return
        const next = (e.code === "F7" && !e.shiftKey) || (e.altKey && e.code === "ArrowDown")
        const prev = (e.code === "F7" && e.shiftKey) || (e.altKey && e.code === "ArrowUp")
        if (!next && !prev) return
        e.preventDefault()
        goRef.current(next ? 1 : -1)
      }
      document.addEventListener("keydown", onKey)
      return () => document.removeEventListener("keydown", onKey)
    }, [])

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape" && !isTyping(e.target)) {
        e.preventDefault()
        // Сначала закрыть поиск, потом снять выбор строк, потом закрыть diff.
        if (find.open) find.close()
        else if (store.selected.size > 0) store.clearSelection()
        else store.close()
      }
    }

    if (!target) return null
    const message = (text: string, testid: string) => (
      <p className="py-2 text-sm text-muted-foreground" data-testid={testid}>
        {text}
      </p>
    )
    // Колонка номеров: цифры самого большого номера и отступы по краям (не уже двух цифр).
    const numWidth = `calc(${Math.max(2, digits.old, digits.new)}ch + 1rem)`
    // Ширина под самую длинную строку: колонки номеров, знак (1rem) и отступ справа с запасом.
    const text = textWidth === null ? `${longest}ch` : `${Math.ceil(textWidth)}px`
    const gutters = split ? 2 : Number(cols.old) + Number(cols.new)
    const width = split ? `calc(2 * ${text} + ${gutters} * ${numWidth} + 4rem)` : `calc(${text} + ${gutters} * ${numWidth} + 3rem)`
    return (
      <section
        ref={root}
        tabIndex={-1}
        className={cn("flex min-w-0 flex-col gap-2 outline-none", className)}
        data-testid="git-diff"
        data-kind={target.kind}
        data-file={target.file}
        data-status={store.loading && !file ? "loading" : store.error ? "error" : store.empty ? "empty" : file?.binary ? "binary" : "ready"}
        data-mode={split ? "split" : "unified"}
        data-rows={rows.length}
        onKeyDown={onKeyDown}
      >
        <Toolbar file={file} change={change} changes={starts.length} go={go} find={find} hits={hits.length} step={step} editable={editable} />
        {editing && edits.session && (
          <FileEditor
            key={editKeyValue}
            session={edits.session}
            layout={edits.mode === "file" ? "file" : split ? "split" : "unified"}
            collapse={!store.fullFile}
            handle={editor}
          />
        )}
        {store.error && <div className="rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">{store.error}</div>}
        {!editing && store.truncated && (
          <div className="rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm" data-testid="git-diff-truncated">
            {t("diff.truncated")}
          </div>
        )}
        {!editing && store.loading && !file && !store.empty && message(t("loading"), "git-diff-loading")}
        {!editing && store.empty && !store.loading && message(t(store.ignoreWhitespace ? "diff.onlyWhitespace" : "diff.none"), "git-diff-empty")}
        {file?.binary && message(t("diff.binary"), "git-diff-binary")}
        {!editing && file && !file.binary && file.hunks.length === 0 && message(t(file.status === "renamed" ? "diff.renamedOnly" : "diff.noText"), "git-diff-nohunks")}
        {!editing && rows.length > 0 && (
          // shrink-0: в колонке фиксированной высоты блок не сжимается и не становится своей вертикальной прокруткой.
          <>
          {/* Блок строк и карта справа; карта прилипает под шапкой diff. */}
          <div className="flex shrink-0 items-start gap-1.5">
          <div ref={hbox} className="git-diff-hscroll min-w-0 flex-1 overflow-x-auto rounded-md border" onScroll={syncFromBox}>
            <div
              ref={list}
              className="relative font-mono text-xs leading-5"
              style={{ height: rows.length * ROW, minWidth: `max(100%, ${width})`, tabSize: 4, ["--git-num" as string]: numWidth }}
              data-git-diff-lines
            >
              {rows.slice(start, end).map((r, k) => {
                const i = start + k
                const style = { top: i * ROW, height: ROW }
                const current = change >= 0 && starts[change] === i
                return (
                  <div key={i} className={cn("absolute right-0 left-0", current && "git-diff-current")} style={style} data-row={i}>
                    {r.type === "hunk" ? (
                      <HunkRow hunk={r.hunk} />
                    ) : r.type === "line" ? (
                      <UnifiedRow
                        line={r.line}
                        tokens={(r.line.kind === "del" ? tokens?.old : tokens?.new)?.get(r.line)}
                        pair={pairs.get(r.line)}
                        marks={marksOf(i, "line")}
                        cols={cols}
                      />
                    ) : (
                      <div className="flex h-full divide-x">
                        <Side
                          line={r.left}
                          side="old"
                          tokens={r.left && tokens?.old.get(r.left)}
                          pair={r.left && r.left !== r.right ? pairs.get(r.left) : undefined}
                          marks={r.left !== r.right ? marksOf(i, "old") : undefined}
                        />
                        <Side
                          line={r.right}
                          side="new"
                          tokens={r.right && tokens?.new.get(r.right)}
                          pair={r.right && r.left !== r.right ? pairs.get(r.right) : undefined}
                          marks={marksOf(i, "new")}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
          <DiffMap
            list={list}
            toolbar={toolbarOf}
            rows={rows.length}
            row={ROW}
            segments={segments}
            hits={hitRows}
            currentHit={hit}
            bottomInset={overflowX ? 12 : 0}
            label={t("diff.map")}
            onPick={pickFromMap}
          />
          </div>
          {/* Горизонтальная прокрутка у нижнего края окна: своя полоса блока в самом его низу, за длинным diff не видна. */}
          <div
            ref={hbar}
            className={cn("sticky bottom-0 z-10 -mt-2 mr-4 shrink-0 overflow-x-auto overflow-y-hidden bg-background", !overflowX && "hidden")}
            onScroll={syncFromBar}
            data-git-diff-hbar
          >
            {/* Высота под полосу: в GTK она накладывается поверх содержимого и места не занимает. */}
            <div className="h-3" style={{ width: hboxWidth }} />
          </div>
          </>
        )}
      </section>
    )
  }
}
