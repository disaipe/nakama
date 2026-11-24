import { useTranslation } from "react-i18next"
import { HomeIcon } from "lucide-react"
import type { IconComponent } from "@nakama/plugin-api"

import { useStore } from "@/lib/use-store"
import { HOME_SPACE, resolveLabel, spaces } from "@/plugins/host"

export interface SpaceView {
  key: string
  label: string
  icon: IconComponent
}

/** Список пространств: «Главная» первой, затем пространства плагинов по `order` и названию. */
export function useSpaces(): SpaceView[] {
  const { t } = useTranslation()
  const all = useStore(spaces)
  const own = all
    .map((s) => ({ key: s.key, order: s.order, icon: s.icon, label: resolveLabel(s.pluginId ?? "", s.title) }))
    .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  return [{ key: HOME_SPACE, label: t("spaces.home"), icon: HomeIcon }, ...own]
}
