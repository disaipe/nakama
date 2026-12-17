/**
 * Очередь задач (этап 4б плана `docs/plans/agent-queue.md`, макет v1): диалог «+ Цель» /
 * «+ Задача» и роли в «Настройках» (свой компонент раздела плагина, группа «Очередь задач»).
 */
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { ChevronDownIcon, PlusIcon, RotateCwIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { Textarea } from "@nakama/agent-chat/ui/textarea.tsx"
import type { GitWorktree } from "@nakama/plugin-api"
import { MAX_AUTO_FIXES } from "./queue/dispatcher.ts"
import type { GoalSource, QueueHost } from "./queue/host.ts"
import type { Role } from "./queue/roles.ts"
import type { CommitMode, NewTaskSpec, ReviewFixes, Workspace } from "./queue/task.ts"

type T = ReturnType<typeof useT>

function useHost(host: QueueHost) {
  useSyncExternalStore(host.subscribe, () => host.revision)
}

/** Кнопка с меню (выбор из списка). */
function Pick({ label, onOpen, testId, className, disabled, icon }: { label: string; onOpen: (e: MouseEvent<HTMLElement>) => void; testId: string; className?: string; disabled?: boolean; icon?: ReactNode }) {
  return (
    <Button type="button" variant="outline" size="xs" className={cn("max-w-48", className)} onClick={onOpen} disabled={disabled} data-testid={testId}>
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <ChevronDownIcon />
    </Button>
  )
}

/** Строка роли: агент · модель · рассуждение (для подсказки рядом с выбором роли). */
function roleSummary(t: T, host: QueueHost, role: Role | undefined): string {
  if (!role) return t("tasks.dialog.noRole")
  return [
    role.agent ? (host.agentName(role.agent) ?? role.agent) : t("tasks.dialog.noAgent"),
    role.model ?? t("tasks.panel.default"),
    role.effort ? t("tasks.dialog.effort", { value: role.effort }) : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•]\s*/, "").trim())
    .filter(Boolean)

/** Строка постановки цели: роль исполнителей по умолчанию (её читает планировщик). */
const executorLine = (lang: "ru" | "en", role: string) =>
  lang === "ru" ? `Роль исполнителей по умолчанию: \`${role}\` (передай её в \`role\` у \`task_create\`).` : `Default executor role: \`${role}\` (pass it as \`role\` to \`task_create\`).`

export type NewKind = "goal" | "task"

/**
 * «+ Цель»: задача для роли планировщика (сразу в очередь: планировщик разобьёт её на задачи в
 * «Плане»). «+ Задача»: задача сразу исполнителю, в «План» (ждёт одобрения).
 */
export function NewTaskDialog({ ctx, host, project: initial, kind, goal, onClose, onCreated }: { ctx: PluginContext; host: QueueHost; project: string; kind: NewKind; goal?: string | null; onClose: () => void; onCreated: (project: string, id: string) => void }) {
  const t = useT(ctx)
  useHost(host)
  const box = useRef<HTMLDivElement>(null)
  const [project, setProject] = useState(initial)
  const roles = host.roles(project)
  const has = (id: string) => roles.some((r) => r.id === id)
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [role, setRole] = useState(kind === "goal" ? (has("planner") ? "planner" : (roles[0]?.id ?? "planner")) : has("coder") ? "coder" : (roles[0]?.id ?? "coder"))
  const [executor, setExecutor] = useState(has("coder") ? "coder" : (roles[0]?.id ?? "coder"))
  const [acceptance, setAcceptance] = useState("")
  const [checks, setChecks] = useState("")
  const [workspace, setWorkspace] = useState<"worktree" | "project">("worktree")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    box.current?.querySelector<HTMLInputElement>("input")?.focus()
    return () => opener?.focus?.()
  }, [])
  const ready = !!title.trim() && !!body.trim() && !busy
  const submit = async () => {
    if (!ready) return
    setBusy(true)
    const spec: NewTaskSpec =
      kind === "goal"
        ? { kind: "goal", title: title.trim(), body: `${body.trim()}\n\n${executorLine(host.lang, executor)}`, role, acceptance: lines(acceptance), checks: lines(checks), workspace }
        : { title: title.trim(), body: body.trim(), role, acceptance: lines(acceptance), checks: lines(checks), workspace, ...(goal ? { parentGoal: goal } : {}) }
    const id = await host.createTask(project, spec)
    setBusy(false)
    if (!id) return
    onCreated(project, id)
    onClose()
  }
  const menu = (e: MouseEvent<HTMLElement>, items: MenuItem[]) => ctx.ui.contextMenu(e, items)
  const roleMenu = (current: string, set: (id: string) => void) => (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      roles.map((r) => ({ label: r.id, checked: r.id === current, onSelect: () => set(r.id) })),
    )
  const projectMenu = (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      host.repos.filter((r) => r.exists).map((r) => ({ label: r.name, checked: r.path === project, onSelect: () => setProject(r.path) })),
    )
  const trap = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void submit()
      return
    }
    if (e.key !== "Tab" || !box.current) return
    const items = [...box.current.querySelectorAll<HTMLElement>("input, textarea, button:not(:disabled)")]
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }
  const label = "pt-1 text-sm text-muted-foreground"
  const byId = (id: string) => roles.find((r) => r.id === id)
  const heading = goal ? t("tasks.dialog.newGoalTask", { id: goal }) : t(kind === "goal" ? "tasks.dialog.newGoal" : "tasks.dialog.newTask")
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        data-testid="task-new"
        data-kind={kind}
        className="grid max-h-[85vh] w-full max-w-xl grid-cols-[9rem_1fr] gap-x-3 gap-y-2.5 overflow-y-auto rounded-xl border bg-background p-4 shadow-xl"
        onKeyDown={trap}
      >
        <h2 className="col-span-2 text-sm font-semibold">{heading}</h2>
        <span className={label}>{t("tasks.project")}</span>
        <div>
          <Pick label={host.repos.find((r) => r.path === project)?.name ?? project} onOpen={projectMenu} testId="task-new-project" />
        </div>
        <span className={label}>{t("tasks.dialog.title")}</span>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-8" data-testid="task-new-title" />
        <span className={label}>{t(kind === "goal" ? "tasks.dialog.goalBody" : "tasks.dialog.taskBody")}</span>
        <Textarea value={body} onChange={(e) => setBody(e.target.value)} className="min-h-24" data-testid="task-new-body" />
        <span className={label}>{t(kind === "goal" ? "tasks.dialog.planner" : "tasks.panel.role")}</span>
        <RoleRow summary={roleSummary(t, host, byId(role))}>
          <Pick label={role} onOpen={roleMenu(role, setRole)} testId="task-new-role" />
        </RoleRow>
        {kind === "goal" && (
          <>
            <span className={label}>{t("tasks.dialog.executors")}</span>
            <RoleRow summary={roleSummary(t, host, byId(executor))}>
              <Pick label={executor} onOpen={roleMenu(executor, setExecutor)} testId="task-new-executor" />
            </RoleRow>
          </>
        )}
        {kind === "task" && (
          <>
            <span className={label}>{t("tasks.panel.acceptance")}</span>
            <Textarea value={acceptance} onChange={(e) => setAcceptance(e.target.value)} placeholder={t("tasks.dialog.linePerItem")} className="min-h-14" data-testid="task-new-acceptance" />
            <span className={label}>{t("tasks.panel.checks")}</span>
            <Textarea value={checks} onChange={(e) => setChecks(e.target.value)} placeholder={t("tasks.dialog.checksHint")} className="min-h-12 font-mono text-xs md:text-xs" data-testid="task-new-checks" />
          </>
        )}
        {/* Задача цели работает в папке цели: выбирать нечего. */}
        {!goal && <span className={label}>{t(kind === "goal" ? "tasks.dialog.workspaceGoal" : "tasks.dialog.workspace")}</span>}
        <div className={cn("flex w-fit rounded-md border p-0.5", goal && "hidden")} role="radiogroup">
          {(["worktree", "project"] as const).map((w) => (
            <button
              key={w}
              type="button"
              role="radio"
              aria-checked={workspace === w}
              className={cn("rounded px-2 py-0.5 text-xs", workspace === w ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
              onClick={() => setWorkspace(w)}
              data-workspace={w}
            >
              {t(`tasks.dialog.ws.${w}`)}
            </button>
          ))}
        </div>
        <p className="col-span-2 text-xs text-muted-foreground">{goal ? t("tasks.dialog.folder.hint") : t(kind === "goal" ? "tasks.dialog.goalHint" : "tasks.dialog.taskHint")}</p>
        <div className="col-span-2 flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose} data-testid="task-new-cancel">
            {t("tasks.dialog.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={!ready} onClick={() => void submit()} data-testid="task-new-submit">
            {t("tasks.dialog.submit")}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Вариант выбора в столбик (рабочая папка, коммиты): точка, подпись, подсказка справа. */
function Choice({ on, onPick, label, hint, testId, children }: { on: boolean; onPick: () => void; label: string; hint?: string; testId: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <button type="button" role="radio" aria-checked={on} onClick={onPick} className="flex shrink-0 items-center gap-1.5 text-left text-sm" data-testid={testId}>
        <span className={cn("inline-block size-3 shrink-0 rounded-full border", on ? "border-4 border-foreground" : "border-muted-foreground")} />
        {label}
      </button>
      {children}
      {hint && <span className="min-w-0 truncate text-xs text-muted-foreground">{hint}</span>}
    </div>
  )
}

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p

/**
 * «+ Цель» (макет «Цели» v1): заголовок, идея (кратко), планировщик и исполнители, рабочая папка
 * цели (новый worktree, существующий, папка проекта), когда коммитить. «В идеи»: ничего не
 * запускается; «Обсудить сейчас»: сессия цели с планировщиком. Из чата («Сделать целью…»):
 * этот чат становится сессией цели, кнопка одна.
 */
export function NewGoalDialog({ ctx, host, project: initial, source, onClose, onCreated }: { ctx: PluginContext; host: QueueHost; project: string; source?: GoalSource | null; onClose: () => void; onCreated: (project: string, id: string) => void }) {
  const t = useT(ctx)
  useHost(host)
  const box = useRef<HTMLDivElement>(null)
  const [project, setProject] = useState(initial)
  const roles = host.roles(project)
  const has = (id: string) => roles.some((r) => r.id === id)
  const [title, setTitle] = useState(source?.title ?? "")
  const [body, setBody] = useState("")
  const [planner, setPlanner] = useState(has("planner") ? "planner" : (roles[0]?.id ?? "planner"))
  const [executor, setExecutor] = useState(has("coder") ? "coder" : (roles[0]?.id ?? "coder"))
  // Чат в worktree проекта: по умолчанию цель работает там же; в папке проекта: в ней.
  const fromDir = source?.cwd?.replace(/\/+$/, "") ?? null
  const [folder, setFolder] = useState<Workspace>(fromDir && fromDir === initial ? "project" : fromDir && host.projectOfDir(fromDir) === initial ? "existing" : "worktree")
  const [dir, setDir] = useState<string | null>(fromDir && fromDir !== initial ? fromDir : null)
  const [commits, setCommits] = useState<CommitMode>("end")
  const [reviewFixes, setReviewFixes] = useState<ReviewFixes>("manual")
  // Worktree проекта: список приходит асинхронно; от другого проекта не годится (ещё грузится).
  const [loaded, setTrees] = useState<{ project: string; list: GitWorktree[] } | null>(null)
  const trees = loaded?.project === project ? loaded.list : null
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    host.worktrees(project).then(
      (list) => alive && setTrees({ project, list }),
      () => alive && setTrees({ project, list: [] }),
    )
    return () => {
      alive = false
    }
  }, [host, project])
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    box.current?.querySelector<HTMLInputElement>("input")?.focus()
    return () => opener?.focus?.()
  }, [])
  const ready = !!title.trim() && !busy && (folder !== "existing" || !!dir)
  const submit = async (discussNow: boolean) => {
    if (!ready) return
    setBusy(true)
    const executorText = executorLine(host.lang, executor)
    const spec: NewTaskSpec = {
      kind: "goal",
      title: title.trim(),
      body: body.trim() ? `${body.trim()}\n\n${executorText}` : executorText,
      role: planner,
      acceptance: [],
      checks: [],
      workspace: folder,
      commits,
      reviewFixes,
      ...(folder === "existing" && dir ? { dir } : {}),
      ...(source ? { session: source.key, agent: source.agent } : {}),
    }
    const id = await host.createGoal(project, spec, discussNow)
    setBusy(false)
    if (!id) return
    onCreated(project, id)
    onClose()
  }
  const menu = (e: MouseEvent<HTMLElement>, items: MenuItem[]) => ctx.ui.contextMenu(e, items)
  const roleMenu = (current: string, set: (id: string) => void) => (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      roles.map((r) => ({ label: r.id, checked: r.id === current, onSelect: () => set(r.id) })),
    )
  const projectMenu = (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      host.repos.filter((r) => r.exists).map((r) => ({ label: r.name, checked: r.path === project, onSelect: () => setProject(r.path) })),
    )
  const treeMenu = (e: MouseEvent<HTMLElement>) =>
    menu(
      e,
      (trees ?? []).map((w) => ({ label: w.branch ? `${baseName(w.path)} · ${w.branch}` : baseName(w.path), checked: w.path === dir, onSelect: () => (setDir(w.path), setFolder("existing")) })),
    )
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation()
      onClose()
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void submit(false)
    }
  }
  const label = "pt-1 text-sm text-muted-foreground"
  const byId = (id: string) => roles.find((r) => r.id === id)
  const heading = t(source ? "tasks.dialog.fromChat" : "tasks.dialog.newGoal")
  const repoName = host.repos.find((r) => r.path === project)?.name ?? baseName(project)
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        data-testid="goal-new"
        data-source={source?.key}
        className="grid max-h-[85vh] w-full max-w-xl grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-2.5 overflow-y-auto rounded-xl border bg-background p-4 shadow-xl"
        onKeyDown={onKey}
      >
        <h2 className="col-span-2 text-sm font-semibold">{heading}</h2>
        {source && <p className="col-span-2 -mt-1 text-xs text-muted-foreground">{t("tasks.dialog.fromChatHint")}</p>}
        <span className={label}>{t("tasks.project")}</span>
        <div>
          <Pick label={repoName} onOpen={projectMenu} testId="goal-new-project" />
        </div>
        <span className={label}>{t("tasks.dialog.title")}</span>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-8" data-testid="goal-new-title" />
        <span className={label}>{t("tasks.dialog.idea")}</span>
        <Textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder={t("tasks.dialog.ideaHint")} className="min-h-20" data-testid="goal-new-body" />
        <span className={label}>{t("tasks.dialog.planner")}</span>
        <RoleRow summary={source ? (host.agentName(source.agent) ?? source.agent) : roleSummary(t, host, byId(planner))}>
          <Pick label={planner} onOpen={roleMenu(planner, setPlanner)} testId="goal-new-planner" />
        </RoleRow>
        <span className={label}>{t("tasks.dialog.executors")}</span>
        <RoleRow summary={roleSummary(t, host, byId(executor))}>
          <Pick label={executor} onOpen={roleMenu(executor, setExecutor)} testId="goal-new-executor" />
        </RoleRow>
        <span className={label}>{t("tasks.dialog.folder")}</span>
        <div className="flex min-w-0 flex-col gap-1.5" role="radiogroup">
          <Choice on={folder === "worktree"} onPick={() => setFolder("worktree")} label={t("tasks.dialog.folder.worktree")} hint={host.worktreeCommand(project) ? t("tasks.dialog.folder.worktreeCommandHint", { command: host.worktreeCommand(project) }) : t("tasks.dialog.folder.worktreeHint", { name: `${repoName}.worktrees/goal-…`, branch: "nakama/…" })} testId="goal-folder-worktree" />
          <Choice on={folder === "existing"} onPick={() => trees?.length && (setFolder("existing"), setDir(dir ?? trees[0].path))} label={t("tasks.dialog.folder.existing")} hint={trees && !trees.length ? t("tasks.dialog.folder.noWorktrees") : undefined} testId="goal-folder-existing">
            {trees === null ? <Spinner className="size-3" /> : trees.length ? <Pick label={dir ? baseName(dir) : t("tasks.dialog.folder.pick")} onOpen={treeMenu} testId="goal-folder-tree" className="max-w-56" /> : null}
          </Choice>
          <Choice on={folder === "project"} onPick={() => setFolder("project")} label={t("tasks.dialog.folder.project")} hint={t("tasks.dialog.folder.projectHint")} testId="goal-folder-project" />
          <span className="text-xs text-muted-foreground">{t("tasks.dialog.folder.hint")}</span>
        </div>
        <span className={label}>{t("tasks.dialog.commits")}</span>
        <div className="flex min-w-0 flex-col gap-1.5" role="radiogroup">
          <Choice on={commits === "end"} onPick={() => setCommits("end")} label={t("tasks.dialog.commits.end")} testId="goal-commits-end" />
          <Choice on={commits === "task"} onPick={() => setCommits("task")} label={t("tasks.dialog.commits.task")} testId="goal-commits-task" />
        </div>
        <span className={label}>{t("tasks.dialog.reviewFixes")}</span>
        <div className="flex min-w-0 flex-col gap-1.5" role="radiogroup">
          <Choice on={reviewFixes === "manual"} onPick={() => setReviewFixes("manual")} label={t("tasks.dialog.reviewFixes.manual")} hint={t("tasks.dialog.reviewFixes.manualHint")} testId="goal-review-fixes-manual" />
          <Choice on={reviewFixes === "auto"} onPick={() => setReviewFixes("auto")} label={t("tasks.dialog.reviewFixes.auto")} hint={t("tasks.dialog.reviewFixes.autoHint", { count: MAX_AUTO_FIXES })} testId="goal-review-fixes-auto" />
        </div>
        <div className="col-span-2 mt-1 flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose} data-testid="goal-new-cancel">
            {t("tasks.dialog.cancel")}
          </Button>
          {source ? (
            <Button type="button" size="sm" disabled={!ready} onClick={() => void submit(false)} data-testid="goal-new-make">
              {t("tasks.dialog.makeGoal")}
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={() => void submit(false)} data-testid="goal-new-idea">
                {t("tasks.dialog.toIdeas")}
              </Button>
              <Button type="button" size="sm" disabled={!ready} onClick={() => void submit(true)} data-testid="goal-new-discuss">
                {busy && <Spinner className="size-3" />}
                {t("tasks.dialog.discussNow")}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function RoleRow({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {children}
      <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>
    </div>
  )
}

/** Поле, которое сохраняется по Enter и при уходе из поля; рядом меню значений, если они известны. Новое сохранённое значение приходит новым `key`. */
function CommitInput({ value, onSave, placeholder, choices, testId, menu }: { value: string; onSave: (v: string) => void; placeholder: string; choices: { value: string; name: string }[]; testId: string; menu: (e: MouseEvent<HTMLElement>, items: MenuItem[]) => void }) {
  const [text, setText] = useState(value)
  const save = () => text.trim() !== value && onSave(text.trim())
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <Input value={text} placeholder={placeholder} className="h-7 min-w-0 text-xs md:text-xs" data-testid={testId} onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && save()} />
      {choices.length > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={placeholder}
          onClick={(e) =>
            menu(
              e,
              choices.map((c) => ({ label: c.name || c.value, checked: c.value === value, onSelect: () => onSave(c.value) })),
            )
          }
          data-testid={`${testId}-menu`}
        >
          <ChevronDownIcon />
        </Button>
      )}
    </div>
  )
}

/**
 * Модель или уровень рассуждения роли: выбор из списка агента, первым «по умолчанию у агента».
 * Список ACP-агента без открытой сессии узнаётся пробой (сессия без хода, `loadModels`), пока
 * идёт: «узнаю список…». Не удалось: поле ввода id вручную и причина с кнопкой «Повторить».
 * Значение не из списка (агент сменился, модель убрали) показывается с предупреждением.
 */
function OptionPick({
  ctx,
  host,
  agent,
  category,
  value,
  onSave,
  testId,
  menu,
}: {
  ctx: PluginContext
  host: QueueHost
  agent: string | null
  category: "model" | "thought_level"
  value: string | null
  onSave: (v: string | null) => void
  testId: string
  menu: (e: MouseEvent<HTMLElement>, items: MenuItem[]) => void
}) {
  const t = useT(ctx)
  const choices = category === "model" ? host.modelChoices(agent) : host.effortChoices(agent)
  const st = host.modelsState(agent)
  useEffect(() => {
    if (agent && st.state === "unknown") void host.loadModels(agent)
  }, [host, agent, st.state])
  const wide = "w-fit max-w-full"
  if (!agent) return <Pick label={t("tasks.settings.pickAgentFirst")} onOpen={() => {}} disabled testId={testId} className={wide} />
  if (st.state === "loading" || st.state === "unknown")
    return <Pick label={t("tasks.settings.modelsLoading")} onOpen={() => {}} disabled icon={<Spinner className="size-3" />} testId={testId} className={wide} />
  if (st.state === "failed" && !choices.length) {
    return (
      <div className="flex min-w-0 items-center gap-1" data-testid={`${testId}-failed`} data-error={st.error ?? ""}>
        <div className="w-52 min-w-0">
          <CommitInput key={`${category}:${value ?? ""}`} value={value ?? ""} placeholder={t(category === "model" ? "tasks.settings.modelManual" : "tasks.settings.effortManual")} choices={[]} testId={testId} menu={menu} onSave={(v) => onSave(v || null)} />
        </div>
        <Tip content={t("tasks.settings.modelsFailed", { error: st.error ?? "" })}>
          <Button type="button" variant="ghost" size="icon-xs" aria-label={t("tasks.settings.modelsRetry")} onClick={() => void host.loadModels(agent)} data-testid={`${testId}-retry`}>
            <RotateCwIcon />
          </Button>
        </Tip>
      </div>
    )
  }
  if (!choices.length) return <Pick label={t("tasks.settings.notSupported")} onOpen={() => {}} disabled testId={testId} className={wide} />
  const def = host.defaultOf(agent, category)
  const known = value ? choices.find((c) => c.value === value) : null
  const label = !value ? t("tasks.panel.default") : (known?.name ?? value)
  const open = (e: MouseEvent<HTMLElement>) =>
    menu(e, [
      { label: t("tasks.panel.default"), checked: !value, onSelect: () => onSave(null) },
      { type: "separator" },
      ...choices.map((c) => ({ label: c.name || c.value, checked: c.value === value, onSelect: () => onSave(c.value) })),
    ])
  const pick = <Pick label={label} onOpen={open} testId={testId} className={wide} icon={value && !known ? <TriangleAlertIcon className="text-warning" /> : undefined} />
  return (
    <div className="flex min-w-0 items-center gap-2">
      {value && !known ? <Tip content={t("tasks.settings.notInList", { value })}>{pick}</Tip> : pick}
      {/* Что агент возьмёт без выбора: подсказкой рядом, а не в подписи кнопки (не раздувает её). */}
      {!value && def && (
        <span className="min-w-0 truncate text-xs text-muted-foreground" data-testid={`${testId}-default`}>
          {t("tasks.settings.agentDefaultNow", { value: def })}
        </span>
      )}
    </div>
  )
}

/**
 * Роли очереди в «Настройках» (группа «Очередь задач», под полями лимитов и паузы): агент,
 * модель (из списка агента, иначе вручную), уровень рассуждения, инструкция; «+ Роль»,
 * удаление. Пока роли не меняли, действуют роли по умолчанию (без агентов).
 */
export function QueueRolesPanel({ ctx, host }: { ctx: PluginContext; host: QueueHost }) {
  const t = useT(ctx)
  useHost(host)
  const roles = host.globalRoles()
  const [name, setName] = useState("")
  const save = (next: Role[]) => host.setRoles(next)
  const patch = (id: string, p: Partial<Role>) => save(roles.map((r) => (r.id === id ? { ...r, ...p } : r)))
  const menu = (e: MouseEvent<HTMLElement>, items: MenuItem[]) => ctx.ui.contextMenu(e, items)
  const agentMenu = (r: Role) => (e: MouseEvent<HTMLElement>) =>
    menu(e, [
      { label: t("tasks.dialog.noAgent"), checked: !r.agent, onSelect: () => patch(r.id, { agent: null }) },
      { type: "separator" },
      ...host.agentChoices().map((a) => ({ label: a.name, checked: r.agent === a.id, onSelect: () => patch(r.id, { agent: a.id, model: r.agent === a.id ? r.model : null }) })),
    ])
  const add = () => {
    const id = name.trim().replace(/\s+/g, "-")
    if (!id || roles.some((r) => r.id === id)) return
    save([...roles, { id, agent: null, model: null, effort: null, instruction: "" }])
    setName("")
  }
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="queue-roles">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">{t("tasks.settings.roles")}</span>
        <p className="text-sm text-muted-foreground">{t("tasks.settings.rolesHint")}</p>
      </div>
      {roles.map((r) => (
        <div key={r.id} className="flex min-w-0 flex-col gap-2 rounded-lg border p-2.5" data-role={r.id}>
          <div className="flex min-w-0 items-center gap-1.5">
            <b className="min-w-0 truncate text-sm">{r.id}</b>
            <span className="grow" />
            <Tip content={t("tasks.settings.removeRole")}>
              <Button type="button" variant="ghost" size="icon-xs" aria-label={t("tasks.settings.removeRole")} onClick={() => save(roles.filter((x) => x.id !== r.id))} data-testid="role-remove">
                <Trash2Icon />
              </Button>
            </Tip>
          </div>
          {/* Подпись слева, значение справа: длинные имена моделей обрезаются по ширине, а не переносят строку. */}
          <div className="grid min-w-0 grid-cols-[minmax(0,7rem)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-xs">
            <span className="text-muted-foreground">{t("tasks.settings.agentLabel")}</span>
            <div className="min-w-0">
              <Pick label={r.agent ? (host.agentName(r.agent) ?? r.agent) : t("tasks.dialog.noAgent")} onOpen={agentMenu(r)} testId="role-agent" className="max-w-full" />
            </div>
            <span className="text-muted-foreground">{t("tasks.settings.modelLabel")}</span>
            <OptionPick ctx={ctx} host={host} agent={r.agent} category="model" value={r.model} testId="role-model" menu={menu} onSave={(v) => patch(r.id, { model: v })} />
            <span className="text-muted-foreground">{t("tasks.settings.effortLabel")}</span>
            <OptionPick ctx={ctx} host={host} agent={r.agent} category="thought_level" value={r.effort} testId="role-effort" menu={menu} onSave={(v) => patch(r.id, { effort: v })} />
            <span className="self-start pt-1.5 text-muted-foreground">{t("tasks.settings.instructionLabel")}</span>
            <RoleInstruction key={r.instruction} value={r.instruction} placeholder={t("tasks.settings.instruction")} onSave={(v) => patch(r.id, { instruction: v })} />
          </div>
        </div>
      ))}
      <div className="flex items-center gap-1.5">
        <Input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder={t("tasks.settings.newRole")} className="h-7 w-48 text-xs md:text-xs" data-testid="role-new-name" />
        <Button type="button" variant="outline" size="xs" disabled={!name.trim()} onClick={add} data-testid="role-add">
          <PlusIcon />
          {t("tasks.settings.addRole")}
        </Button>
      </div>
    </div>
  )
}

function RoleInstruction({ value, placeholder, onSave }: { value: string; placeholder: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(value)
  return <Textarea value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)} onBlur={() => text !== value && onSave(text)} className="min-h-12 min-w-0 text-xs md:text-xs" data-testid="role-instruction" />
}
