/**
 * Ядро плагинов: поиск на диске, включение/выключение, контекст `ctx`,
 * отмена всех регистраций плагина и изоляция его ошибок.
 */
import { invoke, isTauri } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import {
  API_VERSION,
  FileError,
  GitError,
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
  type PluginContext,
  type PluginManifest,
  type PluginModule,
  type SettingField,
} from "@nakama/plugin-api"
import type { ComponentType } from "react"
import { toast } from "sonner"

import i18n from "@/i18n"
import { writeLog, type LogLevel } from "@/lib/log"

import { scopePluginCss } from "./scope-css"
import { sharedModules } from "./shared"
import { persistedStore } from "@/lib/persisted"
import { activeResource, closeResource, describeTab, keepTab, openSpace, openTab, retargetTabs, sync, tabResources, tabsRevision } from "./tabs"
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
}

export interface PageEntry {
  key: string
  pluginId: string
  title: Label
  component: ComponentType
  /** Полный ключ пространства. */
  space: string
  tabMenu?: (resource: string | null) => MenuItem[]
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
}

export interface SettingsPanelEntry {
  key: string
  pluginId: string
  component: ComponentType
}

export interface SettingsFieldsEntry {
  key: string
  pluginId: string
  fields: readonly SettingField[]
}

/** Видна ли секция плагина; ошибка в функции плагина — секция скрыта. */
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

/** Состояние ядра: `not-in-app` — страница открыта в обычном браузере, без Rust-части. */
export type HostState = { kind: "starting" } | { kind: "ready" } | { kind: "not-in-app" } | { kind: "failed"; error: string }
export const hostState = new Store<HostState>({ kind: "starting" })
export const sidebarItems = new Registry<SidebarEntry>()
export const pages = new Registry<PageEntry>()
export const settingsPanels = new Registry<SettingsPanelEntry>()
export const settingsFields = new Registry<SettingsFieldsEntry>()
export const sidebarSections = new Registry<SidebarSectionEntry>()
/** Пространства плагинов; «Главная» (`HOME_SPACE`) — ядра, в реестре её нет. */
export const spaces = new Registry<SpaceEntry>()
export const HOME_SPACE = "core.home"

/**
 * Открытая страница: `null` — главная, `PLUGINS_PAGE` — менеджер, `pluginInfoPage(id)` —
 * описание плагина, иначе ключ страницы плагина `<pluginId>.<pageId>`.
 */
export const PLUGINS_PAGE = "core.plugins"
const PLUGIN_INFO_PREFIX = "core.plugin-info:"
export const pluginInfoPage = (id: string) => PLUGIN_INFO_PREFIX + id
export const pluginInfoId = (page: string | null) =>
  page?.startsWith(PLUGIN_INFO_PREFIX) ? page.slice(PLUGIN_INFO_PREFIX.length) : null
/** Диалог «Настройки»: открыт ли и какой раздел — `SETTINGS_APP` или id плагина. */
export const SETTINGS_APP = "app"
export const settingsDialog = new Store<{ open: boolean; section: string }>({ open: false, section: SETTINGS_APP })
export const openSettings = (pluginId: string | null = null) =>
  settingsDialog.set({ open: true, section: pluginId ?? SETTINGS_APP })
/** Меняется, когда файлы плагинов на диске меняются (описание README перечитывается). */
export const pluginFilesRevision = new Store(0)
export const currentPage = new Store<string | null>(null)
/** Меняется при каждой навигации — заголовки-функции (Label) перечитываются, даже если страница та же. */
export const navigationRevision = new Store(0)
/** Запрос «показать секцию сайдбара» (`ctx.sidebar.reveal`); выполняет `SidebarRevealer` внутри SidebarProvider. */
export const sidebarReveal = new Store<{ key: string; side: "left" | "right"; n: number } | null>(null)

// ---------- пространства ----------

/** Выбранное пространство (сохраняется). Его плагин мог ещё не загрузиться — см. `activeSpace`. */
export const selectedSpace = persistedStore<string>("nakama.space", HOME_SPACE, (v): v is string => typeof v === "string")
/** Открытое пространство: выбранное, если оно есть, иначе «Главная». */
export function activeSpace(): string {
  const key = selectedSpace.get()
  return spaces.get().some((s) => s.key === key) ? key : HOME_SPACE
}

/** Открыть страницу (вкладкой; уже открытая — активируется). Пространство страницы становится открытым. */
export const navigate = (page: string) => openTab({ page })
export { openSpace }
// Появились или пропали страницы и пространства (плагин включили, выключили) — вкладки и открытая страница пересчитываются.
pages.subscribe(() => sync())
spaces.subscribe(() => sync())

// ---------- хранение ----------

const STATE_KEY = "nakama.plugins"
const SETTINGS_PREFIX = "nakama.plugin-settings."

type Persisted = Record<string, { enabled: boolean; trusted: boolean }>

function loadState(): Persisted {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}") as Persisted
  } catch {
    return {}
  }
}

function saveState() {
  const out: Persisted = {}
  for (const p of plugins.get()) out[p.id] = { enabled: p.enabled, trusted: p.trusted }
  // Сохраняем и состояние плагинов, которых сейчас нет на диске, — вдруг вернутся.
  localStorage.setItem(STATE_KEY, JSON.stringify({ ...loadState(), ...out }))
}

/** Настройки одного плагина: кэш в памяти (стабильные ссылки для React) + localStorage. */
class SettingsStore {
  private data: Record<string, unknown>
  private listeners = new Set<() => void>()

  constructor(private id: string) {
    try {
      this.data = JSON.parse(localStorage.getItem(SETTINGS_PREFIX + id) ?? "{}")
    } catch {
      this.data = {}
    }
  }

  get<T>(key: string, fallback: T): T {
    return key in this.data ? (this.data[key] as T) : fallback
  }

  set<T>(key: string, value: T) {
    this.data = { ...this.data, [key]: value }
    localStorage.setItem(SETTINGS_PREFIX + this.id, JSON.stringify(this.data))
    this.listeners.forEach((fn) => fn())
  }

  /** Все значения; новый объект после каждого `set` — годится для useSyncExternalStore. */
  snapshot = () => this.data

  subscribe = (fn: () => void): Dispose => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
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
  // Страницы ядра — `core.*`: плагин с таким id перекрыл бы их.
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
    throw new Error(`requires "${name}", which the app does not provide — bundle it into main.js`)
  }
  // sourceURL — чтобы в DevTools код плагина был виден отдельным файлом.
  const fn = new Function("module", "exports", "require", `${code}\n//# sourceURL=nakama-plugin://${id}/main.js`)
  fn(module, module.exports, require)
  const def = (module.exports.default ?? module.exports) as Partial<PluginModule>
  if (typeof def?.activate !== "function") {
    throw new Error("main.js must `export default definePlugin({ activate(ctx) { ... } })`")
  }
  return def as PluginModule
}

/** Ключи плагинов динамические — проверка ключей приложения (src/i18n/i18next.d.ts) к ним не относится. */
const untypedT = (key: string, options: Record<string, unknown>) =>
  (i18n.t as unknown as (key: string, options: Record<string, unknown>) => string)(key, options)

/** Меняется при смене языка и добавлении переводов — сигнал перерисовки для useT. */
const i18nRevision = new Store(0)
i18n.on("languageChanged", () => i18nRevision.update((n) => n + 1))

// ---------- файлы и закрытие окна ----------

const FILE_ERROR_CODES: readonly FileErrorCode[] = ["denied", "not_found", "conflict", "too_large", "exists", "invalid_name", "io"]

// ---------- меню и диалоги плагинов ----------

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
export const contextMenu = new Store<ContextMenuState | null>(null)
export const confirmDialog = new Store<ConfirmState | null>(null)

function closePluginOverlays(pluginId: string) {
  if (contextMenu.get()?.pluginId === pluginId) contextMenu.set(null)
  const c = confirmDialog.get()
  if (c?.pluginId === pluginId) {
    confirmDialog.set(null)
    c.resolve(false)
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

async function filesCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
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
  "exists",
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
const closeHandlers = new Set<{ pluginId: string; fn: () => void | Promise<void> }>()
const CLOSE_TIMEOUT_MS = 3000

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
  /** `space` плагина → полный ключ: свой id, чужой `<pluginId>.<id>`, нет — «Главная». */
  const spaceKey = (space?: string) => (!space ? HOME_SPACE : space.includes(".") ? space : `${id}.${space}`)
  const settings = settingsOf(id)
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
          }),
        ),
      reveal: (sectionId) => {
        const key = `${id}.${sectionId}`
        const section = sidebarSections.get().find((s) => s.key === key)
        if (!section) return
        // Левая секция другого пространства — сначала переключиться на него.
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
          }),
        )
      },
    },
    tabs: {
      open: (tab, how) => openTab({ ...tab, page: `${id}.${tab.page}` }, how),
      keep: (page, resource) => keepTab((t) => t.page === `${id}.${page}` && t.resource === resource),
      active: (page) => activeResource(`${id}.${page}`),
      list: (page) => tabResources(`${id}.${page}`),
      update: (page, resource, tab) => describeTab(`${id}.${page}`, resource, tab),
      retarget: (page, from, to, describe) => retargetTabs(`${id}.${page}`, from, to, describe),
      close: (page, resource) => closeResource(`${id}.${page}`, resource),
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
          }),
        ),
      open: (pageId) => navigate(`${id}.${pageId}`),
      current: () => {
        const page = currentPage.get()
        return page?.startsWith(`${id}.`) ? page.slice(id.length + 1) : null
      },
      subscribe: (fn) => track(navigationRevision.subscribe(fn)),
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
    },
    settings: {
      get: (key, fallback) => settings.get(key, fallback),
      set: (key, value) => settings.set(key, value),
      subscribe: (fn) => track(settings.subscribe(fn)),
      define: (fields) => {
        definedFields?.()
        return (definedFields = track(settingsFields.add({ key: id, pluginId: id, fields: [...fields] })))
      },
      registerPanel: (component) => track(settingsPanels.add({ key: id, pluginId: id, component })),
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
      worktrees: (repo) => gitCall("git_worktrees", { plugin: id, repo }),
      reveal: (path) => gitCall("git_reveal", { plugin: id, path }),
      worktreeBase: (repo) => gitCall("git_worktree_base", { plugin: id, repo }),
      pickWorktreeBase: (repo, options) => gitCall("git_pick_worktree_base", { plugin: id, repo, title: options?.title ?? null }),
      addWorktree: (repo, options) => gitCall("git_worktree_add", { plugin: id, repo, options }),
      removeWorktree: (path, options) => gitCall("git_worktree_remove", { plugin: id, path, force: !!options?.force }),
      lockWorktree: (path, reason) => gitCall("git_worktree_lock", { plugin: id, path, reason: reason ?? null }),
      unlockWorktree: (path) => gitCall("git_worktree_unlock", { plugin: id, path }),
      moveWorktree: (path, location) => gitCall("git_worktree_move", { plugin: id, path, location }),
      pruneWorktrees: (repo) => gitCall("git_worktree_prune", { plugin: id, repo }),
      merge: (path, options) => gitCall("git_merge", { plugin: id, path, options }),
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
    ui: {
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
        // Клавиша «Меню» / Shift+F10: у события нет координат — открываем у элемента.
        if (x === 0 && y === 0 && target) {
          const r = target.getBoundingClientRect()
          x = r.left + 16
          y = r.bottom
        }
        const wrapped = items.map((item) => ("type" in item ? item : { ...item, onSelect: guard(id, item.onSelect) }))
        contextMenu.set({ pluginId: id, x, y, items: wrapped, returnFocus: target ?? (document.activeElement as HTMLElement | null) })
      },
      confirm: (options) =>
        new Promise<boolean>((resolve) => {
          confirmDialog.get()?.resolve(false)
          confirmDialog.set({ pluginId: id, options, resolve })
        }),
    },
    app: {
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
    if (code == null) throw new Error("main.js not found — build the plugin first")
    const css = await invoke<string | null>("read_plugin_file", { id, file: "main.css" })
    record.module = evaluate(id, code)
    if (css) {
      record.style = document.createElement("style")
      record.style.dataset.nakamaPlugin = id
      // Правила плагина — только внутри его области (см. scope-css.ts).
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

  // Плагины, которые пропали с диска или стали невалидными, выключаем.
  for (const id of [...active.keys()]) {
    const n = next.find((p) => p.id === id)
    if (!n || n.status === "invalid") await serial(id, () => deactivate(id))
  }
  plugins.set(next)

  // Включённые и доверенные, но ещё не запущенные — запускаем.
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

export function disable(id: string): Promise<void> {
  patch(id, { enabled: false })
  saveState()
  // Выключили плагин открытого пространства — дальше «Главная», и после включения тоже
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

/** Описание плагина на языке приложения (или README.md); `null` — описания нет. */
export const readPluginReadme = (id: string) =>
  invoke<string | null>("read_plugin_readme", { id, lang: i18n.language || null })

/** Картинка из папки плагина для его описания. */
export const readPluginAsset = async (id: string, path: string) =>
  new Uint8Array(await invoke<ArrayBuffer>("read_plugin_asset", { id, path }))

let started = false

export async function startPluginHost() {
  if (started) return
  started = true
  // В обычном браузере (голый `vite`) Rust-команд нет — честно сообщаем об этом в менеджере.
  if (!isTauri()) {
    hostState.set({ kind: "not-in-app" })
    return
  }
  try {
    pluginsDir.set(await invoke<string>("get_plugins_dir"))
    await refresh()
    hostState.set({ kind: "ready" })
    // Плагины загружены — вернуть вкладки сохранённого пространства.
    sync()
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
  // Прогресс долгих операций git (fetch, pull, push).
  await listen<{ pluginId: string; op: string; line: string }>("git://progress", ({ payload }) => {
    gitProgress.get(`${payload.pluginId}\0${payload.op}`)?.(payload.line)
  })
  // Закрытие окна ждёт, пока плагины сохранят несохранённое.
  await getCurrentWindow().onCloseRequested(runCloseHandlers)
  // Автоперезагрузка: Rust сообщает, файлы каких плагинов изменились.
  await listen<string[]>("plugins://changed", async (event) => {
    pluginFilesRevision.update((n) => n + 1)
    const wasActive = event.payload.filter((id) => active.has(id))
    await refresh()
    await Promise.all(wasActive.filter((id) => active.has(id)).map(reload))
  })
}
