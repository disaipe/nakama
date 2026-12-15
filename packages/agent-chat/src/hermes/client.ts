/**
 * Запросы к gateway Hermes, общие для плагинов: список сессий с проектами, загрузка истории,
 * правка сессии с ревизией, остановка, отправка сообщения с вложениями. Транспорт даёт плагин
 * (`request`: `ctx.hermes.request` с подключением и профилем).
 */
import { HermesError, type HermesMethod } from "@nakama/plugin-api"

import { promptText, type Attachment, type CompletionItem, type Item } from "../chat-model.ts"
import { branchParents } from "./branches.ts"
import { applySnapshot, emptyChat, fromTranscript, type ChatState } from "./model.ts"
import { projectLanes, sessionProjects, toProject, type Lane, type Project } from "./projects-model.ts"
import { matchRows, openTreeSessions } from "./tree-sessions.ts"

export type HermesRequest = <T = unknown>(method: HermesMethod, params?: object, options?: { timeoutMs?: number }) => Promise<T>

/** Строка сессии из `session.list` или `projects.tree`. */
export interface SessionRow {
  id: string
  title: string
  preview: string
  source: string
  running: boolean
  pinned: boolean
  messages: number
  lastActive: number
  cwd: string
  model: string
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {})

export function toRow(raw: unknown): SessionRow | null {
  const r = obj(raw)
  const id = str(r.session_id) || str(r.id)
  if (!id) return null
  return {
    id,
    title: str(r.title),
    preview: str(r.preview),
    source: str(r.source),
    running: r.running === true,
    pinned: r.pinned === true,
    messages: typeof r.message_count === "number" ? r.message_count : 0,
    // `last_active_at`: `session.list`, `last_active`: строки `projects.tree`.
    lastActive: typeof r.last_active_at === "number" ? r.last_active_at : typeof r.last_active === "number" ? r.last_active : typeof r.started_at === "number" ? r.started_at : 0,
    cwd: str(r.cwd) || str(r.workspace),
    model: str(r.model),
  }
}

/** Живые и сохранённые сессии одним списком: без повторов, пустые только открытые; закреплённые сверху. */
export function mergeSessions(live: SessionRow[], stored: SessionRow[], keep: Set<string>): SessionRow[] {
  const byId = new Map<string, SessionRow>()
  for (const row of [...stored, ...live]) byId.set(row.id, row)
  return [...byId.values()]
    .filter((r) => r.messages > 0 || r.title || keep.has(r.id))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive)
}

const LIST_LIMIT = 100
/** Сколько сессий просить у `projects.tree` (и строк сессий в ответе). */
const TREE_SESSIONS = 1000
export const HISTORY_PAGE = 60

/** Сессии подключения, проекты и их полосы, ветки. */
export interface SessionList {
  sessions: SessionRow[]
  projects: Project[]
  lanes: Map<string, Lane[]>
  /** id ветки → id родителя. */
  branchParent: Map<string, string>
  /** id сессии → id проекта по раскладке Hermes. */
  sessionProject: Map<string, string>
}

/**
 * Список как у Hermes desktop: живые сессии, первая страница сохранённых и строки `projects.tree`
 * (в нём и связи веток); `keep`: открытые сессии видны, даже пустые.
 */
export async function listSessions(request: HermesRequest, keep: Set<string> = new Set()): Promise<SessionList> {
  const [live, stored, projects, tree] = await Promise.all([
    request<{ sessions: unknown[] }>("session.list", { scope: "live", picker: true, limit: 200 }),
    request<{ sessions: unknown[] }>("session.list", { scope: "stored", picker: true, limit: LIST_LIMIT }),
    request<{ projects?: unknown[] }>("projects.list", {}).catch(() => ({ projects: [] })),
    request<unknown>("projects.tree", { preview_limit: TREE_SESSIONS, session_limit: TREE_SESSIONS }).catch(() => null),
  ])
  const rows = (list: unknown[]) => list.map(toRow).filter((r): r is SessionRow => !!r)
  const open = tree ? matchRows(openTreeSessions(tree).map(toRow).filter((r): r is SessionRow => !!r), "") : []
  return {
    sessions: mergeSessions(rows(live.sessions), [...open, ...rows(stored.sessions)], keep),
    projects: (projects.projects ?? []).map(toProject).filter((x): x is Project => !!x),
    lanes: tree ? projectLanes(tree) : new Map(),
    branchParent: tree ? branchParents(tree) : new Map(),
    sessionProject: tree ? sessionProjects(tree) : new Map(),
  }
}

/** Предел страниц одной подгрузки: ход из тысяч вызовов не грузится целиком за раз. */
const TURN_PAGES = 10

/**
 * Страницы истории до начала хода: последние (`cursor: null`) или более ранние, чем `cursor`, пока
 * в загруженном нет сообщения человека или служебного уведомления (с них начинается ход). Страница
 * считается в строках транскрипта, а это в основном вызовы инструментов и ответы без текста:
 * одна страница долгого хода даёт пустую ленту. `older`: курсор ещё более ранней страницы.
 */
export async function loadHistory(request: HermesRequest, id: string, cursor: string | null): Promise<{ items: Item[]; older: string | null }> {
  let items: Item[] = []
  let older = cursor
  for (let i = 0; i < TURN_PAGES; i++) {
    const page = await request<{ rows: unknown[]; next_cursor?: string | null }>("session.transcript", {
      session_id: id,
      order: "latest",
      limit: HISTORY_PAGE,
      ...(older ? { cursor: older } : {}),
    })
    const part = fromTranscript(page.rows)
    items = [...part, ...items]
    older = page.next_cursor ?? null
    if (!older || part.some((it) => it.kind === "user" || it.kind === "machine")) break
  }
  return { items, older }
}

/** Подписаться на сессию и загрузить историю с начала последнего хода; `older`: курсор более ранней. */
export async function loadChat(request: HermesRequest, id: string): Promise<{ state: ChatState; older: string | null; subscription: string | null }> {
  const snap = await request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
  const { items, older } = await loadHistory(request, id, null)
  return { state: applySnapshot({ ...emptyChat(), items }, snap), older, subscription: str(snap.subscription_id) || null }
}

/** Правка сессии со свежими ревизией и поколением; устаревшие: один повтор с теми, что вернул gateway. */
export async function mutateSession(request: HermesRequest, id: string, operation: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const snap = await request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
  const send = (revision: unknown, generation: unknown) =>
    request<Record<string, unknown>>("session.mutate", {
      session_id: id,
      request_id: crypto.randomUUID(),
      expected_revision: revision ?? 0,
      expected_generation: generation ?? null,
      operation,
      payload,
    })
  try {
    return await send(snap.revision, snap.execution_generation)
  } catch (e) {
    const data = e instanceof HermesError ? e.gateway?.data : undefined
    if (e instanceof HermesError && (e.reason === "revision_conflict" || e.reason === "stale_generation") && data) return await send(data.revision, data.execution_generation)
    throw e
  }
}

/** Остановить ход сессии. */
export async function interruptSession(request: HermesRequest, id: string): Promise<void> {
  const snap = await request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
  await request("session.interrupt", { session_id: id, execution_generation: snap.execution_generation ?? 0 })
}

/**
 * Отправить сообщение: вложения до хода (картинка в папку gateway, файл в папку сессии ссылкой в
 * тексте), затем `prompt.submit` с `inputId` пузыря. Ответ: допуск и «в очереди».
 */
export async function submitPrompt(
  request: HermesRequest,
  id: string,
  inputId: string,
  text: string,
  attachments: Attachment[],
  imagePrompt: string,
): Promise<{ admissionId?: string; queued: boolean }> {
  const refs: string[] = []
  const images: { path: string; mime: string }[] = []
  for (const a of attachments) {
    if (a.kind === "image") {
      const params = a.path ? { session_id: id, path: a.path } : { session_id: id, content_base64: a.base64, filename: a.name }
      const r = await request<{ path: string; mime: string }>("image.attach_bytes", params, { timeoutMs: 120_000 })
      images.push({ path: r.path, mime: r.mime })
    } else {
      // Файл без пути на этой машине (вложение с телефона): байтами, gateway сам кладёт его в папку сессии.
      const source = a.path ? { path: a.path } : { data_url: `data:application/octet-stream;base64,${a.base64 ?? ""}` }
      const r = await request<{ ref_text: string }>("file.attach", { session_id: id, ...source, name: a.name }, { timeoutMs: 120_000 })
      refs.push(r.ref_text)
    }
  }
  const body = promptText(text, refs, images.length, imagePrompt)
  const r = await request<{ admission_id?: string; status?: string }>(
    "prompt.submit",
    { session_id: id, text: body, input_id: inputId, ...(images.length ? { attachments: images } : {}) },
    { timeoutMs: 60_000 },
  )
  return { admissionId: r.admission_id, queued: r.status === "queued" }
}

export const describeHermesError = (e: unknown) => (e instanceof HermesError ? (e.reason ?? e.message) : e instanceof Error ? e.message : String(e))

/** Подсказки `complete.slash`/`complete.path` в общем виде. */
export const toCompletions = (raw: unknown[] | undefined): CompletionItem[] =>
  (raw ?? []).flatMap((x) => {
    const r = x && typeof x === "object" ? (x as Record<string, unknown>) : {}
    const text = typeof r.text === "string" ? r.text : ""
    return text ? [{ text, display: (typeof r.display === "string" && r.display) || text, meta: typeof r.meta === "string" ? r.meta : "" }] : []
  })

export const imageMime = (name: string) => {
  const ext = /\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? "png"
  return `image/${ext === "jpg" ? "jpeg" : ext}`
}

/** Провайдер и его модели (`model.options`): только с ключами и моделями. */
export interface ModelProvider {
  slug: string
  name: string
  models: string[]
  current: boolean
}

/**
 * `explicit_only`: только провайдеры, подключённые пользователем (вход через Hermes, ключ, config.yaml),
 * и текущий; найденные побочно учётные данные (Nous без подписки, вход другой CLI) не показываются,
 * как в Hermes Desktop.
 */
export async function modelOptions(request: HermesRequest, id: string | null): Promise<{ providers: ModelProvider[]; model: string; provider: string }> {
  const r = await request<{ providers?: unknown[]; model?: string; provider?: string }>("model.options", { explicit_only: true, ...(id ? { session_id: id } : {}) }, { timeoutMs: 30_000 })
  const providers = (r.providers ?? [])
    .map(obj)
    .filter((p) => p.authenticated !== false && Array.isArray(p.models) && p.models.length > 0)
    .map((p) => ({ slug: str(p.slug), name: str(p.name) || str(p.slug), models: (p.models as unknown[]).map(str).filter(Boolean), current: p.is_current === true }))
  return { providers, model: str(r.model), provider: str(r.provider) }
}
