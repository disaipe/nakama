import * as React from "react"
import { useTranslation } from "react-i18next"

import { ResizeHandle } from "@/components/resize-handle"
import { Sidebar, SidebarContent } from "@/components/ui/sidebar"
import { PANEL_DEFAULT, PANEL_MIN, rightWidth } from "@/lib/panel-sizes"
import { rightSidebarOpen } from "@/lib/right-sidebar"
import { useStore } from "@/lib/use-store"

/**
 * Правая панель: секции плагинов (`ctx.sidebar.addSection({ side: "right" })`). Сворачивается кнопкой в шапке
 * (состояние сохраняется), ширина меняется за левый край; на узких окнах (< lg) скрыта всегда.
 */
export function SidebarRight({
  children,
  width,
  maxWidth,
  ...props
}: React.ComponentProps<typeof Sidebar> & { width: number; maxWidth: number }) {
  const { t } = useTranslation()
  const open = useStore(rightSidebarOpen)

  return (
    <div
      data-testid="right-sidebar"
      data-state={open ? "expanded" : "collapsed"}
      inert={!open}
      className="sticky top-0 hidden h-svh shrink-0 overflow-hidden transition-[width] duration-200 ease-linear lg:block"
      style={{ width: open ? width : 0, "--sidebar-width": `${width}px` } as React.CSSProperties}
    >
      <Sidebar collapsible="none" className="h-svh border-l" {...props}>
        <SidebarContent>{children}</SidebarContent>
      </Sidebar>
      <ResizeHandle
        edge="left"
        className="left-0"
        value={width}
        min={PANEL_MIN}
        max={maxWidth}
        defaultValue={PANEL_DEFAULT}
        onChange={(v) => rightWidth.set(v)}
        label={t("panels.resizeRight")}
        data-testid="resize-right"
      />
    </div>
  )
}
