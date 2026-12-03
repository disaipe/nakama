/** Формат часов в подписях времени: настройка плагина `timeFormat`. */
export type TimeFormat = "24h" | "12h"

export const TIME_FORMATS: TimeFormat[] = ["24h", "12h"]

/** Значение настройки: неизвестное и пустое считается 24-часовым. */
export const timeFormatOf = (v: unknown): TimeFormat => (v === "12h" ? "12h" : "24h")

const clockOptions = (format: TimeFormat): Intl.DateTimeFormatOptions =>
  format === "12h" ? { hour: "numeric", minute: "2-digit", hour12: true } : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }

/**
 * Подпись времени сообщения: сегодня только часы, в этом году с днём и месяцем, иначе с годом.
 * `t` и `now`: секунды Unix (как `timestamp` в истории Hermes).
 */
export function timeStamp(t: number | undefined, now: number, language: string, format: TimeFormat = "24h"): string {
  if (!t) return ""
  const at = new Date(t * 1000)
  const today = new Date(now * 1000)
  const time = clockOptions(format)
  if (at.toDateString() === today.toDateString()) return at.toLocaleTimeString(language, time)
  const date: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", ...time }
  if (at.getFullYear() !== today.getFullYear()) date.year = "numeric"
  return at.toLocaleString(language, date)
}

/** Полная дата и время для подсказки. */
export function fullTimeStamp(t: number | undefined, language: string, format: TimeFormat = "24h"): string {
  if (!t) return ""
  return new Date(t * 1000).toLocaleString(language, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    ...clockOptions(format),
    second: "2-digit",
  })
}
