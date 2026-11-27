/** Запрос окна выбора папки на хосте (`remote-folder.tsx`) и разбор пути. */
import type { PluginContext } from "@nakama/plugin-api"

import { CHAT_PAGE, type Agent } from "./agent.ts"

export interface Ask {
  agent: Agent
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

  /** Спросить папку: окно на странице чата (страница открывается). */
  ask(ctx: PluginContext, agent: Agent, title: string, host: string): Promise<string | null> {
    this.current?.resolve(null)
    // Окно рисует страница чата: из секции «Сессии» — сначала открыть её.
    if (ctx.pages.current() !== CHAT_PAGE) ctx.pages.open(CHAT_PAGE)
    return new Promise((resolve) => {
      this.current = { agent, title, host, resolve }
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

