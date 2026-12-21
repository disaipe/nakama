/**
 * Модель чата одной сессии, общая для агентов: сообщения, вопросы, очередь, поток ответа.
 * Чистые функции без React и `ctx` (тесты: `tests/chat-model.test.ts`). Состояние не меняется
 * на месте: каждая функция возвращает новое (или то же, если ничего не изменилось). События
 * своего протокола драйвер агента переводит в эти функции (Hermes: `applyEvent` плагина).
 */
import type { MachineEntry } from "./machine.ts"
import { lineMedia, mediaPaths } from "./media.ts"

export interface UserItem {
  kind: "user"
  id: string
  text: string
  time?: number
  /** Ключ отправки и допуск агента (у Hermes `input_id`, `admission_id`) для сверки с событиями. */
  inputId?: string
  admissionId?: string
  /** Ждёт своей очереди за текущим ходом. */
  queued?: boolean
  /** Отправка не удалась (текст ошибки). */
  failed?: string
  /** Имена вложенных файлов и картинок. */
  attachments?: string[]
  /** Картинки сообщения: путь на диске (папка агента, выбранный файл) или `data:`-адрес. */
  images?: string[]
}

export interface AssistantItem {
  kind: "assistant"
  id: string
  text: string
  reasoning?: string
  streaming: boolean
  admissionId?: string
  /** Время ответа (секунды Unix): из истории или конец хода в этом окне. */
  time?: number
  /** Ход закончился не `completed` (`interrupted`, `failed`…). */
  outcome?: string
  error?: string
  /** Картинки ответа (`data:` или `https:`): у ACP-агентов приходят блоками `image`. */
  images?: string[]
}

export interface ToolItem {
  kind: "tool"
  id: string
  name: string
  /** Короткое описание вызова (команда, путь). */
  context: string
  args?: unknown
  result?: string
  summary?: string
  durationS?: number
  diff?: string
  /** Картинки результата (снимок экрана, прочитанная картинка): `data:` или `https:`. */
  images?: string[]
  state: "running" | "done" | "error"
}

export interface NoticeItem {
  kind: "notice"
  id: string
  text: string
  tone: "info" | "error"
}

/** Служебное уведомление агента (конец процесса, итог субагентов, ответ задачи по расписанию), не ход человека. */
export interface MachineItem {
  kind: "machine"
  id: string
  time?: number
  entries: MachineEntry[]
}

export type Item = UserItem | AssistantItem | ToolItem | NoticeItem | MachineItem

/** Один вопрос уточнения: `qid`: ключ ответа (может быть пустым, тогда ключ: номер вопроса). */
export interface ClarifyItem {
  qid: string
  question: string
  choices: string[]
  multi: boolean
}

/** Вопрос агента: подтверждение команды или уточнение. */
export interface Question {
  /** Ключ карточки: один вопрос, пришедший и запросом, и событием, одна карточка. */
  key: string
  kind: "approval" | "clarify"
  command: string
  description: string
  /** approval: доступные ответы (у Hermes `once`, `session`, `always`, `deny`). */
  choices: string[]
  /** clarify: вопросы пакета (один или несколько), у каждого свои варианты. */
  questions: ClarifyItem[]
}

/** Сообщение в очереди агента: ждёт, пока закончится текущий ход. */
export interface PendingInput {
  admissionId: string
  inputId?: string
  text: string
  status: string
  /** Поколение хода (`execution_generation`): нужно, чтобы отбросить потерянный ход. */
  generation?: number
  /**
   * Hermes ещё проверяет, жива ли задача потерянного хода (`detached_hold`): до `deadline`
   * (миллисекунды по часам окна) идёт отсчёт длиной `duration`.
   */
  hold?: { deadline: number; duration: number }
}

export interface ChatState {
  items: Item[]
  running: boolean
  /** Короткая строка хода: «думает…», «готовит terminal», статус агента. */
  status: string | null
  pending: PendingInput[]
  questions: Question[]
  title: string | null
  /** Использование контекста: токены и предел. */
  usage: { contextTokens: number; contextLength: number | null } | null
  /** Модель, провайдер и уровень рассуждений сессии. */
  model: string | null
  provider: string | null
  reasoning: string | null
}

export const emptyChat = (): ChatState => ({
  items: [],
  running: false,
  status: null,
  pending: [],
  questions: [],
  title: null,
  usage: null,
  model: null,
  provider: null,
  reasoning: null,
})

let counter = 0
/** Местный id сообщения, пока у агента своего нет. */
export const localId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`

/** Итог хода против накопленного потока: дописать недостающий хвост, а не заменить текст. */
export function reconcileFinal(streamed: string, final: string): string {
  if (!streamed) return final
  // Итог длиннее потока: дописать хвост; иначе поток истина (итог бывает только последним
  // куском, а текст до вызова инструмента уже показан).
  return final.startsWith(streamed) ? final : streamed
}

/** Текст ответов текущего хода (после последнего сообщения пользователя). */
export function turnText(items: Item[]): string {
  const parts: string[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "user" || it.kind === "machine") break
    if (it.kind === "assistant") parts.unshift(it.text)
  }
  return parts.join("")
}

export const replaceItem = (items: Item[], index: number, item: Item) => {
  const next = items.slice()
  next[index] = item
  return next
}

/** Последний ответ хода `admissionId`, ещё идущий. */
export function openAssistant(items: Item[], admissionId?: string): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "assistant" && it.streaming && (!admissionId || !it.admissionId || it.admissionId === admissionId)) return i
    if (it.kind === "user" || it.kind === "machine") break
  }
  return -1
}

/** Кусок текста или рассуждений ответа: дописать в идущий ответ хода или начать новый. */
export function appendText<S extends ChatState>(s: S, admissionId: string | undefined, text: string, field: "text" | "reasoning"): S {
  const i = openAssistant(s.items, admissionId)
  if (i >= 0) {
    const a = s.items[i] as AssistantItem
    return { ...s, items: replaceItem(s.items, i, { ...a, [field]: (a[field] ?? "") + text }) }
  }
  const item: AssistantItem = { kind: "assistant", id: localId("a"), text: "", streaming: true, admissionId }
  item[field] = text
  return { ...s, items: [...s.items, item] }
}

// ---------- ответ на clarify ----------

/** Метка рекомендуемого варианта, которую ставит агент (у Hermes `mark_recommended`). */
export const RECOMMENDED = "(Recommended)"

/** Вариант без метки «(Recommended)»: так его ждёт агент в ответе. */
export const bareChoice = (choice: string) => (choice.endsWith(RECOMMENDED) ? choice.slice(0, -RECOMMENDED.length).trim() : choice)

/** Что выбрал пользователь в вопросе: отмеченные варианты и свой текст («Другое»). */
export interface ClarifyStage {
  choices: string[]
  draft: string
}

export const EMPTY_STAGE: ClarifyStage = { choices: [], draft: "" }

/** Щелчок по варианту: один выбор: заменить (и стереть свой текст), несколько: переключить. */
export function toggleChoice(q: ClarifyItem, stage: ClarifyStage, choice: string): ClarifyStage {
  if (!q.multi) return { choices: stage.choices[0] === choice ? [] : [choice], draft: "" }
  const choices = stage.choices.includes(choice) ? stage.choices.filter((c) => c !== choice) : [...stage.choices, choice]
  return { choices, draft: stage.draft }
}

/** Свой текст: при одном выборе снимает отмеченный вариант. */
export const setDraft = (q: ClarifyItem, stage: ClarifyStage, draft: string): ClarifyStage => ({ choices: q.multi ? stage.choices : [], draft })

/**
 * Ответ на вопрос как его ждёт агент (формат Hermes): один выбор: строка (вариант без метки или свой текст),
 * несколько: JSON-список строк (свой текст ещё одним пунктом); ничего: `null` (пропущен).
 */
export function stagedAnswer(q: ClarifyItem, stage: ClarifyStage | undefined): string | null {
  const draft = stage?.draft.trim() ?? ""
  const picked = (stage?.choices ?? []).map(bareChoice)
  if (q.multi) {
    const all = [...picked, ...(draft ? [draft] : [])]
    return all.length ? JSON.stringify(all) : null
  }
  return picked[0] ?? (draft || null)
}

/** Ответы всего пакета: `qid` → ответ или `null`. */
export function clarifyAnswers(questions: ClarifyItem[], staged: Record<string, ClarifyStage>): Record<string, string | null> {
  return Object.fromEntries(questions.map((q, i) => [q.qid || String(i), stagedAnswer(q, staged[q.qid || String(i)])]))
}

/** Убрать вопрос по ключу карточки. */
export function dropQuestion<S extends ChatState>(s: S, key: string): S {
  const questions = s.questions.filter((q) => q.key !== key)
  return questions.length === s.questions.length ? s : { ...s, questions }
}

/** Сообщение пользователя до ответа агента (оптимистично): файлы именами, картинки путём или `data:`. */
export function addUserInput<S extends ChatState>(s: S, text: string, inputId: string, attachments?: string[], images?: string[]): S {
  const item: UserItem = { kind: "user", id: localId("u"), text, inputId, time: Date.now() / 1000 }
  if (attachments?.length) item.attachments = attachments
  if (images?.length) item.images = images
  return { ...s, items: [...s.items, item] }
}

// ---------- ввод: автодополнение и вложения ----------

/** Вложение сообщения: картинка или файл, путём (выбран пользователем) или байтами (из буфера). */
export interface Attachment {
  id: string
  kind: "image" | "file"
  name: string
  path?: string
  base64?: string
}

/** Вариант автодополнения: что подставить, что показать, пояснение. */
export interface CompletionItem {
  text: string
  display: string
  meta: string
}

/** Что дополнять у курсора: команда (`/…` в начале) или путь (слово у курсора). */
export interface CompletionToken {
  kind: "slash" | "path"
  /** Текст для агента: для команды всё до курсора, для пути слово. */
  query: string
  /** Начало заменяемого слова. */
  start: number
  end: number
}

export function completionToken(text: string, caret: number): CompletionToken | null {
  const before = text.slice(0, caret)
  // Команда: текст начинается с «/», курсор ещё в первой строке.
  if (before.startsWith("/") && !before.includes("\n")) return { kind: "slash", query: before, start: 0, end: caret }
  const m = /(^|\s)(\S+)$/.exec(before)
  if (!m) return null
  const word = m[2]
  // Путь: «@…» (файл, папка, diff), «./», «../», «~/» или «/» внутри слова.
  if (!/^(@|\.{1,2}\/|~\/)/.test(word) && !(word.includes("/") && word.length > 1)) return null
  const start = caret - word.length
  const after = /^\S*/.exec(text.slice(caret))?.[0].length ?? 0
  return { kind: "path", query: word, start, end: caret + after }
}

/**
 * Поиск документа библиотеки (markdown-library) по слову `@…`: `@TODO` → `TODO`. Слово с `:`
 * (`@file:`, `@diff`…) и голое `@` остаются за агентом.
 */
export function libraryQuery(token: CompletionToken): string | null {
  if (token.kind !== "path" || !token.query.startsWith("@") || token.query.includes(":")) return null
  const q = token.query.slice(1)
  return q ? q : null
}

/** Найденный документ библиотеки вариантом дополнения: подставляется абсолютный путь. */
export function libraryCompletion(file: { path: string; name: string; folder: string; rel: string }, label: string): { text: string; display: string; meta: string } {
  const dir = file.rel.includes("/") ? file.rel.slice(0, file.rel.lastIndexOf("/")) : ""
  return { text: file.path, display: file.name, meta: `${label} · ${dir ? `${file.folder}/${dir}` : file.folder}` }
}

/**
 * Подставить вариант: команда: с позиции `replaceFrom` от агента (после «/»), путь: вместо слова.
 * Возвращает новый текст и место курсора. Папка (`…/`) и `@file:` не закрываются пробелом: можно идти дальше.
 */
export function applyCompletion(text: string, token: CompletionToken, insert: string, replaceFrom?: number | null): { text: string; caret: number } {
  const from = token.kind === "slash" ? (replaceFrom ?? 1) : token.start
  const tail = text.slice(token.end)
  const open = insert.endsWith("/") || insert.endsWith(":")
  const sep = open || tail.startsWith(" ") ? "" : " "
  const head = text.slice(0, from) + insert + sep
  return { text: head + tail, caret: head.length }
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i
export const isImageName = (name: string) => IMAGE_EXT.test(name)

/** Имя картинки из буфера: `pasted-20261126084556.png`; `index` > 0: `pasted-…-1.png` (несколько сразу). */
export function pastedImageName(now: Date, ext = "png", index = 0): string {
  const p = (n: number) => String(n).padStart(2, "0")
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return `pasted-${stamp}${index ? `-${index}` : ""}.${ext}`
}

/** Текст хода: ссылки на файлы (`@file:…`) над сообщением; только картинки без текста: вопрос по умолчанию. */
export function promptText(text: string, refs: string[], images: number, defaultImagePrompt: string): string {
  const body = [refs.join("\n"), text.trim()].filter(Boolean).join("\n\n")
  return body || (images > 0 ? defaultImagePrompt : "")
}

/** История агента впереди текущих сообщений (подгрузка старых), без повторов. */
export function prependHistory<S extends ChatState>(s: S, older: Item[]): S {
  const have = new Set(s.items.map((it) => it.id))
  const fresh = older.filter((it) => !have.has(it.id))
  return fresh.length ? { ...s, items: [...fresh, ...s.items] } : s
}

// ---------- выбор модели ----------

/** Части строки для подсветки совпадения: `[до, совпадение, после]` или `[строка]`. */
export function highlight(text: string, query: string): string[] {
  const q = query.trim().toLowerCase()
  const i = q ? text.toLowerCase().indexOf(q) : -1
  return i < 0 ? [text] : [text.slice(0, i), text.slice(i, i + q.length), text.slice(i + q.length)]
}

// ---------- вид ----------

/** Кусок ответа агента: Markdown или HTML-превью `::preview{file="…" height="…"}`. */
export type AnswerPart = { kind: "markdown"; text: string } | { kind: "preview"; file: string; height: number | null } | { kind: "media"; path: string }

/**
 * Разбить ответ на Markdown и превью: директива отдельной строкой и вне блока кода
 * (внутри ``` она пример, а не превью). Без директив один кусок.
 */
export function splitPreviews(text: string): AnswerPart[] {
  if (!text.includes("::preview") && !text.includes("MEDIA:")) return [{ kind: "markdown", text }]
  const parts: AnswerPart[] = []
  let buf: string[] = []
  let fence: string | null = null
  const flush = () => {
    const md = buf.join("\n")
    if (md.trim()) parts.push({ kind: "markdown", text: md })
    buf = []
  }
  for (const line of text.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (f) {
      if (!fence) fence = f
      else if (f[0] === fence[0] && f.length >= fence.length && !line.trim().slice(f.length).trim()) fence = null
    }
    // Файл агента строкой (`MEDIA:/путь`) карточкой, как превью.
    const media = fence ? null : lineMedia(line)
    if (media) {
      flush()
      parts.push({ kind: "media", path: media })
      continue
    }
    const m = fence ? null : /^\s*::preview\{([^}]*)\}\s*$/.exec(line)
    const file = m && /(?:^|\s)file\s*=\s*"([^"]+)"/.exec(m[1])?.[1]
    if (!m || !file) {
      buf.push(line)
      continue
    }
    flush()
    const h = Number(/(?:^|\s)height\s*=\s*"?(\d+)"?/.exec(m[1])?.[1])
    parts.push({ kind: "preview", file, height: Number.isInteger(h) && h > 0 ? h : null })
  }
  flush()
  return parts
}

/**
 * Файл, который агент открыл в панели предпросмотра Hermes desktop (`desktop_preview`,
 * `action: "open"`): путь на диске (`/…`, `~/…`, `file://…`), иначе `null`. В nakama такой
 * панели нет: лента показывает файл карточкой, щелчок открывает его рядом с чатом. Живое событие
 * приходит с именем `desktop_preview`, история (`session.transcript`): обёрткой отложенных
 * инструментов `tool_call` с `args.calls[] = {name, arguments}`.
 */
export function previewToolFile(it: ToolItem): string | null {
  if (it.state === "error" || (it.name !== "desktop_preview" && it.name !== "tool_call")) return null
  const args = parseArgs(it.args)
  if (it.name === "desktop_preview") return previewOpenPath(args)
  const calls = (args as { calls?: unknown } | null)?.calls
  if (!Array.isArray(calls)) return null
  for (const c of calls) {
    const { name, arguments: inner } = (c ?? {}) as { name?: unknown; arguments?: unknown }
    const path = name === "desktop_preview" ? previewOpenPath(parseArgs(inner)) : null
    if (path) return path
  }
  return null
}

function parseArgs(args: unknown): unknown {
  if (typeof args !== "string") return args
  try {
    return JSON.parse(args)
  } catch {
    return null
  }
}

function previewOpenPath(args: unknown): string | null {
  if (!args || typeof args !== "object") return null
  const { action, url } = args as { action?: unknown; url?: unknown }
  if (action !== "open" || typeof url !== "string") return null
  let path = url.trim()
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(path).pathname)
    } catch {
      return null
    }
  }
  return /^(?:\/|~\/)[^\n]*[^/]$/.test(path) ? path : null
}

/**
 * Карточки файлов `desktop_preview` в ленте: id вызова → путь. Один файл в ходе (до сообщения
 * пользователя или служебного) показывается одной карточкой, у последнего открытия: агент часто
 * открывает макет заново после правки. Файл, отданный в том же ходе ответом с `MEDIA:`, карточки
 * у вызова не получает: он уже виден в ответе.
 */
export function previewCards(items: readonly Item[]): Map<string, string> {
  const out = new Map<string, string>()
  const later = new Set<string>()
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.kind === "user" || it.kind === "machine") later.clear()
    else if (it.kind === "assistant") for (const path of mediaPaths(it.text)) later.add(path)
    else if (it.kind === "tool") {
      const path = previewToolFile(it)
      if (!path || later.has(path)) continue
      later.add(path)
      out.set(it.id, path)
    }
  }
  return out
}

/**
 * Что рисовать в ленте: без скрытых вызовов инструментов и без пустых сообщений ассистента
 * (ход, который только вызывал инструмент, приходит без текста, иначе от него остаётся пустой отступ).
 */
export function visibleItems(
  items: Item[],
  view: { tools: boolean; reasoning: boolean; /** Карточки файлов `desktop_preview` (`previewCards`): видны и при скрытых инструментах. */ previews?: ReadonlyMap<string, string> },
): Item[] {
  return items.filter((it) => {
    if (it.kind === "tool") return view.tools || !!view.previews?.has(it.id)
    if (it.kind === "assistant") return !!it.text.trim() || !!it.images?.length || !!it.outcome || !!it.error || (view.reasoning && !!it.reasoning?.trim())
    return true
  })
}

/**
 * Промежуточные реплики ходов при скрытых инструментах: ответы с текстом, кроме последнего в
 * ходе (итог хода, у него кнопки), без картинок, исхода и ошибки (и без рассуждений, когда они
 * показаны). Без инструментов в ленте они остаются репликами «делаю то-то:» без того, к чему
 * относятся: лента сворачивает их в строку «Ход работы» (`foldSteps`). Пока ход идёт, последняя
 * реплика видна сообщением и уходит в свёртку, когда приходит следующая.
 */
export function interimSteps(items: readonly Item[], view: { tools: boolean; reasoning: boolean }): Set<string> {
  const out = new Set<string>()
  if (view.tools) return out
  let turn: AssistantItem[] = []
  const flush = () => {
    for (const it of turn.slice(0, -1)) {
      if (it.images?.length || it.outcome || it.error || (view.reasoning && it.reasoning?.trim())) continue
      out.add(it.id)
    }
    turn = []
  }
  for (const it of items) {
    // Служебное уведомление (конец фонового процесса, ответ cron) агент получает как новое
    // сообщение: ответ до него это итог своего хода, а не промежуточная реплика.
    if (it.kind === "user" || it.kind === "machine") flush()
    else if (it.kind === "assistant" && it.text.trim()) turn.push(it)
  }
  flush()
  return out
}

/**
 * Ход работы на телефоне (`foldSteps`): в каждом ходе все вызовы инструментов и промежуточные
 * реплики, кроме итогового ответа хода (последняя реплика с текстом), картинок, исхода и ошибки.
 * Так «Ход работы» раскрывается списком инструментов, а итог хода виден сообщением.
 */
export function turnWork(items: readonly Item[]): Set<string> {
  const out = new Set<string>()
  let turn: (AssistantItem | ToolItem)[] = []
  const flush = () => {
    const final = [...turn].reverse().find((it) => it.kind === "assistant")
    for (const it of turn) {
      if (it === final) continue
      if (it.kind === "assistant" && (it.images?.length || it.outcome || it.error)) continue
      out.add(it.id)
    }
    turn = []
  }
  for (const it of items) {
    if (it.kind === "user" || it.kind === "machine") flush()
    else if (it.kind === "tool" || (it.kind === "assistant" && it.text.trim())) turn.push(it)
  }
  flush()
  return out
}
