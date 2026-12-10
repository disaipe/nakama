import { DATE_FORMATS, DEFAULT_DATE_TIME, TIME_FORMATS, type DateFormat, type DateTimePrefs, type TimeFormat } from "@nakama/plugin-api/date-format"

import { settingStore } from "./settings"
import { Store } from "./store"

/**
 * «Открытие вкладок»: что делает щелчок в дереве или списке любого плагина (`ctx.tabs.open(…, "browse" | "keep")`):
 * - `preview`: временная вкладка; одиночный щелчок открывает временную (следующий её заменит, пока в ней
 *   ничего не изменили), двойной: постоянная;
 * - `explicit`: в текущей вкладке; новая только явно («Открыть в новой вкладке», средняя кнопка).
 */
export type TabOpenStyle = "preview" | "explicit"
export const TAB_OPEN_STYLES: readonly TabOpenStyle[] = ["preview", "explicit"]

export const tabOpenStyle = settingStore<TabOpenStyle>("tab-open-style", "preview", (v): v is TabOpenStyle =>
  TAB_OPEN_STYLES.includes(v as TabOpenStyle),
)

/**
 * Где видны закреплённые вкладки:
 * - `space`: только в своём пространстве;
 * - `all`: во всех; переход на вкладку другого пространства открывает это пространство;
 * - `launcher`: на полосе только закреплённые открытого пространства, остальные в списке у
 *   ярлыка своего пространства (ярлык появляется сам, если его не закрепляли).
 */
export type PinnedTabsScope = "space" | "all" | "launcher"
export const PINNED_TABS_SCOPES: readonly PinnedTabsScope[] = ["space", "all", "launcher"]

export const pinnedTabsScope = settingStore<PinnedTabsScope>("pinned-tabs-scope", "space", (v): v is PinnedTabsScope =>
  PINNED_TABS_SCOPES.includes(v as PinnedTabsScope),
)

/**
 * Повторяющиеся анимации (значки загрузки, мерцание заглушек). Композитинг WebKit выключен
 * (`main.rs`), поэтому каждый кадр такой анимации перерисовывается программно:
 * - `smooth`: плавно, 60 кадров в секунду (заметная нагрузка на ЦП, пока что-то крутится);
 * - `balanced`: вращение шагами, 8 кадров в секунду;
 * - `economy`: неподвижно.
 * Значение ставится атрибутом `data-motion` на <html>, CSS-переменные `--motion-*` в `index.css`.
 */
export type Motion = "smooth" | "balanced" | "economy"
export const MOTIONS: readonly Motion[] = ["smooth", "balanced", "economy"]

export const motion = settingStore<Motion>("motion", "balanced", (v): v is Motion => MOTIONS.includes(v as Motion))

function applyMotion() {
  document.documentElement.dataset.motion = motion.get()
}

applyMotion()
motion.subscribe(applyMotion)

/** Пределы размеров шрифта (px); вне пределов значение приводится к границе. */
export const FONT_SIZE = { min: 10, max: 32, default: 14 } as const
export const SIDEBAR_FONT_SIZE = { min: 10, max: 24, default: 14 } as const

const sizeIn =
  (range: { min: number; max: number }) =>
  (v: unknown): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= range.min && v <= range.max

/**
 * Основной размер шрифта контента (документы, чаты): плагины берут его по умолчанию:
 * `ctx.app.fontSize()` и CSS-переменная `--content-font-size`.
 */
export const contentFontSize = settingStore<number>("content-font-size", FONT_SIZE.default, sizeIn(FONT_SIZE))

/**
 * Размер шрифта левой панели: вместе с текстом пропорционально меняются отступы, высота строк
 * и значки (`--sidebar-scale` переопределяет `--spacing` и `--text-*` Tailwind внутри панели).
 */
export const sidebarFontSize = settingStore<number>("sidebar-font-size", SIDEBAR_FONT_SIZE.default, sizeIn(SIDEBAR_FONT_SIZE))

/** Выставить CSS-переменные размеров на <html> и следить за изменениями. */
function applyFontSizes() {
  const root = document.documentElement.style
  root.setProperty("--content-font-size", `${contentFontSize.get()}px`)
  root.setProperty("--sidebar-scale", String(sidebarFontSize.get() / SIDEBAR_FONT_SIZE.default))
}

applyFontSizes()
contentFontSize.subscribe(applyFontSizes)
sidebarFontSize.subscribe(applyFontSizes)

/** «Дата и время»: часы и вид даты во всех плагинах (`ctx.app.formatDate`). */
export const timeFormat = settingStore<TimeFormat>("time-format", DEFAULT_DATE_TIME.time, (v): v is TimeFormat =>
  TIME_FORMATS.includes(v as TimeFormat),
)
export const dateFormat = settingStore<DateFormat>("date-format", DEFAULT_DATE_TIME.date, (v): v is DateFormat =>
  DATE_FORMATS.includes(v as DateFormat),
)

/** Оба значения одним объектом: новый только при смене (снимок для useSyncExternalStore). */
export const dateTimePrefs = new Store<DateTimePrefs>({ time: timeFormat.get(), date: dateFormat.get() })

function applyDateTime() {
  const now = dateTimePrefs.get()
  if (now.time !== timeFormat.get() || now.date !== dateFormat.get()) dateTimePrefs.set({ time: timeFormat.get(), date: dateFormat.get() })
}

timeFormat.subscribe(applyDateTime)
dateFormat.subscribe(applyDateTime)
