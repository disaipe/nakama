import { useEffect } from "react"

import { useSidebar } from "@/components/ui/sidebar"
import { rightSidebarOpen } from "@/lib/right-sidebar"
import { useStore } from "@/lib/use-store"
import { sidebarReveal } from "../host"

/**
 * Выполняет `ctx.sidebar.reveal`: разворачивает нужную боковую панель и прокручивает к секции.
 * Стоит внутри SidebarProvider — состояние левой панели живёт в его контексте.
 */
export function SidebarRevealer() {
  const request = useStore(sidebarReveal)
  const { setOpen } = useSidebar()
  useEffect(() => {
    if (!request) return
    if (request.side === "left") setOpen(true)
    else rightSidebarOpen.set(true)
    // Секция может появиться только после перерисовки (visible() зависит от состояния плагина).
    const frame = requestAnimationFrame(() =>
      document.querySelector(`[data-plugin-section="${CSS.escape(request.key)}"]`)?.scrollIntoView({ block: "nearest" }),
    )
    return () => cancelAnimationFrame(frame)
  }, [request, setOpen])
  return null
}
