/**
 * Запрос окна выбора папки на хосте удалённого подключения (`remote-folder.tsx`) и разбор пути.
 * Общий у плагина hermes и «Агентов»: окно рисует страница чата плагина.
 */
import type { HermesConnectionOptions, PluginContext } from "@nakama/plugin-api"

export interface Ask {
  /** Подключение и профиль Hermes, чьи папки показывать. */
  scope: HermesConnectionOptions
  title: string
  /** Название подключения (подпись окна). */
  host: string
  resolve: (path: string | null) => void
}

/** Открытый запрос выбора (одно окно на плагин). */
export class FolderAsk {
  current: Ask | null = null
  private listeners = new Set<() => void>()

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed() {
    this.listeners.forEach((fn) => fn())
  }

  /** Страница чата плагина: окно рисует она. */
  private readonly page: string

  constructor(page: string) {
    this.page = page
  }

  /** Спросить папку: окно на странице чата (страница открывается). */
  ask(ctx: PluginContext, scope: HermesConnectionOptions, title: string, host: string): Promise<string | null> {
    this.current?.resolve(null)
    // Окно рисует страница чата: из секции «Сессии» сначала открыть её.
    if (ctx.pages.current() !== this.page) ctx.pages.open(this.page)
    return new Promise((resolve) => {
      this.current = { scope, title, host, resolve }
      this.changed()
    })
  }

  answer(path: string | null) {
    const c = this.current
    this.current = null
    this.changed()
    c?.resolve(path)
  }
}

/** Родительская папка пути (`/a/b` → `/a`, `/` → `/`). */
export function parentDir(path: string): string {
  const p = path.replace(/\/+$/, "")
  const i = p.lastIndexOf("/")
  return i <= 0 ? "/" : p.slice(0, i)
}

