// Подмножество `ctx` плагина (packages/plugin-api) для модулей markdown-library, которые
// мобильное приложение подключает статически (docs/plans/mobile.md, этап 3): файлы, настройки,
// переводы, уведомления, подтверждение, журнал. Команды ядра те же, что у десктопа
// (apps/desktop/src/plugins/host.ts), от имени плагина `markdown-library`.
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import {
  FileError,
  SyncError,
  type ConfirmOptions,
  type FileChange,
  type FileErrorCode,
  type PluginContext,
  type PluginSync,
  type SyncErrorCode,
  type SyncStatus,
  type SyncVault,
  type ToastOptions,
  type Translations,
} from "@nakama/plugin-api"
import { objectMirror, SettingsDoc, StateDoc, type Json } from "@nakama/plugin-api/settings-doc"
import { DEFAULT_DATE_TIME, formatDateTime, type DateTimeStyle } from "@nakama/plugin-api/date-format"

import { PLUGIN } from "./api"
import { language } from "./i18n"

const FILE_ERROR_CODES: readonly FileErrorCode[] = ["denied", "not_found", "conflict", "too_large", "exists", "invalid_name", "io"]

/** Ошибка команды `files_*` (`{ code, message }`) → FileError, как у десктопа. */
function toFileError(e: unknown): Error {
  const raw = e as { code?: string; message?: string } | null
  if (raw && typeof raw === "object" && FILE_ERROR_CODES.includes(raw.code as FileErrorCode)) {
    return new FileError(raw.code as FileErrorCode, raw.message ?? String(raw.code))
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function filesCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, { plugin: PLUGIN, ...args })
  } catch (e) {
    throw toFileError(e)
  }
}

// ---------- уведомления ----------

export interface Toast extends ToastOptions {
  id: number
  message: string
}

/** Уведомления для `<Toasts>` (app.tsx): список и подписка. */
export const toasts = (() => {
  let list: Toast[] = []
  let next = 1
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())
  const remove = (id: number) => {
    list = list.filter((x) => x.id !== id)
    emit()
  }
  return {
    get: () => list,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    show(message: string, options: ToastOptions = {}) {
      const id = next++
      list = [...list.slice(-2), { id, message, ...options }]
      emit()
      setTimeout(() => remove(id), options.duration ?? (options.kind === "error" ? 8000 : 4000))
    },
    remove,
  }
})()

// ---------- подтверждения ----------

export interface Ask extends ConfirmOptions {
  id: number
  resolve: (ok: boolean) => void
  /** Ответ «нет» (одна функция на вопрос: слой «Назад»). */
  cancel: () => void
}

/** Открытые вопросы `ctx.ui.confirm` для `<ConfirmHost>` (sheet.tsx): свой лист вместо window.confirm. */
export const asks = (() => {
  let list: Ask[] = []
  let next = 1
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())
  const answer = (id: number, ok: boolean) => {
    const a = list.find((x) => x.id === id)
    list = list.filter((x) => x.id !== id)
    emit()
    a?.resolve(ok)
  }
  return {
    get: () => list,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    ask(options: ConfirmOptions) {
      return new Promise<boolean>((resolve) => {
        const id = next++
        list = [...list, { ...options, id, resolve, cancel: () => answer(id, false) }]
        emit()
      })
    },
    answer,
  }
})()

// ---------- настройки ----------

/**
 * Настройки раздела (`ctx.settings`): JSON-файл ядра `settings/plugins/<файл>.json`, как у
 * десктопа (docs/plans/settings-split.md); до чтения файла и для отката на прежнюю версию: копия
 * в localStorage под прежним ключом. Состояние вида (`ctx.state`): тот же объект localStorage.
 */
const SETTINGS_KEY = "nakama.settings.markdown-library"

interface LoadedSettings {
  files: Record<string, Json>
  broken: Record<string, string>
}

const settingsDocs = new Map<string, SettingsDoc>()
let loadedSettings: LoadedSettings | null = null

/** `doc`: ключ файла в командах ядра (`app` или `plugins/<id>`). */
function loadSettingsDoc(doc: string, settings: SettingsDoc) {
  // На телефоне файл руками не удаляют: метки переноса нет, нет файла: перенос из копии.
  settings.load({ file: loadedSettings?.files[doc] ?? null, broken: doc in (loadedSettings?.broken ?? {}) })
}

void invoke<LoadedSettings>("settings_load")
  .then((l) => {
    loadedSettings = l
    for (const [doc, settings] of settingsDocs) loadSettingsDoc(doc, settings)
  })
  .catch((e) => console.error("settings: load failed, localStorage values are used:", e))

function settingsDoc(key: string, doc: string): SettingsDoc {
  let settings = settingsDocs.get(doc)
  if (!settings) {
    settings = new SettingsDoc({
      ...objectMirror(localStorage, key),
      writeFile: (data) => void invoke("settings_write", { key: doc, value: data }).catch((e) => console.error(`settings: write ${doc}.json failed:`, e)),
    })
    settingsDocs.set(doc, settings)
    if (loadedSettings) loadSettingsDoc(doc, settings)
  }
  return settings
}

/**
 * Общие настройки приложения, одни для всех разделов (размер шрифта боковых меню и т. п.):
 * `settings/app.json`, копия в localStorage.
 */
export const appSettings = settingsDoc("nakama.settings.app", "app")

/** Настройки «плагина» `file` (копия в localStorage под ключом `key`; у раздела «Агенты» свои). */
export function createSettings(key = SETTINGS_KEY, file = PLUGIN): PluginContext["settings"] {
  const doc = settingsDoc(key, `plugins/${file}`)
  return {
    get: <T>(k: string, fallback: T) => doc.get(k, fallback),
    set: <T>(k: string, value: T) => doc.set(k, value),
    subscribe: doc.subscribe,
    // Экрана «Настройки» плагинов на телефоне нет.
    define: () => () => {},
    registerPanel: () => () => {},
    open: () => {},
  }
}

/**
 * Состояние вида (`ctx.state`): объект localStorage под ключом `key` (тот же, что копия
 * настроек: прежняя версия видит и его). `file`: какие настройки отдают перенесённые ключи.
 */
export function createState(key = SETTINGS_KEY, file = PLUGIN): PluginContext["state"] {
  const doc = new StateDoc(key, localStorage)
  return {
    get: <T>(k: string, fallback: T) => doc.get(k, fallback),
    set: <T>(k: string, value: T) => doc.set(k, value),
    subscribe: doc.subscribe,
    moveFromSettings: (keys) => doc.moveFrom(settingsDoc(key, `plugins/${file}`), keys),
  }
}

// ---------- переводы ----------

export function createI18n(): PluginContext["i18n"] {
  const resources: Translations[] = []
  const listeners = new Set<() => void>()
  const lookup = (lang: string, key: string) => {
    for (let i = resources.length - 1; i >= 0; i--) {
      const v = resources[i][lang]?.[key]
      if (v !== undefined) return v
    }
    return undefined
  }
  const build = () => (key: string, values?: Record<string, unknown>) => {
    // Множественные формы i18next: `ключ_one/_few/_many/_other` по `count`.
    let raw: string | undefined
    if (values && typeof values.count === "number") {
      const form = new Intl.PluralRules(language).select(values.count)
      raw = lookup(language, `${key}_${form}`) ?? lookup(language, `${key}_other`) ?? lookup("en", `${key}_other`)
    }
    raw ??= lookup(language, key) ?? lookup("en", key) ?? key
    return values ? raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (name in values ? String(values[name]) : m)) : raw
  }
  const i18n = {
    language,
    t: build(),
    addTranslations(r: Translations) {
      resources.push(r)
      i18n.t = build()
      listeners.forEach((fn) => fn())
      return () => {
        resources.splice(resources.indexOf(r), 1)
        i18n.t = build()
        listeners.forEach((fn) => fn())
      }
    },
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
  }
  return i18n
}

// ---------- синхронизация ----------

const SYNC_ERROR_CODES: readonly SyncErrorCode[] = ["offline", "unauthorized", "not_found", "invalid", "wrong_password", "denied", "refused", "server", "io", "unsupported"]

/** Ошибка команды `sync_*` (`{ code, message }`) → SyncError, как у десктопа. */
function toSyncError(e: unknown): Error {
  const raw = e as { code?: string; message?: string } | null
  if (raw && typeof raw === "object" && SYNC_ERROR_CODES.includes(raw.code as SyncErrorCode)) {
    return new SyncError(raw.code as SyncErrorCode, raw.message ?? String(raw.code))
  }
  return e instanceof Error ? e : new Error(String(e))
}

export async function syncCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toSyncError(e)
  }
}

const toVault = (v: SyncVault & { encryption?: unknown }): SyncVault => ({
  id: v.id,
  name: v.name,
  encrypted: v.encryption != null,
  settings: v.settings,
  created: v.created,
})
type RawSyncStatus = SyncStatus & { plugin: string; binding?: string }
const toStatus = ({ plugin: _plugin, binding: _binding, ...s }: RawSyncStatus): SyncStatus => s

/** `ctx.sync` библиотеки: те же команды `sync_*`, что у десктопа (host.ts), от имени `markdown-library`. */
function createSync(): PluginSync {
  const listeners = new Set<(s: SyncStatus) => void>()
  void listen<RawSyncStatus>("sync://status", ({ payload }) => {
    if (payload.plugin === PLUGIN) listeners.forEach((fn) => fn(toStatus(payload)))
  })
  const bytes = async (cmd: string, args: Record<string, unknown>) => new Uint8Array(await syncCall<ArrayBuffer>(cmd, { plugin: PLUGIN, ...args }))
  return {
    deviceName: () => syncCall("sync_device_name", {}),
    accounts: () => syncCall("sync_accounts", {}),
    connect: (url, code, deviceName) => syncCall("sync_connect", { url, code, deviceName }),
    disconnect: (account) => syncCall("sync_disconnect", { account }),
    vaults: async (account) => (await syncCall<SyncVault[]>("sync_remote_vaults", { account })).map(toVault),
    devices: (account) => syncCall("sync_devices", { account }),
    invite: (account) => syncCall("sync_invite", { account }),
    revoke: (account, device) => syncCall("sync_revoke", { account, device }),
    bind: async (root, options) => toStatus(await syncCall<RawSyncStatus>("sync_bind", { args: { ...options, plugin: PLUGIN, root } })),
    unbind: (root) => syncCall("sync_unbind", { plugin: PLUGIN, root }),
    status: async () => (await syncCall<RawSyncStatus[]>("sync_status", { plugin: PLUGIN })).map(toStatus),
    syncNow: (root) => syncCall("sync_now", { plugin: PLUGIN, root }),
    pause: (root, paused) => syncCall("sync_pause", { plugin: PLUGIN, root, paused }),
    updateVault: async (root, patch) => toVault(await syncCall("sync_vault_settings", { plugin: PLUGIN, root, patch })),
    conflicts: (root) => syncCall("sync_conflicts", { plugin: PLUGIN, root }),
    conflictContent: (root, path) => bytes("sync_conflict_content", { root, path }),
    resolve: (root, path, choice) => syncCall("sync_resolve", { plugin: PLUGIN, root, path, choice }),
    history: (root, path) => syncCall("sync_history", { plugin: PLUGIN, root, path }),
    versionContent: (root, blob) => bytes("sync_version_content", { root, blob }),
    onStatus(fn) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
  }
}

/**
 * Переименовать устройство подключения (своё или другое). Только у телефона: в контракте
 * `ctx.sync` такого метода нет, десктоп его не показывает.
 */
export const renameDevice = (account: string, device: string, name: string) => syncCall<void>("sync_rename_device", { account, device, name })

// ---------- ctx ----------

/**
 * `ctx` для модулей библиотеки. Реализовано то, что они вызывают (files, settings, i18n,
 * ui.toast/confirm/openUrl, log, app.fontSize); остальное контракта на телефоне не нужно:
 * обращение к нему бросит ошибку, а не промолчит.
 */
export function createMobileContext(): PluginContext {
  const fileListeners = new Set<(change: FileChange) => void>()
  void listen<FileChange & { pluginId: string }>("files://changed", ({ payload }) => {
    const { pluginId, ...change } = payload
    if (pluginId === PLUGIN) fileListeners.forEach((fn) => fn(change))
  })
  const log = {
    info: (...args: unknown[]) => console.info("[library]", ...args),
    warn: (...args: unknown[]) => console.warn("[library]", ...args),
    error: (...args: unknown[]) => console.error("[library]", ...args),
  }
  const fontSize = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  const ctx = {
    id: PLUGIN,
    log,
    settings: createSettings(),
    state: createState(),
    i18n: createI18n(),
    sync: createSync(),
    // Модули живут, пока живёт приложение: снимать нечего.
    onDispose: () => {},
    files: {
      tree: (root: string, options?: { extensions?: string[]; keepEmptyDirs?: boolean }) =>
        filesCall("files_tree", { root, extensions: options?.extensions ?? null, keepEmptyDirs: options?.keepEmptyDirs ?? null }),
      readText: (root: string, path: string) => filesCall("files_read_text", { root, path }),
      readBytes: async (root: string, path: string) => new Uint8Array(await filesCall<ArrayBuffer>("files_read_bytes", { root, path })),
      writeText: (root: string, path: string, content: string, options?: { expectedVersion?: string }) =>
        filesCall("files_write_text", { root, path, content, expectedVersion: options?.expectedVersion ?? null }),
      createFile: (root: string, dir: string, name: string, content = "") => filesCall("files_create_file", { root, dir, name, content }),
      createDir: (root: string, dir: string, name: string) => filesCall("files_create_dir", { root, dir, name }),
      async createBinary(root: string, dir: string, name: string, bytes: Uint8Array) {
        // Байты идут телом запроса, параметры: заголовком (как у десктопа, host.ts).
        try {
          return await invoke<{ path: string }>("files_create_binary", bytes, {
            headers: { "x-nakama-args": encodeURIComponent(JSON.stringify({ plugin: PLUGIN, root, dir, name })) },
          })
        } catch (e) {
          throw toFileError(e)
        }
      },
      rename: (root: string, path: string, newName: string) => filesCall("files_rename", { root, path, newName }),
      move: (root: string, path: string, destRoot: string, destDir: string) => filesCall("files_move", { root, path, destRoot, destDir }),
      trash: (root: string, path: string) => filesCall<void>("files_trash", { root, path }),
      onChange(fn: (change: FileChange) => void) {
        fileListeners.add(fn)
        return () => void fileListeners.delete(fn)
      },
    },
    ui: {
      toast: (message: string, options?: ToastOptions) => toasts.show(message, options),
      confirm: (o: ConfirmOptions) => asks.ask(o),
      // Своего меню на телефоне нет: долгое нажатие оставлено системному выделению (note-editor.tsx).
      contextMenu: () => {},
      async openUrl(url: string) {
        window.open(url, "_blank")
      },
    },
    app: {
      fontSize,
      onFontSizeChange: () => () => {},
      isFocused: () => document.hasFocus(),
      // Настройки «Дата и время» на телефоне нет: значения по умолчанию.
      dateTime: () => DEFAULT_DATE_TIME,
      onDateTimeChange: () => () => {},
      formatDate: (value: number | Date, style: DateTimeStyle = "datetime") => formatDateTime(value, style, language, DEFAULT_DATE_TIME),
    },
  }
  return ctx as unknown as PluginContext
}
