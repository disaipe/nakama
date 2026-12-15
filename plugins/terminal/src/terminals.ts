import {
  TerminalError,
  type PluginContext,
  type TerminalActivity,
  type TerminalExit,
  type TerminalProfileInfo,
  type TerminalSession,
  type TerminalTmuxSession,
  type TerminalSshConfigHost,
  type TerminalSshHost,
  type TerminalSshTarget,
  type MenuItem,
  type TabOpenOptions,
} from "@nakama/plugin-api"
import { Terminal, type ITheme } from "@xterm/xterm"
import { ArchiveIcon, BrushCleaningIcon, ClipboardPasteIcon, CopyIcon, PencilIcon, TextSelectIcon, XIcon } from "lucide-react"
import { FitAddon } from "@xterm/addon-fit"
import { Unicode11Addon } from "@xterm/addon-unicode11"

import { formatDuration, parseShellMark, type ShellMark } from "./activity.ts"
import { isTerminalReport } from "./reports.ts"

/** Страница терминала: ресурс вкладки: id сеанса. */
export const TERM_PAGE = "term"
/** Пространство плагина. */
export const SPACE_ID = "terminal"
export const PROFILES_PAGE = "profiles"
export const HOSTS_PAGE = "hosts"

/** Ключ хоста для избранного: `config:<alias>` или `saved:<id>`. */
export const targetKey = (t: TerminalSshTarget) => (t.kind === "config" ? `config:${t.alias}` : `saved:${t.id}`)

/** Что помнит плагин о сеансе вкладки (для перезапуска после закрытия приложения). */
interface Meta {
  profile: string
  cwd?: string
  title: string
  /** Имя от пользователя: закреплено на вкладке, заголовок от программы в подсказке. */
  name?: string
  /** Сеанс tmux: после перезапуска приложения вкладка подключится к нему снова. */
  tmux?: string
  /** Подключение SSH: перезапуск подключается снова, заголовок вкладки: имя хоста. */
  ssh?: TerminalSshTarget
}

export type EntryState = "starting" | "running" | "exited" | "lost"

/** Где открыть сеанс: `here`: рядом в открытом пространстве, `home`: в пространстве «Терминал». */
export type Place = "here" | "home"

/** Терминал вкладки: xterm и состояние процесса. */
export class Entry {
  readonly id: string
  readonly term: Terminal
  readonly fit: FitAddon
  /** Свой элемент xterm: при смене вкладки переносится, а не создаётся заново. */
  readonly el: HTMLDivElement
  opened = false
  /** Вывод сеанса подключён к xterm (`wire`). */
  wired = false
  /** Идёт повтор вывода, уже показанного прежним xterm: его запросы не отвечать (`attach`). */
  replaying = false
  state: EntryState = "starting"
  exit: TerminalExit | null = null
  /** Заголовок от программы (OSC 0/2): каталог, команда. */
  title = ""
  /** Что передано tmux о меню правого клика (`null`: ещё ничего). */
  appMenu: boolean | null = null
  /** Оболочка шлёт метки OSC 133: занятость по ним, а не по опросу ядра. */
  marks = false
  /** Строка следующей команды (OSC 633;E). */
  pendingCommand: string | null = null
  /** Когда пришёл последний вывод, мс (0: ещё не было): оболочка нового сеанса готова к вводу. */
  outputAt = 0
  constructor(id: string, term: Terminal, fit: FitAddon, el: HTMLDivElement) {
    this.id = id
    this.term = term
    this.fit = fit
    this.el = el
  }
}

const SETTINGS = {
  fontSize: 13,
  fontFamily: "",
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 10000,
  closeOnExit: true,
  notifyDone: true,
}

/** Занят командой: строка команды и начало, мс Unix. */
export interface Busy {
  command: string
  since: number
}

const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const

let probe: CanvasRenderingContext2D | null = null
/** Любой цвет CSS (oklch токенов темы) → запись rgb/rgba, которую понимает xterm. */
function toRgb(color: string, fallback: string): string {
  probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  if (!probe || !color) return fallback
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = fallback
  probe.fillStyle = color
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data
  // theme-colors: data не цвет, а перевод значения токена в формат xterm.
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
}

/** Цвета из токенов темы приложения: фон, текст, выделение и палитра ANSI (`--ansi-*`). */
export function themeOf(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string) => css.getPropertyValue(name).trim()
  const theme: ITheme = {
    background: toRgb(v("--background"), "white"),
    foreground: toRgb(v("--foreground"), "black"),
    cursor: toRgb(v("--foreground"), "black"),
    cursorAccent: toRgb(v("--background"), "white"),
    selectionBackground: toRgb(v("--selection"), "gray"),
  }
  for (const name of ANSI) {
    const c = v(`--ansi-${name.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}`)
    if (c) theme[name] = toRgb(c, "gray")
  }
  return theme
}

async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement("textarea")
    area.value = text
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.append(area)
    area.select()
    document.execCommand("copy")
    area.remove()
  }
}

/** Клавиши, которые остаются приложению (вкладки, пространства, левая панель). */
function isAppKey(e: KeyboardEvent): boolean {
  if (!e.ctrlKey || e.altKey || e.metaKey) return false
  if (e.code === "Tab" || e.code === "PageUp" || e.code === "PageDown") return true
  if (!e.shiftKey && (/^Digit[1-9]$/.test(e.code) || e.code === "KeyB")) return true
  return e.shiftKey && (e.code === "KeyT" || e.code === "KeyW")
}

/** Сеансы терминала плагина: вкладки ↔ процессы в ядре. */
export class Terminals {
  private readonly ctx: PluginContext
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<() => void>()
  /** Сеансы, которые знает ядро (живые и завершившиеся), по id. */
  private live = new Map<string, TerminalSession>()
  /** Сеансы, открытые до этого окна (перезагрузка, переустановка плагина): ядро повторит их вывод. */
  private restored = new Set<string>()
  profiles: TerminalProfileInfo[] = []
  defaultProfile = ""
  /** Версия tmux или `null`: не установлен (профили с tmux не запустятся). */
  tmuxVersion: string | null = null
  /** Сеансы tmux плагина без вкладки (оставлены в фоне). */
  background: TerminalTmuxSession[] = []
  /** SSH-хосты: из `~/.ssh/config` и свои. */
  ssh: {
    config: TerminalSshConfigHost[]
    saved: TerminalSshHost[]
    configPath: string
    ssh: boolean
    remember: string[]
    stored: string[]
  } = { config: [], saved: [], configPath: "~/.ssh/config", ssh: true, remember: [], stored: [] }
  /** Вкладки, которые закрываются с сохранением сеанса tmux. */
  private keepTmux = new Set<string>()
  ready = false
  /** Размер последнего видимого терминала: с ним запускается следующий. */
  private size = { cols: 100, rows: 30 }
  private themeObserver: MutationObserver | null = null
  private settingsTimer: ReturnType<typeof setTimeout> | undefined = undefined
  /** Растёт при любом изменении, для useSyncExternalStore. */
  revision = 0
  /** Занятые терминалы: id вкладки или `bg:<сеанс tmux>` (опрос ядра или метки оболочки). */
  busy = new Map<string, Busy>()
  /** Сеансы по недавности показа (последний: первым): порядок в переключателе. */
  private recent: string[] = []

  constructor(ctx: PluginContext) {
    this.ctx = ctx
    ctx.terminal.onExit((id, exit) => this.onExit(id, exit))
    ctx.terminal.onSshChange(() => void this.refreshSsh())
    ctx.terminal.onActivity((a) => this.onActivity(a))
    ctx.tabs.subscribe(() => this.syncTabs())
    ctx.settings.subscribe(() => this.scheduleSettings())
    // Конфиг SSH могли поправить в редакторе, перечитать, когда окно снова в фокусе.
    const onFocus = () => void this.refreshSsh()
    window.addEventListener("focus", onFocus)
    ctx.onDispose(() => window.removeEventListener("focus", onFocus))
    // Тема приложения сменилась: перекрасить терминалы.
    this.themeObserver = new MutationObserver(() => {
      const theme = themeOf()
      for (const e of this.entries.values()) e.term.options.theme = theme
    })
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] })
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  private notify() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  private setting<K extends keyof typeof SETTINGS>(key: K): (typeof SETTINGS)[K] {
    return this.ctx.settings.get(key, SETTINGS[key])
  }

  private metaMap(): Record<string, Meta> {
    return this.ctx.settings.get<Record<string, Meta>>("sessions", {})
  }

  private setMeta(id: string, meta: Meta | null) {
    const next = { ...this.metaMap() }
    if (meta) next[id] = meta
    else delete next[id]
    this.ctx.settings.set("sessions", next)
  }

  meta(id: string): Meta | undefined {
    return this.metaMap()[id]
  }

  async init() {
    try {
      const [sessions, version] = await Promise.all([this.ctx.terminal.sessions(), this.ctx.terminal.tmuxVersion(), this.loadProfiles()])
      this.live = new Map(sessions.map((s) => [s.id, s]))
      this.restored = new Set(sessions.map((s) => s.id))
      this.tmuxVersion = version
      if (version) await this.reattach()
    } catch (e) {
      this.ctx.log.error("init failed", e)
    }
    this.ready = true
    this.syncTabs()
    for (const id of this.ctx.tabs.list(TERM_PAGE)) if (this.live.has(id)) this.wire(id)
    await Promise.all([this.refreshBackground(), this.refreshSsh()])
    for (const a of await this.ctx.terminal.activity().catch(() => [])) this.onActivity(a)
    this.notify()
  }

  /** Вкладки, чей процесс ушёл вместе с приложением, но сеанс tmux жив: подключить снова. */
  private async reattach() {
    const alive = new Set((await this.ctx.terminal.tmuxSessions()).map((s) => s.name))
    for (const id of this.ctx.tabs.list(TERM_PAGE)) {
      const meta = this.meta(id)
      if (this.live.has(id) || !meta?.tmux || !alive.has(meta.tmux)) continue
      try {
        const s = await this.ctx.terminal.attachTmux({ name: meta.tmux, profile: meta.profile, ...this.size })
        this.live.set(s.id, s)
        this.setMeta(s.id, meta)
        this.ctx.tabs.retarget(TERM_PAGE, id, s.id, () => ({ title: meta.name || meta.title }))
        this.wire(s.id)
      } catch (e) {
        this.ctx.log.warn("reattach failed", meta.tmux, e)
      }
    }
  }

  /** Обновить список сеансов tmux без вкладки. */
  async refreshBackground() {
    if (!this.tmuxVersion) return
    try {
      const tabbed = new Set([...this.live.values()].map((s) => s.tmux).filter(Boolean))
      this.background = (await this.ctx.terminal.tmuxSessions()).filter((s) => !tabbed.has(s.name))
    } catch {
      this.background = []
    }
    this.notify()
  }

  /** Сеанс tmux из фона во вкладку. */
  async openBackground(name: string, place?: Place) {
    try {
      const own = this.background.find((b) => b.name === name)?.title ?? undefined
      const s = await this.ctx.terminal.attachTmux({ name, ...this.size })
      this.live.set(s.id, s)
      const title = name.slice(name.indexOf("_") + 1)
      this.setMeta(s.id, { profile: "", title, name: own, tmux: name })
      this.ctx.tabs.open({ page: TERM_PAGE, resource: s.id, title: own || title }, "new", this.where(s.id, place))
      this.wire(s.id)
      if (place) this.focusSoon(s.id)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.spawn"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
    await this.refreshBackground()
  }

  async killBackground(name: string) {
    const ok = await this.ctx.ui.confirm({
      title: this.ctx.i18n.t("killTitle"),
      description: this.ctx.i18n.t("killDescription"),
      confirmLabel: this.ctx.i18n.t("kill"),
      danger: true,
    })
    if (!ok) return
    await this.ctx.terminal.killTmux(name).catch(() => {})
    await this.refreshBackground()
  }

  /** Что сейчас переименовывается в левой панели: id вкладки или `bg:<сеанс tmux>`. */
  renaming: string | null = null

  /** Поле имени в строке сеанса (секция «Терминалы» раскрывается, если свёрнута). */
  startRename(key: string) {
    this.renaming = key
    this.ctx.sidebar.reveal("sessions")
    this.notify()
  }

  cancelRename() {
    this.renaming = null
    this.notify()
  }

  /** Название строки и вкладки: своё имя, иначе автоматическое. */
  displayTitle(id: string): string {
    return this.meta(id)?.name || this.autoTitle(id)
  }

  /** Автоматическое название: у SSH хост, иначе заголовок от программы или профиль. */
  autoTitle(id: string): string {
    const meta = this.meta(id)
    return (meta?.ssh ? meta.title : this.entries.get(id)?.title || meta?.title) || id
  }

  /** Имя от пользователя (пустое: снова автоматическое). */
  async rename(key: string, value: string) {
    const name = value.trim().replace(/\p{Cc}/gu, " ").slice(0, 100).trim()
    this.renaming = null
    try {
      if (key.startsWith("bg:")) {
        await this.ctx.terminal.renameTmux(key.slice(3), name)
        await this.refreshBackground()
        return
      }
      const meta = this.meta(key)
      if (!meta) return
      this.setMeta(key, { ...meta, name: name || undefined })
      const entry = this.entries.get(key)
      this.ctx.tabs.update(TERM_PAGE, key, {
        title: this.displayTitle(key),
        // Своё имя на вкладке, заголовок программы в подсказке; сняли, подсказка прежняя.
        tooltip: meta.ssh ? this.sshAddress(meta.ssh) : name && entry?.title ? entry.title : this.live.get(key)?.cwd,
      })
      if (meta.tmux) await this.ctx.terminal.renameTmux(meta.tmux, name)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.rename"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    } finally {
      this.notify()
    }
  }

  /** Закрыть вкладку, оставив её сеанс tmux работать в фоне. */
  keepInBackground(id: string) {
    this.keepTmux.add(id)
    this.ctx.tabs.close(TERM_PAGE, id)
  }

  /** Сеанс вкладки работает внутри tmux. */
  isTmux(id: string): boolean {
    return !!this.live.get(id)?.tmux
  }

  /** Профиль сеанса (вид терминала: копирование, меню); открытый из фона: основной. */
  private profileOf(id: string): TerminalProfileInfo | undefined {
    const pid = this.live.get(id)?.profile || this.meta(id)?.profile
    return this.profiles.find((p) => p.id === pid) ?? this.profiles.find((p) => p.id === this.defaultProfile)
  }

  /** Сеансам tmux: чьё меню по правому клику: приложения или tmux (по профилю). */
  private syncTmuxMenus() {
    for (const e of this.entries.values()) {
      if (e.state !== "running" || !this.isTmux(e.id)) continue
      const want = this.profileOf(e.id)?.contextMenu ?? true
      if (e.appMenu === want) continue
      e.appMenu = want
      void this.ctx.terminal.tmuxAppMenu(e.id, want).catch(() => (e.appMenu = null))
    }
  }

  /** Правый клик: меню WebKit никогда; меню приложения, если профиль не отключил и программа не ждёт мышь. */
  private async onContextMenu(entry: Entry, e: MouseEvent) {
    e.preventDefault()
    const profile = this.profileOf(entry.id)
    if (profile && !profile.contextMenu) return
    const at = { clientX: e.clientX, clientY: e.clientY, currentTarget: entry.el }
    if (entry.state === "running") {
      if (this.isTmux(entry.id)) {
        if (await this.ctx.terminal.tmuxMouse(entry.id).catch(() => false)) return
      } else if (entry.term.modes.mouseTrackingMode !== "none") return
    }
    const t = this.ctx.i18n.t
    const term = entry.term
    const items: MenuItem[] = [
      { label: t("menu.copy"), icon: CopyIcon, shortcut: "Ctrl+Shift+C", disabled: !term.hasSelection(), onSelect: () => void writeClipboard(term.getSelection()) },
      { label: t("menu.paste"), icon: ClipboardPasteIcon, shortcut: "Ctrl+Shift+V", disabled: entry.state !== "running", onSelect: () => void this.paste(entry) },
      { label: t("menu.selectAll"), icon: TextSelectIcon, onSelect: () => term.selectAll() },
      ...(this.isTmux(entry.id) ? [] : [{ label: t("menu.clear"), icon: BrushCleaningIcon, onSelect: () => term.clear() }]),
      { type: "separator" },
      { label: t("rename"), icon: PencilIcon, onSelect: () => this.startRename(entry.id) },
      ...(this.isTmux(entry.id) && entry.state === "running"
        ? [{ label: t("keepInBackground"), icon: ArchiveIcon, onSelect: () => this.keepInBackground(entry.id) }]
        : []),
      { label: t("closeTab"), icon: XIcon, shortcut: "Ctrl+Shift+W", onSelect: () => this.ctx.tabs.close(TERM_PAGE, entry.id) },
    ]
    this.ctx.ui.contextMenu(at, items)
  }

  private async paste(entry: Entry) {
    try {
      const text = await navigator.clipboard.readText()
      if (text) entry.term.paste(text)
    } catch {
      // буфер недоступен или пользователь отказал
    }
    entry.term.focus()
  }

  async loadProfiles() {
    const { profiles, default: def } = await this.ctx.terminal.profiles()
    this.profiles = profiles
    this.defaultProfile = def
    this.syncTmuxMenus()
    this.notify()
  }

  /** Профиль запустился после подтверждения в диалоге: снять с него отметку. */
  private refreshApproval(profile: string) {
    if (this.profiles.find((p) => p.id === profile)?.approved === false) void this.loadProfiles()
  }

  profileName(id: string): string {
    return this.profiles.find((p) => p.id === id)?.name ?? id
  }

  /** Новый терминал во вкладке; `place` не задано: где открываются вкладки терминала (как раньше). */
  async create(options: { profile?: string; cwd?: string; place?: Place } = {}) {
    try {
      const s = await this.ctx.terminal.spawn({ profile: options.profile, cwd: options.cwd, ...this.size })
      this.live.set(s.id, s)
      this.refreshApproval(s.profile)
      const title = this.profileName(s.profile)
      this.setMeta(s.id, { profile: s.profile, cwd: options.cwd, title, tmux: s.tmux ?? undefined })
      this.ctx.tabs.open({ page: TERM_PAGE, resource: s.id, title, tooltip: s.cwd }, "new", this.where(s.id, options.place))
      this.wire(s.id)
      if (options.place) this.focusSoon(s.id)
      this.notify()
      return s.id
    } catch (e) {
      if (e instanceof TerminalError && e.code === "declined") return null
      this.ctx.ui.toast(this.ctx.i18n.t("errors.spawn"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      // Профиль мог стать одобренным: обновить отметки.
      void this.loadProfiles()
      return null
    }
  }

  async refreshSsh() {
    try {
      this.ssh = await this.ctx.terminal.sshHosts()
      this.notify()
    } catch (e) {
      this.ctx.log.warn("ssh hosts", e)
    }
  }

  /** «Запоминать пароль» хоста: включить, выключить (сохранённое удаляется) или забыть сохранённое. */
  async setRemember(target: TerminalSshTarget, mode: "on" | "off" | "forget") {
    try {
      if (mode !== "on") await this.ctx.terminal.setSshRemember(target, false)
      if (mode !== "off") await this.ctx.terminal.setSshRemember(target, true)
      if (mode === "forget") this.ctx.ui.toast(this.ctx.i18n.t("ssh.forgotten"), { kind: "success" })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.remember"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
    await this.refreshSsh()
  }

  /** Подпись хоста: `user@host:port`. */
  sshAddress(t: TerminalSshTarget): string {
    if (t.kind === "config") {
      const h = this.ssh.config.find((x) => x.alias === t.alias)
      if (!h) return t.alias
      return `${h.user ? h.user + "@" : ""}${h.hostName ?? h.alias}${h.port ? ":" + h.port : ""}`
    }
    const h = this.ssh.saved.find((x) => x.id === t.id)
    return h ? `${h.user ? h.user + "@" : ""}${h.host}${h.port ? ":" + h.port : ""}` : ""
  }

  sshTitle(t: TerminalSshTarget): string {
    return t.kind === "config" ? t.alias : (this.ssh.saved.find((x) => x.id === t.id)?.name ?? t.id)
  }

  /** Подключение SSH во вкладке; `tmux` по умолчанию из настройки плагина. */
  async connect(target: TerminalSshTarget, tmux = this.ctx.settings.get("sshTmux", false)) {
    try {
      const s = await this.ctx.terminal.connectSsh({ target, tmux: tmux && !!this.tmuxVersion, ...this.size })
      this.live.set(s.id, s)
      const title = this.sshTitle(target)
      this.setMeta(s.id, { profile: "", title, tmux: s.tmux ?? undefined, ssh: target })
      this.ctx.tabs.open({ page: TERM_PAGE, resource: s.id, title, tooltip: this.sshAddress(target) }, "new")
      this.wire(s.id)
      this.notify()
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.ssh"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      void this.refreshSsh()
    }
  }

  /** Тот же профиль и папка заново в этой же вкладке (процесс завершился или потерян). */
  async restart(id: string) {
    const meta = this.meta(id)
    const entry = this.entries.get(id)
    const size = { cols: entry?.term.cols ?? this.size.cols, rows: entry?.term.rows ?? this.size.rows }
    try {
      // Сеанс tmux ещё жив (отключился только клиент): подключиться, а не запускать заново.
      const alive = meta?.tmux && this.tmuxVersion && (await this.ctx.terminal.tmuxSessions()).some((t) => t.name === meta.tmux)
      const s = alive
        ? await this.ctx.terminal.attachTmux({ name: meta.tmux!, profile: meta.profile, ...size })
        : meta?.ssh
          ? await this.ctx.terminal.connectSsh({ target: meta.ssh, tmux: !!meta.tmux && !!this.tmuxVersion, ...size })
          : await this.ctx.terminal.spawn({ profile: meta?.profile || undefined, cwd: meta?.cwd, ...size })
      this.live.set(s.id, s)
      this.refreshApproval(s.profile)
      const title = meta?.ssh ? meta.title : this.profileName(s.profile)
      const name = meta?.name
      this.setMeta(s.id, { profile: s.profile, cwd: meta?.cwd, title, name, tmux: s.tmux ?? undefined, ssh: meta?.ssh })
      // Новый сеанс tmux получает то же имя.
      if (name && s.tmux && !alive) void this.ctx.terminal.renameTmux(s.tmux, name).catch(() => {})
      // Вкладка переходит на новый сеанс; старый закроет syncTabs.
      this.ctx.tabs.retarget(TERM_PAGE, id, s.id, () => ({ title: name || title, tooltip: meta?.ssh ? this.sshAddress(meta.ssh) : s.cwd }))
      this.wire(s.id)
    } catch (e) {
      if (e instanceof TerminalError && e.code === "declined") return
      this.ctx.ui.toast(this.ctx.i18n.t("errors.spawn"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
  }

  /**
   * Подключить вывод сеанса к xterm сразу, не дожидаясь показа вкладки: xterm отвечает на запросы
   * программы и без отрисовки. Иначе новый клиент tmux (вкладки после перезапуска приложения) ждёт
   * ответа на DA, через 5 с перестаёт, а поздний ответ при первом показе вкладки отдаёт оболочке,
   * в строке ввода появляется `1;2c0;276;0c`.
   */
  wire(id: string) {
    const entry = this.entry(id)
    if (entry.wired) return
    entry.wired = true
    void this.attach(entry)
  }

  /** Терминал вкладки (создаётся при подключении сеанса или первом показе). */
  entry(id: string): Entry {
    let e = this.entries.get(id)
    if (e) return e
    const term = new Terminal({
      allowProposedApi: true,
      // До показа: размер последнего терминала (с ним запущен процесс); при показе подгонит fit.
      ...this.size,
      fontFamily: this.setting("fontFamily") || "monospace",
      fontSize: this.setting("fontSize"),
      cursorStyle: this.setting("cursorStyle") as "block" | "bar" | "underline",
      cursorBlink: this.setting("cursorBlink"),
      scrollback: this.setting("scrollback"),
      theme: themeOf(),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = "11"
    const el = document.createElement("div")
    el.className = "term-host"
    el.setAttribute("data-capture-keys", "")
    el.setAttribute("data-term-session", id)
    e = new Entry(id, term, fit, el)
    this.entries.set(id, e)
    const entry = e

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true
      if (isAppKey(ev)) return false
      const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey
      if (ctrlShift && ev.code === "KeyC") {
        if (term.hasSelection()) void writeClipboard(term.getSelection())
        ev.preventDefault()
        return false
      }
      if (ctrlShift && ev.code === "KeyV") {
        ev.preventDefault()
        void this.paste(entry)
        return false
      }
      return true
    })
    // OSC 52: программа (tmux при выделении мышью, nvim) кладёт текст в буфер обмена. Чтение буфера («?») не отдаём.
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(";") + 1)
      if (!b64 || b64 === "?") return true
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
        void writeClipboard(new TextDecoder().decode(bytes))
      } catch {
        // не base64: пропустить
      }
      return true
    })
    term.onSelectionChange(() => {
      if (this.profileOf(id)?.copyOnSelect && term.hasSelection()) void writeClipboard(term.getSelection())
    })
    el.addEventListener("contextmenu", (ev) => void this.onContextMenu(entry, ev))
    term.onData((data) => {
      // Повторный ответ на старый запрос программа не ждёт и отдаёт оболочке («1;2c0;276;0c»).
      if (entry.replaying && isTerminalReport(data)) return
      if (entry.state === "running") void this.ctx.terminal.write(id, data).catch(() => {})
    })
    term.onResize(({ cols, rows }) => {
      this.size = { cols, rows }
      if (entry.state === "running") void this.ctx.terminal.resize(id, cols, rows).catch(() => {})
    })
    term.parser.registerOscHandler(133, (data) => {
      this.onShellMark(entry, parseShellMark(133, data))
      return true
    })
    term.parser.registerOscHandler(633, (data) => {
      this.onShellMark(entry, parseShellMark(633, data))
      return true
    })
    term.onTitleChange((title) => {
      if (!title) return
      // У SSH на вкладке имя хоста; заголовок от удалённой программы в подсказке.
      entry.title = title
      // У SSH на вкладке имя хоста, у переименованного своё имя; заголовок программы в подсказке.
      const meta = this.meta(id)
      if (meta?.ssh || meta?.name) {
        this.ctx.tabs.update(TERM_PAGE, id, { tooltip: title })
        this.notify()
        return
      }
      this.ctx.tabs.update(TERM_PAGE, id, { title })
      this.notify()
    })
    return e
  }

  /** Подключить вывод сеанса к его xterm (через `wire`; до `term.open` xterm копит вывод и отрисует его при открытии). */
  async attach(entry: Entry) {
    const known = this.live.get(entry.id)
    if (!known) {
      entry.state = "lost"
      this.notify()
      return
    }
    try {
      // Первым ядро отдаёт последний вывод. У сеанса из прошлого окна его уже видел прежний xterm,
      // запросы в нём (DA от tmux и т. п.) уже получили ответ.
      let replay = this.restored.delete(entry.id)
      const s = await this.ctx.terminal.attach(
        entry.id,
        (data) =>
          new Promise<void>((resolve) => {
            entry.outputAt = Date.now()
            if (!replay) return entry.term.write(data, resolve)
            // Флаг снимает обратный вызов этого куска: следующий кусок может прийти раньше, чем
            // xterm разберёт этот, но разбирается он строго после.
            replay = false
            entry.replaying = true
            entry.term.write(data, () => {
              entry.replaying = false
              resolve()
            })
          }),
      )
      entry.exit = s.exit
      entry.state = s.exit ? "exited" : "running"
      this.syncTmuxMenus()
      if (s.exit) this.exitMessage(entry, s.exit)
      else void this.ctx.terminal.resize(entry.id, entry.term.cols, entry.term.rows).catch(() => {})
    } catch {
      entry.state = "lost"
    }
    this.notify()
  }

  private exitMessage(entry: Entry, exit: TerminalExit) {
    const text = exit.signal
      ? this.ctx.i18n.t("exit.signal", { signal: exit.signal })
      : this.ctx.i18n.t("exit.code", { code: exit.code })
    // Процесса нет: курсор ввода не нужен (перезапуск: новая вкладка-сеанс с новым xterm).
    entry.term.write(`\r\n\x1b[2m[${text}]\x1b[0m\r\n\x1b[?25l`)
  }

  private onExit(id: string, exit: TerminalExit) {
    this.setBusy(id, null)
    const s = this.live.get(id)
    if (s) this.live.set(id, { ...s, exit })
    const entry = this.entries.get(id)
    if (entry) {
      // Ещё подключается: сообщение напишет attach после накопленного вывода (иначе оно будет дважды).
      if (entry.state === "running") this.exitMessage(entry, exit)
      entry.exit = exit
      entry.state = "exited"
    }
    // Оболочку закрыли как обычно (exit, Ctrl+D): вкладка не нужна.
    if (exit.code === 0 && !exit.signal && this.setting("closeOnExit")) this.ctx.tabs.close(TERM_PAGE, id)
    this.notify()
  }

  /** Вкладку закрыли: закрыть её сеанс и забыть его. */
  private syncTabs() {
    if (!this.ready) return
    const open = new Set(this.ctx.tabs.list(TERM_PAGE))
    const shown = this.ctx.tabs.active(TERM_PAGE)
    this.recent = [...(shown ? [shown] : []), ...this.recent.filter((x) => x !== shown && open.has(x))]
    let changed = false
    let tmuxChanged = false
    for (const [id, s] of [...this.live]) {
      if (open.has(id)) continue
      this.live.delete(id)
      // Сеанс tmux остаётся, если его просили оставить в фоне или к нему уже подключён новый клиент.
      const keepTmux = !!s.tmux && (this.keepTmux.has(id) || [...this.live.values()].some((x) => x.tmux === s.tmux))
      this.keepTmux.delete(id)
      if (s.tmux) tmuxChanged = true
      void this.ctx.terminal
        .close(id, { keepTmux })
        .catch(() => {})
        .then(() => (tmuxChanged ? this.refreshBackground() : undefined))
      changed = true
    }
    for (const [id, e] of this.entries) {
      if (open.has(id)) continue
      e.term.dispose()
      this.entries.delete(id)
      changed = true
    }
    const meta = this.metaMap()
    const stale = Object.keys(meta).filter((id) => !open.has(id))
    if (stale.length) {
      const next = { ...meta }
      for (const id of stale) delete next[id]
      this.ctx.settings.set("sessions", next)
    }
    if (changed) this.notify()
  }

  /**
   * Применить настройки с задержкой. Сразу нельзя: перерисовка всех терминалов (fit) задерживает
   * отпускание кнопки мыши, и стрелка числового поля WebKit успевает сделать второй шаг (10 → 12).
   */
  private scheduleSettings() {
    clearTimeout(this.settingsTimer)
    this.settingsTimer = setTimeout(() => this.applySettings(), 300)
  }

  private applySettings() {
    for (const e of this.entries.values()) {
      const o = e.term.options
      o.fontFamily = this.setting("fontFamily") || "monospace"
      o.fontSize = this.setting("fontSize")
      o.cursorStyle = this.setting("cursorStyle") as "block" | "bar" | "underline"
      o.cursorBlink = this.setting("cursorBlink")
      o.scrollback = this.setting("scrollback")
      if (e.opened && e.el.isConnected) e.fit.fit()
    }
  }

  private setBusy(key: string, busy: Busy | null) {
    if (busy) this.busy.set(key, busy)
    else this.busy.delete(key)
    if (!key.startsWith("bg:")) this.ctx.tabs.setBusy(TERM_PAGE, key, !!busy)
    // Крутилка на ярлыке «Терминал»: видно из любого пространства, что команда ещё идёт.
    const n = this.busy.size
    this.ctx.spaces.setBadge(SPACE_ID, n ? { count: n, busy: true, tooltip: this.ctx.i18n.t("badgeBusy", { count: n }) } : null)
  }

  /** Опрос ядра: терминал занят или освободился. */
  private onActivity(a: TerminalActivity) {
    // Оболочка сама сообщает о командах (OSC 133), она точнее опроса.
    if (a.id && this.entries.get(a.id)?.marks) return
    // Сеанс tmux мог перейти между вкладкой и фоном, прежний ключ больше не нужен.
    if (a.tmux) {
      const keys = [`bg:${a.tmux}`, ...[...this.live.values()].filter((s) => s.tmux === a.tmux).map((s) => s.id)]
      for (const k of keys) if (this.busy.has(k)) this.setBusy(k, null)
    }
    const key = a.id ?? (a.tmux ? `bg:${a.tmux}` : null)
    if (!key) return
    this.setBusy(key, a.running)
    if (a.ended) this.done(key, a.ended, null)
    this.notify()
  }

  /** Метка оболочки OSC 133 / 633: начало, строка, конец команды с кодом. */
  private onShellMark(entry: Entry, mark: ShellMark) {
    if (!mark) return
    if (!entry.marks) {
      entry.marks = true
      // Дальше занятость по меткам; что насчитал опрос, снимаем.
      this.setBusy(entry.id, null)
    }
    if (mark.kind === "command") {
      entry.pendingCommand = mark.command
      return
    }
    if (mark.kind === "start") {
      this.setBusy(entry.id, { command: entry.pendingCommand ?? "", since: Date.now() })
      entry.pendingCommand = null
    } else {
      const busy = this.busy.get(entry.id)
      this.setBusy(entry.id, null)
      if (busy) this.done(entry.id, busy, mark.code)
    }
    this.notify()
  }

  /** Подпись сеанса tmux без вкладки: своё имя или «tmux · <папка>». */
  backgroundName(name: string): string {
    const b = this.background.find((x) => x.name === name)
    return b?.title || this.ctx.i18n.t("bgName", { dir: b?.path.split("/").pop() || "/" })
  }

  /** Терминал виден пользователю: его вкладка на экране (в любой группе) и окно в фокусе. */
  private watched(id: string): boolean {
    const el = this.entries.get(id)?.el
    return this.ctx.app.isFocused() && this.ctx.tabs.shown(TERM_PAGE).includes(id) && !!el?.isConnected && el.offsetParent !== null
  }

  /** Команда завершилась: в фокусе ничего, окно активно: toast, иначе рабочий стол. */
  private done(key: string, busy: Busy, code: number | null) {
    if (!this.setting("notifyDone")) return
    const bg = key.startsWith("bg:")
    if (!bg && this.watched(key)) return
    const t = this.ctx.i18n.t
    const name = bg ? this.backgroundName(key.slice(3)) : this.displayTitle(key)
    const took = formatDuration(Date.now() - busy.since, { h: t("time.h"), m: t("time.m"), s: t("time.s") })
    const command = busy.command || t("done.command")
    const failed = code !== null && code !== 0
    const title = failed ? t("done.failed", { name }) : t("done.title", { name })
    const body = failed ? t("done.bodyCode", { command, took, code }) : t("done.body", { command, took })
    const open = () => (bg ? void this.openBackground(key.slice(3)) : this.ctx.tabs.open({ page: TERM_PAGE, resource: key }, "keep"))
    if (this.ctx.app.isFocused()) {
      this.ctx.ui.toast(title, { kind: failed ? "error" : "success", description: body, action: { label: t("done.open"), onSelect: open } })
    } else {
      void this.ctx.ui.desktopNotify({ title, body, actionLabel: t("done.open") }).then((clicked) => clicked && open())
    }
  }

  /**
   * Куда открыть вкладку сеанса. `here`: в открытом пространстве, в соседней половине (уже на
   * экране: там, где есть); `home`: в пространстве «Терминал».
   */
  private where(id: string, place: Place | undefined): TabOpenOptions | undefined {
    if (place === "home") return { space: "page" }
    if (place === "here") return { space: "current", side: !this.ctx.tabs.shown(TERM_PAGE).includes(id) }
    return undefined
  }

  /** Показать сеанс (вкладка переезжает, если она в другом пространстве) и перевести в него ввод. */
  open(id: string, place: Place) {
    this.ctx.tabs.open({ page: TERM_PAGE, resource: id, title: this.displayTitle(id) }, "keep", this.where(id, place))
    this.focusSoon(id)
  }

  /** Ввод в терминал после того, как страница его покажет (окно выбора, меню уже закрыты). */
  focusSoon(id: string) {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const e = this.entries.get(id)
        if (e?.opened && e.el.isConnected) e.term.focus()
      }),
    )
  }

  /** Сеансы по недавности показа: последний показанный первым. */
  byRecent(): { id: string; title: string; state: EntryState }[] {
    const rank = (id: string) => {
      const i = this.recent.indexOf(id)
      return i < 0 ? Infinity : i
    }
    return this.sessionList()
      .map((s, i) => ({ s, i }))
      .sort((a, b) => rank(a.s.id) - rank(b.s.id) || a.i - b.i)
      .map(({ s }) => s)
  }

  /** Подпись сеанса в списках выбора: команда, если занят, иначе папка запуска. */
  sessionHint(id: string): string {
    const b = this.busy.get(id)
    return b?.command || this.live.get(id)?.cwd || ""
  }

  /**
   * Текст в строку ввода терминала (команда из ответа агента). Куда: `id`; иначе терминал на экране,
   * не занятый командой; нет такого: новый в `cwd` рядом. `run`: и Enter. Вставка как из буфера
   * (bracketed paste): многострочный текст не выполняется по строкам. `true`: вставлено.
   */
  async insert(text: string, options: { id?: string; run?: boolean; cwd?: string } = {}): Promise<boolean> {
    if (!this.ready) return false
    const usable = (id: string) => this.entries.get(id)?.state === "running" && !this.busy.has(id)
    const shown = this.ctx.tabs.shown(TERM_PAGE)
    const active = this.ctx.tabs.active(TERM_PAGE)
    let id: string | null = options.id ?? [active, ...shown].find((x): x is string => !!x && shown.includes(x) && usable(x)) ?? null
    if (id) this.open(id, "here")
    else id = await this.create({ cwd: options.cwd, place: "here" })
    if (!id || !(await this.whenReady(id))) return false
    const entry = this.entries.get(id)!
    const body = text.replace(/\r?\n/g, "\r")
    const data = (entry.term.modes.bracketedPasteMode ? `\x1b[200~${body}\x1b[201~` : body) + (options.run ? "\r" : "")
    try {
      await this.ctx.terminal.write(id, data)
    } catch {
      return false
    }
    this.focusSoon(id)
    return true
  }

  /** Сеанс запущен и оболочка вывела приглашение (вывод стих), но не дольше 5 с. */
  private async whenReady(id: string): Promise<boolean> {
    const until = Date.now() + 5000
    while (Date.now() < until) {
      const e = this.entries.get(id)
      if (!e || e.state === "exited" || e.state === "lost") return false
      if (e.state === "running" && e.outputAt > 0 && Date.now() - e.outputAt > 250) return true
      await new Promise((r) => setTimeout(r, 50))
    }
    return this.entries.get(id)?.state === "running"
  }

  /** Сеансы ядра, у которых есть вкладка, для списка в левой панели. */
  sessionList(): { id: string; title: string; state: EntryState }[] {
    return this.ctx.tabs.list(TERM_PAGE).map((id) => {
      const entry = this.entries.get(id)
      const s = this.live.get(id)
      const state: EntryState = entry?.state ?? (s ? (s.exit ? "exited" : "running") : "lost")
      return { id, title: this.displayTitle(id), state }
    })
  }

  dispose() {
    clearTimeout(this.settingsTimer)
    this.themeObserver?.disconnect()
    for (const e of this.entries.values()) e.term.dispose()
    this.entries.clear()
  }
}
