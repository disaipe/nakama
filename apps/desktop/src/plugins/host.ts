/**
 * Ядро плагинов: поиск на диске, включение/выключение, контекст `ctx`,
 * отмена всех регистраций плагина и изоляция его ошибок.
 */
import { Channel, invoke, isTauri, type InvokeOptions } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { openUrl } from "@tauri-apps/plugin-opener"
import {
  API_VERSION,
  FileError,
  GitError,
  SyncError,
  TerminalError,
  type CommandHandler,
  type ConfirmOptions,
  type MenuItem,
  type FileChange,
  type FileErrorCode,
  type GitChange,
  type GitErrorCode,
  type GitOpOptions,
  type Dispose,
  type IconComponent,
  type Label,
  type SidebarItemBadge,
  type SidebarItemSlot,
  type PluginContext,
  type PluginManifest,
  type PluginModule,
  type QuickPickOptions,
  type QuickPickResult,
  type SettingField,
  type SpaceBadge,
  type SyncErrorCode,
  type SyncStatus,
  type SyncVault,
  type TerminalErrorCode,
  type TerminalActivity,
  type TerminalExit,
  type TerminalProfile,
  type TerminalProfileInfo,
} from "@nakama/plugin-api"
import type { ComponentType } from "react"
import { toast } from "sonner"
import { openFile } from "@/file-page/open"

import i18n from "@/i18n"
import { contentFontSize, dateTimePrefs } from "@/lib/app-settings"
import { formatDateTime } from "@nakama/plugin-api/date-format"
import { writeLog, type LogLevel } from "@/lib/log"

import { busyAgents, commandLine, createAgents, detail } from "./agents-host"
import { createCompanion } from "./companion-host"
import { createHermes } from "./hermes-host"
import { scopePluginCss } from "./scope-css"
import { sharedModules } from "./shared"
import { persistedStore } from "@/lib/persisted"
import { appSettings, pluginSettings, pluginStorageKey, settingsReady } from "@/lib/settings"
import { StateDoc, type SettingsDoc } from "@nakama/plugin-api/settings-doc"
import {
  activeResource,
  activeTab,
  clearBusy,
  closeResource,
  describeTab,
  focusedGroup,
  keepTab,
  openSpace,
  openTab,
  retargetTabs,
  setTabBusy,
  shownResources,
  pageShown,
  sync,
  tabResources,
  tabsRevision,
} from "./tabs"
import { Registry, Store } from "@/lib/store"

// ---------- состояние для интерфейса ----------

export type PluginStatus = "disabled" | "loading" | "active" | "error" | "invalid"

export interface PluginEntry {
  id: string
  manifest?: PluginManifest
  status: PluginStatus
  /** Ошибка загрузки/активации или последняя ошибка в обработчике плагина. */
  error?: string
  enabled: boolean
  /** Пользователь подтвердил доверие плагину (предупреждение при первом включении). */
  trusted: boolean
  /** В папке плагина есть подробное описание README.md. */
  hasReadme: boolean
}

export interface SidebarEntry {
  key: string
  pluginId: string
  title: Label
  icon?: IconComponent
  /** Полный ключ страницы `<pluginId>.<pageId>`. */
  pageKey?: string
  onSelect?: () => void
  order: number
  /** Полный ключ пространства. */
  space: string
  slot: SidebarItemSlot
  visible?: () => boolean
  badge?: () => SidebarItemBadge | null
}

/** Пункт виден; ошибка в `visible()` плагина скрывает пункт и попадает в его ошибки. */
export function isItemVisible(entry: SidebarEntry): boolean {
  if (!entry.visible) return true
  try {
    return Boolean(entry.visible())
  } catch (e) {
    reportPluginError(entry.pluginId, e)
    return false
  }
}

/** Отметка пункта; ошибка в `badge()` плагина: без отметки. */
export function itemBadge(entry: SidebarEntry): SidebarItemBadge | null {
  if (!entry.badge) return null
  try {
    return entry.badge() ?? null
  } catch (e) {
    reportPluginError(entry.pluginId, e)
    return null
  }
}

export interface PageEntry {
  key: string
  pluginId: string
  title: Label
  component: ComponentType
  /** Полный ключ пространства. */
  space: string
  tabMenu?: (resource: string | null) => MenuItem[]
  folder?: (resource: string | null) => string | null
  /** Раздел: на всю область контента, без вкладки (`PageSpec.section`). */
  section?: boolean
}

/**
 * Рабочая папка активной вкладки (`PageSpec.folder`) группы, где курсор ввода, иначе группы в фокусе:
 * фокус группы ставится щелчком, а ввод мог вернуться в другую с клавиатуры. Ошибка плагина: `null`.
 */
export function activeFolder(): string | null {
  const at = document.activeElement?.closest<HTMLElement>("[data-content-group]")?.dataset.contentGroup
  const tab = activeTab(activeSpace(), at === "1" ? 1 : at === "0" ? 0 : focusedGroup())
  const entry = tab ? pages.get().find((p) => p.key === tab.page) : undefined
  if (!tab || !entry?.folder) return null
  try {
    const dir = entry.folder(tab.resource)
    return typeof dir === "string" && dir ? dir : null
  } catch (e) {
    reportPluginError(entry.pluginId, e)
    return null
  }
}

export interface SpaceEntry {
  /** `<pluginId>.<id>` или `HOME_SPACE`. */
  key: string
  pluginId: string | null
  title: Label
  icon: IconComponent
  order: number
  /** Полный ключ страницы, открываемой при первом входе. */
  page?: string
  /** Пункты меню ярлыка пространства от плагина (уже с изоляцией ошибок). */
  menu?: () => MenuItem[]
}

export interface SidebarSectionEntry {
  key: string
  pluginId: string
  title: Label
  component: ComponentType
  action?: { title: Label; icon: IconComponent; onSelect: () => void }
  order: number
  side: "left" | "right"
  visible?: () => boolean
  /** Полный ключ пространства (для левой панели). */
  space: string
  /** Полные ключи страниц, на которых правая секция может появиться; `undefined`: на любой. */
  pages?: readonly string[]
  collapsible: boolean
}

export interface SettingsPanelEntry {
  key: string
  pluginId: string
  component: ComponentType
  group?: Label
}

export interface SettingsFieldsEntry {
  key: string
  pluginId: string
  fields: readonly SettingField[]
}

/**
 * Может ли на открытой странице быть правая панель: есть правая секция, объявившая эту страницу (или без `pages`),
 * либо правая секция уже видна (плагин не перечислил страницу: панель всё равно не прячем).
 */
export function rightPanelAvailable(entries: readonly SidebarSectionEntry[], page: string | null): boolean {
  return entries.some(
    (s) => s.side === "right" && (!s.pages || (page !== null && s.pages.includes(page)) || isSectionVisible(s)),
  )
}

/** Видна ли секция плагина; ошибка в функции плагина: секция скрыта. */
export function isSectionVisible(entry: SidebarSectionEntry): boolean {
  if (!entry.visible) return true
  try {
    return Boolean(entry.visible())
  } catch (e) {
    reportPluginError(entry.pluginId, e)
    return false
  }
}

/** Текст подписи плагина; ошибка в функции плагина не роняет отрисовку приложения. */
export function resolveLabel(pluginId: string, label: Label): string {
  if (typeof label === "string") return label
  try {
    return String(label())
  } catch (e) {
    reportPluginError(pluginId, e)
    return pluginId
  }
}

export const plugins = new Store<readonly PluginEntry[]>([])
export const pluginsDir = new Store<string>("")

/** Состояние ядра: `not-in-app`: страница открыта в обычном браузере, без Rust-части. */
export type HostState = { kind: "starting" } | { kind: "ready" } | { kind: "not-in-app" } | { kind: "failed"; error: string }
export const hostState = new Store<HostState>({ kind: "starting" })
export const sidebarItems = new Registry<SidebarEntry>()
export const pages = new Registry<PageEntry>()
export const settingsPanels = new Registry<SettingsPanelEntry>()
export const settingsFields = new Registry<SettingsFieldsEntry>()
export const sidebarSections = new Registry<SidebarSectionEntry>()
/** Пространства плагинов; «Главная» (`HOME_SPACE`) принадлежит ядру, в реестре её нет. */
export const spaces = new Registry<SpaceEntry>()
export const HOME_SPACE = "core.home"
/** Отметки пространств в переключателе (`ctx.spaces.setBadge`): ключ пространства → отметка. */
export const spaceBadges = new Store<ReadonlyMap<string, SpaceBadge>>(new Map())

function setSpaceBadge(key: string, badge: SpaceBadge | null) {
  const cur = spaceBadges.get()
  const old = cur.get(key)
  const count = badge ? Math.max(0, Math.floor(Number(badge.count) || 0)) : 0
  const next = count ? { count, attention: !!badge?.attention, busy: !!badge?.busy, tooltip: typeof badge?.tooltip === "string" ? badge.tooltip : undefined } : null
  if (!next ? !old : old && old.count === next.count && old.attention === next.attention && old.busy === next.busy && old.tooltip === next.tooltip) return
  const map = new Map(cur)
  if (next) map.set(key, next)
  else map.delete(key)
  spaceBadges.set(map)
}

/**
 * Открытая страница: `null` это главная, `FILE_PAGE` это «Файл» ядра, иначе ключ страницы плагина
 * `<pluginId>.<pageId>`.
 */
/** Страница «Файл» ядра: просмотр и правка любого файла; ресурс вкладки: абсолютный путь. */
export const FILE_PAGE = "core.file"
/**
 * Диалог «Настройки»: открыт ли и какой раздел: `SETTINGS_APP`, `SETTINGS_PLUGINS` (менеджер
 * плагинов) или id плагина. `info`: в разделе «Плагины» открыто описание (README) этого плагина.
 */
export const SETTINGS_APP = "app"
export const SETTINGS_PLUGINS = "core.plugins"
export const settingsDialog = new Store<{ open: boolean; section: string; info?: string | null }>({ open: false, section: SETTINGS_APP })
export const openSettings = (pluginId: string | null = null) =>
  settingsDialog.set({ open: true, section: pluginId ?? SETTINGS_APP })
/** Меняется, когда файлы плагинов на диске меняются (описание README перечитывается). */
export const pluginFilesRevision = new Store(0)
export const currentPage = new Store<string | null>(null)
/** Меняется при каждой навигации: заголовки-функции (Label) перечитываются, даже если страница та же. */
export const navigationRevision = new Store(0)
/** Плагин попросил перечитать `visible()` своих секций (`ctx.sidebar.refresh`). */
export const sectionsRevision = new Store(0)
/** Запрос «показать секцию сайдбара» (`ctx.sidebar.reveal`); выполняет `SidebarRevealer` внутри SidebarProvider. */
export const sidebarReveal = new Store<{ key: string; side: "left" | "right"; n: number } | null>(null)

// ---------- пространства ----------

/** Выбранное пространство (сохраняется). Его плагин мог ещё не загрузиться (см. `activeSpace`). */
export const selectedSpace = persistedStore<string>("nakama.space", HOME_SPACE, (v): v is string => typeof v === "string")
/** Открытое пространство: выбранное, если оно есть, иначе «Главная». */
export function activeSpace(): string {
  const key = selectedSpace.get()
  return spaces.get().some((s) => s.key === key) ? key : HOME_SPACE
}

/** Открыть страницу (вкладкой; уже открытая активируется). Пространство страницы становится открытым. */
export const navigate = (page: string) => openTab({ page })
export { openSpace }
// Появились или пропали страницы и пространства (плагин включили, выключили): вкладки и открытая страница пересчитываются.
pages.subscribe(() => sync())
spaces.subscribe(() => sync())

// ---------- хранение ----------

// Включение и доверие плагинов: `plugins` в `settings/app.json` (прежде `nakama.plugins` в localStorage).
const STATE_KEY = "plugins"

type Persisted = Record<string, { enabled: boolean; trusted: boolean }>

function loadState(): Persisted {
  const v = appSettings.get<unknown>(STATE_KEY, {})
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Persisted) : {}
}

function saveState() {
  const out: Persisted = {}
  for (const p of plugins.get()) out[p.id] = { enabled: p.enabled, trusted: p.trusted }
  // Сохраняем и состояние плагинов, которых сейчас нет на диске, вдруг вернутся.
  appSettings.set(STATE_KEY, { ...loadState(), ...out })
}

/**
 * Настройки одного плагина (`ctx.settings`): `settings/plugins/<id>.json` (lib/settings.ts) и
 * состояние вида (`ctx.state`): localStorage под прежним ключом `nakama.plugin-settings.<id>`
 * (тот же объект, что копия настроек для отката на прежнюю версию).
 */
class SettingsStore {
  private readonly doc: SettingsDoc
  readonly state: StateDoc

  constructor(id: string) {
    this.doc = pluginSettings(id)
    this.state = new StateDoc(pluginStorageKey(id), localStorage)
  }

  get<T>(key: string, fallback: T): T {
    return this.doc.get(key, fallback)
  }

  set<T>(key: string, value: T) {
    this.doc.set(key, value)
  }

  /** Все значения; новый объект после каждого `set`: годится для useSyncExternalStore. */
  snapshot = () => this.doc.snapshot()

  subscribe = (fn: () => void): Dispose => this.doc.subscribe(fn)

  /** `ctx.state.moveFromSettings`: ключи состояния уходят из файла настроек. */
  moveToState(keys: readonly string[]) {
    this.state.moveFrom(this.doc, keys)
  }
}

const settingsStores = new Map<string, SettingsStore>()
/** Настройки плагина для экрана «Настройки». */
export const settingsOf = (id: string) => {
  let s = settingsStores.get(id)
  if (!s) settingsStores.set(id, (s = new SettingsStore(id)))
  return s
}

// ---------- работа с записями ----------

const entry = (id: string) => plugins.get().find((p) => p.id === id)

function patch(id: string, changes: Partial<PluginEntry>) {
  plugins.update((list) => list.map((p) => (p.id === id ? { ...p, ...changes } : p)))
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Ошибка в обработчике плагина: записываем, но плагин не выключаем. */
export function reportPluginError(id: string, e: unknown) {
  writeLog("error", `plugin:${id}`, e)
  patch(id, { error: message(e) })
}

/** Обёртка обработчика плагина: исключение не уходит в приложение. */
function guard<A extends unknown[]>(id: string, fn: (...args: A) => unknown) {
  return (...args: A) => {
    try {
      const r = fn(...args)
      if (r instanceof Promise) r.catch((e) => reportPluginError(id, e))
    } catch (e) {
      reportPluginError(id, e)
    }
  }
}

// ---------- загрузка ----------

interface DiscoveredPlugin {
  dirName: string
  manifest: unknown
  error: string | null
  hasReadme: boolean
}

function validateManifest(dirName: string, raw: unknown): PluginManifest {
  const m = raw as Partial<PluginManifest> | null
  if (!m || typeof m !== "object") throw new Error("manifest.json must be an object")
  for (const field of ["id", "name", "version"] as const) {
    if (typeof m[field] !== "string" || !m[field]) throw new Error(`manifest.json: "${field}" is required`)
  }
  if (m.id !== dirName) throw new Error(`manifest.json: id "${m.id}" must match folder name "${dirName}"`)
  // Страницы ядра имеют id `core.*`: плагин с таким id перекрыл бы их.
  if (m.id === "core") throw new Error(`manifest.json: id "core" is reserved`)
  if (m.apiVersion !== API_VERSION) {
    throw new Error(`manifest.json: apiVersion ${String(m.apiVersion)} is not supported (app supports ${API_VERSION})`)
  }
  return m as PluginManifest
}

/** Выполняет CommonJS-код плагина с `require`, который отдаёт только общие модули. */
function evaluate(id: string, code: string): PluginModule {
  const module: { exports: Record<string, unknown> } = { exports: {} }
  const require = (name: string) => {
    if (name in sharedModules) return sharedModules[name]
    throw new Error(`requires "${name}", which the app does not provide; bundle it into main.js`)
  }
  // sourceURL: чтобы в DevTools код плагина был виден отдельным файлом.
  const fn = new Function("module", "exports", "require", `${code}\n//# sourceURL=nakama-plugin://${id}/main.js`)
  fn(module, module.exports, require)
  const def = (module.exports.default ?? module.exports) as Partial<PluginModule>
  if (typeof def?.activate !== "function") {
    throw new Error("main.js must `export default definePlugin({ activate(ctx) { ... } })`")
  }
  return def as PluginModule
}

/** Ключи плагинов динамические: проверка ключей приложения (src/i18n/i18next.d.ts) к ним не относится. */
const untypedT = (key: string, options: Record<string, unknown>) =>
  (i18n.t as unknown as (key: string, options: Record<string, unknown>) => string)(key, options)

/** Меняется при смене языка и добавлении переводов: сигнал перерисовки для useT. */
const i18nRevision = new Store(0)
i18n.on("languageChanged", () => i18nRevision.update((n) => n + 1))

// ---------- файлы и закрытие окна ----------

const FILE_ERROR_CODES: readonly FileErrorCode[] = ["denied", "not_found", "conflict", "too_large", "exists", "invalid_name", "io"]

// ---------- меню и диалоги плагинов ----------

/** Обернуть обработчики пунктов меню (и подменю): ошибка плагина не роняет ядро. */
export function guardMenu(items: MenuItem[], wrap: (fn: () => void) => () => void): MenuItem[] {
  return items.map((item) => {
    if ("type" in item) return item
    if ("items" in item) return { ...item, items: guardMenu(item.items, wrap) }
    return { ...item, onSelect: wrap(item.onSelect), ...(item.aside && { aside: { ...item.aside, onSelect: wrap(item.aside.onSelect) } }) }
  })
}

export interface ContextMenuState {
  pluginId: string
  x: number
  y: number
  items: MenuItem[]
  /** Куда вернуть фокус после закрытия (строка дерева и т. п.). */
  returnFocus: HTMLElement | null
}
export interface ConfirmState {
  pluginId: string
  options: ConfirmOptions
  resolve: (ok: boolean) => void
}
export interface QuickPickState {
  /** Номер вызова: новое окно на каждый вызов. */
  n: number
  pluginId: string
  options: QuickPickOptions
  resolve: (result: QuickPickResult | null) => void
}
export const contextMenu = new Store<ContextMenuState | null>(null)
export const confirmDialog = new Store<ConfirmState | null>(null)
export const quickPick = new Store<QuickPickState | null>(null)
let quickPickSeq = 0

function closePluginOverlays(pluginId: string) {
  if (contextMenu.get()?.pluginId === pluginId) contextMenu.set(null)
  const c = confirmDialog.get()
  if (c?.pluginId === pluginId) {
    confirmDialog.set(null)
    c.resolve(false)
  }
  const q = quickPick.get()
  if (q?.pluginId === pluginId) {
    quickPick.set(null)
    q.resolve(null)
  }
}

/** Ошибка Rust-команды `files_*` (`{ code, message }`) → FileError. */
function toFileError(e: unknown): Error {
  const raw = e as { code?: string; message?: string } | null
  if (raw && typeof raw === "object" && FILE_ERROR_CODES.includes(raw.code as FileErrorCode)) {
    return new FileError(raw.code as FileErrorCode, raw.message ?? String(raw.code))
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function filesCall<T>(cmd: string, args: Record<string, unknown> | Uint8Array, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(cmd, args, options)
  } catch (e) {
    throw toFileError(e)
  }
}

const fileListeners = new Map<string, Set<(change: FileChange) => void>>()

const GIT_ERROR_CODES: readonly GitErrorCode[] = [
  "denied",
  "not_repo",
  "not_installed",
  "invalid",
  "timeout",
  "failed",
  "io",
  "cancelled",
  "busy",
  "auth",
  "no_upstream",
  "rejected",
  "diverged",
  "conflict",
  "dirty",
  "not_merged",
  "locked",
  "checked_out",
  "index_locked",
  "changed",
  "not_found",
  "too_large",
  "binary",
  "exists",
  "not_approved",
]

/** Ошибка Rust-команды `git_*` (`{ code, message, stderr }`) → GitError. */
function toGitError(e: unknown): Error {
  const raw = e as { code?: string; message?: string; stderr?: string } | null
  if (raw && typeof raw === "object" && GIT_ERROR_CODES.includes(raw.code as GitErrorCode)) {
    return new GitError(raw.code as GitErrorCode, raw.message ?? String(raw.code), raw.stderr ?? "")
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function gitCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toGitError(e)
  }
}

const gitListeners = new Map<string, Set<(change: GitChange) => void>>()

const SYNC_ERROR_CODES: readonly SyncErrorCode[] = [
  "offline",
  "unauthorized",
  "not_found",
  "invalid",
  "wrong_password",
  "denied",
  "refused",
  "server",
  "io",
  "unsupported",
]

/** Ошибка Rust-команды `sync_*` (`{ code, message }`) → SyncError. */
function toSyncError(e: unknown): Error {
  const raw = e as { code?: string; message?: string } | null
  if (raw && typeof raw === "object" && SYNC_ERROR_CODES.includes(raw.code as SyncErrorCode)) {
    return new SyncError(raw.code as SyncErrorCode, raw.message ?? String(raw.code))
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function syncCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toSyncError(e)
  }
}

/** Хранилище сервера (`encryption`: параметры шифрования) → `SyncVault`. */
function toVault(v: SyncVault & { encryption?: unknown }): SyncVault {
  return { id: v.id, name: v.name, encrypted: v.encryption != null, settings: v.settings, created: v.created }
}

/** Состояние папки из Rust, с лишними для плагина полями (`plugin`, `binding`). */
type RawSyncStatus = SyncStatus & { plugin: string; binding?: string }
const toStatus = ({ plugin: _plugin, binding: _binding, ...s }: RawSyncStatus): SyncStatus => s
const syncListeners = new Map<string, Set<(status: SyncStatus) => void>>()
/** Подписчики с полным состоянием из Rust (канал компаньона: владелец `companion:<плагин>`). */
const rawSyncListeners = new Map<string, Set<(status: RawSyncStatus) => void>>()
/** Прогресс идущих операций git: `<плагин>\0<id операции>` → обработчик. */
const gitProgress = new Map<string, (line: string) => void>()
let gitOpSeq = 0

/** Долгая операция git: id для отмены (`signal`) и прогресса (`onProgress`). */
async function gitOp<T>(id: string, cmd: string, args: Record<string, unknown>, opts: GitOpOptions = {}): Promise<T> {
  const op = `op${++gitOpSeq}`
  const key = `${id}\0${op}`
  if (opts.signal?.aborted) throw new GitError("cancelled", "the operation was cancelled")
  if (opts.onProgress) gitProgress.set(key, opts.onProgress)
  const cancel = () => void invoke("git_cancel", { plugin: id, op })
  opts.signal?.addEventListener("abort", cancel)
  try {
    return await gitCall<T>(cmd, { ...args, plugin: id, op })
  } finally {
    opts.signal?.removeEventListener("abort", cancel)
    gitProgress.delete(key)
  }
}

/** Убрать из настроек операции то, что не уходит в Rust. */
const opData = <T extends GitOpOptions>(o: T | undefined) => {
  const { signal: _signal, onProgress: _onProgress, ...rest } = o ?? ({} as T)
  return rest
}
const TERMINAL_ERROR_CODES: readonly TerminalErrorCode[] = ["not_found", "not_approved", "declined", "invalid", "denied", "io"]

/** Ошибка Rust-команды `terminal_*` (`{ code, message }`) → TerminalError. */
function toTerminalError(e: unknown): Error {
  const raw = e as { code?: string; message?: string } | null
  if (raw && typeof raw === "object" && TERMINAL_ERROR_CODES.includes(raw.code as TerminalErrorCode)) {
    return new TerminalError(raw.code as TerminalErrorCode, raw.message ?? String(raw.code))
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function terminalCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toTerminalError(e)
  }
}

/** Необязательные аргументы `terminal_spawn`: запуск профиля, подключение к tmux или SSH. */
const SPAWN_NONE = { profile: null, cwd: null, tmux: null, ssh: null, sshTmux: null }

/** Запрос ssh через SSH_ASKPASS: показывает и отвечает ядро, плагин секрета не видит. */
export interface AskpassRequest {
  request: string
  plugin: string
  pluginName?: string
  host: string
  prompt: string
  kind: "secret" | "code" | "confirm"
}
export const askpassDialog = new Store<AskpassRequest | null>(null)

/** Ответ диалога (`null`: отмена). */
export function answerAskpass(answer: string | null, remember: boolean) {
  const req = askpassDialog.get()
  if (!req) return
  askpassDialog.set(null)
  void invoke("terminal_askpass_reply", { request: req.request, answer, remember })
}

const sshChangeListeners = new Set<() => void>()
const activityListeners = new Map<string, Set<(a: TerminalActivity) => void>>()
const busyTracked = new Set<string>()
const badgeTracked = new Set<string>()
/** Окно в фокусе: события окна Tauri (у WebKitGTK `document.hasFocus()` не всегда точен). */
let windowFocused = document.hasFocus()
const terminalExitListeners = new Map<string, Set<(id: string, exit: TerminalExit) => void>>()

/** Аргумент для показа: в кавычках, если в нём пробелы или спецсимволы оболочки. */
const shellWord = (w: string) => (w !== "" && /^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)

/**
 * Запуск профиля, который пользователь ещё не одобрял: показать команду, папку и окружение
 * и спросить. Согласие запоминается в Rust для этой версии профиля (отпечаток).
 */
async function approveProfile(pluginId: string, pluginName: string, profileId: string | undefined): Promise<boolean> {
  const { profiles, default: fallback } = await terminalCall<{ profiles: (TerminalProfileInfo & { fingerprint: string })[]; default: string }>(
    "terminal_profiles",
    {},
  )
  const p = profiles.find((x) => x.id === (profileId ?? fallback))
  if (!p) return false
  const t = i18n.t
  const details = [
    { label: t("terminal.command"), value: [p.command, ...p.args].map(shellWord).join(" "), mono: true },
    { label: t("terminal.folder"), value: p.cwd || t("terminal.defaultFolder"), mono: !!p.cwd },
    ...(Object.keys(p.env).length
      ? [{ label: t("terminal.env"), value: Object.entries(p.env).map(([k, v]) => `${k}=${shellWord(v)}`).join("\n"), mono: true }]
      : []),
  ]
  const ok = await new Promise<boolean>((resolve) => {
    confirmDialog.get()?.resolve(false)
    confirmDialog.set({
      pluginId,
      options: {
        title: t("terminal.approveTitle"),
        description: t("terminal.approveIntro", { plugin: pluginName, name: p.name }),
        details,
        note: t("terminal.approveNote"),
        confirmLabel: t("terminal.run"),
      },
      resolve,
    })
  })
  if (ok) await terminalCall("terminal_approve", { id: p.id, fingerprint: p.fingerprint })
  return ok
}

const closeHandlers = new Set<{ pluginId: string; fn: () => void | Promise<void> }>()
const CLOSE_TIMEOUT_MS = 3000

/** Обработчик закрытия окна у ядра (страница «Файл» дописывает несохранённое). */
export function onCoreBeforeClose(fn: () => void | Promise<void>): () => void {
  const handler = { pluginId: "core", fn }
  closeHandlers.add(handler)
  return () => void closeHandlers.delete(handler)
}

/** Агент посреди хода: закрытие nakama его прервёт. `false`: пользователь передумал закрывать. */
async function confirmCloseWithBusyAgents(): Promise<boolean> {
  const busy = await busyAgents()
  if (busy.length === 0) return true
  const names = busy.map((b) => `${b.name} (${plugins.get().find((p) => p.id === b.plugin)?.manifest?.name ?? b.plugin})`).join(", ")
  return new Promise<boolean>((resolve) => {
    confirmDialog.get()?.resolve(false)
    confirmDialog.set({
      pluginId: "core",
      options: {
        title: i18n.t("agents.closeBusyTitle"),
        description: i18n.t("agents.closeBusyDescription", { names }),
        confirmLabel: i18n.t("agents.closeBusyConfirm"),
        danger: true,
      },
      resolve,
    })
  })
}

/** Перед закрытием окна ждём обработчики плагинов (сохранение), но не дольше 3 с. */
async function runCloseHandlers() {
  const all = [...closeHandlers].map(async ({ pluginId, fn }) => {
    try {
      await fn()
    } catch (e) {
      writeLog("error", `plugin:${pluginId}`, "onBeforeClose failed:", e)
    }
  })
  await Promise.race([Promise.all(all), new Promise((r) => setTimeout(r, CLOSE_TIMEOUT_MS))])
}

interface ActivePlugin {
  module: PluginModule
  disposers: Dispose[]
  style?: HTMLStyleElement
}

const active = new Map<string, ActivePlugin>()
const commands = new Map<string, CommandHandler>()

function createContext(manifest: PluginManifest, disposers: Dispose[]): PluginContext {
  const id = manifest.id
  // Ручная отмена убирает регистрацию и из списка очистки при выключении плагина.
  const track = (d: Dispose): Dispose => {
    const once: Dispose = () => {
      const i = disposers.indexOf(once)
      if (i < 0) return
      disposers.splice(i, 1)
      d()
    }
    disposers.push(once)
    return once
  }
  const log = (level: LogLevel) => (...args: unknown[]) => writeLog(level, `plugin:${id}`, ...args)
  /** `space` плагина → полный ключ: свой id, чужой `<pluginId>.<id>`, нет: «Главная». */
  const spaceKey = (space?: string) => (!space ? HOME_SPACE : space.includes(".") ? space : `${id}.${space}`)
  const settings = settingsOf(id)
  // Подключённые сеансы терминала: выключили плагин, вывод больше некуда отдавать (процессы живут).
  const attached = new Set<string>()
  track(() => attached.forEach((session) => void invoke("terminal_detach", { plugin: id, id: session }).catch(() => {})))
  let definedFields: Dispose | null = null // повторный settings.define заменяет поля
  const ns = `plugin:${id}`
  // Новая функция t при каждой смене языка/переводов: по её смене useT перерисовывает компонент.
  let tCache = { rev: -1, fn: (() => "") as PluginContext["i18n"]["t"] }
  const currentT = () => {
    const rev = i18nRevision.get()
    if (tCache.rev !== rev) tCache = { rev, fn: (key, values) => untypedT(key, { ...values, ns }) }
    return tCache.fn
  }

  return {
    manifest: Object.freeze({ ...manifest }),
    i18n: {
      get language() {
        return i18n.language
      },
      addTranslations: (resources) => {
        for (const [lng, strings] of Object.entries(resources)) i18n.addResourceBundle(lng, ns, strings, true, true)
        // Новые строки должны появиться в уже отрисованных компонентах плагина.
        i18nRevision.update((n) => n + 1)
        return track(() => {
          for (const lng of Object.keys(resources)) i18n.removeResourceBundle(lng, ns)
        })
      },
      get t() {
        return currentT()
      },
      subscribe: (fn) => track(i18nRevision.subscribe(fn)),
    },
    sidebar: {
      addItem: (item) =>
        track(
          sidebarItems.add({
            key: `${id}.${item.id}`,
            pluginId: id,
            title: item.title,
            icon: item.icon,
            pageKey: item.page ? `${id}.${item.page}` : undefined,
            onSelect: item.onSelect ? guard(id, item.onSelect) : undefined,
            order: item.order ?? 100,
            space: spaceKey(item.space),
            slot: item.slot === "footer" ? "footer" : "main",
            visible: item.visible,
            badge: item.badge,
          }),
        ),
      addSection: (section) =>
        track(
          sidebarSections.add({
            key: `${id}.${section.id}`,
            pluginId: id,
            title: section.title,
            component: section.component,
            action: section.action && { ...section.action, onSelect: guard(id, section.action.onSelect) },
            order: section.order ?? 100,
            side: section.side ?? "left",
            visible: section.visible,
            space: spaceKey(section.space),
            pages: section.pages?.map((p) => `${id}.${p}`),
            collapsible: section.collapsible ?? false,
          }),
        ),
      refresh: () => sectionsRevision.update((n) => n + 1),
      reveal: (sectionId) => {
        const key = `${id}.${sectionId}`
        const section = sidebarSections.get().find((s) => s.key === key)
        if (!section) return
        // Левая секция другого пространства: сначала переключиться на него.
        if (section.side === "left" && section.space !== activeSpace()) selectedSpace.set(section.space)
        sidebarReveal.set({ key, side: section.side, n: (sidebarReveal.get()?.n ?? 0) + 1 })
      },
    },
    spaces: {
      register: (space) => {
        if (!space.id || space.id.includes(".")) throw new Error(`space id "${space.id}" must be non-empty and have no dots`)
        return track(
          spaces.add({
            key: `${id}.${space.id}`,
            pluginId: id,
            title: space.title,
            icon: space.icon,
            order: space.order ?? 100,
            page: space.page ? `${id}.${space.page}` : undefined,
            menu: space.menu && (() => guardMenu(space.menu!(), (fn) => guard(id, fn))),
          }),
        )
      },
      setBadge: (spaceId, badge) => {
        if (!badgeTracked.has(id)) {
          badgeTracked.add(id)
          track(() => {
            badgeTracked.delete(id)
            for (const key of spaceBadges.get().keys()) if (key.startsWith(`${id}.`)) setSpaceBadge(key, null)
          })
        }
        setSpaceBadge(`${id}.${spaceId}`, badge)
      },
      isOpen: (spaceId) => activeSpace() === `${id}.${spaceId}`,
      subscribe: (fn) => {
        const offSelected = selectedSpace.subscribe(fn)
        const offSpaces = spaces.subscribe(fn)
        return track(() => {
          offSelected()
          offSpaces()
        })
      },
    },
    tabs: {
      open: (tab, how, where) => openTab({ ...tab, page: `${id}.${tab.page}` }, how, where),
      keep: (page, resource) => keepTab((t) => t.page === `${id}.${page}` && t.resource === resource),
      active: (page) => activeResource(`${id}.${page}`),
      list: (page) => tabResources(`${id}.${page}`),
      shown: (page) => shownResources(`${id}.${page}`),
      update: (page, resource, tab) => describeTab(`${id}.${page}`, resource, tab),
      setBusy: (page, resource, busy) => {
        if (!busyTracked.has(id)) {
          busyTracked.add(id)
          track(() => {
            busyTracked.delete(id)
            clearBusy(`${id}.`)
          })
        }
        setTabBusy(`${id}.${page}`, resource, busy)
      },
      retarget: (page, from, to, describe) => retargetTabs(`${id}.${page}`, from, to, describe),
      close: (page, resource) => closeResource(`${id}.${page}`, resource),
      folder: activeFolder,
      subscribe: (fn) => track(tabsRevision.subscribe(fn)),
    },
    pages: {
      register: (page) =>
        track(
          pages.add({
            key: `${id}.${page.id}`,
            pluginId: id,
            title: page.title,
            component: page.component,
            space: spaceKey(page.space),
            tabMenu: page.tabMenu,
            folder: page.folder,
            section: page.section === true,
          }),
        ),
      open: (pageId) => navigate(`${id}.${pageId}`),
      current: () => {
        const page = currentPage.get()
        return page?.startsWith(`${id}.`) ? page.slice(id.length + 1) : null
      },
      shown: (pageId) => pageShown(`${id}.${pageId}`),
      subscribe: (fn) => track(navigationRevision.subscribe(fn)),
      openFile: (path, options) => openFile(path, options),
    },
    commands: {
      register: (cmdId, handler) => {
        const key = `${id}.${cmdId}`
        if (commands.has(key)) throw new Error(`command "${key}" is already registered`)
        commands.set(key, handler)
        return track(() => {
          if (commands.get(key) === handler) commands.delete(key)
        })
      },
      execute: executeCommand as PluginContext["commands"]["execute"],
      has: (fullId) => commands.has(fullId),
    },
    settings: {
      get: (key, fallback) => settings.get(key, fallback),
      set: (key, value) => settings.set(key, value),
      subscribe: (fn) => track(settings.subscribe(fn)),
      define: (fields) => {
        definedFields?.()
        return (definedFields = track(settingsFields.add({ key: id, pluginId: id, fields: [...fields] })))
      },
      registerPanel: (component, options) => track(settingsPanels.add({ key: id, pluginId: id, component, group: options?.group })),
      open: () => openSettings(id),
    },
    state: {
      get: (key, fallback) => settings.state.get(key, fallback),
      set: (key, value) => settings.state.set(key, value),
      subscribe: (fn) => track(settings.state.subscribe(fn)),
      moveFromSettings: (keys) => settings.moveToState(keys),
    },
    files: {
      roots: () => filesCall("files_roots", { plugin: id }),
      addRoot: (options) => filesCall("files_add_root", { plugin: id, title: options?.title ?? null }),
      removeRoot: (root) => filesCall("files_remove_root", { plugin: id, root }),
      tree: (root, options) =>
        filesCall("files_tree", {
          plugin: id,
          root,
          extensions: options?.extensions ?? null,
          keepEmptyDirs: options?.keepEmptyDirs ?? null,
        }),
      createFile: (root, dir, name, content) =>
        filesCall("files_create_file", { plugin: id, root, dir, name, content: content ?? null }),
      createDir: (root, dir, name) => filesCall("files_create_dir", { plugin: id, root, dir, name }),
      rename: (root, path, newName) => filesCall("files_rename", { plugin: id, root, path, newName }),
      trash: (root, path) => filesCall("files_trash", { plugin: id, root, path }),
      reveal: (root, path) => filesCall("files_reveal", { plugin: id, root, path }),
      openExternal: (root, path) => filesCall("files_open_external", { plugin: id, root, path }),
      createBinary: (root, dir, name, bytes) =>
        filesCall("files_create_binary", bytes, {
          headers: { "x-nakama-args": encodeURIComponent(JSON.stringify({ plugin: id, root, dir, name })) },
        }),
      pasteFiles: (root, dir, options) => filesCall("files_paste_files", { plugin: id, root, dir, imageName: options?.imageName ?? null }),
      move: (root, path, destRoot, destDir) => filesCall("files_move", { plugin: id, root, path, destRoot, destDir }),
      copy: (root, path, destRoot, destDir) => filesCall("files_copy", { plugin: id, root, path, destRoot, destDir }),
      readText: (root, path) => filesCall("files_read_text", { plugin: id, root, path }),
      readBytes: async (root, path) =>
        new Uint8Array(await filesCall<ArrayBuffer>("files_read_bytes", { plugin: id, root, path })),
      writeText: (root, path, content, options) =>
        filesCall("files_write_text", { plugin: id, root, path, content, expectedVersion: options?.expectedVersion ?? null }),
      onChange: (listener) => {
        const fn = guard(id, listener)
        let set = fileListeners.get(id)
        if (!set) fileListeners.set(id, (set = new Set()))
        set.add(fn)
        return track(() => {
          set.delete(fn)
        })
      },
    },
    git: {
      version: () => gitCall("git_version", {}),
      repos: () => gitCall("git_repos", { plugin: id }),
      addRepo: (options) => gitCall("git_add_repo", { plugin: id, title: options?.title ?? null }),
      removeRepo: (repo) => gitCall("git_remove_repo", { plugin: id, repo }),
      info: (path) => gitCall("git_info", { plugin: id, path }),
      status: (path) => gitCall("git_status", { plugin: id, path }),
      treeState: (path) => gitCall("git_tree_state", { plugin: id, path }),
      worktrees: (repo) => gitCall("git_worktrees", { plugin: id, repo }),
      reveal: (path) => gitCall("git_reveal", { plugin: id, path }),
      worktreeBase: (repo) => gitCall("git_worktree_base", { plugin: id, repo }),
      pickWorktreeBase: (repo, options) => gitCall("git_pick_worktree_base", { plugin: id, repo, title: options?.title ?? null }),
      addWorktree: (repo, options) => gitCall("git_worktree_add", { plugin: id, repo, options }),
      addWorktreeByScript: async (repo, script) => {
        const run = () => gitCall<string>("git_worktree_script_run", { plugin: id, repo, script })
        try {
          return await run()
        } catch (e) {
          if (!(e instanceof GitError) || e.code !== "not_approved") throw e
        }
        // Не одобрена: показать команду как есть (с {name} и {base}) и спросить; согласие помнит Rust.
        const info = await gitCall<{ program: string; args: string[]; fingerprint: string }>("git_worktree_script_info", { plugin: id, repo, argv: script.argv })
        const ok = await new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({
            pluginId: id,
            options: {
              title: i18n.t("gitScript.approveTitle"),
              description: i18n.t("gitScript.approveIntro", { plugin: manifest.name }),
              details: [detail("folder", repo, true), detail("command", commandLine(info.program, info.args), true)],
              note: i18n.t("gitScript.approveNote"),
              confirmLabel: i18n.t("gitScript.approveRun"),
            },
            resolve,
          })
        })
        if (!ok) throw new GitError("not_approved", "the user did not approve the worktree command")
        await gitCall("git_worktree_script_approve", { plugin: id, repo, argv: script.argv, fingerprint: info.fingerprint })
        return run()
      },
      removeWorktree: (path, options) => gitCall("git_worktree_remove", { plugin: id, path, force: !!options?.force }),
      lockWorktree: (path, reason) => gitCall("git_worktree_lock", { plugin: id, path, reason: reason ?? null }),
      unlockWorktree: (path) => gitCall("git_worktree_unlock", { plugin: id, path }),
      moveWorktree: (path, location) => gitCall("git_worktree_move", { plugin: id, path, location }),
      pruneWorktrees: (repo) => gitCall("git_worktree_prune", { plugin: id, repo }),
      merge: (path, options) => gitCall("git_merge", { plugin: id, path, options }),
      localCommits: (path) => gitCall("git_local_commits", { plugin: id, path }),
      dropCommit: (path, oid) => gitCall("git_drop_commit", { plugin: id, path, oid }),
      rewordCommit: (path, oid, message) => gitCall("git_reword_commit", { plugin: id, path, oid, message }),
      rebase: (path, onto) => gitCall("git_rebase", { plugin: id, path, onto }),
      cherryPick: (path, oid) => gitCall("git_cherry_pick", { plugin: id, path, oid }),
      revert: (path, oid) => gitCall("git_revert", { plugin: id, path, oid }),
      reset: (path, oid, mode) => gitCall("git_reset", { plugin: id, path, oid, mode }),
      operation: (path, action) => gitCall("git_operation", { plugin: id, path, action }),
      resolve: (path, file, side) => gitCall("git_resolve", { plugin: id, path, file, side: side ?? null }),
      stashes: (path) => gitCall("git_stashes", { plugin: id, path }),
      stashPush: (path, options) => gitCall("git_stash_push", { plugin: id, path, options: options ?? {} }),
      stash: (path, entry, action) => gitCall("git_stash", { plugin: id, path, index: entry.index, oid: entry.oid, action }),
      applyPatch: (path, file, patch, target) => gitCall("git_apply_patch", { plugin: id, path, file, patch, target }),
      log: (path, query) => gitCall("git_log", { plugin: id, path, query: query ?? {} }),
      findCommit: (path, oid) => gitCall("git_find_commit", { plugin: id, path, oid }),
      refs: (path) => gitCall("git_refs", { plugin: id, path }),
      commit: (path, oid) => gitCall("git_commit", { plugin: id, path, oid }),
      diff: (path, query) => gitCall("git_diff", { plugin: id, path, query }),
      readFile: (path, file) => gitCall("git_read_file", { plugin: id, path, file }),
      openFile: (path, file) => gitCall("git_open_file", { plugin: id, path, file }),
      baseText: (path, file, from) => gitCall("git_base_text", { plugin: id, path, file, from }),
      writeFile: (path, file, content, options) =>
        gitCall("git_write_file", { plugin: id, path, file, content, expectedVersion: options?.expectedVersion ?? null }),
      listDir: (path, dir) => gitCall("git_list_dir", { plugin: id, path, dir }),
      createFile: (path, file, content) => gitCall("git_create_file", { plugin: id, path, file, content }),
      stage: (path, files) => gitCall("git_stage", { plugin: id, path, paths: files }),
      unstage: (path, files) => gitCall("git_unstage", { plugin: id, path, paths: files }),
      discard: (path, files) => gitCall("git_discard", { plugin: id, path, paths: files }),
      createCommit: (path, options) => gitOp(id, "git_create_commit", { path, options: opData(options) }, options),
      remotes: (path) => gitCall("git_remotes", { plugin: id, path }),
      remoteList: (path) => gitCall("git_remote_list", { plugin: id, path }),
      addRemote: (path, name, url) => gitCall("git_remote_add", { plugin: id, path, name, url }),
      renameRemote: (path, from, to) => gitCall("git_remote_rename", { plugin: id, path, from, to }),
      setRemoteUrl: (path, name, url) => gitCall("git_remote_set_url", { plugin: id, path, name, url }),
      removeRemote: (path, name) => gitCall("git_remote_remove", { plugin: id, path, name }),
      fetch: (path, options) => gitOp(id, "git_fetch", { path, options: opData(options) }, options),
      pull: (path, options) => gitOp(id, "git_pull", { path, options: opData(options) }, options),
      push: (path, options) => gitOp(id, "git_push", { path, options: opData(options) }, options),
      createBranch: (path, options) => gitCall("git_create_branch", { plugin: id, path, options }),
      switch: (path, target) => gitCall("git_switch", { plugin: id, path, options: target }),
      renameBranch: (path, from, to) => gitCall("git_rename_branch", { plugin: id, path, from, to }),
      deleteBranch: (path, name, options) => gitCall("git_delete_branch", { plugin: id, path, name, force: !!options?.force }),
      setUpstream: (path, branch, upstream) => gitCall("git_set_upstream", { plugin: id, path, branch, upstream }),
      createTag: (path, options) => gitCall("git_create_tag", { plugin: id, path, options }),
      deleteTag: (path, name) => gitCall("git_delete_tag", { plugin: id, path, name }),
      pushTags: (path, options) =>
        gitOp(id, "git_push_tags", { path, remote: options.remote, tag: options.tag ?? null }, options),
      deleteRemoteRef: (path, options) =>
        gitOp(id, "git_delete_remote_ref", { path, remote: options.remote, kind: options.kind, name: options.name }, options),
      onChange: (listener) => {
        const fn = guard(id, listener)
        let set = gitListeners.get(id)
        if (!set) gitListeners.set(id, (set = new Set()))
        set.add(fn)
        return track(() => {
          set.delete(fn)
        })
      },
    },
    sync: {
      deviceName: () => syncCall("sync_device_name", {}),
      accounts: () => syncCall("sync_accounts", {}),
      connect: (url, code, deviceName) => syncCall("sync_connect", { url, code, deviceName }),
      disconnect: (account) => syncCall("sync_disconnect", { account }),
      vaults: async (account) => (await syncCall<SyncVault[]>("sync_remote_vaults", { account })).map(toVault),
      devices: (account) => syncCall("sync_devices", { account }),
      invite: (account) => syncCall("sync_invite", { account }),
      revoke: (account, device) => syncCall("sync_revoke", { account, device }),
      bind: async (root, options) =>
        toStatus(await syncCall<RawSyncStatus>("sync_bind", { args: { ...options, plugin: id, root } })),
      unbind: (root) => syncCall("sync_unbind", { plugin: id, root }),
      status: async () => (await syncCall<RawSyncStatus[]>("sync_status", { plugin: id })).map(toStatus),
      syncNow: (root) => syncCall("sync_now", { plugin: id, root }),
      pause: (root, paused) => syncCall("sync_pause", { plugin: id, root, paused }),
      updateVault: async (root, patch) => toVault(await syncCall("sync_vault_settings", { plugin: id, root, patch })),
      conflicts: (root) => syncCall("sync_conflicts", { plugin: id, root }),
      conflictContent: async (root, path) =>
        new Uint8Array(await syncCall<ArrayBuffer>("sync_conflict_content", { plugin: id, root, path })),
      resolve: (root, path, choice) => syncCall("sync_resolve", { plugin: id, root, path, choice }),
      history: (root, path) => syncCall("sync_history", { plugin: id, root, path }),
      versionContent: async (root, blob) =>
        new Uint8Array(await syncCall<ArrayBuffer>("sync_version_content", { plugin: id, root, blob })),
      onStatus: (listener) => {
        const fn = guard(id, listener)
        let set = syncListeners.get(id)
        if (!set) syncListeners.set(id, (set = new Set()))
        set.add(fn)
        return track(() => {
          set.delete(fn)
        })
      },
    },
    companion: createCompanion({
      id,
      name: manifest.name,
      track,
      guard: (fn) => guard(id, fn),
      confirm: (pluginId, options) =>
        new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({ pluginId, options, resolve })
        }),
      call: syncCall,
      subscribe: (key, listener) => {
        let set = rawSyncListeners.get(key)
        if (!set) rawSyncListeners.set(key, (set = new Set()))
        set.add(listener)
        return () => {
          set.delete(listener)
        }
      },
    }),
    ui: {
      desktopNotify: ({ title, body, actionLabel }) =>
        invoke<boolean>("app_notify", { title, body: body ?? "", action: actionLabel ?? i18n.t("notify.open") }).catch((e) => {
          console.warn(`[plugin ${id}] desktop notification failed`, e)
          return false
        }),
      toast: (text, options = {}) => {
        const kind = options.kind ?? "info"
        const action = options.action
        toast[kind](text, {
          description: options.description,
          duration: options.duration ?? (kind === "error" ? 8000 : 4000),
          action: action && { label: action.label, onClick: guard(id, action.onSelect) },
        })
      },
      contextMenu: (event, items) => {
        const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
        let { clientX: x, clientY: y } = event
        // Клавиша «Меню» / Shift+F10: у события нет координат, поэтому открываем у элемента.
        if (x === 0 && y === 0 && target) {
          const r = target.getBoundingClientRect()
          x = r.left + 16
          y = r.bottom
        }
        const wrapped = guardMenu(items, (fn) => guard(id, fn))
        contextMenu.set({ pluginId: id, x, y, items: wrapped, returnFocus: target ?? (document.activeElement as HTMLElement | null) })
      },
      confirm: (options) =>
        new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({ pluginId: id, options, resolve })
        }),
      quickPick: (options) =>
        new Promise<QuickPickResult | null>((resolve) => {
          quickPick.get()?.resolve(null)
          quickPick.set({ n: ++quickPickSeq, pluginId: id, options, resolve })
        }),
      openUrl: async (url) => {
        if (!/^(https?:\/\/|mailto:)/i.test(url.trim())) throw new Error(`unsupported link: ${url}`)
        await openUrl(url.trim())
      },
    },
    terminal: {
      profiles: async () => {
        const r = await terminalCall<{ profiles: (TerminalProfileInfo & { fingerprint?: string })[]; default: string }>("terminal_profiles", {})
        return { default: r.default, profiles: r.profiles.map(({ fingerprint: _f, ...p }) => p) }
      },
      saveProfile: (profile: TerminalProfile) => terminalCall("terminal_save_profile", { profile }),
      removeProfile: (profileId) => terminalCall("terminal_remove_profile", { id: profileId }),
      setDefaultProfile: (profileId) => terminalCall("terminal_set_default", { id: profileId }),
      spawn: async (options) => {
        const args = { ...SPAWN_NONE, plugin: id, profile: options.profile ?? null, cwd: options.cwd ?? null, cols: options.cols, rows: options.rows }
        try {
          return await terminalCall("terminal_spawn", args)
        } catch (e) {
          if (!(e instanceof TerminalError) || e.code !== "not_approved") throw e
          if (!(await approveProfile(id, manifest.name, options.profile))) throw new TerminalError("declined", "the user declined to run the profile")
          return await terminalCall("terminal_spawn", args)
        }
      },
      attachTmux: (options) =>
        terminalCall("terminal_spawn", { ...SPAWN_NONE, plugin: id, profile: options.profile ?? null, tmux: options.name, cols: options.cols, rows: options.rows }),
      connectSsh: (options) =>
        terminalCall("terminal_spawn", { ...SPAWN_NONE, plugin: id, ssh: options.target, sshTmux: !!options.tmux, cols: options.cols, rows: options.rows }),
      sshHosts: () => terminalCall("terminal_ssh_hosts", {}),
      saveSshHost: (host) => terminalCall("terminal_save_host", { host }),
      removeSshHost: (hostId) => terminalCall("terminal_remove_host", { id: hostId }),
      pickSshKey: (options) => terminalCall("terminal_pick_identity", { title: options?.title ?? null }),
      setSshRemember: (target, enabled) => terminalCall("terminal_ssh_remember", { target, enabled }),
      tmuxVersion: () => terminalCall("terminal_tmux_version", {}),
      tmuxSessions: () => terminalCall("terminal_tmux_sessions", { plugin: id }),
      killTmux: (name) => terminalCall("terminal_tmux_kill", { plugin: id, name }),
      renameTmux: (name, title) => terminalCall("terminal_tmux_rename", { plugin: id, name, title }),
      tmuxAppMenu: (session, enabled) => terminalCall("terminal_tmux_app_menu", { plugin: id, id: session, enabled }),
      tmuxMouse: (session) => terminalCall("terminal_tmux_mouse", { plugin: id, id: session }),
      sessions: () => terminalCall("terminal_sessions", { plugin: id }),
      attach: async (session, onData) => {
        const output = new Channel<ArrayBuffer>()
        output.onmessage = (buffer) => {
          const bytes = new Uint8Array(buffer)
          // Подтверждение даём, когда плагин обработал вывод (Promise из onData): иначе Rust приостановит программу.
          const ack = () => void invoke("terminal_ack", { plugin: id, id: session, bytes: bytes.length }).catch(() => {})
          let result: unknown
          try {
            result = onData(bytes)
          } catch (e) {
            reportPluginError(id, e)
          }
          if (result instanceof Promise) result.catch((e) => reportPluginError(id, e)).finally(ack)
          else ack()
        }
        const info = await terminalCall<Awaited<ReturnType<PluginContext["terminal"]["attach"]>>>("terminal_attach", { plugin: id, id: session, output })
        attached.add(session)
        return info
      },
      detach: (session) => {
        attached.delete(session)
        return terminalCall("terminal_detach", { plugin: id, id: session })
      },
      write: (session, data) => terminalCall("terminal_write", { plugin: id, id: session, data }),
      resize: (session, cols, rows) => terminalCall("terminal_resize", { plugin: id, id: session, cols, rows }),
      close: (session, options) => {
        attached.delete(session)
        return terminalCall("terminal_close", { plugin: id, id: session, keepTmux: !!options?.keepTmux })
      },
      onExit: (listener) => {
        const fn = guard(id, listener)
        let set = terminalExitListeners.get(id)
        if (!set) terminalExitListeners.set(id, (set = new Set()))
        set.add(fn)
        return track(() => {
          set.delete(fn)
        })
      },
      activity: () => terminalCall("terminal_activity", { plugin: id }),
      onActivity: (listener) => {
        const fn = guard(id, listener)
        let set = activityListeners.get(id)
        if (!set) activityListeners.set(id, (set = new Set()))
        set.add(fn)
        return track(() => {
          set.delete(fn)
        })
      },
      onSshChange: (listener) => {
        const fn = guard(id, listener)
        sshChangeListeners.add(fn)
        return track(() => {
          sshChangeListeners.delete(fn)
        })
      },
    },
    hermes: createHermes({
      id,
      name: manifest.name,
      track,
      guard: (fn) => guard(id, fn),
      confirm: (pluginId, options) =>
        new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({ pluginId, options, resolve })
        }),
    }),
    agents: createAgents({
      id,
      name: manifest.name,
      track,
      guard: (fn) => guard(id, fn),
      confirm: (pluginId, options) =>
        new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({ pluginId, options, resolve })
        }),
    }),
    app: {
      isFocused: () => windowFocused,
      fontSize: () => contentFontSize.get(),
      onFontSizeChange: (fn) => track(contentFontSize.subscribe(fn)),
      dateTime: () => dateTimePrefs.get(),
      onDateTimeChange: (fn) => track(dateTimePrefs.subscribe(fn)),
      formatDate: (value, style = "datetime") => formatDateTime(value, style, i18n.language, dateTimePrefs.get()),
      onBeforeClose: (fn) => {
        const handler = { pluginId: id, fn }
        closeHandlers.add(handler)
        return track(() => {
          closeHandlers.delete(handler)
        })
      },
    },
    log: { info: log("info"), warn: log("warn"), error: log("error") },
    onDispose: (fn) => {
      track(fn)
    },
  }
}

export async function executeCommand<T = unknown>(fullId: string, ...args: unknown[]): Promise<T> {
  const handler = commands.get(fullId)
  if (!handler) throw new Error(`command "${fullId}" is not registered`)
  return (await handler(...args)) as T
}

function cleanup(id: string, record: ActivePlugin) {
  // Копия: каждая функция отмены сама удаляет себя из record.disposers.
  for (const d of [...record.disposers].reverse()) {
    try {
      d()
    } catch (e) {
      writeLog("error", `plugin:${id}`, "dispose failed:", e)
    }
  }
  record.style?.remove()
  closePluginOverlays(id)
  // Вкладки плагина скрываются сами (страниц больше нет); открытая страница пересчитывается.
  sync()
}

async function activate(id: string) {
  const e = entry(id)
  if (!e?.manifest || active.has(id)) return
  patch(id, { status: "loading", error: undefined })
  const record: ActivePlugin = { module: { activate() {} }, disposers: [] }
  try {
    const code = await invoke<string | null>("read_plugin_file", { id, file: "main.js" })
    if (code == null) throw new Error("main.js not found; build the plugin first")
    const css = await invoke<string | null>("read_plugin_file", { id, file: "main.css" })
    record.module = evaluate(id, code)
    if (css) {
      record.style = document.createElement("style")
      record.style.dataset.nakamaPlugin = id
      // Правила плагина действуют только внутри его области (см. scope-css.ts).
      record.style.textContent = scopePluginCss(css, id)
      document.head.append(record.style)
    }
    await record.module.activate(createContext(e.manifest, record.disposers))
    active.set(id, record)
    patch(id, { status: "active" })
  } catch (err) {
    cleanup(id, record)
    writeLog("error", `plugin:${id}`, "activation failed:", err)
    patch(id, { status: "error", error: message(err) })
  }
}

async function deactivate(id: string) {
  const record = active.get(id)
  if (!record) return
  active.delete(id)
  try {
    await record.module.deactivate?.()
  } catch (e) {
    writeLog("error", `plugin:${id}`, "deactivate failed:", e)
  }
  cleanup(id, record)
}

// Операции над одним плагином выполняются строго по очереди.
const queues = new Map<string, Promise<void>>()
function serial(id: string, op: () => Promise<void>): Promise<void> {
  const next = (queues.get(id) ?? Promise.resolve()).then(op, op)
  queues.set(id, next)
  return next
}

// ---------- публичное API для интерфейса ----------

/** Перечитывает папку плагинов: новые, удалённые, изменённые манифесты. */
export async function refresh(): Promise<void> {
  const state = loadState()
  const found = await invoke<DiscoveredPlugin[]>("list_plugins")
  const next: PluginEntry[] = found.map((d) => {
    const prev = entry(d.dirName)
    const saved = state[d.dirName]
    const base = {
      id: d.dirName,
      enabled: prev?.enabled ?? saved?.enabled ?? false,
      trusted: prev?.trusted ?? saved?.trusted ?? false,
      hasReadme: d.hasReadme,
    }
    let manifest: PluginManifest
    try {
      if (d.error) throw new Error(d.error)
      manifest = validateManifest(d.dirName, d.manifest)
    } catch (err) {
      return { ...base, status: "invalid" as const, error: message(err) }
    }
    const isActive = active.has(d.dirName)
    return {
      ...base,
      manifest,
      status: isActive ? prev!.status : ("disabled" as const),
      error: isActive ? prev?.error : undefined,
    }
  })

  // Плагины, которые пропали с диска или стали невалидными, выключаем. Пока их агенты отвечают,
  // нет: так выглядит и пересборка (vite сначала очищает `dist`), а выключение оборвало бы ход.
  // Плагин работает как был, решение после хода (`reloadWhenIdle` заново читает диск).
  let busy: Set<string> | null = null
  for (const id of [...active.keys()]) {
    const i = next.findIndex((p) => p.id === id)
    if (i >= 0 && next[i]!.status !== "invalid") continue
    busy ??= new Set((await busyAgents()).map((b) => b.plugin))
    const prev = entry(id)
    if (busy.has(id) && prev) {
      if (i >= 0) next[i] = prev
      else next.push(prev)
      deferReload(id)
    } else {
      await serial(id, () => deactivate(id))
    }
  }
  plugins.set(next)

  // Включённые и доверенные, но ещё не запущенные, запускаем.
  await Promise.all(
    next
      .filter((p) => p.enabled && p.trusted && p.status === "disabled")
      .map((p) => serial(p.id, () => activate(p.id))),
  )
}

/** Включить плагин. Для недоверенного сначала нужен `trust(id)` после предупреждения. */
export function enable(id: string): Promise<void> {
  const e = entry(id)
  if (!e?.manifest) return Promise.resolve()
  if (!e.trusted) throw new Error(`plugin "${id}" is not trusted yet`)
  patch(id, { enabled: true })
  saveState()
  return serial(id, () => activate(id))
}

export function trust(id: string) {
  patch(id, { trusted: true })
  saveState()
}

/** Включение и доверие из настроек отличаются от текущих (файл поправили руками): применить. */
function applySavedState() {
  const saved = loadState()
  for (const p of plugins.get()) {
    const s = saved[p.id]
    if (!s || typeof s !== "object") continue
    const trusted = s.trusted === true
    if (trusted !== p.trusted) patch(p.id, { trusted })
    if (s.enabled === true && !p.enabled && trusted && p.manifest) {
      enable(p.id).catch((e) => writeLog("error", "app", `plugin ${p.id}: enable from settings failed:`, e))
    } else if (s.enabled !== true && p.enabled) {
      disable(p.id).catch((e) => writeLog("error", "app", `plugin ${p.id}: disable from settings failed:`, e))
    }
  }
}

export function disable(id: string): Promise<void> {
  patch(id, { enabled: false })
  saveState()
  // Выключили плагин открытого пространства: дальше «Главная», и после включения тоже
  // (перезагрузка кода в `reload` пространство не трогает). Открытая страница ядра остаётся.
  if (spaces.get().find((s) => s.key === activeSpace())?.pluginId === id) selectedSpace.set(HOME_SPACE)
  return serial(id, async () => {
    await deactivate(id)
    patch(id, { status: entry(id)?.manifest ? "disabled" : "invalid", error: undefined })
  })
}

/** Перезагрузка кода плагина (после пересборки). Открытая страница плагина остаётся открытой. */
export function reload(id: string): Promise<void> {
  return serial(id, async () => {
    if (!active.has(id)) return
    await deactivate(id)
    await activate(id)
  })
}

/**
 * Плагины, чья автоперезагрузка ждёт конца хода их агентов ACP. Выключение плагина закрывает
 * процессы его агентов, и пересборка `dist` посреди ответа оборвала бы ход (агент, который сам
 * собирает плагин, оборвал бы себя и соседние сессии). Ход виден только ядру (`agents_busy`),
 * событий конца хода нет: опрос, пока есть отложенные.
 */
const deferredReloads = new Set<string>()
let deferredTimer: ReturnType<typeof setTimeout> | null = null
const DEFERRED_POLL_MS = 2000

const pluginName = (id: string) => plugins.get().find((p) => p.id === id)?.manifest?.name ?? id

/** Отложить перезагрузку до конца хода агентов плагина (уведомление один раз). */
function deferReload(id: string) {
  if (!deferredReloads.has(id)) toast.info(i18n.t("agents.reloadDeferred", { name: pluginName(id) }))
  deferredReloads.add(id)
  if (!deferredTimer) {
    deferredTimer = setTimeout(() => {
      deferredTimer = null
      void reloadDeferred()
    }, DEFERRED_POLL_MS)
  }
}

/** Опрос отложенных: сначала список с диска (пропавший плагин без хода выключится), затем перезагрузка. */
async function reloadDeferred(): Promise<void> {
  const ids = [...deferredReloads]
  await refresh()
  await reloadWhenIdle(ids)
}

/** Перезагрузить изменившиеся плагины; у кого агент отвечает: после хода. */
async function reloadWhenIdle(ids: string[]): Promise<void> {
  const busy = new Set((await busyAgents()).map((b) => b.plugin))
  const now: string[] = []
  for (const id of ids) {
    if (!active.has(id)) deferredReloads.delete(id)
    else if (busy.has(id)) deferReload(id)
    else now.push(id)
  }
  await Promise.all(
    now.map(async (id) => {
      const waited = deferredReloads.delete(id)
      await reload(id)
      if (waited) toast.success(i18n.t("agents.reloadDone", { name: pluginName(id) }))
    }),
  )
}

/** Описание плагина на языке приложения (или README.md); `null`: описания нет. */
export const readPluginReadme = (id: string) =>
  invoke<string | null>("read_plugin_readme", { id, lang: i18n.language || null })

/** Картинка из папки плагина для его описания. */
export const readPluginAsset = async (id: string, path: string) =>
  new Uint8Array(await invoke<ArrayBuffer>("read_plugin_asset", { id, path }))

let started = false

export async function startPluginHost() {
  if (started) return
  started = true
  // В обычном браузере (голый `vite`) Rust-команд нет: честно сообщаем об этом в менеджере.
  if (!isTauri()) {
    hostState.set({ kind: "not-in-app" })
    return
  }
  try {
    // Настройки плагинов и их включение: из файлов настроек (или перенос из localStorage).
    await settingsReady
    pluginsDir.set(await invoke<string>("get_plugins_dir"))
    await refresh()
    hostState.set({ kind: "ready" })
    // Плагины загружены: вернуть вкладки сохранённого пространства.
    sync()
    // `plugins` в app.json поправили руками: включить или выключить плагины.
    appSettings.subscribe(applySavedState)
  } catch (e) {
    hostState.set({ kind: "failed", error: message(e) })
    throw e
  }
  // Изменения в папках, которые пользователь дал плагинам.
  await listen<FileChange & { pluginId: string }>("files://changed", ({ payload }) => {
    const { pluginId, ...change } = payload
    fileListeners.get(pluginId)?.forEach((fn) => fn(change))
  })
  // Изменения в репозиториях, которые пользователь дал плагинам.
  await listen<GitChange & { pluginId: string }>("git://changed", ({ payload }) => {
    const { pluginId, ...change } = payload
    gitListeners.get(pluginId)?.forEach((fn) => fn(change))
  })
  // Состояние синхронизации папок плагинов.
  await listen<RawSyncStatus>("sync://status", ({ payload }) => {
    syncListeners.get(payload.plugin)?.forEach((fn) => fn(toStatus(payload)))
    rawSyncListeners.get(payload.plugin)?.forEach((fn) => fn(payload))
  })
  // Прогресс долгих операций git (fetch, pull, push).
  await listen<{ pluginId: string; op: string; line: string }>("git://progress", ({ payload }) => {
    gitProgress.get(`${payload.pluginId}\0${payload.op}`)?.(payload.line)
  })
  // ssh спрашивает пароль, passphrase или подтверждение: диалог ядра (askpass.rs).
  await listen<AskpassRequest>("terminal://askpass", ({ payload }) => {
    const prev = askpassDialog.get()
    if (prev) void invoke("terminal_askpass_reply", { request: prev.request, answer: null, remember: false })
    askpassDialog.set({ ...payload, pluginName: plugins.get().find((p) => p.id === payload.plugin)?.manifest?.name ?? payload.plugin })
  })
  await listen("terminal://ssh-changed", () => sshChangeListeners.forEach((fn) => fn()))
  await listen<TerminalActivity & { plugin: string }>("terminal://activity", ({ payload: { plugin, ...a } }) => {
    activityListeners.get(plugin)?.forEach((fn) => fn(a))
  })
  await getCurrentWindow().onFocusChanged(({ payload }) => {
    windowFocused = payload
  })
  // Процесс терминала завершился.
  await listen<{ plugin: string; id: string; exit: TerminalExit }>("terminal://exit", ({ payload }) => {
    terminalExitListeners.get(payload.plugin)?.forEach((fn) => fn(payload.id, payload.exit))
  })
  // Закрытие окна: агент посреди хода (процесс в ядре закроется вместе с nakama): спросить;
  // затем ждём, пока плагины сохранят несохранённое.
  await getCurrentWindow().onCloseRequested(async (event) => {
    if (!(await confirmCloseWithBusyAgents())) {
      event.preventDefault()
      return
    }
    await runCloseHandlers()
  })
  // Автоперезагрузка: Rust сообщает, файлы каких плагинов изменились.
  await listen<string[]>("plugins://changed", async (event) => {
    pluginFilesRevision.update((n) => n + 1)
    const wasActive = event.payload.filter((id) => active.has(id))
    await refresh()
    await reloadWhenIdle(wasActive)
  })
}
