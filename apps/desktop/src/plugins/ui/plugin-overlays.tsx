import { useTranslation } from "react-i18next"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { MarqueeText } from "@/components/marquee-text"
import { Shortcut } from "@/components/shortcut"
import { useStore } from "@/lib/use-store"
import { confirmDialog, contextMenu, resolveLabel } from "../host"

/** Контекстное меню плагинов (ctx.ui.contextMenu): меню у невидимой точки под курсором. */
function PluginContextMenu() {
  const menu = useStore(contextMenu)
  if (!menu) return null
  return (
    <DropdownMenu open onOpenChange={(open) => !open && contextMenu.set(null)} modal={false}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: menu.x, top: menu.y }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={2}
        // Ширина — по самому длинному пункту (а не по невидимой точке-«кнопке»), но не шире окна;
        // не поместившийся пункт прокручивается при наведении (MarqueeText).
        className="w-max max-w-[calc(100vw-1rem)] min-w-56"
        data-testid="plugin-context-menu"
        onCloseAutoFocus={(e) => {
          // Фокус — обратно на элемент, у которого открывали меню.
          e.preventDefault()
          menu.returnFocus?.focus()
        }}
      >
        {menu.items.map((item, i) =>
          "type" in item ? (
            <DropdownMenuSeparator key={i} />
          ) : (
            <DropdownMenuItem
              key={i}
              disabled={item.disabled}
              variant={item.danger ? "destructive" : "default"}
              // Недоступный пункт тоже ловит наведение — чтобы длинную подпись можно было прочитать.
              className="data-disabled:pointer-events-auto"
              onSelect={() => item.onSelect()}
            >
              {item.icon && <item.icon />}
              <MarqueeText>{resolveLabel(menu.pluginId, item.label)}</MarqueeText>
              {item.shortcut && <Shortcut keys={item.shortcut} />}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Диалог подтверждения плагинов (ctx.ui.confirm). */
function PluginConfirm() {
  const { t } = useTranslation()
  const state = useStore(confirmDialog)
  const close = (ok: boolean) => {
    confirmDialog.set(null)
    state?.resolve(ok)
  }
  const o = state?.options
  return (
    <AlertDialog open={!!state} onOpenChange={(open) => !open && close(false)}>
      <AlertDialogContent data-testid="plugin-confirm">
        <AlertDialogHeader>
          <AlertDialogTitle>{o?.title}</AlertDialogTitle>
          {/* Переводы строк в описании сохраняются (список файлов и т. п.); длинное — прокручивается. */}
          {o?.description && (
            <AlertDialogDescription className="max-h-60 overflow-y-auto break-words whitespace-pre-line">{o.description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="plugin-confirm-cancel" onClick={() => close(false)}>
            {o?.cancelLabel ?? t("dialog.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            data-testid="plugin-confirm-ok"
            variant={o?.danger ? "destructive" : "default"}
            onClick={() => close(true)}
          >
            {o?.confirmLabel ?? t("dialog.ok")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Всплывающие элементы, которые плагины вызывают через ctx.ui. */
export function PluginOverlays() {
  return (
    <>
      <PluginContextMenu />
      <PluginConfirm />
    </>
  )
}
