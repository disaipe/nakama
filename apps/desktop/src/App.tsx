import { SidebarLeft } from "@/components/sidebar-left"
import { SidebarRight } from "@/components/sidebar-right"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
} from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { useTranslation } from "react-i18next"
import type { CSSProperties } from "react"

import { HeaderControls } from "@/components/header-controls"
import { TabStrip } from "@/components/tab-strip"
import { useTabs, useTabScrollMemory } from "@/components/use-tabs"
import { MainOutlet } from "@/plugins/ui/main-outlet"
import { Toaster } from "@/components/ui/sonner"
import { PluginOverlays } from "@/plugins/ui/plugin-overlays"
import { SettingsDialog } from "@/plugins/ui/settings-dialog"
import { PluginSidebarSections } from "@/plugins/ui/plugin-sidebar-sections"
import { SidebarRevealer } from "@/plugins/ui/sidebar-revealer"
import { useCurrentPageTitle } from "@/plugins/ui/use-page-title"
import { usePanelWidths } from "@/lib/panel-sizes"

// Страница блока shadcn sidebar-15 (в registry это app/dashboard/page.tsx)
export default function App() {
  const { t } = useTranslation()
  const title = useCurrentPageTitle(t("app.home"))
  const widths = usePanelWidths()
  const { tabs, active } = useTabs()
  useTabScrollMemory(active?.id ?? null)
  return (
    // Ширина левой панели — через переменную shadcn sidebar; правая задаёт свою в SidebarRight.
    <SidebarProvider style={{ "--sidebar-width": `${widths.left}px` } as CSSProperties}>
      <SidebarLeft width={widths.left} maxWidth={widths.maxLeft} />
      {/* min-w-0: широкое содержимое (картинка, длинный код) не раздвигает колонку за пределы окна. */}
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-20 flex h-(--app-header) shrink-0 items-center gap-2 bg-background">
          <div className="flex min-w-0 flex-1 items-center gap-2 px-3">
            <SidebarTrigger />
            <Separator
              orientation="vertical"
              className="mr-2 data-vertical:h-4 data-vertical:self-auto"
            />
            {/* Вкладок нет — заголовок открытой страницы, как раньше. */}
            {tabs.length > 0 ? (
              <TabStrip />
            ) : (
              <Breadcrumb>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <BreadcrumbPage className="line-clamp-1">{title}</BreadcrumbPage>
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            )}
          </div>
          <HeaderControls />
        </header>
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
      <PluginOverlays />
      <SidebarRevealer />
      <SettingsDialog />
      {/* Справа сверху под шапкой (--app-header, 56 px): внизу справа живут элементы страниц (плашка сведений редактора). */}
      <Toaster position="top-right" offset={{ top: 64, right: 16 }} />
    </SidebarProvider>
  )
}
