/**
 * Связь проекта Hermes (группа в дереве сессий: имя, цвет, значок, папки) и проекта доски «Задачи»
 * (git-репозиторий плагина: очередь, команда worktree) для диалога «Настройки проекта»: общего
 * объекта нет, пара находится по совпадению папки.
 */
import type { TreeProject } from "@nakama/agent-chat/session-tree.ts"

const norm = (p: string) => p.replace(/\/+$/, "") || "/"

/** Папки проекта Hermes, основная первой. */
function foldersOf(p: TreeProject): string[] {
  const all = p.hermes?.folders ?? p.folders.map((path) => ({ path, primary: path === p.path }))
  return [...all].sort((a, b) => Number(b.primary) - Number(a.primary)).map((f) => f.path)
}

/** Проект Hermes, у которого среди папок есть `repo` (с основной папкой `repo` в первую очередь). */
export function hermesProjectFor(projects: readonly TreeProject[], repo: string): TreeProject | null {
  const r = norm(repo)
  const own = projects.filter((p) => p.hermes)
  return own.find((p) => foldersOf(p)[0] && norm(foldersOf(p)[0]) === r) ?? own.find((p) => foldersOf(p).some((f) => norm(f) === r)) ?? null
}

/** Репозиторий доски среди папок проекта Hermes (основная папка первой); нет: `null`. */
export function repoFor(repos: readonly { path: string; exists: boolean }[], p: TreeProject): string | null {
  for (const f of foldersOf(p)) {
    const hit = repos.find((r) => r.exists && norm(r.path) === norm(f))
    if (hit) return hit.path
  }
  return null
}
