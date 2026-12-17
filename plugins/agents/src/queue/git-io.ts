/**
 * Файлы очереди через `ctx.git` (окно nakama): проект: репозиторий из списка плагина agents
 * (`ctx.git.addRepo`, диалог один раз), задачи в `.nakama/tasks/`, попытки в своих worktree
 * (`<репозиторий>.worktrees/<задача>-a<номер>`, ветка `nakama/<задача>-a<номер>` от `HEAD`).
 * У проекта может быть своя команда worktree (`bin/wt new {name} --base {base}`: каталог, база,
 * зависимости): тогда worktree создаёт она (`ctx.git.addWorktreeByScript`), имя и ветку решает она.
 * В `nakama-host` `ctx.git` нет: там нужен другой `QueueIo` (решение ночью 28).
 */
import type { Dispose, GitWorktree, PluginContext } from "@nakama/plugin-api"

import { TASKS_DIR, type QueueIo } from "./dispatcher.ts"

const code = (e: unknown): string | null => (e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : null)

/** Нет файла или папки: `null` вместо ошибки. */
async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p
  } catch (e) {
    if (code(e) === "not_found") return null
    throw e
  }
}

/**
 * Строка команды из настроек → argv: слова через пробелы, кавычки `"…"` и `'…'` держат пробелы
 * внутри слова. Пусто: `null` (обычный `git worktree add`).
 */
export function parseCommand(text: string): string[] | null {
  const out: string[] = []
  let cur = ""
  let word = false
  let quote: string | null = null
  for (const ch of text.trim()) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      word = true
    } else if (/\s/.test(ch)) {
      if (word) out.push(cur)
      cur = ""
      word = false
    } else {
      cur += ch
      word = true
    }
  }
  if (word) out.push(cur)
  return out.length ? out : null
}

/** Worktree по имени: ветка с этим именем или каталог с ним (`bin/wt` пишет каталог строчными). */
const named = (w: GitWorktree, name: string) => w.branch === name || (w.path.split("/").pop() ?? "").toLowerCase() === name.toLowerCase()

export function gitQueueIo(ctx: PluginContext, project: string, command: () => string[] | null = () => null): QueueIo {
  const git = ctx.git
  /** HEAD проекта: ядро принимает в `from` (и `{base}`) только хеш коммита. */
  const head = async () => {
    const oid = (await git.info(project)).head.oid
    if (!oid) throw new Error("the project has no commits yet: a worktree needs a commit to start from")
    return oid
  }
  /** Новый worktree: командой проекта (ветку выбирает она) или `git worktree add` с веткой `branch`. */
  const add = async (name: string, branch: string): Promise<{ path: string; branch: string }> => {
    const base = await head()
    const argv = command()
    if (!argv) return { path: await git.addWorktree(project, { location: { name }, newBranch: branch, from: base }), branch }
    // Ядро старше команды worktree проекта: понятная ошибка вместо «is not a function».
    if (typeof git.addWorktreeByScript !== "function") throw new Error("this nakama version cannot run a project worktree command: update the app")
    const path = await git.addWorktreeByScript(project, { argv, name, base })
    return { path, branch: (await git.info(path)).head.branch ?? name }
  }
  return {
    async list() {
      const entries = await orNull(git.listDir(project, TASKS_DIR))
      return (entries ?? []).filter((e) => !e.dir).map((e) => e.name)
    },
    async read(path) {
      return (await orNull(git.readFile(project, path)))?.content ?? null
    },
    async readIn(dir, path) {
      return (await orNull(git.readFile(dir, path)))?.content ?? null
    },
    async write(path, text) {
      await git.writeFile(project, path, text)
    },
    async create(path, text) {
      try {
        await git.createFile(project, path, text)
        return true
      } catch (e) {
        if (code(e) === "exists") return false
        throw e
      }
    },
    async worktree(task, attempt) {
      return (await add(`${task}-a${attempt}`, `nakama/${task}-a${attempt}`)).path
    },
    // Worktree цели: `goal-T2`, ветка `nakama/T2` (у команды проекта: её ветка) от HEAD проекта;
    // такой worktree уже есть (создан, а записать в цель не успели): он.
    async goalWorktree(goal) {
      const name = `goal-${goal}`
      const branch = `nakama/${goal}`
      const have = (await git.worktrees(project)).find((w, i) => i > 0 && !w.prunable && (command() ? named(w, name) : w.branch === branch))
      if (have) return { path: have.path, branch: have.branch ?? branch }
      return add(name, branch)
    },
  }
}

/** Изменения файлов проекта (и его worktree): повод для прохода диспетчера. */
export function watchQueue(ctx: PluginContext, project: string, onChange: () => void): Dispose {
  return ctx.git.onChange((c) => {
    if (c.repo === project && c.what.includes("files")) onChange()
  })
}
