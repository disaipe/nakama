import type { SidebarItemSlot } from "@nakama/plugin-api"

import { useStore } from "@/lib/use-store"
import { activeSpace, isItemVisible, itemBadge, navigationRevision, resolveLabel, sectionsRevision, selectedSpace, sidebarItems, spaces } from "../host"

/**
 * Видимые пункты плагинов одного места панели по порядку: открытое пространство, `visible()`.
 * Перерисовка при смене пунктов, страницы, пространства и по `ctx.sidebar.refresh()`.
 */
export function usePluginItems(slot: SidebarItemSlot) {
  const all = useStore(sidebarItems)
  useStore(selectedSpace)
  useStore(spaces)
  useStore(navigationRevision)
  useStore(sectionsRevision)
  const space = activeSpace()
  // Подписи пересчитываются при каждой отрисовке (useTranslation перерисует при смене языка).
  return all
    .filter((i) => i.space === space && i.slot === slot && isItemVisible(i))
    .map((item) => ({ ...item, label: resolveLabel(item.pluginId, item.title), badge: itemBadge(item) }))
    .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
}
