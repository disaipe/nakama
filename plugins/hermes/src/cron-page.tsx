/**
 * Страница «Расписание»: задачи Hermes по расписанию (`cron.manage`) и строка над «Сессиями».
 * Список читается при подключении и при открытии страницы (кнопка «Обновить» обновляет вручную); опроса нет.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { AlarmClockIcon, LoaderCircleIcon, PauseIcon, PlayIcon, PlusIcon, RefreshCwIcon, SparklesIcon, Trash2Icon, WandSparklesIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { Agent } from "./agent.ts"
import { cronOf, CRON_PAGE, type CronForm } from "./cron.ts"
import { cronStatus, cronSummary, DELIVER_OPTIONS, formatWhen, jobTitle, parseRepeat, runsOf, SCHEDULE_PRESETS, visibleJobs, type CronJob, type CronStatus } from "./cron-model.ts"
import type { Profiles } from "./profiles.ts"
import { Tip } from "./tip.tsx"

const fullHeight = "h-[calc(100svh-var(--app-header)-2rem)]"

const DOT: Record<CronStatus, string> = {
  scheduled: "bg-foreground",
  paused: "border border-foreground",
  error: "bg-destructive",
  done: "bg-muted-foreground/40",
}

/** Точка состояния задачи (функция, а не компонент: файл экспортирует только фабрики). */
function dot(status: CronStatus, title: string) {
  return (
    <Tip content={title}>
      <span role="img" aria-label={title} className={cn("inline-block size-2 shrink-0 rounded-full", DOT[status])} data-hermes-cron-status={status} />
    </Tip>
  )
}

/** Запрос агенту: создать задачу (`job` нет) или изменить существующую. */
function agentPrompt(t: (k: string, v?: Record<string, unknown>) => string, job?: CronJob): string {
  if (!job) return t("cron.agent.create")
  const none = t("cron.none")
  return t("cron.agent.edit", {
    name: jobTitle(job),
    id: job.id,
    schedule: job.schedule,
    skills: job.skills.join(", ") || none,
    workdir: job.workdir || none,
    deliver: job.deliver || none,
  })
}

/** Строка «Расписание» над секцией «Сессии»: открывает страницу; число активных задач и отметка ошибки. */
export function createCronRow(ctx: PluginContext, profiles: Profiles) {
  return function CronRow() {
    const t = useT(ctx)
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    const agents = profiles.shown()
    const stores = agents.map((a) => cronOf(ctx, a))
    useSyncExternalStore(
      (fn) => {
        const offs = stores.map((s) => s.subscribe(fn))
        return () => offs.forEach((off) => off())
      },
      () => stores.map((s) => s.revision).join(),
    )
    const page = useSyncExternalStore(ctx.pages.subscribe, () => ctx.pages.current())
    const sum = cronSummary(stores.flatMap((s) => s.jobs))
    return (
      <button
        type="button"
        data-testid="hermes-cron-row"
        data-active={sum.active}
        data-error={sum.error || undefined}
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
          page === CRON_PAGE && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
        )}
        onClick={() => ctx.pages.open(CRON_PAGE)}
      >
        <AlarmClockIcon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("cron.title")}</span>
        {sum.error && dot("error", t("cron.status.error"))}
        {sum.active > 0 && <span className="shrink-0 text-xs text-muted-foreground">{t("cron.activeCount", { count: sum.active })}</span>}
      </button>
    )
  }
}

export function createCronPage(ctx: PluginContext, profiles: Profiles) {
  /** Окно новой задачи (внутри страницы: CSS плагина живёт только в его области). */
  function NewJob({ agent, onClose }: { agent: Agent; onClose: () => void }) {
    const t = useT(ctx)
    const [form, setForm] = useState<CronForm>({ name: "", schedule: "", prompt: "", repeat: "", deliver: "local" })
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const box = useRef<HTMLDivElement>(null)
    const opener = useRef<Element | null>(null)
    useEffect(() => {
      opener.current = document.activeElement
      box.current?.querySelector<HTMLInputElement>("input")?.focus()
      return () => (opener.current as HTMLElement | null)?.focus?.()
    }, [])
    const set = (k: keyof CronForm) => (v: string) => setForm((f) => ({ ...f, [k]: v }))
    const ready = !!form.schedule.trim() && !!form.prompt.trim() && !busy
    const submit = async () => {
      if (!ready) return
      setBusy(true)
      setError(null)
      const err = await cronOf(ctx, agent).add(form)
      setBusy(false)
      if (err) setError(err)
      else onClose()
    }
    const withAgent = () => {
      onClose()
      agent.newDraft(undefined, agentPrompt(t))
    }
    // Ловушка Tab: фокус не уходит из окна.
    const trap = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key !== "Tab" || !box.current) return
      const items = [...box.current.querySelectorAll<HTMLElement>("input, textarea, select, button:not(:disabled)")]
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
    const label = "pt-1.5 text-sm text-muted-foreground"
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div
          ref={box}
          role="dialog"
          aria-modal="true"
          aria-label={t("cron.new")}
          data-testid="hermes-cron-new"
          className="grid max-h-[85vh] w-full max-w-xl grid-cols-[7rem_1fr] gap-x-3 gap-y-2.5 overflow-y-auto rounded-xl border bg-background p-4 shadow-xl"
          onKeyDown={trap}
        >
          <h2 className="col-span-2 text-sm font-semibold">{t("cron.new")}</h2>
          <span className={label}>{t("cron.field.name")}</span>
          <Input value={form.name} onChange={(e) => set("name")(e.target.value)} placeholder={t("cron.field.nameHint")} className="h-8" data-testid="hermes-cron-name" />
          <span className={label}>{t("cron.field.schedule")}</span>
          <div className="flex flex-col gap-1.5">
            <Input value={form.schedule} onChange={(e) => set("schedule")(e.target.value)} placeholder="every day at 9am" className="h-8 font-mono text-xs" data-testid="hermes-cron-schedule" />
            <div className="flex flex-wrap gap-1">
              {SCHEDULE_PRESETS.map((p) => (
                <Tip key={p.key} content={p.value} className="font-mono">
                  <button
                    type="button"
                    data-hermes-cron-preset={p.key}
                    className={cn("rounded-full border px-2 py-0.5 text-xs hover:bg-accent", form.schedule === p.value && "bg-accent")}
                    onClick={() => set("schedule")(p.value)}
                  >
                    {t(`cron.preset.${p.key}`)}
                  </button>
                </Tip>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t("cron.field.scheduleHint")}</p>
          </div>
          <span className={label}>{t("cron.field.prompt")}</span>
          <Textarea value={form.prompt} onChange={(e) => set("prompt")(e.target.value)} placeholder={t("cron.field.promptHint")} className="max-h-60 min-h-20 text-sm" data-testid="hermes-cron-prompt" />
          <span className={label}>{t("cron.field.repeat")}</span>
          <Input
            value={form.repeat}
            inputMode="numeric"
            onChange={(e) => set("repeat")(e.target.value.replace(/\D/g, ""))}
            placeholder={t("cron.field.repeatHint")}
            className="h-8 w-48"
            data-testid="hermes-cron-repeat"
          />
          <span className={label}>{t("cron.field.deliver")}</span>
          <select
            value={form.deliver}
            onChange={(e) => set("deliver")(e.target.value)}
            className="h-8 w-fit rounded-lg border border-input bg-transparent px-2 text-sm"
            data-testid="hermes-cron-deliver"
          >
            {DELIVER_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {t(`cron.deliver.${d}`)}
              </option>
            ))}
          </select>
          <span />
          <p className="text-xs text-muted-foreground">
            {t("cron.field.more")}{" "}
            <button type="button" className="underline underline-offset-2 hover:text-foreground" data-testid="hermes-cron-new-agent" onClick={withAgent}>
              {t("cron.withAgent")}
            </button>
          </p>
          {error && (
            <p className="col-span-2 whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive" data-testid="hermes-cron-error">
              {error}
            </p>
          )}
          <div className="col-span-2 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              {t("cron.cancel")}
            </Button>
            <Button size="sm" disabled={!ready} data-testid="hermes-cron-create" onClick={() => void submit()}>
              {busy && <LoaderCircleIcon className="animate-spin" />}
              {t("cron.create")}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return function CronPage() {
    const t = useT(ctx)
    useSyncExternalStore(profiles.subscribe, () => profiles.revision)
    const agents = profiles.shown()
    const stores = agents.map((a) => cronOf(ctx, a))
    useSyncExternalStore(
      (fn) => {
        const offs = [...stores.map((s) => s.subscribe(fn)), ...agents.map((a) => a.subscribe(fn))]
        return () => offs.forEach((off) => off())
      },
      () => [...stores.map((s) => s.revision), ...agents.map((a) => a.revision)].join(),
    )
    const [showDone, setShowDone] = useState(false)
    const [selected, setSelected] = useState<{ agent: Agent; id: string } | null>(null)
    const [creating, setCreating] = useState<Agent | null>(null)
    const all = profiles.allConnections && agents.length > 1
    const locale = ctx.i18n.language
    const words = { today: t("cron.today"), tomorrow: t("cron.tomorrow") }
    const when = (iso: string | null) => formatWhen(iso, locale, new Date(), words)
    const statusText = (s: CronStatus) => t(`cron.status.${s}`)
    const loading = stores.some((s) => s.loading)
    // Выбранная задача берётся из свежего списка (после обновления объект новый).
    const current = selected && cronOf(ctx, selected.agent).jobs.find((j) => j.id === selected.id)

    /** Действия над задачей: кнопки в подробностях и контекстное меню строки из одного списка. */
    const actions = (agent: Agent, job: CronJob) => {
      const store = cronOf(ctx, agent)
      const status = cronStatus(job)
      return [
        status === "paused"
          ? { key: "resume", label: t("cron.resume"), icon: PlayIcon, run: () => void store.act("resume", job) }
          : { key: "pause", label: t("cron.pause"), icon: PauseIcon, disabled: status === "done", run: () => void store.act("pause", job) },
        { key: "edit", label: t("cron.editWithAgent"), icon: WandSparklesIcon, run: () => agent.newDraft(job.workdir || undefined, agentPrompt(t, job)) },
        { key: "remove", label: t("cron.remove"), icon: Trash2Icon, danger: true, run: () => void store.act("remove", job) },
      ]
    }
    const menu = (e: MouseEvent, agent: Agent, job: CronJob) => {
      e.preventDefault()
      setSelected({ agent, id: job.id })
      const items: MenuItem[] = actions(agent, job).flatMap((a): MenuItem[] => {
        const item: MenuItem = { label: a.label, icon: a.icon, disabled: a.disabled, danger: a.danger, onSelect: a.run }
        return a.key === "remove" ? [{ type: "separator" }, item] : [item]
      })
      ctx.ui.contextMenu(e, items)
    }

    const table = (agent: Agent) => {
      const store = cronOf(ctx, agent)
      const jobs = visibleJobs(store.jobs, showDone)
      if (!agent.connected && !store.loaded) return <p className="px-3 py-2 text-sm text-muted-foreground">{t("cron.notConnected")}</p>
      if (store.error) return <p className="px-3 py-2 text-sm text-destructive" data-testid="hermes-cron-load-error">{t("cron.errors.load", { reason: store.error })}</p>
      if (!store.loaded) return null
      if (!jobs.length) {
        return (
          <p className="px-3 py-2 text-sm text-muted-foreground" data-testid="hermes-cron-empty">
            {store.jobs.length ? t("cron.onlyDone", { count: store.jobs.length }) : t("cron.empty")}
          </p>
        )
      }
      return (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="w-6 px-2 py-1.5 font-normal" />
              <th className="px-2 py-1.5 font-normal">{t("cron.col.job")}</th>
              <th className="px-2 py-1.5 font-normal">{t("cron.col.schedule")}</th>
              <th className="px-2 py-1.5 font-normal">{t("cron.col.next")}</th>
              <th className="px-2 py-1.5 font-normal">{t("cron.col.last")}</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => {
              const status = cronStatus(job)
              const isSel = selected?.agent === agent && selected.id === job.id
              const failed = !!job.lastRun && status === "error"
              return (
                <tr
                  key={job.id}
                  data-hermes-cron-job={job.id}
                  aria-selected={isSel}
                  tabIndex={0}
                  className={cn("cursor-pointer border-t outline-none hover:bg-accent/50 focus-visible:bg-accent/50", isSel && "bg-accent", status === "done" && "text-muted-foreground")}
                  onClick={() => setSelected({ agent, id: job.id })}
                  onKeyDown={(e) => e.key === "Enter" && setSelected({ agent, id: job.id })}
                  onContextMenu={(e) => menu(e, agent, job)}
                >
                  <td className="px-2 py-1.5">
                    {dot(status, statusText(status))}
                  </td>
                  <td className="max-w-72 truncate px-2 py-1.5" title={jobTitle(job)}>
                    {jobTitle(job)}
                  </td>
                  <td className="max-w-56 truncate px-2 py-1.5 font-mono text-xs" title={job.schedule}>
                    {job.schedule}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-muted-foreground">{status === "paused" ? statusText("paused") : when(job.nextRun) || t("cron.none")}</td>
                  <Tip content={job.lastError || undefined}>
                    <td className={cn("whitespace-nowrap px-2 py-1.5", failed ? "text-destructive" : "text-muted-foreground")}>
                      {job.lastRun ? `${when(job.lastRun)} ${failed ? "✕" : "✓"}` : t("cron.none")}
                    </td>
                  </Tip>
                </tr>
              )
            })}
          </tbody>
        </table>
      )
    }

    const details = (agent: Agent, job: CronJob) => {
      const status = cronStatus(job)
      const runs = runsOf(job, agent.sessions)
      const k = "text-muted-foreground"
      const r = parseRepeat(job.repeat)
      const repeat = !r ? "" : r.kind === "progress" ? t("cron.repeat.progress", { done: r.done, total: r.total }) : r.kind === "times" ? t("cron.repeat.times", { count: r.total }) : r.kind === "other" ? r.text : t(`cron.repeat.${r.kind}`)
      return (
        <div className="grid shrink-0 grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5 border-t p-3 text-sm" data-testid="hermes-cron-details" data-job={job.id}>
          <span className={k}>{t("cron.d.state")}</span>
          <span className="flex items-center gap-1.5">
            {dot(status, statusText(status))}
            {[statusText(status), repeat, job.pausedReason].filter(Boolean).join(" · ")}
          </span>
          <span className={k}>{t("cron.d.prompt")}</span>
          <Tip content={t("cron.promptCut")}>
            <span className="whitespace-pre-wrap break-words">
              {job.prompt || t("cron.none")}
            </span>
          </Tip>
          {(job.skills.length > 0 || job.workdir || job.model) && (
            <>
              <span className={k}>{t("cron.d.setup")}</span>
              <span className="break-all">{[job.skills.join(", "), job.workdir, job.model].filter(Boolean).join(" · ")}</span>
            </>
          )}
          <span className={k}>{t("cron.d.deliver")}</span>
          <span className="font-mono text-xs leading-5">{job.deliver || t("cron.none")}</span>
          {job.lastError && (
            <>
              <span className={k}>{t("cron.d.error")}</span>
              <span className="whitespace-pre-wrap break-words text-destructive" data-testid="hermes-cron-last-error">
                {job.lastError}
              </span>
            </>
          )}
          <span className={k}>{t("cron.d.runs")}</span>
          <span className="flex flex-wrap gap-x-3 gap-y-1" data-testid="hermes-cron-runs">
            {runs.length === 0 && <span className={k}>{job.lastRun ? t("cron.runsHidden") : t("cron.none")}</span>}
            {runs.slice(0, 8).map((s) => (
              <button key={s.id} type="button" className="underline underline-offset-2 hover:text-foreground" data-hermes-cron-run={s.id} onClick={() => agent.open(s.id)}>
                {formatWhen(new Date(s.lastActive * 1000).toISOString(), locale, new Date(), words)}
              </button>
            ))}
            {runs.length > 8 && <span className={k}>{t("cron.runsMore", { count: runs.length - 8 })}</span>}
          </span>
          <span />
          <div className="flex flex-wrap gap-2 pt-1">
            {actions(agent, job).map((a) => (
              <Button
                key={a.key}
                size="sm"
                variant="outline"
                disabled={a.disabled}
                data-hermes-cron-action={a.key}
                className={cn(a.danger && "text-destructive hover:text-destructive")}
                onClick={a.run}
              >
                <a.icon />
                {a.label}
              </Button>
            ))}
          </div>
        </div>
      )
    }

    const target = selected?.agent ?? profiles.current
    return (
      <div data-testid="hermes-cron-page" className={cn("flex min-h-0 flex-col rounded-lg border", fullHeight)}>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
          <h1 className="text-sm font-semibold">{t("cron.title")}</h1>
          {!all && (
            <span className="truncate text-xs text-muted-foreground">
              {profiles.connectionTitle(profiles.current.connection)} · {profiles.titleOf(profiles.current.profile, profiles.current.connection)}
            </span>
          )}
          <span className="flex-1" />
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} data-testid="hermes-cron-show-done" />
            {t("cron.showDone")}
          </label>
          <Tip content={t("cron.refresh")}>
            <Button size="sm" variant="ghost" aria-label={t("cron.refresh")} data-testid="hermes-cron-refresh" onClick={() => stores.forEach((s) => void s.refresh())}>
              <RefreshCwIcon className={cn(loading && "animate-spin")} />
            </Button>
          </Tip>
          <Tip content={t("cron.withAgentHint")}>
            <Button size="sm" variant="outline" data-testid="hermes-cron-agent" onClick={() => target.newDraft(undefined, agentPrompt(t))}>
              <SparklesIcon />
              {t("cron.withAgent")}
            </Button>
          </Tip>
          <Button size="sm" data-testid="hermes-cron-add" disabled={!target.connected} onClick={() => setCreating(target)}>
            <PlusIcon />
            {t("cron.new")}
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {agents.map((a) => (
            <section key={`${a.connection}\0${a.profile ?? ""}`} data-hermes-cron-agent={`${a.connection}/${a.profile ?? ""}`}>
              {all && (
                <h2 className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                  {profiles.connectionTitle(a.connection)}
                  {a.profile ? ` · ${profiles.titleOf(a.profile, a.connection)}` : ""}
                </h2>
              )}
              {table(a)}
            </section>
          ))}
        </div>
        {selected && current && details(selected.agent, current)}
        {creating && <NewJob agent={creating} onClose={() => setCreating(null)} />}
      </div>
    )
  }
}
