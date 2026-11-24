import { PuzzleIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { activeSpace, currentPage, navigate, resolveLabel, selectedSpace, sidebarItems, spaces } from "../host"
import { PluginBoundary } from "./plugin-boundary"
import { useStore } from "@/lib/use-store"

/** Точка расширения «пункты сайдбара». Без пунктов группа не показывается. */
export function PluginSidebarGroup() {
  const { t } = useTranslation()
  const all = useStore(sidebarItems)
  const page = useStore(currentPage)
  useStore(selectedSpace)
  useStore(spaces)
  const space = activeSpace()
  const items = all.filter((i) => i.space === space)
  if (items.length === 0) return null
  // Подписи пересчитываются при каждой отрисовке (useTranslation перерисует при смене языка).
  const sorted = items
    .map((item) => ({ ...item, label: resolveLabel(item.pluginId, item.title) }))
    .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))

  return (
    <SidebarGroup data-testid="plugin-sidebar">
      <SidebarGroupLabel>{t("plugins.group")}</SidebarGroupLabel>
      <SidebarMenu>
        {sorted.map((item) => {
          const Icon = item.icon ?? PuzzleIcon
          return (
            <SidebarMenuItem key={item.key} data-plugin-item={item.key}>
              <PluginBoundary pluginId={item.pluginId} fallback={null}>
                <SidebarMenuButton
                  isActive={!!item.pageKey && page === item.pageKey}
                  onClick={() => (item.pageKey ? navigate(item.pageKey) : item.onSelect?.())}
                >
                  <Icon />
                  <span>{item.label}</span>
                </SidebarMenuButton>
              </PluginBoundary>
            </SidebarMenuItem>
          )
        })}
      </SidebarMenu>
    </SidebarGroup>
  )
}
