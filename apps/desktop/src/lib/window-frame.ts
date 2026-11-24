import { isTauri } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"

import { writeLog } from "./log"
import { persistedStore } from "./persisted"
import { Store } from "./store"
import { useStore } from "./use-store"

/**
 * Рамка окна: `custom` — без системной рамки, кнопки окна и перетаскивание рисует приложение
 * (по умолчанию, `decorations: false` в tauri.conf.json); `system` — рамка оконного менеджера.
 */
export type WindowFrame = "custom" | "system"

export const windowFrame = persistedStore<WindowFrame>("nakama.window-frame", "custom", (v): v is WindowFrame =>
  v === "custom" || v === "system",
)

/** Развёрнуто ли окно (или во весь экран): рамка 1 px не рисуется, иконка «Восстановить». */
export const windowMaximized = new Store(false)

/** Своя рамка в окне приложения (в обычном браузере кнопок окна нет). */
export function useCustomFrame(): boolean {
  return useStore(windowFrame) === "custom" && isTauri()
}

/** Применить сохранённую рамку и следить за развёрнутостью окна. */
export function startWindowFrame() {
  if (!isTauri()) return
  const win = getCurrentWindow()
  const apply = () =>
    win.setDecorations(windowFrame.get() === "system").catch((e) => writeLog("error", "app", "setDecorations failed:", e))
  void apply()
  windowFrame.subscribe(() => void apply())

  const sync = async () => {
    const maximized = (await win.isMaximized()) || (await win.isFullscreen())
    if (maximized !== windowMaximized.get()) windowMaximized.set(maximized)
  }
  void sync()
  void win.onResized(() => void sync().catch(() => {}))
}
