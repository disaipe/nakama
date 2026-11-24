import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage } from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar"
import { cn } from "cn"

import { HeaderControls } from "@/components/header-controls"
import { SpaceSwitcher } from "@/components/space-switcher"
import { TabStrip } from "@/components/tab-strip"
import { useCustomFrame } from "@/lib/window-frame"

/**
 * Верхняя полоса окна на всю ширину (высота `--app-header`): переключатель пространств и кнопка левой панели
 * (ячейка шириной с левую панель — вкладки начинаются ровно над содержимым), вкладки или заголовок страницы,
 * кнопки шапки и кнопки окна в правом углу. Без системной рамки пустые места полосы перетаскивают окно
 * (кнопки и вкладки — нет), двойной клик — развернуть.
 */
export function TopBar({ tabs, title }: { tabs: boolean; title: string }) {
  const { state, isMobile } = useSidebar()
  const customFrame = useCustomFrame()
  const leftOpen = state === "expanded" && !isMobile

  return (
    <header
      className="flex h-(--app-header) shrink-0 items-center border-b bg-background"
      data-testid="top-bar"
      data-tauri-drag-region={customFrame ? "deep" : undefined}
    >
      <div
        className={cn(
          "flex h-full shrink-0 items-center gap-1 overflow-hidden pr-2 pl-2 transition-[width] duration-200 ease-linear",
          leftOpen && "w-(--sidebar-width)",
        )}
        data-testid="top-bar-left"
      >
        <div className="min-w-0">
          <SpaceSwitcher />
        </div>
        <div className={cn(leftOpen && "flex-1")} />
        <SidebarTrigger />
        {!leftOpen && <Separator orientation="vertical" className="mx-1 data-vertical:h-4 data-vertical:self-auto" />}
      </div>
      <div className="flex h-full min-w-0 flex-1 items-center gap-2 px-2">
        {/* Вкладок нет — заголовок открытой страницы. */}
        {tabs ? (
          <TabStrip />
        ) : (
          <Breadcrumb className="min-w-0">
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbPage className="line-clamp-1">{title}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        )}
      </div>
      {/* pl-2: перед кнопками всегда остаётся место, за которое тянут окно, даже при множестве вкладок. */}
      <div className="flex h-full shrink-0 items-center pl-2">
        <HeaderControls />
      </div>
    </header>
  )
}
