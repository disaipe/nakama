import { useSyncExternalStore } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { CopyIcon, HashIcon } from "lucide-react"

import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { SessionTree } from "@nakama/agent-chat/session-tree-view.tsx"
import { CHAT_PAGE, type AgentsStore } from "./store.ts"

/**
 * Секция «Сессии»: общее дерево пакета (как у hermes): группы по папкам, поиск, «Вид», закрепление
 * и своё имя (хранит плагин), крутилка хода, точки «ждёт ответа» и «новый ответ».
 */
export function createSessionsSection(ctx: PluginContext, store: AgentsStore) {
  return function SessionsSection() {
    const t = useT(ctx)
    useSyncExternalStore(store.subscribe, () => store.revision)
    const active = useSyncExternalStore(
      (fn) => ctx.tabs.subscribe(fn),
      () => ctx.tabs.active(CHAT_PAGE),
    )
    const sessions = store.treeSessions()
    const notice = !store.connected ? (
      <p className="px-2 py-1 text-xs text-muted-foreground" data-tree-notice="">
        {store.connecting ? t("connect.starting") : t("connect.closed")}
      </p>
    ) : store.sessionsError ? (
      <p className="px-2 py-1 text-xs break-words text-destructive">{store.sessionsError}</p>
    ) : store.sessionsLoading && sessions.length === 0 ? (
      <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
        <Spinner className="size-3.5" />
        {t("list.loading")}
      </div>
    ) : null
    return (
      <SessionTree
        ctx={ctx}
        testPrefix="agents"
        sessions={sessions}
        active={active}
        renaming={store.renaming}
        statusOf={(s) => store.statusOf(s.id)}
        isOpen={(id) => store.isOpen(id)}
        query={store.query}
        onQuery={(q) => store.setQuery(q)}
        view={store.view}
        notice={notice}
        emptyText={t("list.empty")}
        actions={{
          open: (id, how) => store.openTab(id, how),
          startRename: (id) => store.startRename(id),
          rename: (id, title) => store.rename(id, title),
          setPinned: (id, pinned) => store.setPinned(id, pinned),
          setUnread: (id, unread) => store.setUnread(id, unread),
          remove: (id) => void store.remove(id),
          newIn: (cwd) => store.newIn(cwd),
          extraMenu: (id) => [
            { label: t("menu.copyFolder"), icon: CopyIcon, onSelect: () => void copyText(ctx, store.cwdOf(id) ?? "", "copied") },
            { label: t("menu.copyId"), icon: HashIcon, onSelect: () => void copyText(ctx, id, "copied") },
          ],
        }}
      />
    )
  }
}
