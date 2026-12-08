/**
 * Выгрузка простаивающих сессий агентов ACP: адаптер держит процесс агента на каждую открытую
 * сессию (`pi --mode rpc`, `claude` со своими MCP-серверами), пока сессию не закроют
 * (`session/close`). Сессия без хода, вопросов и очереди, которой не видно на экране, закрывается
 * через заданное в настройках время; открыть её снова: `session/load`.
 */

/** Настройка «Выгружать сессии без хода через», минуты; 0: не выгружать. */
export const UNLOAD_AFTER_KEY = "unloadAfter"
export const UNLOAD_AFTER_DEFAULT = 10
/** Как часто проверять простой. */
export const UNLOAD_CHECK_MS = 60_000

/** Открытая сессия на момент проверки: занята (ход, вопрос, очередь, на экране) или простаивает. */
export interface OpenSession {
  key: string
  busy: boolean
}

/**
 * Проверка простоя: занятые и впервые увиденные получают время `now`, простоявшие не меньше
 * `minutes` возвращаются к выгрузке. Время закрытых убирается. `minutes` ≤ 0: ничего не выгружать.
 */
export function idleSessions(open: OpenSession[], lastUse: Map<string, number>, now: number, minutes: number): string[] {
  const keys = new Set(open.map((s) => s.key))
  for (const key of [...lastUse.keys()]) if (!keys.has(key)) lastUse.delete(key)
  const out: string[] = []
  for (const s of open) {
    const since = lastUse.get(s.key)
    if (s.busy || since === undefined) lastUse.set(s.key, now)
    else if (minutes > 0 && now - since >= minutes * 60_000) out.push(s.key)
  }
  return out
}
