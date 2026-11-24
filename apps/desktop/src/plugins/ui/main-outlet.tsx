import { useTranslation } from "react-i18next"

import { currentPage, pages, pluginInfoId, PLUGINS_PAGE } from "../host"
import { PluginBoundary } from "./plugin-boundary"
import { PluginInfoPage } from "./plugin-info-page"
import { PluginManagerPage } from "./plugin-manager-page"
import { useStore } from "@/lib/use-store"

/** Основная область: главная, менеджер плагинов, описание плагина или страница плагина. */
export function MainOutlet({ home }: { home: React.ReactNode }) {
  const { t } = useTranslation()
  const page = useStore(currentPage)
  const all = useStore(pages)

  if (page === null) return <>{home}</>
  if (page === PLUGINS_PAGE) return <PluginManagerPage />
  const infoId = pluginInfoId(page)
  if (infoId) return <PluginInfoPage key={infoId} pluginId={infoId} />

  const entry = all.find((p) => p.key === page)
  if (!entry) return <p className="text-sm text-muted-foreground">{t("plugins.pageUnavailable")}</p>
  const Page = entry.component
  return (
    <PluginBoundary key={entry.key} pluginId={entry.pluginId}>
      <div data-plugin-page={entry.key} className="flex min-h-0 flex-1 flex-col">
        <Page />
      </div>
    </PluginBoundary>
  )
}
