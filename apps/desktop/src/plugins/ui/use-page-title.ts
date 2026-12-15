import { useTranslation } from "react-i18next"

import { useStore } from "@/lib/use-store"
import { currentPage, navigationRevision, pages, FILE_PAGE, resolveLabel } from "../host"

/** Заголовок открытой страницы для breadcrumb. */
export function useCurrentPageTitle(fallback: string): string {
  const { t } = useTranslation()
  const page = useStore(currentPage)
  const all = useStore(pages)
  useStore(navigationRevision) // заголовок-функция могла измениться при повторном open()
  if (page === FILE_PAGE) return t("file.title")
  const entry = all.find((p) => p.key === page)
  return entry ? resolveLabel(entry.pluginId, entry.title) : fallback
}
