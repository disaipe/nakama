import { Fragment } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "cn"
import { ShieldAlertIcon } from "lucide-react"
import type { MenuItem } from "@nakama/plugin-api"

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
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { MarqueeText } from "@/components/marquee-text"
import { Shortcut } from "@/components/shortcut"
import { useStore } from "@/lib/use-store"
import { confirmDialog, contextMenu, resolveLabel } from "../host"
import { AskpassDialog } from "./askpass-dialog"
import { HermesSecretDialog } from "./hermes-secret-dialog"
import { QuickPick } from "./quick-pick"

/** Пункты меню; пункт с `items` открывает подменю сбоку. */
function MenuItems({ pluginId, items }: { pluginId: string; items: MenuItem[] }) {
  // Если есть переключатели, у остальных пунктов то же место справа под галочку: клавиши в одну колонку.
  const toggles = items.some((x) => "onSelect" in x && x.checked !== undefined)
  return items.map((item, i) => {
    if ("type" in item) return <DropdownMenuSeparator key={i} />
    if ("items" in item) {
      const disabled = item.disabled ?? item.items.every((x) => "type" in x || x.disabled)
      // Подменю, в котором нечего выбрать, показывается как недоступный пункт без «>»: стрелка обещает варианты.
      if (disabled) {
        return (
          <DropdownMenuItem key={i} disabled className="data-disabled:pointer-events-auto" data-testid="plugin-context-submenu" data-empty="">
            {item.icon && <item.icon />}
            <MarqueeText>{resolveLabel(pluginId, item.label)}</MarqueeText>
          </DropdownMenuItem>
        )
      }
      return (
        <DropdownMenuSub key={i}>
          <DropdownMenuSubTrigger
            disabled={disabled}
            className={item.danger ? "text-destructive focus:text-destructive data-open:text-destructive" : undefined}
            data-testid="plugin-context-submenu"
          >
            {item.icon && <item.icon />}
            <MarqueeText>{resolveLabel(pluginId, item.label)}</MarqueeText>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent
            className="max-h-(--radix-dropdown-menu-content-available-height) w-max max-w-[calc(100vw-1rem)] min-w-48 overflow-y-auto"
            data-testid="plugin-context-submenu-content"
          >
            <MenuItems pluginId={pluginId} items={item.items} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )
    }
    if (item.checked !== undefined) {
      return (
        <DropdownMenuCheckboxItem
          key={i}
          checked={item.checked}
          disabled={item.disabled}
          // group: для подсветки клавиш у выделенного пункта (Shortcut), как у обычного пункта.
          className="group/dropdown-menu-item data-disabled:pointer-events-auto"
          onSelect={() => item.onSelect()}
        >
          {item.icon && <item.icon />}
          <MarqueeText>{resolveLabel(pluginId, item.label)}</MarqueeText>
          {item.shortcut && <Shortcut keys={item.shortcut} />}
        </DropdownMenuCheckboxItem>
      )
    }
    const aside = item.aside
    return (
      <DropdownMenuItem
        key={i}
        disabled={item.disabled}
        variant={item.danger ? "destructive" : "default"}
        // Недоступный пункт тоже ловит наведение, чтобы длинную подпись можно было прочитать.
        className={cn("data-disabled:pointer-events-auto", toggles && "pr-8", aside && "py-0.5 pr-0.5")}
        onSelect={() => item.onSelect()}
        // Второе действие с клавиатуры: Shift+Enter (Radix выберет пункт по Enter, поэтому раньше него).
        onKeyDown={
          aside &&
          ((e) => {
            if (e.key !== "Enter" || !e.shiftKey) return
            e.preventDefault()
            contextMenu.set(null)
            aside.onSelect()
          })
        }
      >
        {item.icon && <item.icon />}
        <MarqueeText>{resolveLabel(pluginId, item.label)}</MarqueeText>
        {item.shortcut && <Shortcut keys={item.shortcut} />}
        {aside && (
          <button
            type="button"
            tabIndex={-1}
            title={resolveLabel(pluginId, aside.label)}
            aria-label={resolveLabel(pluginId, aside.label)}
            data-menu-aside=""
            className="ml-auto grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-background hover:text-foreground"
            // Пункт не выбирается: только второе действие.
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              contextMenu.set(null)
              aside.onSelect()
            }}
          >
            <aside.icon className="size-4" />
          </button>
        )}
      </DropdownMenuItem>
    )
  })
}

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
        // Ширина по самому длинному пункту (а не по невидимой точке-«кнопке»), но не шире окна;
        // не поместившийся пункт прокручивается при наведении (MarqueeText).
        className="w-max max-w-[calc(100vw-1rem)] min-w-56"
        data-testid="plugin-context-menu"
        onCloseAutoFocus={(e) => {
          // Фокус обратно на элемент, у которого открывали меню.
          e.preventDefault()
          // Пункт уже перевёл фокус (поле окна, открытого пунктом): не отнимать.
          const now = document.activeElement
          if (now && now !== document.body && now.isConnected) return
          menu.returnFocus?.focus()
        }}
      >
        <MenuItems pluginId={menu.pluginId} items={menu.items} />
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
  const details = o?.details?.length ? o.details : null
  return (
    <AlertDialog open={!!state} onOpenChange={(open) => !open && close(false)}>
      {/* С таблицей диалог шире: пути, команды и суммы читаются строкой, а не столбиком. */}
      <AlertDialogContent data-testid="plugin-confirm" className={cn(details && "data-[size=default]:sm:max-w-xl")}>
        <AlertDialogHeader>
          <AlertDialogTitle>{o?.title}</AlertDialogTitle>
          {/* Переводы строк в описании сохраняются (список файлов и т. п.); длинное прокручивается.
              wrap-anywhere: длинные строки без пробелов (sha256, пути) переносятся, а не раздвигают диалог. */}
          {o?.description && (
            <AlertDialogDescription className="max-h-60 overflow-y-auto pr-2 whitespace-pre-line wrap-anywhere">{o.description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {(details || o?.note) && (
          <div className="-mr-2 flex max-h-[50vh] min-w-0 flex-col gap-3 overflow-y-auto pr-2">
            {details && (
              <dl
                data-testid="plugin-confirm-details"
                className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm"
              >
                {details.map((d, i) => (
                  <Fragment key={i}>
                    <dt className="whitespace-nowrap text-muted-foreground">{d.label}</dt>
                    <dd className={cn("min-w-0 whitespace-pre-wrap wrap-anywhere", d.mono && "font-mono text-xs")}>{d.value}</dd>
                  </Fragment>
                ))}
              </dl>
            )}
            {o?.note && (
              <p data-testid="plugin-confirm-note" className="flex gap-2 text-sm text-muted-foreground">
                <ShieldAlertIcon className="mt-0.5 size-4 shrink-0" />
                <span className="whitespace-pre-line">{o.note}</span>
              </p>
            )}
          </div>
        )}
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
      <QuickPick />
      <AskpassDialog />
      <HermesSecretDialog />
    </>
  )
}
