import { useStore } from "@/lib/use-store"
import { currentPage, navigationRevision, rightPanelAvailable, sidebarSections } from "../host"

/** Есть ли у открытой страницы правая панель (см. `rightPanelAvailable`); нет — панель скрыта, кнопка недоступна. */
export function useRightPanelAvailable(): boolean {
  const sections = useStore(sidebarSections)
  const page = useStore(currentPage)
  useStore(navigationRevision)
  return rightPanelAvailable(sections, page)
}
