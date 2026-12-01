import { SidebarLeft } from "@/components/sidebar-left"
import { SidebarRight } from "@/components/sidebar-right"
import {
  SidebarInset,
  SidebarProvider,
} from "@/components/ui/sidebar"
import { useTranslation } from "react-i18next"
import { useRef, type CSSProperties } from "react"

import { TopBar } from "@/components/top-bar"
import { useTabs, useTabScrollMemory } from "@/components/use-tabs"
import { MainOutlet } from "@/plugins/ui/main-outlet"
import { Toaster } from "@/components/ui/sonner"
import { PluginOverlays } from "@/plugins/ui/plugin-overlays"
import { SettingsDialog } from "@/plugins/ui/settings-dialog"
import { PluginSidebarSections } from "@/plugins/ui/plugin-sidebar-sections"
import { SidebarRevealer } from "@/plugins/ui/sidebar-revealer"
import { useCurrentPageTitle } from "@/plugins/ui/use-page-title"
import { usePanelWidths } from "@/lib/panel-sizes"
import { WindowBorder } from "@/components/window-controls"

// Страница блока shadcn sidebar-15 (в registry это app/dashboard/page.tsx)
export default function App() {
  const { t } = useTranslation()
  const title = useCurrentPageTitle(t("app.home"))
  const widths = usePanelWidths()
  const { tabs, active } = useTabs()
  // Область контента прокручивается сама (полоса между панелями, а не у края окна поверх правой).
  const content = useRef<HTMLElement>(null)
  useTabScrollMemory(content, active?.id ?? null)
  return (
    // Ширина левой панели задаётся через переменную shadcn sidebar; правая задаёт свою в SidebarRight.
    // Окно: колонка: верхняя полоса на всю ширину, под ней панели и область контента.
    <SidebarProvider className="h-svh flex-col overflow-hidden" style={{ "--sidebar-width": `${widths.left}px` } as CSSProperties}>
      <TopBar tabs={tabs.length > 0} title={title} />
      <div className="flex min-h-0 flex-1">
        <SidebarLeft width={widths.left} maxWidth={widths.maxLeft} />
        {/* min-w-0: широкое содержимое (картинка, длинный код) не раздвигает колонку за пределы окна.
            overflow-y-auto: своя прокрутка области контента (полоса между панелями), прилипающие блоки страниц: top-0. */}
        <SidebarInset ref={content} className="min-h-0 min-w-0 overflow-y-auto">
          <div className="flex flex-1 flex-col gap-4 p-4">
            <MainOutlet
              home={
                <>
                  <div className="mx-auto h-24 w-full max-w-3xl rounded-xl bg-muted/50" />
                  <div className="mx-auto h-screen w-full max-w-3xl rounded-xl bg-muted/50" />
                </>
              }
            />
          </div>
        </SidebarInset>
        <SidebarRight width={widths.right} maxWidth={widths.maxRight}>
          <PluginSidebarSections side="right" />
        </SidebarRight>
      </div>
      <PluginOverlays />
      <SidebarRevealer />
      <SettingsDialog />
      <WindowBorder />
      {/* Справа сверху под верхней полосой (--app-header, 40 px): внизу справа живут элементы страниц (плашка сведений редактора). */}
      <Toaster position="top-right" offset={{ top: 48, right: 16 }} />
    </SidebarProvider>
  )
}
