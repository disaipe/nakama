// «Размер шрифта бокового меню»: одна настройка для боковых меню всех разделов (панель сессий
// «Агентов», дерево «Заметок»). Тот же механизм, что у десктопа (apps/desktop/src/lib/app-settings.ts):
// `--sidebar-scale` на <html>, а правило `[data-app-sidebar="left"]` из apps/desktop/src/index.css
// внутри меню умножает на него `--spacing` и `--text-*` Tailwind: текст, высота строк, отступы и
// значки растут вместе.
import { useSyncExternalStore } from "react"
import { appSettings } from "./ctx"

/** Ключ в `settings/app.json` (как у десктопа), значение: размер текста в px. */
const KEY = "sidebar-font-size"
/** Мелкий, обычный, крупный, очень крупный. */
export const SIDEBAR_SIZES = [12, 14, 16, 18] as const
export type SidebarSize = (typeof SIDEBAR_SIZES)[number]
/** Обычный: размер, под который свёрстаны меню (масштаб 1). */
export const SIDEBAR_DEFAULT: SidebarSize = 14

const isSize = (v: unknown): v is SidebarSize => SIDEBAR_SIZES.includes(v as SidebarSize)

export function sidebarSize(): SidebarSize {
  const v = appSettings.get<unknown>(KEY, SIDEBAR_DEFAULT)
  return isSize(v) ? v : SIDEBAR_DEFAULT
}

export function setSidebarSize(size: SidebarSize) {
  appSettings.set(KEY, size)
}

export function useSidebarSize(): SidebarSize {
  return useSyncExternalStore(appSettings.subscribe, sidebarSize)
}

function apply() {
  document.documentElement.style.setProperty("--sidebar-scale", String(sidebarSize() / SIDEBAR_DEFAULT))
}

apply()
appSettings.subscribe(apply)
