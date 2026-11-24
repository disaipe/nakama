/** Список SSH-хостов для левой панели: поиск, избранное, группы. Чистые функции — с тестами. */
import type { TerminalSshConfigHost, TerminalSshHost, TerminalSshTarget } from "@nakama/plugin-api"

export interface SshItem {
  key: string
  target: TerminalSshTarget
  title: string
  /** `user@host:port` — подсказка и поиск. */
  address: string
  comment: string | null
  group: string | null
  saved: boolean
}

export interface SshGroup {
  /** `null` — без раздела; `"\0fav"` — избранное; `"\0saved"` — свои без группы. */
  id: string | null
  items: SshItem[]
}

export const FAVORITES = "\0fav"
export const SAVED = "\0saved"

const addr = (user: string | null, host: string, port: string | number | null) =>
  `${user ? user + "@" : ""}${host}${port ? ":" + port : ""}`

export function sshItems(config: TerminalSshConfigHost[], saved: TerminalSshHost[]): SshItem[] {
  return [
    ...config.map((h) => ({
      key: `config:${h.alias}`,
      target: { kind: "config", alias: h.alias } as const,
      title: h.alias,
      address: addr(h.user, h.hostName ?? h.alias, h.port),
      comment: h.comment,
      group: h.group,
      saved: false,
    })),
    ...saved.map((h) => ({
      key: `saved:${h.id}`,
      target: { kind: "saved", id: h.id } as const,
      title: h.name,
      address: addr(h.user || null, h.host, h.port),
      comment: null,
      group: h.group || SAVED,
      saved: true,
    })),
  ]
}

/** Все слова запроса есть в названии, адресе, комментарии или группе (без учёта регистра). */
export function matches(item: SshItem, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const text = [item.title, item.address, item.comment ?? "", item.group ?? ""].join(" ").toLowerCase()
  return words.every((w) => text.includes(w))
}

/**
 * Группы в порядке конфига: сначала избранное (в порядке отметки), затем разделы конфига
 * и группы своих хостов. При поиске избранное не дублируется в разделах.
 */
export function groupItems(items: SshItem[], favorites: string[], query: string): SshGroup[] {
  const found = items.filter((i) => matches(i, query))
  const fav = favorites.map((k) => found.find((i) => i.key === k)).filter((i): i is SshItem => !!i)
  const favKeys = new Set(fav.map((i) => i.key))
  const groups: SshGroup[] = fav.length ? [{ id: FAVORITES, items: fav }] : []
  for (const item of found) {
    if (query && favKeys.has(item.key)) continue
    let g = groups.find((x) => x.id === item.group && x.id !== FAVORITES)
    if (!g) groups.push((g = { id: item.group, items: [] }))
    g.items.push(item)
  }
  return groups
}

/** Отметить или снять избранное. */
export const toggleFavorite = (favorites: string[], key: string) =>
  favorites.includes(key) ? favorites.filter((k) => k !== key) : [...favorites, key]
