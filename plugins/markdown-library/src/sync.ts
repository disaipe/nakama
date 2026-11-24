/**
 * Синхронизация папок библиотеки (`ctx.sync`): состояние папок, конфликты, диалоги
 * «Синхронизация» и «История версий», слияние конфликта. Сеть и файлы — в ядре.
 */
import {
  SyncError,
  type PluginContext,
  type SyncAccount,
  type SyncConflict,
  type SyncStatus,
  type SyncVersion,
} from "@nakama/plugin-api"

import type { FileRef } from "./document"
import { Observable } from "./observable"

/** Текст как есть: BOM не срезается (файл пользователя — байт в байт). */
const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)

/** Ядро без синхронизации (старый бинарник) — плагин работает без неё. */
const available = (ctx: PluginContext) => typeof ctx.sync?.status === "function"

export interface HistoryState {
  file: FileRef
  versions: SyncVersion[] | null
  error?: string
  /** Выбранная версия и её текст (для заметок). */
  selected: SyncVersion | null
  preview: string | null
}

/** Слияние конфликта: версия сервера и файл на диске. */
export interface MergeState {
  file: FileRef
  remote: string
  local: string
  version: string
}

export class SyncModel extends Observable {
  readonly enabled: boolean
  private statuses = new Map<string, SyncStatus>()
  private conflicts = new Map<string, SyncConflict[]>()
  /** Папка, для которой открыт диалог «Синхронизация». */
  dialog: string | null = null
  history: HistoryState | null = null
  merge: MergeState | null = null
  /** Подключения к серверам (последний загруженный список). */
  accountsCache: SyncAccount[] | null = null

  constructor(
    private ctx: PluginContext,
    /** Дописать несохранённое документа перед тем, как синхронизация заменит файл. */
    private flush: (file: FileRef) => Promise<void>,
  ) {
    super()
    this.enabled = available(ctx)
    if (this.enabled) ctx.onDispose(ctx.sync.onStatus((s) => this.onStatus(s)))
  }

  async load() {
    if (!this.enabled) return
    try {
      for (const s of await this.ctx.sync.status()) this.statuses.set(s.root, s)
      await Promise.all([...this.statuses.keys()].map((root) => this.reloadConflicts(root)))
    } catch (e) {
      this.ctx.log.warn(`sync status: ${this.describe(e)}`)
    }
    this.notify()
  }

  private onStatus(s: SyncStatus) {
    const prev = this.statuses.get(s.root)
    this.statuses.set(s.root, s)
    // Конфликты пересчитываются после каждого прохода (их состав мог смениться при том же числе).
    if (s.state !== "syncing" && (s.conflicts > 0 || (prev?.conflicts ?? 0) > 0)) void this.reloadConflicts(s.root)
    this.notify()
  }

  private async reloadConflicts(root: string) {
    try {
      this.conflicts.set(root, await this.ctx.sync.conflicts(root))
    } catch {
      this.conflicts.delete(root)
    }
    this.notify()
  }

  statusOf(root: string): SyncStatus | null {
    return this.statuses.get(root) ?? null
  }

  conflictOf(file: FileRef): SyncConflict | null {
    return this.conflicts.get(file.root)?.find((c) => c.path === file.path) ?? null
  }

  /** Папка больше не синхронизируется (снята привязка или папка убрана из библиотеки). */
  forget(root: string) {
    this.statuses.delete(root)
    this.conflicts.delete(root)
    if (this.dialog === root) this.dialog = null
    this.notify()
  }

  setStatus(s: SyncStatus) {
    this.statuses.set(s.root, s)
    this.notify()
  }

  private deviceNames = new Map<string, Map<string, string>>()
  private loadingDevices = new Set<string>()

  /** Имя устройства подключения (загружается один раз); пока не загружено — начало id. */
  deviceLabel(account: string, device: string): string {
    const names = this.deviceNames.get(account)
    // Не загрузилось (нет сети) — не повторять на каждой отрисовке.
    if (!names && !this.loadingDevices.has(account))
      void this.loadDevices(account).catch(() => this.deviceNames.set(account, new Map()))
    return names?.get(device) ?? device.slice(0, 8)
  }

  async loadDevices(account: string) {
    this.loadingDevices.add(account)
    try {
      const list = await this.ctx.sync.devices(account)
      this.deviceNames.set(account, new Map(list.map((d) => [d.id, d.name])))
      this.notify()
      return list
    } finally {
      this.loadingDevices.delete(account)
    }
  }

  /** Понятный текст ошибки синхронизации. */
  describe(e: unknown): string {
    if (e instanceof SyncError) {
      const key = `sync.error.${e.code}`
      const text = this.ctx.i18n.t(key)
      return text === key ? e.message : `${text} ${e.code === "server" || e.code === "io" || e.code === "invalid" ? e.message : ""}`.trim()
    }
    return e instanceof Error ? e.message : String(e)
  }

  toastError(key: string, e: unknown) {
    this.ctx.ui.toast(this.ctx.i18n.t(key), { kind: "error", description: this.describe(e) })
  }

  // ---------- диалог «Синхронизация» ----------

  openDialog(root: string) {
    this.dialog = root
    this.notify()
  }

  closeDialog() {
    this.dialog = null
    this.notify()
  }

  async syncNow(root: string) {
    try {
      await this.ctx.sync.syncNow(root)
    } catch (e) {
      this.toastError("sync.failed", e)
    }
  }

  async pause(root: string, paused: boolean) {
    try {
      await this.ctx.sync.pause(root, paused)
    } catch (e) {
      this.toastError("sync.failed", e)
    }
  }

  /** Снять синхронизацию папки (после подтверждения). */
  async unbind(root: string, name: string) {
    const ok = await this.ctx.ui.confirm({
      title: this.ctx.i18n.t("sync.unbind.title", { name }),
      description: this.ctx.i18n.t("sync.unbind.body"),
      confirmLabel: this.ctx.i18n.t("sync.unbind.confirm"),
      danger: true,
    })
    if (!ok) return
    try {
      await this.ctx.sync.unbind(root)
      this.forget(root)
    } catch (e) {
      this.toastError("sync.failed", e)
    }
  }

  // ---------- конфликты ----------

  /** Оставить файл на диске или принять версию сервера. */
  async resolve(file: FileRef, choice: "local" | "remote") {
    try {
      await this.flush(file)
      await this.ctx.sync.resolve(file.root, file.path, choice)
      if (this.merge?.file.root === file.root && this.merge.file.path === file.path) this.merge = null
      await this.reloadConflicts(file.root)
    } catch (e) {
      this.toastError("sync.conflict.failed", e)
    }
  }

  /** Открыть слияние: версия сервера слева, файл на диске справа (его и правят). */
  async startMerge(file: FileRef) {
    try {
      await this.flush(file)
      const [remote, local] = await Promise.all([
        this.ctx.sync.conflictContent(file.root, file.path),
        this.ctx.files.readText(file.root, file.path),
      ])
      this.merge = { file, remote: utf8(remote), local: local.content, version: local.version }
      this.notify()
    } catch (e) {
      this.toastError("sync.conflict.failed", e)
    }
  }

  cancelMerge() {
    this.merge = null
    this.notify()
  }

  /** Записать итог слияния в файл и отправить его поверх версии сервера. */
  async saveMerge(text: string) {
    const m = this.merge
    if (!m) return
    try {
      if (text !== m.local) await this.ctx.files.writeText(m.file.root, m.file.path, text, { expectedVersion: m.version })
      await this.ctx.sync.resolve(m.file.root, m.file.path, "local")
      this.merge = null
      await this.reloadConflicts(m.file.root)
    } catch (e) {
      this.toastError("sync.conflict.failed", e)
    }
  }

  // ---------- история версий ----------

  async openHistory(file: FileRef) {
    this.history = { file, versions: null, selected: null, preview: null }
    this.notify()
    try {
      const versions = await this.ctx.sync.history(file.root, file.path)
      if (this.history?.file !== file) return
      this.history = { ...this.history, versions }
    } catch (e) {
      if (this.history?.file !== file) return
      this.history = { ...this.history, versions: [], error: this.describe(e) }
    }
    this.notify()
  }

  async selectVersion(v: SyncVersion, text: boolean) {
    const h = this.history
    if (!h) return
    this.history = { ...h, selected: v, preview: null }
    this.notify()
    if (!text || !v.blob) return
    try {
      const bytes = await this.ctx.sync.versionContent(h.file.root, v.blob)
      if (this.history?.selected !== v) return
      this.history = { ...this.history, preview: utf8(bytes) }
    } catch (e) {
      if (this.history?.selected !== v) return
      this.history = { ...this.history, error: this.describe(e) }
    }
    this.notify()
  }

  closeHistory() {
    this.history = null
    this.notify()
  }

  /** Вернуть заметке текст выбранной версии (обычной правкой: уйдёт на сервер новой версией). */
  async restore() {
    const h = this.history
    if (!h?.selected || h.preview === null) return
    try {
      await this.flush(h.file)
      const { version } = await this.ctx.files.readText(h.file.root, h.file.path)
      await this.ctx.files.writeText(h.file.root, h.file.path, h.preview, { expectedVersion: version })
      this.ctx.ui.toast(this.ctx.i18n.t("sync.history.restored"), { kind: "success" })
      this.history = null
      this.notify()
    } catch (e) {
      this.toastError("sync.history.restoreFailed", e)
    }
  }
}
