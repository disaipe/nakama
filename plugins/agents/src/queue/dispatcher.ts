/**
 * Диспетчер очереди задач одного проекта (этап 3 плана `docs/plans/agent-queue.md`): читает
 * `.nakama/tasks/T*.md`, применяет события агентов, запускает попытки и следит за ними.
 *
 * Файлы и сессии агентов он получает через два порта: `QueueIo` (файлы проекта и worktree) и
 * `QueueAgents` (сессии; в плагине: `storeAgents` поверх `AgentsStore`, в тестах: поддельный
 * драйвер). Так один код работает в окне и в `nakama-host`.
 *
 * Один проход (`tick`): прочитать задачи → события `T*.events.jsonl` (и задачи от планировщика)
 * → состояние сессий идущих попыток (разрешения, формы, вход, падение, конец хода и
 * `result.json`) → возврат целей планировщику → запуск следующих задач в пределах лимитов.
 * Проходы не пересекаются: просьба о проходе во время прохода даёт ещё один после него.
 */
import type { AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"

import { applyEvent, applyEvents, resultEvents, type Applied, type QueueEvent } from "./events.ts"
import { configSteps, currentModel, firstPrompt, resolveRole, type Resolved, type Role } from "./roles.ts"
import { pickNext, wouldCycle, type Limits } from "./schedule.ts"
import { block, crash, currentAttempt, discussion, fixRounds, goalReturnDue, isLive, isReview, journalText, requestFixes, resume, returnGoal, reuseSession, startAttempt, turnEnded, type JournalEntry } from "./state.ts"
import { idFromFile, isFlowGoal, nextTaskId, parseSections, parseTask, renderNewTask, updateTaskText, type Lang, type NewTaskSpec, type Task } from "./task.ts"

export const TASKS_DIR = ".nakama/tasks"
/**
 * `result.json` второго уровня: в рабочей папке попытки, свой файл на задачу. Задачи с рабочей
 * папкой проекта делят одну папку: общий файл последний записавший затирал бы исход соседа.
 */
export const resultFile = (id: string) => `.nakama/task/${id}.result.json`
/** Общий файл прежней версии: читается, если своего нет (попытка начата до обновления). */
export const LEGACY_RESULT_FILE = ".nakama/task/result.json"
/** Имя сервера в `mcpServers` и префикс его инструментов у Claude Code. */
export const TASKS_SERVER = "nakama-tasks"
export const TOOL_PREFIX = `mcp__${TASKS_SERVER}__`

export interface QueueIo {
  /** Имена файлов папки `.nakama/tasks/` (без пути). */
  list(): Promise<string[]>
  /** Файл проекта по пути от его корня; нет файла: `null`. */
  read(path: string): Promise<string | null>
  /** Файл в рабочей папке попытки (`dir`: абсолютный путь); нет: `null`. */
  readIn(dir: string, path: string): Promise<string | null>
  /** Перезаписать существующий файл проекта. */
  write(path: string, text: string): Promise<void>
  /** Новый файл проекта; путь занят: `false`. */
  create(path: string, text: string): Promise<boolean>
  /** Новый git worktree для попытки; ответ: его абсолютный путь. */
  worktree(task: string, attempt: number): Promise<string>
  /** Worktree цели (`goal-T2`, ветка `nakama/T2`); уже есть: тот же. Ответ: путь и ветка. */
  goalWorktree(goal: string): Promise<{ path: string; branch: string }>
}

export interface TaskMcp {
  project: string
  task: string
  attempt: number
  tools: "worker" | "planner"
}

export interface SessionPermission {
  requestId: string
  title: string
  tool?: string
  options: { optionId: string; name: string; kind: string }[]
}

/** Что диспетчер видит в сессии попытки. */
export interface SessionView {
  /** Процесс агента жив и сессия ему известна. */
  connected: boolean
  running: boolean
  permissions: SessionPermission[]
  forms: { requestId: string; title: string }[]
  needsLogin: boolean
  /** Последний ответ агента в ленте. */
  lastReply: string | null
  /**
   * Сессия ещё не готова (агент запускается, лента грузится после перезапуска окна): проход её
   * пропускает, а не считает падением.
   */
  pending?: boolean
}

export interface QueueAgents {
  /** Новая сессия; ответ: ключ (`агент/id`) или `null` (агент не запустился, отказ). */
  create(agent: string, cwd: string, options: { title: string; config?: Record<string, string>; tasks: TaskMcp }): Promise<string | null>
  /** Настройки до создания сессии (Hermes: модель и уровень уходят в `create`); ACP: `null`. */
  formConfig(agent: string): AcpConfigOption[] | null
  /** Настройки созданной сессии (ACP: из ответа `session/new`). */
  configOptions(key: string): AcpConfigOption[]
  setConfig(key: string, configId: string, value: string): Promise<void>
  /** Сообщение в сессию; ответ после конца хода (`false`: сообщение не ушло). */
  turn(key: string, text: string): Promise<boolean>
  view(key: string): SessionView | null
  answerPermission(key: string, requestId: string, optionId: string | null): Promise<void>
  /** Прервать ход сессии («Остановить» на доске); нет: ход доходит до конца сам. */
  cancel?(key: string): Promise<void>
  /** Папка сессии (чат, ставший целью, мог начаться в другой папке): там её `result.json`. */
  cwdOf?(key: string): string | null
}

export interface DispatcherOptions {
  /** Абсолютный путь проекта (папка с `.nakama/tasks/`). */
  project: string
  io: QueueIo
  agents: QueueAgents
  /** Роли с переопределениями проекта (`mergeRoles`). */
  roles(): Role[]
  limits(): Limits
  /** Язык новых файлов, журнала и первого хода. */
  lang?: Lang
  now?: () => Date
  /** Ошибка прохода (запись файла, worktree): показать пользователю. */
  onError?(e: unknown): void
  /** Задачи прочитаны заново или изменились (доска перерисовывается). */
  onChange?(): void
}

/** Действие человека над задачей (кнопка доски): шаг машины состояний. */
type Action = { id: string; fn: (task: Task) => { task: Task; journal: JournalEntry[] }; done: () => void; fail: (e: unknown) => void }

/** Новая задача или цель от человека (диалог «+ Цель» / «+ Задача»). */
type Creation = { spec: NewTaskSpec; status: "backlog" | "ready"; idea: boolean; done: (id: string) => void; fail: (e: unknown) => void }

/** «Обсудить»: открыть сессию цели (ответ: ключ сессии). */
type Discussion = { id: string; done: (key: string) => void; fail: (e: unknown) => void }

/** «На доработку»: задача по замечаниям проверки (ответ: id новой задачи). */
type FixRequest = { id: string; remarks: string; done: (id: string) => void; fail: (e: unknown) => void }

const FIX_TEXT: Record<Lang, { title: (r: Task) => string; body: (r: Task, remarks: string) => string; acceptance: (r: Task) => string[] }> = {
  ru: {
    title: (r) => `Доработка по проверке ${r.id}: ${r.title}`,
    body: (r, remarks) =>
      `Проверка ${r.id} («${r.title}») вернула работу с замечаниями. Исправь их в рабочей папке цели. Постановка и критерии проверки: задача ${r.id}; после этой задачи проверка повторится.\n\n**Замечания:**\n\n${remarks.trim()}`,
    acceptance: (r) => [`Каждое замечание проверки ${r.id} исправлено, или в итоге сказано, почему исправлять не нужно`, "Проверки задачи проходят"],
  },
  en: {
    title: (r) => `Fixes after review ${r.id}: ${r.title}`,
    body: (r, remarks) =>
      `Review ${r.id} ("${r.title}") returned the work with remarks. Fix them in the goal working folder. Statement and review criteria: task ${r.id}; the review repeats after this task.\n\n**Remarks:**\n\n${remarks.trim()}`,
    acceptance: (r) => [`Every remark of review ${r.id} is fixed, or the summary says why no fix is needed`, "The task checks pass"],
  },
}

/** Идущая попытка, за которой диспетчер следит в этом процессе. */
interface Live {
  key: string
  cwd: string
  /** Ход, начатый диспетчером, кончился (или ход шёл, а теперь нет). */
  turnDone: boolean
  /** Сейчас идёт ход (для попыток, подхваченных после перезапуска). */
  sawRunning: boolean
  /** Ожидание выставлено по запросу сессии (разрешение, форма, вход), а не `task_block`. */
  sessionWait: boolean
  answered: Set<string>
}

const pad = (n: number) => String(n).padStart(2, "0")

/** Местное время ISO со смещением: `2026-12-10T19:05:00+03:00`. */
export function isoLocal(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  const a = Math.abs(off)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
}

const taskPath = (id: string) => `${TASKS_DIR}/${id}.md`
const eventsPath = (id: string) => `${TASKS_DIR}/${id}.events.jsonl`

/** Поля, которые изменились (запись в файл только их, остальной текст байт в байт). */
function changedFields(a: Task, b: Task): Partial<Task> {
  const out: Partial<Task> = {}
  for (const k of Object.keys(b) as (keyof Task)[]) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) (out as Record<string, unknown>)[k] = b[k]
  return out
}

/** Свой инструмент очереди: разрешение на него диспетчер даёт сам (решение ночью 2). */
export function isOwnTool(p: SessionPermission): boolean {
  if (p.tool) return p.tool.startsWith(TOOL_PREFIX)
  return new RegExp(`^${TASKS_SERVER}: task_\\w+$`).test(p.title.trim())
}

/**
 * Исход проверки (роль `reviewer`): только смотреть, вердикт «принять» или «нужны доработки» с
 * замечаниями. Запрет правок здесь, а не только в инструкции роли: инструкцию человек мог заменить.
 */
const REVIEW_OUTCOME: Record<Lang, (t: Task, n: number) => string> = {
  ru: (t, n) =>
    [
      `## Как сообщить исход`,
      `Это проверка ${t.id}, попытка ${n}.`,
      `Ты только проверяешь: файлы в рабочей папке не меняй и не создавай, не коммить, не запускай команды, которые меняют файлы (форматирование с записью, генерацию кода). Что нужно исправить, опиши в замечаниях: исправит исполнитель доработки.`,
      `Вердикт: принять: \`${TOOL_PREFIX}task_complete\` с verdict "accept"; нужны доработки: \`${TOOL_PREFIX}task_complete\` с verdict "changes_requested" и конкретными замечаниями в summary (файл:строка, что не так, что ожидается; по пунктам). Нужен ответ человека: \`${TOOL_PREFIX}task_block\`.`,
      `Если этих инструментов у тебя нет, запиши в рабочей папке \`${resultFile(t.id)}\` (единственный файл, который можно создать): {"id":"${t.id}","attempt":${n},"status":"done|changes_requested|needs_input","summary":"…","checks_run":[],"open_questions":[]} (\`done\`: принять).`,
    ].join("\n"),
  en: (t, n) =>
    [
      `## How to report the outcome`,
      `This is review ${t.id}, attempt ${n}.`,
      `You only review: do not change or create files in the working folder, do not commit, do not run commands that change files (formatting with write, code generation). Describe what must be fixed in the remarks: the fix task executor will fix it.`,
      `Verdict: accept: \`${TOOL_PREFIX}task_complete\` with verdict "accept"; changes needed: \`${TOOL_PREFIX}task_complete\` with verdict "changes_requested" and specific remarks in summary (file:line, what is wrong, what is expected; as a list). Need a human answer: \`${TOOL_PREFIX}task_block\`.`,
      `If you do not have these tools, write \`${resultFile(t.id)}\` in your working folder (the only file you may create): {"id":"${t.id}","attempt":${n},"status":"done|changes_requested|needs_input","summary":"…","checks_run":[],"open_questions":[]} (\`done\`: accept).`,
    ].join("\n"),
}

/** Исход попытки: у проверки свой текст. */
const outcomeText = (lang: Lang, t: Task, n: number): string => (isReview(t) ? REVIEW_OUTCOME[lang](t, n) : OUTCOME[lang](t, n, t.kind === "goal"))

/** Сколько раз проверка сама ставит доработку (цель с `review_fixes: auto`), дальше решает человек. */
export const MAX_AUTO_FIXES = 3

const OUTCOME: Record<Lang, (t: Task, n: number, planner: boolean) => string> = {
  ru: (t, n, planner) =>
    [
      `## Как сообщить исход`,
      `Это задача ${t.id}, попытка ${n}.`,
      planner
        ? `Задачи плана создавай инструментом \`${TOOL_PREFIX}task_create\` (критерии приёмки и проверки обязательны), зависимости: \`${TOOL_PREFIX}task_link\`, список: \`${TOOL_PREFIX}task_list\`. Когда план готов, закончи ход.`
        : `Когда закончишь, вызови \`${TOOL_PREFIX}task_complete\` (summary, changed_files, checks_run). Нужен ответ человека: \`${TOOL_PREFIX}task_block\`.`,
      planner
        ? `Если этих инструментов у тебя нет, запиши задачи плана в рабочей папке в \`${resultFile(t.id)}\`: {"id":"${t.id}","attempt":${n},"status":"done","tasks":[{"id":"P1","title":"…","body":"…","role":"coder","parents":[],"acceptance":["…"],"checks":["…"]}]} (\`parents\`: id задач этого списка).`
        : `Если этих инструментов у тебя нет, запиши в рабочей папке \`${resultFile(t.id)}\`: {"id":"${t.id}","attempt":${n},"status":"done|blocked|needs_input|failed","summary":"…","changed_files":[],"checks_run":[],"open_questions":[]}.`,
    ].join("\n"),
  en: (t, n, planner) =>
    [
      `## How to report the outcome`,
      `This is task ${t.id}, attempt ${n}.`,
      planner
        ? `Create the plan tasks with \`${TOOL_PREFIX}task_create\` (acceptance criteria and checks are required), dependencies: \`${TOOL_PREFIX}task_link\`, list: \`${TOOL_PREFIX}task_list\`. When the plan is ready, end your turn.`
        : `When done, call \`${TOOL_PREFIX}task_complete\` (summary, changed_files, checks_run). Need a human answer: \`${TOOL_PREFIX}task_block\`.`,
      planner
        ? `If you do not have these tools, write the plan tasks to \`${resultFile(t.id)}\` in your working folder: {"id":"${t.id}","attempt":${n},"status":"done","tasks":[{"id":"P1","title":"…","body":"…","role":"coder","parents":[],"acceptance":["…"],"checks":["…"]}]} (\`parents\`: ids from this list).`
        : `If you do not have these tools, write \`${resultFile(t.id)}\` in your working folder: {"id":"${t.id}","attempt":${n},"status":"done|blocked|needs_input|failed","summary":"…","changed_files":[],"checks_run":[],"open_questions":[]}.`,
    ].join("\n"),
}

const HEADS: Record<Lang, { acceptance: string; checks: string; returned: string; fixed: string; goal: string; discuss: string; plan: string; result: string }> = {
  ru: {
    acceptance: "Критерии приёмки",
    checks: "Проверки",
    returned: "Задачу вернули на доработку. Последняя запись журнала:",
    fixed: "Доработка по твоим замечаниям сделана. Проверь работу снова по тем же критериям приёмки и проверкам, отдельно: устранены ли прежние замечания.",
    goal: "Все задачи плана закрыты. Итоги:",
    discuss:
      "## Сначала обсуждение\nЭто цель, по которой позже будет составлен план. Сейчас мы её обсуждаем: задавай уточняющие вопросы, предлагай варианты, изучай код проекта. Задач не создавай и файлы не меняй, пока я не попрошу составить план.",
    plan: "Обсуждение закончено, составь план по его итогам.",
    result:
      "Проверь общий результат в рабочей папке цели и напиши итог для человека: что сделано, что не сделано и почему, как проверено. Новые задачи создавай, только если без них цель не достигнута. В конце ответа дай сообщение коммита итога (Conventional Commits) в блоке ```commit```.",
  },
  en: {
    acceptance: "Acceptance criteria",
    checks: "Checks",
    returned: "The task was returned for more work. Last log entry:",
    fixed: "The fixes for your remarks are done. Review the work again against the same acceptance criteria and checks, and separately: are the previous remarks fixed.",
    goal: "All plan tasks are closed. Results:",
    discuss:
      "## Discussion first\nThis is a goal that will be planned later. We are discussing it now: ask clarifying questions, suggest options, study the project code. Do not create tasks or change files until I ask you to make the plan.",
    plan: "The discussion is over, make the plan from it.",
    result:
      "Check the overall result in the goal working folder and write the result for a human: what is done, what is not and why, how it was checked. Create new tasks only if the goal is not reached without them. End your reply with the result commit message (Conventional Commits) in a ```commit``` block.",
  },
}

/** Первый ход сессии цели: постановка и режим обсуждения (задач пока не создавать). */
export function discussPrompt(task: Task, text: string, lang: Lang): string {
  const s = parseSections(text)
  return [`# ${task.id}: ${task.title}`, s.statement, HEADS[lang].discuss].filter((x) => x.trim()).join("\n\n")
}

/** Первый ход новой попытки: инструкция роли, постановка, критерии, проверки, как сообщить исход. */
export function attemptPrompt(task: Task, text: string, role: Role, n: number, lang: Lang): string {
  const s = parseSections(text)
  const h = HEADS[lang]
  const body = [`# ${task.id}: ${task.title}`, s.statement]
  if (s.acceptance) body.push(`## ${h.acceptance}\n${s.acceptance}`)
  if (s.checks) body.push(`## ${h.checks}\n${s.checks}`)
  body.push(outcomeText(lang, task, n))
  return firstPrompt(role, body.filter((x) => x.trim()).join("\n\n"))
}

/**
 * Ход попытки в прежней сессии: замечания человека, итоги подзадач цели (у цели новой версии:
 * просьба написать итог), у проверки: итоги задач доработки (`children`), или, после обсуждения,
 * просьба составить план (`role`: инструкция).
 */
export function resumePrompt(task: Task, text: string, children: Task[], n: number, lang: Lang, role?: Role): string {
  const h = HEADS[lang]
  let head: string
  if (task.kind === "goal" && !children.length && isFlowGoal(task)) {
    head = [h.plan, role?.instruction.trim()].filter(Boolean).join("\n\n")
  } else if (task.kind === "goal" && children.length) {
    head = [h.goal, ...children.map((c) => `- ${c.id} ${c.title} (${c.status})${currentAttempt(c)?.summary ? `: ${currentAttempt(c)?.summary}` : ""}`)].join("\n")
    if (isFlowGoal(task)) return `${head}\n\n${h.result}`
  } else if (isReview(task) && children.length) {
    head = [h.fixed, ...children.map((c) => `- ${c.id} ${c.title} (${c.status})${currentAttempt(c)?.summary ? `: ${currentAttempt(c)?.summary}` : ""}`)].join("\n")
  } else {
    head = `${h.returned} ${parseSections(text).journal.at(-1) ?? ""}`.trim()
  }
  return `${head}\n\n${outcomeText(lang, task, n)}`
}

export class Dispatcher {
  private readonly o: DispatcherOptions
  private readonly lang: Lang
  private texts = new Map<string, string>()
  private tasks = new Map<string, Task>()
  private live = new Map<string, Live>()
  private running: Promise<void> | null = null
  private again = false
  private disposed = false
  private actions: Action[] = []
  private creations: Creation[] = []
  private discussions: Discussion[] = []
  private fixRequests: FixRequest[] = []
  private loaded = false

  constructor(options: DispatcherOptions) {
    this.o = options
    this.lang = options.lang ?? "ru"
  }

  /** Задачи по последнему проходу (для доски). */
  list(): Task[] {
    return [...this.tasks.values()]
  }

  /** Первый проход уже прочитал папку задач. */
  get ready(): boolean {
    return this.loaded
  }

  /** Текст файла задачи по последнему проходу (постановка, критерии, журнал для доски). */
  textOf(id: string): string | null {
    return this.texts.get(id) ?? null
  }

  /** Попытка задачи, за которой диспетчер следит сейчас: ключ сессии. */
  sessionOf(id: string): string | null {
    return this.live.get(id)?.key ?? null
  }

  /**
   * Действие человека (кнопка доски): шаг машины состояний над свежим текстом файла, внутри
   * прохода (с записью диспетчера не пересекается). Недопустимый переход: ошибка `TransitionError`.
   */
  act(id: string, fn: Action["fn"]): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("dispatcher disposed"))
    return new Promise((done, fail) => {
      this.actions.push({ id, fn, done, fail })
      void this.tick()
    })
  }

  /**
   * Новая задача или цель человека: файл со следующим свободным id (занятый путь: следующий
   * номер), внутри прохода. `ready`: сразу в очередь (цель: планировщик начнёт план), `backlog`:
   * в «План». Ответ: id задачи.
   */
  create(spec: NewTaskSpec, status: "backlog" | "ready", idea = false): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("dispatcher disposed"))
    return new Promise((done, fail) => {
      this.creations.push({ spec, status, idea, done, fail })
      void this.tick()
    })
  }

  /**
   * «Обсудить» цель: сессия цели с планировщиком (уже открыта и жива: она же) в папке цели и
   * первый ход с постановкой в режиме обсуждения. Ход идёт в фоне, за ним диспетчер не следит:
   * цель остаётся в «Плане», пока человек не попросит составить план. Ответ: ключ сессии.
   */
  discuss(id: string): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("dispatcher disposed"))
    return new Promise((done, fail) => {
      this.discussions.push({ id, done, fail })
      void this.tick()
    })
  }

  /**
   * «На доработку» (проверка на «Проверке»): новая задача исполнителя с замечаниями в цели
   * проверки, сразу в очереди; проверка ждёт её и повторится в той же сессии. Ответ: id задачи.
   */
  requestFixes(id: string, remarks: string): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("dispatcher disposed"))
    return new Promise((done, fail) => {
      this.fixRequests.push({ id, remarks, done, fail })
      void this.tick()
    })
  }

  dispose() {
    this.disposed = true
    for (const f of this.fixRequests.splice(0)) f.fail(new Error("dispatcher disposed"))
    for (const a of this.actions.splice(0)) a.fail(new Error("dispatcher disposed"))
    for (const c of this.creations.splice(0)) c.fail(new Error("dispatcher disposed"))
    for (const x of this.discussions.splice(0)) x.fail(new Error("dispatcher disposed"))
  }

  private async add(spec: NewTaskSpec, status: "backlog" | "ready", idea: boolean): Promise<string> {
    const d = this.now()
    const entry: JournalEntry = { kind: "created", queued: status === "ready", idea, goal: spec.kind === "goal" && !!spec.commits }
    const journal = [journalText(entry, `${pad(d.getHours())}:${pad(d.getMinutes())}`, this.lang)]
    let id = nextTaskId(this.tasks.keys())
    for (let i = 0; i < 20; i++) {
      const text = renderNewTask(id, spec, status, journal, this.lang)
      if (await this.o.io.create(taskPath(id), text)) {
        this.texts.set(id, text)
        this.tasks.set(id, parseTask(text, id))
        this.o.onChange?.()
        return id
      }
      id = nextTaskId([...this.tasks.keys(), id])
    }
    throw new Error("no free task id")
  }

  /** Проход; во время прохода: ещё один после него. Ответ: когда проходы кончились. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      do {
        this.again = false
        try {
          await this.pass()
        } catch (e) {
          this.o.onError?.(e)
        }
      } while (this.again && !this.disposed)
      this.running = null
    })()
    return this.running
  }

  private now(): Date {
    return this.o.now?.() ?? new Date()
  }

  private async pass() {
    if (this.disposed) return
    await this.load()
    this.loaded = true
    this.o.onChange?.()
    for (const c of this.creations.splice(0)) {
      try {
        c.done(await this.add(c.spec, c.status, c.idea))
      } catch (e) {
        c.fail(e)
      }
    }
    for (const a of this.actions.splice(0)) {
      try {
        const task = this.tasks.get(a.id)
        if (!task) throw new Error(`task ${a.id} not found`)
        await this.apply(task, a.fn(task))
        a.done()
      } catch (e) {
        a.fail(e)
      }
    }
    for (const x of this.discussions.splice(0)) {
      try {
        x.done(await this.openDiscussion(x.id))
      } catch (e) {
        x.fail(e)
      }
    }
    for (const f of this.fixRequests.splice(0)) {
      try {
        const task = this.tasks.get(f.id)
        if (!task) throw new Error(`task ${f.id} not found`)
        f.done(await this.fixes(task, f.remarks, false))
      } catch (e) {
        f.fail(e)
      }
    }
    for (const id of [...this.live.keys()]) {
      const s = this.tasks.get(id)?.status
      if (s !== "running" && s !== "waiting") this.live.delete(id)
    }
    // Сессия цели пишет задачи плана и в обсуждении, и после итога (человек продолжил в чате).
    for (const t of [...this.tasks.values()]) if (t.status === "running" || t.status === "waiting" || (isFlowGoal(t) && t.status !== "done" && t.status !== "failed")) await this.events(t.id)
    for (const t of [...this.tasks.values()]) if (t.status === "running" || t.status === "waiting") await this.watch(t.id)
    for (const t of [...this.tasks.values()]) await this.goal(t.id)
    for (const t of [...this.tasks.values()]) await this.autoFixes(t.id)
    await this.startNext()
  }

  /**
   * Задача доработки по замечаниям проверки и проверка снова в очередь за ней. Исполнитель:
   * роль проверенных задач (кроме самой проверки), иначе `coder`; проверки: те же, что у проверки.
   */
  private async fixes(review: Task, remarks: string, auto: boolean): Promise<string> {
    if (!isReview(review) || review.status !== "review") throw new Error(this.lang === "ru" ? `${review.id} не проверка на проверке` : `${review.id} is not a review waiting for a decision`)
    if (!remarks.trim()) throw new Error(this.lang === "ru" ? "нет замечаний" : "no remarks")
    const roles = review.parents.map((p) => this.tasks.get(p)).filter((p): p is Task => !!p && !isReview(p) && p.kind !== "goal").map((p) => p.role)
    const known = new Set(this.o.roles().map((r) => r.id))
    const role = roles.find((r) => known.has(r)) ?? "coder"
    const checks = parseSections(this.texts.get(review.id) ?? "")
      .checks.split(/\r?\n/)
      .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
      .filter(Boolean)
    const goal = review.parentGoal ? this.tasks.get(review.parentGoal) : undefined
    const t = FIX_TEXT[this.lang]
    const id = await this.add(
      { title: t.title(review), body: t.body(review, remarks), role, parentGoal: review.parentGoal, workspace: goal?.workspace ?? review.workspace, acceptance: t.acceptance(review), checks },
      "ready",
      false,
    )
    await this.apply(review, requestFixes(this.tasks.get(review.id) ?? review, id, auto))
    return id
  }

  /** Последняя задача доработки проверки, закрытая после её прошлой попытки (для хода «проверь снова»). */
  private lastFix(review: Task): Task[] {
    const fix = review.fixes.length ? this.tasks.get(review.fixes[review.fixes.length - 1]) : undefined
    const prev = review.attempts[review.attempts.length - 2]
    const ended = Date.parse(fix ? (currentAttempt(fix)?.ended ?? "") : "")
    const since = Date.parse(prev?.ended ?? "")
    return fix && !Number.isNaN(ended) && (Number.isNaN(since) || ended >= since) ? [fix] : []
  }

  /** Цель с `review_fixes: auto`: вердикт «нужны доработки» сам ставит задачу (до `MAX_AUTO_FIXES` раз). */
  private async autoFixes(id: string) {
    const t = this.tasks.get(id)
    const a = t && currentAttempt(t)
    if (!t || !a || t.status !== "review" || a.outcome !== "changes_requested" || !isReview(t)) return
    const goal = t.parentGoal ? this.tasks.get(t.parentGoal) : undefined
    if (goal?.reviewFixes !== "auto" || fixRounds(t) > MAX_AUTO_FIXES) return
    try {
      await this.fixes(t, a.summary ?? "", true)
    } catch (e) {
      this.o.onError?.(e)
    }
  }

  private async load() {
    const names = await this.o.io.list()
    const seen = new Set<string>()
    for (const name of names) {
      const id = idFromFile(name)
      if (!id) continue
      const text = await this.o.io.read(taskPath(id))
      if (text === null) continue
      seen.add(id)
      this.texts.set(id, text)
      this.tasks.set(id, parseTask(text, id))
    }
    for (const id of [...this.tasks.keys()]) {
      if (seen.has(id)) continue
      this.tasks.delete(id)
      this.texts.delete(id)
      this.live.delete(id)
    }
  }

  /** Записать новое состояние задачи: только изменённые поля и строки журнала. */
  private async save(before: Task, after: Task, journal: JournalEntry[]) {
    const text = this.texts.get(before.id)
    if (text === undefined) return
    const d = this.now()
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    const next = updateTaskText(text, changedFields(before, after), journal.map((e) => journalText(e, time, this.lang)), this.lang)
    if (next !== text) await this.o.io.write(taskPath(before.id), next)
    this.texts.set(before.id, next)
    this.tasks.set(before.id, after)
    this.o.onChange?.()
  }

  /** Попытка, с номером которой пишет MCP-сервер сессии (первая попытка в этой сессии). */
  private aliasOf(task: Task): number | undefined {
    const cur = currentAttempt(task)
    if (!cur?.session) return undefined
    return task.attempts.find((a) => a.session === cur.session)?.n
  }

  private async events(id: string) {
    const task = this.tasks.get(id)
    if (!task) return
    const text = await this.o.io.read(eventsPath(id))
    if (text === null) return
    const applied = applyEvents(task, text, isoLocal(this.now()), this.aliasOf(task))
    if (applied.task.eventsApplied === task.eventsApplied && !applied.journal.length) return
    await this.save(task, applied.task, applied.journal)
    await this.plan(applied, task.id)
  }

  /**
   * Задачи и связи от планировщика: новые файлы в `backlog` с `parent_goal`. Занятый id получает
   * следующий свободный номер, ссылки на него в `parents` той же пачки правятся.
   */
  private async plan(applied: Applied, goal: string) {
    const rename = new Map<string, string>()
    const taken = () => [...this.tasks.keys(), ...rename.values()]
    for (const c of applied.creates) {
      // Занятый или не `T<n>` (свои id планировщика в `result.json`): следующий свободный номер.
      let id = !/^T\d+$/.test(c.id) || this.tasks.has(c.id) || [...rename.values()].includes(c.id) ? nextTaskId(taken()) : c.id
      for (let i = 0; i < 20; i++) {
        const parents = (c.spec.parents ?? []).map((p) => rename.get(p) ?? p)
        const text = renderNewTask(id, { ...c.spec, parents, parentGoal: goal, workspace: this.tasks.get(goal)?.workspace }, "backlog", [], this.lang)
        if (await this.o.io.create(taskPath(id), text)) {
          rename.set(c.id, id)
          this.texts.set(id, text)
          this.tasks.set(id, parseTask(text, id))
          break
        }
        id = nextTaskId([...taken(), id])
      }
    }
    for (const l of applied.links) {
      const parent = rename.get(l.parent) ?? l.parent
      const childId = rename.get(l.child) ?? l.child
      const child = this.tasks.get(childId)
      if (!child || !this.tasks.has(parent) || child.parents.includes(parent)) continue
      if (wouldCycle([...this.tasks.values()], parent, childId)) continue
      await this.save(child, { ...child, parents: [...child.parents, parent] }, [])
    }
  }

  private async apply(task: Task, step: { task: Task; journal: JournalEntry[] }) {
    if (step.task === task && !step.journal.length) return
    await this.save(task, step.task, step.journal)
  }

  /** Сессия идущей попытки: разрешения, формы, вход, падение, конец хода. */
  private async watch(id: string) {
    let task = this.tasks.get(id)
    const a = task && currentAttempt(task)
    if (!task || !a || !isLive(task, a.n)) return
    // Ждёт человека без сессии (нет модели у Hermes до создания): следить не за чем.
    if (!a.session && task.status === "waiting") return
    let live = this.live.get(id)
    const view = a.session ? this.o.agents.view(a.session) : null
    // Агент ещё запускается или лента грузится: судить о сессии рано.
    if (view?.pending) return
    if (!view || !view.connected) {
      // Процесс агента упал или сессия потеряна: новая попытка (до 3), затем `failed`.
      this.live.delete(id)
      await this.apply(task, crash(task, isoLocal(this.now())))
      return
    }
    if (!live) {
      // Попытка от прежнего процесса диспетчера: следить с этого места.
      live = { key: a.session!, cwd: this.o.agents.cwdOf?.(a.session!) ?? a.worktree ?? this.o.project, turnDone: false, sawRunning: view.running, sessionWait: false, answered: new Set() }
      this.live.set(id, live)
      if (!view.running && task.status === "running") live.turnDone = true
    }
    if (view.running) live.sawRunning = true
    for (const p of view.permissions) {
      if (!isOwnTool(p) || live.answered.has(p.requestId)) continue
      const allow = p.options.find((o) => o.kind === "allow_once") ?? p.options.find((o) => o.kind.startsWith("allow"))
      if (!allow) continue
      live.answered.add(p.requestId)
      await this.o.agents.answerPermission(live.key, p.requestId, allow.optionId)
    }
    const other = view.permissions.find((p) => !live.answered.has(p.requestId) && !isOwnTool(p))
    const reason = other ? `${this.lang === "ru" ? "разрешение" : "permission"}: ${other.title}` : view.forms[0] ? `${this.lang === "ru" ? "вопрос" : "question"}: ${view.forms[0].title}` : view.needsLogin ? (this.lang === "ru" ? "нужен вход" : "sign-in needed") : null
    if (reason) {
      live.sessionWait = true
      await this.apply(task, block(task, reason))
      return
    }
    if (task.status === "waiting" && live.sessionWait) {
      live.sessionWait = false
      await this.apply(task, resume(task))
    } else if (task.status === "waiting" && view.running && !live.sessionWait) {
      // `task_block`, затем человек ответил в чате: начался новый ход.
      await this.apply(task, resume(task))
      live.turnDone = false
    }
    // Ход, начатый не диспетчером (ответ человека в чате): конец виден по `running`.
    if (live.sawRunning && !view.running) live.turnDone = true
    if (!live.turnDone || view.running) return
    // Ход кончился: последние события, затем `result.json`; исхода нет: на проверку.
    await this.events(id)
    task = this.tasks.get(id)!
    if (isLive(task, a.n) && task.status === "running") {
      let e: QueueEvent[] = []
      for (const path of [resultFile(id), LEGACY_RESULT_FILE]) {
        const json = await this.o.io.readIn(live.cwd, path)
        // Только файл этой попытки: номер агент берёт из постановки, там всегда текущий. Файл
        // прошлой попытки (та же сессия, «На доработку», итог цели) иначе применился бы снова:
        // старый вердикт или задачи старого плана. Поправка `aliasOf` нужна лишь событиям MCP.
        e = json === null ? [] : resultEvents(json, task).filter((x) => x.attempt === a.n)
        if (e.length) break
      }
      if (e.length) {
        const applied = applyEvent(task, e, isoLocal(this.now()))
        await this.apply(task, applied)
        await this.plan(applied, id)
      }
    }
    task = this.tasks.get(id)!
    if (isLive(task, a.n) && task.status === "running") {
      // Цель без исхода: план готов, если задачи плана ждут одобрения; все задачи цели закрыты:
      // это был ход итога.
      const kids = task.kind === "goal" ? [...this.tasks.values()].filter((t) => t.parentGoal === id) : []
      const planned = kids.filter((t) => t.status === "backlog").length
      const result = isFlowGoal(task) && kids.length > 0 && kids.every((t) => t.status === "done" || t.status === "failed")
      await this.apply(task, turnEnded(task, isoLocal(this.now()), view.lastReply, planned, result))
    }
    task = this.tasks.get(id)!
    if (!isLive(task, a.n)) this.live.delete(id)
  }

  /** Цель с закрытыми подзадачами снова у планировщика (в той же сессии). */
  private async goal(id: string) {
    const g = this.tasks.get(id)
    if (!g || g.kind !== "goal") return
    const children = [...this.tasks.values()].filter((t) => t.parentGoal === id)
    if (goalReturnDue(g, children)) await this.apply(g, returnGoal(g))
  }

  private agentOf = (t: Task): string | null => {
    const r = resolveRole(t, this.o.roles())
    return "error" in r ? null : r.agent
  }

  private async startNext() {
    for (const t of pickNext([...this.tasks.values()], this.o.limits(), this.agentOf)) {
      if (this.disposed) return
      await this.start(t.id)
    }
  }

  /**
   * Папка цели новой версии: уже известная (`dir`), папка проекта или worktree цели (создаётся при
   * первой нужде и записывается в цель вместе с веткой).
   */
  private async goalDir(id: string): Promise<string> {
    const g = this.tasks.get(id)
    if (!g) return this.o.project
    if (g.dir) return g.dir
    if (g.workspace !== "worktree") return this.o.project
    const w = await this.o.io.goalWorktree(id)
    await this.save(g, { ...g, dir: w.path, branch: w.branch }, [])
    return w.path
  }

  /** Рабочая папка новой попытки и worktree для записи в попытку (`null`: папка проекта). */
  private async folder(task: Task, n: number, reuse: string | null): Promise<string | null> {
    const goal = task.parentGoal ? this.tasks.get(task.parentGoal) : undefined
    if (isFlowGoal(task) || (goal && isFlowGoal(goal))) {
      const dir = await this.goalDir(isFlowGoal(task) ? task.id : goal!.id)
      return dir === this.o.project ? null : dir
    }
    // Прежняя версия: планировщик цели в папке проекта; `workspace` цели: рабочая папка её задач.
    if (task.workspace === "worktree" && task.kind !== "goal") {
      const prev = currentAttempt(task)
      return reuse && prev?.worktree ? prev.worktree : await this.o.io.worktree(task.id, n)
    }
    return null
  }

  /** Новая сессия задачи с сервером задач, моделью и уровнем роли. `missing`: нет модели у агента. */
  private async openSession(task: Task, r: Resolved, cwd: string, n: number): Promise<{ key: string | null; missing: { category: string; value: string } | null }> {
    const want = { model: r.model, effort: r.effort }
    const form = this.o.agents.formConfig(r.agent)
    let config: Record<string, string> | undefined
    let missing: { category: string; value: string } | null = null
    if (form) {
      const s = configSteps(form, want)
      missing = s.missing
      config = Object.fromEntries(s.steps.map((x) => [x.configId, x.value]))
    }
    const tasks: TaskMcp = { project: this.o.project, task: task.id, attempt: n, tools: task.kind === "goal" ? "planner" : "worker" }
    let key: string | null = null
    if (!missing) key = await this.o.agents.create(r.agent, cwd, { title: `${task.id}: ${task.title}`, config, tasks })
    if (key && !form) {
      const s = configSteps(this.o.agents.configOptions(key), want)
      missing = s.missing
      for (const x of s.steps) await this.o.agents.setConfig(key, x.configId, x.value)
    }
    return { key, missing }
  }

  /** «Обсудить»: сессия цели (живая: она же) и первый ход в режиме обсуждения. */
  private async openDiscussion(id: string): Promise<string> {
    let goal = this.tasks.get(id)
    if (!goal || goal.kind !== "goal") throw new Error(`goal ${id} not found`)
    if (goal.session && this.o.agents.view(goal.session)?.connected) return goal.session
    const r = resolveRole(goal, this.o.roles())
    if ("error" in r) throw new Error(this.lang === "ru" ? `у роли ${r.role} не выбран агент` : `the role ${r.role} has no agent`)
    const cwd = (await this.folder(goal, 1, null)) ?? this.o.project
    goal = this.tasks.get(id)!
    const { key, missing } = await this.openSession(goal, r, cwd, (currentAttempt(goal)?.n ?? 0) + 1)
    if (!key) throw new Error(this.lang === "ru" ? "агент не запустился" : "the agent did not start")
    await this.apply(goal, discussion(goal, key))
    if (missing) this.o.onError?.(new Error(`${missing.category === "model" ? (this.lang === "ru" ? "нет модели" : "no model") : this.lang === "ru" ? "нет уровня" : "no level"} ${missing.value}`))
    const text = this.texts.get(id) ?? ""
    void this.o.agents.turn(key, discussPrompt(goal, text, this.lang)).catch((e) => this.o.onError?.(e))
    return key
  }

  private async start(id: string) {
    let task = this.tasks.get(id)
    if (!task) return
    const r = resolveRole(task, this.o.roles())
    if ("error" in r) return
    const text = this.texts.get(id) ?? ""
    const n = (currentAttempt(task)?.n ?? 0) + 1
    const at = isoLocal(this.now())
    const reuse = reuseSession(task)
    let cwd = this.o.project
    let worktree: string | null = null
    let key: string | null = null
    let missing: { category: string; value: string } | null = null
    let model = r.model
    try {
      worktree = await this.folder(task, n, reuse)
      task = this.tasks.get(id)!
      if (worktree) cwd = worktree
      if (reuse && this.o.agents.view(reuse)?.connected) {
        key = reuse
      } else {
        // Сессия цели: в ней же весь путь цели, поэтому в MCP номер первой её попытки.
        ;({ key, missing } = await this.openSession(task, r, cwd, n))
      }
      // Роль модель не задаёт: в попытку пишется модель сессии (по умолчанию у агента).
      if (!model && key) model = currentModel(this.o.agents.configOptions(key)) ?? currentModel(this.o.agents.formConfig(r.agent) ?? [])
    } catch (e) {
      this.o.onError?.(e)
    }
    // Цель запомнила сессию: дальше весь её путь идёт в ней (новая сессия, если прежняя потеряна).
    const startedFrom = key && isFlowGoal(task) && task.session !== key ? { ...task, session: key } : task
    const started = startAttempt(startedFrom, { agent: r.agent, model, session: key, worktree, started: at })
    await this.apply(task, started)
    const cur = this.tasks.get(id)!
    if (missing) {
      const what = missing.category === "model" ? (this.lang === "ru" ? "нет модели" : "no model") : this.lang === "ru" ? "нет уровня" : "no level"
      await this.apply(cur, block(cur, `${what} ${missing.value}`))
      return
    }
    if (!key) {
      await this.apply(cur, crash(cur, isoLocal(this.now())))
      return
    }
    const live: Live = { key, cwd: (key === reuse && this.o.agents.cwdOf?.(key)) || cwd, turnDone: false, sawRunning: false, sessionWait: false, answered: new Set() }
    this.live.set(id, live)
    // Цель: её задачи; проверка после доработки: последняя задача доработки, если она закрылась
    // после прошлой попытки проверки (иначе проверку вернул человек, и ход о его замечании).
    const children = cur.kind === "goal" ? [...this.tasks.values()].filter((t) => t.parentGoal === id) : isReview(cur) ? this.lastFix(cur) : []
    const prompt = key === reuse ? resumePrompt(cur, text, children, n, this.lang, r.role) : attemptPrompt(cur, text, r.role, n, this.lang)
    // Ход идёт в фоне: проход не ждёт его конца, конец хода будит следующий проход.
    void this.o.agents
      .turn(key, prompt)
      .catch((e) => {
        this.o.onError?.(e)
        return false
      })
      .then(() => {
        if (this.live.get(id) === live) live.turnDone = true
        if (!this.disposed) void this.tick()
      })
  }
}
