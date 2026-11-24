import { useTranslation } from "react-i18next"

import { SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel } from "@/components/ui/sidebar"
import { useStore } from "@/lib/use-store"
import { cn } from "@/lib/utils"
import {
  activeSpace,
  isSectionVisible,
  navigationRevision,
  resolveLabel,
  selectedSpace,
  sidebarSections,
  spaces,
} from "../host"
import { PluginBoundary } from "./plugin-boundary"

/** Видимые секции панели по порядку; перерисовка — при смене секций, страницы и пространства. */
function useVisibleSections(side: "left" | "right") {
  const sections = useStore(sidebarSections)
  useStore(navigationRevision) // visible() часто зависит от открытой страницы
  useStore(selectedSpace)
  useStore(spaces)
  const space = activeSpace()
  return (
    sections
      // Слева — только секции открытого пространства; правая панель следует за страницей.
      .filter((s) => s.side === side && (side === "right" || s.space === space) && isSectionVisible(s))
      .map((s) => ({ ...s, label: resolveLabel(s.pluginId, s.title) }))
      .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  )
}

/** Точка расширения «секции сайдбара»: группа с заголовком и компонентом плагина. */
export function PluginSidebarSections({ side = "left" }: { side?: "left" | "right" }) {
  const { t } = useTranslation()
  const sorted = useVisibleSections(side)

  // Справа страница может показать секцию, но сейчас нечего (например, коммит не выбран) — заглушка, а не пустота.
  if (side === "right" && sorted.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground" data-testid="right-sidebar-empty">
        {t("panels.rightEmpty")}
      </div>
    )
  }

  return sorted.map((section) => {
    const Content = section.component
    const action = section.action
    const actionLabel = action && resolveLabel(section.pluginId, action.title)
    return (
      <SidebarGroup key={section.key} data-plugin-section={section.key}>
        {/* Длинный заголовок обрезается многоточием и не заезжает под кнопку действия; целиком — в подсказке. */}
        <SidebarGroupLabel className={cn("min-w-0", action && "pr-8")} title={section.label}>
          <span className="truncate">{section.label}</span>
        </SidebarGroupLabel>
        {action && (
          <SidebarGroupAction title={actionLabel} aria-label={actionLabel} onClick={action.onSelect}>
            <action.icon />
          </SidebarGroupAction>
        )}
        <SidebarGroupContent>
          <PluginBoundary pluginId={section.pluginId}>
            <Content />
          </PluginBoundary>
        </SidebarGroupContent>
      </SidebarGroup>
    )
  })
}
