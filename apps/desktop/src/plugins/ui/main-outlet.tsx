import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { PagePlaceContext, type PagePlace } from "@nakama/plugin-api"

import { currentPage, FILE_PAGE, pages, pluginInfoId, PLUGINS_PAGE } from "../host"
import { FilePage } from "@/file-page/file-page"
import type { Group, Tab } from "../tabs"
import { PluginBoundary } from "./plugin-boundary"
import { PluginInfoPage } from "./plugin-info-page"
import { PluginManagerPage } from "./plugin-manager-page"
import { useStore } from "@/lib/use-store"

/**
 * Страница группы вкладок: главная, менеджер плагинов, описание плагина или страница плагина.
 * Странице плагина ядро даёт её место (`PagePlaceContext`): ресурс своей вкладки, группу и фокус.
 * Без вкладок в левой группе показывается страница пространства по умолчанию (`currentPage`) или главная.
 */
export function GroupOutlet({
  group,
  tab,
  focused,
  leftPage,
  home,
}: {
  group: Group
  tab: Tab | null
  focused: boolean
  /** Страница левой группы: правая копия той же страницы не главная (`PagePlace.primary`). */
  leftPage: string | null
  home?: React.ReactNode
}) {
  const { t } = useTranslation()
  const fallback = useStore(currentPage)
  const all = useStore(pages)
  const page = tab ? tab.page : group === 0 ? fallback : null
  const resource = tab?.resource ?? null
  const primary = group === 0 || page !== leftPage
  const place = useMemo<PagePlace>(() => ({ resource, group, focused, primary }), [resource, group, focused, primary])

  if (page === null) return <>{home}</>
  if (page === PLUGINS_PAGE) return <PluginManagerPage />
  if (page === FILE_PAGE) return resource ? <FilePage key={resource} path={resource} focused={focused} /> : null
  const infoId = pluginInfoId(page)
  if (infoId) return <PluginInfoPage key={infoId} pluginId={infoId} />

  const entry = all.find((p) => p.key === page)
  if (!entry) return <p className="text-sm text-muted-foreground">{t("plugins.pageUnavailable")}</p>
  const Page = entry.component
  return (
    <PluginBoundary key={entry.key} pluginId={entry.pluginId}>
      <PagePlaceContext.Provider value={place}>
        <div data-plugin-page={entry.key} className="flex min-h-0 flex-1 flex-col">
          <Page />
        </div>
      </PagePlaceContext.Provider>
    </PluginBoundary>
  )
}
