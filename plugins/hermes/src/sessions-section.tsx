import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { sidebarPx, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  ArchiveIcon,
  ArrowDownIcon,
  MailCheckIcon,
  MailIcon,
  ArrowDownUpIcon,
  EyeIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  ClockIcon,
  CopyIcon,
  EyeOffIcon,
  FolderIcon,
  FolderInputIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  CircleSlashIcon,
  PaletteIcon,
  FolderGit2Icon,
  GitBranchIcon,
  HomeIcon,
  ListFilterIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RadioTowerIcon,
  ServerIcon,
  SquareArrowOutUpRightIcon,
  StarIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react"

import { Input } from "@nakama/agent-chat/ui/input.tsx"
import type { Agent, SessionRow } from "./agent.ts"
import { branchStems, nestBranches, type BranchStem } from "./branches.ts"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import type { LiveWork, SessionStatus } from "./status.ts"
import type { Profiles } from "./profiles.ts"
import {
  groupKey,
  groupSessions,
  moveProject,
  previewLimit,
  previewSessions,
  PROJECT_SORTS,
  SESSIONS_SHOWN,
  shiftProject,
  splitByLane,
  type Lane,
  type Project,
} from "./projects-model.ts"
import { colorSwatch, PROJECT_COLORS, PROJECT_ICONS, projectIcon } from "@nakama/agent-chat/hermes/project-look.tsx"
import { HERMES_SOURCE, knownSources, sourceKey, sourceLabel, toggleSource, visibleSessions } from "./sources.ts"
import { Spinner, Tip } from "@nakama/plugin-api/ui"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
const activeRow = "bg-sidebar-accent font-medium text-sidebar-accent-foreground"

/** Перетаскивание заголовка проекта: что тянут и куда упадёт (перед/после проекта). */
interface ProjectDnd {
  dragging: string | null
  drop: { id: string; after: boolean } | null
  start: (id: string) => void
  over: (id: string, after: boolean) => void
  end: () => void
  /** Отпустили над проектом: новый ручной порядок. */
  finish: (target: string, after: boolean) => void
}

/** Место проекта в видимом списке для «Выше»/«Ниже»; `null`: переставлять нельзя (поиск, «Без проекта»). */
interface ProjectPlace {
  index: number
  shown: string[]
}

/** Секция «Сессии»: дерево проектов Hermes (по последней активности), внутри закреплённые сверху. */
export function createSessionsSection(ctx: PluginContext, profiles: Profiles) {
  /** Поле переименования прямо в строке: Enter: сохранить, Esc: отменить, уход фокуса: сохранить. */
  function InlineRename({
    initial,
    icon,
    className,
    attr,
    onDone,
  }: {
    initial: string
    icon?: ReactNode
    className?: string
    attr: Record<string, string>
    onDone: (value: string | null) => void
  }) {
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
        {icon}
        <input
          ref={input}
          value={value}
          maxLength={200}
          aria-label={t("rename")}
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

  /** Подпись состояния строки: крутилка (ход идёт) или точка; `null`: состояния нет. */
  function statusLabel(t: ReturnType<typeof useT>, status: SessionStatus, work?: LiveWork): string | null {
    if (status === "working") return t("dot.running")
    if (status !== "waiting" && status !== "unread" && status !== "background") return null
    // Фон: работа идёт, но уже без хода (субагенты, фоновые процессы).
    return status === "background" && work
      ? [work.subagents && t("dot.subagents", { count: work.subagents }), work.background && t("dot.processes", { count: work.background })].filter(Boolean).join(" · ")
      : t(`dot.${status}`)
  }

  /**
   * Точка состояния: «ждёт ответа» и «новый ответ» (работу показывает крутилка). Внутри строки со своей
   * подсказкой: `tip={false}`: подпись точки уже в подсказке строки (вложенные подсказки открылись бы обе).
   */
  function StatusDot({ status, work, attr, tip = true }: { status: SessionStatus; work?: LiveWork; attr?: Record<string, string>; tip?: boolean }) {
    const t = useT(ctx)
    if (status !== "waiting" && status !== "unread" && status !== "background") return null
    const label = statusLabel(t, status, work)!
    // Фон: полое кольцо.
    const look = status === "waiting" ? "hm-dot-waiting" : status === "unread" ? "hm-dot-unread" : "border-[1.5px] border-current text-muted-foreground"
    const dot = <span role="img" aria-label={label} className={cn("size-2 shrink-0 rounded-full", look)} {...attr} />
    return tip ? <Tip content={label}>{dot}</Tip> : dot
  }

  /**
   * Переключатель подключения и профиля Hermes: виден, когда подключений или профилей больше
   * одного. Подключения с пунктом «Все подключения» (сессии всех подключений сразу).
   */
  function ConnectionSwitch() {
    const t = useT(ctx)
    const many = profiles.connections.length > 1
    const all = profiles.allConnections
    const conn = profiles.activeConnection
    const profileItems: MenuItem[] = profiles.list.map((p) => ({
      label: p.model ? `${p.title} · ${p.model}` : p.title,
      checked: p.name === profiles.active,
      onSelect: () => profiles.setProfile(p.name),
    }))
    if (!many && profileItems.length < 2) return null
    const connectionItems: MenuItem[] = [
      ...profiles.connections.map((c) => ({
        label: profiles.connectionTitle(c.id),
        checked: !all && c.id === conn,
        onSelect: () => profiles.setConnection(c.id),
      })),
      { type: "separator" as const },
      { label: t("conn.all"), checked: all, onSelect: () => profiles.setAllConnections(!all) },
    ]
    const items: MenuItem[] = !many
      ? profileItems
      : profileItems.length < 2 || all
        ? connectionItems
        : [
            { label: t("conn.connection"), icon: ServerIcon, items: connectionItems },
            { label: t("profile.switch"), icon: UserIcon, items: profileItems },
          ]
    const label = all
      ? t("conn.all")
      : many
        ? `${profiles.connectionTitle(conn)} · ${profiles.titleOf(profiles.active)}`
        : profiles.titleOf(profiles.active)
    return (
      <Tip content={many ? t("conn.switch") : t("profile.switch")}>
        <button
          type="button"
          data-testid="hermes-profile"
          data-profile={profiles.active ?? undefined}
          data-connection={all ? "*" : conn}
          className={cn(row, "text-xs text-muted-foreground")}
          onClick={(e) => ctx.ui.contextMenu(e, items)}
        >
          {many && <ServerIcon className="size-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ChevronsUpDownIcon className="size-3.5 shrink-0" />
        </button>
      </Tip>
    )
  }

  function SessionItem({
    agent,
    s,
    active,
    nested,
    deep = false,
    inSource = false,
    stem = null,
  }: {
    agent: Agent
    s: SessionRow
    active: boolean
    nested: boolean
    /** Внутри полосы worktree ещё на уровень глубже. */
    deep?: boolean
    inSource?: boolean
    /** Ветка под показанным выше родителем: `├─` или `└─` (последняя), с отступом по уровню. */
    stem?: BranchStem | null
  }) {
    const t = useT(ctx)
    const src = sourceKey(s.source)
    // Метка источника у сессий не из самого Hermes, кроме тех, что уже в группе своего источника.
    const badge = src !== HERMES_SOURCE && !inSource ? sourceLabel(src) : null
    if (agent.renaming === s.id) {
      return (
        <InlineRename
          initial={s.title || s.preview}
          className={cn(nested && "pl-6", deep && "pl-10")}
          attr={{ "data-hermes-rename": s.id }}
          onDone={(v) => (v == null ? agent.cancelRename() : void agent.rename(s.id, v))}
        />
      )
    }
    // В скрытый проект не переносить: сессия пропала бы из списка вместе с ним.
    const hiddenIds = agent.hiddenProjects()
    const projects = (agent.projects ?? []).filter((p) => !p.archived && p.primaryPath && !hiddenIds.includes(p.id))
    const status = agent.statusOf(s)
    const menu = (e: MouseEvent): MenuItem[] => {
      e.preventDefault()
      return [
        { label: t("openNewTab"), icon: SquareArrowOutUpRightIcon, onSelect: () => agent.open(s.id, "new") },
        { label: t("rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => agent.startRename(s.id) },
        s.pinned
          ? { label: t("unpin"), icon: PinOffIcon, onSelect: () => void agent.setPinned(s.id, false) }
          : { label: t("pin"), icon: PinIcon, onSelect: () => void agent.setPinned(s.id, true) },
        status === "unread"
          ? { label: t("markRead"), icon: MailCheckIcon, onSelect: () => agent.setUnread(s.id, false) }
          : { label: t("markUnread"), icon: MailIcon, onSelect: () => agent.setUnread(s.id, true) },
        ...(projects.length
          ? [
              {
                label: t("project.move"),
                icon: FolderInputIcon,
                items: projects.map((p) => ({ label: p.name, checked: agent.sessionProject.get(s.id) === p.id, onSelect: () => void agent.moveToProject(s.id, p.id) })),
              },
            ]
          : []),
        { label: t("archive"), icon: ArchiveIcon, onSelect: () => void agent.archive(s.id) },
        { type: "separator" },
        { label: t("remove.menu"), icon: Trash2Icon, danger: true, shortcut: "Del", onSelect: () => void agent.remove(s.id) },
      ]
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F2") {
        e.preventDefault()
        agent.startRename(s.id)
      } else if (e.key === "Delete") {
        e.preventDefault()
        void agent.remove(s.id)
      }
    }
    return (
        <button
          type="button"
          className={cn(row, nested && "pl-6", deep && "pl-10", active && activeRow)}
          data-hermes-session={s.id}
          data-running={s.running || undefined}
          data-status={status}
          data-hermes-branch={stem ? `${stem.depth}:${stem.last ? "last" : "mid"}` : undefined}
          onClick={() => agent.open(s.id)}
          onAuxClick={(e) => {
            if (e.button === 1) agent.open(s.id, "new")
          }}
          onDoubleClick={() => agent.startRename(s.id)}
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
          <span className={cn("min-w-0 flex-1 truncate", status === "unread" && "font-medium text-sidebar-accent-foreground")}>{s.title || s.preview || t("untitled")}</span>
          {/*
            Состояние сразу за названием, в месте постоянной ширины (пустом без состояния), как в дереве плагина
            «Агенты»: ход идёт, то крутилка, иначе точка (ждёт, новый ответ, фон). Метка и название не сдвигаются.
          */}
          <span className="grid size-3.5 shrink-0 place-items-center" data-hermes-status-slot="">
            {status === "working" ? (
              <Spinner role="img" aria-label={t("dot.running")} className="size-3.5 text-muted-foreground" data-hermes-spinner="" />
            ) : (
              <StatusDot status={status} work={agent.roster.get(s.id)} tip={false} />
            )}
          </span>
          {badge && <span className="shrink-0 text-[calc(var(--spacing)*2.5)] text-muted-foreground uppercase">{badge}</span>}
          {s.pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" />}
        </button>
    )
  }

  /** Заголовок проекта: свернуть/развернуть, «+»: новая сессия в проекте, меню: управление. */
  function ProjectHeader({
    agent,
    project,
    count,
    open,
    place,
    dnd,
    hiddenStatus,
  }: {
    agent: Agent
    project: Project | null
    count: number
    open: boolean
    /** Свёрнутый проект: самое громкое состояние его сессий (точка на заголовке). */
    hiddenStatus: SessionStatus
    place: ProjectPlace | null
    dnd: ProjectDnd
  }) {
    const t = useT(ctx)
    const key = project?.id ?? "__none__"
    if (project && agent.renamingProject === project.id) {
      return (
        <InlineRename
          initial={project.name}
          icon={<FolderIcon className="size-4 shrink-0" />}
          attr={{ "data-hermes-project-rename": project.id }}
          onDone={(v) => (v == null ? agent.startRenameProject(null) : void agent.renameProject(project.id, v))}
        />
      )
    }
    const menu = (e: MouseEvent, p: Project): MenuItem[] => {
      e.preventDefault()
      const folders: MenuItem[] = p.folders.map((f) => ({
        label: f.path,
        icon: f.primary ? StarIcon : FolderIcon,
        items: [
          // Папка на другой машине: файловым менеджером этого компьютера не открыть.
          ...(agent.remote ? [] : [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => void agent.openFolder(f.path) }]),
          { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, f.path, "pathCopied") },
          { type: "separator" },
          { label: t("project.setPrimary"), icon: StarIcon, disabled: f.primary, onSelect: () => void agent.setProjectPrimary(p.id, f.path) },
          { label: t("project.removeFolder"), icon: FolderMinusIcon, danger: true, disabled: p.folders.length < 2, onSelect: () => void agent.removeProjectFolder(p.id, f.path) },
        ],
      }))
      const shift = (delta: -1 | 1) => place && agent.reorderProjects(shiftProject(agent.projectView().order, place.shown, p.id, delta))
      return [
        { label: t("project.newSession"), icon: PlusIcon, onSelect: () => agent.newDraftIn(p.id) },
        { label: t("project.rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => agent.startRenameProject(p.id) },
        { label: t("project.moveUp"), icon: ArrowUpIcon, disabled: !place || place.index === 0, onSelect: () => shift(-1) },
        { label: t("project.moveDown"), icon: ArrowDownIcon, disabled: !place || place.index === place.shown.length - 1, onSelect: () => shift(1) },
        {
          label: t("project.color"),
          icon: PaletteIcon,
          items: [
            { label: t("project.noColor"), icon: CircleSlashIcon, checked: !p.color, onSelect: () => void agent.setProjectLook(p.id, { color: null }) },
            { type: "separator" },
            ...PROJECT_COLORS.map((c, i) => ({ label: t(`color.${i}`), icon: colorSwatch(c), checked: p.color === c, onSelect: () => void agent.setProjectLook(p.id, { color: c }) })),
          ],
        },
        {
          label: t("project.icon"),
          icon: projectIcon(p.icon) ?? FolderIcon,
          items: [
            { label: t("project.noIcon"), icon: FolderIcon, checked: !p.icon, onSelect: () => void agent.setProjectLook(p.id, { icon: null }) },
            { type: "separator" },
            ...PROJECT_ICONS.map(([name, Icon]) => ({ label: t(`icon.${name}`), icon: Icon, checked: p.icon === name, onSelect: () => void agent.setProjectLook(p.id, { icon: name }) })),
          ],
        },
        { label: t("project.folders"), icon: FolderIcon, items: [...folders, { type: "separator" }, { label: t("project.addFolder"), icon: FolderPlusIcon, onSelect: () => void agent.addProjectFolder(p.id) }] },
        { label: t("project.hide"), icon: EyeOffIcon, onSelect: () => agent.setProjectHidden(p.id, true) },
        { label: t("project.archive"), icon: ArchiveIcon, onSelect: () => void agent.archiveProject(p.id) },
        { type: "separator" },
        { label: t("project.delete"), icon: Trash2Icon, danger: true, onSelect: () => void agent.deleteProject(p.id) },
      ]
    }
    // Половина строки под указателем: верхняя: встать перед проектом, нижняя: после.
    const afterOf = (e: DragEvent) => {
      const r = e.currentTarget.getBoundingClientRect()
      return e.clientY > r.top + r.height / 2
    }
    const target = project && place && dnd.dragging && dnd.dragging !== project.id
    const drop = project && dnd.drop?.id === project.id ? (dnd.drop.after ? "after" : "before") : undefined
    return (
      <div
        className={cn(
          "group/project relative",
          drop && "before:pointer-events-none before:absolute before:inset-x-1 before:h-0.5 before:rounded-full before:bg-sidebar-ring",
          drop === "before" ? "before:-top-px" : "before:-bottom-px",
          project && dnd.dragging === project.id && "opacity-50",
        )}
        data-hermes-project={key}
        data-drop={drop}
        onDragOver={(e) => {
          if (!target) return
          e.preventDefault()
          e.dataTransfer.dropEffect = "move"
          dnd.over(project.id, afterOf(e))
        }}
        onDrop={(e) => {
          if (!target) return
          e.preventDefault()
          dnd.finish(project.id, afterOf(e))
        }}
      >
        <button
          type="button"
          className={cn(row, "pr-7 text-xs font-medium text-muted-foreground")}
          aria-expanded={open}
          draggable={!!(project && place)}
          onDragStart={(e) => {
            if (!project || !place) return
            e.dataTransfer.effectAllowed = "move"
            e.dataTransfer.setData("text/plain", project.name)
            dnd.start(project.id)
          }}
          onDragEnd={() => dnd.end()}
          onClick={() => agent.toggleProject(key)}
          onKeyDown={(e) => {
            if (project && e.key === "F2") {
              e.preventDefault()
              agent.startRenameProject(project.id)
            }
          }}
          onContextMenu={(e) => {
            if (project) ctx.ui.contextMenu(e, menu(e, project))
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          {project ? <ProjectGlyph project={project} /> : <HomeIcon className="size-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">{project ? project.name : t("project.none")}</span>
          <StatusDot status={hiddenStatus} attr={{ "data-hermes-project-status": hiddenStatus }} tip={false} />
          <span className="shrink-0 tabular-nums opacity-70">{count}</span>
        </button>
        {project && (
          <Tip content={t("project.newSession")}>
            <button
              type="button"
              className="absolute top-1/2 right-1 hidden -translate-y-1/2 rounded p-0.5 text-muted-foreground group-hover/project:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
              aria-label={t("project.newSession")}
              data-hermes-project-new={project.id}
              onClick={() => agent.newDraftIn(project.id)}
            >
              <PlusIcon className="size-3.5" />
            </button>
          </Tip>
        )}
      </div>
    )
  }

  /** Значок проекта его цветом (вид из Hermes: `icon`, `color`). */
  function ProjectGlyph({ project }: { project: Project }) {
    const Icon = projectIcon(project.icon) ?? FolderIcon
    return <Icon className="size-3.5 shrink-0" style={project.color ? { color: project.color } : undefined} data-hermes-project-icon={project.icon ?? "folder"} />
  }

  /** Заголовок полосы проекта (основной каталог или worktree): «+»: новая сессия в её папке. */
  function LaneHeader({ agent, lane, count, laneKey, open, hiddenStatus }: { agent: Agent; lane: Lane; count: number; laneKey: string; open: boolean; hiddenStatus: SessionStatus }) {
    const t = useT(ctx)
    const Icon = lane.main ? GitBranchIcon : FolderGit2Icon
    const menu = (e: MouseEvent): MenuItem[] => {
      e.preventDefault()
      return [
        { label: t("lane.newSession"), icon: PlusIcon, onSelect: () => agent.newDraft(lane.path) },
        ...(agent.remote ? [] : [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => void agent.openFolder(lane.path) }]),
        { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, lane.path, "pathCopied") },
      ]
    }
    return (
      <div className="group/lane relative" data-hermes-lane={lane.path}>
        <button
          type="button"
          className={cn(row, "pr-7 pl-6 text-xs text-muted-foreground")}
          aria-expanded={open}
          onClick={() => agent.toggleProject(laneKey)}
          onContextMenu={(e) => ctx.ui.contextMenu(e, menu(e))}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          <Icon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{lane.label}</span>
          {/* Свёрнута, а в ней идёт ход: крутилка, как у строки сессии. */}
          {hiddenStatus === "working" ? (
            <Spinner role="img" aria-label={t("dot.running")} className="size-3.5 shrink-0 text-muted-foreground" data-hermes-lane-status="working" />
          ) : (
            <StatusDot status={hiddenStatus} attr={{ "data-hermes-lane-status": hiddenStatus }} tip={false} />
          )}
          {count > 0 && <span className="shrink-0 tabular-nums opacity-70">{count}</span>}
        </button>
        <Tip content={t("lane.newSession")}>
          <button
            type="button"
            className="absolute top-1/2 right-1 hidden -translate-y-1/2 rounded p-0.5 text-muted-foreground group-hover/lane:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
            aria-label={t("lane.newSession")}
            data-hermes-lane-new={lane.path}
            onClick={() => agent.newDraft(lane.path)}
          >
            <PlusIcon className="size-3.5" />
          </button>
        </Tip>
      </div>
    )
  }

  /** Заголовок группы источника (Telegram, Cron…): свернуть/развернуть, меню: скрыть источник. */
  function SourceHeader({ agent, source, count, open, hiddenStatus }: { agent: Agent; source: string; count: number; open: boolean; hiddenStatus: SessionStatus }) {
    const t = useT(ctx)
    const label = sourceLabel(source)
    const Icon = source === "cron" ? ClockIcon : RadioTowerIcon
    return (
      <div data-hermes-source-group={source}>
        <button
          type="button"
          className={cn(row, "text-xs font-medium text-muted-foreground")}
          aria-expanded={open}
          onClick={() => agent.toggleProject(groupKey({ project: null, source }))}
          onContextMenu={(e) => {
            e.preventDefault()
            ctx.ui.contextMenu(e, [
              { label: t("sources.hide", { source: label }), icon: EyeOffIcon, onSelect: () => profiles.shown().forEach((a) => a.setHiddenSources(toggleSource(a.hiddenSources(), source))) },
            ])
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          <Icon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <StatusDot status={hiddenStatus} attr={{ "data-hermes-project-status": hiddenStatus }} tip={false} />
          <span className="shrink-0 tabular-nums opacity-70">{count}</span>
        </button>
      </div>
    )
  }

  /** Сессии одного подключения и профиля: дерево проектов (или плоский список). */
  /** Строки с отметками веток (`├─`/`└─`) по уже показанному списку. */
  function withStems(rows: SessionRow[], agent: Agent): [SessionRow, BranchStem | null][] {
    const stems = branchStems(rows, agent.branchParent)
    return rows.map((s) => [s, stems.get(s.id) ?? null])
  }

  function AgentTree({ agent, header }: { agent: Agent; header: boolean }) {
    const t = useT(ctx)
    useSyncExternalStore(agent.subscribe, () => agent.revision)
    const active = useSyncExternalStore(ctx.tabs.subscribe, () => agent.activeId())
    // Скрытые источники не видны нигде (и в поиске), кроме сессии текущей вкладки.
    const list = visibleSessions(agent.sessions, agent.hiddenSources(), active)
    const searching = !!agent.query.trim()
    const collapsed = new Set(agent.collapsed())
    const view = agent.projectView()
    const groups = agent.projects ? groupSessions(list, agent.projects, agent.sessionProject, searching, view, agent.projectLanes) : null
    // Видимые проекты по порядку: от них считаются «Выше»/«Ниже» и перетаскивание.
    const shown = groups?.flatMap((g) => (g.project ? [g.project.id] : [])) ?? []
    const showAll = searching || agent.showAllSessions()
    const expanded = new Set(agent.expanded())
    const [dragging, setDragging] = useState<string | null>(null)
    const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null)
    const dnd: ProjectDnd = {
      dragging,
      drop,
      start: (id) => setDragging(id),
      over: (id, after) => (drop?.id !== id || drop.after !== after) && setDrop({ id, after }),
      end: () => {
        setDragging(null)
        setDrop(null)
      },
      finish: (target, after) => {
        if (dragging) agent.reorderProjects(moveProject(view.order, shown, dragging, target, after))
        setDragging(null)
        setDrop(null)
      },
    }
    const s = agent.status
    const state = agent.connectError ? "failed" : (s?.state ?? "connecting")
    // Подключение сворачивается, как проект (запоминается; поиск раскрывает).
    const connKey = `conn:${agent.connection}/${agent.profile ?? ""}`
    const connOpen = !header || searching || !collapsed.has(connKey)
    const connStatuses = connOpen ? [] : list.map((x) => agent.statusOf(x))
    const connHidden = (["waiting", "working", "background", "unread"] as const).find((x) => connStatuses.includes(x)) ?? "idle"
    return (
      <div className="flex flex-col gap-0.5" data-hermes-agent={agent.connection} data-hermes-agent-profile={agent.profile ?? ""}>
        {header && (
          <div className="group/conn relative mt-1 flex h-6 items-center gap-1 pr-2 text-xs font-medium text-muted-foreground" data-hermes-conn-header={agent.connection}>
            <button
              type="button"
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pl-2 text-left hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              aria-expanded={connOpen}
              data-hermes-conn-toggle={agent.connection}
              onClick={() => agent.toggleProject(connKey)}
            >
              <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", connOpen && "rotate-90")} />
              <Tip content={t(`conn.state.${state}`)}>
                <span
                  role="img"
                  aria-label={t(`conn.state.${state}`)}
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    state === "connected" ? (s?.outdated ? "bg-warning" : "bg-success") : state === "failed" || state === "closed" ? "bg-destructive" : "bg-muted-foreground",
                  )}
                />
              </Tip>
              <span className="min-w-0 flex-1 truncate">
                {profiles.connectionTitle(agent.connection)}
                {agent.profile ? ` · ${profiles.titleOf(agent.profile, agent.connection)}` : ""}
              </span>
              {/* Свёрнуто, а в нём идёт ход: крутилка, как у строки сессии. */}
              {connHidden === "working" ? (
                <Spinner role="img" aria-label={t("dot.running")} className="size-3.5 shrink-0" data-hermes-conn-status="working" />
              ) : (
                <StatusDot status={connHidden} attr={{ "data-hermes-conn-status": connHidden }} />
              )}
            </button>
            {agent.projects && (
              <Tip content={t("project.create")}>
                <button
                  type="button"
                  className="hidden rounded p-0.5 group-hover/conn:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
                  aria-label={t("project.create")}
                  onClick={() => void agent.createProject()}
                >
                  <FolderPlusIcon className="size-3.5" />
                </button>
              </Tip>
            )}
            <Tip content={t("new.title")}>
              <button
                type="button"
                className="hidden rounded p-0.5 group-hover/conn:block hover:bg-sidebar-accent hover:text-foreground focus-visible:block"
                aria-label={t("new.title")}
                data-hermes-conn-new={agent.connection}
                onClick={() => agent.newDraft()}
              >
                <PlusIcon className="size-3.5" />
              </button>
            </Tip>
          </div>
        )}
        {connOpen && (
          <>
            {!agent.connected && !agent.listLoaded && (
              <p className="px-2 py-1 text-xs text-muted-foreground">{agent.connectError ? agent.connectError.message : t("list.offline")}</p>
            )}
            {agent.listError && <p className="px-2 py-1 text-xs text-destructive">{agent.listError}</p>}
            {agent.listLoaded && list.length === 0 && !groups?.length && (
              <p className="px-2 py-1 text-xs text-muted-foreground" data-hermes-empty>
                {searching ? t("list.notFound") : agent.sessions.length ? t("sources.allHidden") : t("list.empty")}
              </p>
            )}
            {groups ? (
              <ul className="flex flex-col gap-0.5" data-testid="hermes-project-tree">
                {groups.map((g) => {
                  const key = groupKey(g)
                  // Поиск раскрывает все группы с найденным.
                  const open = searching || !collapsed.has(key)
                  const place = g.project && !searching ? { index: shown.indexOf(g.project.id), shown } : null
                  const full = showAll || expanded.has(key)
                  // Свёрнутый проект: последние сессии, а закреплённые, работающие и открытые всегда.
                  // …и те, что ждут ответа или с новым ответом.
                  // Ветки под родителем; группа «родитель + ветки» поднимается по самой свежей.
                  const ordered = nestBranches(g.sessions, agent.branchParent)
                  const preview = previewSessions(
                    ordered,
                    (s) => s.running || s.id === active || agent.isOpen(s.id) || agent.statusOf(s) !== "idle",
                    previewLimit(agent.sessionsShown()),
                  )
                  const rows = full ? ordered : preview.shown
                  // По worktree: полосы проекта, если их две и больше (настройка «Вида»).
                  const lanes = g.project && agent.groupByWorktree() ? splitByLane(rows, agent.projectLanes.get(g.project.id) ?? []) : null
                  const counts = lanes ? new Map(splitByLane(g.sessions, agent.projectLanes.get(g.project!.id) ?? [])!.map((p) => [p.lane?.id ?? "", p.sessions.length])) : null
                  const statuses = open ? [] : g.sessions.map((s) => agent.statusOf(s))
                  const hiddenStatus = (["waiting", "background", "unread"] as const).find((x) => statuses.includes(x)) ?? "idle"
                  return (
                    <li key={key}>
                      {g.source ? (
                        <SourceHeader agent={agent} source={g.source} count={g.sessions.length} open={open} hiddenStatus={hiddenStatus} />
                      ) : (
                        <ProjectHeader agent={agent} project={g.project} count={g.sessions.length} open={open} place={place} dnd={dnd} hiddenStatus={hiddenStatus} />
                      )}
                      {open && (
                        <ul className="flex flex-col gap-0.5">
                          {lanes
                            ? lanes.map((part) => {
                                // Полоса сворачивается, как проект (запоминается; поиск раскрывает).
                                const laneKey = part.lane ? `lane:${key}:${part.lane.id}` : ""
                                const laneOpen = !part.lane || searching || !collapsed.has(laneKey)
                                const laneStatuses = laneOpen ? [] : part.sessions.map((s) => agent.statusOf(s))
                                const laneHidden = (["waiting", "working", "background", "unread"] as const).find((x) => laneStatuses.includes(x)) ?? "idle"
                                return (
                                  <li key={part.lane?.id ?? ""}>
                                    {part.lane && (
                                      <LaneHeader
                                        agent={agent}
                                        lane={part.lane}
                                        count={counts?.get(part.lane.id) ?? 0}
                                        laneKey={laneKey}
                                        open={laneOpen}
                                        hiddenStatus={laneHidden}
                                      />
                                    )}
                                    {laneOpen && (
                                      <ul className="flex flex-col gap-0.5">
                                        {withStems(part.sessions, agent).map(([s, stem]) => (
                                          <li key={s.id}>
                                            <SessionItem agent={agent} s={s} active={s.id === active} nested deep={!!part.lane} stem={stem} />
                                          </li>
                                        ))}
                                      </ul>
                                    )}
                                  </li>
                                )
                              })
                            : withStems(rows, agent).map(([s, stem]) => (
                                <li key={s.id}>
                                  <SessionItem agent={agent} s={s} active={s.id === active} nested inSource={!!g.source} stem={stem} />
                                </li>
                              ))}
                          {!showAll && preview.hidden > 0 && (
                            <li>
                              <button
                                type="button"
                                className={cn(row, "pl-6 text-xs text-muted-foreground")}
                                data-hermes-more={key}
                                onClick={() => agent.setExpanded(key, !full)}
                              >
                                {full ? t("list.showLess") : t("list.showMore", { count: preview.hidden })}
                              </button>
                            </li>
                          )}
                        </ul>
                      )}
                    </li>
                  )
                })}
              </ul>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {withStems(nestBranches(list, agent.branchParent), agent).map(([s, stem]) => (
                  <li key={s.id}>
                    <SessionItem agent={agent} s={s} active={s.id === active} nested={false} stem={stem} />
                  </li>
                ))}
              </ul>
            )}
            {agent.storedCursor && (
              <button type="button" className={cn(row, "justify-center text-xs text-muted-foreground")} onClick={() => void agent.loadMoreSessions()}>
                {t("list.more")}
              </button>
            )}
          </>
        )}
      </div>
    )
  }

  return function Sessions() {
    const t = useT(ctx)
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    const agents = profiles.shown()
    const agent = profiles.current
    useSyncExternalStore(agent.subscribe, () => agent.revision)
    const all = profiles.allConnections
    const view = agent.projectView()
    const anyProjects = agents.some((a) => a.projects)
    const hidden = agent.hiddenSources()
    const setHidden = (list: string[]) => agents.forEach((a) => a.setHiddenSources(list))
    // Источники из сессий всех показанных подключений (и скрытые, чтобы их вернуть).
    const sources = knownSources(
      agents.flatMap((a) => a.sessions),
      hidden,
    )
    const sourceItems: MenuItem[] = [
      ...(anyProjects
        ? [
            { label: t("sources.split"), checked: agent.splitSources(), onSelect: () => agents.forEach((a) => a.setSplitSources(!agent.splitSources())) },
            { type: "separator" as const },
          ]
        : []),
      ...sources.map((key) => ({ label: sourceLabel(key), checked: !hidden.includes(key), onSelect: () => setHidden(toggleSource(hidden, key)) })),
      { type: "separator" },
      { label: t("sources.showAll"), disabled: !hidden.length, onSelect: () => setHidden([]) },
    ]
    const projectViewItems: MenuItem[] = [
        {
          label: t("view.sort"),
          icon: ArrowDownUpIcon,
          items: PROJECT_SORTS.map((sort) => ({
            label: t(`view.sort.${sort}`),
            checked: view.sort === sort,
            onSelect: () => agents.forEach((a) => a.setProjectSort(sort, a.projects?.map((p) => p.id) ?? [])),
          })),
        },
        { type: "separator" },
        {
          label: t("view.sessions"),
          icon: EyeIcon,
          items: SESSIONS_SHOWN.map((mode) => ({ label: t(`view.sessions.${mode}`), checked: agent.sessionsShown() === mode, onSelect: () => agents.forEach((a) => a.setSessionsShown(mode)) })),
        },
        {
          label: t("view.byWorktree"),
          icon: FolderGit2Icon,
          checked: agent.groupByWorktree(),
          onSelect: () => agents.forEach((a) => a.setGroupByWorktree(!agent.groupByWorktree())),
        },
    ]
    // Скрытые проекты всех показанных подключений; щелчок возвращает проект в список целиком.
    const hiddenOf = agents.flatMap((a) => a.hiddenProjectList().map((p) => ({ a, p })))
    const hiddenItems: MenuItem[] = [
      ...hiddenOf.map(({ a, p }) => ({
        label: agents.length > 1 ? `${p.name} · ${profiles.connectionTitle(a.connection)}${a.profile ? ` · ${profiles.titleOf(a.profile, a.connection)}` : ""}` : p.name,
        icon: projectIcon(p.icon) ?? FolderIcon,
        onSelect: () => a.setProjectHidden(p.id, false),
      })),
      ...(hiddenOf.length > 1
        ? ([{ type: "separator" }, { label: t("project.unhideAll"), icon: EyeIcon, onSelect: () => hiddenOf.forEach(({ a, p }) => a.setProjectHidden(p.id, false)) }] as MenuItem[])
        : []),
    ]
    // «Вид» и поиск у всех показанных подключений сразу.
    const viewMenu = (e: MouseEvent) =>
      ctx.ui.contextMenu(e, [
        { label: t("sources"), icon: RadioTowerIcon, items: sourceItems },
        ...(anyProjects ? ([{ type: "separator" }] as MenuItem[]) : []),
        ...(anyProjects ? projectViewItems : []),
        ...(anyProjects ? ([{ type: "separator" }, { label: t("project.hidden"), icon: EyeOffIcon, items: hiddenItems }] as MenuItem[]) : []),
      ])

    return (
      <div className="flex flex-col gap-1.5" data-testid="hermes-sessions">
        {/* Шапка прилипает к верху панели: прокручиваются только проекты и сессии. */}
        <div className="sticky top-0 z-10 -mx-1 flex flex-col gap-1.5 bg-sidebar px-1 pb-0.5" data-testid="hermes-sessions-header">
          <ConnectionSwitch />
          <div className="flex items-center gap-1">
            <Input
              value={agent.query}
              placeholder={t("search")}
              aria-label={t("search")}
              data-testid="hermes-search"
              onChange={(e) => agents.forEach((a) => a.setQuery(e.target.value))}
              className="h-7 text-xs"
            />
            {(anyProjects || sources.length > 0) && (
              <Tip content={hidden.length ? t("sources.filtered", { count: hidden.length }) : t("view")}>
                <button
                  type="button"
                  className={cn("shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground", hidden.length && "bg-sidebar-accent text-foreground")}
                  data-filtered={hidden.length || undefined}
                  aria-label={t("view")}
                  aria-haspopup="menu"
                  data-testid="hermes-view"
                  onClick={viewMenu}
                >
                  <ListFilterIcon className="size-4" />
                </button>
              </Tip>
            )}
            {!all && agent.projects && (
              <Tip content={t("project.create")}>
                <button
                  type="button"
                  className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                  aria-label={t("project.create")}
                  data-testid="hermes-project-create"
                  onClick={() => void agent.createProject()}
                >
                  <FolderPlusIcon className="size-4" />
                </button>
              </Tip>
            )}
          </div>
        </div>
        {agents.map((a) => (
          <AgentTree key={`${a.connection}\0${a.profile ?? ""}`} agent={a} header={all} />
        ))}
      </div>
    )
  }
}
