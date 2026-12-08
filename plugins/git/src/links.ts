/**
 * Ссылки из других плагинов (хеш коммита и папка сессии в чате агента): какой рабочий каталог
 * подключённых репозиториев содержит папку и в каком из них искать коммит. Чистые функции.
 */

/** Хеш коммита, как его пишут в тексте: 7–40 строчных шестнадцатеричных знаков. */
export const isCommitHash = (s: string): boolean => /^[0-9a-f]{7,40}$/.test(s)

/** Рабочий каталог (репозиторий или его worktree). */
export interface TreeRef {
  /** Основной каталог репозитория (его путь в списке плагина). */
  repo: string
  path: string
}

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`)

/** Рабочий каталог, внутри которого лежит `cwd` (самый глубокий: worktree внутри репозитория); нет: `null`. */
export function treeOf(trees: readonly TreeRef[], cwd: string): TreeRef | null {
  let best: TreeRef | null = null
  for (const t of trees) if (inside(t.path, cwd) && (!best || t.path.length > best.path.length)) best = t
  return best
}

/**
 * Где искать коммит: сначала рабочий каталог папки сессии, затем основные каталоги остальных
 * репозиториев (коммиты worktree общие с репозиторием, его каталог не повторяется).
 */
export function searchOrder(trees: readonly TreeRef[], cwd: string | null): string[] {
  const own = cwd ? treeOf(trees, cwd) : null
  const out = own ? [own.path] : []
  for (const t of trees) {
    if (t.path !== t.repo || t.repo === own?.repo) continue
    out.push(t.path)
  }
  return out
}
