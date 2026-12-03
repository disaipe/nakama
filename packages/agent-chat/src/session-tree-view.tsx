import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import {
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  FolderIcon,
  ListFilterIcon,
  MailCheckIcon,
  MailIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SquareArrowOutUpRightIcon,
  Trash2Icon,
} from "lucide-react"

import { copyText } from "./clipboard.ts"
import type { SessionStatus } from "./session-status.ts"
import { folderGroups, folderName, loudest, previewLimit, previewSessions, SESSIONS_SHOWN, type TreeSession, type TreeSettings } from "./session-tree.ts"
import { Input } from "./ui/input.tsx"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
const activeRow = "bg-sidebar-accent font-medium text-sidebar-accent-foreground"

/** Что дерево умеет делать с сессией: даёт плагин (хранилище агента). */
export interface SessionTreeActions {
  /** Открыть вкладкой; `"new"`: всегда новая вкладка (меню, средняя кнопка). */
  open(id: string, how?: "new"): void
  startRename(id: string): void
  /** Конец переименования: новое имя или `null` (Esc). */
  rename(id: string, title: string | null): void
  setPinned(id: string, pinned: boolean): void
  setUnread(id: string, unread: boolean): void
  /** Удалить (плагин спрашивает подтверждение); без метода: пункта нет. */
  remove?: (id: string) => void
  /** Новая сессия в папке группы. */
  newIn(cwd: string): void
  /** Свои пункты меню строки (после общих, перед «Удалить»). */
  extraMenu?: (id: string) => MenuItem[]
}

export interface SessionTreeProps<S extends TreeSession> {
  ctx: PluginContext
  /** Начало `data-testid` и `data-*` (как у ленты и поля ввода). */
  testPrefix: string
  sessions: readonly S[]
  /** Сессия активной вкладки. */
  active: string | null
  /** Строка в режиме переименования. */
  renaming: string | null
  statusOf: (s: S) => SessionStatus
  /** Открыта во вкладке: в свёрнутой группе видна всегда. */
  isOpen: (id: string) => boolean
  query: string
  onQuery: (query: string) => void
  view: TreeSettings
  actions: SessionTreeActions
  /** Над деревом и вместо него, когда сессий нет: загрузка, ошибка, «агент не запущен». */
  notice?: ReactNode
  /** Сессий нет совсем (без поиска). */
  emptyText: string
  /** Свои пункты «Вида» (фильтр по агентам и т. п.): перед общими, через разделитель. */
  viewItems?: MenuItem[]
  /** Что-то скрыто фильтром «Вида»: кнопка подсвечена (как у hermes). */
  filtered?: boolean
  /** Значок в строке сессии (агент): справа, перед точкой состояния. */
  rowBadge?: (s: S) => ReactNode
}

/**
 * Секция «Сессии» (как в плагине hermes): поиск и «Вид» сверху, группы по папкам со сворачиванием
 * и «Показать ещё», в строке крутилка хода или точка «ждёт ответа»/«новый ответ», закрепление.
 */
export function SessionTree<S extends TreeSession>(p: SessionTreeProps<S>) {
  const { ctx, testPrefix, view, actions } = p
  const t = useT(ctx)
  const searching = !!p.query.trim()
  const groups = folderGroups(p.sessions, p.query)
  const collapsed = new Set(view.collapsed())
  const expanded = new Set(view.expanded())
  const mode = view.shown()
  const showAll = searching || mode === "all"
  const viewMenu = (e: MouseEvent) =>
    ctx.ui.contextMenu(e, [
      ...(p.viewItems?.length ? [...p.viewItems, { type: "separator" } as MenuItem] : []),
      {
        label: t("tree.view.sessions"),
        icon: EyeIcon,
        items: SESSIONS_SHOWN.map((m) => ({ label: t(`tree.view.sessions.${m}`), checked: mode === m, onSelect: () => view.setShown(m) })),
      },
    ])
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid={`${testPrefix}-sessions`}>
      {/* Шапка прилипает к верху панели: прокручиваются только группы и сессии. */}
      <div className="sticky top-0 z-10 -mx-1 flex items-center gap-1 bg-sidebar px-1 pb-0.5" data-testid={`${testPrefix}-sessions-header`}>
        <Input value={p.query} placeholder={t("tree.search")} aria-label={t("tree.search")} data-testid={`${testPrefix}-search`} onChange={(e) => p.onQuery(e.target.value)} className="h-7 text-xs" />
        <Tip content={t("tree.view")}>
          <button
            type="button"
            className={cn("shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground", p.filtered && "bg-sidebar-accent text-foreground")}
            data-filtered={p.filtered || undefined}
            aria-label={t("tree.view")}
            aria-haspopup="menu"
            data-testid={`${testPrefix}-view`}
            onClick={viewMenu}
          >
            <ListFilterIcon className="size-4" />
          </button>
        </Tip>
      </div>
      {p.notice}
      {groups.length === 0 && !p.notice && (
        <p className="px-2 py-1 text-xs text-muted-foreground" data-tree-empty="">
          {searching ? t("tree.notFound") : p.emptyText}
        </p>
      )}
      {groups.length > 0 && (
        <ul className="flex flex-col gap-0.5" data-testid={`${testPrefix}-tree`}>
          {groups.map((g) => {
            // Поиск раскрывает все группы с найденным.
            const open = searching || !collapsed.has(g.key)
            const full = showAll || expanded.has(g.key)
            // Свёрнутая группа: последние сессии, а закреплённые, работающие, открытые, ждущие ответа и с новым ответом всегда.
            const preview = previewSessions(g.sessions, (s) => s.id === p.active || p.isOpen(s.id) || p.statusOf(s) !== "idle", previewLimit(mode))
            const rows = full ? g.sessions : preview.shown
            const hiddenStatus = open ? "idle" : loudest(g.sessions.map((s) => p.statusOf(s)))
            return (
              <li key={g.key}>
                <GroupHeader ctx={ctx} cwd={g.cwd} groupKey={g.key} count={g.sessions.length} open={open} hiddenStatus={hiddenStatus} onToggle={() => view.toggle(g.key)} onNew={() => actions.newIn(g.cwd)} />
                {open && (
                  <ul className="flex flex-col gap-0.5">
                    {rows.map((s) => (
                      <li key={s.id}>
                        {p.renaming === s.id ? (
                          <InlineRename ctx={ctx} initial={s.title} className="pl-6" attr={{ "data-tree-rename": s.id }} onDone={(v) => actions.rename(s.id, v)} />
                        ) : (
                          <SessionItem ctx={ctx} s={s} active={s.id === p.active} status={p.statusOf(s)} actions={actions} badge={p.rowBadge?.(s)} />
                        )}
                      </li>
                    ))}
                    {!showAll && preview.hidden > 0 && (
                      <li>
                        <button type="button" className={cn(row, "pl-6 text-xs text-muted-foreground")} data-tree-more={g.key} onClick={() => view.setExpanded(g.key, !full)}>
                          {full ? t("tree.showLess") : t("tree.showMore", { count: preview.hidden })}
                        </button>
                      </li>
                    )}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** Поле переименования прямо в строке: Enter: сохранить, Esc: отменить, уход фокуса: сохранить. */
function InlineRename({ ctx, initial, className, attr, onDone }: { ctx: PluginContext; initial: string; className?: string; attr: Record<string, string>; onDone: (value: string | null) => void }) {
  const t = useT(ctx)
  const [value, setValue] = useState(initial)
  const input = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  const finish = (save: boolean) => {
    if (done.current) return
    done.current = true
    onDone(save ? value : null)
  }
  return (
    <div className={cn(row, "hover:bg-transparent", className)} {...attr}>
      <input
        ref={input}
        value={value}
        maxLength={200}
        aria-label={t("tree.rename")}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === "Enter") {
            e.preventDefault()
            finish(true)
          } else if (e.key === "Escape") {
            e.preventDefault()
            finish(false)
          }
        }}
        onBlur={() => finish(true)}
        className="h-6 min-w-0 flex-1 rounded-sm border border-sidebar-ring bg-background px-1.5 text-sm text-foreground outline-none"
      />
    </div>
  )
}

/** Точка состояния: «ждёт ответа» и «новый ответ» (работу показывает крутилка), фон: полое кольцо. */
function StatusDot({ ctx, status, attr }: { ctx: PluginContext; status: SessionStatus; attr?: Record<string, string> }) {
  const t = useT(ctx)
  if (status !== "waiting" && status !== "unread" && status !== "background") return null
  const label = status === "waiting" ? t("tree.dot.waiting") : status === "unread" ? t("tree.dot.unread") : t("tree.dot.background")
  const look = status === "waiting" ? "hm-dot-waiting" : status === "unread" ? "hm-dot-unread" : "border-[1.5px] border-current text-muted-foreground"
  return <span role="img" aria-label={label} className={cn("size-2 shrink-0 rounded-full", look)} {...attr} />
}

function SessionItem<S extends TreeSession>({
  ctx,
  s,
  active,
  status,
  actions,
  badge,
}: {
  ctx: PluginContext
  s: S
  active: boolean
  status: SessionStatus
  actions: SessionTreeActions
  badge?: ReactNode
}) {
  const t = useT(ctx)
  const menu = (e: MouseEvent): MenuItem[] => {
    e.preventDefault()
    const extra = actions.extraMenu?.(s.id) ?? []
    return [
      { label: t("tree.openNewTab"), icon: SquareArrowOutUpRightIcon, onSelect: () => actions.open(s.id, "new") },
      { label: t("tree.rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => actions.startRename(s.id) },
      s.pinned
        ? { label: t("tree.unpin"), icon: PinOffIcon, onSelect: () => actions.setPinned(s.id, false) }
        : { label: t("tree.pin"), icon: PinIcon, onSelect: () => actions.setPinned(s.id, true) },
      status === "unread"
        ? { label: t("tree.markRead"), icon: MailCheckIcon, onSelect: () => actions.setUnread(s.id, false) }
        : { label: t("tree.markUnread"), icon: MailIcon, onSelect: () => actions.setUnread(s.id, true) },
      ...extra,
      ...(actions.remove ? ([{ type: "separator" }, { label: t("tree.delete"), icon: Trash2Icon, danger: true, shortcut: "Del", onSelect: () => actions.remove!(s.id) }] as MenuItem[]) : []),
    ]
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "F2") {
      e.preventDefault()
      actions.startRename(s.id)
    } else if (e.key === "Delete" && actions.remove) {
      e.preventDefault()
      actions.remove(s.id)
    }
  }
  return (
    <button
      type="button"
      className={cn(row, "pl-6", active && activeRow)}
      data-tree-session={s.id}
      data-active={active || undefined}
      data-status={status}
      onClick={() => actions.open(s.id)}
      onAuxClick={(e) => {
        if (e.button === 1) actions.open(s.id, "new")
      }}
      onDoubleClick={() => actions.startRename(s.id)}
      onKeyDown={onKey}
      onContextMenu={(e) => ctx.ui.contextMenu(e, menu(e))}
    >
      <span className={cn("min-w-0 flex-1 truncate", status === "unread" && "font-medium text-sidebar-accent-foreground")}>{s.title || t("tree.untitled")}</span>
      {badge}
      {/* Справа, на месте точки состояния: ход идёт, то крутилка, иначе точка (ждёт, новый ответ). */}
      {status === "working" ? <Spinner role="img" aria-label={t("tree.dot.running")} className="size-3.5 shrink-0 text-muted-foreground" data-tree-spinner="" /> : <StatusDot ctx={ctx} status={status} />}
      {s.pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" data-tree-pin="" />}
    </button>
  )
}

/** Заголовок группы-папки: свернуть/развернуть, «+»: новая сессия в папке, меню: копировать путь. */
function GroupHeader({
  ctx,
  cwd,
  groupKey,
  count,
  open,
  hiddenStatus,
  onToggle,
  onNew,
}: {
  ctx: PluginContext
  cwd: string
  groupKey: string
  count: number
  open: boolean
  hiddenStatus: SessionStatus
  onToggle: () => void
  onNew: () => void
}) {
  const t = useT(ctx)
  return (
    <div className="group/project relative" data-tree-group={groupKey} data-cwd={cwd}>
      <button
        type="button"
        className={cn(row, "pr-7 text-xs font-medium text-muted-foreground")}
        aria-expanded={open}
        onClick={onToggle}
        onContextMenu={(e) => {
          e.preventDefault()
          ctx.ui.contextMenu(e, [
            { label: t("tree.newInFolder"), icon: PlusIcon, onSelect: onNew },
            { label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, cwd, "pathCopied") },
          ])
        }}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <FolderIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{folderName(cwd)}</span>
        <StatusDot ctx={ctx} status={hiddenStatus} attr={{ "data-tree-group-status": hiddenStatus }} />
        <span className="shrink-0 tabular-nums opacity-70">{count}</span>
      </button>
      <Tip content={t("tree.newInFolder")}>
        <button
          type="button"
          className="absolute top-1/2 right-1 hidden -translate-y-1/2 rounded p-0.5 text-muted-foreground group-hover/project:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
          aria-label={t("tree.newInFolder")}
          data-tree-group-new={cwd}
          onClick={onNew}
        >
          <PlusIcon className="size-3.5" />
        </button>
      </Tip>
    </div>
  )
}
