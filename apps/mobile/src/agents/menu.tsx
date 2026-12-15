// Меню `ctx.ui.contextMenu` для общих компонентов чата на телефоне («Вид» дерева сессий):
// лист снизу со строками; подменю открывается в том же листе со строкой «Назад».
import { useState, useSyncExternalStore } from "react"
import { Check, ChevronLeft, ChevronRight } from "lucide-react"
import type { Label, MenuItem } from "@nakama/plugin-api"
import { t } from "../i18n"
import { Sheet } from "../sheet"
import { menus } from "./context"

const label = (l: Label) => (typeof l === "function" ? l() : l)

function MenuSheet({ items }: { items: MenuItem[] }) {
  // Путь по подменю: последние открытые сверху.
  const [path, setPath] = useState<{ title: string; items: MenuItem[] }[]>([])
  const level = path[path.length - 1]
  const list = level?.items ?? items
  return (
    <Sheet title={level?.title} onClose={() => (path.length ? setPath((p) => p.slice(0, -1)) : menus.close())} testid="menu-sheet">
      {level && (
        <button className="flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-base text-muted-foreground active:bg-accent" data-menu-back="" onClick={() => setPath((p) => p.slice(0, -1))}>
          <ChevronLeft className="size-5" />
          {t("back")}
        </button>
      )}
      {list.map((item, i) => {
        if ("type" in item) return <div key={i} className="mx-3 my-1 h-px bg-border" />
        const Icon = item.icon
        const sub = "items" in item
        const disabled = item.disabled || (sub && item.items.every((x) => "type" in x || x.disabled))
        const checked = !sub && item.checked
        return (
          <button
            key={i}
            className={`flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-base active:bg-accent disabled:opacity-50 ${item.danger ? "text-destructive" : ""}`}
            disabled={disabled}
            data-menu-item={label(item.label)}
            data-checked={checked === undefined ? undefined : String(checked)}
            onClick={() => {
              if (sub) return setPath((p) => [...p, { title: label(item.label), items: item.items }])
              menus.close()
              item.onSelect()
            }}
          >
            <span className="grid size-5 shrink-0 place-items-center">{checked ? <Check className="size-5" /> : Icon ? <Icon className="size-5" /> : null}</span>
            <span className="min-w-0 flex-1 truncate">{label(item.label)}</span>
            {sub && <ChevronRight className="size-5 text-muted-foreground" />}
          </button>
        )
      })}
    </Sheet>
  )
}

export function MenuHost() {
  const open = useSyncExternalStore(menus.subscribe, menus.get)
  return open ? <MenuSheet key={open.id} items={open.items} /> : null
}
