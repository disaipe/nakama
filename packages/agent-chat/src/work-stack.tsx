import { useEffect, useState, useSyncExternalStore } from "react"
import { useT, useViewState, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { BotIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, SquareTerminalIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import { EMPTY_WORK, formatUptime, runningCount, stateCounts, workMemory as memory, type ProcessWork, type SessionWork, type SubagentWork, type WorkState } from "./work.ts"
import { Spinner, Tip } from "@nakama/plugin-api/ui"

/** Опрос, пока что-то работает: событий о процессах gateway не шлёт (Hermes desktop тоже опрашивает). */
const WORK_POLL_MS = 5000

/**
 * Фоновая работа сессии у драйвера (субагенты, процессы). Объект один на всё время жизни
 * драйвера: он в зависимостях эффекта опроса.
 */
export interface WorkSource {
  workOf(id: string): SessionWork
  /** Сервис сообщил о живой фоновой работе сессии: опрос продолжается и после хода. */
  hasLiveWork(id: string): boolean
  refreshWork(id: string): Promise<void>
}

function StateMark({ state }: { state: WorkState }) {
  if (state === "running") return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
  if (state === "failed") return <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" />
  return <CheckIcon className="size-3.5 shrink-0 text-muted-foreground" />
}

/**
 * Строка состояния над полем ввода: идущий ход (`status`: «→ инструмент» и т. п.) и фоновая
 * работа сессии (субагенты, процессы) со сводкой и раскрываемым списком (команда процесса,
 * хвост его вывода; цель субагента, последний инструмент). Один индикатор на всё: ход и фон
 * не дублируют друг друга, и строка не уезжает с прокруткой ленты. Без `work` (у агента нет
 * сведений о фоне): только строка идущего хода.
 */
export function WorkStack({
  ctx,
  work: source,
  id,
  running,
  status,
}: {
  ctx: PluginContext
  work?: WorkSource
  id: string
  running: boolean
  status: string | null
}) {
  const t = useT(ctx)
  const [open, setOpen] = useViewState(ctx, "workOpen", false)
  const [shown, setShown] = useState<string | null>(null)
  useSyncExternalStore(memory.subscribe, () => memory.revision)
  const work = source ? source.workOf(id) : EMPTY_WORK
  const busy = source ? source.hasLiveWork(id) : false

  useEffect(() => {
    if (!source) return
    const tick = () => {
      const now = runningCount(source.workOf(id))
      if (running || source.hasLiveWork(id) || now.subagents || now.processes) void source.refreshWork(id)
    }
    void source.refreshWork(id)
    const timer = setInterval(tick, WORK_POLL_MS)
    return () => clearInterval(timer)
  }, [source, id, running, busy])

  const key = (kind: string, x: { id: string }) => `${kind}:${x.id}`
  const { subagents, processes } = memory.visible(id, work)
  const hasWork = subagents.length > 0 || processes.length > 0
  if (!hasWork && !running) return null
  const now = runningCount({ subagents, processes })
  const active = running || now.subagents + now.processes > 0
  const hasFinished = subagents.some((a) => a.state !== "running") || processes.some((p) => p.state !== "running")

  /** «процессы: в работе 1, готово 2»: только ненулевые состояния. */
  const summary = (label: string, items: readonly { state: WorkState }[]) => {
    const c = stateCounts(items)
    const counts = (["running", "done", "failed"] as const).filter((s) => c[s] > 0).map((s) => t(`work.count.${s}`, { count: c[s] }))
    return `${label}: ${counts.join(", ")}`
  }
  const parts: string[] = []
  if (subagents.length) parts.push(summary(t("work.subagents"), subagents))
  if (processes.length) parts.push(summary(t("work.processes"), processes))

  const stateText = (state: WorkState, extra?: string) =>
    state === "running" ? [t("work.running"), extra].filter(Boolean).join(" · ") : state === "failed" ? t("work.failed") : t("work.done")

  const subRow = (a: SubagentWork) => (
    <li key={key("s", a)} className="flex items-center gap-2 px-2 py-1" data-hermes-work-subagent={a.id} data-state={a.state} style={{ paddingLeft: 8 + (a.depth - 1) * 12 }}>
      <span className="w-3.5 shrink-0" />
      <BotIcon className="size-3.5 shrink-0 opacity-60" />
      <span className="min-w-0 flex-1 truncate" title={a.goal}>
        {a.goal}
      </span>
      {a.tool && <span className="shrink-0 font-mono text-muted-foreground">{a.tool}</span>}
      {a.tools > 0 && <span className="shrink-0 text-muted-foreground">{t("work.tools", { count: a.tools })}</span>}
      <span className={cn("shrink-0", a.state === "failed" ? "text-destructive" : "text-muted-foreground")}>{stateText(a.state)}</span>
      <StateMark state={a.state} />
    </li>
  )

  const procRow = (p: ProcessWork) => {
    const k = key("p", p)
    const expanded = shown === k
    return (
      <li key={k} data-hermes-work-process={p.id} data-state={p.state}>
        <Tip content={expanded ? t("work.hideOutput") : t("work.showOutput")}>
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-muted"
            aria-expanded={expanded}
            onClick={() => setShown(expanded ? null : k)}
          >
            {expanded ? <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" /> : <ChevronRightIcon className="size-3.5 shrink-0 opacity-60" />}
            <SquareTerminalIcon className="size-3.5 shrink-0 opacity-60" />
            <span className="min-w-0 flex-1 truncate font-mono" title={p.command}>
              {p.command || p.id}
            </span>
            <span className={cn("shrink-0", p.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
              {p.state === "failed" && p.exitCode !== null ? t("work.exitCode", { code: p.exitCode }) : stateText(p.state, formatUptime(p.uptime))}
            </span>
            <StateMark state={p.state} />
          </button>
        </Tip>
        {expanded && (
          <pre className="mx-2 mb-1 max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap" data-hermes-work-output>
            {p.output || t("work.noOutput")}
          </pre>
        )}
      </li>
    )
  }

  // Слева главное сейчас: идущий ход, иначе фоновая работа; справа сводка фона.
  const head = (
    <>
      {active ? <Spinner className="size-3.5 shrink-0" /> : <CheckIcon className="size-3.5 shrink-0 opacity-60" />}
      <span className="shrink-0 font-medium" data-testid={running ? "hermes-status" : undefined}>
        {running ? t("status.working") : active ? t("work.active") : t("work.finished")}
      </span>
      {running && status && (
        <span className="min-w-0 shrink truncate text-muted-foreground" data-hermes-turn-status>
          · {status}
        </span>
      )}
      {hasWork && (
        <span className="min-w-0 truncate text-muted-foreground" data-hermes-work-summary>
          {running ? "· " : ""}
          {parts.join(" · ")}
        </span>
      )}
    </>
  )

  return (
    <div className="mb-1.5 rounded-lg border bg-muted/30 text-xs" data-testid="hermes-work" data-running={running || undefined} data-active={active || undefined}>
      <div className="flex items-center gap-1 pr-1">
        {hasWork ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-muted"
            aria-expanded={open}
            data-hermes-work-toggle
            onClick={() => setOpen(!open)}
          >
            {head}
            <span className="flex-1" />
            {open ? <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" /> : <ChevronRightIcon className="size-3.5 shrink-0 opacity-60" />}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5">{head}</div>
        )}
        {hasFinished && (
          <Tip content={t("work.clear")}>
            <button
              type="button"
              className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("work.clear")}
              data-hermes-work-clear
              onClick={() => memory.hideFinished(id, work)}
            >
              <XIcon className="size-3.5" />
            </button>
          </Tip>
        )}
      </div>
      {open && hasWork && (
        <ul className="flex max-h-60 flex-col overflow-y-auto border-t py-1" data-hermes-work-list>
          {subagents.map(subRow)}
          {processes.map(procRow)}
        </ul>
      )}
    </div>
  )
}
