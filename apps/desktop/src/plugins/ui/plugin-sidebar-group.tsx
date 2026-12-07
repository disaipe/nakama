import { PuzzleIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { SidebarItemBadge } from "@nakama/plugin-api"

import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import { currentPage, navigate, type SidebarEntry } from "../host"
import { usePluginItems } from "./plugin-items"
import { PluginBoundary } from "./plugin-boundary"
import { useStore } from "@/lib/use-store"

const DOT: Record<NonNullable<SidebarItemBadge["dot"]>, string> = {
  error: "bg-destructive",
  warning: "bg-warning",
  success: "bg-success",
  info: "bg-info",
}

/** Пункт плагина: открывает свою страницу или вызывает `onSelect`; отметка справа. */
export function PluginSidebarItem({ item, page }: { item: Omit<SidebarEntry, "badge"> & { label: string; badge: SidebarItemBadge | null }; page: string | null }) {
  const Icon = item.icon ?? PuzzleIcon
  const badge = item.badge
  return (
    <SidebarMenuItem data-plugin-item={item.key} data-slot-place={item.slot}>
      <PluginBoundary pluginId={item.pluginId} fallback={null}>
        <SidebarMenuButton isActive={!!item.pageKey && page === item.pageKey} title={badge?.tooltip || undefined} onClick={() => (item.pageKey ? navigate(item.pageKey) : item.onSelect?.())}>
          <Icon />
          <span>{item.label}</span>
        </SidebarMenuButton>
        {badge && (badge.text || badge.dot) && (
          <SidebarMenuBadge className="gap-1.5 font-normal text-muted-foreground" data-plugin-item-badge={item.key}>
            {badge.dot && <span className={cn("inline-block size-2 shrink-0 rounded-full", DOT[badge.dot])} data-dot={badge.dot} />}
            {badge.text}
          </SidebarMenuBadge>
        )}
      </PluginBoundary>
    </SidebarMenuItem>
  )
}

/** Точка расширения «пункты сайдбара» (место `main`). Без пунктов группа не показывается. */
export function PluginSidebarGroup() {
  const { t } = useTranslation()
  const items = usePluginItems("main")
  const page = useStore(currentPage)
  if (items.length === 0) return null
  return (
    <SidebarGroup data-testid="plugin-sidebar">
      <SidebarGroupLabel>{t("plugins.group")}</SidebarGroupLabel>
      <SidebarMenu>
        {items.map((item) => (
          <PluginSidebarItem key={item.key} item={item} page={page} />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  )
}

/** Точка расширения «нижнее меню» (место `footer`): пункты плагинов над пунктами ядра. */
export function PluginFooterItems() {
  const items = usePluginItems("footer")
  const page = useStore(currentPage)
  if (items.length === 0) return null
  return (
    <SidebarGroup className="pb-0" data-testid="plugin-footer">
      <SidebarMenu>
        {items.map((item) => (
          <PluginSidebarItem key={item.key} item={item} page={page} />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  )
}
