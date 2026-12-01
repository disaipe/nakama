import { useTranslation } from "react-i18next"

import { useStore } from "@/lib/use-store"
import { currentPage, navigationRevision, pages, pluginInfoId, plugins, FILE_PAGE, PLUGINS_PAGE, resolveLabel } from "../host"

/** Заголовок открытой страницы для breadcrumb. */
export function useCurrentPageTitle(fallback: string): string {
  const { t } = useTranslation()
  const page = useStore(currentPage)
  const all = useStore(pages)
  const list = useStore(plugins)
  useStore(navigationRevision) // заголовок-функция могла измениться при повторном open()
  if (page === PLUGINS_PAGE) return t("plugins.title")
  if (page === FILE_PAGE) return t("file.title")
  const infoId = pluginInfoId(page)
  if (infoId) return list.find((p) => p.id === infoId)?.manifest?.name ?? infoId
  const entry = all.find((p) => p.key === page)
  return entry ? resolveLabel(entry.pluginId, entry.title) : fallback
}
