/**
 * Модель задачи очереди: файл `.nakama/tasks/T*.md` (frontmatter + разделы). Диспетчер меняет
 * только поля frontmatter и дописывает раздел журнала; постановку и критерии правит человек.
 */
import { bodyOf, parseDoc, readFields, setFields, type Scalar, type Value } from "./frontmatter.ts"

export const STATUSES = ["backlog", "ready", "running", "waiting", "review", "done", "failed"] as const
export type TaskStatus = (typeof STATUSES)[number]

/**
 * Чем кончилась попытка: `complete`: агент сообщил исход (`task_complete`, `result.json` `done`),
 * `planned`: планировщик закончил ход, задачи плана ждут одобрения,
 * `failed`: агент сообщил неудачу, `changes_requested`: проверяющий вернул работу с замечаниями,
 * `no_result`: ход кончился без исхода, `crashed`: процесс агента упал или сессия потеряна,
 * `stopped`: остановил человек. `null`: попытка идёт.
 */
export type AttemptOutcome = "complete" | "planned" | "failed" | "changes_requested" | "no_result" | "crashed" | "stopped"

export interface Attempt {
  n: number
  agent: string | null
  model: string | null
  /** Ключ сессии в дереве «Агентов» (`агент:id`). */
  session: string | null
  worktree: string | null
  started: string | null
  ended: string | null
  outcome: AttemptOutcome | null
  /** Итог агента или последний ответ (ход без исхода). */
  summary: string | null
}

export interface Task {
  id: string
  title: string
  status: TaskStatus
  /** `goal`: цель для планировщика, из неё получаются задачи с `parentGoal`. */
  kind: "task" | "goal"
  role: string
  agent: string | null
  model: string | null
  effort: string | null
  parents: string[]
  parentGoal: string | null
  /**
   * Рабочая папка. У задачи: свой worktree на попытку или папка проекта. У цели (`commits` задан):
   * папка всех её задач: новый worktree цели, существующий (`dir`) или папка проекта.
   */
  workspace: Workspace
  priority: number
  attempts: Attempt[]
  /** Причина ожидания (`разрешение: …`, `вопрос: …`, `вход`, `нет модели …`). */
  waiting: string | null
  /** Сессия, в которой продолжить следующую попытку («вернуть с замечаниями»); `null`: новая. */
  resume: string | null
  /** Сколько строк `T*.events.jsonl` уже применено. */
  eventsApplied: number
  /** Цель: сессия цели (обсуждение, план, итог), ключ `агент/id`. */
  session: string | null
  /** Цель: её рабочая папка, когда известна (worktree цели создаётся при первой нужде). */
  dir: string | null
  /** Цель: своя ветка worktree цели (`nakama/T2`), её сливают в итоге. */
  branch: string | null
  /**
   * Цель: когда коммитить. `end`: один коммит итога (в своей ветке цели задачи коммитятся
   * по одной, в вашу ветку итог идёт squash-слиянием), `task`: коммит на каждую принятую задачу.
   * `null`: цель прежней версии (worktree на попытку, без итога).
   */
  commits: CommitMode | null
  /**
   * Цель: что делать с вердиктом проверяющего «нужны доработки». `manual` (и `null`): задачу на
   * доработку создаёт человек кнопкой «На доработку», `auto`: диспетчер сам.
   */
  reviewFixes: ReviewFixes | null
  /** Проверка: задачи на доработку по её замечаниям (по порядку); повторная проверка ждёт их. */
  fixes: string[]
}

export type ReviewFixes = "manual" | "auto"

export type Workspace = "worktree" | "project" | "existing"
export type CommitMode = "end" | "task"

/** Цель с одной папкой, сессией и итогом (решения 52-55 плана); прежние цели: `false`. */
export const isFlowGoal = (t: Pick<Task, "kind" | "commits">): boolean => t.kind === "goal" && t.commits !== null

export interface TaskSections {
  statement: string
  acceptance: string
  checks: string
  journal: string[]
}

/** Имя поля во frontmatter для поля модели. */
const FIELD: Record<keyof Task, string> = {
  id: "id",
  title: "title",
  status: "status",
  kind: "kind",
  role: "role",
  agent: "agent",
  model: "model",
  effort: "effort",
  parents: "parents",
  parentGoal: "parent_goal",
  workspace: "workspace",
  priority: "priority",
  attempts: "attempts",
  waiting: "waiting",
  resume: "resume",
  eventsApplied: "events_applied",
  session: "session",
  dir: "dir",
  branch: "branch",
  commits: "commits",
  reviewFixes: "review_fixes",
  fixes: "fixes",
}

const str = (v: Value | undefined): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null)
const num = (v: Value | undefined, d: number): number => (typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : d)

const OUTCOMES: AttemptOutcome[] = ["complete", "planned", "failed", "changes_requested", "no_result", "crashed", "stopped"]

function parseAttempts(v: Value | undefined): Attempt[] {
  if (!Array.isArray(v)) return []
  const out: Attempt[] = []
  for (const x of v) {
    if (x === null || typeof x !== "object") continue
    const a = x as Record<string, Scalar>
    const outcome = str(a.outcome)
    out.push({
      n: num(a.n, out.length + 1),
      agent: str(a.agent),
      model: str(a.model),
      session: str(a.session),
      worktree: str(a.worktree),
      started: str(a.started),
      ended: str(a.ended),
      // Неизвестный исход (правка руками): попытка всё равно считается законченной.
      outcome: outcome ? (OUTCOMES.includes(outcome as AttemptOutcome) ? (outcome as AttemptOutcome) : "no_result") : null,
      summary: str(a.summary),
    })
  }
  return out
}

/** Id из имени файла: `T17.md` → `T17`. */
export function idFromFile(name: string): string | null {
  const m = /^(T\d+)\.md$/.exec(name.split("/").pop() ?? "")
  return m ? m[1] : null
}

/** Номер задачи для сортировки и следующего id. */
export const taskNumber = (id: string): number => {
  const m = /^T(\d+)$/.exec(id)
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER
}

export function nextTaskId(ids: Iterable<string>): string {
  let max = 0
  for (const id of ids) {
    const n = taskNumber(id)
    if (n !== Number.MAX_SAFE_INTEGER && n > max) max = n
  }
  return `T${max + 1}`
}

export function parseTask(text: string, fileId: string): Task {
  const f = readFields(parseDoc(text))
  const status = str(f.status)
  const ids = (v: Value | undefined): string[] => (Array.isArray(v) ? v.map((p) => str(p as Value)).filter((p): p is string => !!p) : typeof v === "string" ? [v] : [])
  const parents = ids(f.parents)
  return {
    id: str(f.id) || fileId,
    title: str(f.title) ?? "",
    status: STATUSES.includes(status as TaskStatus) ? (status as TaskStatus) : "backlog",
    kind: str(f.kind) === "goal" ? "goal" : "task",
    role: str(f.role) || "coder",
    agent: str(f.agent),
    model: str(f.model),
    effort: str(f.effort),
    parents,
    parentGoal: str(f.parent_goal),
    workspace: str(f.workspace) === "project" ? "project" : str(f.workspace) === "existing" ? "existing" : "worktree",
    priority: num(f.priority, 0),
    attempts: parseAttempts(f.attempts),
    waiting: str(f.waiting),
    resume: str(f.resume),
    eventsApplied: num(f.events_applied, 0),
    session: str(f.session),
    dir: str(f.dir),
    branch: str(f.branch),
    commits: str(f.commits) === "end" ? "end" : str(f.commits) === "task" ? "task" : null,
    reviewFixes: str(f.review_fixes) === "auto" ? "auto" : str(f.review_fixes) === "manual" ? "manual" : null,
    fixes: ids(f.fixes),
  }
}

/** Заголовки разделов: читаются на обоих языках, новый файл пишется на языке приложения. */
export const SECTION_TITLES = {
  statement: { ru: "Постановка", en: "Task" },
  acceptance: { ru: "Критерии приёмки", en: "Acceptance criteria" },
  checks: { ru: "Проверки", en: "Checks" },
  journal: { ru: "Журнал", en: "Log" },
} as const
type Section = keyof typeof SECTION_TITLES
export type Lang = "ru" | "en"

function sectionOf(heading: string): Section | null {
  const h = heading.trim().toLowerCase()
  for (const [k, v] of Object.entries(SECTION_TITLES)) if (h === v.ru.toLowerCase() || h === v.en.toLowerCase()) return k as Section
  return null
}

/** Разделы `## …` тела. Текст до первого известного раздела считается постановкой. */
export function parseSections(text: string): TaskSections {
  const body = bodyOf(parseDoc(text))
  const parts: Record<Section, string[]> = { statement: [], acceptance: [], checks: [], journal: [] }
  let cur: Section | null = "statement"
  for (const line of body.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      cur = sectionOf(h[1])
      continue
    }
    if (cur) parts[cur].push(line)
  }
  const block = (lines: string[]) => lines.join("\n").trim()
  return {
    statement: block(parts.statement),
    acceptance: block(parts.acceptance),
    checks: block(parts.checks),
    journal: parts.journal.map((l) => l.replace(/^\s*-\s+/, "").trimEnd()).filter((l) => l.trim()),
  }
}

function attemptFields(a: Attempt): Record<string, Scalar> {
  const out: Record<string, Scalar> = { n: a.n }
  for (const k of ["agent", "model", "session", "worktree", "started", "ended", "outcome", "summary"] as const) if (a[k] !== null && a[k] !== "") out[k] = a[k]
  return out
}

function fieldValue<K extends keyof Task>(key: K, v: Task[K]): Value {
  if (key === "attempts") return (v as Attempt[]).map(attemptFields)
  return v as Value
}

/** Значения модели в поля frontmatter (только переданные). */
export function taskFields(patch: Partial<Task>): Record<string, Value> {
  const out: Record<string, Value> = {}
  for (const k of Object.keys(patch) as (keyof Task)[]) {
    const v = patch[k]
    if (v === undefined) continue
    out[FIELD[k]] = fieldValue(k, v)
  }
  return out
}

/** Строки журнала в конец раздела «Журнал» (раздела нет: создаётся в конце файла). */
export function appendJournal(text: string, lines: string[], lang: Lang = "ru"): string {
  if (!lines.length) return text
  const doc = parseDoc(text)
  const eol = doc.eol
  const add = lines.map((l) => `- ${l.replace(/\r?\n/g, " ")}`)
  // Границы раздела в исходном тексте: заголовок и следующий заголовок `## ` (или конец).
  const raw = text
  const heads = [...raw.matchAll(/^##[ \t]+(.+?)[ \t]*(\r?\n|$)/gm)]
  const bodyStart = doc.open >= 0 ? doc.bom.length + doc.lines.slice(0, doc.close + 1).reduce((n, l) => n + l.text.length + l.eol.length, 0) : 0
  const idx = heads.findIndex((m) => (m.index ?? 0) >= bodyStart && sectionOf(m[1]) === "journal")
  if (idx < 0) {
    const sep = raw === "" ? "" : raw.endsWith("\n") ? (raw.endsWith(eol + eol) || raw.endsWith("\n\n") ? "" : eol) : eol + eol
    return `${raw}${sep}## ${SECTION_TITLES.journal[lang]}${eol}${eol}${add.join(eol)}${eol}`
  }
  const head = heads[idx]
  const headEnd = (head.index ?? 0) + head[0].length
  const next = heads[idx + 1]
  const end = next ? (next.index ?? raw.length) : raw.length
  const content = raw.slice(headEnd, end)
  const filled = content.replace(/\s*$/, "")
  const before = raw.slice(0, headEnd) + (head[2] ? "" : eol)
  if (!filled) {
    // Пустой раздел: пустая строка после заголовка, строки, пустая строка перед следующим.
    return `${before}${eol}${add.join(eol)}${eol}${next ? eol : ""}${raw.slice(end)}`
  }
  // После последней непустой строки раздела; пустые строки перед следующим заголовком остаются.
  const tail = content.slice(filled.length)
  return `${before}${filled}${eol}${add.join(eol)}${tail.includes("\n") ? tail : eol}${raw.slice(end)}`
}

/** Правка файла задачи: поля и строки журнала; остальной текст байт в байт. */
export function updateTaskText(text: string, patch: Partial<Task>, journal: string[] = [], lang: Lang = "ru"): string {
  return appendJournal(setFields(text, taskFields(patch)), journal, lang)
}

export interface NewTaskSpec {
  title: string
  body: string
  role: string
  kind?: "task" | "goal"
  parents?: string[]
  parentGoal?: string | null
  acceptance: string[]
  checks: string[]
  workspace?: Workspace
  priority?: number
  agent?: string | null
  model?: string | null
  effort?: string | null
  /** Цель: сессия цели (чат стал целью), папка существующего worktree, режим коммитов. */
  session?: string | null
  dir?: string | null
  commits?: CommitMode | null
  /** Цель: доработки после проверки (`manual` не пишется: по умолчанию). */
  reviewFixes?: ReviewFixes | null
}

/** Новый файл задачи (LF, без BOM). */
export function renderNewTask(id: string, spec: NewTaskSpec, status: TaskStatus, journal: string[], lang: Lang = "ru"): string {
  const task: Partial<Task> = {
    id,
    title: spec.title,
    status,
    ...(spec.kind === "goal" ? { kind: "goal" as const } : {}),
    role: spec.role,
    ...(spec.agent ? { agent: spec.agent } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    parents: spec.parents ?? [],
    ...(spec.parentGoal ? { parentGoal: spec.parentGoal } : {}),
    workspace: spec.workspace ?? "worktree",
    priority: spec.priority ?? 0,
    ...(spec.kind === "goal" && spec.commits ? { commits: spec.commits } : {}),
    ...(spec.kind === "goal" && spec.session ? { session: spec.session } : {}),
    ...(spec.kind === "goal" && spec.dir ? { dir: spec.dir } : {}),
    ...(spec.kind === "goal" && spec.reviewFixes === "auto" ? { reviewFixes: "auto" as const } : {}),
  }
  const head = setFields("---\n---\n", taskFields(task))
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n")
  const parts = [`## ${SECTION_TITLES.statement[lang]}\n\n${spec.body.trim()}\n`]
  if (spec.acceptance.length) parts.push(`## ${SECTION_TITLES.acceptance[lang]}\n\n${list(spec.acceptance)}\n`)
  if (spec.checks.length) parts.push(`## ${SECTION_TITLES.checks[lang]}\n\n${list(spec.checks.map((c) => (c.includes("`") ? c : `\`${c}\``)))}\n`)
  parts.push(`## ${SECTION_TITLES.journal[lang]}\n${journal.length ? `\n${list(journal)}\n` : ""}`)
  return `${head}\n${parts.join("\n")}`
}
