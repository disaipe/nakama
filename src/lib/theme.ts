/**
 * Тема: светлая, тёмная или как в системе. Тёмная включается классом `dark` на <html>
 * (переменные из src/index.css). Начальный класс ставит скрипт в index.html до отрисовки,
 * чтобы не было вспышки светлой темы; ключ и логика там должны совпадать с этими.
 */
import { persistedStore } from "./persisted"

export type ThemeMode = "light" | "dark" | "system"
export const THEME_MODES: readonly ThemeMode[] = ["light", "dark", "system"]

const isMode = (v: unknown): v is ThemeMode => THEME_MODES.includes(v as ThemeMode)
export const themeMode = persistedStore<ThemeMode>("nakama.theme", "system", isMode)

const systemDark = window.matchMedia("(prefers-color-scheme: dark)")

function apply() {
  const mode = themeMode.get()
  const dark = mode === "dark" || (mode === "system" && systemDark.matches)
  document.documentElement.classList.toggle("dark", dark)
  document.documentElement.style.colorScheme = dark ? "dark" : "light"
}

apply()
themeMode.subscribe(apply)
systemDark.addEventListener("change", apply)
