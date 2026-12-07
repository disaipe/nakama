import * as React from "react"
import { useTranslation } from "react-i18next"
import { BlocksIcon, Settings2Icon } from "lucide-react"

import { NavSecondary } from "@/components/nav-secondary"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  useSidebar,
} from "@/components/ui/sidebar"
import { ResizeHandle } from "@/components/resize-handle"
import { leftWidth, PANEL_DEFAULT, PANEL_MIN } from "@/lib/panel-sizes"
import { useStore } from "@/lib/use-store"
import { currentPage, navigate, openSettings, pluginInfoId, PLUGINS_PAGE, settingsDialog } from "@/plugins/host"
import { PluginFooterItems, PluginSidebarGroup } from "@/plugins/ui/plugin-sidebar-group"
import { PluginSidebarSections } from "@/plugins/ui/plugin-sidebar-sections"

export function SidebarLeft({
  width,
  maxWidth,
  ...props
}: React.ComponentProps<typeof Sidebar> & { width: number; maxWidth: number }) {
  const { t } = useTranslation()
  const page = useStore(currentPage)
  const settingsOpen = useStore(settingsDialog).open
  // Свёрнутая панель уехала за край, а ручка осталась бы у края окна и меняла ширину вслепую.
  const collapsed = useSidebar().state === "collapsed"

  const navSecondary = [
    {
      title: t("plugins.manage"),
      icon: <BlocksIcon />,
      // Описание плагина открывается из менеджера: пункт остаётся подсвеченным.
      isActive: page === PLUGINS_PAGE || pluginInfoId(page) !== null,
      onSelect: () => navigate(PLUGINS_PAGE),
      testId: "open-plugin-manager",
    },
    {
      title: t("nav.settings"),
      icon: <Settings2Icon />,
      isActive: settingsOpen,
      onSelect: () => openSettings(),
      testId: "open-settings",
    },
  ]

  return (
    // Панель под верхней полосой (переключатель пространств в ней, ячейкой шириной с панель).
    <Sidebar className="top-(--app-header) h-auto border-r-0" data-app-sidebar="left" {...props}>
      {/* Прокручиваются только секции и пункты; нижнее меню (пункты плагинов, «Плагины», «Настройки») всегда внизу. */}
      <SidebarContent>
        <PluginSidebarSections />
        <PluginSidebarGroup />
      </SidebarContent>
      <SidebarFooter className="gap-0 p-0">
        <PluginFooterItems />
        <NavSecondary items={navSecondary} data-testid="nav-secondary" />
      </SidebarFooter>
      {/* Вместо SidebarRail («клик по краю: свернуть»): край тянут; свернуть кнопкой в шапке или Ctrl+B. */}
      {!collapsed && (
        <ResizeHandle
          edge="right"
          value={width}
          min={PANEL_MIN}
          max={maxWidth}
          defaultValue={PANEL_DEFAULT}
          onChange={(v) => leftWidth.set(v)}
          label={t("panels.resizeLeft")}
          className="max-md:hidden"
          data-testid="resize-left"
        />
      )}
    </Sidebar>
  )
}
