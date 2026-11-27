/**
 * Подключения и профили Hermes: свой `Agent` (соединение ядра, список сессий, чаты) на пару
 * (подключение, профиль), выбранное подключение секции «Сессии», выбранный профиль у каждого
 * подключения и режим «Все подключения» (секция показывает сессии всех подключений сразу —
 * у каждого его выбранный профиль). Профиль по умолчанию показанного подключения подключён
 * всегда: через него читается список профилей.
 */
import type { HermesConnection, PluginContext } from "@nakama/plugin-api"

import { Agent, CHAT_PAGE, describeError, LOCAL, parseResource, SPACE } from "./agent.ts"
import { addWork } from "./status.ts"

export interface ProfileInfo {
  /** `null` — профиль по умолчанию. */
  name: string | null
  title: string
  model: string
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

export function toProfiles(raw: unknown): ProfileInfo[] {
  const rows = Array.isArray((raw as { profiles?: unknown })?.profiles) ? (raw as { profiles: unknown[] }).profiles : []
  const out: ProfileInfo[] = []
  for (const r of rows) {
    const row = (r && typeof r === "object" ? r : {}) as Record<string, unknown>
    const name = str(row.name)
    if (!name) continue
    const isDefault = row.is_default === true || name === "default"
    out.push({ name: isDefault ? null : name, title: str(row.display_name) || name, model: str(row.model) })
  }
  // Профиль по умолчанию — первым, остальные по имени.
  return out.sort((a, b) => Number(b.name === null) - Number(a.name === null) || a.title.localeCompare(b.title))
}

/** Выбранный профиль у подключений: `{ id подключения: имя профиля }` (`""` — по умолчанию). */
export type ProfileChoice = Record<string, string>

/** Выбранный профиль подключения из настроек (прежняя настройка `profile` — у этого компьютера). */
export function chosenProfile(choice: ProfileChoice, legacy: string, connection: string): string | null {
  if (connection in choice) return choice[connection] || null
  return connection === LOCAL ? legacy || null : null
}

const agentKey = (connection: string, profile: string | null) => `${connection}\0${profile ?? ""}`

export class Profiles {
  readonly ctx: PluginContext
  /** Подключения из ядра: этот компьютер первым. */
  connections: HermesConnection[] = [{ id: LOCAL, kind: "local", name: "", approved: true, signedIn: true }]
  connectionsError: string | null = null
  revision = 0
  /** Изменилось состояние любого профиля (правая панель пересчитывает, какие секции видны). */
  onAgentChange: (() => void) | null = null
  /** Окно выбора папки на хосте удалённого подключения (ставит страница плагина). */
  remoteFolderPicker: ((agent: Agent, title: string) => Promise<string | null>) | null = null

  /** Списки профилей по подключениям. */
  private lists = new Map<string, ProfileInfo[]>()
  private listErrors = new Map<string, string>()
  private agents = new Map<string, Agent>()
  private listeners = new Set<() => void>()
  private stop: (() => void)[] = []
  /** Подключения, у которых уже слушаем статус профиля по умолчанию. */
  private watched = new Set<string>()

  constructor(ctx: PluginContext) {
    this.ctx = ctx
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  /** Выбранное подключение секции «Сессии» (`local` — этот компьютер). */
  get activeConnection(): string {
    const id = this.ctx.settings.get("connection", LOCAL) || LOCAL
    return this.connections.some((c) => c.id === id) ? id : LOCAL
  }

  /** Секция показывает сессии всех подключений. */
  get allConnections(): boolean {
    return this.ctx.settings.get("allConnections", false) && this.connections.length > 1
  }

  profileOf(connection: string): string | null {
    return chosenProfile(this.ctx.settings.get<ProfileChoice>("profiles", {}), this.ctx.settings.get("profile", ""), connection)
  }

  /** Выбранный профиль выбранного подключения. */
  get active(): string | null {
    return this.profileOf(this.activeConnection)
  }

  /** Профили выбранного подключения. */
  get list(): ProfileInfo[] {
    return this.listOf(this.activeConnection)
  }

  listOf(connection: string): ProfileInfo[] {
    return this.lists.get(connection) ?? []
  }

  get listError(): string | null {
    return this.listErrors.get(this.activeConnection) ?? null
  }

  init() {
    this.show()
    void this.loadConnections()
    // Вкладки других подключений и профилей, восстановленные после перезапуска.
    for (const r of this.ctx.tabs.list(CHAT_PAGE)) {
      const p = parseResource(r)
      this.agent(p.connection, p.profile)
    }
  }

  /** Подключить то, что показывает секция: выбранное подключение (или все) с их профилями. */
  private show() {
    const shown = this.allConnections ? this.connections.map((c) => c.id) : [this.activeConnection]
    for (const id of shown) {
      this.watch(id)
      this.agent(id, null)
      this.agent(id, this.profileOf(id))
    }
  }

  /** Список профилей — после подключения профиля по умолчанию (и после каждого переподключения). */
  private watch(connection: string) {
    if (this.watched.has(connection)) return
    this.watched.add(connection)
    this.stop.push(
      this.ctx.hermes.onStatus(
        (s) => {
          if (s.state === "connected") void this.loadProfiles(connection)
        },
        { connection, profile: null },
      ),
    )
  }

  /** Отложенный пересчёт отметки (много изменений подряд — один пересчёт). */
  private badgeTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Отметка пространства «Агент» в переключателе: сессии в работе и ждущие ответа на всех
   * подключениях и профилях, к которым уже есть соединение. Видна из любого пространства.
   */
  private syncBadge = () => {
    if (this.badgeTimer) return
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = null
      const c = this.all().reduce((sum, a) => addWork(sum, a.workCounts()), { working: 0, waiting: 0 })
      const t = this.ctx.i18n.t
      const tooltip = [c.working ? t("badge.working", { count: c.working }) : "", c.waiting ? t("badge.waiting", { count: c.waiting }) : ""].filter(Boolean).join(", ")
      this.ctx.spaces.setBadge(SPACE, { count: c.working + c.waiting, attention: c.waiting > 0, busy: c.working > 0, tooltip })
    }, 100)
  }

  dispose() {
    if (this.badgeTimer) clearTimeout(this.badgeTimer)
    this.stop.splice(0).forEach((fn) => fn())
    for (const a of this.agents.values()) a.dispose()
    this.agents.clear()
    this.listeners.clear()
  }

  /** Состояние пары (подключение, профиль); создаётся и подключается при первом обращении. */
  agent(connection: string, profile: string | null): Agent {
    const key = agentKey(connection, profile)
    const known = this.agents.get(key)
    if (known) return known
    const a = new Agent(this.ctx, profile, connection)
    if (connection !== LOCAL) a.pickFolder = (title) => this.remoteFolderPicker?.(a, title) ?? Promise.resolve(null)
    // `/profile <имя>`: имя профиля или его заголовок; `default` — профиль по умолчанию.
    a.switchProfile = (name) => {
      const n = name.trim().toLowerCase()
      const found = this.listOf(connection).find((p) => (p.name ?? "default").toLowerCase() === n || p.title.toLowerCase() === n)
      if (!found && n !== "default") return false
      this.setProfile(found?.name ?? null, connection)
      return true
    }
    a.onWork = () => {
      this.syncBadge()
      this.onAgentChange?.()
    }
    this.agents.set(key, a)
    void a.init()
    return a
  }

  /** Уже созданное состояние профиля по умолчанию подключения (без нового соединения). */
  peek(connection: string): Agent | null {
    return this.agents.get(agentKey(connection, null)) ?? null
  }

  /** Состояние выбранного подключения и профиля: секция «Сессии» и новые сессии. */
  get current(): Agent {
    return this.agent(this.activeConnection, this.active)
  }

  /** Что показывает секция: выбранное подключение или все (у каждого — выбранный профиль). */
  shown(): Agent[] {
    if (!this.allConnections) return [this.current]
    return this.connections.map((c) => this.agent(c.id, this.profileOf(c.id)))
  }

  /** Все пары, у которых уже есть состояние. */
  all(): Agent[] {
    return [...this.agents.values()]
  }

  /** Подключить заново соединения (все или одного подключения): сменилась программа, вход. */
  async reconnect(connection?: string) {
    await Promise.all(this.all().filter((a) => !connection || a.connection === connection).map((a) => a.connect()))
  }

  /** Состояние для вкладки чата. */
  forResource(resource: string): { agent: Agent; id: string } {
    const r = parseResource(resource)
    return { agent: this.agent(r.connection, r.profile), id: r.id }
  }

  /** Профиль подключения (по умолчанию — выбранного). */
  setProfile(profile: string | null, connection = this.activeConnection) {
    if (profile === this.profileOf(connection)) return
    this.ctx.settings.set("profiles", { ...this.ctx.settings.get<ProfileChoice>("profiles", {}), [connection]: profile ?? "" })
    if (connection === LOCAL) this.ctx.settings.set("profile", profile ?? "")
    this.agent(connection, profile)
    this.changed()
  }

  /** Профиль выбранного подключения. */
  setActive(profile: string | null) {
    this.setProfile(profile)
  }

  setConnection(id: string) {
    if (id === this.activeConnection && !this.allConnections) return
    this.ctx.settings.set("connection", id)
    this.ctx.settings.set("allConnections", false)
    this.show()
    this.changed()
  }

  setAllConnections(on: boolean) {
    this.ctx.settings.set("allConnections", on)
    this.show()
    this.changed()
  }

  /** Перечитать подключения из ядра (изменили в настройках). Удалённых больше не держим. */
  async loadConnections() {
    try {
      const list = await this.ctx.hermes.connections()
      if (list.length) this.connections = list
      this.connectionsError = null
      const ids = new Set(this.connections.map((c) => c.id))
      for (const [key, a] of this.agents) {
        if (ids.has(a.connection)) continue
        a.dispose()
        this.agents.delete(key)
      }
      this.show()
    } catch (e) {
      this.connectionsError = describeError(e)
    }
    this.changed()
  }

  connectionOf(id: string): HermesConnection | null {
    return this.connections.find((c) => c.id === id) ?? null
  }

  /** Название подключения: своё имя, «Этот компьютер» у `local`. */
  connectionTitle(id: string) {
    const c = this.connectionOf(id)
    if (!c || c.kind === "local") return this.ctx.i18n.t("conn.local")
    return c.name
  }

  async loadProfiles(connection = this.activeConnection) {
    try {
      const r = await this.ctx.hermes.request("profiles.list", {}, { connection, profile: null })
      const list = toProfiles(r)
      this.lists.set(connection, list)
      this.listErrors.delete(connection)
      // Выбранного профиля больше нет — вернуться к профилю по умолчанию.
      const chosen = this.profileOf(connection)
      if (chosen && list.length > 0 && !list.some((p) => p.name === chosen)) this.setProfile(null, connection)
    } catch (e) {
      this.listErrors.set(connection, describeError(e))
    }
    this.changed()
  }

  titleOf(profile: string | null, connection = this.activeConnection) {
    return this.listOf(connection).find((p) => p.name === profile)?.title ?? profile ?? this.ctx.i18n.t("profile.default")
  }
}
