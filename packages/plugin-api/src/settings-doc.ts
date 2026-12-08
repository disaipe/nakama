/**
 * Документ настроек ядра (docs/plans/settings-split.md): значения в JSON-файле ядра
 * (`settings/app.json`, `settings/plugins/<id>.json`), копия в localStorage под прежним ключом.
 *
 * - Источник истины: файл. Копия в localStorage нужна, чтобы значения были сразу при запуске
 *   окна (файл читается асинхронно) и чтобы откат на прежнюю версию приложения, которая читает
 *   только localStorage, не терял настроек. Копия только дополняется: ключи, ушедшие из файла
 *   (в `ctx.state`, удалённые руками), в ней остаются.
 * - Перенос: файла нет и переноса ещё не было: значения из копии записываются в файл.
 * - Правка файла снаружи (`applyExternal`) применяется без перезапуска; битый файл не
 *   применяется, окно работает на прежних значениях.
 *
 * Без React и Tauri: общий для десктопа и мобильного приложения, проверяется модульными тестами.
 */

export type Json = Record<string, unknown>

export interface SettingsDocIO {
  /** Прочитать копию из localStorage (значения прежней версии). */
  readMirror(): Json
  /** Дописать значения в копию (`data` целиком; ключи, которых в `data` нет, в копии остаются). */
  writeMirror(data: Json): void
  /** Записать файл (ядро само откладывает запись). */
  writeFile(data: Json): void
}

/** Что сделала загрузка: прочитан файл, перенесено из localStorage, переносить нечего, файл битый. */
export type LoadResult = "file" | "migrated" | "empty" | "broken"

export interface LoadInput {
  /** Содержимое файла; `null`: файла нет. */
  file: Json | null
  /** Файл есть, но не разобран: не применяется и не перезаписывается до первой правки. */
  broken?: boolean
  /** Перенос этого файла уже был (метка в `app.json`): файла нет, значит его удалили (сброс). */
  migrated?: boolean
}

/** Неглубокое сравнение через JSON: значения настроек всегда сериализуемы. */
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

export class SettingsDoc {
  private data: Json
  private readonly io: SettingsDocIO
  private readonly listeners = new Set<() => void>()
  /** Файл прочитан (до этого запись в файл откладывается). */
  private loaded = false
  /** Ключи, изменённые до загрузки файла: после загрузки они важнее файла. */
  private dirty = new Set<string>()

  constructor(io: SettingsDocIO) {
    this.io = io
    this.data = io.readMirror()
  }

  get<T>(key: string, fallback: T): T {
    return key in this.data ? (this.data[key] as T) : fallback
  }

  has(key: string): boolean {
    return key in this.data
  }

  /** Все значения; новый объект после каждого изменения: годится для useSyncExternalStore. */
  snapshot = (): Json => this.data

  set(key: string, value: unknown) {
    if (key in this.data && same(this.data[key], value)) return
    this.data = { ...this.data, [key]: value }
    this.save([key])
  }

  /** Убрать ключи из файла (переезд в `ctx.state`); в копии localStorage они остаются. */
  remove(keys: readonly string[]) {
    if (!keys.some((k) => k in this.data)) return
    const next = { ...this.data }
    for (const k of keys) delete next[k]
    this.data = next
    this.save(keys)
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /** Файл прочитан при запуске окна. */
  load({ file, broken, migrated }: LoadInput): LoadResult {
    this.loaded = true
    const dirty = this.dirty
    this.dirty = new Set()
    if (broken) {
      if (dirty.size) this.io.writeFile(this.data)
      return "broken"
    }
    if (file || migrated) {
      // Нет файла после переноса: его удалили, значения по умолчанию (копия остаётся для отката).
      // Правки окна, сделанные до чтения файла, важнее файла.
      const next: Json = { ...(file ?? {}) }
      for (const k of dirty) {
        if (k in this.data) next[k] = this.data[k]
        else delete next[k]
      }
      this.replace(next)
      if (dirty.size) this.io.writeFile(this.data)
      return "file"
    }
    if (Object.keys(this.data).length === 0) return "empty"
    this.io.writeFile(this.data)
    return "migrated"
  }

  /** Файл изменили снаружи (наблюдатель ядра); то же значение ничего не меняет. */
  applyExternal(file: Json) {
    if (same(file, this.data)) return
    this.replace(file)
  }

  private replace(next: Json) {
    if (same(next, this.data)) return
    this.data = next
    this.io.writeMirror(next)
    this.emit()
  }

  private save(keys: readonly string[]) {
    this.io.writeMirror(this.data)
    if (this.loaded) this.io.writeFile(this.data)
    else for (const k of keys) this.dirty.add(k)
    this.emit()
  }

  private emit() {
    this.listeners.forEach((fn) => fn())
  }
}

/**
 * Состояние плагина (`ctx.state`) в localStorage: тот же объект под прежним ключом
 * `nakama.plugin-settings.<id>`, что и копия настроек, поэтому прежняя версия видит и его.
 */
export class StateDoc {
  private data: Json
  private readonly storageKey: string
  private readonly storage: Pick<Storage, "getItem" | "setItem">
  private readonly listeners = new Set<() => void>()

  constructor(storageKey: string, storage: Pick<Storage, "getItem" | "setItem">) {
    this.storageKey = storageKey
    this.storage = storage
    this.data = readJson(storage, storageKey)
  }

  get<T>(key: string, fallback: T): T {
    return key in this.data ? (this.data[key] as T) : fallback
  }

  has(key: string): boolean {
    return key in this.data
  }

  set(key: string, value: unknown) {
    if (key in this.data && same(this.data[key], value)) return
    this.data = { ...this.data, [key]: value }
    // Объект общий с копией настроек: дописать в свежепрочитанный.
    this.storage.setItem(this.storageKey, JSON.stringify({ ...readJson(this.storage, this.storageKey), [key]: value }))
    this.listeners.forEach((fn) => fn())
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /**
   * Перенести ключи из настроек (`ctx.state.moveFromSettings`): значение из файла настроек
   * важнее (его могли поправить руками), ключ из файла убирается. Повторный вызов ничего не меняет.
   */
  moveFrom(settings: SettingsDoc, keys: readonly string[]) {
    const moving = keys.filter((k) => settings.has(k))
    for (const k of moving) this.set(k, settings.get(k, undefined))
    settings.remove(moving)
  }
}

/** Объект JSON из localStorage; нет или повреждён: `{}`. */
export function readJson(storage: Pick<Storage, "getItem">, key: string): Json {
  try {
    const v: unknown = JSON.parse(storage.getItem(key) ?? "{}")
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {}
  } catch {
    return {}
  }
}

/** Копия документа плагина в localStorage: один объект под ключом `storageKey`, дописывается. */
export function objectMirror(storage: Pick<Storage, "getItem" | "setItem">, storageKey: string) {
  return {
    readMirror: () => readJson(storage, storageKey),
    writeMirror: (data: Json) => storage.setItem(storageKey, JSON.stringify({ ...readJson(storage, storageKey), ...data })),
  }
}
