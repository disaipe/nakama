/**
 * Модель чата одной сессии: кадры gateway → то, что показывает страница. Чистые функции без
 * React и `ctx` (модульные тесты: `tests/model.test.ts`). Состояние не меняется на месте:
 * каждая функция возвращает новое (или то же, если ничего не изменилось).
 */
import type { HermesEvent, HermesRequest } from "@nakama/plugin-api"

import { lineMedia } from "./media.ts"
import { isMachineText, parseMachine, type MachineEntry } from "./notices.ts"
import { userDisplayText } from "./slash.ts"

export interface UserItem {
  kind: "user"
  id: string
  text: string
  time?: number
  /** Ключ отправки (`input_id`) и допуск gateway (`admission_id`) для сверки с событиями. */
  inputId?: string
  admissionId?: string
  /** Ждёт своей очереди за текущим ходом. */
  queued?: boolean
  /** Отправка не удалась (текст ошибки). */
  failed?: string
  /** Имена вложенных файлов и картинок. */
  attachments?: string[]
  /** Картинки сообщения: путь на диске (папка Hermes, выбранный файл) или `data:`-адрес. */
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
  state: "running" | "done" | "error"
}

export interface NoticeItem {
  kind: "notice"
  id: string
  text: string
  tone: "info" | "error"
}

/** Служебное уведомление Hermes из истории (конец процесса, итог субагентов, ответ cron), не ход человека. */
export interface MachineItem {
  kind: "machine"
  id: string
  time?: number
  entries: MachineEntry[]
}

export type Item = UserItem | AssistantItem | ToolItem | NoticeItem | MachineItem

/** Один вопрос clarify: `qid`: ключ ответа (у канонического вопроса с `prompt_id` пусто). */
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
  /** approval: доступные ответы (`once`, `session`, `always`, `deny`). */
  choices: string[]
  /** Как отвечать: запрос gateway (`ctx.hermes.respond`) и/или канонический (`approval.respond`). */
  rpcId?: string | number
  promptId?: string
  generation?: number
  /** clarify: вопросы пакета (один или несколько), у каждого свои варианты. */
  questions: ClarifyItem[]
}

export interface PendingInput {
  admissionId: string
  inputId?: string
  text: string
  status: string
}

export interface ChatState {
  items: Item[]
  running: boolean
  /** Короткая строка хода: «думает…», «готовит terminal», статус gateway. */
  status: string | null
  pending: PendingInput[]
  questions: Question[]
  title: string | null
  /** Использование контекста: токены и предел. */
  usage: { contextTokens: number; contextLength: number | null } | null
  /** Модель, провайдер и уровень рассуждений сессии (`session.info`). */
  model: string | null
  provider: string | null
  reasoning: string | null
  /** Допуски, ход которых уже начался (`message.start` бывает раньше ответа на `prompt.submit`). */
  started: string[]
  /** Последнее учтённое событие (повтор после переподключения пропускается). */
  lastSeq: number
  replayEpoch: string | null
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
  started: [],
  lastSeq: 0,
  replayEpoch: null,
})

let counter = 0
const localId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v))
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/**
 * Картинки в тексте сообщения пользователя: Hermes сохраняет вложение строкой
 * `[Image attached at: <путь>]` (или `[Image attached: <адрес>]`) и пометкой `[screenshot]`.
 * Только целые строки: упоминание маркера внутри фразы остаётся текстом.
 */
export function splitImageMarkers(text: string): { text: string; images: string[] } {
  if (!text.includes("[")) return { text, images: [] }
  const images: string[] = []
  const kept: string[] = []
  for (const line of text.split("\n")) {
    const m = /^\s*\[Image attached(?: at)?: (.+?)\]\s*$/.exec(line)
    if (m) images.push(m[1].trim())
    else if (!/^\s*\[(?:screenshot|image|attachment)\]\s*$/i.test(line)) kept.push(line)
  }
  if (!images.length) return { text, images }
  return { text: kept.join("\n").trim(), images }
}

/** Строки `session.transcript` → сообщения (инструменты без результата: его нет в истории). */
export function fromTranscript(rows: unknown[]): Item[] {
  const out: Item[] = []
  for (const raw of rows) {
    const row = obj(raw)
    if (row.row_kind && row.row_kind !== "message") {
      if (row.row_kind === "compaction") out.push({ kind: "notice", id: `r${str(row.row_id) || localId("c")}`, text: "compaction", tone: "info" })
      continue
    }
    const id = row.row_id != null ? `r${str(row.row_id)}` : localId("r")
    const time = num(row.timestamp)
    if (row.role === "user" && isMachineText(str(row.text), row.display_kind)) {
      out.push({ kind: "machine", id, time, entries: parseMachine(str(row.text)) })
    } else if (row.role === "user") {
      const meta = obj(row.display_metadata)
      const { text, images } = splitImageMarkers(str(row.text))
      const item: UserItem = { kind: "user", id, text: userDisplayText(text), time, inputId: str(meta.submission_id) || undefined }
      if (images.length) item.images = images
      out.push(item)
    } else if (row.role === "assistant") {
      const text = str(row.text)
      const reasoning = str(row.reasoning) || undefined
      if (text || reasoning) out.push({ kind: "assistant", id, text, reasoning, streaming: false, time })
    } else if (row.role === "tool") {
      out.push({
        kind: "tool",
        id: str(row.tool_call_id) || id,
        name: str(row.name) || "tool",
        context: str(row.context),
        args: row.args,
        state: "done",
      })
    }
  }
  return out
}

/** Итог хода против накопленного потока: дописать недостающий хвост, а не заменить текст. */
export function reconcileFinal(streamed: string, final: string): string {
  if (!streamed) return final
  // Итог длиннее потока: дописать хвост; иначе поток истина (итог бывает только последним
  // куском, а текст до вызова инструмента уже показан).
  return final.startsWith(streamed) ? final : streamed
}

/** Текст ответов текущего хода (после последнего сообщения пользователя). */
function turnText(items: Item[]): string {
  const parts: string[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "user" || it.kind === "machine") break
    if (it.kind === "assistant") parts.unshift(it.text)
  }
  return parts.join("")
}

const replaceItem = (items: Item[], index: number, item: Item) => {
  const next = items.slice()
  next[index] = item
  return next
}

/** Последний ответ хода `admissionId`, ещё идущий. */
function openAssistant(items: Item[], admissionId?: string): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "assistant" && it.streaming && (!admissionId || !it.admissionId || it.admissionId === admissionId)) return i
    if (it.kind === "user" || it.kind === "machine") break
  }
  return -1
}

function appendText(s: ChatState, admissionId: string | undefined, text: string, field: "text" | "reasoning"): ChatState {
  const i = openAssistant(s.items, admissionId)
  if (i >= 0) {
    const a = s.items[i] as AssistantItem
    return { ...s, items: replaceItem(s.items, i, { ...a, [field]: (a[field] ?? "") + text }) }
  }
  const item: AssistantItem = { kind: "assistant", id: localId("a"), text: "", streaming: true, admissionId }
  item[field] = text
  return { ...s, items: [...s.items, item] }
}

function pendingFrom(info: Record<string, unknown>): PendingInput[] | null {
  if (!Array.isArray(info.pending)) return null
  return info.pending.map((raw) => {
    const p = obj(raw)
    return { admissionId: str(p.admission_id), inputId: str(p.input_id) || undefined, text: str(p.text), status: str(p.status) }
  })
}

/** Ход начался: сообщение пользователя этого хода больше не «в очереди» (или появляется, если его прислал другой клиент). */
function startTurn(s: ChatState, admissionId: string | undefined): ChatState {
  if (!admissionId) return { ...s, running: true }
  s = { ...s, started: [...s.started.slice(-31), admissionId] }
  const pending = s.pending.find((p) => p.admissionId === admissionId)
  const idx = s.items.findIndex(
    (it) => it.kind === "user" && (it.admissionId === admissionId || (!!pending?.inputId && it.inputId === pending.inputId)),
  )
  let items = s.items
  if (idx >= 0) {
    const u = items[idx] as UserItem
    if (u.queued) items = replaceItem(items, idx, { ...u, queued: false, admissionId })
  } else if (pending?.text && isMachineText(pending.text)) {
    // Уведомление gateway (конец процесса, субагенты, cron) приходит в очереди без `display_kind`.
    items = [...items, { kind: "machine", id: localId("m"), time: Date.now() / 1000, entries: parseMachine(pending.text) }]
  } else if (pending?.text) {
    const { text, images } = splitImageMarkers(pending.text)
    const item: UserItem = { kind: "user", id: localId("u"), text: userDisplayText(text), time: Date.now() / 1000, inputId: pending.inputId, admissionId }
    if (images.length) item.images = images
    items = [...items, item]
  }
  return { ...s, items, running: true, status: null }
}

/** Применить событие gateway. Повтор уже учтённого (`seq`): без изменений. */
export function applyEvent(state: ChatState, ev: HermesEvent): ChatState {
  let s = state
  if (typeof ev.seq === "number") {
    if (ev.replay_epoch && ev.replay_epoch === s.replayEpoch && ev.seq <= s.lastSeq) return s
    s = { ...s, lastSeq: ev.seq, replayEpoch: ev.replay_epoch ?? s.replayEpoch }
  }
  const p = obj(ev.payload)
  const aid = ev.admission_id
  switch (ev.type) {
    case "message.start":
      return startTurn(s, aid)
    case "message.delta": {
      const text = p.text
      if (typeof text !== "string" || !text) return s
      return appendText({ ...s, status: null }, aid, text, "text")
    }
    case "reasoning.delta": {
      const text = str(p.text)
      return text ? appendText(s, aid, text, "reasoning") : s
    }
    case "message.interim": {
      const text = str(p.text)
      if (p.already_streamed || !text.trim()) return s
      return appendText(s, aid, text + "\n\n", "text")
    }
    case "message.complete": {
      const final = str(p.content) || str(p.text)
      // Остановка: gateway шлёт outcome "cancelled" и status "interrupted", показываем «остановлено».
      const outcome = str(p.status) === "interrupted" ? "interrupted" : str(p.outcome) || str(p.status)
      const error = str(p.error) || str(p.failure_reason) || undefined
      const unusual = !!outcome && outcome !== "completed" && outcome !== "complete"
      const i = openAssistant(s.items, aid)
      let items = s.items
      const done = (a: AssistantItem): AssistantItem => ({
        ...a,
        text: reconcileFinal(a.text, final),
        reasoning: a.reasoning || str(p.reasoning) || undefined,
        streaming: false,
        time: a.time ?? Date.now() / 1000,
        outcome: unusual ? outcome : undefined,
        error,
      })
      if (i >= 0) items = replaceItem(items, i, done(items[i] as AssistantItem))
      // Ход без текста, но остановленный или упавший: отметка всё равно нужна.
      else if (error || unusual || (final && !turnText(items).includes(final.trim()))) {
        items = [...items, done({ kind: "assistant", id: localId("a"), text: "", streaming: true, admissionId: aid })]
      }
      // Инструменты хода, не дождавшиеся завершения (прерывание), не «выполняются».
      items = items.map((it) => (it.kind === "tool" && it.state === "running" ? { ...it, state: "error" as const } : it))
      return { ...s, items, status: null }
    }
    case "thinking.delta": {
      const text = str(p.text).trim()
      return text ? { ...s, status: text } : s
    }
    case "status.update": {
      const text = str(p.text).trim()
      return { ...s, status: text || null }
    }
    case "tool.generating":
      return { ...s, status: `→ ${str(p.name)}` }
    case "tool.start": {
      const id = str(p.tool_id) || str(p.tool_call_id) || localId("t")
      if (s.items.some((it) => it.kind === "tool" && it.id === id)) return s
      const tool: ToolItem = { kind: "tool", id, name: str(p.name) || str(p.tool_name), context: str(p.context), args: p.args, state: "running" }
      // Ответ до инструмента: отдельный кусок: следующий текст пойдёт в новый блок.
      const items = s.items.map((it) => (it.kind === "assistant" && it.streaming ? { ...it, streaming: false } : it))
      return { ...s, items: [...items, tool], status: null }
    }
    case "tool.complete": {
      const id = str(p.tool_id) || str(p.tool_call_id)
      const i = s.items.findIndex((it) => it.kind === "tool" && it.id === id)
      const prev = i >= 0 ? (s.items[i] as ToolItem) : null
      const tool: ToolItem = {
        kind: "tool",
        id: id || localId("t"),
        name: prev?.name || str(p.name),
        context: prev?.context || str(p.context),
        args: prev?.args ?? p.args,
        result: typeof p.result === "string" ? p.result : p.result == null ? undefined : JSON.stringify(p.result),
        summary: str(p.summary) || undefined,
        durationS: num(p.duration_s),
        diff: str(p.inline_diff) || undefined,
        state: p.is_error ? "error" : "done",
      }
      return { ...s, items: i >= 0 ? replaceItem(s.items, i, tool) : [...s.items, tool] }
    }
    case "session.info": {
      const pending = pendingFrom(p)
      let next: ChatState = s
      if (pending) next = { ...next, pending }
      if (typeof p.running === "boolean") next = { ...next, running: p.running, status: p.running ? next.status : null }
      if (typeof p.title === "string" && p.title) next = { ...next, title: p.title }
      next = withRoute(next, p)
      if (next.running === false && pending?.length === 0) {
        // Ход закончился: ничего не ждёт в очереди.
        next = { ...next, items: next.items.map((it) => (it.kind === "user" && it.queued ? { ...it, queued: false } : it)) }
      }
      return next
    }
    case "session.title": {
      const title = str(p.title)
      return title ? { ...s, title } : s
    }
    case "session.usage": {
      const tokens = num(p.context_tokens)
      if (tokens == null) return s
      return { ...s, usage: { contextTokens: tokens, contextLength: num(p.context_length) ?? null } }
    }
    case "error": {
      const text = str(p.message) || str(p.error) || "error"
      return { ...s, items: [...s.items, { kind: "notice", id: localId("e"), text, tone: "error" }] }
    }
    case "approval.request":
    case "clarify.request":
      return addPrompt(s, { ...p, kind: p.kind ?? (ev.type === "approval.request" ? "approval" : "clarify") })
    case "approval.settled":
    case "clarify.settled":
      return dropQuestion(s, str(p.prompt_id))
    case "approval.cancelled": {
      const ids = Array.isArray(p.request_ids) ? p.request_ids.map(str) : []
      return ids.length ? { ...s, questions: s.questions.filter((q) => !ids.includes(q.key)) } : { ...s, questions: s.questions.filter((q) => q.kind !== "approval") }
    }
    case "request.cancel":
      return { ...s, questions: s.questions.filter((q) => String(q.rpcId) !== str(p.id)) }
    default:
      return s
  }
}

const APPROVAL_CHOICES = ["once", "session", "always", "deny"]

/** Метка, которую Hermes ставит вместо команды, когда подтверждение запросил плагин или shell-hook: `<terminal> (plugin approval rule)`. */
const SYNTHETIC_COMMAND = /^<[^>]+> \(/

/**
 * Поля карточки подтверждения. Когда подтверждение запросил плагин, в `command` только
 * метка, а суть запроса в `description`: показываем описание блоком команды.
 */
export function approvalFields(command: string, description: string): { command: string; description: string } {
  const c = command.trim()
  if (c && !SYNTHETIC_COMMAND.test(c)) return { command, description }
  return { command: description.trim() || c, description: "" }
}

function mergeQuestion(s: ChatState, q: Question): ChatState {
  const i = s.questions.findIndex((x) => x.key === q.key)
  if (i < 0) return { ...s, questions: [...s.questions, q] }
  const prev = s.questions[i]
  const merged: Question = {
    ...prev,
    rpcId: prev.rpcId ?? q.rpcId,
    promptId: prev.promptId ?? q.promptId,
    generation: prev.generation ?? q.generation,
  }
  const questions = s.questions.slice()
  questions[i] = merged
  return { ...s, questions }
}

const clarifyItems = (raw: unknown): ClarifyItem[] =>
  (Array.isArray(raw) ? raw : []).flatMap((r) => {
    const q = obj(r)
    const question = str(q.question)
    if (!question) return []
    const choices = Array.isArray(q.choices) ? q.choices.map(str).filter((c) => c.trim()) : []
    return [{ qid: str(q.qid), question, choices, multi: !!q.multi_select && choices.length > 0 }]
  })

/** Вопрос из снимка `session.resume` (`prompts`) или события `*.request` (канонический ответ). */
export function addPrompt(s: ChatState, raw: Record<string, unknown>): ChatState {
  const kind = raw.kind === "clarify" ? "clarify" : raw.kind === "approval" ? "approval" : null
  const promptId = str(raw.prompt_id)
  if (!kind || !promptId) return s
  const choices = Array.isArray(raw.choices) ? raw.choices.map(str) : []
  const questions = kind === "clarify" ? clarifyItems(Array.isArray(raw.questions) ? raw.questions : [raw]) : []
  return mergeQuestion(s, {
    key: str(raw.request_id) || promptId,
    kind,
    ...(kind === "approval" ? approvalFields(str(raw.command), str(raw.description)) : { command: str(raw.command), description: str(raw.description) }),
    choices: kind === "approval" ? (choices.length ? choices : APPROVAL_CHOICES) : [],
    promptId,
    generation: num(raw.execution_generation),
    questions,
  })
}

/** Вопрос, пришедший запросом gateway (`ctx.hermes.onRequest`). */
export function addRequest(s: ChatState, req: HermesRequest): ChatState {
  const p = req.params
  if (req.method === "approval") {
    const choices = Array.isArray(p.choices) ? p.choices.map(str) : []
    const allowed = choices.length
      ? choices
      : APPROVAL_CHOICES.filter((c) => (c !== "session" || p.allow_session !== false) && (c !== "always" || p.allow_permanent !== false))
    return mergeQuestion(s, {
      key: str(p.request_id) || String(req.id),
      kind: "approval",
      ...approvalFields(str(p.command), str(p.description)),
      choices: allowed,
      rpcId: req.id,
      questions: [],
    })
  }
  return mergeQuestion(s, {
    key: String(req.id),
    kind: "clarify",
    command: "",
    description: "",
    choices: [],
    rpcId: req.id,
    questions: clarifyItems(p.questions),
  })
}

// ---------- ответ на clarify ----------

/** Метка рекомендуемого варианта, которую ставит Hermes (`mark_recommended`). */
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
 * Ответ на вопрос как его ждёт Hermes: один выбор: строка (вариант без метки или свой текст),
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

export function dropQuestion(s: ChatState, key: string): ChatState {
  const questions = s.questions.filter((q) => q.key !== key && q.promptId !== key)
  return questions.length === s.questions.length ? s : { ...s, questions }
}

/** Сообщение пользователя до ответа gateway (оптимистично): файлы именами, картинки путём или `data:`. */
export function addUserInput(s: ChatState, text: string, inputId: string, attachments?: string[], images?: string[]): ChatState {
  const item: UserItem = { kind: "user", id: localId("u"), text, inputId, time: Date.now() / 1000 }
  if (attachments?.length) item.attachments = attachments
  if (images?.length) item.images = images
  return { ...s, items: [...s.items, item] }
}

/** Модель, провайдер и уровень рассуждений из `session.info` или снимка; чего нет, не трогать. */
export function withRoute(s: ChatState, info: Record<string, unknown>): ChatState {
  let next = s
  if (typeof info.model === "string" && info.model) next = { ...next, model: info.model }
  if (typeof info.provider === "string" && info.provider) next = { ...next, provider: info.provider }
  if (typeof info.reasoning_effort === "string") next = { ...next, reasoning: info.reasoning_effort || null }
  return next
}

// ---------- ввод: автодополнение и вложения ----------

/** Что дополнять у курсора: команда (`/…` в начале) или путь (слово у курсора). */
export interface CompletionToken {
  kind: "slash" | "path"
  /** Текст для gateway: для команды всё до курсора, для пути слово. */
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
 * (`@file:`, `@diff`…) и голое `@` остаются за Hermes.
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
 * Подставить вариант: команда: с позиции `replaceFrom` gateway (после «/»), путь: вместо слова.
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

/** Ответ на `prompt.submit`: допуск и «в очереди», или ошибка отправки. */
export function settleInput(s: ChatState, inputId: string, result: { admissionId?: string; queued?: boolean; error?: string }): ChatState {
  const i = s.items.findIndex((it) => it.kind === "user" && it.inputId === inputId)
  if (i < 0) return s
  const u = s.items[i] as UserItem
  const aid = result.admissionId
  const started = !!aid && s.started.includes(aid)
  const items = replaceItem(s.items, i, {
    ...u,
    admissionId: aid ?? u.admissionId,
    queued: result.error ? false : !!result.queued && s.running && !started,
    failed: result.error,
  })
  // Ход начался раньше ответа: сообщение уже добавлено из очереди gateway: оставить одно.
  return { ...s, items: aid ? items.filter((it, k) => k === i || !(it.kind === "user" && it.admissionId === aid)) : items }
}

/** История из `session.transcript` впереди текущих сообщений (подгрузка старых), без повторов. */
export function prependHistory(s: ChatState, older: Item[]): ChatState {
  const have = new Set(s.items.map((it) => it.id))
  const fresh = older.filter((it) => !have.has(it.id))
  return fresh.length ? { ...s, items: [...fresh, ...s.items] } : s
}

/** Снимок `session.resume` поверх истории: идёт ли ход, очередь, открытые вопросы, точка повтора. */
export function applySnapshot(s: ChatState, snap: Record<string, unknown>): ChatState {
  let next: ChatState = {
    ...s,
    running: snap.running === true,
    lastSeq: num(snap.last_sequence) ?? s.lastSeq,
    replayEpoch: typeof snap.replay_epoch === "string" ? snap.replay_epoch : s.replayEpoch,
  }
  const info = obj(snap.info)
  if (typeof info.title === "string" && info.title) next = { ...next, title: info.title }
  next = withRoute(next, info)
  // Заполнение контекста из снимка (`info.usage`, вид строки состояния TUI): без него индикатор
  // пустой до первого вызова модели после открытия, переподключения или `/compress`.
  const usage = obj(info.usage)
  const used = num(usage.context_used)
  if (used != null) next = { ...next, usage: { contextTokens: used, contextLength: num(usage.context_max) ?? null } }
  const pending = pendingFrom(snap)
  if (pending) next = { ...next, pending }
  for (const raw of Array.isArray(snap.prompts) ? snap.prompts : []) next = addPrompt(next, obj(raw))
  return next
}

// ---------- выбор модели ----------

export interface ModelGroup {
  slug: string
  name: string
  current: boolean
  /** Найденные модели и сколько всего у провайдера. */
  models: string[]
  total: number
}

/**
 * Модели по провайдерам для окна выбора: подстрока в имени модели или провайдера (без учёта
 * регистра; совпало имя провайдера: все его модели). Текущий провайдер первым, затем как пришли;
 * пустые группы при поиске скрыты.
 */
export function filterModels(providers: { slug: string; name: string; models: string[]; current: boolean }[], query: string, currentProvider: string | null): ModelGroup[] {
  const q = query.trim().toLowerCase()
  const groups = providers.map((p) => {
    const byProvider = !!q && (p.name.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q))
    const models = !q || byProvider ? p.models : p.models.filter((m) => m.toLowerCase().includes(q))
    return { slug: p.slug, name: p.name, current: currentProvider ? p.slug === currentProvider : p.current, models, total: p.models.length }
  })
  const ordered = [...groups.filter((g) => g.current), ...groups.filter((g) => !g.current)]
  return q ? ordered.filter((g) => g.models.length > 0) : ordered
}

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
 * Что рисовать в ленте: без скрытых вызовов инструментов и без пустых сообщений ассистента
 * (ход, который только вызывал инструмент, приходит без текста, иначе от него остаётся пустой отступ).
 */
export function visibleItems(items: Item[], view: { tools: boolean; reasoning: boolean }): Item[] {
  return items.filter((it) => {
    if (it.kind === "tool") return view.tools
    if (it.kind === "assistant") return !!it.text.trim() || !!it.outcome || !!it.error || (view.reasoning && !!it.reasoning?.trim())
    return true
  })
}
