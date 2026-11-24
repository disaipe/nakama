import * as React from "react"
import { useTranslation } from "react-i18next"

import { ResizeHandle } from "@/components/resize-handle"
import { Sidebar } from "@/components/ui/sidebar"
import { PANEL_DEFAULT, PANEL_MIN, rightWidth } from "@/lib/panel-sizes"
import { rightSidebarOpen } from "@/lib/right-sidebar"
import { useStore } from "@/lib/use-store"
import { useRightPanelAvailable } from "@/plugins/ui/use-right-panel"

/**
 * Правая панель под верхней полосой: секции плагинов (`ctx.sidebar.addSection({ side: "right" })`). Сворачивается кнопкой в полосе
 * (состояние сохраняется), ширина меняется за левый край; на узких окнах (< lg) скрыта всегда. На странице, где правых секций
 * быть не может (`pages` секций), скрыта без изменения сохранённого состояния — вернётся на странице с секциями.
 */
export function SidebarRight({
  children,
  width,
  maxWidth,
  ...props
}: React.ComponentProps<typeof Sidebar> & { width: number; maxWidth: number }) {
  const { t } = useTranslation()
  const available = useRightPanelAvailable()
  const open = useStore(rightSidebarOpen) && available

  return (
    <div
      data-testid="right-sidebar"
      data-state={open ? "expanded" : "collapsed"}
      inert={!open}
      className="hidden h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-linear lg:block"
      style={{ width: open ? width : 0, "--sidebar-width": `${width}px` } as React.CSSProperties}
    >
      <Sidebar collapsible="none" className="h-full border-l" {...props}>
        {/* Своя видимая прокрутка (у SidebarContent полоса скрыта): длинные секции прокручиваются внутри панели. */}
        <div data-slot="sidebar-content" data-sidebar="content" className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">
          {children}
        </div>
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
