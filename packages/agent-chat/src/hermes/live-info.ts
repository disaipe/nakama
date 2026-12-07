/**
 * Живые сведения о сессиях Hermes для окна: фоновая работа после хода (`subagent.roster`),
 * субагенты и процессы открытой сессии (`subagent.list`, `process.list`) и счётчики `/status`
 * (`session.stats`). Событий об этом gateway не шлёт: окно опрашивает (как Hermes desktop).
 * Общий код плагина hermes и драйвера Hermes в «Агентах».
 */
import { HermesError } from "@nakama/plugin-api"

import type { HermesRequest } from "./client.ts"
import { parseStats, sameStats, type SessionStats } from "./session-stats.ts"
import { EMPTY_WORK, parseWork, sameWork, type SessionWork } from "../work.ts"
import type { WorkSource } from "../work-stack.tsx"

/** Работа после хода: субагенты и фоновые процессы сессии. */
export interface LiveWork {
  subagents: number
  background: number
}

/** Ответ `subagent.roster` → id сессии → счётчики (пустые записи не в счёт). */
export function parseRoster(raw: unknown): Map<string, LiveWork> {
  const out = new Map<string, LiveWork>()
  const list = raw && typeof raw === "object" ? (raw as { sessions?: unknown }).sessions : null
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || typeof r !== "object") continue
    const { session_id: id, subagents, background } = r as Record<string, unknown>
    const w = { subagents: typeof subagents === "number" ? subagents : 0, background: typeof background === "number" ? background : 0 }
    if (typeof id === "string" && id && (w.subagents > 0 || w.background > 0)) out.set(id, w)
  }
  return out
}

/** Те же счётчики: чтобы не перерисовывать список на каждом опросе. */
export function sameRoster(a: Map<string, LiveWork>, b: Map<string, LiveWork>) {
  if (a.size !== b.size) return false
  for (const [id, w] of a) {
    const o = b.get(id)
    if (!o || o.subagents !== w.subagents || o.background !== w.background) return false
  }
  return true
}

/**
 * Метода нет: отказ ядра (его нет в списке старого бинарника) или gateway не знает метода
 * (JSON-RPC −32601, старый Hermes). Тогда не спрашивать до переподключения. Прочие ошибки gateway
 * (`not_found`, пока сессия ещё не ожила после `session.resume`) временные: следующий опрос повторит.
 */
const unsupported = (e: unknown) => e instanceof HermesError && (e.code === "denied" || (e.code === "gateway" && e.gateway?.code === -32601))

export interface LiveInfoHost {
  request: HermesRequest
  changed: () => void
  /** Соединение есть и окно живо: иначе не спрашивать. */
  live: () => boolean
}

export class HermesLiveInfo implements WorkSource {
  /** Сессии, где после хода работают субагенты и фоновые процессы. */
  roster = new Map<string, LiveWork>()
  private readonly work = new Map<string, SessionWork>()
  private readonly stats = new Map<string, SessionStats>()
  private rosterOff = false
  private workOff = false
  private statsOff = false
  private readonly host: LiveInfoHost

  constructor(host: LiveInfoHost) {
    this.host = host
  }

  /** Новое соединение: методы снова пробуются (Hermes могли обновить). */
  reset() {
    this.rosterOff = false
    this.workOff = false
    this.statsOff = false
  }

  /** Перечитать `subagent.roster`; `true`: список изменился. */
  async refreshRoster(): Promise<boolean> {
    if (this.rosterOff || !this.host.live()) return false
    try {
      const next = parseRoster(await this.host.request("subagent.roster", {}, { timeoutMs: 10_000 }))
      if (sameRoster(next, this.roster)) return false
      this.roster = next
      this.host.changed()
      return true
    } catch (e) {
      if (unsupported(e)) this.rosterOff = true
      return false
    }
  }

  /** Субагенты и фоновые процессы сессии (опрашивает открытый чат). */
  workOf(id: string): SessionWork {
    return this.work.get(id) ?? EMPTY_WORK
  }

  /** `subagent.roster` сообщил о живой фоновой работе сессии. */
  hasLiveWork(id: string): boolean {
    return this.roster.has(id)
  }

  /** Перечитать работу сессии: `subagent.list` и `process.list` (нужна живая сессия: открытый чат). */
  async refreshWork(id: string) {
    if (this.workOff || !this.host.live()) return
    let failed = false
    const ask = (method: "subagent.list" | "process.list") =>
      this.host.request(method, { session_id: id }, { timeoutMs: 10_000 }).catch((e: unknown) => {
        if (unsupported(e)) this.workOff = true
        failed = true
        return null
      })
    const [subs, procs] = await Promise.all([ask("subagent.list"), ask("process.list")])
    // Неудачный опрос не стирает показанную работу: ответа нет, а не «работы нет».
    if (failed && !this.workOff) return
    const next = parseWork(subs, procs)
    if (sameWork(next, this.workOf(id))) return
    if (next.subagents.length || next.processes.length) this.work.set(id, next)
    else this.work.delete(id)
    this.host.changed()
  }

  /** Сведения `/status` о сессии; `null`: ещё не прочитаны или недоступны. */
  statsOf(id: string): SessionStats | null {
    return this.stats.get(id) ?? null
  }

  /** Сведения уже читались (панель их показывает): после хода перечитать. */
  hasStats(id: string): boolean {
    return this.stats.has(id)
  }

  get statsAvailable() {
    return !this.statsOff
  }

  /** Перечитать `session.stats`: панель открыла сессию, ход кончился, опрос во время хода. */
  async refreshStats(id: string) {
    if (this.statsOff || !this.host.live()) return
    let next: SessionStats
    try {
      next = parseStats(await this.host.request("session.stats", { session_id: id }, { timeoutMs: 10_000 }))
    } catch (e) {
      if (unsupported(e)) {
        this.statsOff = true
        this.host.changed()
      }
      return
    }
    if (sameStats(next, this.statsOf(id))) return
    this.stats.set(id, next)
    this.host.changed()
  }
}
