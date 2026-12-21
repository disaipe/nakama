/**
 * Модель чата сессии Hermes: кадры gateway, история и снимок → общая модель чата
 * (`@nakama/agent-chat/chat-model.ts`). Чистые функции без React и `ctx` (модульные тесты:
 * `tests/model.test.ts`). Состояние не меняется на месте: каждая функция возвращает новое
 * (или то же, если ничего не изменилось).
 */
import type { HermesEvent, HermesRequest } from "@nakama/plugin-api"

import {
  appendText,
  emptyChat as emptyBase,
  localId,
  openAssistant,
  reconcileFinal,
  replaceItem,
  turnText,
  type AssistantItem,
  type ChatState as BaseChatState,
  type ClarifyItem,
  type Item,
  type PendingInput,
  type Question as BaseQuestion,
  type ToolItem,
  type UserItem,
} from "../chat-model.ts"
import { isMachineText, parseMachine } from "./notices.ts"
import { userDisplayText } from "./slash.ts"

/** Вопрос Hermes: как отвечать: запрос gateway (`ctx.hermes.respond`) и/или канонический (`approval.respond`). */
export interface Question extends BaseQuestion {
  rpcId?: string | number
  promptId?: string
  generation?: number
}

export interface ChatState extends BaseChatState {
  questions: Question[]
  /** Допуски, ход которых уже начался (`message.start` бывает раньше ответа на `prompt.submit`). */
  started: string[]
  /** Последнее учтённое событие (повтор после переподключения пропускается). */
  lastSeq: number
  replayEpoch: string | null
}

export const emptyChat = (): ChatState => ({ ...emptyBase(), started: [], lastSeq: 0, replayEpoch: null })

/** Убрать вопрос: по ключу карточки или по `prompt_id` канонического вопроса. */
export function dropQuestion(s: ChatState, key: string): ChatState {
  const questions = s.questions.filter((q) => q.key !== key && q.promptId !== key)
  return questions.length === s.questions.length ? s : { ...s, questions }
}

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

/** Окно проверки задачи потерянного хода (`detached_hold`): отсчёт по часам окна, не gateway. */
function holdFrom(raw: unknown): PendingInput["hold"] {
  const h = obj(raw)
  const left = num(h.remaining_s)
  if (left == null) return undefined
  const first = num(h.first_detected_at)
  const until = num(h.check_deadline_at)
  const span = first != null && until != null && until > first ? until - first : left
  return { deadline: Date.now() + left * 1000, duration: Math.max(span, left) * 1000 }
}

function pendingFrom(info: Record<string, unknown>): PendingInput[] | null {
  if (!Array.isArray(info.pending)) return null
  return info.pending.map((raw) => {
    const p = obj(raw)
    const row: PendingInput = { admissionId: str(p.admission_id), inputId: str(p.input_id) || undefined, text: str(p.text), status: str(p.status) }
    const generation = num(p.execution_generation)
    if (generation != null) row.generation = generation
    const hold = p.detached_hold ? holdFrom(p.detached_hold) : undefined
    if (hold) row.hold = hold
    return row
  })
}

/**
 * Ходы, потерянные при перезапуске Hermes (`pending` со статусом `unknown`): чем кончились,
 * неизвестно, и пока их не отбросить (`prompt.resolve_unknown`), очередь сессии стоит.
 * С `hold`: задача хода, возможно, ещё идёт, Hermes проверяет её сам, отбросить нельзя.
 */
export function lostTurns(s: { pending: readonly PendingInput[] }): PendingInput[] {
  return s.pending.filter((p) => p.status === "unknown")
}

/**
 * Очередь за потерянным ходом стоит: сообщения из неё видны пузырями «в очереди», в том числе
 * отправленные до перезапуска nakama или другим клиентом (в истории их ещё нет).
 */
function showStuckQueue(s: ChatState): ChatState {
  if (!lostTurns(s).length) return s
  let items = s.items
  for (const p of s.pending) {
    if (p.status !== "queued") continue
    const i = items.findIndex((it) => it.kind === "user" && ((!!p.admissionId && it.admissionId === p.admissionId) || (!!p.inputId && it.inputId === p.inputId)))
    if (i >= 0) {
      const u = items[i] as UserItem
      if (!u.queued) items = replaceItem(items, i, { ...u, queued: true, admissionId: u.admissionId ?? p.admissionId })
    } else if (p.text && !isMachineText(p.text)) {
      const { text, images } = splitImageMarkers(p.text)
      const item: UserItem = { kind: "user", id: localId("u"), text: userDisplayText(text), time: Date.now() / 1000, inputId: p.inputId, admissionId: p.admissionId, queued: true }
      if (images.length) item.images = images
      items = [...items, item]
    }
  }
  return items === s.items ? s : { ...s, items }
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
      return pending ? showStuckQueue(next) : next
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

/** Модель, провайдер и уровень рассуждений из `session.info` или снимка; чего нет, не трогать. */
export function withRoute(s: ChatState, info: Record<string, unknown>): ChatState {
  let next = s
  if (typeof info.model === "string" && info.model) next = { ...next, model: info.model }
  if (typeof info.provider === "string" && info.provider) next = { ...next, provider: info.provider }
  if (typeof info.reasoning_effort === "string") next = { ...next, reasoning: info.reasoning_effort || null }
  return next
}

/** Ответ на `prompt.submit`: допуск и «в очереди», или ошибка отправки. */
export function settleInput(s: ChatState, inputId: string, result: { admissionId?: string; queued?: boolean; error?: string }): ChatState {
  const i = s.items.findIndex((it) => it.kind === "user" && it.inputId === inputId)
  if (i < 0) return s
  const u = s.items[i] as UserItem
  const aid = result.admissionId
  const started = !!aid && s.started.includes(aid)
  // Очередь стоит и без хода, пока есть потерянный ход: сообщение ждёт решения пользователя.
  const waits = s.running || lostTurns(s).length > 0
  const items = replaceItem(s.items, i, {
    ...u,
    admissionId: aid ?? u.admissionId,
    queued: result.error ? false : !!result.queued && waits && !started,
    failed: result.error,
  })
  // Ход начался раньше ответа: сообщение уже добавлено из очереди gateway: оставить одно.
  return { ...s, items: aid ? items.filter((it, k) => k === i || !(it.kind === "user" && it.admissionId === aid)) : items }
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
  if (pending) next = showStuckQueue({ ...next, pending })
  for (const raw of Array.isArray(snap.prompts) ? snap.prompts : []) next = addPrompt(next, obj(raw))
  return next
}
