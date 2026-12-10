/**
 * Дата и время по настройкам приложения («Дата и время»): общий код ядра, плагинов и телефона.
 * Плагины берут готовое: `ctx.app.formatDate(…)` или хук `useFormatDate(ctx)`.
 */

/** Часы: 24-часовой формат или 12-часовой с AM/PM. */
export type TimeFormat = "24h" | "12h"
/** Дата: как принято в языке интерфейса («10 дек. 2026 г.»), числами («10.12.2026»), ISO («2026-12-10»). */
export type DateFormat = "locale" | "numeric" | "iso"

export const TIME_FORMATS: readonly TimeFormat[] = ["24h", "12h"]
export const DATE_FORMATS: readonly DateFormat[] = ["locale", "numeric", "iso"]

export interface DateTimePrefs {
  time: TimeFormat
  date: DateFormat
}

export const DEFAULT_DATE_TIME: Readonly<DateTimePrefs> = Object.freeze({ time: "24h", date: "locale" })

/**
 * Вид подписи:
 * - `datetime`: дата и время (таблицы, подробности);
 * - `date`: только дата;
 * - `time`: только время;
 * - `compact`: сегодня только время, в этом году без года, иначе с годом (ленты, списки);
 * - `day`: дата, в этом году без года;
 * - `full`: день недели, дата и время с секундами (подсказки).
 */
export type DateTimeStyle = "datetime" | "date" | "time" | "compact" | "day" | "full"

const cache = new Map<string, Intl.DateTimeFormat>()

function formatter(language: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${language}|${JSON.stringify(options)}`
  let f = cache.get(key)
  if (!f) {
    // Неизвестный язык: формат по умолчанию среды, а не исключение.
    try {
      f = new Intl.DateTimeFormat(language || undefined, options)
    } catch {
      f = new Intl.DateTimeFormat(undefined, options)
    }
    cache.set(key, f)
  }
  return f
}

const clock = (time: TimeFormat, seconds: boolean): Intl.DateTimeFormatOptions => ({
  ...(time === "12h" ? { hour: "numeric", minute: "2-digit", hour12: true } : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  ...(seconds ? { second: "2-digit" } : {}),
})

const pad = (n: number) => String(n).padStart(2, "0")
const isoDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Части даты для `Intl` (не ISO): `year`: с годом, `long`: месяц словом полностью и день недели. */
function dateOptions(format: Exclude<DateFormat, "iso">, year: boolean, long = false): Intl.DateTimeFormatOptions {
  const base: Intl.DateTimeFormatOptions =
    format === "numeric" ? { day: "2-digit", month: "2-digit" } : { day: "numeric", month: long ? "long" : "short" }
  return { ...(long ? { weekday: "long" } : {}), ...base, ...(year ? { year: "numeric" } : {}) }
}

/**
 * Подпись даты и времени. `value`: миллисекунды Unix или `Date`; неверная дата: пустая строка.
 * `now`: «сейчас» для `compact` и `day` (мс), по умолчанию текущее время.
 */
export function formatDateTime(
  value: number | Date,
  style: DateTimeStyle,
  language: string,
  prefs: DateTimePrefs = DEFAULT_DATE_TIME,
  now: number = Date.now(),
): string {
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  const today = new Date(now)
  const sameYear = d.getFullYear() === today.getFullYear()
  if (style === "compact" && d.toDateString() === today.toDateString()) style = "time"
  const time = (seconds = false) => formatter(language, clock(prefs.time, seconds)).format(d)
  if (style === "time") return time()

  if (prefs.date === "iso") {
    if (style === "date" || style === "day") return isoDate(d)
    return `${isoDate(d)} ${time(style === "full")}`
  }
  const year = !((style === "compact" || style === "day") && sameYear)
  const date = dateOptions(prefs.date, year, style === "full")
  if (style === "date" || style === "day") return formatter(language, date).format(d)
  return formatter(language, { ...date, ...clock(prefs.time, style === "full") }).format(d)
}
