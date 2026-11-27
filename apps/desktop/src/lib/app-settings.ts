import { persistedStore } from "./persisted"

/**
 * «Открытие вкладок»: что делает щелчок в дереве или списке любого плагина (`ctx.tabs.open(…, "browse" | "keep")`):
 * - `preview` — временная вкладка: одиночный щелчок — временная (следующий её заменит, пока в ней
 *   ничего не изменили), двойной — постоянная;
 * - `explicit` — в текущей вкладке; новая — только явно («Открыть в новой вкладке», средняя кнопка).
 */
export type TabOpenStyle = "preview" | "explicit"
export const TAB_OPEN_STYLES: readonly TabOpenStyle[] = ["preview", "explicit"]

export const tabOpenStyle = persistedStore<TabOpenStyle>("nakama.tab-open-style", "preview", (v): v is TabOpenStyle =>
  TAB_OPEN_STYLES.includes(v as TabOpenStyle),
)

/**
 * Где видны закреплённые вкладки:
 * - `space` — только в своём пространстве;
 * - `all` — во всех; переход на вкладку другого пространства открывает это пространство.
 */
export type PinnedTabsScope = "space" | "all"
export const PINNED_TABS_SCOPES: readonly PinnedTabsScope[] = ["space", "all"]

export const pinnedTabsScope = persistedStore<PinnedTabsScope>("nakama.pinned-tabs-scope", "space", (v): v is PinnedTabsScope =>
  PINNED_TABS_SCOPES.includes(v as PinnedTabsScope),
)

/** Пределы размеров шрифта (px); вне пределов значение приводится к границе. */
export const FONT_SIZE = { min: 10, max: 32, default: 14 } as const
export const SIDEBAR_FONT_SIZE = { min: 10, max: 24, default: 14 } as const

const sizeIn =
  (range: { min: number; max: number }) =>
  (v: unknown): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= range.min && v <= range.max

/**
 * Основной размер шрифта контента (документы, чаты): плагины берут его по умолчанию —
 * `ctx.app.fontSize()` и CSS-переменная `--content-font-size`.
 */
export const contentFontSize = persistedStore<number>("nakama.content-font-size", FONT_SIZE.default, sizeIn(FONT_SIZE))

/**
 * Размер шрифта левой панели: вместе с текстом пропорционально меняются отступы, высота строк
 * и значки (`--sidebar-scale` переопределяет `--spacing` и `--text-*` Tailwind внутри панели).
 */
export const sidebarFontSize = persistedStore<number>("nakama.sidebar-font-size", SIDEBAR_FONT_SIZE.default, sizeIn(SIDEBAR_FONT_SIZE))

/** Выставить CSS-переменные размеров на <html> и следить за изменениями. */
function applyFontSizes() {
  const root = document.documentElement.style
  root.setProperty("--content-font-size", `${contentFontSize.get()}px`)
  root.setProperty("--sidebar-scale", String(sidebarFontSize.get() / SIDEBAR_FONT_SIZE.default))
}

applyFontSizes()
contentFontSize.subscribe(applyFontSizes)
sidebarFontSize.subscribe(applyFontSizes)
