import { SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel } from "@/components/ui/sidebar"
import { useStore } from "@/lib/use-store"
import { activeSpace, isSectionVisible, navigationRevision, resolveLabel, selectedSpace, sidebarSections, spaces } from "../host"
import { PluginBoundary } from "./plugin-boundary"

/** Точка расширения «секции сайдбара»: группа с заголовком и компонентом плагина. */
export function PluginSidebarSections({ side = "left" }: { side?: "left" | "right" }) {
  const sections = useStore(sidebarSections)
  useStore(navigationRevision) // visible() часто зависит от открытой страницы
  useStore(selectedSpace)
  useStore(spaces)
  const space = activeSpace()
  const sorted = sections
    // Слева — только секции открытого пространства; правая панель следует за страницей.
    .filter((s) => s.side === side && (side === "right" || s.space === space) && isSectionVisible(s))
    .map((s) => ({ ...s, label: resolveLabel(s.pluginId, s.title) }))
    .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))

  return sorted.map((section) => {
    const Content = section.component
    const action = section.action
    const actionLabel = action && resolveLabel(section.pluginId, action.title)
    return (
      <SidebarGroup key={section.key} data-plugin-section={section.key}>
        <SidebarGroupLabel>{section.label}</SidebarGroupLabel>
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
