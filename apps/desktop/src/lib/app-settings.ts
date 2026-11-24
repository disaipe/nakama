import { persistedStore } from "./persisted"

/**
 * Как открываются документы из дерева (`ctx.tabs.open(…, "browse" | "keep")`):
 * - `preview` — как в VS Code: одиночный клик — временная вкладка (следующий клик её заменит, пока нет правок),
 *   двойной — постоянная;
 * - `explicit` — как в Obsidian: документ открывается в текущей вкладке, новая — только явно
 *   («Открыть в новой вкладке», средняя кнопка).
 */
export type TabOpenStyle = "preview" | "explicit"
export const TAB_OPEN_STYLES: readonly TabOpenStyle[] = ["preview", "explicit"]

export const tabOpenStyle = persistedStore<TabOpenStyle>("nakama.tab-open-style", "preview", (v): v is TabOpenStyle =>
  TAB_OPEN_STYLES.includes(v as TabOpenStyle),
)
