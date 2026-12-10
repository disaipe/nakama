/**
 * Настройки приложения и плагинов в JSON-файлах ядра (docs/plans/settings-split.md):
 * `<папка данных>/settings/app.json` и `settings/plugins/<id>.json`.
 *
 * - При запуске окна значения сразу берутся из копии в localStorage (прежние ключи
 *   `nakama.theme`, `nakama.plugin-settings.<id>` и т. п.), затем читается файл, и его значения
 *   важнее (`settingsReady`). Копия дописывается при каждом изменении: откат на прежнюю версию
 *   приложения, которая читает только localStorage, видит актуальные настройки.
 * - Первый запуск новой версии: файла нет, значения переносятся из копии в файл; метка
 *   переноса: `_migrated` в `app.json` (файл, удалённый после переноса, значит сброс).
 * - Правка файла снаружи применяется без перезапуска (`settings://changed`), битый файл: нет
 *   (предупреждение в журнале).
 * - Вид и состояние (ширины панелей, вкладки, свёрнутые секции) остаются в localStorage.
 */
import { invoke, isTauri } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { objectMirror, SettingsDoc, type Json, type LoadResult } from "@nakama/plugin-api/settings-doc"

import { writeLog } from "./log"
import { Store } from "./store"

/** Настройки приложения в `app.json` и их прежние ключи localStorage (`nakama.<ключ>`). */
export const APP_KEYS = [
  "theme",
  "language",
  "motion",
  "window-frame",
  "content-font-size",
  "sidebar-font-size",
  "tab-open-style",
  "plugins",
  "plugins-enabled-only",
  "pinned-spaces",
  "pinned-tabs-scope",
  "time-format",
  "date-format",
] as const
export type AppKey = (typeof APP_KEYS)[number]

/** Значение в localStorage без JSON (так его пишет прежняя версия). */
const RAW_KEYS: ReadonlySet<string> = new Set(["language"])
const MIGRATED = "_migrated"
const storageKey = (k: string) => `nakama.${k}`
export const pluginStorageKey = (id: string) => `nakama.plugin-settings.${id}`
const pluginFileKey = (id: string) => `plugins/${id}`

interface Loaded {
  files: Record<string, Json>
  broken: Record<string, string>
}

const inApp = isTauri()

function writeFile(key: string, data: Json) {
  if (!inApp) return
  invoke("settings_write", { key, value: data }).catch((e) => writeLog("error", "app", `settings: write ${key}.json failed:`, e))
}

function readAppMirror(): Json {
  const out: Json = {}
  for (const k of APP_KEYS) {
    const raw = localStorage.getItem(storageKey(k))
    if (raw === null) continue
    if (RAW_KEYS.has(k)) {
      out[k] = raw
      continue
    }
    try {
      out[k] = JSON.parse(raw)
    } catch {
      // повреждённое значение: не переносится
    }
  }
  return out
}

function writeAppMirror(data: Json) {
  for (const k of APP_KEYS) {
    if (!(k in data)) continue
    const v = data[k]
    const text = RAW_KEYS.has(k) && typeof v === "string" ? v : JSON.stringify(v)
    if (localStorage.getItem(storageKey(k)) !== text) localStorage.setItem(storageKey(k), text)
  }
}

/** Настройки приложения (`app.json`). */
export const appSettings = new SettingsDoc({
  readMirror: readAppMirror,
  writeMirror: writeAppMirror,
  writeFile: (data) => writeFile("app", data),
})

const pluginDocs = new Map<string, SettingsDoc>()
let loaded: Loaded | null = null

const migratedList = (): string[] => {
  const v = appSettings.get<unknown>(MIGRATED, [])
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
}

function markMigrated(key: string) {
  const list = migratedList()
  if (!list.includes(key)) appSettings.set(MIGRATED, [...list, key])
}

function loadDoc(key: string, doc: SettingsDoc): LoadResult {
  const files = loaded?.files ?? {}
  const result = doc.load({ file: files[key] ?? null, broken: key in (loaded?.broken ?? {}), migrated: migratedList().includes(key) })
  if (result === "migrated") {
    writeLog("info", "app", `settings: ${key} moved from localStorage to settings/${key}.json`)
    markMigrated(key)
  }
  if (result === "broken") writeLog("warn", "app", `settings: settings/${key}.json is broken, previous values are used`)
  return result
}

/** Настройки плагина (`plugins/<id>.json`); создаются по запросу, до чтения файлов: из копии. */
export function pluginSettings(id: string): SettingsDoc {
  let doc = pluginDocs.get(id)
  if (!doc) {
    const key = pluginFileKey(id)
    doc = new SettingsDoc({ ...objectMirror(localStorage, pluginStorageKey(id)), writeFile: (data) => writeFile(key, data) })
    pluginDocs.set(id, doc)
    if (loaded) loadDoc(key, doc)
  }
  return doc
}

function docFor(key: string): SettingsDoc | undefined {
  if (key === "app") return appSettings
  return key.startsWith("plugins/") ? pluginDocs.get(key.slice("plugins/".length)) : undefined
}

async function start(): Promise<void> {
  if (!inApp) {
    loaded = { files: {}, broken: {} }
    return
  }
  try {
    loaded = await invoke<Loaded>("settings_load")
  } catch (e) {
    // Без файлов: работаем на копии из localStorage, файлы не трогаем.
    writeLog("error", "app", "settings: load failed, localStorage values are used:", e)
    loaded = { files: {}, broken: { app: String(e) } }
  }
  loadDoc("app", appSettings)
  for (const [id, doc] of pluginDocs) loadDoc(pluginFileKey(id), doc)
  // Файл, которого ещё нет у окна (появился после запуска), применится при создании документа.
  await listen<{ key: string; value: Json }>("settings://changed", ({ payload }) => {
    if (loaded) loaded.files[payload.key] = payload.value
    docFor(payload.key)?.applyExternal(payload.value)
  })
  await listen<{ key: string; error: string }>("settings://broken", ({ payload }) => {
    writeLog("warn", "app", `settings: settings/${payload.key}.json is not applied: ${payload.error}`)
  })
}

/** Файлы настроек прочитаны и применены (плагины запускаются после). */
export const settingsReady: Promise<void> = start()

/** Записать несохранённое сейчас (ядро откладывает запись на 300 мс). */
export const flushSettings = () => (inApp ? invoke<number>("settings_flush") : Promise.resolve(0))

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

/**
 * Store настройки приложения: значение из `app.json` (до чтения файла: из копии), неверное или
 * отсутствующее: `fallback`. Запись в Store сохраняет настройку; правка файла снаружи меняет Store.
 */
export function settingStore<T>(key: AppKey, fallback: T, valid: (v: unknown) => v is T): Store<T> {
  const read = (): T => {
    const v = appSettings.get<unknown>(key, undefined)
    return v !== undefined && valid(v) ? v : fallback
  }
  const store = new Store<T>(read())
  let applying = false
  appSettings.subscribe(() => {
    const v = read()
    if (same(v, store.get())) return
    applying = true
    try {
      store.set(v)
    } finally {
      applying = false
    }
  })
  store.subscribe(() => {
    if (!applying) appSettings.set(key, store.get())
  })
  return store
}
