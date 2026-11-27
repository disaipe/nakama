import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDownIcon } from "lucide-react"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Shortcut } from "@/components/shortcut"
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { useStore } from "@/lib/use-store"
import { activeSpace, openSpace, selectedSpace, spaceBadges } from "@/plugins/host"
import { BadgePill } from "./space-badge"
import { useSpaces } from "./use-spaces"

/** Переключатель пространств в шапке левой панели; Ctrl+1…9 — пространство по номеру. */
export function SpaceSwitcher() {
  const { t } = useTranslation()
  const list = useSpaces()
  useStore(selectedSpace)
  const badges = useStore(spaceBadges)
  const current = list.find((s) => s.key === activeSpace()) ?? list[0]

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return
      const n = /^Digit([1-9])$/.exec(e.code)?.[1]
      const target = n && list[Number(n) - 1]
      if (!target) return
      e.preventDefault()
      openSpace(target.key)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [list])

  const Icon = current.icon
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton className="w-fit max-w-full px-1.5" data-testid="space-switcher" data-space={current.key} title={t("spaces.switch")}>
              <div className="flex aspect-square size-5 shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-sidebar-primary-foreground [&_svg]:size-3.5">
                <Icon />
              </div>
              <span className="truncate font-medium">{current.label}</span>
              <ChevronDownIcon className="opacity-50" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-max max-w-[calc(100vw-1rem)] min-w-56 rounded-lg" align="start" side="bottom" sideOffset={4}>
            <DropdownMenuLabel className="text-xs text-muted-foreground">{t("spaces.label")}</DropdownMenuLabel>
            {list.map((space, index) => (
              <DropdownMenuItem
                key={space.key}
                className="gap-2 p-2 data-active:font-medium"
                data-space-item={space.key}
                data-active={space.key === current.key || undefined}
                onSelect={() => openSpace(space.key)}
              >
                <div className="flex size-6 shrink-0 items-center justify-center rounded-xs border">
                  <space.icon />
                </div>
                <span className="flex-1 truncate">{space.label}</span>
                {badges.has(space.key) && <BadgePill badge={badges.get(space.key)!} space={space.key} />}
                {index < 9 && <Shortcut keys={`Ctrl+${index + 1}`} />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
