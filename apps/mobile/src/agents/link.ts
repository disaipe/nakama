// Канал компаньона на телефоне (docs/plans/agent-companion.md): то же шифрованное хранилище,
// что выбрано на хостах (ПК: страница «Телефон»). Папку канала и привязку держит ядро (команды
// `companion_*` из sync-client, владелец `agents`, как у плагина на ПК); здесь чтение снимков
// хостов (`hosts/<хост>/host.json`, `sessions/index.json`, лента открытой сессии), команды
// телефона и их итоги. Протокол 2 (docs/plans/agent-host.md): несколько хостов, ключ сессии
// `<хост>:<ключ хоста>`; файлы протокола 1 в корне канала: один хост `LEGACY_HOST`, «как раньше».
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import type { SyncAccount, SyncStatus } from "@nakama/plugin-api"
import type { Item } from "@nakama/agent-chat/chat-model.ts"
import {
  filePath,
  mediaPath,
  originalPath,
  type FileSnapshot,
  type MediaFile,
  type OriginalFile,
  HOSTS_DIR,
  HOST_PATH,
  INDEX_PATH,
  LEGACY_HOST,
  PROTOCOL,
  applyLive,
  applyOutcome,
  attachmentPath,
  base64Size,
  chunkPath,
  headPath,
  hostIds,
  hostOfDevice,
  hostPath,
  inboxPath,
  liveHello,
  mergeIndexes,
  newCommandId,
  newcomers,
  outboxPath,
  overlayIndex,
  overlayLive,
  parseLiveTurn,
  phoneKey,
  settled,
  splitPhoneKey,
  type Answer,
  type AttachmentFile,
  type Command,
  type HeadFile,
  type HostFile,
  type IndexFile,
  type LiveState,
  type Outcome,
  type PhoneHost,
  type PhoneIndex,
  type SentCommand,
} from "@nakama/agent-chat/companion-model.ts"
import { errText } from "../api"
import { syncCall } from "../ctx"
import type { OutgoingFile } from "./attach"

/** Плагин-владелец канала: тот же id, что у плагина agents на ПК. */
export const OWNER = "agents"
/** Владелец привязки в событиях `sync://status`. */
const BINDING_OWNER = `companion:${OWNER}`
/** Отправленные команды (состояние под сообщениями): переживают перезапуск. */
const SENT_KEY = "nakama.agents.sent"
const OPEN_KEY = "nakama.agents.open"
const SENT_LIMIT = 100

/** Хранилище на сервере (сырой ответ `sync_remote_vaults`). */
export interface RemoteVault {
  id: string
  name: string
  encryption?: unknown
}

type RawStatus = SyncStatus & { plugin: string; binding?: string }

/** Открытая сессия: снимок ПК (`head.json` и куски ленты). */
export interface OpenSession {
  key: string
  /** `null`: ленты в зеркале нет (сессию не открывали после включения связи). */
  head: HeadFile | null
  items: Item[]
  loading: boolean
  /** Поверх файлов наложен живой поток хода. */
  live?: boolean
}

export interface LinkState {
  /** `undefined`: ещё не прочитано; `null`: канал не включён. */
  status: SyncStatus | null | undefined
  /** Хосты канала (протокол 1 в корне: `LEGACY_HOST` первым, дальше по имени). */
  hosts: PhoneHost[]
  /** Сессии всех хостов, ключи с хостом (`phoneKey`). */
  index: PhoneIndex | null
  /** Ошибка чтения файлов канала (не связи: она в `status`). */
  error: string | null
  /** Ключ открытой сессии (главный экран); `null`: не выбрана. */
  openKey: string | null
  open: OpenSession | null
  sent: SentCommand[]
  /** Живой канал открыт (ход виден сразу); `false`: только файлы. */
  liveOn: boolean
  /** Время хоста последнего сообщения живого канала (мс). */
  liveAt: number | null
  /** Другие устройства, слушающие живой канал сейчас (пока телефон слушает сам). */
  liveDevices: string[]
}

/** Хост по id. */
export const hostById = (state: Pick<LinkState, "hosts">, id: string | null | undefined) => (id ? (state.hosts.find((h) => h.id === id) ?? null) : null)

/** Хост сессии по ключу телефона. */
export const hostOfKey = (state: Pick<LinkState, "hosts">, key: string | null | undefined) => hostById(state, key ? splitPhoneKey(key)?.host : null)

/** Ключ сессии хоста (в командах и файлах хоста) из ключа телефона. */
export const hostKey = (key: string) => splitPhoneKey(key)?.key ?? key

/** Событие живого канала из ядра (`companion://live`). */
type RawLive =
  | { kind: "ready" | "presence"; others: string[] }
  | { kind: "message"; device: string; time: number; text: string }
  | { kind: "resync" }
  | { kind: "closed"; error: { code?: string; message?: string } | null }

/** Живых состояний сессий в памяти (остальные берутся из файлов). */
const LIVE_SESSIONS = 50

const toStatus = ({ plugin: _plugin, binding: _binding, ...s }: RawStatus): SyncStatus => s

const call = <T>(cmd: string, args: Record<string, unknown> = {}) => syncCall<T>(cmd, { plugin: OWNER, ...args })

async function readJson<T>(path: string): Promise<T | null> {
  const text = await call<string | null>("companion_read", { path })
  return text == null ? null : (JSON.parse(text) as T)
}

/** Открытая сессия из прошлого запуска; ключ протокола 1 (без хоста) больше не годится. */
function loadOpen(): string | null {
  const key = localStorage.getItem(OPEN_KEY)
  return key && splitPhoneKey(key) ? key : null
}

const byName = (a: PhoneHost, b: PhoneHost) => (a.id === LEGACY_HOST ? -1 : b.id === LEGACY_HOST ? 1 : a.file.name.localeCompare(b.file.name) || a.id.localeCompare(b.id))

function loadSent(): SentCommand[] {
  try {
    const v = JSON.parse(localStorage.getItem(SENT_KEY) ?? "[]") as unknown
    return Array.isArray(v) ? (v as SentCommand[]) : []
  } catch {
    return []
  }
}

/** Связь с ПК: состояние канала, снимки и команды, подписка для `useSyncExternalStore`. */
export class PhoneLink {
  private state: LinkState = { status: undefined, hosts: [], index: null, error: null, openKey: loadOpen(), open: null, sent: loadSent(), liveOn: false, liveAt: null, liveDevices: [] }
  private listeners = new Set<() => void>()
  private reading = 0
  private device: string | null = null
  /** Закрытые куски ленты открытой сессии (не меняются): путь → элементы. */
  private chunks = new Map<string, Item[]>()
  /** Как в файлах (без живого потока): хосты со списками сессий и открытая сессия. */
  private fileHosts: PhoneHost[] = []
  private fileOpen: OpenSession | null = null
  /** Живые состояния сессий по ключу телефона (поверх файлов, пока новее их). */
  private lives = new Map<string, LiveState>()
  /** Раздел «Агенты» на экране: слушать живой канал. */
  private active = 0
  private listening = false

  constructor() {
    void listen<RawStatus>("sync://status", ({ payload }) => {
      if (payload.plugin !== BINDING_OWNER) return
      this.set({ status: toStatus(payload) })
      void this.readFiles()
    })
    void listen<{ plugin: string; event: RawLive }>("companion://live", ({ payload }) => {
      if (payload.plugin === OWNER) this.onLive(payload.event)
    })
    document.addEventListener("visibilitychange", () => {
      // Поток, который `syncListen` только что открыл, перезапускать незачем.
      const was = this.listening
      this.syncListen()
      if (document.visibilityState === "visible") this.resume(true, was)
    })
    // Возврат приложения (Rust уже переподключил события и запустил синхронизацию).
    void listen("app://resumed", () => this.resume(false, this.listening))
    // Срок команды без ответа ПК истекает и без событий синхронизации.
    setInterval(() => void this.checkSent(), 15_000)
    void this.load()
  }

  get = () => this.state

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  private set(patch: Partial<LinkState>) {
    if ("hosts" in patch) this.fileHosts = patch.hosts ?? []
    if ("open" in patch) this.fileOpen = patch.open ?? null
    if ("hosts" in patch || "open" in patch) Object.assign(patch, this.composed())
    this.state = { ...this.state, ...patch }
    if ("status" in patch) this.syncListen()
    if (patch.sent) localStorage.setItem(SENT_KEY, JSON.stringify(patch.sent.slice(-SENT_LIMIT)))
    this.listeners.forEach((fn) => fn())
  }

  // ---------- живой канал ----------

  /**
   * Список и открытая сессия: файлы и поверх живое состояние. Список накладывается по хостам
   * (время живого состояния сравнивается со временем списка того же хоста: часы у хостов свои).
   */
  private composed(): Pick<LinkState, "index" | "open"> {
    const f = this.fileOpen
    let open = f
    if (f) {
      const live = this.lives.get(f.key)
      const o = overlayLive(f.items, f.head, live)
      // Файлы догнали живое состояние: оно больше не нужно.
      if (live && !o.live && live.at <= (f.head?.at ?? 0)) this.lives.delete(f.key)
      open = o.live ? { ...f, items: o.items, head: o.head, live: true } : f
    }
    const parts = this.fileHosts.map((h) => {
      const lives = new Map<string, LiveState>()
      for (const [key, l] of this.lives) {
        const k = splitPhoneKey(key)
        if (k?.host === h.id) lives.set(k.key, l)
      }
      return { id: h.id, index: overlayIndex(h.index, lives) }
    })
    return { index: mergeIndexes(parts), open }
  }

  /** Раздел на экране: слушать живой канал, пока он открыт (возврат: перестать). */
  activate = () => {
    this.active++
    this.syncListen()
    return () => {
      this.active--
      this.syncListen()
    }
  }

  private resumedAt = 0

  /**
   * Приложение снова на экране: соединения, пережившие фон, могли умереть молча (Android
   * замораживает приложение, TCP рвётся без ошибки), и данные шли бы только запасной
   * синхронизацией раз в 5 минут. Переподключить события сервера (`app_resume`, если
   * Rust сам этого не сделал), открыть живой канал заново, перечитать файлы.
   */
  private resume(fromWindow: boolean, restartLive: boolean) {
    const now = Date.now()
    if (now - this.resumedAt < 2000) return
    this.resumedAt = now
    if (fromWindow) void invoke("app_resume").catch(() => {})
    if (restartLive && this.listening) void call<void>("companion_live_listen", { on: true }).catch(() => {})
    void this.readFiles()
  }

  /** Поток живого канала открыт, пока канал включён, раздел на экране и окно видно. */
  private syncListen() {
    const want = !!this.state.status && this.active > 0 && document.visibilityState !== "hidden"
    if (want === this.listening) return
    this.listening = want
    void call<void>("companion_live_listen", { on: want }).catch(() => {})
    if (!want) this.dropLive(false)
  }

  /** Вернуться к файлам: живые состояния забыть. */
  private dropLive(reread: boolean) {
    this.lives.clear()
    this.set({ liveOn: false, liveDevices: [], hosts: this.fileHosts, open: this.fileOpen })
    if (reread) void this.readFiles()
  }

  /** «Телефон слушает» хостам: без него хост ход не шлёт (другие хосты тоже слушают канал). */
  private hello() {
    void call<number>("companion_live_send", { text: JSON.stringify(liveHello()) }).catch(() => {})
  }

  private onLive(e: RawLive) {
    if (!this.listening) return
    switch (e.kind) {
      case "ready":
      case "presence": {
        // Поток открыт или пришёл новый хост: сообщить о себе (хост, открывший поток позже, иначе
        // не узнал бы, что телефон слушает).
        if (e.kind === "ready" || newcomers(this.state.liveDevices, e.others).length) this.hello()
        this.set({ liveOn: true, liveDevices: e.others })
        return
      }
      case "resync":
      case "closed":
        this.dropLive(true)
        return
      case "message": {
        let value: unknown
        try {
          value = JSON.parse(e.text)
        } catch {
          return
        }
        const msg = parseLiveTurn(value)
        // Хост по отправителю: id хоста = id его устройства (протокол 1: ПК в корне).
        const host = msg && hostOfDevice(e.device, this.fileHosts)
        if (!msg || !host) return
        const key = phoneKey(host, msg.key)
        const prev = this.lives.get(key)
        this.lives.delete(key)
        this.lives.set(key, applyLive(prev, msg))
        // Старые состояния вытесняются (порядок вставки: свежие в конце).
        while (this.lives.size > LIVE_SESSIONS) this.lives.delete(this.lives.keys().next().value!)
        this.set({ liveOn: true, liveAt: msg.at, hosts: this.fileHosts, open: this.fileOpen })
      }
    }
  }

  /** Состояние канала и файлы заново. */
  async load() {
    try {
      const raw = await call<RawStatus | null>("companion_status")
      this.set({ status: raw ? toStatus(raw) : null })
    } catch (e) {
      this.set({ status: null, error: errText(e) })
      return
    }
    await this.readFiles()
  }

  /** Хосты канала: папки `hosts/<id>/` с `host.json` и хост протокола 1 в корне. */
  private async readHosts(): Promise<PhoneHost[]> {
    const ids = hostIds(await call<string[]>("companion_list", { dir: HOSTS_DIR }))
    if (await readJson<HostFile>(HOST_PATH)) ids.unshift(LEGACY_HOST)
    const hosts = await Promise.all(
      ids.map(async (id) => {
        const [file, index] = await Promise.all([readJson<HostFile>(hostPath(id, HOST_PATH)), readJson<IndexFile>(hostPath(id, INDEX_PATH))])
        return file ? { id, file, index } : null
      }),
    )
    return hosts.filter((h): h is PhoneHost => !!h).sort(byName)
  }

  /** Снимки хостов; при нескольких событиях подряд действует последнее чтение. */
  private async readFiles() {
    if (!this.state.status) {
      this.set({ hosts: [], error: null, open: null })
      return
    }
    const n = ++this.reading
    try {
      const hosts = await this.readHosts()
      if (n !== this.reading) return
      this.set({ hosts, error: null })
      await this.readOpen(n)
      await this.checkSent()
    } catch (e) {
      if (n === this.reading) this.set({ error: errText(e) })
    }
  }

  // ---------- открытая сессия ----------

  /** Открыть сессию на главном экране (`null`: никакой). */
  openSession(key: string | null) {
    if (key === this.state.openKey) return
    if (key) localStorage.setItem(OPEN_KEY, key)
    else localStorage.removeItem(OPEN_KEY)
    this.chunks.clear()
    this.set({ openKey: key, open: key ? { key, head: null, items: [], loading: true } : null })
    void this.readOpen(this.reading)
  }

  /** Лента открытой сессии: закрытые куски читаются один раз, последний и `head.json` всегда. */
  private async readOpen(n: number) {
    const key = this.state.openKey
    const entry = key ? this.state.index?.sessions.find((s) => s.key === key) : undefined
    if (!key || !entry) {
      if (key && this.state.index) this.set({ open: { key, head: null, items: [], loading: false } })
      return
    }
    const head = entry.mirrored ? await readJson<HeadFile>(hostPath(entry.host, headPath(entry.dir))) : null
    if (n !== this.reading || key !== this.state.openKey) return
    if (!head) {
      this.set({ open: { key, head: null, items: [], loading: false } })
      return
    }
    const parts: Item[][] = []
    for (let i = 0; i < head.chunks; i++) {
      const path = hostPath(entry.host, chunkPath(entry.dir, i))
      const closed = i < head.chunks - 1
      let chunk = closed ? this.chunks.get(path) : undefined
      if (!chunk) {
        chunk = (await readJson<Item[]>(path)) ?? []
        if (closed) this.chunks.set(path, chunk)
      }
      parts.push(chunk)
    }
    if (n !== this.reading || key !== this.state.openKey) return
    this.set({ open: { key, head, items: parts.flat(), loading: false } })
  }

  // ---------- команды ----------

  private async deviceId(): Promise<string> {
    this.device ??= (await this.account())?.deviceId ?? null
    if (!this.device) throw new Error("no sync account")
    return this.device
  }

  /**
   * Отправить команду хосту: файл в `hosts/<хост>/inbox/<устройство>/`, состояние «отправлено».
   * `session`: ключ телефона (с хостом), в команду уходит ключ хоста; у `new` хост указан явно.
   * Вложения (`new`, `prompt`): каждое своим файлом `<id>.att/<n>.json` до команды; хост ждёт,
   * пока придут все (синхронизация может доставить их позже команды).
   */
  async send(
    cmd:
      | { kind: "new"; host: string; agent: string; project: string; text: string; model?: string; files?: OutgoingFile[] }
      | { kind: "prompt"; session: string; text: string; files?: OutgoingFile[] }
      | { kind: "cancel" | "open"; session: string }
      | { kind: "media"; session: string; media: string }
      | { kind: "file"; session: string; path: string }
      | { kind: "respond"; session: string; answer: Answer },
  ): Promise<SentCommand> {
    const device = await this.deviceId()
    const id = newCommandId()
    const host = cmd.kind === "new" ? cmd.host : splitPhoneKey(cmd.session)?.host
    if (!host) throw new Error(`no host in session key ${cmd.kind === "new" ? "" : cmd.session}`)
    const files = cmd.kind === "new" || cmd.kind === "prompt" ? (cmd.files ?? []) : []
    const body = (() => {
      if (cmd.kind === "new") {
        const { host: _host, files: _files, ...rest } = cmd
        return rest
      }
      if (cmd.kind === "prompt") {
        const { files: _files, ...rest } = cmd
        return { ...rest, session: hostKey(cmd.session) }
      }
      return { ...cmd, session: hostKey(cmd.session) }
    })()
    const full = { id, createdAt: Date.now(), ...body } as Command
    if (files.length) (full as { attachments?: unknown }).attachments = files.map((f) => ({ name: f.name, mime: f.mime, size: base64Size(f.data) }))
    const written: string[] = []
    try {
      for (const [n, f] of files.entries()) {
        const path = hostPath(host, attachmentPath(device, id, n))
        const file: AttachmentFile = { protocol: PROTOCOL, name: f.name, mime: f.mime, data: f.data }
        await call<boolean>("companion_write", { path, text: JSON.stringify(file) })
        written.push(path)
      }
      await call<boolean>("companion_write", { path: hostPath(host, inboxPath(device, id)), text: JSON.stringify(full) })
    } catch (e) {
      for (const path of written) await call<boolean>("companion_remove", { path }).catch(() => false)
      throw e
    }
    const sent: SentCommand = { id, createdAt: full.createdAt, kind: cmd.kind, host, state: "sent" }
    if (cmd.kind !== "new") sent.session = cmd.session
    if (cmd.kind === "prompt" || cmd.kind === "new") sent.text = cmd.text
    if (files.length) sent.attachments = files.map((f) => f.name)
    if (cmd.kind === "media") sent.request = cmd.media
    if (cmd.kind === "respond") sent.request = cmd.answer.kind === "question" ? cmd.answer.key : cmd.answer.requestId
    this.set({ sent: [...this.state.sent, sent] })
    void this.syncNow().catch(() => {})
    return sent
  }

  /** Итоги ПК для неоконченных команд; окончательный итог или срок: команда убирается из канала. */
  private async checkSent() {
    if (!this.state.status) return
    const open = this.state.sent.filter((c) => !settled(c.state))
    if (!open.length) return
    const device = await this.deviceId().catch(() => null)
    const now = Date.now()
    const updates = new Map<string, SentCommand>()
    for (const c of open) {
      // Команда протокола 1 (без хоста): итог и команда в корне канала.
      const host = c.host ?? LEGACY_HOST
      const out = await readJson<Outcome>(hostPath(host, outboxPath(c.id))).catch(() => null)
      const next = applyOutcome(c, out, now)
      if (next === c) continue
      updates.set(c.id, next)
      if (settled(next.state) && device) {
        await call<boolean>("companion_remove", { path: hostPath(host, inboxPath(device, c.id)) }).catch(() => false)
        // Вложения команды убираются вместе с ней (их автор телефон).
        for (let n = 0; n < (c.attachments?.length ?? 0); n++) await call<boolean>("companion_remove", { path: hostPath(host, attachmentPath(device, c.id, n)) }).catch(() => false)
      }
    }
    if (updates.size) this.set({ sent: this.state.sent.map((c) => updates.get(c.id) ?? c) })
  }

  // ---------- подключение ----------

  /** Подключение сервера из синхронизации заметок (первое). */
  account = async (): Promise<SyncAccount | null> => (await syncCall<SyncAccount[]>("sync_accounts", {}))[0] ?? null

  /** Шифрованные хранилища сервера: только к ним ядро подключит канал. */
  vaults = async (account: string) => (await syncCall<RemoteVault[]>("sync_remote_vaults", { account })).filter((v) => v.encryption != null)

  async enable(account: string, vault: string, passphrase: string) {
    const raw = await call<RawStatus>("companion_enable", { args: { account, vault, passphrase } })
    this.set({ status: toStatus(raw), error: null })
    await this.readFiles()
  }

  async disable() {
    await call<void>("companion_disable")
    this.device = null
    this.chunks.clear()
    this.set({ status: null, hosts: [], error: null, open: null, sent: [] })
  }

  syncNow = () => call<void>("companion_sync")

  // ---------- картинки ленты ----------

  private mediaCache = new Map<string, Promise<MediaFile | null>>()

  /** Папка хоста сессии (ключ телефона) для путей картинок и файлов. */
  private hostOf = (session: string) => splitPhoneKey(session)?.host ?? LEGACY_HOST

  /** Уменьшенная копия картинки сессии (`media/<id>.json` её хоста); ещё не дошла: `null` (повтор позже). */
  media(session: string, id: string): Promise<MediaFile | null> {
    const path = hostPath(this.hostOf(session), mediaPath(id))
    let p = this.mediaCache.get(path)
    if (!p) {
      p = readJson<MediaFile>(path).catch(() => null)
      this.mediaCache.set(path, p)
      void p.then((f) => {
        if (!f) this.mediaCache.delete(path)
      })
    }
    return p
  }

  /** Файл из ответа (`files/<id>.json` хоста сессии), если уже в канале. */
  file = (session: string, id: string) => readJson<FileSnapshot>(hostPath(this.hostOf(session), filePath(id))).catch(() => null)

  /** Оригинал (`media/<id>.orig.json` хоста сессии), если уже в канале. */
  original = (session: string, id: string) => readJson<OriginalFile>(hostPath(this.hostOf(session), originalPath(id))).catch(() => null)

  /** Сервер канала умеет живой канал (`nakama-server` 0.3.0 и новее). */
  liveSupported = () => call<boolean>("companion_live_supported")
}
