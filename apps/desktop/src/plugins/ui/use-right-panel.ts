import { useStore } from "@/lib/use-store"
import { currentPage, navigationRevision, rightPanelAvailable, sectionsRevision, sidebarSections } from "../host"

/** Есть ли у открытой страницы правая панель (см. `rightPanelAvailable`); нет — панель скрыта, кнопка недоступна. */
export function useRightPanelAvailable(): boolean {
  const sections = useStore(sidebarSections)
  const page = useStore(currentPage)
  useStore(navigationRevision)
  useStore(sectionsRevision)
  return rightPanelAvailable(sections, page)
}
