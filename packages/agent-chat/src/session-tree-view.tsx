import { createElement, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { sidebarPx, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import {
  ArrowDownIcon,
  ArrowDownUpIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  ArchiveIcon,
  ClockIcon,
  CopyIcon,
  EyeOffIcon,
  FolderGit2Icon,
  GitBranchIcon,
  RadioTowerIcon,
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
import { branchStems, type BranchStem } from "./hermes/branches.ts"
import { projectIcon } from "./hermes/project-look.tsx"
import { dndHandlers, dropLook, projectMenu, useGroupDnd, type GroupDnd, type GroupPlace, type ProjectMenuOps } from "./hermes/project-menu.ts"
import type { Lane } from "./hermes/projects-model.ts"
import { sourceLabel, toggleSource } from "./hermes/sources.ts"
import type { SessionStatus } from "./session-status.ts"
import {
  folderGroups,
  folderName,
  GROUP_SORTS,
  laneParts,
  loudest,
  moveGroup,
  movableGroups,
  shiftGroup,
  previewLimit,
  previewSessions,
  SESSIONS_SHOWN,
  type TreeGroup,
  type TreeGrouping,
  type TreeProject,
  type TreeSession,
  type TreeSettings,
} from "./session-tree.ts"
import { Input } from "./ui/input.tsx"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
const activeRow = "bg-sidebar-accent font-medium text-sidebar-accent-foreground"

/**
 * Проекты (у Hermes; данные хранит Hermes): меню правки, имя прямо в строке, новый проект. Сдвиг,
 * «Скрыть» (настройки плагина) и «Новая сессия» дерево делает само.
 */
export interface SessionTreeProjects {
  ops: (p: TreeProject) => Omit<ProjectMenuOps, "shift" | "hide" | "newSession" | "startRename">
  /** Проект в режиме переименования (`TreeProject.key`). */
  renaming: string | null
  startRename: (key: string | null) => void
  rename: (key: string, name: string) => void
  /** «Новый проект из папки»; нет: кнопки нет. */
  create?: () => void
}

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
  /** Своя причина точки состояния (подсказка вместо общей «ждёт ответа»); нет: общая. */
  statusHint?: (s: S) => string | null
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
  /** Спокойный вид: названия неактивных прочитанных сессий приглушены, на виду точки состояния. */
  quiet?: boolean
  /** Проекты, источники и полосы worktree (у Hermes); без них: группы по папкам. */
  grouping?: TreeGrouping
  /** Все известные внешние источники (и скрытые): фильтр «Вида» → «Источники». */
  sources?: string[]
  projects?: SessionTreeProjects
  /**
   * Часть секции: `header`: только поиск и «Вид», `tree`: только группы и сессии (телефон: одна
   * шапка над деревьями нескольких хостов); нет: обе.
   */
  part?: "header" | "tree"
}

/**
 * Секция «Сессии» (как в плагине hermes): поиск и «Вид» сверху, группы по папкам со сворачиванием
 * и «Показать ещё», в строке крутилка хода или точка «ждёт ответа»/«новый ответ», закрепление.
 */
export function SessionTree<S extends TreeSession>(p: SessionTreeProps<S>) {
  const { ctx, testPrefix, view, actions } = p
  const t = useT(ctx)
  const searching = !!p.query.trim()
  // Порядок групп и скрытые проекты: настройки плагина («Вид», меню группы).
  const grouping: TreeGrouping = { projects: [], splitSources: false, byLane: false, ...p.grouping, sort: view.sort(), order: view.order(), hidden: view.hiddenProjects() }
  const groups = folderGroups(p.sessions, p.query, grouping)
  // Переставляемые группы по порядку: от них «Выше»/«Ниже» и перетаскивание (при поиске нельзя: видна часть).
  const shown = movableGroups(groups)
  const dnd = useGroupDnd((id, target, after) => view.reorder(moveGroup(view.order(), shown, id, target, after)))
  const shift = (key: string, delta: -1 | 1) => view.reorder(shiftGroup(view.order(), shown, key, delta))
  const hiddenProjects = (p.grouping?.projects ?? []).filter((x) => view.hiddenProjects().includes(x.key))
  const collapsed = new Set(view.collapsed())
  const expanded = new Set(view.expanded())
  const mode = view.shown()
  const showAll = searching || mode === "all"
  const hiddenSources = view.hiddenSources()
  const sources = p.sources ?? []
  const lanes = p.grouping?.projects.some((x) => x.lanes.length > 1)
  const viewMenu = (e: MouseEvent) =>
    ctx.ui.contextMenu(e, [
      ...(p.viewItems?.length ? [...p.viewItems, { type: "separator" } as MenuItem] : []),
      ...(sources.length
        ? ([
            {
              label: t("tree.view.sources"),
              icon: RadioTowerIcon,
              items: [
                ...sources.map((src) => ({ label: sourceLabel(src), checked: !hiddenSources.includes(src), onSelect: () => view.setHiddenSources(toggleSource(hiddenSources, src)) })),
                { type: "separator" },
                { label: t("tree.view.sources.all"), icon: EyeIcon, disabled: hiddenSources.length === 0, onSelect: () => view.setHiddenSources([]) },
              ],
            },
            { label: t("tree.view.splitSources"), checked: view.splitSources(), onSelect: () => view.setSplitSources(!view.splitSources()) },
          ] as MenuItem[])
        : []),
      ...(lanes ? [{ label: t("tree.view.byWorktree"), checked: view.byLane(), onSelect: () => view.setByLane(!view.byLane()) }] : []),
      {
        label: t("tree.view.sessions"),
        icon: EyeIcon,
        items: SESSIONS_SHOWN.map((m) => ({ label: t(`tree.view.sessions.${m}`), checked: mode === m, onSelect: () => view.setShown(m) })),
      },
      {
        label: t("tree.view.sort"),
        icon: ArrowDownUpIcon,
        items: GROUP_SORTS.map((sort) => ({ label: t(`view.sort.${sort}`), checked: view.sort() === sort, onSelect: () => view.setSort(sort, shown) })),
      },
      ...(p.projects
        ? ([
            { type: "separator" },
            {
              label: t("project.hidden"),
              icon: EyeOffIcon,
              items: [
                ...hiddenProjects.map((x) => ({ label: x.name, icon: projectIcon(x.icon) ?? FolderIcon, onSelect: () => view.setProjectHidden(x.key, false) })),
                ...(hiddenProjects.length > 1
                  ? ([{ type: "separator" }, { label: t("project.unhideAll"), icon: EyeIcon, onSelect: () => hiddenProjects.forEach((x) => view.setProjectHidden(x.key, false)) }] as MenuItem[])
                  : []),
              ],
            },
          ] as MenuItem[])
        : []),
    ])
  const header = (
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
        {p.projects?.create && (
          <Tip content={t("project.create")}>
            <button
              type="button"
              className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              aria-label={t("project.create")}
              data-testid={`${testPrefix}-project-create`}
              onClick={p.projects.create}
            >
              <FolderPlusIcon className="size-4" />
            </button>
          </Tip>
        )}
      </div>
  )
  if (p.part === "header") return header
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid={`${testPrefix}-sessions`}>
      {/* Шапка прилипает к верху панели: прокручиваются только группы и сессии. */}
      {p.part !== "tree" && header}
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
            const sticky = (s: S) => s.id === p.active || p.isOpen(s.id) || p.statusOf(s) !== "idle"
            // С полосами worktree свой свёрнутый список и своё «Показать ещё» у каждой полосы.
            const parts = laneParts(g, p.grouping, sticky, previewLimit(mode), (key) => showAll || expanded.has(key))
            const preview = previewSessions(g.sessions, sticky, previewLimit(mode))
            const rows = full ? g.sessions : preview.shown
            const hiddenStatus = open ? "idle" : loudest(g.sessions.map((s) => p.statusOf(s)))
            const parents = new Map(p.sessions.flatMap((s) => (s.parent ? [[s.id, s.parent] as [string, string]] : [])))
            const more = (key: string, hidden: number, isFull: boolean, deep: boolean) =>
              !showAll &&
              hidden > 0 && (
                <li>
                  <button type="button" className={cn(row, deep ? "pl-10" : "pl-6", "text-xs text-muted-foreground")} data-tree-more={key} onClick={() => view.setExpanded(key, !isFull)}>
                    {isFull ? t("tree.showLess") : t("tree.showMore", { count: hidden })}
                  </button>
                </li>
              )
            const item = (s: S, stem: BranchStem | null, deep: boolean) => (
              <li key={s.id}>
                {p.renaming === s.id ? (
                  <InlineRename ctx={ctx} initial={s.title} className={deep ? "pl-10" : "pl-6"} attr={{ "data-tree-rename": s.id }} onDone={(v) => actions.rename(s.id, v)} />
                ) : (
                  <SessionItem ctx={ctx} s={s} active={s.id === p.active} status={p.statusOf(s)} hint={p.statusHint?.(s) ?? null} actions={actions} badge={p.rowBadge?.(s)} quiet={p.quiet} stem={stem} deep={deep} />
                )}
              </li>
            )
            const list = (list: S[], deep: boolean) => {
              const stems = branchStems(list, parents)
              return list.map((s) => item(s, stems.get(s.id) ?? null, deep))
            }
            const place = !searching && !g.source ? { index: shown.indexOf(g.key), shown } : null
            const project = g.project
            const projects = p.projects
            const menu =
              project?.hermes && projects
                ? projectMenu(t, project.hermes, place, {
                    ...projects.ops(project),
                    newSession: () => actions.newIn(g.cwd),
                    startRename: () => projects.startRename(project.key),
                    shift: (delta) => shift(g.key, delta),
                    hide: () => view.setProjectHidden(project.key, true),
                  })
                : null
            return (
              <li key={g.key}>
                {project && projects?.renaming === project.key ? (
                  <InlineRename
                    ctx={ctx}
                    initial={project.name}
                    attr={{ "data-tree-project-rename": project.key }}
                    onDone={(v) => (v == null ? projects.startRename(null) : projects.rename(project.key, v))}
                  />
                ) : (
                  <GroupHeader
                    ctx={ctx}
                    group={g}
                    count={g.sessions.length}
                    open={open}
                    hiddenStatus={hiddenStatus}
                    place={place}
                    dnd={dnd}
                    menu={menu}
                    onShift={(delta) => shift(g.key, delta)}
                    onRename={menu && project ? () => projects?.startRename(project.key) : undefined}
                    onToggle={() => view.toggle(g.key)}
                    onNew={() => actions.newIn(g.cwd)}
                    onHide={() => (g.archive ? view.setShowArchive(false) : g.source && view.setHiddenSources(toggleSource(hiddenSources, g.source)))}
                  />
                )}
                {open && (
                  <ul className="flex flex-col gap-0.5">
                    {parts
                      ? parts.map((part) => {
                          const laneOpen = !part.lane || searching || !collapsed.has(part.key)
                          const laneHidden = laneOpen ? "idle" : loudest(part.sessions.map((s) => p.statusOf(s)), true)
                          return (
                            <li key={part.lane?.id ?? ""}>
                              {part.lane && (
                                <LaneHeader
                                  ctx={ctx}
                                  lane={part.lane}
                                  laneKey={part.key}
                                  count={part.sessions.length}
                                  open={laneOpen}
                                  hiddenStatus={laneHidden}
                                  onToggle={() => view.toggle(part.key)}
                                  onNew={() => actions.newIn(part.lane!.path)}
                                  onOpenFolder={g.project ? p.projects?.ops(g.project).openFolder : undefined}
                                />
                              )}
                              {laneOpen && (
                                <ul className="flex flex-col gap-0.5">
                                  {list(part.rows, !!part.lane)}
                                  {more(part.key, part.hidden, expanded.has(part.key), !!part.lane)}
                                </ul>
                              )}
                            </li>
                          )
                        })
                      : list(rows, false)}
                    {!parts && more(g.key, preview.hidden, full, false)}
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

/** Точка состояния: «ждёт ответа» и «новый ответ» (работу показывает крутилка), фон: полое кольцо. `hint`: своя причина в подсказке. */
function StatusDot({ ctx, status, attr, hint }: { ctx: PluginContext; status: SessionStatus; attr?: Record<string, string>; hint?: string | null }) {
  const t = useT(ctx)
  if (status !== "waiting" && status !== "unread" && status !== "background") return null
  const label = hint || (status === "waiting" ? t("tree.dot.waiting") : status === "unread" ? t("tree.dot.unread") : t("tree.dot.background"))
  const look = status === "waiting" ? "hm-dot-waiting" : status === "unread" ? "hm-dot-unread" : "border-[1.5px] border-current text-muted-foreground"
  const dot = <span role="img" aria-label={label} className={cn("size-2 shrink-0 rounded-full", look)} data-tree-dot-hint={hint ? "" : undefined} {...attr} />
  return hint ? <Tip content={hint}>{dot}</Tip> : dot
}

function SessionItem<S extends TreeSession>({
  ctx,
  s,
  active,
  status,
  hint = null,
  actions,
  badge,
  quiet = false,
  stem = null,
  deep = false,
}: {
  ctx: PluginContext
  s: S
  active: boolean
  status: SessionStatus
  /** Своя причина точки «ждёт» (подсказка). */
  hint?: string | null
  actions: SessionTreeActions
  badge?: ReactNode
  quiet?: boolean
  /** Отметка ветки под родителем. */
  stem?: BranchStem | null
  /** Внутри полосы worktree: отступ глубже. */
  deep?: boolean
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
      className={cn(row, deep ? "pl-10" : "pl-6", active && activeRow)}
      data-tree-session={s.id}
      data-active={active || undefined}
      data-status={status}
      data-tree-branch={stem ? `${stem.depth}:${stem.last ? "last" : "mid"}` : undefined}
      onClick={() => actions.open(s.id)}
      onAuxClick={(e) => {
        if (e.button === 1) actions.open(s.id, "new")
      }}
      onDoubleClick={() => actions.startRename(s.id)}
      onKeyDown={onKey}
      onContextMenu={(e) => ctx.ui.contextMenu(e, menu(e))}
    >
      {stem && (
        <span
          aria-hidden
          className="-mr-1 shrink-0 font-mono text-[calc(var(--spacing)*2.75)] leading-none text-muted-foreground"
          style={{ marginLeft: sidebarPx((Math.min(stem.depth, 4) - 1) * 12) }}
        >
          {stem.last ? "└─" : "├─"}
        </span>
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          status === "unread" ? "font-medium text-sidebar-accent-foreground" : quiet && !active && "text-muted-foreground",
        )}
      >{s.title || t("tree.untitled")}</span>
      {/*
        Состояние сразу за названием, в месте постоянной ширины (пустом без состояния): ход идёт, то крутилка,
        иначе точка (ждёт, новый ответ). Значок агента и название не сдвигаются при смене состояния.
      */}
      <span className="grid size-3.5 shrink-0 place-items-center" data-tree-status-slot="">
        {status === "working" ? <Spinner role="img" aria-label={t("tree.dot.running")} className="size-3.5 text-muted-foreground" data-tree-spinner="" /> : <StatusDot ctx={ctx} status={status} hint={hint} />}
      </span>
      {badge}
      {s.pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" data-tree-pin="" />}
    </button>
  )
}

/** Значок группы: проект (значок и цвет из Hermes), источник (часы у Cron), папка. */
function GroupIcon<S extends TreeSession>({ group }: { group: TreeGroup<S> }) {
  if (group.archive) return <ArchiveIcon className="size-3.5 shrink-0" />
  if (group.source) {
    const Icon = group.source === "cron" ? ClockIcon : RadioTowerIcon
    return <Icon className="size-3.5 shrink-0" />
  }
  // Значок из таблицы значков Hermes (не новый компонент на каждый показ).
  const icon = ((group.project && projectIcon(group.project.icon)) || FolderIcon) as unknown as ComponentType<Record<string, unknown>>
  return createElement(icon, {
    className: "size-3.5 shrink-0",
    style: group.project?.color ? { color: group.project.color } : undefined,
    "data-tree-project-icon": group.project ? (group.project.icon ?? "folder") : undefined,
  })
}

/**
 * Заголовок группы: свернуть/развернуть, «+»: новая сессия в папке группы. Меню: у проекта Hermes
 * правка проекта, у папки новая сессия, путь и «Выше»/«Ниже»; источник: «Скрыть». Группы, кроме
 * источников, переставляются перетаскиванием (линия вставки по половине строки).
 */
function GroupHeader<S extends TreeSession>({
  ctx,
  group,
  count,
  open,
  hiddenStatus,
  place,
  dnd,
  menu,
  onShift,
  onRename,
  onToggle,
  onNew,
  onHide,
}: {
  ctx: PluginContext
  group: TreeGroup<S>
  count: number
  open: boolean
  hiddenStatus: SessionStatus
  /** Место среди переставляемых; `null`: нельзя (поиск, источник). */
  place: GroupPlace | null
  dnd: GroupDnd
  /** Меню проекта (готовое); нет: меню папки. */
  menu: MenuItem[] | null
  onShift: (delta: -1 | 1) => void
  /** F2: переименовать проект. */
  onRename?: () => void
  onToggle: () => void
  onNew: () => void
  /** Скрыть источник группы (фильтр «Вида»). */
  onHide: () => void
}) {
  const t = useT(ctx)
  const cwd = group.cwd
  const label = group.archive ? t("tree.archive") : (group.project?.name ?? (group.source ? sourceLabel(group.source) : folderName(cwd) || t("tree.noFolder")))
  const id = group.source || group.archive ? null : group.key
  const look = dropLook(dnd, id)
  const drag = dndHandlers(dnd, id, !!place, label)
  return (
    <div
      className={cn("group/project relative", look.className)}
      data-tree-group={group.key}
      data-cwd={cwd || undefined}
      data-tree-project={group.project?.key}
      data-tree-source={group.source}
      data-drop={look.drop}
      {...drag.wrapper}
    >
      <button
        type="button"
        className={cn(row, cwd && "pr-7", "text-xs font-medium text-muted-foreground")}
        aria-expanded={open}
        {...drag.source}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (onRename && e.key === "F2") {
            e.preventDefault()
            onRename()
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (group.archive) return ctx.ui.contextMenu(e, [{ label: t("tree.hideArchive"), icon: EyeOffIcon, onSelect: onHide }])
          if (group.source) return ctx.ui.contextMenu(e, [{ label: t("tree.hideSource", { source: label }), icon: EyeOffIcon, onSelect: onHide }])
          if (menu) return ctx.ui.contextMenu(e, menu)
          if (!cwd) return
          ctx.ui.contextMenu(e, [
            { label: t("tree.newInFolder"), icon: PlusIcon, onSelect: onNew },
            { label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, cwd, "pathCopied") },
            { label: t("project.moveUp"), icon: ArrowUpIcon, disabled: !place || place.index === 0, onSelect: () => onShift(-1) },
            { label: t("project.moveDown"), icon: ArrowDownIcon, disabled: !place || place.index === place.shown.length - 1, onSelect: () => onShift(1) },
          ])
        }}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <GroupIcon group={group} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <StatusDot ctx={ctx} status={hiddenStatus} attr={{ "data-tree-group-status": hiddenStatus }} />
        <span className="shrink-0 tabular-nums opacity-70">{count}</span>
      </button>
      {cwd && (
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
      )}
    </div>
  )
}

/** Заголовок полосы проекта (основной каталог или worktree): свернуть, «+»: новая сессия в её папке. */
function LaneHeader({
  ctx,
  lane,
  laneKey,
  count,
  open,
  hiddenStatus,
  onToggle,
  onNew,
  onOpenFolder,
}: {
  ctx: PluginContext
  lane: Lane
  laneKey: string
  count: number
  open: boolean
  hiddenStatus: SessionStatus
  onToggle: () => void
  onNew: () => void
  onOpenFolder?: (path: string) => void
}) {
  const t = useT(ctx)
  const Icon = lane.main ? GitBranchIcon : FolderGit2Icon
  return (
    <div className="group/lane relative" data-tree-lane={lane.path} data-tree-group={laneKey}>
      <button
        type="button"
        className={cn(row, "pr-7 pl-6 text-xs text-muted-foreground")}
        aria-expanded={open}
        onClick={onToggle}
        onContextMenu={(e) => {
          e.preventDefault()
          ctx.ui.contextMenu(e, [
            { label: t("tree.newInFolder"), icon: PlusIcon, onSelect: onNew },
            ...(onOpenFolder ? [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => onOpenFolder(lane.path) }] : []),
            { label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, lane.path, "pathCopied") },
          ])
        }}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{lane.label}</span>
        {hiddenStatus === "working" ? (
          <Spinner role="img" aria-label={t("tree.dot.running")} className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <StatusDot ctx={ctx} status={hiddenStatus} attr={{ "data-tree-group-status": hiddenStatus }} />
        )}
        {count > 0 && <span className="shrink-0 tabular-nums opacity-70">{count}</span>}
      </button>
      <Tip content={t("tree.newInFolder")}>
        <button
          type="button"
          className="absolute top-1/2 right-1 hidden -translate-y-1/2 rounded p-0.5 text-muted-foreground group-hover/lane:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
          aria-label={t("tree.newInFolder")}
          data-tree-group-new={lane.path}
          onClick={onNew}
        >
          <PlusIcon className="size-3.5" />
        </button>
      </Tip>
    </div>
  )
}
