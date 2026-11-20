/** Открытый diff одного файла: что сравниваем, настройки показа, загрузка и обновление. */
import type { GitChange, GitDiffKind, PluginContext } from "@nakama/plugin-api"

import { fileHeader, parseDiff, type DiffLine, type FileDiff } from "./diff.ts"
import { rangeOf } from "./patch.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

export interface DiffTarget {
  /** Рабочий каталог (репозиторий или worktree). */
  path: string
  kind: GitDiffKind
  file: string
  origPath?: string | null
  /** Коммит (`kind: "commit"`). */
  oid?: string
  /** Запись stash (её diff показывается во вкладке «Изменения», а не в панели коммита). */
  stash?: boolean
}

export type DiffMode = "unified" | "split"
export const DIFF_MODE_DEFAULT: DiffMode = "unified"
/** «Весь файл» — столько строк контекста (как `MAX_CONTEXT` в ядре). */
export const FULL_CONTEXT = 1_000_000

export const sameTarget = (a: DiffTarget | null, b: DiffTarget | null) =>
  !!a && !!b && a.path === b.path && a.kind === b.kind && a.file === b.file && a.oid === b.oid

export class DiffStore extends Observable {
  target: DiffTarget | null = null
  file: FileDiff | null = null
  /** Заголовок файла из текста diff — для патчей частичного индексирования. */
  header: string | null = null
  /** Выбранные строки изменений (частичное индексирование). */
  selected = new Set<DiffLine>()
  private anchor: DiffLine | null = null
  /** Изменений нет (файл совпадает или стал таким после обновления). */
  empty = false
  truncated = false
  loading = false
  error?: string

  mode: DiffMode
  fullFile: boolean
  ignoreWhitespace: boolean

  private generation = 0

  constructor(
    private ctx: PluginContext,
    private repos: Repos,
  ) {
    super()
    this.mode = ctx.settings.get<DiffMode>("diffMode", DIFF_MODE_DEFAULT)
    this.fullFile = ctx.settings.get<boolean>("diffFullFile", false)
    this.ignoreWhitespace = ctx.settings.get<boolean>("diffIgnoreWhitespace", false)
  }

  open(target: DiffTarget) {
    if (sameTarget(this.target, target)) return
    this.target = target
    this.file = null
    this.empty = false
    void this.load()
  }

  close() {
    if (!this.target) return
    this.generation++
    this.target = null
    this.file = null
    this.loading = false
    this.error = undefined
    this.notify()
  }

  setMode(mode: DiffMode) {
    this.mode = mode
    this.ctx.settings.set("diffMode", mode)
    this.notify()
  }

  setFullFile(full: boolean) {
    this.fullFile = full
    this.ctx.settings.set("diffFullFile", full)
    void this.load()
  }

  setIgnoreWhitespace(ignore: boolean) {
    this.ignoreWhitespace = ignore
    this.ctx.settings.set("diffIgnoreWhitespace", ignore)
    void this.load()
  }

  async load() {
    const target = this.target
    if (!target) return
    const gen = ++this.generation
    this.loading = true
    this.error = undefined
    this.notify()
    try {
      const { path, ...query } = target
      const res = await this.ctx.git.diff(path, {
        ...query,
        context: this.fullFile ? FULL_CONTEXT : 3,
        ignoreWhitespace: this.ignoreWhitespace,
      })
      if (gen !== this.generation) return
      const files = parseDiff(res.text)
      this.file = files[0] ?? null
      this.header = fileHeader(res.text)
      // Строки после перечитывания — новые объекты: прежний выбор к ним не относится.
      this.selected = new Set()
      this.anchor = null
      this.empty = files.length === 0
      this.truncated = res.truncated
    } catch (e) {
      if (gen !== this.generation) return
      this.file = null
      this.error = this.repos.describe(e)
    }
    this.loading = false
    this.notify()
  }

  /** Выбрать или снять строку; с Shift — все изменения от предыдущей выбранной до этой. */
  toggle(line: DiffLine, range: boolean) {
    if (line.kind === "ctx" || !this.file) return
    const next = new Set(this.selected)
    if (range && this.anchor) {
      const all = this.file.hunks.flatMap((h) => h.lines)
      for (const l of rangeOf(all, this.anchor, line)) next.add(l)
    } else if (next.has(line)) next.delete(line)
    else next.add(line)
    this.anchor = line
    this.selected = next
    this.notify()
  }

  clearSelection() {
    if (this.selected.size === 0) return
    this.selected = new Set()
    this.anchor = null
    this.notify()
  }

  /** Файлы или индекс рабочего каталога изменились — diff незакоммиченного файла перечитать. */
  onRepoChange(change: GitChange) {
    const target = this.target
    if (!target || target.kind === "commit") return
    const repo = this.repos.list.find((r) => r.repo.path === change.repo)
    if (!repo?.trees.some((t) => t.wt.path === target.path)) return
    if (change.what.includes("files") && !change.worktrees.includes(target.path) && change.what.every((w) => w === "files")) return
    void this.load()
  }
}
