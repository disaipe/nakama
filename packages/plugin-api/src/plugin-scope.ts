import { createContext } from "react"

/**
 * Область стилей плагина (`data-plugin-scope`), в которой отрисован элемент. Задаёт ядро
 * (`PluginBoundary`); подсказка уходит порталом в `body`, и без этой обёртки стили плагина
 * к её содержимому не применяются. Вне плагина `null`.
 */
export const PluginScopeContext = createContext<string | null>(null)
