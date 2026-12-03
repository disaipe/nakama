/**
 * Драйвер ACP для общего чата: уведомления `session/update` агента (Agent Client Protocol) в
 * модель `chat-model.ts`. Чистые функции без React и `ctx` (тесты: `tests/acp-chat.test.ts`).
 *
 * Агент шлёт поток: куски текста и рассуждений (`agent_message_chunk`, `agent_thought_chunk`),
 * вызовы инструментов (`tool_call`, затем `tool_call_update` по `toolCallId`), заголовок
 * (`session_info_update`), заполнение контекста (`usage_update`), команды
 * (`available_commands_update`), настройки сессии (`config_option_update`), уведомления
 * (`notice`). При `session/load` агент повторяет историю теми же событиями, сообщения
 * пользователя: `user_message_chunk`. Границ сообщений (`messageId`) `pi-acp` не даёт: ответ
 * кончается на сообщении пользователя, инструменте или конце хода.
 */
import { localId, replaceItem, type AssistantItem, type ChatState, type Item, type ToolItem, type UserItem } from "./chat-model.ts"

/** Вариант настройки сессии (`configOptions`). */
export interface AcpConfigValue {
  value: string
  name: string
  description?: string | null
}

/** Настройка сессии ACP: модель (`category: "model"`), уровень рассуждений (`thought_level`), режим… */
export interface AcpConfigOption {
  id: string
  name: string
  category?: string | null
  description?: string | null
  currentValue: string
  options: AcpConfigValue[]
}

/** Команда агента (`/compact`, навыки). */
export interface AcpCommand {
  name: string
  description: string
  hint: string | null
}

export interface AcpChat extends ChatState {
  configOptions: AcpConfigOption[]
  commands: AcpCommand[]
  /** Вид последнего применённого события: куски одного сообщения пользователя склеиваются. */
  last: string | null
}

export const emptyAcpChat = (): AcpChat => ({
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
  configOptions: [],
  commands: [],
  last: null,
})

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {})
const str = (v: unknown): string | null => (typeof v === "string" ? v : null)
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

/** Текст блока содержимого ACP (`{type: "text", text}`); картинка: `null`. */
function blockText(content: unknown): string | null {
  const c = obj(content)
  return c.type === "text" ? (str(c.text) ?? "") : null
}

/** Разобрать `configOptions` агента (неполные записи пропускаются). */
export function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOption[] = []
  for (const r of raw) {
    const o = obj(r)
    const id = str(o.id)
    const current = str(o.currentValue)
    if (!id || current === null || !Array.isArray(o.options)) continue
    const options = o.options
      .map(obj)
      .filter((v) => typeof v.value === "string")
      .map((v) => ({ value: v.value as string, name: str(v.name) ?? (v.value as string), description: str(v.description) }))
    out.push({ id, name: str(o.name) ?? id, category: str(o.category), description: str(o.description), currentValue: current, options })
  }
  return out
}

/** Модель и уровень рассуждений из настроек сессии (подпись над чатом). */
function withConfig<S extends AcpChat>(s: S, configOptions: AcpConfigOption[]): S {
  const pick = (category: string) => {
    const o = configOptions.find((c) => c.category === category || c.id === category)
    if (!o) return null
    return o.options.find((v) => v.value === o.currentValue)?.name ?? o.currentValue
  }
  return { ...s, configOptions, model: pick("model"), reasoning: pick("thought_level") }
}

/** Ответ `session/new` / `session/load`: настройки сессии. */
export function applySessionSetup<S extends AcpChat>(s: S, result: unknown): S {
  const r = obj(result)
  return Array.isArray(r.configOptions) ? withConfig(s, parseConfigOptions(r.configOptions)) : s
}

/** Выбор пользователя в настройке применён сразу (агент ответит полным списком). */
export function setConfigValue<S extends AcpChat>(s: S, id: string, value: string): S {
  return withConfig(
    s,
    s.configOptions.map((o) => (o.id === id ? { ...o, currentValue: value } : o)),
  )
}

/** Закрыть идущий ответ: следующий кусок текста начнёт новое сообщение (после инструмента). */
function closeAssistant(items: Item[]): Item[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "assistant" && it.streaming) return replaceItem(items, i, { ...it, streaming: false })
    if (it.kind === "user") break
  }
  return items
}

/** Кусок текста или рассуждений: в идущий ответ или новый после инструмента. */
function appendChunk<S extends AcpChat>(s: S, text: string, field: "text" | "reasoning"): S {
  const last = s.items[s.items.length - 1]
  if (last?.kind === "assistant" && last.streaming) {
    return { ...s, items: replaceItem(s.items, s.items.length - 1, { ...last, [field]: (last[field] ?? "") + text }) }
  }
  const item: AssistantItem = { kind: "assistant", id: localId("a"), text: "", streaming: true }
  item[field] = text
  return { ...s, items: [...s.items, item] }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Вывод команды `pi` оборачивает в блок кода (```` ```console ````): в карточке он лишний. */
const unfence = (text: string) => /^```[\w-]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text

/** Текст результата инструмента: текстовые блоки и правки файлов (`diff`). */
function toolContent(content: unknown): { result: string | null; diff: string | null } {
  if (!Array.isArray(content)) return { result: null, diff: null }
  const texts: string[] = []
  const diffs: string[] = []
  for (const c of content.map(obj)) {
    if (c.type === "content") {
      const t = blockText(c.content)
      if (t !== null) texts.push(unfence(t))
    } else if (c.type === "diff") {
      const path = str(c.path) ?? ""
      const old = str(c.oldText)
      const next = str(c.newText) ?? ""
      diffs.push(old === null ? `+++ ${path}\n${next}` : `--- ${path}\n${old}\n+++ ${path}\n${next}`)
    }
  }
  return { result: texts.length ? texts.join("\n") : null, diff: diffs.length ? diffs.join("\n\n") : null }
}

/** Короткое описание вызова: заголовок агента, иначе команда или путь из аргументов. */
function toolContext(name: string, title: string | null, input: Obj): string {
  if (title && title !== name) return title
  return str(input.command) ?? str(input.path) ?? str(input.file_path) ?? str(input.pattern) ?? ""
}

const TOOL_STATE: Record<string, ToolItem["state"]> = { pending: "running", in_progress: "running", completed: "done", failed: "error" }

function applyTool<S extends AcpChat>(s: S, u: Obj, start: boolean): S {
  const id = str(u.toolCallId)
  if (!id) return s
  const index = s.items.findIndex((it) => it.kind === "tool" && it.id === id)
  const prev = index >= 0 ? (s.items[index] as ToolItem) : null
  if (!prev && !start) return s
  const raw = obj(u.rawInput)
  // Аргументы по мере генерации (`partialArgs`, JSON-текст): берём, когда текст уже целый JSON.
  const partial = typeof raw.partialArgs === "string" ? parseJson(raw.partialArgs) : undefined
  const input = partial !== undefined ? obj(partial) : raw
  const args = partial !== undefined ? partial : u.rawInput !== undefined && raw.partialArgs === undefined ? u.rawInput : prev?.args
  const name = str(u.name) ?? prev?.name ?? str(u.title) ?? "tool"
  const title = str(u.title)
  const { result, diff } = toolContent(u.content)
  const output = obj(u.rawOutput)
  const ms = num(output.durationMs)
  const state = str(u.status) ? (TOOL_STATE[u.status as string] ?? prev?.state ?? "running") : (prev?.state ?? "running")
  const item: ToolItem = {
    kind: "tool",
    id,
    name,
    context: title || Object.keys(input).length ? toolContext(name, title, obj(args)) || (prev?.context ?? "") : (prev?.context ?? ""),
    state: output.isError === true ? "error" : state,
  }
  if (args !== undefined) item.args = args
  const res = result ?? prev?.result
  if (res !== undefined && res !== null) item.result = res
  const d = diff ?? prev?.diff
  if (d) item.diff = d
  const dur = ms !== null ? ms / 1000 : prev?.durationS
  if (dur !== undefined) item.durationS = dur
  if (prev) return { ...s, items: replaceItem(s.items, index, item) }
  return { ...s, items: [...closeAssistant(s.items), item] }
}

/**
 * Применить `session/update`. `replay`: повтор истории при `session/load` (сообщения
 * пользователя приходят от агента; во время хода своё сообщение чат добавил сам).
 */
export function applyUpdate<S extends AcpChat>(s: S, update: unknown, replay = false): S {
  const u = obj(update)
  const kind = str(u.sessionUpdate)
  if (!kind) return s
  let next: S = s
  switch (kind) {
    case "user_message_chunk": {
      if (!replay) break
      const text = blockText(u.content) ?? ""
      const last = s.items[s.items.length - 1]
      if (s.last === kind && last?.kind === "user") {
        next = { ...s, items: replaceItem(s.items, s.items.length - 1, { ...last, text: last.text + text }) }
      } else {
        const item: UserItem = { kind: "user", id: localId("u"), text }
        next = { ...s, items: [...closeAssistant(s.items), item] }
      }
      break
    }
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = blockText(u.content)
      if (text) next = appendChunk(s, text, kind === "agent_message_chunk" ? "text" : "reasoning")
      break
    }
    case "tool_call":
      next = applyTool(s, u, true)
      break
    case "tool_call_update":
      next = applyTool(s, u, false)
      break
    case "usage_update": {
      const used = num(u.used)
      if (used !== null) next = { ...s, usage: { contextTokens: used, contextLength: num(u.size) } }
      break
    }
    case "session_info_update": {
      const title = str(u.title)
      if (title !== null) next = { ...s, title }
      break
    }
    case "available_commands_update": {
      const list = Array.isArray(u.availableCommands) ? u.availableCommands.map(obj) : []
      const commands = list
        .filter((c) => typeof c.name === "string")
        .map((c) => ({ name: c.name as string, description: str(c.description) ?? "", hint: str(obj(c.input).hint) }))
      next = { ...s, commands }
      break
    }
    case "config_option_update":
      if (Array.isArray(u.configOptions)) next = withConfig(s, parseConfigOptions(u.configOptions))
      break
    case "notice": {
      const title = str(u.title) ?? ""
      const description = str(u.description) ?? ""
      const text = [title, description].filter(Boolean).join(": ")
      if (text) next = { ...s, items: [...s.items, { kind: "notice", id: localId("n"), text, tone: u.severity === "error" ? "error" : "info" }] }
      break
    }
    default:
      return s
  }
  return next === s && s.last === kind ? s : { ...next, last: kind }
}

/** Начало хода: сообщение пользователя уже в ленте (`addUserInput`). */
export const startTurn = <S extends AcpChat>(s: S): S => ({ ...s, running: true, status: null, last: null })

/**
 * Конец хода (`session/prompt` ответил или упал): идущий ответ закрыт, у него время и исход
 * (`cancelled`, `max_tokens`…); ошибка: отдельная строка с текстом агента.
 */
export function finishTurn<S extends AcpChat>(s: S, stopReason: string | null, error?: string): S {
  const now = Date.now() / 1000
  let items = s.items
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === "user") break
    if (it.kind === "assistant" && (it.streaming || it.time === undefined)) {
      const done: AssistantItem = { ...it, streaming: false, time: it.time ?? now }
      if (stopReason && stopReason !== "end_turn") done.outcome = stopReason
      items = replaceItem(items, i, done)
    }
    if (it.kind === "tool" && it.state === "running") items = replaceItem(items, i, { ...it, state: stopReason === "cancelled" ? "error" : "done" })
  }
  if (error) items = [...items, { kind: "notice", id: localId("n"), text: error, tone: "error" }]
  return { ...s, items, running: false, status: null, last: null }
}

/** Повтор истории кончился: ответы без потока, инструменты без статуса считаются завершёнными. */
export function finishReplay<S extends AcpChat>(s: S): S {
  const items = s.items.map((it) =>
    it.kind === "assistant" && it.streaming ? { ...it, streaming: false } : it.kind === "tool" && it.state === "running" ? { ...it, state: "done" as const } : it,
  )
  return { ...s, items, last: null }
}

/** Сессия из ответа `session/list`. */
export interface AcpSession {
  sessionId: string
  cwd: string
  title: string | null
  /** Время последнего изменения (мс Unix) или `null`. */
  updatedAt: number | null
}

export function parseSessions(result: unknown): { sessions: AcpSession[]; nextCursor: string | null } {
  const r = obj(result)
  const list = Array.isArray(r.sessions) ? r.sessions.map(obj) : []
  const sessions = list
    .filter((x) => typeof x.sessionId === "string")
    .map((x) => {
      const at = str(x.updatedAt)
      const ms = at ? Date.parse(at) : NaN
      return { sessionId: x.sessionId as string, cwd: str(x.cwd) ?? "", title: str(x.title), updatedAt: Number.isFinite(ms) ? ms : null }
    })
  return { sessions, nextCursor: str(r.nextCursor) }
}

/** Агент просит войти: ошибка `-32000` с `data.authMethods` (`pi-acp` без ключа или с плохим ключом). */
export function authRequired(agentError: { code: number; data?: unknown } | null | undefined): boolean {
  return !!agentError && Array.isArray(obj(agentError.data).authMethods)
}
