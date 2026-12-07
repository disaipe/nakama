import { useEffect, useSyncExternalStore, type MouseEvent } from "react"
import { useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, FolderOpenIcon } from "lucide-react"

import { CHAT_PAGE, isDraft, type Agent } from "./agent.ts"
import { InfoRow } from "@nakama/agent-chat/chat-actions.tsx"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { AgentFileList, StatsRows, WorkList } from "@nakama/agent-chat/info-sections.tsx"
import { agentFileMenu } from "@nakama/agent-chat/agent-file-menu.ts"
import type { Profiles } from "./profiles.ts"
import { agentFiles, type AgentFile } from "./session-stats.ts"
import { timeFormatOf, timeStamp } from "@nakama/agent-chat/time-stamp.ts"
import { workMemory } from "@nakama/agent-chat/work.ts"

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
    const row = agent.row(id)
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
        <StatsRows
          ctx={ctx}
          stats={agent.statsOf(id)}
          live={{ model: st?.model ?? null, provider: st?.provider ?? null, reasoning: st?.reasoning ?? null, usage: st?.usage ?? null }}
          lastActive={row?.lastActive ?? null}
          when={when}
          available={agent.statsAvailable}
        />
        {row?.cwd && (
          <div data-hermes-info="cwd">
            <InfoRow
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
          <InfoRow label={t("info.id")} value={shortId} title={`${id}\n${t("info.copyId")}`} mono onClick={(e) => (e.preventDefault(), void copyText(ctx, id))} />
        </div>
      </div>
    )
  }

  function Work() {
    const s = useActive()
    if (!s) return null
    return <WorkList ctx={ctx} id={s.id} work={s.agent.workOf(s.id)} testId="hermes-info-work" />
  }

  function Files() {
    const t = useT(ctx)
    const s = useActive()
    if (!s) return null
    const { agent, id } = s
    const chat = agent.chats.get(id)
    const files = chat ? agentFiles(chat.state.items) : []
    const menuFor = (f: AgentFile): MenuItem[] =>
      agentFileMenu(t, f.path, {
        open: () => void agent.openAgentFile(id, f.path),
        reveal: () => agent.revealItem(id, f.itemId),
        openFolder: agent.remote ? undefined : (folder) => void agent.openFolder(folder),
        copyPath: () => void copyText(ctx, f.path, "pathCopied"),
      })
    return <AgentFileList ctx={ctx} files={files} testId="hermes-info-files" onOpen={(f) => void agent.openAgentFile(id, f.path)} menu={menuFor} />
  }

  return { SessionInfo, Work, Files }
}
