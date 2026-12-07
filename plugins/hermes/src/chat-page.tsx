import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { usePagePlace, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"

import { isDraft, type Agent } from "./agent.ts"
import { ChatView, ConnectionBanner, NewChat } from "./chat-view.tsx"
import type { FolderAsk } from "@nakama/agent-chat/hermes/folder-ask.ts"
import type { Profiles } from "./profiles.ts"
import { FilePane } from "./media-viewer.tsx"
import { RemoteFolderDialog } from "@nakama/agent-chat/hermes/remote-folder.tsx"

/** Высота страницы: окно без верхней полосы и отступов области. */
const fullHeight = "h-[calc(100svh-var(--app-header)-2rem)]"

export function createChatPage(ctx: PluginContext, profiles: Profiles, folders: FolderAsk) {
  /** Чат и справа панель открытого файла (`agent.fileOf`); развёрнутая панель скрывает чат, не размонтируя его. */
  function ChatWithFile({ agent, id, resource }: { agent: Agent; id: string; resource: string }) {
    const row = useRef<HTMLDivElement>(null)
    const [area, setArea] = useState(0)
    const file = agent.fileOf(id)
    useLayoutEffect(() => {
      const el = row.current
      if (!el) return
      // Без зазора между чатом и панелью (`ml-3` панели).
      const measure = () => setArea(Math.max(0, el.clientWidth - 12))
      measure()
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      return () => ro.disconnect()
    }, [])
    return (
      <div ref={row} className="flex min-h-0 flex-1" data-hermes-split={file ? (file.full ? "file" : "both") : "chat"}>
        <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-2", file?.full && "hidden")}>
          <ChatView key={resource} ctx={ctx} agent={agent} id={id} />
        </div>
        {/* Место панели есть всегда: смена набора детей строки пересчитывает стили всего чата (секунды на длинной сессии). */}
        <div className={file ? "contents" : "hidden"}>
          {file && area > 0 && <FilePane key={`${id}\0${file.rev}`} ctx={ctx} agent={agent} id={id} file={file} area={area} />}
        </div>
      </div>
    )
  }

  return function ChatPage() {
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    // Ресурс своей группы: в разделённой области две копии страницы показывают разные сессии.
    const { resource, primary } = usePagePlace()
    // Вкладка знает свой профиль; без вкладки: профиль секции «Сессии».
    const { agent, id } = resource ? profiles.forResource(resource) : { agent: profiles.current, id: null }
    useSyncExternalStore(agent.subscribe, () => agent.revision)
    const banner = <ConnectionBanner ctx={ctx} agent={agent} title={profiles.connectionTitle(agent.connection)} />
    // Окно выбора папки одно на приложение: его рисует главная копия страницы.
    const dialog = primary ? <RemoteFolderDialog ctx={ctx} asks={folders} /> : null
    if (!resource || !id || isDraft(resource)) {
      return (
        <div data-testid="hermes-page" data-mode="new" data-profile={agent.profile ?? undefined}
          data-connection={agent.connection} className={cn("mx-auto flex w-full max-w-3xl flex-col gap-3", fullHeight)}>
          {banner}
          <NewChat key={resource ?? ""} ctx={ctx} agent={agent} draft={resource} />
          {dialog}
        </div>
      )
    }
    return (
      <div
        data-testid="hermes-page"
        data-mode="chat"
        data-session={id}
        data-profile={agent.profile ?? undefined}
        data-connection={agent.connection}
        className={cn("flex min-h-0 flex-col gap-2", fullHeight)}
      >
        {banner}
        <ChatWithFile agent={agent} id={id} resource={resource} />
        {dialog}
      </div>
    )
  }
}
