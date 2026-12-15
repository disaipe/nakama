/**
 * Связь с телефоном (docs/plans/agent-companion.md): формат файлов канала компаньона и проверки
 * команд, общие для ПК и телефона. Чистые функции без `ctx` (тесты:
 * `tests/companion-model.test.ts`). На ПК файлы пишет и команды выполняет плагин agents
 * (`plugins/agents/src/companion.ts`), на телефоне файлы читает раздел «Агенты» (`apps/mobile`).
 *
 * Протокол 2 (docs/plans/agent-host.md): несколько хостов в одном канале, у каждого своя папка
 * `hosts/<хост>/` (id хоста: id его устройства на сервере синхронизации). В папке хоста: `host.json`
 * (хост), `sessions/index.json` и `sessions/<сессия>/{head,items-NNNN}.json` (хост),
 * `inbox/<устройство>/<команда>.json` (телефон), `outbox/<команда>.json` (хост), картинки ленты:
 * `media/<id>.json` (уменьшенная копия) и `media/<id>.orig.json` (оригинал по запросу), хост; файлы из
 * ответов по запросу: `files/<id>.json`, хост; вложения команды телефона:
 * `inbox/<устройство>/<команда>.att/<n>.json` (телефон, `attachmentPath`). Пути ниже (`headPath`, `inboxPath`…) от папки хоста,
 * полный путь: `hostPath(хост, путь)`. Протокол 1: те же файлы в корне канала (один ПК, `LEGACY_HOST`).
 */
import type { Item, Question, UserItem } from "./chat-model.ts"
import type { AcpConfigOption, AcpForm } from "./acp-chat.ts"
import type { Lane } from "./hermes/projects-model.ts"

/** Версия формата файлов: телефон со старой версией показывает «обновите nakama». */
export const PROTOCOL = 2
/** Хост протокола 1 (файлы ПК в корне канала) на телефоне: показывается одним хостом «как раньше». */
export const LEGACY_HOST = "legacy"
/** Папка хостов протокола 2. */
export const HOSTS_DIR = "hosts"
/** Папка хоста `id` (с `/` на конце); хост протокола 1: корень канала. */
export const hostBase = (id: string) => (id === LEGACY_HOST ? "" : `${HOSTS_DIR}/${id}/`)
/** Полный путь файла хоста `id` (`rel`: путь от папки хоста). */
export const hostPath = (id: string, rel: string) => hostBase(id) + rel
/** Элементов ленты в одном файле: закрытые куски не переписываются. */
export const CHUNK = 40
/** Предел текста одного поля элемента ленты в зеркале (полный остаётся на ПК). */
export const FIELD_LIMIT = 16 * 1024
/** Команда старше (или «из будущего» больше, чем на столько же: часы телефона) отклоняется. */
export const COMMAND_TTL_MS = 2 * 60_000
/** Сессий в списке телефона. */
export const SESSION_LIMIT = 200
export const LOG_LIMIT = 20
/** Сколько id выполненных команд помнить (повтор старой версии файла не выполнится). */
export const DONE_LIMIT = 500
/** Как часто ПК отмечает, что он в сети. */
export const HEARTBEAT_MS = 60_000

export interface HostAgent {
  id: string
  name: string
  glyph: string
  /**
   * Источник записи агента: id каталога (`claude`, `pi`, `goose`, `vtcode`), у Hermes `hermes`;
   * своя команда: нет. Телефон показывает по нему логотип (`AgentIcon`), без него букву `glyph`.
   */
  source?: string
  /** Модели для новой сессии (`value` уходит в команду `new`); нет: выбор модели недоступен. */
  models?: HostModel[]
  /** Модель по умолчанию (как в форме новой сессии на ПК). */
  model?: string | null
}

export interface HostModel {
  value: string
  name: string
}

/** Моделей одного агента в `host.json` (у Hermes бывают сотни по всем провайдерам). */
export const MODEL_LIMIT = 300

export interface HostProject {
  path: string
  name: string
}

/**
 * Проект дерева сессий ПК (у Hermes: проекты Hermes с цветом, значком и полосами worktree):
 * телефон группирует сессии так же, как левая панель ПК. Только проекты, где есть сессии телефона.
 */
export interface HostTreeProject {
  key: string
  name: string
  color: string | null
  icon: string | null
  path: string
  folders: string[]
  lanes: Lane[]
}

/** Роль хоста: `pc`: окно nakama на компьютере; `host`: шлюз `nakama-host` без окна. */
export type HostRole = "pc" | "host"

/** `host.json`: хост в сети (`seen`), что можно с телефона. */
export interface HostFile {
  protocol: number
  name: string
  /** Роль (протокол 1: нет, это ПК). */
  role?: HostRole
  /** id устройства хоста (имя его папки `hosts/<id>/`; протокол 1: нет). */
  id?: string
  seen: number
  agents: HostAgent[]
  projects: HostProject[]
  respond: boolean
  /** Проекты дерева ПК (старый ПК: нет, группы по проектам телефона). */
  tree?: HostTreeProject[]
}

/** Строка `sessions/index.json`. */
export interface IndexEntry {
  key: string
  /** Папка сессии в канале (`sessions/<dir>`). */
  dir: string
  agent: string
  title: string
  cwd: string
  updated: number
  running: boolean
  /** Ждёт ответа: вопросы, разрешения, формы. */
  waiting: number
  /** Лента сессии есть в зеркале (`head.json`). */
  mirrored: boolean
  /** Закреплена на ПК. */
  pinned?: boolean
  /** Внешний источник (`cron`, `telegram`…). */
  source?: string
  /** Ключ сессии-родителя ветки. */
  parent?: string
}

export interface IndexFile {
  protocol: number
  updated: number
  sessions: IndexEntry[]
}

export interface MirrorPermission {
  requestId: string
  title: string
  options: { optionId: string; name: string; kind: string }[]
}

export interface MirrorForm extends AcpForm {
  requestId: string
}

/** `sessions/<dir>/head.json`: состояние сессии и число кусков ленты. */
export interface HeadFile {
  protocol: number
  key: string
  agent: string
  title: string
  cwd: string
  running: boolean
  status: string | null
  model: string | null
  error: string | null
  updated: number
  items: number
  chunks: number
  permissions: MirrorPermission[]
  forms: MirrorForm[]
  questions: Question[]
  /** Сообщений ждёт в очереди плагина. */
  queued: number
  /** Когда ПК записал снимок (мс, часы ПК; старый ПК: нет): живое состояние новее него накладывается поверх. */
  at?: number
}

/** Ответ на запрос агента с телефона. */
export type Answer =
  | { kind: "permission"; requestId: string; optionId: string | null }
  | { kind: "form"; requestId: string; answer: Record<string, string | boolean> | "decline" | "cancel" }
  | { kind: "question"; key: string; answer: { choice: string } | { answers: Record<string, string | null> | null } }

export type Command = { id: string; createdAt: number } & (
  /** `attachments`: вложения (файлы рядом с командой, `attachmentPath`); с ними текст может быть пустым. */
  | { kind: "new"; agent: string; project: string; text: string; model?: string; attachments?: AttachmentRef[] }
  | { kind: "prompt"; session: string; text: string; attachments?: AttachmentRef[] }
  | { kind: "cancel"; session: string }
  | { kind: "respond"; session: string; answer: Answer }
  | { kind: "open"; session: string }
  /** Оригинал картинки ленты (`media/<id>.orig.json`). */
  | { kind: "media"; session: string; media: string }
  /** Текст файла из ответа (`files/<id>.json`): путь как в ответе агента. */
  | { kind: "file"; session: string; path: string }
)

export type CommandKind = Command["kind"]

/** Почему команда отклонена (подпись: `phone.reason.<код>`). */
export type Reason = "invalid" | "expired" | "repeat" | "agent" | "project" | "model" | "session" | "respond" | "answered" | "offline" | "failed" | "media" | "large" | "file" | "attachment"

/** `outbox/<id>.json`: итог команды. */
export interface Outcome {
  id: string
  state: "accepted" | "rejected" | "done" | "failed"
  reason?: Reason
  message?: string
  /** Сессия команды (у `new`: созданная). */
  session?: string
  at: number
}

/** Строка журнала команд на странице «Телефон». */
export interface LogEntry {
  id: string
  at: number
  device: string
  /** `unknown`: файл команды не разобран. */
  kind: CommandKind | "unknown"
  agent?: string
  project?: string
  session?: string
  state: Outcome["state"]
  reason?: Reason
}

// ---------- пути ----------

/**
 * Часть пути канала из ключа сессии (`<агент>/<id>`): разрешены латиница, цифры и `._-`, прочее
 * (и `/`) как `=XX` по байтам UTF-8; точка в начале тоже кодируется (скрытые не синхронизируются).
 */
export function pathKey(key: string): string {
  let out = ""
  for (const byte of new TextEncoder().encode(key)) {
    const ch = String.fromCharCode(byte)
    const plain = /[A-Za-z0-9_-]/.test(ch) || (ch === "." && out.length > 0)
    out += plain ? ch : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out.slice(0, 200)
}

export const chunkPath = (dir: string, n: number) => `sessions/${dir}/items-${String(n).padStart(4, "0")}.json`
export const headPath = (dir: string) => `sessions/${dir}/head.json`
export const INDEX_PATH = "sessions/index.json"
export const HOST_PATH = "host.json"
export const outboxPath = (id: string) => `outbox/${id}.json`

// ---------- картинки ----------

/** Картинка ленты в зеркале: `nakama-media:<id>`, копия в `media/<id>.json`. */
export const MEDIA_PREFIX = "nakama-media:"
/** Длинная сторона уменьшенной копии. */
export const PREVIEW_EDGE = 1280
/** Предел оригинала в байтах: base64 в JSON должен уложиться в файл канала (4 МБ). */
export const ORIGINAL_LIMIT = 2_900_000
/** Сколько оригинал лежит в канале. */
export const ORIGINAL_TTL_MS = 24 * 60 * 60_000
export const mediaPath = (id: string) => `media/${id}.json`
export const originalPath = (id: string) => `media/${id}.orig.json`
export const isMediaId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id)

/** `media/<id>.json`: уменьшенная копия и сведения об оригинале. */
export interface MediaFile {
  protocol: number
  id: string
  name: string
  mime: string
  width: number
  height: number
  /** Копия, base64. */
  data: string
  original: { mime: string; width: number; height: number; size: number }
}

/** `media/<id>.orig.json`: оригинал по команде `media`. */
export interface OriginalFile {
  protocol: number
  id: string
  name: string
  mime: string
  size: number
  data: string
  at: number
}

// ---------- файлы из ответов ----------

/** Предел текста файла из ответа (байт UTF-8). */
export const FILE_LIMIT = 1024 * 1024
/** Сколько файл лежит в канале. */
export const FILE_TTL_MS = 24 * 60 * 60_000
export const filePath = (id: string) => `files/${id}.json`

/** `files/<id>.json`: текст файла из ответа по команде `file` (снимок на время `at`). */
export interface FileSnapshot {
  protocol: number
  id: string
  session: string
  /** Как в ответе агента (по нему id). */
  path: string
  /** Полный путь на ПК. */
  full: string
  size: number
  text: string
  at: number
}

/** id файла из ответа: первые 32 знака sha256 от сессии и пути (одинаков на ПК и телефоне). */
export async function fileId(session: string, path: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${session}\0${path}`))
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32)
}

/**
 * Картинка ленты для зеркала: ссылка `https:` как есть, своя копия: `nakama-media:<id>`, копию
 * сделать не удалось: `{ error }` (телефон показывает заглушку с причиной), ещё не готова: `undefined`.
 */
export type MediaRef = (src: string) => string | { error: string } | undefined

/** Устройство и id команды из пути `<base>inbox/<устройство>/<id>.json` (`base`: папка хоста); иначе `null`. */
export function inboxEntry(path: string, base = ""): { device: string; id: string } | null {
  if (!path.startsWith(base)) return null
  const m = /^inbox\/([^/]+)\/([^/]+)\.json$/.exec(path.slice(base.length))
  return m ? { device: m[1], id: m[2] } : null
}

// ---------- вложения команд телефона ----------

/** Предел одного вложения в байтах: base64 в JSON должен уложиться в файл канала (как у оригинала картинки). */
export const ATTACH_LIMIT = ORIGINAL_LIMIT
/** Вложений в одном сообщении. */
export const ATTACH_COUNT = 5
/** Папка вложений в папке сессии на хосте (от `cwd`), дальше `<YYYY-MM-DD>/<имя>`. */
export const INBOX_DIR = ".nakama/inbox"

/** Вложение в команде: что телефон положил рядом с ней (`attachmentPath(…, n)`, n: номер в списке). */
export interface AttachmentRef {
  name: string
  mime: string
  /** Размер в байтах (сверяется с содержимым файла). */
  size: number
}

/** `inbox/<устройство>/<команда>.att/<n>.json`: содержимое вложения. */
export interface AttachmentFile {
  protocol: number
  name: string
  mime: string
  /** Байты, base64. */
  data: string
}

/**
 * Файл вложения `n` команды `id` (от папки хоста). Папка `<id>.att` не совпадает с шаблоном
 * команды (`inboxEntry`), а её файлы автор (телефон) убирает вместе с командой.
 */
export const attachmentPath = (device: string, id: string, n: number) => `inbox/${device}/${id}.att/${n}.json`

/** Картинка, которую агент получает картинкой (остальное: файлом). */
export const isImageMime = (mime: string) => /^image\/(png|jpeg|gif|webp)$/.test(mime)

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }

/**
 * Имя файла вложения: без папок (последняя часть после `/` или `\\`), без управляющих знаков и
 * точек в начале (не скрытый, не `..`), не длиннее 120 знаков (расширение сохраняется); пустое: `file`.
 */
export function cleanFileName(name: string): string {
  let n = (name.split(/[\\/]/).pop() ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .replace(/^\.+/, "")
    .trim()
  const chars = Array.from(n)
  if (chars.length > 120) {
    const dot = n.lastIndexOf(".")
    const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : ""
    n = Array.from(n.slice(0, n.length - ext.length)).slice(0, 120 - ext.length).join("") + ext
  }
  return n || "file"
}

/** Имя картинки с расширением её типа (агенту ACP тип картинки сообщается по имени). */
export function imageName(name: string, mime: string): string {
  const clean = cleanFileName(name)
  const ext = IMAGE_EXT[mime]
  if (!ext) return clean
  const has = /\.([A-Za-z0-9]+)$/.exec(clean)?.[1]?.toLowerCase()
  const same = has === ext || (ext === "jpg" && has === "jpeg")
  return same ? clean : `${clean}.${ext}`
}

/** Папка вложений сессии на день `date` (местное время хоста): `<cwd>/.nakama/inbox/<YYYY-MM-DD>`. */
export function inboxDir(cwd: string, date: Date): string {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
  return `${cwd.replace(/\/+$/, "")}/${INBOX_DIR}/${day}`
}

/** Что не так со списком вложений до отправки: слишком много, файл больше предела; всё в порядке: `null`. */
export function attachmentProblem(files: readonly { name: string; size: number }[]): { kind: "count" } | { kind: "large"; name: string } | null {
  if (files.length > ATTACH_COUNT) return { kind: "count" }
  const big = files.find((f) => f.size > ATTACH_LIMIT)
  return big ? { kind: "large", name: big.name } : null
}

/** Все файлы вложений команды уже в канале (`paths`: файлы папки `inbox` хоста, `base`: папка хоста). */
export function attachmentsReady(cmd: Command, device: string, paths: readonly string[], base = ""): boolean {
  const list = "attachments" in cmd ? (cmd.attachments ?? []) : []
  return list.every((_, n) => paths.includes(base + attachmentPath(device, cmd.id, n)))
}

/** Длина байтов строки base64 (без раскодирования). */
export function base64Size(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.floor((data.length * 3) / 4) - pad
}

/** Файл вложения сверен с записью команды: те же тип и размер, base64; иначе текст ошибки. */
export function checkAttachment(file: unknown, ref: AttachmentRef): string | null {
  const f = obj(file)
  if (!f || typeof f.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data)) return "invalid attachment file"
  if (f.mime !== ref.mime) return "attachment type mismatch"
  if (base64Size(f.data) !== ref.size) return "attachment size mismatch"
  return null
}

function parseAttachments(v: unknown): AttachmentRef[] | null | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || !v.length || v.length > ATTACH_COUNT) return null
  const out: AttachmentRef[] = []
  for (const x of v) {
    const a = obj(x)
    if (!a || !str(a.name) || a.name.length > 255 || !str(a.mime) || a.mime.length > 100) return null
    if (typeof a.size !== "number" || !Number.isInteger(a.size) || a.size < 0 || a.size > ATTACH_LIMIT) return null
    out.push({ name: a.name, mime: a.mime, size: a.size })
  }
  return out
}

// ---------- хосты (протокол 2) ----------

/** id хостов по списку файлов канала: папки `hosts/<id>/` с `host.json`, по алфавиту. */
export function hostIds(paths: readonly string[]): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    const m = /^hosts\/([^/]+)\/host\.json$/.exec(p)
    if (m) out.add(m[1])
  }
  return [...out].sort()
}

/** Файлы протокола 1, которые писал ПК (в корне канала); команды телефонов (`inbox/`) не его. */
export function legacyFiles(paths: readonly string[]): string[] {
  return paths.filter((p) => p === HOST_PATH || /^(sessions|media|files|outbox)\//.test(p))
}

/**
 * Корневые файлы протокола 1 написал этот ПК: его имя в корневом `host.json` (у протокола 1 там нет
 * id устройства). Чужой (другой ПК со старой версией) не трогается.
 */
export function legacyOwned(root: Pick<HostFile, "name" | "protocol"> | null, name: string): boolean {
  return !!root && root.protocol < 2 && root.name === name
}

/** Ключ сессии на телефоне: `<хост>:<ключ сессии хоста>`. */
export const phoneKey = (host: string, key: string) => `${host}:${key}`

/** Хост и ключ сессии хоста из ключа телефона; без хоста: `null`. */
export function splitPhoneKey(key: string): { host: string; key: string } | null {
  const i = key.indexOf(":")
  return i > 0 && i < key.length - 1 ? { host: key.slice(0, i), key: key.slice(i + 1) } : null
}

/** Путь `path` совпадает с папкой `folder` или лежит в ней. */
export function inside(path: string, folder: string): boolean {
  const f = folder.replace(/\/+$/, "")
  return !!f && (path === f || path.startsWith(`${f}/`))
}

// ---------- лента ----------

const cut = (s: string | undefined): { text: string | undefined; cut: boolean } =>
  s !== undefined && s.length > FIELD_LIMIT ? { text: s.slice(0, FIELD_LIMIT), cut: true } : { text: s, cut: false }

const remote = (src: string) => /^https:\/\//.test(src)

/** Элемент ленты в зеркале: обрезанные поля, картинки, которые не дошли. */
export type MirrorItem = Item & { truncated?: true; imagesOmitted?: number; imagesFailed?: string[] }

/**
 * Элемент ленты для телефона: длинные поля обрезаны (`truncated`); картинки: ссылки `https:` и
 * свои копии `nakama-media:<id>` (`media`), без копии: `imagesFailed` (причины) или
 * `imagesOmitted` (ещё не готовы или `media` не передан).
 */
export function trimItem(item: Item, media?: MediaRef): MirrorItem {
  const out: MirrorItem = { ...item }
  let truncated = false
  const field = <K extends string>(o: Record<K, unknown>, k: K) => {
    const v = o[k]
    if (typeof v !== "string") return
    const r = cut(v)
    if (r.cut) {
      o[k] = r.text
      truncated = true
    }
  }
  const rec = out as unknown as Record<string, unknown>
  for (const k of ["text", "reasoning", "result", "diff", "summary", "context"]) field(rec, k)
  if ("args" in out && out.args !== undefined) {
    const text = typeof out.args === "string" ? out.args : JSON.stringify(out.args)
    if (text && text.length > FIELD_LIMIT) {
      rec.args = text.slice(0, FIELD_LIMIT)
      truncated = true
    }
  }
  if ("images" in out && out.images?.length) {
    const kept: string[] = []
    const failed: string[] = []
    let omitted = 0
    for (const src of out.images) {
      const ref = remote(src) ? src : media?.(src)
      if (typeof ref === "string") kept.push(ref)
      else if (ref) failed.push(ref.error)
      else omitted++
    }
    if (kept.length) rec.images = kept
    else delete rec.images
    if (omitted) out.imagesOmitted = omitted
    if (failed.length) out.imagesFailed = failed
  }
  if (truncated) out.truncated = true
  return out
}

/** Лента кусками по `CHUNK` (элементы уже обрезаны). */
export function chunkItems(items: readonly Item[], media?: MediaRef): Item[][] {
  const out: Item[][] = []
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK).map((x) => trimItem(x, media)))
  return out
}

// ---------- сессии ----------

export interface SessionRow {
  key: string
  agent: string
  title: string
  cwd: string
  updated: number
}

/** Сессии для телефона: разрешённые агенты, папка внутри отмеченного проекта, новые сверху, не больше `SESSION_LIMIT`. */
export function selectSessions<T extends SessionRow>(rows: readonly T[], agents: readonly string[], folders: readonly string[]): T[] {
  return rows
    .filter((r) => agents.includes(r.agent) && folders.some((f) => inside(r.cwd, f)))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, SESSION_LIMIT)
}

// ---------- команды ----------

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null)
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0
const TEXT_LIMIT = 64 * 1024

function parseAnswer(v: unknown): Answer | null {
  const a = obj(v)
  if (!a) return null
  if (a.kind === "permission" && str(a.requestId) && (a.optionId === null || str(a.optionId))) return { kind: "permission", requestId: a.requestId, optionId: a.optionId as string | null }
  if (a.kind === "form" && str(a.requestId)) {
    if (a.answer === "decline" || a.answer === "cancel") return { kind: "form", requestId: a.requestId, answer: a.answer }
    const values = obj(a.answer)
    if (values && Object.values(values).every((x) => typeof x === "string" || typeof x === "boolean")) {
      return { kind: "form", requestId: a.requestId, answer: values as Record<string, string | boolean> }
    }
    return null
  }
  if (a.kind === "question" && str(a.key)) {
    const ans = obj(a.answer)
    if (ans && str(ans.choice)) return { kind: "question", key: a.key, answer: { choice: ans.choice } }
    if (ans && "answers" in ans) {
      if (ans.answers === null) return { kind: "question", key: a.key, answer: { answers: null } }
      const map = obj(ans.answers)
      if (map && Object.values(map).every((x) => x === null || typeof x === "string")) {
        return { kind: "question", key: a.key, answer: { answers: map as Record<string, string | null> } }
      }
    }
  }
  return null
}

/** Команда из файла телефона; не та форма: `null`. `id` должен совпадать с именем файла. */
export function parseCommand(raw: unknown, fileId: string): Command | null {
  const c = obj(raw)
  if (!c || c.id !== fileId || !/^[A-Za-z0-9_-]{4,64}$/.test(fileId) || typeof c.createdAt !== "number") return null
  const base = { id: fileId, createdAt: c.createdAt }
  const text = (v: unknown) => str(v) && v.trim().length > 0 && v.length <= TEXT_LIMIT
  // С вложениями текст может быть пустым (как на ПК: только картинка).
  const attachments = c.kind === "new" || c.kind === "prompt" ? parseAttachments(c.attachments) : undefined
  if (attachments === null) return null
  const body = (v: unknown) => text(v) || (!!attachments && v === "")
  switch (c.kind) {
    case "new": {
      if (!str(c.agent) || !str(c.project) || !body(c.text) || (c.model !== undefined && !str(c.model))) return null
      const cmd: Extract<Command, { kind: "new" }> = { ...base, kind: "new", agent: c.agent, project: c.project, text: c.text as string }
      if (str(c.model)) cmd.model = c.model
      if (attachments) cmd.attachments = attachments
      return cmd
    }
    case "prompt": {
      if (!str(c.session) || !body(c.text)) return null
      const cmd: Extract<Command, { kind: "prompt" }> = { ...base, kind: "prompt", session: c.session, text: c.text as string }
      if (attachments) cmd.attachments = attachments
      return cmd
    }
    case "cancel":
    case "open":
      return str(c.session) ? { ...base, kind: c.kind, session: c.session } : null
    case "file":
      return str(c.session) && str(c.path) && c.path.trim() && c.path.length <= 4096 ? { ...base, kind: "file", session: c.session, path: c.path } : null
    case "media":
      return str(c.session) && isMediaId(c.media) ? { ...base, kind: "media", session: c.session, media: c.media } : null
    case "respond": {
      const answer = parseAnswer(c.answer)
      return str(c.session) && answer ? { ...base, kind: "respond", session: c.session, answer } : null
    }
    default:
      return null
  }
}

/** Что разрешено телефону сейчас. */
export interface Policy {
  now: number
  agents: readonly string[]
  projects: readonly string[]
  /** Ключи сессий из списка телефона. */
  sessions: ReadonlySet<string>
  done: ReadonlySet<string>
  respond: boolean
  /** Модели агентов для новой сессии (те же, что в `host.json`). */
  models?: ReadonlyMap<string, readonly string[]>
}

/** Причина отказа или `null`: команду можно выполнять. */
export function checkCommand(cmd: Command, p: Policy): Reason | null {
  if (p.done.has(cmd.id)) return "repeat"
  if (Math.abs(p.now - cmd.createdAt) > COMMAND_TTL_MS) return "expired"
  if (cmd.kind === "new") {
    if (!p.agents.includes(cmd.agent)) return "agent"
    if (!p.projects.includes(cmd.project)) return "project"
    if (cmd.model !== undefined && !p.models?.get(cmd.agent)?.includes(cmd.model)) return "model"
    return null
  }
  if (!p.sessions.has(cmd.session)) return "session"
  if (cmd.kind === "respond" && !p.respond) return "respond"
  return null
}

/**
 * Модели для `host.json` из настройки модели сессии (`category: "model"`): подпись, одинаковая у
 * нескольких моделей (у Hermes имя модели без провайдера), дополняется значением; не больше
 * `MODEL_LIMIT`. Нет настройки или вариантов: `null`.
 */
export function hostModels(options: readonly AcpConfigOption[] | null | undefined): { models: HostModel[]; model: string | null } | null {
  const o = options?.find((x) => x.category === "model") ?? options?.find((x) => x.id === "model")
  if (!o || !o.options.length) return null
  const list = o.options.slice(0, MODEL_LIMIT)
  const count = new Map<string, number>()
  for (const v of list) count.set(v.name, (count.get(v.name) ?? 0) + 1)
  return {
    models: list.map((v) => ({ value: v.value, name: (count.get(v.name) ?? 0) > 1 && v.name !== v.value ? `${v.name} (${v.value})` : v.name })),
    model: o.currentValue || null,
  }
}

/** Журнал: новая запись сверху, та же команда заменяется, не больше `LOG_LIMIT`. */
export function pushLog(log: readonly LogEntry[], entry: LogEntry): LogEntry[] {
  return [entry, ...log.filter((e) => e.id !== entry.id)].slice(0, LOG_LIMIT)
}

/** Выполненные id: новые в конце, не больше `DONE_LIMIT`. */
export function pushDone(done: readonly string[], id: string): string[] {
  return [...done.filter((x) => x !== id), id].slice(-DONE_LIMIT)
}

// ---------- живой канал (этап 4) ----------

/**
 * Сообщение живого канала ПК → телефон: изменения ленты сессии во время хода, сразу, без прохода
 * синхронизации. `items`: элементы ленты с номера `from` (обрезаны, как в файлах), `total`:
 * длина всей ленты, `at`: время ПК (мс; сравнивается с `HeadFile.at`/`IndexFile.updated`, часы
 * одни). Файлы остаются источником истины: сообщение может пропасть, телефон тогда ждёт файлов.
 */
export interface LiveTurn {
  protocol: number
  kind: "turn"
  key: string
  at: number
  from: number
  total: number
  items: Item[]
  running: boolean
  status: string | null
  model: string | null
  error: string | null
  permissions: MirrorPermission[]
  forms: MirrorForm[]
  questions: Question[]
  queued: number
}

/** Пауза между сообщениями живого канала одной сессии. */
export const LIVE_MS = 300

/** Начало текущего хода: последнее сообщение человека (нет: 0). */
export function turnStart(items: readonly Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === "user") return i
  return 0
}

/**
 * С какого элемента слать: первый, отличный от посланного прежде (`sent`: те же объекты, лента
 * неизменяемая). Прежнего нет (первое сообщение сессии, телефон подключился заново): с начала
 * хода. Ничего не изменилось: `null`.
 */
export function liveFrom(sent: readonly Item[] | undefined, items: readonly Item[]): number | null {
  if (!sent) return turnStart(items)
  const n = Math.min(sent.length, items.length)
  let i = 0
  while (i < n && sent[i] === items[i]) i++
  return i === items.length && i === sent.length ? null : i
}

/** Живое состояние сессии на телефоне: лента с номера `start` поверх файлов. */
export interface LiveState extends Omit<LiveTurn, "from" | "items" | "kind" | "protocol"> {
  start: number
  items: Item[]
}

/** Сообщение живого канала из JSON; не та форма или формат новее: `null`. */
export function parseLiveTurn(v: unknown): LiveTurn | null {
  const m = obj(v)
  if (!m || m.kind !== "turn" || typeof m.protocol !== "number" || m.protocol < 1 || m.protocol > PROTOCOL || !str(m.key)) return null
  if (typeof m.at !== "number" || typeof m.from !== "number" || typeof m.total !== "number" || !Array.isArray(m.items)) return null
  if (m.from < 0 || m.from + m.items.length !== m.total) return null
  return m as unknown as LiveTurn
}

/**
 * Телефон слушает живой канал (протокол 2): шлёт это сообщение, когда открыл поток и когда в нём
 * появилось новое устройство. Хост шлёт ход, только если среди слушающих есть устройство, приславшее
 * его: другие хосты (они тоже слушают канал) ход не получают и не тратят на него трафик.
 */
export interface LiveHello {
  protocol: number
  kind: "hello"
  role: "phone"
}

export const liveHello = (): LiveHello => ({ protocol: PROTOCOL, kind: "hello", role: "phone" })

/** Сообщение «телефон слушает»; другое: `false`. */
export function isLiveHello(v: unknown): boolean {
  const m = obj(v)
  return !!m && m.kind === "hello" && m.role === "phone" && typeof m.protocol === "number"
}

/** Телефоны среди слушающих (`others`: состав живого канала, `phones`: приславшие `hello`). */
export function liveViewers(others: readonly string[], phones: ReadonlySet<string>): string[] {
  return others.filter((d) => phones.has(d))
}

/** Новые устройства в составе канала (телефону: повторить `hello`, чтобы новый хост его узнал). */
export function newcomers(prev: readonly string[], next: readonly string[]): string[] {
  return next.filter((d) => !prev.includes(d))
}

/**
 * Наложить сообщение на живое состояние: продолжает его (`from` внутри накопленного) или
 * начинает заново. Старое сообщение (`at` не новее) не применяется.
 */
export function applyLive(prev: LiveState | undefined, msg: LiveTurn): LiveState {
  const { kind: _kind, protocol: _protocol, from, items, ...rest } = msg
  if (prev && msg.at < prev.at) return prev
  if (prev && from >= prev.start && from <= prev.start + prev.items.length) {
    return { ...rest, start: prev.start, items: [...prev.items.slice(0, from - prev.start), ...items] }
  }
  return { ...rest, start: from, items: [...items] }
}

/**
 * Лента открытой сессии: файлы (`items`, `head`) и поверх живое состояние, если оно новее
 * снимка (`head.at`) и стыкуется с лентой файлов (начинается не дальше её конца). Иначе файлы.
 */
export function overlayLive(items: Item[], head: HeadFile | null, live: LiveState | undefined): { items: Item[]; head: HeadFile | null; live: boolean } {
  if (!live || live.at <= (head?.at ?? 0) || live.start > items.length) return { items, head, live: false }
  const merged = [...items.slice(0, live.start), ...live.items]
  const { start: _start, items: _items, ...fields } = live
  const base: HeadFile = head ?? { protocol: PROTOCOL, agent: "", title: "", cwd: "", updated: 0, chunks: 0, items: 0, ...fields }
  return { items: merged, head: { ...base, ...fields, items: merged.length }, live: true }
}

/** Список сессий: «идёт ход» и «ждёт ответа» из живого состояния, если оно новее файла списка. */
export function overlayIndex(index: IndexFile | null, lives: ReadonlyMap<string, LiveState>): IndexFile | null {
  if (!index || !lives.size) return index
  let changed = false
  const sessions = index.sessions.map((s) => {
    const l = lives.get(s.key)
    if (!l || l.at <= index.updated) return s
    const waiting = l.permissions.length + l.forms.length + l.questions.length
    if (s.running === l.running && s.waiting === waiting) return s
    changed = true
    return { ...s, running: l.running, waiting }
  })
  return changed ? { ...index, sessions } : index
}

// ---------- телефон ----------

/** ПК считается в сети, пока метка `seen` не старше этого (две пропущенные отметки). */
export const PRESENCE_MS = 2 * 60_000

/** Хост в сети: метка присутствия свежая (часы телефона могут отставать, «из будущего» тоже в сети). */
export function hostOnline(host: Pick<HostFile, "seen"> | null, now: number): boolean {
  return !!host && now - host.seen <= PRESENCE_MS
}

/** Проект сессии: самая глубокая папка проекта, внутри которой её `cwd`; нет: `null`. */
export function projectOf(cwd: string, projects: readonly HostProject[]): HostProject | null {
  let best: HostProject | null = null
  for (const p of projects) if (inside(cwd, p.path) && (!best || p.path.length > best.path.length)) best = p
  return best
}

/** `host.json` прочитан, но формат новее, чем понимает это приложение. */
export const newerProtocol = (file: { protocol?: unknown } | null) => typeof file?.protocol === "number" && file.protocol > PROTOCOL

// ---------- команды телефона ----------

export const inboxPath = (device: string, id: string) => `inbox/${device}/${id}.json`

/** Id новой команды: время и случайная часть (формат, который принимает `parseCommand`). */
export function newCommandId(now = Date.now(), random = Math.random): string {
  return `c${now.toString(36)}${Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0")}`
}

/**
 * Состояние отправленной команды на телефоне: `sent`: ждёт ПК, затем итог ПК, `lost`: ПК не
 * принял за `COMMAND_TTL_MS` (телефон убирает команду, ПК, увидев её позже, отклонит по сроку).
 */
export type SentState = "sent" | Outcome["state"] | "lost"

/** Отправленная с телефона команда: что показать под сообщением. */
export interface SentCommand {
  id: string
  createdAt: number
  kind: CommandKind
  /** Хост команды (протокол 2; нет: старая команда протокола 1, хост `LEGACY_HOST`). */
  host?: string
  /** Сессия команды, ключ телефона (у `new`: созданная хостом, когда он её принял). */
  session?: string
  /** Текст сообщения (`new`, `prompt`): по нему команда находит своё сообщение в ленте. */
  text?: string
  /** Имена вложений (`new`, `prompt`): пузырь до ответа хоста; по их числу телефон убирает файлы вложений. */
  attachments?: string[]
  /** Ответ (`respond`): на какой запрос агента (`requestId` или ключ вопроса). */
  request?: string
  state: SentState
  reason?: Reason
  message?: string
  /** Время последней смены состояния. */
  at?: number
}

/** Итог окончательный: команду можно убирать из канала. */
export const settled = (s: SentState) => s !== "sent" && s !== "accepted"

/** Команда после итога ПК (`out`) или по сроку; без изменений: тот же объект. */
export function applyOutcome(c: SentCommand, out: Outcome | null, now: number): SentCommand {
  if (settled(c.state)) return c
  if (out && out.id === c.id && out.state !== c.state) {
    const next: SentCommand = { ...c, state: out.state, at: out.at }
    if (out.reason) next.reason = out.reason
    if (out.message) next.message = out.message
    // Хост называет сессию своим ключом, телефон хранит ключ с хостом.
    if (out.session) next.session = c.host === undefined ? out.session : phoneKey(c.host, out.session)
    return next
  }
  if (c.state === "sent" && now - c.createdAt > COMMAND_TTL_MS) return { ...c, state: "lost", at: now }
  return c
}

/**
 * Где показать состояние команд-сообщений: под своим сообщением ленты (`under`: id сообщения →
 * команда; сообщение с тем же текстом, не старше команды больше чем на срок команды, по порядку)
 * или отдельным пузырём под лентой (`loose`: ПК ещё не добавил сообщение, отказ). Выполненная без
 * сообщения в ленте не показывается. Команды без текста (стоп, ответ) пузырей не дают.
 */
export function placeSent(items: readonly Item[], sent: readonly SentCommand[]): { under: Map<string, SentCommand>; loose: SentCommand[] } {
  const users = items.filter((i): i is UserItem => i.kind === "user")
  const used = new Set<string>()
  const under = new Map<string, SentCommand>()
  const loose: SentCommand[] = []
  for (const c of [...sent].sort((a, b) => a.createdAt - b.createdAt)) {
    if (c.text === undefined) continue
    const text = c.text.trim()
    const hit = users.find((u) => !used.has(u.id) && u.text.trim() === text && (u.time === undefined || u.time * 1000 >= c.createdAt - COMMAND_TTL_MS))
    if (hit) {
      used.add(hit.id)
      under.set(hit.id, c)
    } else if (c.state !== "done") loose.push(c)
  }
  return { under, loose }
}

// ---------- телефон: несколько хостов ----------

/** Хост на телефоне: id (папка или `LEGACY_HOST`), его `host.json` и список сессий. */
export interface PhoneHost {
  id: string
  file: HostFile
  index: IndexFile | null
}

/** Строка общего списка сессий телефона: ключ с хостом (`phoneKey`), `host`: id хоста. */
export interface PhoneEntry extends IndexEntry {
  host: string
}

/** Общий список сессий телефона (все хосты). */
export interface PhoneIndex extends Omit<IndexFile, "sessions"> {
  sessions: PhoneEntry[]
}

/**
 * Общий список сессий телефона из списков хостов: ключи и родители веток с хостом, `updated`:
 * самое свежее время списков. Списка нет ни у одного хоста: `null`.
 */
export function mergeIndexes(hosts: readonly { id: string; index: IndexFile | null }[]): PhoneIndex | null {
  const parts = hosts.filter((h) => h.index)
  if (!parts.length) return null
  const sessions: PhoneEntry[] = []
  for (const h of parts) {
    for (const s of h.index!.sessions) {
      const row: PhoneEntry = { ...s, key: phoneKey(h.id, s.key), host: h.id }
      if (s.parent) row.parent = phoneKey(h.id, s.parent)
      sessions.push(row)
    }
  }
  return { protocol: PROTOCOL, updated: Math.max(...parts.map((h) => h.index!.updated)), sessions }
}

/** Хост устройства-отправителя живого канала: своя папка; нет, но есть хост протокола 1: он. */
export function hostOfDevice(device: string, hosts: readonly { id: string }[]): string | null {
  if (hosts.some((h) => h.id === device)) return device
  return hosts.some((h) => h.id === LEGACY_HOST) ? LEGACY_HOST : null
}
