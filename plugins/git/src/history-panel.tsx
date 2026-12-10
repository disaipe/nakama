import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react"
import { useFormatDate, useT, type GitCommit, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CloudIcon, CopyIcon, FolderIcon, GitBranchIcon, SearchIcon, StarIcon, TagIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { shortOid } from "./format.ts"
import { GraphCell } from "./graph-cell.tsx"
import { createBranchFilter } from "./branch-filter.tsx"
import {
  AUTHOR_AUTO_MAX,
  autoAll,
  autoWidth,
  columnsOf,
  COLUMNS_KEY,
  dragWidth,
  HISTORY_COLUMNS,
  setWidth,
  toggleHidden,
  type ColumnsState,
  type HistoryColumn,
} from "./history-columns.ts"
import type { DiffStore } from "./diff-store.ts"
import type { Favorites } from "./favorites.ts"
import type { RefMenus } from "./ref-menus.ts"
import type { History } from "./history.ts"
import { useObservable } from "./observable.ts"
import type { Badge } from "./refs.ts"
import { REPO_PAGE, type Repos } from "./repos.ts"
import { useVisibleRange } from "./virtual.ts"

/** Высота строки истории, px. */
const ROW = 28
/** Шире стольких дорожек граф обрезается: сообщение коммита важнее. */
const MAX_LANES = 16
const OVERSCAN = 15
/** Высота заголовка колонок, px. */
const HEAD = 24
/** Автоширина хеша (7 символов моноширинного шрифта) и колонок до первого замера, px. */
const HASH_WIDTH = 64
const FALLBACK_WIDTH = 144
/** Колонки прячутся сами на узкой странице (по ширине списка): сначала автор, потом дата. */
const NARROW_HIDE: Record<HistoryColumn, string> = { author: "@max-2xl:hidden", date: "@max-md:hidden", hash: "" }

/** Ширина текста шрифтом `font` (CSS `font`), px; один холст на все замеры. */
let measureCtx: CanvasRenderingContext2D | null = null
function textMeasure(font: string) {
  measureCtx ??= document.createElement("canvas").getContext("2d")
  return (text: string) => {
    if (!measureCtx) return text.length * 7
    measureCtx.font = font
    return measureCtx.measureText(text).width
  }
}

export function createHistoryPanel(
  ctx: PluginContext,
  repos: Repos,
  history: History,
  diff: DiffStore,
  DiffView: React.ComponentType<{ className?: string }>,
  menus: RefMenus,
  favorites: Favorites,
) {
  /** Метка избранной ветки: локальная (или удалённая с тем же именем на том же коммите) либо удалённая. */
  function isFavorite(b: Badge): boolean {
    const repo = history.path ? repos.repoOf(history.path)?.repo.path : undefined
    if (!repo) return false
    if (b.kind === "branch") return favorites.has(repo, `refs/heads/${b.name}`) || b.remotes.some((r) => favorites.has(repo, `refs/remotes/${r}/${b.name}`))
    return b.kind === "remote" && favorites.has(repo, `refs/remotes/${b.name}`)
  }

  const BranchFilter = createBranchFilter(ctx, history)
  const t = (key: string) => () => ctx.i18n.t(key)

  function menuFor(c: GitCommit): MenuItem[] {
    return [
      ...(history.path ? menus.commitItems(history.path, c, history.local) : []),
      { label: t("menu.copyHash"), icon: CopyIcon, onSelect: () => void repos.copy(c.oid, "copiedHash") },
      { label: t("menu.copySubject"), icon: CopyIcon, onSelect: () => void repos.copy(c.subject, "copiedText") },
    ]
  }

  /** Меню метки ветки, удалённой ветки или тега вместо меню коммита. */
  function badgeMenu(e: MouseEvent, b: Badge) {
    const path = history.path
    if (!path) return
    const items =
      b.kind === "branch" ? menus.branchMenu(path, b.name) : b.kind === "remote" ? menus.remoteMenu(path, b.name) : b.kind === "tag" ? menus.tagMenu(path, b.name) : null
    if (!items) return
    e.preventDefault()
    e.stopPropagation()
    ctx.ui.contextMenu(e, items)
  }

  /** `index`: место метки в строке: дальние ужимаются первыми, первая (текущая ветка) последней. */
  function BadgeView({ badge, index }: { badge: Badge; index: number }) {
    const tr = useT(ctx)
    // Меток много: метка ужимается с многоточием в имени (не меньше значка), а не обрезается посередине.
    const base = "inline-flex h-5 max-w-48 min-w-8 items-center gap-1 rounded-md border px-1.5 text-xs font-medium"
    const style = { flexShrink: 10 ** Math.min(index, 6) }
    const favorite = isFavorite(badge)
    const star = favorite && <StarIcon className="size-3 shrink-0 fill-current" aria-label={tr("favorite")} />
    switch (badge.kind) {
      case "branch":
        return (
          <span
            className={cn(base, badge.current ? "border-primary bg-primary text-primary-foreground" : favorite ? "git-badge-favorite" : "bg-background")}
            style={style}
            data-favorite={favorite || undefined}
            title={badge.remotes.length ? tr("badge.branchRemotes", { name: badge.name, remotes: badge.remotes.join(", ") }) : badge.name}
            data-git-badge="branch"
            data-name={badge.name}
            data-current={badge.current || undefined}
          >
            {star || <GitBranchIcon className="size-3 shrink-0" />}
            <span className="truncate">{badge.name}</span>
            {badge.remotes.length > 0 && <CloudIcon className="size-3 shrink-0 opacity-70" />}
          </span>
        )
      case "remote":
        return (
          <span
            className={cn(base, favorite ? "git-badge-favorite border-dashed" : "border-dashed text-muted-foreground")}
            style={style}
            title={badge.name}
            data-git-badge="remote"
            data-name={badge.name}
            data-favorite={favorite || undefined}
          >
            {star || <CloudIcon className="size-3 shrink-0" />}
            <span className="truncate">{badge.name}</span>
          </span>
        )
      case "tag":
        return (
          <span
            className={cn(base, "git-badge-tag")} style={style}
            title={badge.message ? `${badge.name}: ${badge.message}` : badge.name}
            data-git-badge="tag"
            data-name={badge.name}
          >
            <TagIcon className="size-3 shrink-0" />
            <span className="truncate">{badge.name}</span>
          </span>
        )
      case "worktree":
        return (
          <span
            className={cn(base, "git-badge-worktree")} style={style}
            title={tr("badge.worktree", { path: badge.path })}
            data-git-badge="worktree"
            data-name={badge.name}
          >
            <FolderIcon className="size-3 shrink-0" />
            <span className="truncate">{badge.name}</span>
          </span>
        )
      case "head":
        return (
          <span className={cn(base, "border-primary text-primary")} style={style} title={tr("detached")} data-git-badge="head">
            HEAD
          </span>
        )
    }
  }

  function Toolbar() {
    const tr = useT(ctx)
    const [text, setText] = useState(history.search)
    // Поиск после паузы в наборе, чтобы не запускать git на каждую букву.
    useEffect(() => {
      if (text === history.search) return
      const timer = setTimeout(() => history.setSearch(text), 300)
      return () => clearTimeout(timer)
    }, [text])
    return (
      <div className="flex flex-wrap items-center gap-2 py-2">
        <BranchFilter />
        <div className="relative min-w-40 flex-1">
          <SearchIcon className="pointer-events-none absolute top-2 left-2 size-4 text-muted-foreground" />
          <Input
            value={text}
            placeholder={tr("search.placeholder")}
            aria-label={tr("search.placeholder")}
            className="pr-8 pl-8"
            data-git-search
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setText("")
            }}
          />
          {text && (
            <Button variant="ghost" size="icon-xs" className="absolute top-1 right-1" aria-label={tr("search.clear")} onClick={() => setText("")}>
              <XIcon />
            </Button>
          )}
        </div>
      </div>
    )
  }

  /** Колонки из состояния вида (свежие, а не из последней отрисовки: меню выбирают позже). */
  const currentColumns = () => columnsOf(ctx.state.get<unknown>(COLUMNS_KEY, null))
  const saveColumns = (s: ColumnsState) => ctx.state.set(COLUMNS_KEY, s)

  function columnsMenu(e: MouseEvent) {
    e.preventDefault()
    const s = currentColumns()
    ctx.ui.contextMenu(e, [
      { label: t("history.col.message"), checked: true, disabled: true, onSelect: () => {} },
      ...HISTORY_COLUMNS.map((col) => ({
        label: t(`history.col.${col}`),
        checked: !s.hidden.includes(col),
        onSelect: () => saveColumns(toggleHidden(currentColumns(), col)),
      })),
      { type: "separator" },
      { label: t("history.col.autoWidth"), disabled: Object.keys(s.widths).length === 0, onSelect: () => saveColumns(autoAll(currentColumns())) },
    ])
  }

  /**
   * Заголовок колонок: ручка на левой границе колонки меняет ширину (влево: шире), двойной
   * щелчок по ней: автоширина; правый щелчок по заголовку: показать или скрыть колонки.
   */
  function ColumnsHead({
    columns,
    width,
    manual,
    onDrag,
    headRef,
  }: {
    columns: HistoryColumn[]
    width: (col: HistoryColumn) => number
    manual: (col: HistoryColumn) => boolean
    onDrag: (drag: { col: HistoryColumn; width: number } | null) => void
    headRef: React.RefObject<HTMLDivElement | null>
  }) {
    const tr = useT(ctx)
    const [active, setActive] = useState<HistoryColumn | null>(null)
    const startDrag = (col: HistoryColumn, e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      const el = e.currentTarget
      try {
        el.setPointerCapture(e.pointerId)
      } catch {
        // указатель уже отпущен (или событие без настоящего указателя): тянем без захвата
      }
      const start = width(col)
      const x0 = e.clientX
      let last = start
      setActive(col)
      const move = (ev: PointerEvent) => {
        last = dragWidth(start, x0, ev.clientX)
        onDrag({ col, width: last })
      }
      const up = () => {
        el.removeEventListener("pointermove", move)
        el.removeEventListener("pointerup", up)
        el.removeEventListener("pointercancel", up)
        setActive(null)
        if (last !== start) saveColumns(setWidth(currentColumns(), col, last))
        onDrag(null)
      }
      el.addEventListener("pointermove", move)
      el.addEventListener("pointerup", up)
      el.addEventListener("pointercancel", up)
    }
    const onKey = (col: HistoryColumn, e: KeyboardEvent) => {
      const step = e.key === "ArrowLeft" ? 8 : e.key === "ArrowRight" ? -8 : 0
      if (!step) return
      e.preventDefault()
      saveColumns(setWidth(currentColumns(), col, width(col) + step))
    }
    return (
      <div
        ref={headRef}
        className="flex items-center gap-3 border-b pr-2 pl-2 text-xs text-muted-foreground select-none"
        style={{ height: HEAD }}
        data-testid="git-history-head"
        onContextMenu={columnsMenu}
      >
        <span className="min-w-24 flex-1 truncate">{tr("history.col.message")}</span>
        {columns.map((col) => {
          const name = tr(`history.col.${col}`)
          return (
            <span
              key={col}
              className={cn("relative shrink-0", NARROW_HIDE[col])}
              style={{ width: width(col) }}
              data-git-col={col}
              data-manual={manual(col) || undefined}
            >
              <span
                role="separator"
                aria-orientation="vertical"
                aria-label={tr("history.col.resize", { name })}
                title={tr("history.col.resize", { name })}
                tabIndex={0}
                className="group/grip absolute inset-y-0 -left-2.5 flex w-2 cursor-col-resize touch-none justify-center outline-none"
                data-git-col-grip={col}
                data-active={active === col || undefined}
                onPointerDown={(e) => startDrag(col, e)}
                onDoubleClick={() => saveColumns(setWidth(currentColumns(), col, null))}
                onKeyDown={(e) => onKey(col, e)}
              >
                <span className="h-full w-px bg-border group-hover/grip:w-0.5 group-hover/grip:bg-primary group-focus-visible/grip:w-0.5 group-focus-visible/grip:bg-ring group-data-active/grip:w-0.5 group-data-active/grip:bg-primary" />
              </span>
              <span className={cn("block truncate", col === "date" && "text-right")}>{name}</span>
            </span>
          )
        })}
      </div>
    )
  }

  return function HistoryPanel() {
    const tr = useT(ctx)
    useObservable(history)
    useObservable(favorites)
    useObservable(diff)
    const list = useRef<HTMLDivElement>(null)
    const target = diff.target
    // Diff файла выбранного коммита вместо списка (список не размонтируется: прокрутка сохраняется).
    const diffOpen = target?.kind === "commit" && target.path === history.path && target.oid === history.selected
    useEffect(() => {
      if (target?.kind === "commit" && !diffOpen) diff.close()
    }, [target, diffOpen])
    const { commits, layout } = history
    const [start, end] = useVisibleRange(list, commits.length, ROW, OVERSCAN)
    // Клик по ветке слева: прокрутить к выбранному коммиту (строка может быть ещё не отрисована).
    const revealed = history.revealed
    useEffect(() => {
      if (!revealed || !list.current) return
      const i = commits.findIndex((c) => c.oid === history.selected)
      if (i < 0) return
      const top = list.current.getBoundingClientRect().top + i * ROW
      if (top < 0 || top + ROW > window.innerHeight) list.current.scrollIntoView({ block: "start" })
      requestAnimationFrame(() =>
        list.current?.querySelector(`[data-git-commit="${commits[i].oid}"]`)?.scrollIntoView({ block: "nearest" }),
      )
      // eslint-disable-next-line react-hooks/exhaustive-deps -- только по новому `revealed`
    }, [revealed])
    const headOid = repos.current?.tree.info?.head.oid ?? null
    const lanes = useMemo(
      () => Math.min(MAX_LANES, layout ? Math.max(1, ...layout.rows.slice(start, end).map((r) => r.width)) : 0),
      [layout, start, end],
    )
    const formatDate = useFormatDate(ctx)

    // Колонки: ширина вручную или автоподбор по загруженным коммитам (шрифт берём у заголовка).
    const columnsRaw = useSyncExternalStore(ctx.state.subscribe, () => ctx.state.get<unknown>(COLUMNS_KEY, null))
    const columnsState = useMemo(() => columnsOf(columnsRaw), [columnsRaw])
    const [drag, setDrag] = useState<{ col: HistoryColumn; width: number } | null>(null)
    const head = useRef<HTMLDivElement>(null)
    const [font, setFont] = useState<string | null>(null)
    const hasHead = commits.length > 0
    useLayoutEffect(() => {
      if (!head.current) return
      const cs = getComputedStyle(head.current)
      const next = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
      if (next !== font) setFont(next)
    }, [font, hasHead])
    const auto = useMemo(() => {
      if (!font) return { author: FALLBACK_WIDTH, date: FALLBACK_WIDTH, hash: HASH_WIDTH }
      const measure = textMeasure(font)
      return {
        author: autoWidth(
          commits.map((c) => c.author),
          tr("history.col.author"),
          measure,
          AUTHOR_AUTO_MAX,
        ),
        date: autoWidth(
          commits.map((c) => formatDate(c.authorTime * 1000)),
          tr("history.col.date"),
          measure,
        ),
        hash: HASH_WIDTH,
      }
    }, [font, commits, formatDate, tr])
    const colWidth = (col: HistoryColumn) => (drag?.col === col ? drag.width : (columnsState.widths[col] ?? auto[col]))
    const shown = HISTORY_COLUMNS.filter((c) => !columnsState.hidden.includes(c))

    // Дошли до конца загруженного: следующая порция.
    useEffect(() => {
      if (end >= commits.length - 20) void history.loadMore()
    }, [end, commits.length])

    const selectAt = (i: number) => {
      const c = commits[Math.max(0, Math.min(commits.length - 1, i))]
      if (!c) return
      void history.select(c.oid)
      ctx.pages.open(REPO_PAGE) // правая панель «Коммит» появляется только с выбранным коммитом
      requestAnimationFrame(() =>
        list.current?.querySelector(`[data-git-commit="${c.oid}"]`)?.scrollIntoView({ block: "nearest" }),
      )
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const i = commits.findIndex((c) => c.oid === history.selected)
      const page = Math.max(1, Math.floor(window.innerHeight / ROW) - 4)
      const to: Record<string, number> = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: commits.length - 1, PageDown: i + page, PageUp: i - page }
      if (!(e.key in to)) return
      e.preventDefault()
      selectAt(e.key === "ArrowDown" && i === -1 ? 0 : to[e.key])
    }

    return (
      <>
        {diffOpen && <DiffView />}
        <section
          className="@container flex min-w-0 flex-col"
          style={diffOpen ? { display: "none" } : undefined}
          data-testid="git-history"
          data-count={commits.length}
          data-loading={history.loading || undefined}
          data-graph={layout ? "on" : "off"}
        >
          <div className="sticky top-0 z-10 -mx-1 bg-background px-1">
            <Toolbar />
            {hasHead && (
              <ColumnsHead
                columns={shown}
                width={colWidth}
                manual={(col) => columnsState.widths[col] != null}
                onDrag={setDrag}
                headRef={head}
              />
            )}
          </div>
          {history.error && (
            <div className="rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">{history.error}</div>
          )}
          {!history.loading && !history.error && commits.length === 0 && (
            <p className="py-2 text-sm text-muted-foreground" data-testid="git-history-empty">
              {history.searching ? tr("history.notFound") : tr("history.empty")}
            </p>
          )}
          <div
            ref={list}
            tabIndex={0}
            role="listbox"
            aria-label={tr("tab.history")}
            className="relative w-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
            style={{ height: commits.length * ROW }}
            onKeyDown={onKeyDown}
          >
            {commits.slice(start, end).map((c, k) => {
              const i = start + k
              const row = layout?.rows[i]
              const selected = c.oid === history.selected
              return (
                <div
                  key={c.oid}
                  role="option"
                  aria-selected={selected}
                  className={cn(
                    "absolute right-0 left-0 flex cursor-pointer items-center gap-3 rounded-md pr-2 text-sm",
                    selected ? "bg-accent text-accent-foreground" : "hover:bg-muted",
                    !layout && "pl-2",
                  )}
                  style={{ top: i * ROW, height: ROW, scrollMarginTop: 112 + HEAD, scrollMarginBottom: 8 }}
                  data-git-commit={c.oid}
                  onClick={() => selectAt(i)}
                  // Двойной клик: подробности коммита в правой панели (развернуть, если свёрнута).
                  onDoubleClick={() => {
                    selectAt(i)
                    ctx.sidebar.reveal("commit")
                  }}
                  onContextMenu={(e: MouseEvent) => {
                    e.preventDefault()
                    ctx.ui.contextMenu(e, menuFor(c))
                  }}
                >
                  {row && <GraphCell row={row} lanes={lanes} height={ROW} head={c.oid === headOid} />}
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {/* Меток много: они ужимаются (имена с многоточием), тема коммита остаётся видна. */}
                    {history.badges.has(c.oid) && (
                      <span className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden">
                        {history.badges.get(c.oid)!.map((b, n) => (
                          <span key={n} className="contents" onContextMenu={(e: MouseEvent) => badgeMenu(e, b)}>
                            <BadgeView badge={b} index={n} />
                          </span>
                        ))}
                      </span>
                    )}
                    <span className="min-w-24 flex-1 basis-24 truncate" title={c.subject}>
                      {c.subject}
                    </span>
                  </div>
                  {shown.map((col) =>
                    col === "author" ? (
                      <span key={col} className={cn("shrink-0 truncate text-xs text-muted-foreground", NARROW_HIDE.author)} style={{ width: colWidth(col) }} title={c.authorEmail}>
                        {c.author}
                      </span>
                    ) : col === "date" ? (
                      <span key={col} className={cn("shrink-0 truncate text-right text-xs text-muted-foreground tabular-nums", NARROW_HIDE.date)} style={{ width: colWidth(col) }}>
                        {formatDate(c.authorTime * 1000)}
                      </span>
                    ) : (
                      <span key={col} className="shrink-0 truncate font-mono text-xs text-muted-foreground" style={{ width: colWidth(col) }}>
                        {shortOid(c.oid)}
                      </span>
                    ),
                  )}
                </div>
              )
            })}
          </div>
          {history.loading && <p className="py-2 text-sm text-muted-foreground">{tr("loading")}</p>}
        </section>
      </>
    )
  }
}
