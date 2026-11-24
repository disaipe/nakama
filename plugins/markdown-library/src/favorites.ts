/** Избранное библиотеки: файлы и папки из любых корней, в порядке добавления. Чистые функции. */

export interface Favorite {
  root: string
  path: string
  kind: "file" | "dir"
}

const same = (a: Favorite, root: string, path: string) => a.root === root && a.path === path
/** `path` совпадает с `prefix` или лежит внутри папки `prefix`; остаток пути или null. */
const under = (path: string, prefix: string) =>
  path === prefix ? "" : path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : null

export function isFavorite(list: readonly Favorite[], root: string, path: string): boolean {
  return list.some((f) => same(f, root, path))
}

/** Добавить в конец или убрать. */
export function toggleFavorite(list: readonly Favorite[], item: Favorite): Favorite[] {
  return isFavorite(list, item.root, item.path)
    ? list.filter((f) => !same(f, item.root, item.path))
    : [...list, { root: item.root, path: item.path, kind: item.kind }]
}

/** Переименовали файл или папку: отметки на них и на всё внутри переезжают, порядок сохраняется. */
export function movedFavorites(list: readonly Favorite[], root: string, from: string, to: string): Favorite[] {
  return list.map((f) => {
    const rest = f.root === root ? under(f.path, from) : null
    return rest === null ? f : { ...f, path: to + rest }
  })
}

/** Удалили файл или папку (или убрали корень — `path === ""`): отметки на них и внутри — тоже. */
export function removedFavorites(list: readonly Favorite[], root: string, path: string): Favorite[] {
  return list.filter((f) => f.root !== root || (path !== "" && under(f.path, path) === null))
}
