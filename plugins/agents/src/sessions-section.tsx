import { useSyncExternalStore } from "react"
import { sidebarPx, useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { FolderIcon, MessageSquareIcon } from "lucide-react"

import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { CHAT_PAGE, folderName, groupByCwd, type AgentsStore } from "./store.ts"

/** Сессии агента по папкам (`cwd`), новые сверху; щелчок: вкладка, правый щелчок: меню. */
export function createSessionsSection(ctx: PluginContext, store: AgentsStore) {
  return function SessionsSection() {
    const t = useT(ctx)
    useSyncExternalStore(store.subscribe, () => store.revision)
    useSyncExternalStore(
      (fn) => ctx.tabs.subscribe(fn),
      () => ctx.tabs.active(CHAT_PAGE),
    )
    const active = ctx.tabs.active(CHAT_PAGE)
    if (!store.connected) {
      return <p className="px-2 py-1 text-xs text-muted-foreground">{store.connecting ? t("connect.starting") : t("connect.closed")}</p>
    }
    const groups = groupByCwd(store.sessions)
    return (
      <div className="flex min-w-0 flex-col" data-testid="agents-sessions">
        {store.sessionsLoading && groups.length === 0 && (
          <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            {t("list.loading")}
          </div>
        )}
        {store.sessionsError && <p className="px-2 py-1 text-xs break-words text-destructive">{store.sessionsError}</p>}
        {!store.sessionsLoading && groups.length === 0 && !store.sessionsError && <p className="px-2 py-1 text-xs text-muted-foreground">{t("list.empty")}</p>}
        {groups.map((g) => (
          <div key={g.cwd} className="flex min-w-0 flex-col" data-cwd={g.cwd}>
            <div className="flex min-w-0 items-center gap-1.5 px-2 pt-2 pb-0.5 text-xs font-medium text-muted-foreground" title={g.cwd}>
              <FolderIcon className="size-3.5 shrink-0" />
              <span className="truncate">{folderName(g.cwd)}</span>
            </div>
            {g.sessions.map((s) => {
              const title = s.title || t("untitled")
              const busy = (store.chats.get(s.sessionId)?.inflight ?? 0) > 0
              return (
                <button
                  key={s.sessionId}
                  type="button"
                  data-session={s.sessionId}
                  data-active={active === s.sessionId || undefined}
                  title={title}
                  style={{ paddingLeft: sidebarPx(24) }}
                  className={cn(
                    "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                    active === s.sessionId && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                  )}
                  onClick={() => store.openTab(s.sessionId)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    ctx.ui.contextMenu(e, [
                      { label: t("menu.copyFolder"), onSelect: () => void copyText(ctx, s.cwd, "copied") },
                      { label: t("menu.copyId"), onSelect: () => void copyText(ctx, s.sessionId, "copied") },
                      { type: "separator" },
                      { label: t("delete.menu"), danger: true, onSelect: () => void store.remove(s.sessionId) },
                    ])
                  }}
                >
                  {busy ? <Spinner className="size-3.5 shrink-0" /> : <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="truncate">{title}</span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    )
  }
}
