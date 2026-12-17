/**
 * Страница «Задачи» в пространстве «Агенты» (план `docs/plans/agent-queue.md`, макеты v1 и
 * «Цели» v1): слева список целей проекта по стадиям (в работе, идеи, закрытые) и задачи без цели,
 * справа доска выбранной цели (шапка с папкой цели и путём стадий, «Итог», колонки её задач) или
 * все цели полосами. Карточки и панель карточки поверх доски (попытки, «Открыть сессию»,
 * изменения и diff, журнал, кнопки по статусу, смена роли, агента и модели). Состояние и
 * действия: `QueueHost`.
 */
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useFormatDate, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, FileTextIcon, FolderPlusIcon, PauseIcon, PlayIcon, PlusIcon, SettingsIcon, SlidersHorizontalIcon, XIcon } from "lucide-react"

import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Textarea } from "@nakama/agent-chat/ui/textarea.tsx"
import { Markdown } from "@nakama/agent-chat/markdown.tsx"
import { actionsFor, cardState, childrenOf, GOAL_STAGES, goalGroups, goalProgress, goalResult, goalStage, layoutBoard, looseTasks, planToRun, type CardState, type TaskAction } from "./queue/board.ts"
import { TASKS_DIR } from "./queue/dispatcher.ts"
import type { AttemptChanges, BoardView, ChangedFile, QueueHost } from "./queue/host.ts"
import { needsYou } from "./queue/schedule.ts"
import { currentAttempt, isReview } from "./queue/state.ts"
import { isFlowGoal, parseSections, type Attempt, type Task } from "./queue/task.ts"
import { NewGoalDialog, NewTaskDialog } from "./tasks-dialogs.tsx"
import { ProjectSettingsDialog } from "./project-settings.tsx"
import type { AgentsStore } from "./store.ts"

type T = ReturnType<typeof useT>

const fullHeight = "h-[calc(100svh-var(--app-header)-2rem)]"

function useHost(host: QueueHost) {
  useSyncExternalStore(host.subscribe, () => host.revision)
}

/** Минуты в карточке «В работе» обновляются раз в полминуты. */
function useNow(ms = 30_000): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

function Chip({ children, strong, testId }: { children: ReactNode; strong?: boolean; testId?: string }) {
  return (
    <span className={cn("max-w-full truncate rounded-full border px-1.5 text-[11px] leading-4", strong ? "text-foreground" : "text-muted-foreground")} data-testid={testId}>
      {children}
    </span>
  )
}

/** Строка состояния карточки и её цвет. */
function stateText(t: T, s: CardState, when: (iso: string | null) => string): { text: string; tone: "muted" | "warn" | "err" | "ok" } {
  switch (s.key) {
    case "running":
      return { text: t("tasks.state.running", { minutes: s.minutes }), tone: "muted" }
    case "waiting":
      return { text: t("tasks.state.waiting", { reason: s.reason }), tone: "warn" }
    case "queued":
      return { text: t("tasks.state.queued"), tone: "muted" }
    case "after":
      return { text: t("tasks.state.after", { ids: s.ids }), tone: "muted" }
    case "projectBusy":
      return { text: t("tasks.state.projectBusy", { id: s.id }), tone: "muted" }
    case "noAgent":
      return { text: t("tasks.state.noAgent", { role: s.role }), tone: "warn" }
    case "review":
      return { text: t(`tasks.outcome.${s.outcome}`), tone: s.outcome === "complete" || s.outcome === "planned" ? "ok" : s.outcome === "failed" ? "err" : "warn" }
    case "done":
      return { text: t("tasks.state.done", { when: when(s.ended) }), tone: "muted" }
    case "failed":
      return { text: [t("tasks.state.failed", { attempts: s.attempts }), s.summary].filter(Boolean).join(": "), tone: "err" }
    case "plan":
      return { text: t("tasks.state.plan"), tone: "muted" }
  }
}

const TONE = { muted: "text-muted-foreground", warn: "text-warning", err: "text-destructive", ok: "text-success" } as const

function TaskCard({ ctx, host, project, task, all, selected, onSelect, now }: { ctx: PluginContext; host: QueueHost; project: string; task: Task; all: Task[]; selected: boolean; onSelect: (id: string) => void; now: Date }) {
  const t = useT(ctx)
  const format = useFormatDate(ctx)
  const a = currentAttempt(task)
  const agent = a?.agent ?? task.agent ?? host.agentOf(project, task)
  const model = a?.model ?? task.model
  const agentLine = [host.agentName(agent), model].filter(Boolean).join(" · ")
  const when = (iso: string | null) => {
    const ms = Date.parse(iso ?? "")
    return Number.isNaN(ms) ? "" : format(ms, "compact")
  }
  const st = stateText(t, cardState(task, all, now, (x) => host.agentOf(project, x)), when)
  const showParents = task.status === "backlog" && task.parents.length > 0
  return (
    <button
      type="button"
      onClick={() => onSelect(task.id)}
      className={cn("flex w-full min-w-0 flex-col gap-1 rounded-lg border bg-card px-2 py-1.5 text-left text-xs hover:bg-accent/40", selected && "ring-2 ring-ring")}
      data-task={task.id}
      data-status={task.status}
      aria-pressed={selected}
    >
      <span className="font-mono text-[11px] text-muted-foreground">
        {task.id}
        {a && task.attempts.length > 1 && (task.status === "running" || task.status === "waiting") ? ` · ${t("tasks.attemptN", { n: a.n })}` : ""}
        {task.kind === "goal" ? ` · ${t("tasks.goal")}` : ""}
      </span>
      <span className="line-clamp-3 font-medium leading-snug">{task.title || task.id}</span>
      <span className="flex min-w-0 flex-wrap gap-1">
        <Chip strong>{task.role}</Chip>
        {agentLine && task.status !== "backlog" && <Chip>{agentLine}</Chip>}
        {showParents && <Chip>{t("tasks.after", { ids: task.parents.join(", ") })}</Chip>}
      </span>
      {task.status !== "backlog" && (
        <span className={cn("line-clamp-2 text-[11px]", TONE[st.tone])} data-card-state={st.tone}>
          {st.text}
        </span>
      )}
      {isReview(task) && task.status === "review" && <ReviewEdits ctx={ctx} host={host} project={project} task={task} short />}
    </button>
  )
}

/**
 * Предупреждение: после проверки в рабочей папке незакоммиченные изменения (проверяющий не должен
 * править файлы; они уйдут исполнителю доработки или в коммит при «Принять»). Нет изменений: ничего.
 */
function ReviewEdits({ ctx, host, project, task, short }: { ctx: PluginContext; host: QueueHost; project: string; task: Task; short?: boolean }) {
  const t = useT(ctx)
  const { data } = useChanges(host, project, task)
  const count = data?.files.length ?? 0
  if (!count) return null
  return short ? (
    <span className="line-clamp-2 text-[11px] text-warning" data-testid="review-edits" data-count={count}>
      {t("tasks.fixes.editsShort", { count })}
    </span>
  ) : (
    <p className="rounded-md border border-warning/50 px-2 py-1.5 text-warning" data-testid="review-edits" data-count={count}>
      {t("tasks.fixes.edits", { count })}
    </p>
  )
}

function Column({ id, title, count, children }: { id: string; title: string; count: number; children: ReactNode }) {
  return (
    <div className="flex min-w-28 flex-1 basis-0 flex-col gap-1.5" data-column={id}>
      <div className="flex items-center gap-1.5 px-0.5 text-xs font-semibold text-muted-foreground">
        {title} <span className="font-normal">{count}</span>
      </div>
      {children}
    </div>
  )
}

/** Изменения рабочей папки текущей попытки (файлы со счётчиками); перечитываются при смене попытки и статуса. */
function useChanges(host: QueueHost, project: string, task: Task): { data: AttemptChanges | null; error: string | null } {
  const a = currentAttempt(task)
  const [got, setGot] = useState<{ key: string; data: AttemptChanges | null; error: string | null } | null>(null)
  const key = `${task.id}:${a?.n ?? 0}:${task.status}:${task.attempts.length}`
  useEffect(() => {
    let alive = true
    host.changes(project, task).then(
      (data) => alive && setGot({ key, data, error: null }),
      (e: unknown) => alive && setGot({ key, data: null, error: e instanceof Error ? e.message : String(e) }),
    )
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- перечитать при смене попытки и статуса
  }, [host, project, key])
  return got?.key === key ? { data: got.data, error: got.error } : { data: null, error: null }
}

/** Изменения попытки: файлы со счётчиками и diff по щелчку. */
function Changes({ ctx, host, task, data, error, mergeHint }: { ctx: PluginContext; host: QueueHost; task: Task; data: AttemptChanges | null; error: string | null; mergeHint: boolean }) {
  const t = useT(ctx)
  const a = currentAttempt(task)
  const [open, setOpen] = useState<string | null>(null)
  const [diff, setDiff] = useState<string>("")
  if (!a) return <p className="text-muted-foreground">{t("tasks.panel.noAttempts")}</p>
  const toggle = (f: ChangedFile) => {
    if (open === f.path) return setOpen(null)
    setOpen(f.path)
    setDiff("")
    if (data) void host.diff(data.dir, f.status).then(setDiff, () => setDiff(""))
  }
  return (
    <Section title={t("tasks.panel.changes", { n: a.n })} testId="task-changes">
      {error && <p className="text-xs text-destructive">{t("tasks.panel.changesError", { reason: error })}</p>}
      {!data && !error && <Spinner className="size-4" />}
      {data && !data.files.length && <p className="text-xs text-muted-foreground">{t("tasks.panel.noChanges")}</p>}
      {data && data.files.length > 0 && (
        <div className="flex flex-col gap-0.5 font-mono text-[11px]">
          {data.files.map((f) => (
            <div key={f.path} className="flex flex-col">
              <button type="button" className="flex min-w-0 items-center gap-1.5 rounded px-1 text-left hover:bg-accent/50" onClick={() => toggle(f)} data-change-file={f.path} aria-expanded={open === f.path}>
                <span className="shrink-0 text-success">+{f.added}</span>
                <span className="shrink-0 text-destructive">−{f.removed}</span>
                <span className="min-w-0 truncate">{f.path}</span>
              </button>
              {open === f.path && <DiffText text={diff} />}
            </div>
          ))}
          {data.truncated && <p className="font-sans text-xs text-muted-foreground">{t("tasks.panel.moreFiles")}</p>}
        </div>
      )}
      {mergeHint && a.worktree && <p className="text-[11px] text-muted-foreground">{t("tasks.panel.mergeHint", { branch: `nakama/${task.id}-a${firstAttemptOfWorktree(task, a)}` })}</p>}
    </Section>
  )
}

/** Номер попытки, создавшей worktree (продолженная попытка живёт в worktree первой). */
function firstAttemptOfWorktree(task: Task, a: Attempt): number {
  return task.attempts.find((x) => x.worktree === a.worktree)?.n ?? a.n
}

function DiffText({ text }: { text: string }) {
  if (!text) return <Spinner className="m-1 size-3.5" />
  return (
    <pre className="my-1 max-h-[50vh] overflow-auto rounded border bg-muted/30 p-1.5 text-[11px] leading-4" data-testid="task-diff">
      {text.split("\n").map((l, i) => (
        <div key={i} className={cn(l.startsWith("+") && !l.startsWith("+++") ? "text-success" : l.startsWith("-") && !l.startsWith("---") ? "text-destructive" : l.startsWith("@@") ? "text-muted-foreground" : "")}>
          {l || " "}
        </div>
      ))}
    </pre>
  )
}

function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section className="flex flex-col gap-1" data-testid={testId}>
      <h3 className="text-xs font-semibold">{title}</h3>
      {children}
    </section>
  )
}

/** Выпадающий выбор в шапке панели (меню у кнопки). */
function Pick({ label, onOpen, testId, className }: { label: string; onOpen: (e: MouseEvent<HTMLElement>) => void; testId: string; className?: string }) {
  return (
    <Button variant="outline" size="xs" className={cn("max-w-40", className)} onClick={onOpen} data-testid={testId}>
      <span className="truncate">{label}</span>
      <ChevronDownIcon />
    </Button>
  )
}

export type PanelTab = "statement" | "changes" | "attempts" | "journal"
const PANEL_TABS: PanelTab[] = ["statement", "changes", "attempts", "journal"]

/**
 * Подробности задачи: диалог по центру поверх доски (макет «Задача: диалог» v1, вариант B). Шапка:
 * id, статус, цель и зависимости, ◀ ▶ к соседним задачам колонки, файл задачи; заголовок, роль,
 * агент, модель. Разделы вкладками (постановка, изменения, попытки, журнал): большой diff не
 * лежит перед глазами, пока его не открыли. Внизу замечание и кнопки статуса. Esc, ✕ или щелчок
 * по затемнению закрывают.
 */
function TaskPanel({
  ctx,
  host,
  project,
  task,
  tab,
  onTab,
  prev,
  next,
  onGo,
  onClose,
}: {
  ctx: PluginContext
  host: QueueHost
  project: string
  task: Task
  tab: PanelTab
  onTab: (t: PanelTab) => void
  prev: string | null
  next: string | null
  onGo: (id: string) => void
  onClose: () => void
}) {
  const t = useT(ctx)
  const format = useFormatDate(ctx)
  const box = useRef<HTMLDivElement>(null)
  // Проверка вернула работу: поле сразу с её замечаниями («На доработку» отправит их, можно править).
  const verdict = isReview(task) && task.status === "review" && currentAttempt(task)?.outcome === "changes_requested" ? (currentAttempt(task)?.summary ?? "") : ""
  const [remark, setRemark] = useState(verdict)
  const [busy, setBusy] = useState(false)
  const text = host.textOf(project, task.id) ?? ""
  const s = useMemo(() => parseSections(text), [text])
  const roles = host.roles(project)
  const role = roles.find((r) => r.id === task.role)
  const agent = task.agent ?? role?.agent ?? null
  const models = host.modelChoices(agent)
  const modelsState = host.modelsState(agent)
  const changes = useChanges(host, project, task)
  useEffect(() => {
    if (agent && modelsState.state === "unknown") void host.loadModels(agent)
  }, [host, agent, modelsState.state])
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    box.current?.focus()
    return () => opener?.focus?.()
  }, [])
  const menu = (e: MouseEvent<HTMLElement>, items: MenuItem[]) => ctx.ui.contextMenu(e, items)
  const roleMenu = (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      roles.map((r) => ({ label: r.id, checked: r.id === task.role, onSelect: () => void host.reassign(project, task.id, { role: r.id }) })),
    )
  const agentMenu = (e: MouseEvent<HTMLElement>) =>
    menu(e, [
      { label: role?.agent ? t("tasks.panel.byRoleValue", { value: host.agentName(role.agent) }) : t("tasks.panel.byRole"), checked: !task.agent, onSelect: () => void host.reassign(project, task.id, { agent: null }) },
      { type: "separator" },
      ...host.agentChoices().map((a) => ({ label: a.name, checked: task.agent === a.id, onSelect: () => void host.reassign(project, task.id, { agent: a.id }) })),
    ])
  const modelMenu = (e: MouseEvent<HTMLElement>) => {
    const byRole = !task.agent || task.agent === role?.agent ? role?.model : null
    const items: MenuItem[] = [{ label: byRole ? t("tasks.panel.byRoleValue", { value: byRole }) : t("tasks.panel.default"), checked: !task.model, onSelect: () => void host.reassign(project, task.id, { model: null }) }]
    if (models.length) items.push({ type: "separator" }, ...models.map((m) => ({ label: m.name || m.value, checked: task.model === m.value, onSelect: () => void host.reassign(project, task.id, { model: m.value }) })))
    else items.push({ label: modelsState.state === "failed" ? (modelsState.error ?? "") : t("tasks.panel.modelsUnknown"), disabled: true, onSelect: () => {} })
    menu(e, items)
  }

  const run = async (action: TaskAction) => {
    setBusy(true)
    try {
      await host.act(project, task.id, action, remark)
      if (action === "comment" || action === "return" || action === "reject" || action === "fixes") setRemark("")
    } finally {
      setBusy(false)
    }
  }
  const actions = actionsFor(task)
  const when = (iso: string | null) => {
    const ms = Date.parse(iso ?? "")
    return Number.isNaN(ms) ? "" : format(ms, "compact")
  }
  const attemptLine = (a: Attempt) => {
    const outcome = a.outcome ? t(`tasks.outcome.${a.outcome}`) : t("tasks.outcome.running")
    return [outcome, host.agentName(a.agent), a.model, when(a.started)].filter(Boolean).join(" · ")
  }
  const agentLabel = task.agent ? (host.agentName(task.agent) ?? task.agent) : role?.agent ? (host.agentName(role.agent) ?? role.agent) : t("tasks.panel.byRole")
  const modelLabel = task.model ?? (!task.agent || task.agent === role?.agent ? role?.model : null) ?? t("tasks.panel.default")
  const danger = (a: TaskAction) => a === "reject" || a === "stop"
  const primary = (a: TaskAction) => a === actions[0] && (a === "accept" || a === "approve" || a === "retry" || a === "fixes")
  const goal = task.parentGoal ? host.tasks(project).find((x) => x.id === task.parentGoal) : undefined
  // Задача цели новой версии живёт в папке цели: своей ветки попытки у неё нет.
  const mergeHint = !(goal && isFlowGoal(goal))
  const count: Record<PanelTab, number | null> = {
    statement: null,
    changes: changes.data ? changes.data.files.length : null,
    attempts: task.attempts.length,
    journal: s.journal.length,
  }
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation()
      onClose()
    }
  }
  const md = (body: string) => (
    <div className="text-muted-foreground [&_p]:my-1">
      <Markdown ctx={ctx} text={body} />
    </div>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()} data-testid="task-dialog-overlay">
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`${task.id} ${task.title}`}
        className="flex h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border bg-background shadow-xl outline-none"
        onKeyDown={onKey}
        data-testid="task-panel"
        data-task={task.id}
        data-status={task.status}
        data-tab={tab}
      >
        <div className="flex shrink-0 flex-col gap-1.5 border-b px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="font-mono text-xs text-muted-foreground">{task.id}</span>
            <Chip>{t(`tasks.status.${task.status}`)}</Chip>
            {task.parentGoal && <Chip>{`${t("tasks.panel.goal")} ${task.parentGoal}${goal ? ` · ${goal.title}` : ""}`}</Chip>}
            {task.parents.length > 0 && <Chip>{t("tasks.after", { ids: task.parents.join(", ") })}</Chip>}
            <span className="grow" />
            <Tip content={t("tasks.panel.prev")}>
              <Button variant="ghost" size="icon-xs" aria-label={t("tasks.panel.prev")} disabled={!prev} onClick={() => prev && onGo(prev)} data-testid="task-prev">
                <ChevronLeftIcon />
              </Button>
            </Tip>
            <Tip content={t("tasks.panel.next")}>
              <Button variant="ghost" size="icon-xs" aria-label={t("tasks.panel.next")} disabled={!next} onClick={() => next && onGo(next)} data-testid="task-next">
                <ChevronRightIcon />
              </Button>
            </Tip>
            <Tip content={t("tasks.panel.openFile")}>
              <Button variant="ghost" size="icon-xs" aria-label={t("tasks.panel.openFile")} onClick={() => ctx.pages.openFile(`${project}/${TASKS_DIR}/${task.id}.md`)} data-testid="task-open-file">
                <FileTextIcon />
              </Button>
            </Tip>
            <Tip content={t("tasks.panel.close")}>
              <Button variant="ghost" size="icon-xs" aria-label={t("tasks.panel.close")} onClick={onClose} data-testid="task-panel-close">
                <XIcon />
              </Button>
            </Tip>
          </div>
          <div className="text-base font-semibold leading-snug">{task.title || task.id}</div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{t("tasks.panel.role")}</span>
            <Pick label={task.role} onOpen={roleMenu} testId="task-role" />
            <span className="text-muted-foreground">{t("tasks.panel.agent")}</span>
            <Pick label={agentLabel} onOpen={agentMenu} testId="task-agent" />
            <span className="text-muted-foreground">{t("tasks.panel.model")}</span>
            <Pick label={modelLabel} onOpen={modelMenu} testId="task-model" className="max-w-64" />
            <Tip content={t("tasks.panel.reassignHint")}>
              <span className="text-[11px] text-muted-foreground">{t("tasks.panel.nextAttempt")}</span>
            </Tip>
          </div>
        </div>
        <div className="flex shrink-0 gap-1 border-b px-4" role="tablist" data-testid="task-tabs">
          {PANEL_TABS.map((x) => (
            <button
              key={x}
              type="button"
              role="tab"
              aria-selected={tab === x}
              className={cn("-mb-px border-b-2 px-2.5 py-1.5 text-xs", tab === x ? "border-foreground font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}
              onClick={() => onTab(x)}
              data-tab={x}
            >
              {t(`tasks.tab.${x}`)}
              {count[x] ? <span className="ml-1 font-normal text-muted-foreground">{count[x]}</span> : null}
            </button>
          ))}
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-xs" role="tabpanel">
          {isReview(task) && task.status === "review" && <ReviewEdits ctx={ctx} host={host} project={project} task={task} />}
          {tab === "statement" && (
            <>
              {s.statement ? <Section title={t("tasks.panel.statement")}>{md(s.statement)}</Section> : <p className="text-muted-foreground">{t("tasks.panel.noStatement")}</p>}
              {s.acceptance && <Section title={t("tasks.panel.acceptance")}>{md(s.acceptance)}</Section>}
              {s.checks && <Section title={t("tasks.panel.checks")}>{md(s.checks)}</Section>}
            </>
          )}
          {tab === "changes" && <Changes ctx={ctx} host={host} task={task} data={changes.data} error={changes.error} mergeHint={mergeHint} />}
          {tab === "attempts" && (
            <Section title={t("tasks.panel.attempts")} testId="task-attempts">
              {!task.attempts.length && <p className="text-muted-foreground">{t("tasks.panel.noAttempts")}</p>}
              {[...task.attempts].reverse().map((a, i) => (
                <div key={a.n} className="flex flex-col gap-0.5 rounded-md border px-2 py-1.5" data-attempt={a.n}>
                  <div className="flex items-center gap-2">
                    <b>{a.n}</b>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{attemptLine(a)}</span>
                    {a.session ? (
                      <button type="button" className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-foreground" onClick={() => host.openSession(a.session!)} data-testid="task-open-session">
                        {i === 0 ? t("tasks.panel.openSession") : t("tasks.panel.session")}
                      </button>
                    ) : (
                      <span className="shrink-0 text-muted-foreground">{t("tasks.panel.noSession")}</span>
                    )}
                  </div>
                  {a.worktree && <span className="truncate text-[11px] text-muted-foreground">{t("tasks.panel.worktree", { path: a.worktree })}</span>}
                  {a.summary && <span className="whitespace-pre-wrap text-[11px] text-muted-foreground">{a.summary}</span>}
                </div>
              ))}
            </Section>
          )}
          {tab === "journal" && (
            <Section title={t("tasks.panel.journal")} testId="task-journal">
              {s.journal.length ? (
                <ul className="flex flex-col gap-0.5 text-muted-foreground">
                  {s.journal.map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">{t("tasks.panel.noJournal")}</p>
              )}
            </Section>
          )}
        </div>
        <div className="flex shrink-0 items-end gap-2 border-t px-4 py-2.5">
          <Textarea value={remark} onChange={(e) => setRemark(e.target.value)} placeholder={t("tasks.panel.remark")} className="min-h-9 flex-1 text-xs md:text-xs" rows={1} data-testid="task-remark" />
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            {actions.map((a) => {
              const button = (
                <Button
                  key={a}
                  size="sm"
                  variant={primary(a) ? "default" : danger(a) ? "destructive" : "outline"}
                  disabled={busy || ((a === "return" || a === "comment") && !remark.trim()) || (a === "fixes" && !remark.trim() && !currentAttempt(task)?.summary)}
                  onClick={() => void run(a)}
                  data-action={a}
                >
                  {t(`tasks.action.${a}`)}
                </Button>
              )
              return a === "fixes" ? (
                <Tip key={a} content={t("tasks.action.fixesHint")}>
                  {button}
                </Tip>
              ) : (
                button
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Соседи задачи в её колонке (◀ ▶ диалога): порядок как на доске. */
function neighbors(tasks: Task[], id: string): { prev: string | null; next: string | null } {
  const b = layoutBoard(tasks)
  const cols: Task[][] = [b.plan.flatMap((g) => [...(g.goal && tasks.includes(g.goal) ? [g.goal] : []), ...g.tasks]), b.queue, b.running, b.waiting, b.review, [...b.done, ...b.failed]]
  const col = cols.find((c) => c.some((x) => x.id === id))
  if (!col) return { prev: null, next: null }
  const i = col.findIndex((x) => x.id === id)
  return { prev: col[i - 1]?.id ?? null, next: col[i + 1]?.id ?? null }
}

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p

/** Колонки доски для набора задач (задачи цели или без цели): «План» плоским списком. */
function Columns({ ctx, host, project, tasks, all, selected, onSelect, now, run }: { ctx: PluginContext; host: QueueHost; project: string; tasks: Task[]; all: Task[]; selected: string | null; onSelect: (id: string | null) => void; now: Date; run?: ReactNode }) {
  const t = useT(ctx)
  const board = layoutBoard(tasks)
  const plan = board.plan.flatMap((g) => g.tasks)
  const card = (x: Task) => <TaskCard key={x.id} ctx={ctx} host={host} project={project} task={x} all={all} selected={x.id === selected} onSelect={(id) => onSelect(id === selected ? null : id)} now={now} />
  return (
    <div className="flex min-h-0 flex-1 gap-2 overflow-auto p-2" data-testid="tasks-board" onClick={(e) => e.target === e.currentTarget && onSelect(null)}>
      <Column id="plan" title={t("tasks.col.plan")} count={plan.length}>
        {plan.map(card)}
        {run}
      </Column>
      <Column id="queue" title={t("tasks.col.queue")} count={board.queue.length}>
        {board.queue.map(card)}
      </Column>
      <Column id="running" title={t("tasks.col.running")} count={board.running.length}>
        {board.running.map(card)}
      </Column>
      <Column id="waiting" title={t("tasks.col.waiting")} count={board.waiting.length}>
        {board.waiting.map(card)}
      </Column>
      <Column id="review" title={t("tasks.col.review")} count={board.review.length}>
        {board.review.map(card)}
      </Column>
      <Column id="done" title={t("tasks.col.done")} count={board.done.length}>
        {board.done.map(card)}
        {board.failed.length > 0 && (
          <div className="mt-2 flex flex-col gap-1.5" data-column="failed">
            <div className="flex items-center gap-1.5 px-0.5 text-xs font-semibold text-muted-foreground">
              {t("tasks.col.failed")} <span className="font-normal">{board.failed.length}</span>
            </div>
            {board.failed.map(card)}
          </div>
        )}
      </Column>
    </div>
  )
}

function ListHead({ children }: { children: ReactNode }) {
  return <div className="px-1 pt-1.5 text-[11px] font-semibold text-muted-foreground">{children}</div>
}

/** Полоска прогресса цели: закрытые задачи из всех. */
function Progress({ done, total }: { done: number; total: number }) {
  return (
    <span className="block h-1 overflow-hidden rounded-full bg-muted">
      <span className="block h-full rounded-full bg-success" style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} />
    </span>
  )
}

/** Список целей слева: в работе, идеи, закрытые; ниже задачи без цели. */
function GoalList({ ctx, all, view, onView }: { ctx: PluginContext; all: Task[]; view: BoardView; onView: (v: BoardView) => void }) {
  const t = useT(ctx)
  const groups = goalGroups(all)
  const loose = looseTasks(all)
  const item = (g: Task) => {
    const kids = childrenOf(all, g.id)
    const st = goalStage(g, kids)
    const p = goalProgress(kids)
    const wait = needsYou([g, ...kids])
    const on = view.kind === "goal" && view.id === g.id
    return (
      <button
        key={g.id}
        type="button"
        onClick={() => onView({ kind: "goal", id: g.id })}
        className={cn("flex w-full min-w-0 flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-left text-xs hover:bg-accent/40", on && "border-foreground")}
        aria-pressed={on}
        data-goal-item={g.id}
        data-stage={st}
      >
        <span className={cn("line-clamp-2 font-medium leading-snug", st === "closed" && "text-muted-foreground")}>
          <span className="font-mono text-[11px] font-normal text-muted-foreground">{g.id}</span> {g.title || g.id}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {[t(`tasks.stage.${st}`).toLowerCase(), p.total ? t("tasks.progress", p) : null].filter(Boolean).join(" · ")}
          {wait > 0 && <span className="text-warning"> · {t("tasks.needsYou", { count: wait })}</span>}
        </span>
        {p.total > 0 && st !== "closed" && <Progress {...p} />}
      </button>
    )
  }
  const empty = !groups.work.length && !groups.ideas.length && !groups.closed.length
  return (
    <div className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r p-1.5" data-testid="goal-list">
      {empty && <p className="p-1 text-xs text-muted-foreground">{t("tasks.goals.empty")}</p>}
      {groups.work.length > 0 && <ListHead>{t("tasks.goals.work")}</ListHead>}
      {groups.work.map(item)}
      {groups.ideas.length > 0 && <ListHead>{t("tasks.goals.ideas")}</ListHead>}
      {groups.ideas.map(item)}
      {groups.closed.length > 0 && <ListHead>{t("tasks.goals.closed")}</ListHead>}
      {groups.closed.map(item)}
      {loose.length > 0 && (
        <>
          <ListHead>{t("tasks.goals.loose")}</ListHead>
          <button
            type="button"
            onClick={() => onView({ kind: "loose" })}
            className={cn("flex w-full min-w-0 flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-left text-xs hover:bg-accent/40", view.kind === "loose" && "border-foreground")}
            aria-pressed={view.kind === "loose"}
            data-goal-item="loose"
          >
            <span className="truncate text-[11px] text-muted-foreground">
              {t("tasks.goals.looseCount", { count: loose.length })}
              {needsYou(loose) > 0 && <span className="text-warning"> · {t("tasks.needsYou", { count: needsYou(loose) })}</span>}
            </span>
          </button>
        </>
      )}
    </div>
  )
}

/** Переключатель «Цель / Все». */
function ViewSwitch({ ctx, all, onAll, onGoal }: { ctx: PluginContext; all: boolean; onAll: () => void; onGoal: () => void }) {
  const t = useT(ctx)
  const seg = (on: boolean) => cn("px-2 py-0.5 text-xs", on ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground")
  return (
    <span className="inline-flex overflow-hidden rounded-md border" role="radiogroup" data-testid="tasks-view">
      <button type="button" role="radio" aria-checked={!all} className={seg(!all)} onClick={onGoal} data-view="goal">
        {t("tasks.view.goal")}
      </button>
      <button type="button" role="radio" aria-checked={all} className={seg(all)} onClick={onAll} data-view="all">
        {t("tasks.view.all")}
      </button>
    </span>
  )
}

/** Шапка доски цели: заголовок, папка и коммиты, путь стадий, действия по стадии. */
function GoalHeader({ ctx, host, project, goal, all, onDetails, onNewTask, onAll }: { ctx: PluginContext; host: QueueHost; project: string; goal: Task; all: Task[]; onDetails: () => void; onNewTask: () => void; onAll: () => void }) {
  const t = useT(ctx)
  const kids = childrenOf(all, goal.id)
  const st = goalStage(goal, kids)
  const p = goalProgress(kids)
  const flow = isFlowGoal(goal)
  const toRun = planToRun(all, goal.id).length + (!flow && goal.status === "backlog" ? 1 : 0)
  const folder = !flow
    ? t("tasks.goal.legacy")
    : goal.workspace === "project"
      ? t("tasks.goal.ws.project")
      : goal.dir
        ? goal.branch
          ? t("tasks.goal.ws.dir", { name: baseName(goal.dir), branch: goal.branch })
          : t("tasks.goal.ws.existing", { name: baseName(goal.dir) })
        : t("tasks.goal.ws.new")
  const planner = goal.status === "ready" || goal.status === "running" || goal.status === "waiting"
  const cur = GOAL_STAGES.indexOf(st)
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b px-3 py-2" data-testid="goal-header" data-goal={goal.id} data-stage={st}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Tip content={t("tasks.goal.details")}>
          <button type="button" className="min-w-0 truncate text-left text-sm font-semibold hover:underline" onClick={onDetails} data-testid="goal-title" data-task={goal.id}>
            <span className="font-mono text-xs font-normal text-muted-foreground">{goal.id}</span> {goal.title || goal.id}
          </button>
        </Tip>
        <Chip testId="goal-folder">{folder}</Chip>
        {goal.commits && <Chip>{t(`tasks.goal.commits.${goal.commits}`)}</Chip>}
        {flow && (
          <Tip content={t("tasks.goal.reviewFixes.hint")}>
            <button
              type="button"
              className="rounded-full border px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={(e) =>
                ctx.ui.contextMenu(
                  e,
                  (["manual", "auto"] as const).map((m) => ({ label: t(`tasks.dialog.reviewFixes.${m}`), checked: (goal.reviewFixes ?? "manual") === m, onSelect: () => void host.setReviewFixes(project, goal.id, m) })),
                )
              }
              data-testid="goal-review-fixes"
              data-mode={goal.reviewFixes ?? "manual"}
            >
              {t(`tasks.goal.reviewFixes.${goal.reviewFixes ?? "manual"}`)}
            </button>
          </Tip>
        )}
        <span className="grow" />
        <ViewSwitch ctx={ctx} all={false} onAll={onAll} onGoal={() => {}} />
        {goal.session && (
          <Button variant="outline" size="xs" onClick={() => host.openSession(goal.session!)} data-testid="goal-session">
            {t("tasks.goal.session")}
          </Button>
        )}
        {flow && st === "idea" && (
          <Button variant="outline" size="xs" onClick={() => void host.discuss(project, goal.id)} data-testid="goal-discuss">
            {t("tasks.goal.discuss")}
          </Button>
        )}
        {flow && goal.status === "backlog" && !kids.length && (
          <Button size="xs" onClick={() => void host.planGoal(project, goal.id)} data-testid="goal-plan">
            {t("tasks.goal.plan")}
          </Button>
        )}
        {toRun > 0 && (
          <Button size="xs" onClick={() => void host.runPlan(project, goal.id)} data-testid="tasks-run-plan" data-goal={goal.id}>
            {t("tasks.runPlan", { count: toRun })}
          </Button>
        )}
        <Button variant="outline" size="xs" onClick={onNewTask} data-testid="goal-new-task">
          <PlusIcon />
          {t("tasks.newTask")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1 text-[11px]" data-testid="goal-steps">
        {GOAL_STAGES.map((x, i) => (
          <Fragment key={x}>
            {i > 0 && <span className="text-muted-foreground">→</span>}
            <span
              className={cn("rounded-full border px-2", i < cur ? "border-success/50 text-success" : i === cur ? "border-foreground font-semibold text-foreground" : "text-muted-foreground")}
              data-step={x}
              data-current={i === cur || undefined}
            >
              {t(`tasks.stage.${x}`)}
              {x === "work" && p.total ? ` ${p.done}/${p.total}` : ""}
            </span>
          </Fragment>
        ))}
        {planner && (
          <span className="ml-2 flex items-center gap-1 text-muted-foreground" data-testid="goal-planner-busy">
            {goal.status === "waiting" ? <span className="text-warning">{goal.waiting}</span> : <Spinner className="size-3" />}
            {goal.status !== "waiting" && t(st === "result" ? "tasks.goal.writing" : "tasks.goal.planning")}
          </span>
        )}
      </div>
    </div>
  )
}

/** «Итог» цели: ответ планировщика, задачи плана, сообщение коммита, закоммитить и слить. */
function ResultBlock({ ctx, host, project, goal, all }: { ctx: PluginContext; host: QueueHost; project: string; goal: Task; all: Task[] }) {
  const t = useT(ctx)
  const a = currentAttempt(goal)
  const kids = childrenOf(all, goal.id)
  const r = goalResult(a?.summary ?? null, goal.title)
  const [message, setMessage] = useState(r.message)
  const [current, setCurrent] = useState<string | null>(null)
  const [targets, setTargets] = useState<{ branch: string; dir: string | null; main: boolean }[]>([])
  // Выбранная ветка; `null`: текущая ветка папки проекта.
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const own = !!goal.branch && !!goal.dir && goal.dir !== project
  useEffect(() => {
    let alive = true
    host.branchOf(project).then(
      (b) => alive && setCurrent(b),
      () => {},
    )
    if (own)
      host.mergeTargets(project, goal).then(
        (l) => alive && setTargets(l),
        () => {},
      )
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- список веток перечитывается при смене проекта и ветки цели
  }, [host, project, own, goal.branch])
  const into = picked ?? current
  const target = targets.find((x) => x.branch === into)
  // Есть ли что коммитить в папке цели: нет, «Закоммитить» не показывается.
  const { data: changes } = useChanges(host, project, goal)
  const dirty = changes ? changes.files.length > 0 : true
  // Сессии при закрытии: задач плана (оставить, в архив, удалить) и галочкой сессии самой цели.
  const sess = host.goalSessions(project, goal)
  const [sessions, setSessions] = useState<"keep" | "archive" | "delete">("keep")
  const [withGoal, setWithGoal] = useState(false)
  const sessionsMenu = (e: MouseEvent<HTMLElement>) =>
    ctx.ui.contextMenu(
      e,
      (["keep", "archive", "delete"] as const).map((m) => ({ label: t(`tasks.result.sessions.${m}`), checked: sessions === m, danger: m === "delete", onSelect: () => setSessions(m) })),
    )
  const afterClose = async () => {
    if (sessions === "keep" || (!sess.tasks.length && !(withGoal && sess.goal.length))) return
    if (sessions === "delete") {
      const count = sess.tasks.length + (withGoal ? sess.goal.length : 0)
      const ok = await ctx.ui.confirm({ title: t("tasks.result.sessions.confirm", { count }), description: t("tasks.result.sessions.confirmHint"), confirmLabel: t("tasks.result.sessions.delete"), danger: true })
      if (!ok) return
    }
    await host.closeSessions(project, goal.id, sessions, withGoal)
  }
  const intoMenu = (e: MouseEvent<HTMLElement>) =>
    ctx.ui.contextMenu(
      e,
      targets.map((x) => ({
        label: x.dir ? `${x.branch} · ${x.main ? t("tasks.result.intoHere") : t("tasks.result.intoTree", { name: baseName(x.dir) })}` : x.branch,
        checked: x.branch === into,
        onSelect: () => setPicked(x.branch),
      })),
    )
  const hint = own
    ? t(goal.commits === "end" ? "tasks.result.hintEnd" : "tasks.result.hintTask", { branch: goal.branch, into: into ?? "HEAD" })
    : t("tasks.result.hintHere", { dir: goal.dir ?? project })
  const finish = async (how: "merge" | "commit" | "close" | "reject") => {
    setBusy(true)
    const ok =
      how === "close"
        ? await host.closeGoal(project, goal.id)
        : how === "reject"
          ? (await host.act(project, goal.id, "reject", ""), true)
          : await host.finishGoal(project, goal.id, message.trim(), how === "merge", into)
    if (ok) await afterClose()
    setBusy(false)
  }
  return (
    <div className="mx-2 mt-2 flex max-h-[60%] min-h-0 shrink-0 flex-col gap-2 rounded-lg border p-3 text-xs" data-testid="goal-result">
      <h3 className="text-sm font-semibold">{t("tasks.result.title")}</h3>
      {/* Прокручивается только ответ планировщика и задачи: сообщение коммита и кнопки видны всегда. */}
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      {r.text ? (
        <div className="[&_p]:my-1" data-testid="goal-result-text">
          <Markdown ctx={ctx} text={r.text} />
        </div>
      ) : (
        <p className="text-muted-foreground">{t("tasks.result.empty")}</p>
      )}
      <div className="flex flex-col gap-0.5" data-testid="goal-result-tasks">
        {kids.map((k) => (
          <div key={k.id} className="flex min-w-0 items-center gap-1.5">
            {k.status === "done" ? <CheckIcon className="size-3.5 shrink-0 text-success" /> : <XIcon className="size-3.5 shrink-0 text-destructive" />}
            <span className="shrink-0 font-mono text-muted-foreground">{k.id}</span>
            <span className="min-w-0 truncate">
              {k.title}
              {currentAttempt(k)?.summary ? <span className="text-muted-foreground"> · {currentAttempt(k)?.summary}</span> : null}
            </span>
          </div>
        ))}
      </div>
      </div>
      <label className="flex shrink-0 flex-col gap-1">
        <span className="font-medium">{t("tasks.result.message")}</span>
        <Textarea value={message} onChange={(e) => setMessage(e.target.value)} className="min-h-14 font-mono text-xs md:text-xs" rows={2} data-testid="goal-result-message" />
      </label>
      {own && (
        <div className="flex shrink-0 items-center gap-1.5">
          <Tip content={t("tasks.result.intoHint")}>
            <span className="font-medium">{t("tasks.result.into")}</span>
          </Tip>
          <Pick label={into ?? "HEAD"} onOpen={intoMenu} testId="goal-result-into" className="max-w-64" />
        </div>
      )}
      <p className="shrink-0 text-[11px] text-muted-foreground">
        {hint}
        {own && into && target && !target.dir ? ` ${t("tasks.result.intoTemp", { branch: into })}` : ""}
      </p>
      {(sess.tasks.length > 0 || sess.goal.length > 0) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5" data-testid="goal-result-sessions">
          <Tip content={t("tasks.result.sessions.hint")}>
            <span className="font-medium">{t("tasks.result.sessions", { count: sess.tasks.length })}</span>
          </Tip>
          <Pick label={t(`tasks.result.sessions.${sessions}`)} onOpen={sessionsMenu} testId="goal-result-sessions-mode" />
          {sessions !== "keep" && sess.goal.length > 0 && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" className="accent-primary" checked={withGoal} onChange={(e) => setWithGoal(e.target.checked)} data-testid="goal-result-sessions-goal" />
              {t("tasks.result.sessions.goal")}
            </label>
          )}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {own && (
          <Button size="sm" disabled={busy || !message.trim()} onClick={() => void finish("merge")} data-testid="goal-finish-merge">
            {t("tasks.result.commitMerge", { branch: into ?? "HEAD" })}
          </Button>
        )}
        {dirty && (
          <Button size="sm" variant={own ? "outline" : "default"} disabled={busy || !message.trim()} onClick={() => void finish("commit")} data-testid="goal-finish-commit">
            {t("tasks.result.commit")}
          </Button>
        )}
        <Tip content={t(dirty ? "tasks.result.closeHint" : "tasks.result.closeClean")}>
          <Button size="sm" variant={!own && !dirty ? "default" : "outline"} disabled={busy} onClick={() => void finish("close")} data-testid="goal-finish-close">
            {t("tasks.result.close")}
          </Button>
        </Tip>
        {goal.session && (
          <Button size="sm" variant="outline" onClick={() => host.openSession(goal.session!)} data-testid="goal-continue">
            {t("tasks.result.continue")}
          </Button>
        )}
        <span className="grow" />
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void finish("reject")} data-testid="goal-reject">
          {t("tasks.result.reject")}
        </Button>
      </div>
    </div>
  )
}

/** «Все»: цели полосами (компактные колонки), идеи одной полосой, задачи без цели. */
function Lanes({ ctx, host, project, all, onView, onSelect }: { ctx: PluginContext; host: QueueHost; project: string; all: Task[]; onView: (v: BoardView) => void; onSelect: (id: string) => void }) {
  const t = useT(ctx)
  const groups = goalGroups(all)
  const loose = looseTasks(all)
  const mini = (x: Task) => (
    <button key={x.id} type="button" onClick={() => onSelect(x.id)} className="truncate rounded border bg-card px-1.5 py-0.5 text-left text-[11px] hover:bg-accent/40" data-task={x.id} data-status={x.status}>
      <span className="font-mono text-muted-foreground">{x.id}</span> {x.title}
    </button>
  )
  const cols = (tasks: Task[]) => {
    const b = layoutBoard(tasks)
    const list: [string, Task[]][] = [
      ["plan", b.plan.flatMap((g) => g.tasks)],
      ["queue", b.queue],
      ["running", b.running],
      ["waiting", b.waiting],
      ["review", b.review],
      ["done", [...b.done, ...b.failed]],
    ]
    return (
      <div className="flex gap-2 p-1.5">
        {list.map(([id, xs]) => (
          <div key={id} className="flex min-w-24 flex-1 basis-0 flex-col gap-1" data-column={id}>
            <span className="text-[11px] text-muted-foreground">
              {t(`tasks.col.${id}`)} {xs.length}
            </span>
            {xs.map(mini)}
          </div>
        ))}
      </div>
    )
  }
  const lane = (key: string, head: ReactNode, body: ReactNode) => (
    <div key={key} className="flex shrink-0 flex-col rounded-lg border" data-lane={key}>
      <div className="flex min-w-0 items-center gap-2 border-b px-2 py-1 text-xs">{head}</div>
      {body}
    </div>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2" data-testid="tasks-lanes">
      {groups.work.map((g) => {
        const kids = childrenOf(all, g.id)
        const st = goalStage(g, kids)
        const p = goalProgress(kids)
        return lane(
          g.id,
          <>
            <b className="min-w-0 truncate">
              {g.id} {g.title}
            </b>
            <span className="shrink-0 text-muted-foreground">
              {[t(`tasks.stage.${st}`).toLowerCase(), p.total ? t("tasks.progress", p) : null].filter(Boolean).join(" · ")}
            </span>
            {p.total > 0 && (
              <span className="w-24 shrink-0">
                <Progress {...p} />
              </span>
            )}
            <span className="grow" />
            <Button variant="outline" size="xs" onClick={() => onView({ kind: "goal", id: g.id })} data-testid="lane-open">
              {t("tasks.goal.open")}
            </Button>
          </>,
          kids.length ? cols(kids) : <p className="p-2 text-xs text-muted-foreground">{t("tasks.goal.noTasks")}</p>,
        )
      })}
      {groups.ideas.length > 0 &&
        lane(
          "ideas",
          <b>{t("tasks.goals.ideas")}</b>,
          <div className="flex flex-wrap gap-1.5 p-1.5">
            {groups.ideas.map((g) => (
              <div key={g.id} className="flex min-w-0 items-center gap-1.5 rounded border px-1.5 py-1 text-xs" data-task={g.id}>
                <button type="button" className="min-w-0 truncate hover:underline" onClick={() => onView({ kind: "goal", id: g.id })}>
                  <span className="font-mono text-[11px] text-muted-foreground">{g.id}</span> {g.title}
                </button>
                {isFlowGoal(g) && (
                  <Button variant="outline" size="xs" onClick={() => void host.discuss(project, g.id)}>
                    {t("tasks.goal.discuss")}
                  </Button>
                )}
              </div>
            ))}
          </div>,
        )}
      {loose.length > 0 && lane("loose", <b>{t("tasks.goals.loose")}</b>, cols(loose))}
    </div>
  )
}

/** Вид по умолчанию: первая цель в работе, иначе задачи без цели, иначе первая идея. */
function defaultView(all: Task[]): BoardView {
  const g = goalGroups(all)
  const first = g.work[0] ?? (looseTasks(all).length ? null : (g.ideas[0] ?? g.closed[0]))
  return first ? { kind: "goal", id: first.id } : { kind: "loose" }
}

export function TasksPage({ ctx, host, store }: { ctx: PluginContext; host: QueueHost; store: AgentsStore }) {
  const t = useT(ctx)
  useHost(host)
  const now = useNow()
  const [selected, setSelected] = useState<string | null>(null)
  const [tab, setTab] = useState<PanelTab>("statement")
  const [creating, setCreating] = useState<"goal" | "task" | null>(null)
  const [projectSettings, setProjectSettings] = useState<string | null>(null)
  const project = host.project
  const all = host.tasks(project)
  const view = host.view(project) ?? defaultView(all)
  const setView = (v: BoardView) => {
    if (project) host.setView(project, v)
    setSelected(null)
  }
  const task = selected ? (all.find((x) => x.id === selected) ?? null) : null

  if (!host.available) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2" data-testid="tasks-page" data-state="unavailable">
        <h1 className="text-xl font-semibold">{t("tasks.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("tasks.unavailable")}</p>
      </div>
    )
  }
  if (host.loaded && !project) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-3" data-testid="tasks-page" data-state="no-project">
        <h1 className="text-xl font-semibold">{t("tasks.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("tasks.noProject")}</p>
        <Button size="sm" onClick={() => void host.addProject()} data-testid="tasks-add-project">
          <FolderPlusIcon />
          {t("tasks.addProject")}
        </Button>
      </div>
    )
  }

  const projectName = host.repos.find((r) => r.path === project)?.name ?? project ?? ""
  const projectMenu = (e: MouseEvent<HTMLElement>) =>
    ctx.ui.contextMenu(e, [
      ...host.repos.filter((r) => r.exists).map((r) => ({ label: r.name, checked: r.path === project, onSelect: () => host.select(r.path) })),
      { type: "separator" },
      ...(project ? [{ label: t("project.settings"), icon: SlidersHorizontalIcon, onSelect: () => setProjectSettings(project) }] : []),
      { label: t("tasks.addProject"), icon: FolderPlusIcon, onSelect: () => void host.addProject() },
    ])
  const limits = host.limits()
  const busy = host.busy()
  const paused = host.paused
  const loading = host.loading(project)
  const goal = view.kind === "goal" ? (all.find((x) => x.id === view.id) ?? null) : null
  const loose = looseTasks(all)
  const lastGoal = goal?.id ?? goalGroups(all).work[0]?.id ?? null

  return (
    <div className={cn("relative flex min-h-0 flex-col overflow-hidden rounded-lg border", fullHeight)} data-testid="tasks-page" data-state={loading ? "loading" : "board"} data-project={project ?? undefined} data-count={all.length} data-view={view.kind}>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1.5">
        <h1 className="mr-1 text-sm font-semibold">{t("tasks.title")}</h1>
        <Pick label={projectName} onOpen={projectMenu} testId="tasks-project" />
        {project && (
          <Tip content={t("project.settings")}>
            <Button variant="ghost" size="icon-xs" aria-label={t("project.settings")} onClick={() => setProjectSettings(project)} data-testid="tasks-project-settings">
              <SlidersHorizontalIcon />
            </Button>
          </Tip>
        )}
        <span className="grow" />
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="tasks-queue-state" data-paused={paused || undefined}>
          <span className={cn("inline-block size-2 rounded-full", paused ? "bg-warning" : "bg-success")} />
          {t(paused ? "tasks.queuePaused" : "tasks.queueRunning", { busy, total: limits.total })}
        </span>
        <Tip content={t("tasks.pauseHint")}>
          <Button variant="outline" size="xs" onClick={() => host.setPaused(!paused)} data-testid="tasks-pause">
            {paused ? <PlayIcon /> : <PauseIcon />}
            {t(paused ? "tasks.resume" : "tasks.pause")}
          </Button>
        </Tip>
        <Tip content={t("tasks.settingsHint")}>
          <Button variant="ghost" size="icon-xs" aria-label={t("tasks.settingsHint")} onClick={() => ctx.settings.open()} data-testid="tasks-settings">
            <SettingsIcon />
          </Button>
        </Tip>
        <Button size="xs" onClick={() => setCreating("goal")} data-testid="tasks-new-goal">
          <PlusIcon />
          {t("tasks.newGoal")}
        </Button>
      </div>
      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          {t("tasks.loading")}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <GoalList ctx={ctx} all={all} view={view} onView={setView} />
          <div className="flex min-w-0 flex-1 flex-col">
            {view.kind === "all" ? (
              <>
                <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
                  <span className="text-sm font-semibold">{t("tasks.view.all")}</span>
                  <span className="grow" />
                  <ViewSwitch ctx={ctx} all onAll={() => {}} onGoal={() => setView(lastGoal ? { kind: "goal", id: lastGoal } : { kind: "loose" })} />
                </div>
                <Lanes ctx={ctx} host={host} project={project!} all={all} onView={setView} onSelect={setSelected} />
              </>
            ) : goal ? (
              <>
                <GoalHeader ctx={ctx} host={host} project={project!} goal={goal} all={all} onDetails={() => setSelected(goal.id)} onNewTask={() => setCreating("task")} onAll={() => setView({ kind: "all" })} />
                {goalStage(goal, childrenOf(all, goal.id)) === "result" && goal.status === "review" && currentAttempt(goal)?.outcome === "complete" && (
                  <ResultBlock key={`${goal.id}:${currentAttempt(goal)?.n}`} ctx={ctx} host={host} project={project!} goal={goal} all={all} />
                )}
                {childrenOf(all, goal.id).length ? (
                  <Columns ctx={ctx} host={host} project={project!} tasks={childrenOf(all, goal.id)} all={all} selected={selected} onSelect={setSelected} now={now} />
                ) : (
                  <p className="p-4 text-sm text-muted-foreground" data-testid="goal-no-tasks">
                    {t("tasks.goal.noTasks")}
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
                  <span className="text-sm font-semibold">{t("tasks.goals.loose")}</span>
                  <span className="grow" />
                  <ViewSwitch ctx={ctx} all={false} onAll={() => setView({ kind: "all" })} onGoal={() => {}} />
                  <Button variant="outline" size="xs" onClick={() => setCreating("task")} data-testid="tasks-new-task">
                    <PlusIcon />
                    {t("tasks.newTask")}
                  </Button>
                </div>
                {loose.length ? (
                  <Columns ctx={ctx} host={host} project={project!} tasks={loose} all={all} selected={selected} onSelect={setSelected} now={now} />
                ) : (
                  <p className="p-4 text-sm text-muted-foreground" data-testid="tasks-empty">
                    {t("tasks.empty")}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {task && project && (
        <TaskPanel
          key={task.id}
          ctx={ctx}
          host={host}
          project={project}
          task={task}
          tab={tab}
          onTab={setTab}
          {...neighbors(view.kind === "goal" && goal ? childrenOf(all, goal.id) : view.kind === "loose" ? loose : all, task.id)}
          onGo={setSelected}
          onClose={() => {
            setSelected(null)
            setTab("statement")
          }}
        />
      )}
      {projectSettings && <ProjectSettingsDialog ctx={ctx} store={store} queue={host} target={{ repo: projectSettings }} onClose={() => setProjectSettings(null)} />}
      {creating === "task" && project && (
        <NewTaskDialog
          ctx={ctx}
          host={host}
          project={project}
          kind="task"
          goal={goal?.id ?? null}
          onClose={() => setCreating(null)}
          onCreated={(p, id) => {
            if (p !== project) host.select(p)
            setSelected(id)
          }}
        />
      )}
      {(creating === "goal" || host.goalSource) && project && (
        <NewGoalDialog
          ctx={ctx}
          host={host}
          project={project}
          source={host.goalSource}
          onClose={() => {
            setCreating(null)
            host.clearGoalSource()
          }}
          onCreated={(p) => {
            if (p !== project) host.select(p)
          }}
        />
      )}
    </div>
  )
}
