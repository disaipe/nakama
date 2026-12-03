import { useEffect, useState, useSyncExternalStore, type MouseEvent } from "react"
import { useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileIcon,
  FileTextIcon,
  FolderOpenIcon,
  ImageIcon,
  MessageSquareIcon,
  SquareTerminalIcon,
  TriangleAlertIcon,
} from "lucide-react"

import { CHAT_PAGE, isDraft, type Agent } from "./agent.ts"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { mediaFolder, mediaKind, mediaName } from "@nakama/agent-chat/media.ts"
import type { Profiles } from "./profiles.ts"
import { agentFiles, sessionFacts, type AgentFile } from "./session-stats.ts"
import { timeFormatOf, timeStamp } from "@nakama/agent-chat/time-stamp.ts"
import { formatUptime, workMemory, type ProcessWork, type SubagentWork, type WorkState } from "@nakama/agent-chat/work.ts"
import { Spinner, Tip } from "@nakama/plugin-api/ui"

/** Пока идёт ход, контекст и токены растут: перечитывать (событий о них по ходу нет). */
const STATS_POLL_MS = 5000

const noop = () => () => {}

/** Сессия активной вкладки чата (форма новой сессии: `null`). */
export function activeSession(ctx: PluginContext, profiles: Profiles): { agent: Agent; id: string } | null {
  const resource = ctx.tabs.active(CHAT_PAGE)
  if (!resource || isDraft(resource)) return null
  return profiles.forResource(resource)
}

/** Есть ли что показать в секциях «Фоновая работа» и «Файлы агента» (для `visible`). */
export function panelContent(ctx: PluginContext, profiles: Profiles) {
  const s = activeSession(ctx, profiles)
  if (!s) return { session: false, work: false, files: false }
  const visible = workMemory.visible(s.id, s.agent.workOf(s.id))
  const chat = s.agent.chats.get(s.id)
  return {
    session: true,
    work: visible.subagents.length + visible.processes.length > 0,
    files: !!chat && agentFiles(chat.state.items).length > 0,
  }
}

/**
 * Правая панель страницы чата: «Сессия» (`/status` числами), «Фоновая работа» (то же, что стек
 * над полем ввода, состояния значками) и «Файлы агента» (`MEDIA:` из загруженной истории).
 */
export function createInfoSections(ctx: PluginContext, profiles: Profiles) {
  /** Сессия активной вкладки с подпиской на её состояние. */
  function useActive() {
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    useSyncExternalStore(ctx.tabs.subscribe, () => ctx.tabs.active(CHAT_PAGE))
    const s = activeSession(ctx, profiles)
    useSyncExternalStore(s?.agent.subscribe ?? noop, () => s?.agent.revision ?? 0)
    return s
  }

  function Row({ label, value, title, onClick, mono }: { label: string; value: string; title?: string; onClick?: (e: MouseEvent<HTMLElement>) => void; mono?: boolean }) {
    const body = <span className={cn("min-w-0 truncate text-right", mono && "font-mono text-[0.95em]")}>{value}</span>
    return (
      <div className="flex items-baseline justify-between gap-3 px-2 py-0.5" data-hermes-info-row>
        <span className="shrink-0 text-muted-foreground">{label}</span>
        {/* Своя подсказка (полное значение, что делает щелчок) из shadcn; без неё системная с обрезанным значением. */}
        <Tip content={title}>
          {onClick ? (
            <button type="button" className="min-w-0 truncate rounded-sm text-right hover:text-foreground hover:underline" title={title ? undefined : value} onClick={onClick} onContextMenu={onClick}>
              {body}
            </button>
          ) : (
            <span className="flex min-w-0 justify-end" title={title ? undefined : value}>
              {body}
            </span>
          )}
        </Tip>
      </div>
    )
  }

  function SessionInfo() {
    const t = useT(ctx)
    const s = useActive()
    const agent = s?.agent ?? null
    const id = s?.id ?? null
    const chat = id ? agent?.chats.get(id) : undefined
    const running = !!chat?.state.running
    const connected = !!agent?.connected

    useEffect(() => {
      if (!agent || !id || !connected) return
      void agent.refreshStats(id)
      if (!running) return
      const timer = setInterval(() => void agent.refreshStats(id), STATS_POLL_MS)
      return () => clearInterval(timer)
    }, [agent, id, running, connected])
    const timeFormat = timeFormatOf(useSetting(ctx, "timeFormat", "24h")[0])

    if (!agent || !id) return null
    const lang = ctx.i18n.language
    const st = chat?.state
    const facts = sessionFacts(
      agent.statsOf(id),
      { model: st?.model ?? null, provider: st?.provider ?? null, reasoning: st?.reasoning ?? null, usage: st?.usage ?? null },
      lang,
      { rate: (n) => t("info.rate", { n }), seconds: (n) => t("info.seconds", { n }), unknown: { value: t("info.unknown"), title: t("info.contextUnknown") } },
    )
    const row = agent.row(id)
    const stats = agent.statsOf(id)
    const when = (sec: number) => timeStamp(sec, Date.now() / 1000, lang, timeFormat)
    const menu = (items: MenuItem[]) => (e: MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, items)
    }
    const shortId = id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id
    const home = /^\/home\/[^/]+/.exec(row?.cwd ?? "")?.[0]
    const cwd = row?.cwd ? (home ? `~${row.cwd.slice(home.length)}` : row.cwd) : ""

    return (
      <div className="flex flex-col text-xs" data-testid="hermes-info-session" data-session={id}>
        {facts.rows.map((f) => (
          <div key={f.key} data-hermes-info={f.key}>
            <Row label={t(`info.${f.key}`)} value={f.value} title={f.title} mono={f.key === "model" || f.key === "fallback"} />
            {f.key === "context" && facts.context !== null && (
              <div className="mx-2 mt-0.5 mb-1 h-1.5 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(facts.context * 100)} aria-label={t("info.context")}>
                <div className="h-full rounded-full bg-foreground/70" style={{ width: `${Math.max(1, facts.context * 100)}%` }} data-hermes-info-meter />
              </div>
            )}
          </div>
        ))}
        {stats?.startedAt ? <Row label={t("info.started")} value={when(stats.startedAt)} /> : null}
        {row?.lastActive ? <Row label={t("info.active")} value={when(row.lastActive)} /> : null}
        {row?.cwd && (
          <div data-hermes-info="cwd">
            <Row
              label={t("info.cwd")}
              value={cwd}
              title={row.cwd}
              mono
              onClick={menu([
                ...(agent.remote ? [] : [{ label: t("media.openFolderOnly"), icon: FolderOpenIcon, onSelect: () => void agent.openFolder(row.cwd) }]),
                { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, row.cwd, "pathCopied") },
              ])}
            />
          </div>
        )}
        <div data-hermes-info="id">
          <Row label={t("info.id")} value={shortId} title={`${id}\n${t("info.copyId")}`} mono onClick={(e) => (e.preventDefault(), void copyText(ctx, id))} />
        </div>
        {!agent.statsAvailable && <p className="px-2 pt-1 text-[11px] text-muted-foreground">{t("info.statsOff")}</p>}
      </div>
    )
  }

  function StateIcon({ state, title }: { state: WorkState; title: string }) {
    if (state === "running") return <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-label={title} />
    if (state === "failed") return <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-label={title} />
    return <CheckIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label={title} />
  }

  function Work() {
    const t = useT(ctx)
    const s = useActive()
    useSyncExternalStore(workMemory.subscribe, () => workMemory.revision)
    const [shown, setShown] = useState<string | null>(null)
    if (!s) return null
    const work = s.agent.workOf(s.id)
    const { subagents, processes } = workMemory.visible(s.id, work)
    if (!subagents.length && !processes.length) return null
    const finished = [...subagents, ...processes].some((x) => x.state !== "running")
    const stateTitle = (state: WorkState) => t(`work.${state === "running" ? "running" : state === "failed" ? "failed" : "done"}`)

    const sub = (a: SubagentWork) => (
      <Tip key={`s:${a.id}`} content={[a.goal, a.tool && `${a.tool} · ${t("work.tools", { count: a.tools })}`, stateTitle(a.state)].filter(Boolean).join("\n")}>
        <li
          className="flex items-center gap-2 rounded-md px-2 py-1"
          style={{ paddingLeft: 8 + (a.depth - 1) * 12 }}
          data-hermes-panel-subagent={a.id}
          data-state={a.state}
        >
          <BotIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="min-w-0 flex-1 truncate">{a.goal}</span>
          <StateIcon state={a.state} title={stateTitle(a.state)} />
        </li>
      </Tip>
    )
    const proc = (p: ProcessWork) => {
      const k = `p:${p.id}`
      const open = shown === k
      const title = p.state === "failed" && p.exitCode !== null ? t("work.exitCode", { code: p.exitCode }) : stateTitle(p.state)
      return (
        <li key={k} data-hermes-panel-process={p.id} data-state={p.state}>
          <Tip content={`${p.command || p.id}\n${title}\n${t(open ? "work.hideOutput" : "work.showOutput")}`}>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sidebar-accent"
              aria-expanded={open}
              onClick={() => setShown(open ? null : k)}
            >
              <SquareTerminalIcon className="size-3.5 shrink-0 opacity-60" />
              <span className="min-w-0 flex-1 truncate font-mono">{p.command || p.id}</span>
              {p.state === "running" && p.uptime !== null && <span className="shrink-0 text-muted-foreground tabular-nums">{formatUptime(p.uptime)}</span>}
              <StateIcon state={p.state} title={title} />
            </button>
          </Tip>
          {open && (
            <pre className="mx-2 mb-1 max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap" data-hermes-panel-output>
              {p.output || t("work.noOutput")}
            </pre>
          )}
        </li>
      )
    }
    return (
      <div className="flex flex-col text-xs" data-testid="hermes-info-work">
        <ul className="flex flex-col">
          {subagents.map(sub)}
          {processes.map(proc)}
        </ul>
        {finished && (
          <button type="button" className="self-start rounded-sm px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline" data-hermes-panel-clear onClick={() => workMemory.hideFinished(s.id, work)}>
            {t("work.clear")}
          </button>
        )}
      </div>
    )
  }

  function fileIcon(path: string) {
    const kind = mediaKind(path)
    if (kind === "image") return ImageIcon
    if (kind === "html") return FileCodeIcon
    return /\.(md|markdown|txt)$/i.test(path) ? FileTextIcon : FileIcon
  }


  function Files() {
    const t = useT(ctx)
    const s = useActive()
    if (!s) return null
    const { agent, id } = s
    const chat = agent.chats.get(id)
    const files = chat ? agentFiles(chat.state.items) : []
    if (!files.length) return null
    const menuFor = (f: AgentFile): MenuItem[] => [
      { label: t("files.open"), icon: ExternalLinkIcon, onSelect: () => void agent.openAgentFile(id, f.path) },
      { label: t("files.showInChat"), icon: MessageSquareIcon, onSelect: () => agent.revealItem(id, f.itemId) },
      { type: "separator" },
      ...(agent.remote ? [] : [{ label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => void agent.openFolder(mediaFolder(f.path)) }]),
      { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, f.path, "pathCopied") },
    ]
    return (
      <ul className="flex flex-col text-xs" data-testid="hermes-info-files">
        {files.map((f) => {
          const Icon = fileIcon(f.path)
          const folder = mediaName(mediaFolder(f.path))
          return (
            <li key={f.path}>
              <Tip content={`${f.path}\n${t("files.hint")}`}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sidebar-accent"
                  data-hermes-panel-file={f.path}
                  onClick={() => void agent.openAgentFile(id, f.path)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    ctx.ui.contextMenu(e, menuFor(f))
                  }}
                >
                  <Icon className="size-3.5 shrink-0 opacity-60" />
                  <span className="min-w-0 flex-1 truncate">{mediaName(f.path)}</span>
                  {folder && <span className="max-w-[40%] shrink truncate text-muted-foreground">{folder}</span>}
                </button>
              </Tip>
            </li>
          )
        })}
      </ul>
    )
  }

  return { SessionInfo, Work, Files }
}
