import { useEffect, useSyncExternalStore, type MouseEvent } from "react"
import { useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, FolderOpenIcon } from "lucide-react"

import { InfoMeter, InfoRow } from "@nakama/agent-chat/chat-actions.tsx"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import type { AgentFile } from "@nakama/agent-chat/hermes/session-stats.ts"
import { AgentFileList, StatsRows, WorkList } from "@nakama/agent-chat/info-sections.tsx"
import { agentFileMenu } from "@nakama/agent-chat/agent-file-menu.ts"
import { timeFormatOf, timeStamp } from "@nakama/agent-chat/time-stamp.ts"
import { TipBody } from "@nakama/agent-chat/tip-body.tsx"
import { workMemory } from "@nakama/agent-chat/work.ts"
import { CHAT_PAGE, NEW_RESOURCE, splitKey, type AgentsStore } from "./store.ts"

/** Сессия активной вкладки чата (форма новой сессии и прежний ключ без агента: `null`). */
export function activeSession(ctx: PluginContext): string | null {
  const resource = ctx.tabs.active(CHAT_PAGE)
  return resource && resource !== NEW_RESOURCE && splitKey(resource) ? resource : null
}

/** Пока идёт ход Hermes, контекст и токены растут: перечитывать (событий о них по ходу нет). */
const STATS_POLL_MS = 5000

/** Есть ли что показать в секциях «Фоновая работа» и «Файлы агента» (для `visible`). */
export function panelContent(ctx: PluginContext, store: AgentsStore) {
  const key = activeSession(ctx)
  if (!key) return { work: false, files: false }
  const visible = workMemory.visible(key, store.workSource.workOf(key))
  return { work: visible.subagents.length + visible.processes.length > 0, files: store.agentFilesOf(key).length > 0 }
}

/** Короткая запись числа токенов: 12 345 → 12,3K. */
function tokens(n: number, lang: string): string {
  return new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: 1 }).format(n)
}

/**
 * Правая панель чата «Сессия» (как у Hermes в пределах ACP): агент, название, модель,
 * рассуждение, контекст (`usage_update`), папка и id. Модель и уровень из настроек сессии.
 */
export function createSessionInfo(ctx: PluginContext, store: AgentsStore) {
  return function SessionInfo() {
    const t = useT(ctx)
    useSyncExternalStore(store.subscribe, () => store.revision)
    const key = useSyncExternalStore(ctx.tabs.subscribe, () => activeSession(ctx))
    const hermes = !!key && store.isHermesSession(key)
    const running = !!key && !!store.chats.get(key)?.state.running
    const connected = !!key && !!store.connOf(key)?.connected
    const timeFormat = timeFormatOf(useSetting(ctx, "timeFormat", "24h")[0])
    // Счётчики Hermes (`session.stats`): при открытии и во время хода.
    useEffect(() => {
      if (!key || !hermes || !connected) return
      void store.refreshStats(key)
      if (!running) return
      const timer = setInterval(() => void store.refreshStats(key), STATS_POLL_MS)
      return () => clearInterval(timer)
    }, [key, hermes, running, connected])
    if (!key) return null
    const k = splitKey(key)!
    const s = store.chats.get(key)?.state ?? null
    const agent = store.info(k.agent)
    const cwd = store.cwdOf(key)
    const openFolder = store.folderOpener(key)
    const lang = ctx.i18n.language
    const menu = (items: MenuItem[]) => (e: MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, items)
    }
    const shortId = k.sid.length > 18 ? `${k.sid.slice(0, 10)}…${k.sid.slice(-4)}` : k.sid
    const home = /^\/home\/[^/]+/.exec(cwd ?? "")?.[0]
    const shownCwd = cwd ? (home ? `~${cwd.slice(home.length)}` : cwd) : ""
    const usage = s?.usage ?? null
    const share = usage?.contextLength ? usage.contextTokens / usage.contextLength : null
    const title = store.titleOf(key)
    return (
      <div className="flex flex-col text-xs" data-testid="agents-info-session" data-session={key}>
        {agent && (
          <div data-hermes-info="agent">
            <InfoRow label={t("info.agent")} value={agent.name} />
          </div>
        )}
        {title && (
          <div data-hermes-info="title">
            <InfoRow label={t("info.titleRow")} value={title} title={title} />
          </div>
        )}
        {hermes ? (
          <StatsRows
            ctx={ctx}
            stats={store.statsOf(key)}
            live={{ model: s?.model ?? null, provider: (s as { provider?: string | null } | null)?.provider ?? null, reasoning: s?.reasoning ?? null, usage: s?.usage ?? null }}
            lastActive={store.lastActiveOf(key)}
            when={(sec) => timeStamp(sec, Date.now() / 1000, lang, timeFormat)}
            available={store.statsAvailable(key)}
          />
        ) : (
          <>
        {s?.model && (
          <div data-hermes-info="model">
            <InfoRow label={t("info.model")} value={s.model} mono />
          </div>
        )}
        {s?.reasoning && (
          <div data-hermes-info="reasoning">
            <InfoRow label={t("info.reasoning")} value={s.reasoning} />
          </div>
        )}
        <div data-hermes-info="context">
          {usage ? (
            <InfoRow
              label={t("info.context")}
              value={
                usage.contextLength
                  ? `${tokens(usage.contextTokens, lang)} / ${tokens(usage.contextLength, lang)} (${Math.round((share ?? 0) * 100)}%)`
                  : tokens(usage.contextTokens, lang)
              }
            />
          ) : (
            <InfoRow label={t("info.context")} value={t("info.unknown")} title={t("info.contextUnknown")} />
          )}
          {share !== null && <InfoMeter label={t("info.context")} share={share} />}
        </div>
          </>
        )}
        {cwd && (
          <div data-hermes-info="cwd">
            <InfoRow
              label={t("info.cwd")}
              value={shownCwd}
              title={cwd}
              mono
              onClick={menu([
                ...(openFolder ? [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => openFolder(cwd) }] : []),
                { label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, cwd, "pathCopied") },
              ])}
            />
          </div>
        )}
        <div data-hermes-info="id">
          <InfoRow label={t("info.id")} value={shortId} title={<TipBody ctx={ctx} title={k.sid} actions={[{ how: "click", text: t("info.copyId") }]} />} mono onClick={(e) => (e.preventDefault(), void copyText(ctx, k.sid))} />
        </div>
      </div>
    )
  }
}

/** «Фоновая работа» сессии активной вкладки (у Hermes: субагенты и процессы, как стек над полем ввода). */
export function createWorkSection(ctx: PluginContext, store: AgentsStore) {
  return function Work() {
    useSyncExternalStore(store.subscribe, () => store.revision)
    const key = useSyncExternalStore(ctx.tabs.subscribe, () => activeSession(ctx))
    if (!key) return null
    return <WorkList ctx={ctx} id={key} work={store.workSource.workOf(key)} testId="agents-info-work" />
  }
}

/** «Файлы агента»: `MEDIA:` из ответов загруженной истории (как у Hermes). */
export function createFilesSection(ctx: PluginContext, store: AgentsStore) {
  return function Files() {
    const t = useT(ctx)
    useSyncExternalStore(store.subscribe, () => store.revision)
    const key = useSyncExternalStore(ctx.tabs.subscribe, () => activeSession(ctx))
    if (!key) return null
    const host = store.mediaHost(key)
    const open = (f: AgentFile) => host.openMedia?.(f.path)
    const menu = (f: AgentFile): MenuItem[] =>
      agentFileMenu(t, f.path, {
        open: () => open(f),
        reveal: () => store.revealItem(key, f.itemId),
        openFolder: host.openFolder,
        copyPath: () => void copyText(ctx, f.path, "pathCopied"),
      })
    return <AgentFileList ctx={ctx} files={store.agentFilesOf(key)} testId="agents-info-files" onOpen={open} menu={menu} />
  }
}
