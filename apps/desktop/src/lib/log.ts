/**
 * Журнал приложения из интерфейса: строки уходят в общий файл логов (tauri-plugin-log,
 * `<папка данных>/logs/nakama.log` с ротацией) и в консоль WebView. Вне приложения
 * (голый `vite` в браузере): только консоль.
 */
import { isTauri } from "@tauri-apps/api/core"
import { error, info, warn } from "@tauri-apps/plugin-log"

export type LogLevel = "info" | "warn" | "error"

const sinks = { info, warn, error }

/** Аргументы console.* одной строкой: ошибки со стеком, объекты в виде JSON. */
export function formatLogArgs(args: readonly unknown[]): string {
  return args
    .map((a) => {
      if (a instanceof Error) {
        // В WebKit стек не начинается с сообщения: добавляем его сами.
        const head = `${a.name}: ${a.message}`
        return a.stack ? (a.stack.startsWith(head) ? a.stack : `${head}\n${a.stack}`) : head
      }
      if (typeof a === "string") return a
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    })
    .join(" ")
}

/** Записать в журнал от имени `source` (`app`, `plugin:git`). */
export function writeLog(level: LogLevel, source: string, ...args: unknown[]) {
  console[level](`[${source}]`, ...args)
  if (!isTauri()) return
  // Журнал не должен ронять то, что в него пишет.
  sinks[level](`[${source}] ${formatLogArgs(args)}`).catch(() => {})
}

/** Необработанные ошибки и отклонённые промисы интерфейса пишутся в журнал. */
export function logUncaughtErrors() {
  window.addEventListener("error", (e) => writeLog("error", "ui", e.error ?? e.message))
  window.addEventListener("unhandledrejection", (e) => writeLog("error", "ui", "unhandled rejection:", e.reason))
}
