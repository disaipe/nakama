/**
 * Дерево сессий слева (как секция «Сессии» плагина hermes): группы, свёрнутый список, поиск,
 * своё имя и закрепление. Чистые функции без `ctx` (кроме `TreeSettings`), с модульными тестами.
 */
import type { SessionStatus } from "./session-status.ts"

/** Сколько последних сессий видно в свёрнутой группе (как в Hermes desktop). */
export const PREVIEW_COUNT = 3

/**
 * Какие сессии видны в группе: `recent`: последние `PREVIEW_COUNT` и важные (по умолчанию),
 * `active`: только важные (закреплённые, работающие, открытые, с вопросом или новым ответом), `all`: все.
 */
export type SessionsShown = "recent" | "active" | "all"
export const SESSIONS_SHOWN: readonly SessionsShown[] = ["recent", "active", "all"]

/** Режим из настроек; прежняя настройка «Показывать все сессии» переезжает без миграции. */
export function sessionsShown(value: unknown, legacyShowAll: boolean): SessionsShown {
  return SESSIONS_SHOWN.includes(value as SessionsShown) ? (value as SessionsShown) : legacyShowAll ? "all" : "recent"
}

/** Сколько неважных сессий показывать в свёрнутой группе. */
export function previewLimit(mode: SessionsShown): number {
  return mode === "active" ? 0 : PREVIEW_COUNT
}

/**
 * Свёрнутый список группы: закреплённые и «живые» (работают, открыты во вкладке) видны всегда,
 * из остальных первые `limit`; порядок списка не меняется. `hidden`: сколько скрыто. Одну
 * сессию не прячем: строка «Показать ещё 1» заняла бы столько же места.
 */
export function previewSessions<S extends { id: string; pinned: boolean }>(sessions: S[], sticky: (s: S) => boolean, limit = PREVIEW_COUNT): { shown: S[]; hidden: number } {
  let rest = 0
  const shown = sessions.filter((s) => s.pinned || sticky(s) || rest++ < limit)
  const hidden = sessions.length - shown.length
  return hidden > 1 ? { shown, hidden } : { shown: sessions, hidden: 0 }
}

/** Строка дерева: то, что нужно списку от сессии любого агента. */
export interface TreeSession {
  id: string
  /** Имя для показа (своё имя пользователя важнее имени от агента); пусто: «Новая сессия». */
  title: string
  /** Папка сессии: по ней группы. */
  cwd: string
  pinned: boolean
  /** Последняя активность, мс Unix (0: неизвестно). */
  lastActive: number
}

/** Группа дерева: папка (`cwd`) и её сессии. */
export interface TreeGroup<S extends TreeSession> {
  /** Ключ сворачивания и «Показать ещё»: `dir:<папка>`. */
  key: string
  cwd: string
  sessions: S[]
}

/** Короткое имя папки для группы: последний компонент пути. */
export const folderName = (cwd: string) => cwd.replace(/\/+$/, "").split("/").pop() || cwd

/** Совпадает ли сессия с поиском: имя или папка, без учёта регистра. */
export function matchesQuery(s: TreeSession, query: string): boolean {
  const q = query.trim().toLowerCase()
  return !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q)
}

/**
 * Сессии по папкам: внутри закреплённые сверху, затем по активности; группы по самой свежей
 * сессии, при равенстве по имени папки. Поиск оставляет только совпавшие (пустых групп нет).
 */
export function folderGroups<S extends TreeSession>(sessions: readonly S[], query = ""): TreeGroup<S>[] {
  const groups = new Map<string, S[]>()
  for (const s of sessions) {
    if (!matchesQuery(s, query)) continue
    const list = groups.get(s.cwd) ?? []
    list.push(s)
    groups.set(s.cwd, list)
  }
  const order = (a: S, b: S) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive
  const latest = (list: S[]) => list.reduce((m, s) => Math.max(m, s.lastActive), 0)
  return [...groups]
    .map(([cwd, list]) => ({ key: `dir:${cwd}`, cwd, sessions: list.sort(order) }))
    .sort((a, b) => latest(b.sessions) - latest(a.sessions) || folderName(a.cwd).localeCompare(folderName(b.cwd)))
}

/**
 * Самое громкое состояние скрытых строк (свёрнутая группа: точка на заголовке). Крутилку на
 * заголовке группы Hermes не рисует (`withWorking: false`), у полос и подключений рисует.
 */
export function loudest(statuses: readonly SessionStatus[], withWorking = false): SessionStatus {
  const order: SessionStatus[] = withWorking ? ["waiting", "working", "background", "unread"] : ["waiting", "background", "unread"]
  return order.find((x) => statuses.includes(x)) ?? "idle"
}

/** Своё у сессии, чего нет в протоколе агента: закрепление и имя (хранит плагин). */
export interface SessionMeta {
  pinned?: boolean
  title?: string
}

export type SessionMetaMap = Record<string, SessionMeta>

/** Изменить запись: пустая запись удаляется (настройки не копят мусор). */
export function patchMeta(map: SessionMetaMap, id: string, patch: SessionMeta): SessionMetaMap {
  const next: SessionMeta = { ...map[id], ...patch }
  if (!next.pinned) delete next.pinned
  if (!next.title?.trim()) delete next.title
  const out = { ...map }
  if (Object.keys(next).length) out[id] = next
  else delete out[id]
  return out
}

/** Флажок фильтра «Вида»: ключ в списке скрытых есть: убрать, нет: добавить. */
export function toggleHidden(hidden: readonly string[], key: string): string[] {
  return hidden.includes(key) ? hidden.filter((x) => x !== key) : [...hidden, key]
}

/** Сворачивание групп, «Показать ещё» и режим показа: настройки плагина (как у hermes). */
export class TreeSettings {
  private readonly settings: { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void }
  private readonly changed: () => void

  constructor(settings: { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void }, changed: () => void) {
    this.settings = settings
    this.changed = changed
  }

  collapsed(): string[] {
    return this.settings.get<string[]>("collapsedGroups", [])
  }

  toggle(key: string) {
    const list = this.collapsed()
    this.settings.set("collapsedGroups", list.includes(key) ? list.filter((x) => x !== key) : [...list, key])
    this.changed()
  }

  expanded(): string[] {
    return this.settings.get<string[]>("expandedGroups", [])
  }

  setExpanded(key: string, on: boolean) {
    const list = this.expanded().filter((x) => x !== key)
    this.settings.set("expandedGroups", on ? [...list, key] : list)
    this.changed()
  }

  shown(): SessionsShown {
    return sessionsShown(this.settings.get<unknown>("sessionsShown", null), false)
  }

  setShown(mode: SessionsShown) {
    this.settings.set("sessionsShown", mode)
    this.changed()
  }
}
