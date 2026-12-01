import { ChevronRightIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel } from "@/components/ui/sidebar"
import { persistedStore } from "@/lib/persisted"
import { useStore } from "@/lib/use-store"
import { cn } from "@/lib/utils"
import {
  activeSpace,
  isSectionVisible,
  navigationRevision,
  resolveLabel,
  sectionsRevision,
  selectedSpace,
  sidebarSections,
  spaces,
} from "../host"
import { PluginBoundary } from "./plugin-boundary"

/** Ключи свёрнутых секций (`collapsible`). */
const collapsedSections = persistedStore(
  "nakama.sections-collapsed",
  [] as string[],
  (v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string"),
)
const toggleSection = (key: string) =>
  collapsedSections.update((keys) => (keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]))

/** Видимые секции панели по порядку; перерисовка при смене секций, страницы и пространства. */
function useVisibleSections(side: "left" | "right") {
  const sections = useStore(sidebarSections)
  useStore(navigationRevision) // visible() часто зависит от открытой страницы
  useStore(sectionsRevision)
  useStore(selectedSpace)
  useStore(spaces)
  const space = activeSpace()
  return (
    sections
      // Слева только секции открытого пространства; правая панель следует за страницей.
      .filter((s) => s.side === side && (side === "right" || s.space === space) && isSectionVisible(s))
      .map((s) => ({ ...s, label: resolveLabel(s.pluginId, s.title) }))
      .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  )
}

/** Точка расширения «секции сайдбара»: группа с заголовком и компонентом плагина. */
export function PluginSidebarSections({ side = "left" }: { side?: "left" | "right" }) {
  const { t } = useTranslation()
  const sorted = useVisibleSections(side)
  const collapsed = useStore(collapsedSections)

  // Справа страница может показать секцию, но сейчас нечего (например, коммит не выбран): заглушка, а не пустота.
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
    const folded = section.collapsible && collapsed.includes(section.key)
    return (
      <SidebarGroup key={section.key} data-plugin-section={section.key} data-collapsed={folded || undefined}>
        {/* Длинный заголовок обрезается многоточием и не заезжает под кнопку действия; целиком виден в подсказке. */}
        {/* Пустой заголовок: секция без строки заголовка (например, одна строка-ссылка над другой секцией). */}
        {!section.label ? null : section.collapsible ? (
          <SidebarGroupLabel asChild className={cn("min-w-0 gap-1 hover:text-sidebar-foreground", action && "pr-8")} title={section.label}>
            <button type="button" aria-expanded={!folded} data-section-toggle onClick={() => toggleSection(section.key)}>
              <ChevronRightIcon className={cn("transition-transform duration-200", !folded && "rotate-90")} />
              <span className="truncate">{section.label}</span>
            </button>
          </SidebarGroupLabel>
        ) : (
          <SidebarGroupLabel className={cn("min-w-0", action && "pr-8")} title={section.label}>
            <span className="truncate">{section.label}</span>
          </SidebarGroupLabel>
        )}
        {action && (
          <SidebarGroupAction title={actionLabel} aria-label={actionLabel} onClick={action.onSelect}>
            <action.icon />
          </SidebarGroupAction>
        )}
        {!folded && (
          <SidebarGroupContent>
            <PluginBoundary pluginId={section.pluginId}>
              <Content />
            </PluginBoundary>
          </SidebarGroupContent>
        )}
      </SidebarGroup>
    )
  })
}
