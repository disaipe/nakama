import { useSyncExternalStore } from "react"
import type { PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"

import { CHAT_PAGE, isDraft } from "./agent.ts"
import { ChatView, ConnectionBanner, NewChat } from "./chat-view.tsx"
import type { FolderAsk } from "./folder-ask.ts"
import type { Profiles } from "./profiles.ts"
import { MediaViewer } from "./media-viewer.tsx"
import { RemoteFolderDialog } from "./remote-folder.tsx"

/** Высота страницы: окно без верхней полосы и отступов области. */
const fullHeight = "h-[calc(100svh-var(--app-header)-2rem)]"

export function createChatPage(ctx: PluginContext, profiles: Profiles, folders: FolderAsk) {
  return function ChatPage() {
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    const resource = useSyncExternalStore(ctx.tabs.subscribe, () => ctx.tabs.active(CHAT_PAGE))
    // Вкладка знает свой профиль; без вкладки — профиль секции «Сессии».
    const { agent, id } = resource ? profiles.forResource(resource) : { agent: profiles.current, id: null }
    useSyncExternalStore(agent.subscribe, () => agent.revision)
    const banner = <ConnectionBanner ctx={ctx} agent={agent} title={profiles.connectionTitle(agent.connection)} />
    const dialog = <RemoteFolderDialog ctx={ctx} asks={folders} />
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
        <ChatView key={resource} ctx={ctx} agent={agent} id={id} />
        {dialog}
        <MediaViewer ctx={ctx} agent={agent} />
      </div>
    )
  }
}
