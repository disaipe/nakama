import { getCurrentWindow } from "@tauri-apps/api/window"
import { CopyIcon, MinusIcon, SquareIcon, XIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { cn } from "cn"
import { useCustomFrame, windowMaximized } from "@/lib/window-frame"
import { useStore } from "@/lib/use-store"

/**
 * Кнопки окна без системной рамки: свернуть, развернуть/восстановить, закрыть.
 * Закрытие через `close()`: срабатывают обработчики закрытия плагинов (сохранение), как у кнопки рамки.
 */
export function WindowControls({ className, separator = false }: { className?: string; separator?: boolean }) {
  const { t } = useTranslation()
  const custom = useCustomFrame()
  const maximized = useStore(windowMaximized)
  if (!custom) return null
  const win = getCurrentWindow()
  const maximizeLabel = maximized ? t("window.restore") : t("window.maximize")

  return (
    <div className={cn("flex items-center gap-1", className)} data-testid="window-controls">
      {separator && <Separator orientation="vertical" className="mx-1 data-vertical:h-4 data-vertical:self-auto" />}
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("window.minimize")}
        title={t("window.minimize")}
        data-window-control="minimize"
        onClick={() => void win.minimize()}
      >
        <MinusIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={maximizeLabel}
        title={maximizeLabel}
        data-window-control="maximize"
        data-maximized={maximized || undefined}
        onClick={() => void win.toggleMaximize()}
      >
        {maximized ? <CopyIcon className="size-3.5" /> : <SquareIcon className="size-3.5" />}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="hover:bg-destructive/15 hover:text-destructive dark:hover:bg-destructive/25"
        aria-label={t("window.close")}
        title={t("window.close")}
        data-window-control="close"
        onClick={() => void win.close()}
      >
        <XIcon />
      </Button>
    </div>
  )
}

/** Тонкая рамка по краю окна без системной рамки (KWin не рисует тень такому окну); у развёрнутого её нет. */
export function WindowBorder() {
  const custom = useCustomFrame()
  const maximized = useStore(windowMaximized)
  if (!custom || maximized) return null
  return <div aria-hidden className="pointer-events-none fixed inset-0 z-[60] border border-border" data-testid="window-border" />
}
