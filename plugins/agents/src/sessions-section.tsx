import { useState, useSyncExternalStore } from "react"
import { cn } from "cn"
import { useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { ArchiveIcon, ArchiveRestoreIcon, BotIcon, CopyIcon, EyeIcon, HashIcon, PowerOffIcon } from "lucide-react"

import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { moveToLaneMenu, moveToProjectMenu } from "@nakama/agent-chat/hermes/project-menu.ts"
import { projectOf } from "@nakama/agent-chat/session-tree.ts"
import { SessionTree, type SessionTreeProjects } from "@nakama/agent-chat/session-tree-view.tsx"
import { AgentIcon } from "@nakama/agent-chat/agent-icon.tsx"
import { agentIconComponent } from "./agent-icon-menu.ts"
import { hermesIconTag, isHermes } from "./hermes-driver.ts"
import { ProjectSettingsDialog } from "./project-settings.tsx"
import type { QueueHost } from "./queue/host.ts"
import { CHAT_PAGE, splitKey, type AgentsStore, type AgentTreeSession } from "./store.ts"

/**
 * Секция «Сессии»: общее дерево пакета (как у hermes): сессии всех агентов, группы по папкам,
 * поиск, «Вид» (фильтр по агентам), закрепление и своё имя (хранит плагин), крутилка хода,
 * точки «ждёт ответа» и «новый ответ», значок агента в строке (если агентов несколько).
 */
export function createSessionsSection(ctx: PluginContext, store: AgentsStore, queue: QueueHost) {
  return function SessionsSection() {
    const t = useT(ctx)
    // «Настройки проекта…» из меню группы: ключ проекта Hermes.
    const [settingsFor, setSettingsFor] = useState<string | null>(null)
    useSyncExternalStore(store.subscribe, () => store.revision)
    const active = useSyncExternalStore(
      (fn) => ctx.tabs.subscribe(fn),
      () => ctx.tabs.active(CHAT_PAGE),
    )
    const sessions = store.treeSessions(active)
    const many = store.agents.length > 1
    const [mono] = useSetting(ctx, "monoAgentIcons", false)
    const hidden = store.hiddenShown()
    // Ошибки запуска и чтения списка у каждого агента; «Запуск…», пока список пуст.
    const errors = store.agents.flatMap((a) => {
      const c = store.conns.get(a.id)
      const reason = c?.connectError ?? (c?.status?.state === "failed" ? (c.status.reason ?? "") : c?.sessionsError)
      return reason != null && !hidden.includes(a.id) ? [{ id: a.id, text: many ? `${a.name}: ${reason}` : reason }] : []
    })
    const loading = sessions.length === 0 && (store.anyConnecting || store.agents.some((a) => store.conns.get(a.id)?.sessionsLoading))
    const notice =
      !store.anyConnected && !store.anyConnecting && !errors.length ? (
        <p className="px-2 py-1 text-xs text-muted-foreground" data-tree-notice="">
          {t("connect.closed")}
        </p>
      ) : errors.length || loading ? (
        <>
          {errors.map((e) => (
            <p key={e.id} className="px-2 py-1 text-xs break-words text-destructive" data-tree-error={e.id}>
              {e.text}
            </p>
          ))}
          {loading && (
            <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground" data-tree-notice="">
              <Spinner className="size-3.5" />
              {store.anyConnecting ? t("connect.starting") : t("list.loading")}
            </div>
          )}
        </>
      ) : null
    // «Вид» → «Показать архив» (сессии в архиве плагина) и «Агенты»: флажок на агента и «Показать все».
    const archived = store.archivedCount()
    const archiveItems: MenuItem[] = archived || store.view.showArchive() ? [{ label: t("view.archive", { count: archived }), icon: ArchiveIcon, checked: store.view.showArchive(), onSelect: () => store.view.setShowArchive(!store.view.showArchive()) }] : []
    const viewItems: MenuItem[] = many
      ? [
          ...archiveItems,
          {
            label: t("view.agents"),
            icon: BotIcon,
            items: [
              ...store.agents.map((a) => ({
                label: a.name,
                icon: agentIconComponent(a.source, a.name, hermesIconTag(a)),
                checked: !hidden.includes(a.id),
                onSelect: () => store.setAgentHidden(a.id),
              })),
              { type: "separator" as const },
              { label: t("view.agentsAll"), icon: EyeIcon, disabled: !hidden.length, onSelect: () => store.showAllAgents() },
            ],
          },
        ]
      : archiveItems
    const badge = (s: AgentTreeSession) => {
      if (!many) return null
      const info = store.info(s.agent)
      // Монохромные: логотип серый и приглушённый, у активной строки в цвете.
      return (
        <span
          data-tree-agent={s.agent}
          data-mono={mono || undefined}
          className={cn("inline-grid shrink-0", mono && "opacity-55 grayscale transition-[opacity,filter] in-data-active:opacity-100 in-data-active:grayscale-0")}
        >
          <AgentIcon source={info?.source} name={info?.name ?? ""} tag={hermesIconTag(info)} className="size-4" />
        </span>
      )
    }
    // Проекты Hermes (хранит Hermes): правка из меню группы, новый проект у поиска.
    const grouping = store.treeGrouping()
    const host = store.projectHost
    const projects: SessionTreeProjects | undefined = host
      ? {
          renaming: store.renamingProject,
          startRename: (key) => store.startRenameProject(key),
          rename: (key, name) => void store.renameProject(key, name),
          create: () => void store.createProject(),
          ops: (p) => {
            const ops = store.hermesProjects(p.key)
            return {
              setLook: (look) => void ops?.setLook(p.key, look),
              openFolder: ops?.canOpenFolder ? (path) => void ops.openFolder(path) : undefined,
              copyPath: (path) => void copyText(ctx, path, "pathCopied"),
              setPrimary: (path) => void ops?.setPrimary(p.key, path),
              removeFolder: (path) => void ops?.removeFolder(p.key, path),
              addFolder: () => void ops?.addFolder(p.key),
              openSettings: () => setSettingsFor(p.key),
              archive: () => void ops?.archive(p.key),
              remove: () => p.hermes && void ops?.remove(p.hermes),
            }
          },
        }
      : undefined
    return (
      <>
        {settingsFor && <ProjectSettingsDialog ctx={ctx} store={store} queue={queue} target={{ project: settingsFor }} onClose={() => setSettingsFor(null)} />}
        <SessionTree
          ctx={ctx}
          testPrefix="agents"
          sessions={sessions}
          active={active}
          renaming={store.renaming}
          statusOf={(s) => store.statusOf(s.id)}
          statusHint={(s) => (store.lostOf(s.id).length ? ctx.i18n.t("tree.dot.lost") : null)}
          isOpen={(id) => store.isOpen(id)}
          query={store.query}
          onQuery={(q) => store.setQuery(q)}
          view={store.view}
          viewItems={viewItems}
          filtered={hidden.length > 0}
          rowBadge={badge}
          quiet={mono}
          grouping={grouping}
          projects={projects}
          sources={store.knownSources()}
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
              ...(store.sessionHooks.menu?.(id) ?? []),
              ...moveToProjectMenu(t, store.projectsFor(id), projectOf(grouping.projects, store.cwdOf(id) ?? "")?.key ?? null, (p) => void store.moveToProject(id, p)),
              ...(isHermes(splitKey(id)?.agent) ? moveToLaneMenu(t, projectOf(grouping.projects, store.cwdOf(id) ?? "")?.lanes ?? [], store.cwdOf(id) ?? "", (path) => void store.moveToFolder(id, path)) : []),
              ...(store.isArchived(id)
                ? [{ label: t("menu.unarchive"), icon: ArchiveRestoreIcon, onSelect: () => store.unarchive(id) }]
                : store.canArchive(id)
                  ? [{ label: t("menu.archive"), icon: ArchiveIcon, onSelect: () => void store.archive(id) }]
                  : []),
              { label: t("menu.copyFolder"), icon: CopyIcon, onSelect: () => void copyText(ctx, store.cwdOf(id) ?? "", "copied") },
              { label: t("menu.copyId"), icon: HashIcon, onSelect: () => void copyText(ctx, splitKey(id)?.sid ?? id, "copied") },
              ...(store.canUnload(id)
                ? [{ label: t("menu.unload"), icon: PowerOffIcon, disabled: store.unloadBlocked(id), onSelect: () => void store.unload(id) }]
                : []),
            ],
          }}
        />
      </>
    )
  }
}
