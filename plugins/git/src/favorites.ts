/** Избранные ветки: по репозиториям, полные имена ссылок (`refs/heads/x`, `refs/remotes/origin/x`). */
import type { PluginContext } from "@nakama/plugin-api"

import { Observable } from "./observable.ts"

type Stored = Record<string, string[]>

/** Сначала избранные, затем остальные; порядок внутри каждой части сохраняется. */
export function favoritesFirst<T extends { name: string }>(refs: readonly T[], favorites: ReadonlySet<string>): T[] {
  return [...refs.filter((r) => favorites.has(r.name)), ...refs.filter((r) => !favorites.has(r.name))]
}

/** Избранное после переименования ветки: старое имя заменяется новым на том же месте. */
export function renamed(list: readonly string[], from: string, to: string): string[] {
  return list.includes(from) ? list.map((n) => (n === from ? to : n)) : [...list]
}

export class Favorites extends Observable {
  private ctx: PluginContext

  constructor(ctx: PluginContext) {
    super()
    this.ctx = ctx
  }

  private stored(): Stored {
    return this.ctx.settings.get<Stored>("favoriteBranches", {})
  }

  private save(repo: string, list: string[]) {
    const all = { ...this.stored() }
    if (list.length) all[repo] = list
    else delete all[repo]
    this.ctx.settings.set("favoriteBranches", all)
    this.notify()
  }

  of(repo: string): ReadonlySet<string> {
    return new Set(this.stored()[repo] ?? [])
  }

  has(repo: string, ref: string): boolean {
    return (this.stored()[repo] ?? []).includes(ref)
  }

  toggle(repo: string, ref: string) {
    const list = this.stored()[repo] ?? []
    this.save(repo, list.includes(ref) ? list.filter((n) => n !== ref) : [...list, ref])
  }

  /** Локальную ветку переименовали — отметка переезжает на новое имя. */
  rename(repo: string, from: string, to: string) {
    const list = this.stored()[repo] ?? []
    if (list.includes(`refs/heads/${from}`)) this.save(repo, renamed(list, `refs/heads/${from}`, `refs/heads/${to}`))
  }
}
