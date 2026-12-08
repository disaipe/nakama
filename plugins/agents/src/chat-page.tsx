import { useSyncExternalStore } from "react"
import { usePagePlace, useSetting, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"

import { RemoteFolderDialog } from "@nakama/agent-chat/hermes/remote-folder.tsx"

import { AgentsPage } from "./agents-page.tsx"
import { SkillsPage } from "./skills-page.tsx"
import { AgentBanner, ChatView, NewSession, UnloadedNotice } from "./chat-view.tsx"
import { NEW_RESOURCE, splitKey, type AgentsStore } from "./store.ts"

/** Высота страницы: окно без верхней полосы и отступов области. */
const fullHeight = "h-[calc(100svh-var(--app-header)-2rem)]"

export function createChatPage(ctx: PluginContext, store: AgentsStore) {
  return function ChatPage() {
    useSyncExternalStore(store.subscribe, () => store.revision)
    const { resource, primary } = usePagePlace()
    const [wide] = useSetting(ctx, "wide", false)
    // Ключ сессии `<агент>/<id>`; прежний ключ без агента ждёт переноса вкладки (`migrate`).
    const sid = resource && resource !== NEW_RESOURCE ? resource : null
    const agent = sid ? (splitKey(sid)?.agent ?? null) : (store.active?.id ?? null)
    if (sid && !agent) return null
    return (
      <div data-testid="agents-page" data-mode={sid ? "chat" : "new"} data-session={sid ?? undefined} className={cn("flex min-h-0 flex-col gap-2", fullHeight)}>
        <div className={cn(!(sid && wide) && "mx-auto w-full max-w-3xl")}>
          <AgentBanner ctx={ctx} store={store} agent={agent} />
        </div>
        {sid && store.isHeld(sid) ? (
          <UnloadedNotice ctx={ctx} store={store} sid={sid} />
        ) : sid ? (
          <ChatView key={sid} ctx={ctx} store={store} sid={sid} />
        ) : (
          <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
            <NewSession key={store.newFormKey} ctx={ctx} store={store} />
          </div>
        )}
        {/* Окно выбора папки на хосте одно на приложение: его рисует главная копия страницы. */}
        {primary && <RemoteFolderDialog ctx={ctx} asks={store.hermes.folders} />}
      </div>
    )
  }
}

/** Страница «Агенты»: каталог, установка, свои команды. */
export function createAgentsPage(ctx: PluginContext, store: AgentsStore) {
  return function AgentsListPage() {
    return <AgentsPage ctx={ctx} store={store} />
  }
}

/** Страница «Навыки»: опись навыков агентов компьютера. */
export function createSkillsPage(ctx: PluginContext) {
  return function SkillsListPage() {
    return <SkillsPage ctx={ctx} />
  }
}
