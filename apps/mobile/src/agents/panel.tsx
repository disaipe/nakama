// Левая панель сессий телефона (макеты phone-mockup-v2, экран 2, и phone-hosts-v1): как левая панель ПК.
// «Сессии» с «＋», поиск и «Вид» (агенты, ветки, сортировка, источники) общие для всех хостов, ниже
// хосты верхним уровнем (точка «в сети», роль «ПК» или «шлюз», «＋» новой задачи на этом хосте;
// хост не в сети свёрнут, видно «не в сети с …»), внутри каждого: группы проектов хоста с полосами
// worktree, закреплённые сверху, ветки под родителем, «Показать ещё», значок агента и состояние.
// Дерево: общий `SessionTree` из `packages/agent-chat`; выбор сессии закрывает панель.
import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight, Plus } from "lucide-react"
import type { MenuItem, PluginContext } from "@nakama/plugin-api"
import { hostOnline, newerProtocol, projectOf, type HostAgent, type HostFile, type PhoneEntry, type PhoneHost } from "@nakama/agent-chat/companion-model.ts"
import { isUnread, type ReadMarks, type SessionStatus } from "@nakama/agent-chat/session-status.ts"
import { TreeSettings, toggleHidden, type TreeProject, type TreeSession } from "@nakama/agent-chat/session-tree.ts"
import { SessionTree } from "@nakama/agent-chat/session-tree-view.tsx"
import { t } from "../i18n"
import { AgentBadge } from "./agent-badge"
import { canCreate, clock, roleText } from "./hosts"
import type { LinkState, PhoneLink } from "./link"

interface PhoneTreeSession extends TreeSession {
  agent: string
}

/** Свёрнутость хостов в панели (выбор пользователя; нет выбора: хост не в сети свёрнут). */
const HOSTS_OPEN = "hostsOpen"

/** Группы дерева хоста: проекты хоста (Hermes: цвет, значок, полосы), затем проекты телефона без них. */
function treeProjects(host: HostFile | null): TreeProject[] {
  const tree: TreeProject[] = (host?.tree ?? []).map((p) => ({ ...p }))
  for (const p of host?.projects ?? []) {
    if (tree.some((x) => x.path === p.path || x.folders.includes(p.path))) continue
    tree.push({ key: `phone:${p.path}`, name: p.name, color: null, icon: null, path: p.path, folders: [p.path], lanes: [] })
  }
  return tree
}

/** Состояние строки: ход, ждёт ответа, новый ответ (отметки прочтения на телефоне). */
function statusOf(s: PhoneEntry | undefined, marks: ReadMarks): SessionStatus {
  if (!s) return "idle"
  if (s.waiting > 0) return "waiting"
  if (s.running) return "working"
  return isUnread(marks, s.key, s.updated) ? "unread" : "idle"
}

/** Строка хоста в панели: свернуть и развернуть, точка, имя, роль или «не в сети с …», «＋». */
function HostRow({ host, now, open, onToggle, onNew }: { host: PhoneHost; now: number; open: boolean; onToggle: () => void; onNew: () => void }) {
  const online = hostOnline(host.file, now)
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div className="flex flex-col" data-testid="agents-host" data-host={host.id} data-online={online} data-role={host.file.role ?? "pc"} data-open={open}>
      <div className="flex items-center gap-1 rounded-md pr-1 hover:bg-sidebar-accent">
        <button className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-1 text-left text-sm" aria-expanded={open} data-host-toggle={host.id} onClick={onToggle}>
          <Chevron className="size-4 shrink-0 text-muted-foreground" />
          <span className={`size-2 shrink-0 rounded-full ${online ? "bg-success" : "bg-muted-foreground"}`} />
          <span className="min-w-0 truncate font-semibold">{host.file.name}</span>
          <span className="shrink-0 truncate text-xs text-muted-foreground" data-host-line="">
            {online ? roleText(host.file) : t("agents.offlineSince", { time: clock(host.file.seen) })}
          </span>
        </button>
        {online && (
          <button
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent disabled:opacity-35"
            disabled={!canCreate(host, now)}
            aria-label={t("agents.newOnHost", { name: host.file.name })}
            data-host-new={host.id}
            onClick={onNew}
          >
            <Plus className="size-4" />
          </button>
        )}
      </div>
      {newerProtocol(host.file) && (
        <div className="mx-1 mb-1 rounded-md bg-muted px-3 py-2 text-xs" data-testid="agents-newer">
          {t("agents.hostNewer", { name: host.file.name })}
        </div>
      )}
    </div>
  )
}

export function SessionsPanel({
  ctx,
  link,
  state,
  now,
  onClose,
  onNew,
  onOpen,
}: {
  ctx: PluginContext
  link: PhoneLink
  state: LinkState
  now: number
  onClose: () => void
  /** «＋»: форма новой задачи (`host`: хост строки или группы, `project`: проект группы). */
  onNew: (target?: { host?: string; project?: string }) => void
  /** Сессия выбрана (форма новой сессии закрывается). */
  onOpen: () => void
}) {
  const [query, setQuery] = useState("")
  // Настройки вида (запись уже оповещает подписчиков): перерисовка панели при каждом изменении.
  const [, bump] = useState(0)
  useEffect(() => ctx.settings.subscribe(() => bump((n) => n + 1)), [ctx])
  useEffect(() => ctx.state.subscribe(() => bump((n) => n + 1)), [ctx])
  const [view] = useState(() => new TreeSettings(ctx.settings, () => {}, ctx.state))
  const { hosts, index, openKey } = state
  const hiddenAgents = ctx.settings.get<string[]>("hiddenAgents", [])
  const hiddenSources = view.hiddenSources()
  const marks = ctx.state.get<ReadMarks>("readMarks", {})
  const opened = ctx.state.get<Record<string, boolean>>(HOSTS_OPEN, {})
  const entries = index?.sessions ?? []
  const byKey = new Map(entries.map((s) => [s.key, s]))
  const visible = entries.filter((s) => s.key === openKey || (!hiddenAgents.includes(s.agent) && !(s.source && hiddenSources.includes(s.source))))
  const rowOf = (s: PhoneEntry): PhoneTreeSession => {
    const row: PhoneTreeSession = { id: s.key, agent: s.agent, title: s.title, cwd: s.cwd, pinned: !!s.pinned, lastActive: s.updated }
    if (s.source) row.source = s.source
    if (s.parent) row.parent = s.parent
    return row
  }
  // Агенты всех хостов (одинаковый id у разных хостов: один флажок «Вида»).
  const agents = [...new Map(hosts.flatMap((h) => h.file.agents).map((a): [string, HostAgent] => [a.id, a])).values()]
  const agentOf = (host: string, agent: string) => hosts.find((h) => h.id === host)?.file.agents.find((a) => a.id === agent)
  const viewItems: MenuItem[] = agents.length
    ? [{ label: t("agents.viewAgents"), items: agents.map((a) => ({ label: a.name, checked: !hiddenAgents.includes(a.id), onSelect: () => ctx.settings.set("hiddenAgents", toggleHidden(hiddenAgents, a.id)) })) }]
    : []
  const sources = [...new Set(entries.flatMap((s) => (s.source ? [s.source] : [])))].sort()
  const setUnread = (id: string, unread: boolean) => {
    const s = byKey.get(id)
    if (s) ctx.state.set("readMarks", { ...marks, [id]: unread ? s.updated - 1 : s.updated })
  }
  const none = () => {}
  const searching = !!query.trim()
  // «＋» в шапке: последний хост новой задачи или первый, который её примет.
  const anyNew = hosts.some((h) => canCreate(h, now))
  const tree = (h: PhoneHost, part?: "header" | "tree") => (
    <SessionTree<PhoneTreeSession>
      ctx={ctx}
      testPrefix="phone"
      part={part}
      sessions={part === "header" ? [] : visible.filter((s) => s.host === h.id).map(rowOf)}
      active={openKey}
      renaming={null}
      statusOf={(s) => statusOf(byKey.get(s.id), marks)}
      isOpen={(id) => id === openKey}
      query={query}
      onQuery={setQuery}
      view={view}
      actions={{
        open: (id) => {
          link.openSession(id)
          onOpen()
          onClose()
        },
        startRename: none,
        rename: none,
        setPinned: none,
        setUnread,
        newIn: (cwd) => {
          if (canCreate(h, now)) onNew({ host: h.id, project: projectOf(cwd, h.file.projects)?.path })
        },
      }}
      emptyText={t("agents.noSessions")}
      viewItems={viewItems}
      filtered={hiddenAgents.length > 0 || hiddenSources.length > 0}
      rowBadge={(s) => <AgentBadge agent={agentOf(h.id, s.agent)} id={s.agent} dim={s.id !== openKey} />}
      // Шапка: проекты всех хостов (полосы worktree и скрытые проекты в «Виде»).
      grouping={{ projects: part === "header" ? hosts.flatMap((x) => treeProjects(x.file)) : treeProjects(h.file), splitSources: view.splitSources(), byLane: view.byLane() }}
      sources={sources}
    />
  )

  return (
    // Боковое меню: размер из настройки «Размер шрифта бокового меню» (sidebar-size.ts).
    <div className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground" data-app-sidebar="left" data-testid="agents-panel">
      <div className="safe-top" />
      <div className="flex items-center justify-between px-3 pt-2 pb-1">
        <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{t("agents.sessions")}</span>
        <button className="grid size-8 place-items-center rounded-md hover:bg-accent disabled:opacity-35" disabled={!anyNew} aria-label={t("agents.newSession")} data-testid="agents-new" onClick={() => onNew()}>
          <Plus className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="agents-sessions">
        {hosts.length > 0 && tree(hosts[0], "header")}
        {hosts.length === 0 && (
          <div className="px-3 py-2 text-sm text-muted-foreground" data-testid="agents-host" data-online="none">
            {t("agents.waitingHost")}
          </div>
        )}
        <div className="mt-1 flex flex-col gap-1">
          {hosts.map((h) => {
            // Поиск раскрывает все хосты; без выбора пользователя хост не в сети свёрнут.
            const open = searching || (opened[h.id] ?? hostOnline(h.file, now))
            return (
              <section key={h.id} className="flex flex-col" data-host-group={h.id}>
                <HostRow
                  host={h}
                  now={now}
                  open={open}
                  onToggle={() => ctx.state.set(HOSTS_OPEN, { ...opened, [h.id]: !open })}
                  onNew={() => onNew({ host: h.id })}
                />
                {open && <div className="pl-2">{tree(h, "tree")}</div>}
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
