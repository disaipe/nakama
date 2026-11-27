/**
 * Работа сессии рядом с полем ввода (как «status stack» Hermes desktop): субагенты (`subagent.list`)
 * и фоновые процессы (`process.list`). Только разбор ответов — без запросов и DOM.
 */

export type WorkState = "running" | "done" | "failed"

export interface SubagentWork {
  id: string
  goal: string
  state: WorkState
  /** Статус как прислал Hermes (`running`, `queued`, `completed`…). */
  status: string
  /** Последний вызванный инструмент. */
  tool: string
  tools: number
  depth: number
}

export interface ProcessWork {
  id: string
  command: string
  state: WorkState
  status: string
  exitCode: number | null
  uptime: number | null
  /** Хвост вывода (до 4000 символов от gateway). */
  output: string
}

export interface SessionWork {
  subagents: SubagentWork[]
  processes: ProcessWork[]
}

export const EMPTY_WORK: SessionWork = { subagents: [], processes: [] }

const str = (v: unknown) => (typeof v === "string" ? v : "")
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
const list = (raw: unknown, key: string): Record<string, unknown>[] => {
  const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : null
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []
}

const DONE = new Set(["completed", "complete", "done", "finished", "exited", "succeeded", "success"])
const FAILED = new Set(["failed", "error", "errored", "killed", "cancelled", "canceled", "interrupted", "timeout", "timed_out"])

/** Статус Hermes → работает / готово / ошибка; ненулевой код выхода — ошибка. */
export function workState(status: string, exitCode: number | null = null): WorkState {
  const s = status.toLowerCase()
  if (FAILED.has(s) || (exitCode !== null && exitCode !== 0)) return "failed"
  if (DONE.has(s) || exitCode === 0) return "done"
  return "running"
}

/** Ответы `subagent.list` и `process.list` (любой может быть `null`, если запрос не удался). */
export function parseWork(subs: unknown, procs: unknown): SessionWork {
  const subagents = list(subs, "subagents").map((a): SubagentWork => {
    const status = str(a.status) || "running"
    return {
      id: str(a.subagent_id) || str(a.child_session_id) || str(a.goal),
      goal: str(a.goal) || str(a.subagent_id),
      state: workState(status),
      status,
      tool: str(a.last_tool),
      tools: num(a.tool_count) ?? 0,
      depth: Math.max(1, num(a.depth) ?? 1),
    }
  })
  const processes = list(procs, "processes").map((p): ProcessWork => {
    const status = str(p.status) || "running"
    const exitCode = num(p.exit_code)
    return {
      id: str(p.session_id) || String(num(p.pid) ?? str(p.command)),
      command: str(p.command),
      state: workState(status, exitCode),
      status,
      exitCode,
      uptime: num(p.uptime_seconds),
      output: str(p.output_tail) || str(p.output_preview),
    }
  })
  // Работающее — сверху; внутри групп порядок gateway.
  const rank = (s: WorkState) => (s === "running" ? 0 : 1)
  processes.sort((a, b) => rank(a.state) - rank(b.state))
  subagents.sort((a, b) => rank(a.state) - rank(b.state))
  return { subagents, processes }
}

/** Сколько работает сейчас (для строки-сводки и для того, продолжать ли опрос). */
export function runningCount(w: SessionWork) {
  return {
    subagents: w.subagents.filter((a) => a.state === "running").length,
    processes: w.processes.filter((p) => p.state === "running").length,
  }
}

/** Те же записи в том же виде — не перерисовывать (вывод процесса тоже сравнивается). */
export function sameWork(a: SessionWork, b: SessionWork) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** `95` → `1:35`, `3725` → `1:02:05`. */
export function formatUptime(seconds: number | null): string {
  if (seconds === null || seconds < 0) return ""
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, "0")
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`
}

/** Сколько записей в каком состоянии (строка-сводка: «в работе 1, готово 2»). */
export function stateCounts(items: readonly { state: WorkState }[]): Record<WorkState, number> {
  const c: Record<WorkState, number> = { running: 0, done: 0, failed: 0 }
  for (const x of items) c[x.state]++
  return c
}

const workKey = (sid: string, kind: "s" | "p", id: string) => `${sid}\0${kind}\0${id}`

/**
 * Что показывать над полем ввода. `process.list` отдаёт и давно завершённые процессы сессии —
 * они не новость, поэтому видно только работающее и то, что на глазах у окна было «в работе»
 * и закончилось (пока его не скрыли). Память — на время работы плагина, общая для вкладок.
 */
export class WorkMemory {
  private seen = new Set<string>()
  private hidden = new Set<string>()
  private listeners = new Set<() => void>()
  /** Растёт при «Скрыть завершённое»: стек у поля ввода и правая панель перерисовываются вместе. */
  revision = 0

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  visible(sid: string, work: SessionWork): SessionWork {
    const keep = (kind: "s" | "p") => (x: { id: string; state: WorkState }) => {
      const k = workKey(sid, kind, x.id)
      if (x.state === "running") {
        this.seen.add(k)
        return true
      }
      return this.seen.has(k) && !this.hidden.has(k)
    }
    return { subagents: work.subagents.filter(keep("s")), processes: work.processes.filter(keep("p")) }
  }

  /** «Скрыть завершённое»: убрать из сводки всё закончившееся в этой сессии. */
  hideFinished(sid: string, work: SessionWork) {
    for (const a of work.subagents) if (a.state !== "running") this.hidden.add(workKey(sid, "s", a.id))
    for (const p of work.processes) if (p.state !== "running") this.hidden.add(workKey(sid, "p", p.id))
    this.revision++
    this.listeners.forEach((fn) => fn())
  }
}

/** Общая память окна: стек над полем ввода и секция правой панели. */
export const workMemory = new WorkMemory()
