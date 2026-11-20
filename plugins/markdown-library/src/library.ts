/** Состояние библиотеки: папки, деревья, раскрытые узлы и открытые во вкладках документы. */
import { FileError, type FileChange, type FileNode, type FileRoot, type PluginContext, type TabOpenMode } from "@nakama/plugin-api"

import { DocSession, type FileRef } from "./document"
import { applyEdits, buildNameIndex, linkEdits, mayLink, oldPathOf, type Rename } from "./links"
import { Observable } from "./observable"

export const EXTENSIONS = ["md", "markdown"]
export const EDITOR_PAGE = "editor"

export interface RootState {
  info: FileRoot
  tree: FileNode[] | null
  error?: string
}

const nodeKey = (root: string, path: string) => `${root}\0${path}`
const MD_EXT = /\.(md|markdown)$/i
const nameOf = (path: string) => path.split("/").pop() ?? path
/** `path` совпадает с `prefix` или лежит внутри папки `prefix`; возвращает остаток или null. */
const under = (path: string, prefix: string) =>
  path === prefix ? "" : path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : null

export interface NodeRef {
  root: string
  path: string
  kind: "file" | "dir"
}

/** Переименование в дереве; новый файл открывается после ввода имени (иначе редактор заберёт фокус). */
export type RenameTarget = NodeRef & { openAfter?: boolean }

/** Ресурс вкладки документа — абсолютный путь файла. */
export const resourceOf = (file: FileRef) => `${file.root}/${file.path}`
/** Текст вкладки — имя файла без .md. */
export const tabTitleOf = (resource: string) => (resource.split("/").pop() ?? resource).replace(MD_EXT, "")

export class Library extends Observable {
  roots: RootState[] = []
  ready = false
  error?: string
  /**
   * Документы открытых вкладок (по ресурсу): у каждого своё состояние редактора и история правок.
   * Создаётся, когда вкладку впервые делают активной; закрыли вкладку — документ сохраняется и уходит.
   */
  private sessions = new Map<string, DocSession>()
  private sessionSubs = new Map<DocSession, () => void>()
  /** Элемент, имя которого сейчас правится в дереве. */
  renaming: RenameTarget | null = null

  private expanded: Set<string>
  /** Корни раскрыты по умолчанию — запоминаем свёрнутые. */
  private collapsedRoots: Set<string>
  private reloading = new Map<string, Promise<void>>()

  constructor(private ctx: PluginContext) {
    super()
    this.expanded = new Set(ctx.settings.get<string[]>("expanded", []))
    this.collapsedRoots = new Set(ctx.settings.get<string[]>("collapsedRoots", []))
    ctx.onDispose(ctx.tabs.subscribe(() => this.syncSessions()))
  }

  /** Документ активной вкладки. */
  get session(): DocSession | null {
    const r = this.ctx.tabs.active(EDITOR_PAGE)
    return r ? (this.sessions.get(r) ?? null) : null
  }

  /** Файл по ресурсу вкладки: папка библиотеки — самый длинный подходящий префикс. */
  fileOf(resource: string): FileRef | null {
    const root = this.roots
      .map((r) => r.info.path)
      .filter((p) => resource.startsWith(`${p}/`))
      .sort((a, b) => b.length - a.length)[0]
    return root ? { root, path: resource.slice(root.length + 1) } : null
  }

  /** Вкладки изменились: документ для активной — создать, для закрытых — сохранить и убрать. */
  private syncSessions() {
    const active = this.ctx.tabs.active(EDITOR_PAGE)
    if (active && !this.sessions.has(active)) {
      const file = this.fileOf(active)
      if (file) this.addSession(active, file)
    }
    const open = new Set(this.ctx.tabs.list(EDITOR_PAGE))
    for (const [r, s] of this.sessions) if (!open.has(r)) void this.dropSession(r, s)
    this.notify()
  }

  private addSession(resource: string, file: FileRef) {
    const session = new DocSession(this.ctx, file)
    this.sessions.set(resource, session)
    this.sessionSubs.set(
      session,
      session.subscribe(() => {
        // Первая правка — временная вкладка становится постоянной.
        if (session.status === "dirty") this.ctx.tabs.keep(EDITOR_PAGE, resourceOf(session.file))
        // Изменения документа (заголовок, статус) — изменения библиотеки для подписчиков.
        this.notify()
      }),
    )
    void session.load()
  }

  private async dropSession(resource: string, session: DocSession) {
    if (this.sessions.get(resource) !== session) return
    this.sessions.delete(resource)
    this.sessionSubs.get(session)?.()
    this.sessionSubs.delete(session)
    await session.dispose()
    this.notify()
  }

  /** Сохранить и убрать документы внутри `prefix` (папку удаляют) — до самой операции с диском. */
  private async dropSessionsUnder(prefix: string) {
    const hit = [...this.sessions].filter(([r]) => r === prefix || r.startsWith(`${prefix}/`))
    await Promise.all(hit.map(([r, s]) => this.dropSession(r, s)))
  }

  /** Документ файла, если он открыт во вкладке. */
  sessionOf(file: FileRef): DocSession | null {
    return this.sessions.get(resourceOf(file)) ?? null
  }

  /** Перед закрытием окна. */
  flushAll() {
    return Promise.all([...this.sessions.values()].map((s) => s.flush()))
  }

  /** Плагин выключают или перезагружают: дописать несохранённое. */
  async closeAll() {
    await Promise.all([...this.sessions].map(([r, s]) => this.dropSession(r, s)))
  }

  async load() {
    try {
      const infos = await this.ctx.files.roots()
      this.roots = infos.map((info) => ({ info, tree: null }))
      this.ready = true
      // Папки известны — документ восстановленной вкладки можно открыть.
      this.syncSessions()
      await Promise.all(infos.map((r) => this.reloadTree(r.path)))
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
      this.ready = true
      this.notify()
    }
  }

  async addRoot() {
    const info = await this.ctx.files.addRoot({ title: this.ctx.i18n.t("pickFolder") })
    if (!info) return
    if (!this.roots.some((r) => r.info.path === info.path)) {
      this.roots = [...this.roots, { info, tree: null }]
      this.notify()
    }
    await this.reloadTree(info.path)
  }

  async removeRoot(root: string) {
    await this.dropSessionsUnder(root)
    this.ctx.tabs.close(EDITOR_PAGE, root)
    await this.ctx.files.removeRoot(root)
    this.roots = this.roots.filter((r) => r.info.path !== root)
    this.expanded = new Set([...this.expanded].filter((k) => !k.startsWith(`${root}\0`)))
    this.collapsedRoots.delete(root)
    this.saveExpanded()
    this.notify()
  }

  /** Перечитать дерево; одновременные запросы для одной папки склеиваются. */
  reloadTree(root: string): Promise<void> {
    const running = this.reloading.get(root)
    if (running) return running.then(() => this.reloadTree(root))
    const job = (async () => {
      let next: Partial<RootState>
      try {
        const roots = await this.ctx.files.roots()
        const info = roots.find((r) => r.path === root)
        if (!info) return
        next = info.exists
          ? { info, tree: await this.ctx.files.tree(root, { extensions: EXTENSIONS, keepEmptyDirs: true }), error: undefined }
          : { info, tree: [], error: undefined }
      } catch (e) {
        next = { error: e instanceof Error ? e.message : String(e) }
      }
      this.roots = this.roots.map((r) => (r.info.path === root ? { ...r, ...next } : r))
      this.notify()
    })().finally(() => this.reloading.delete(root))
    this.reloading.set(root, job)
    return job
  }

  isExpanded(root: string, path: string) {
    return path === "" ? !this.collapsedRoots.has(root) : this.expanded.has(nodeKey(root, path))
  }

  setExpanded(root: string, path: string, open: boolean) {
    const set = path === "" ? this.collapsedRoots : this.expanded
    const key = path === "" ? root : nodeKey(root, path)
    if (open === (path === "")) set.delete(key)
    else set.add(key)
    this.saveExpanded()
    this.notify()
  }

  private saveExpanded() {
    this.ctx.settings.set("expanded", [...this.expanded])
    this.ctx.settings.set("collapsedRoots", [...this.collapsedRoots])
  }

  /** Файл — документ активной вкладки (подсветка в дереве). */
  isOpen(file: FileRef) {
    return this.ctx.tabs.active(EDITOR_PAGE) === resourceOf(file)
  }

  /**
   * Открыть файл во вкладке: `browse` — клик в дереве, `keep` — двойной клик, `new` — новая вкладка.
   * Что именно произойдёт (временная вкладка, текущая), решает настройка приложения.
   */
  open(file: FileRef, how: TabOpenMode = "browse") {
    const resource = resourceOf(file)
    this.ctx.tabs.open({ page: EDITOR_PAGE, resource, title: tabTitleOf(resource), tooltip: resource }, how)
  }

  /** «Показать в библиотеке» из меню вкладки: раскрыть папки до файла и прокрутить к нему. */
  showInTree(resource: string) {
    const file = this.fileOf(resource)
    if (!file) return
    this.collapsedRoots.delete(file.root)
    const parts = file.path.split("/").slice(0, -1)
    parts.forEach((_, i) => this.expanded.add(nodeKey(file.root, parts.slice(0, i + 1).join("/"))))
    this.saveExpanded()
    this.notify()
    this.ctx.sidebar.reveal("tree")
    requestAnimationFrame(() =>
      document.querySelector(`[data-ml-root="${CSS.escape(file.root)}"] [data-ml-node="${CSS.escape(file.path)}"]`)?.scrollIntoView({ block: "nearest" }),
    )
  }

  // ---------- операции с файлами ----------

  /** Операция из меню: ошибка — в уведомление приложения. */
  private async attempt(op: () => Promise<void>) {
    try {
      await op()
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("error.action"), {
        kind: "error",
        description: e instanceof Error ? e.message : String(e),
      })
    }
  }

  /** Свободное имя: «Без названия.md», «Без названия 1.md», ... — создание повторяется при `exists`. */
  private async createUnique(base: string, ext: string, create: (name: string) => Promise<{ path: string }>) {
    for (let i = 0; i < 1000; i++) {
      const name = `${base}${i ? ` ${i}` : ""}${ext}`
      try {
        return (await create(name)).path
      } catch (e) {
        if (!(e instanceof FileError && e.code === "exists")) throw e
      }
    }
    throw new Error(`no free name for ${base}${ext}`)
  }

  /** Новый файл в папке: создаётся с временным именем и сразу открывается на переименование. */
  newFile(root: string, dir: string) {
    return this.attempt(async () => {
      const path = await this.createUnique(this.ctx.i18n.t("untitled"), ".md", (name) =>
        this.ctx.files.createFile(root, dir, name),
      )
      this.setExpanded(root, dir, true)
      await this.reloadTree(root)
      this.startRename({ root, path, kind: "file", openAfter: true })
    })
  }

  newFolder(root: string, dir: string) {
    return this.attempt(async () => {
      const path = await this.createUnique(this.ctx.i18n.t("newFolderName"), "", (name) =>
        this.ctx.files.createDir(root, dir, name),
      )
      this.setExpanded(root, dir, true)
      await this.reloadTree(root)
      this.startRename({ root, path, kind: "dir" })
    })
  }

  startRename(node: RenameTarget) {
    this.renaming = node
    this.notify()
  }

  cancelRename() {
    const r = this.renaming
    this.renaming = null
    this.notify()
    if (r?.openAfter) this.open({ root: r.root, path: r.path }, "keep")
  }

  /**
   * Переименовать. Для файлов правится имя без расширения — `.md` сохраняется,
   * если пользователь не ввёл своё. Возвращает текст ошибки (поле ввода остаётся) или null.
   */
  async commitRename(node: RenameTarget, input: string): Promise<string | null> {
    const oldName = nameOf(node.path)
    const ext = node.kind === "file" ? (oldName.match(MD_EXT)?.[0] ?? "") : ""
    const typed = input.trim()
    const newName = ext && !MD_EXT.test(typed) ? `${typed}${ext}` : typed
    if (!typed || newName === oldName) {
      this.cancelRename()
      return null
    }
    // Список файлов до переименования — по нему разрешаются [[имя]] в документах.
    const before = this.markdownFiles(node.root)
    try {
      const { path } = await this.ctx.files.rename(node.root, node.path, newName)
      this.renaming = null
      this.movePaths(node.root, node.path, path)
      await this.reloadTree(node.root)
      // Только что созданному файлу ссылок ещё никто не ставил.
      if (!node.openAfter) await this.updateLinks(node.root, { from: node.path, to: path, kind: node.kind }, before)
      if (node.openAfter) this.open({ root: node.root, path }, "keep")
      return null
    } catch (e) {
      if (e instanceof FileError && e.code === "exists") return this.ctx.i18n.t("error.exists", { name: newName })
      if (e instanceof FileError && e.code === "invalid_name") return this.ctx.i18n.t("error.invalidName")
      return e instanceof Error ? e.message : String(e)
    }
  }

  private markdownFiles(root: string): string[] {
    const out: string[] = []
    const walk = (nodes: FileNode[] | null | undefined) =>
      nodes?.forEach((n) => (n.kind === "file" ? out.push(n.path) : walk(n.children)))
    walk(this.roots.find((r) => r.info.path === root)?.tree)
    return out
  }

  /**
   * Ссылки на переименованный файл или папку во всех документах этой папки-корня.
   * Открытый документ правится в редакторе (с Ctrl+Z и автосохранением), остальные —
   * на диске с проверкой версии: изменённый снаружи файл не затирается, а попадает в список ошибок.
   */
  private async updateLinks(root: string, rename: Rename, before: string[]) {
    const index = buildNameIndex(before)
    const docs = this.markdownFiles(root)
    const updated: string[] = []
    const failed: string[] = []
    const one = async (path: string) => {
      const oldPath = oldPathOf(path, rename)
      const compute = (text: string) => (mayLink(text, rename) ? linkEdits(text, oldPath, rename, index) : [])
      const s = this.sessionOf({ root, path })
      if (s) {
        if (s.applyEdits(compute) > 0) updated.push(path)
        return
      }
      try {
        const disk = await this.ctx.files.readText(root, path)
        const edits = compute(disk.content)
        if (edits.length === 0) return
        await this.ctx.files.writeText(root, path, applyEdits(disk.content, edits), { expectedVersion: disk.version })
        updated.push(path)
      } catch (e) {
        this.ctx.log.warn("links", path, e)
        failed.push(path)
      }
    }
    // Не больше 8 файлов одновременно.
    const queue = [...docs]
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let p = queue.shift(); p !== undefined; p = queue.shift()) await one(p)
    }))
    const t = this.ctx.i18n.t
    if (updated.length) {
      this.ctx.ui.toast(t("links.updated", { count: updated.length }), {
        kind: "success",
        description: updated.map((p) => p.replace(/\.(md|markdown)$/i, "")).join(", "),
      })
    }
    if (failed.length) {
      this.ctx.ui.toast(t("links.failedTitle"), { kind: "error", description: failed.join(", ") })
    }
  }

  /** После переименования: открытые документы, их вкладки и раскрытые папки — на новые пути. */
  private movePaths(root: string, from: string, to: string) {
    for (const [r, s] of [...this.sessions]) {
      const rest = s.file.root === root ? under(s.file.path, from) : null
      if (rest === null) continue
      s.moveTo({ root, path: to + rest })
      this.sessions.delete(r)
      this.sessions.set(resourceOf(s.file), s)
    }
    const fromR = resourceOf({ root, path: from })
    this.ctx.tabs.retarget(EDITOR_PAGE, fromR, resourceOf({ root, path: to }), (r) => ({ title: tabTitleOf(r), tooltip: r }))
    this.expanded = new Set(
      [...this.expanded].map((k) => {
        const [r, p] = k.split("\0")
        const tail = r === root ? under(p, from) : null
        return tail === null ? k : nodeKey(root, to + tail)
      }),
    )
    this.saveExpanded()
    this.notify()
  }

  /** В корзину после подтверждения. Открытый документ (или папку с ним) сначала закрываем. */
  async trash(node: NodeRef) {
    const t = this.ctx.i18n.t
    const name = node.kind === "file" ? nameOf(node.path).replace(MD_EXT, "") : nameOf(node.path)
    const ok = await this.ctx.ui.confirm({
      title: t("delete.title", { name }),
      description: t(node.kind === "file" ? "delete.fileBody" : "delete.dirBody"),
      confirmLabel: t("delete.confirm"),
      danger: true,
    })
    if (!ok) return
    await this.attempt(async () => {
      const resource = resourceOf(node)
      await this.dropSessionsUnder(resource)
      this.ctx.tabs.close(EDITOR_PAGE, resource)
      await this.ctx.files.trash(node.root, node.path)
      await this.reloadTree(node.root)
    })
  }

  reveal(root: string, path: string) {
    return this.attempt(() => this.ctx.files.reveal(root, path))
  }

  /** Абсолютный путь — в буфер обмена. */
  copyPath(root: string, path: string) {
    const abs = path ? `${root}/${path}` : root
    return this.attempt(async () => {
      try {
        await navigator.clipboard.writeText(abs)
      } catch {
        // Запасной путь для движков без Clipboard API.
        const area = document.createElement("textarea")
        area.value = abs
        area.style.position = "fixed"
        area.style.opacity = "0"
        document.body.append(area)
        area.select()
        const ok = document.execCommand("copy")
        area.remove()
        if (!ok) throw new Error("clipboard is not available")
      }
      this.ctx.ui.toast(this.ctx.i18n.t("copied"), { kind: "success", description: abs })
    })
  }

  /** Событие наблюдателя: перечитать дерево и, если задет открытый файл, сам файл. */
  onFsChange(change: FileChange) {
    if (!this.roots.some((r) => r.info.path === change.root)) return
    void this.reloadTree(change.root)
    for (const s of this.sessions.values()) {
      if (s.file.root !== change.root) continue
      const hit = change.paths.some((p) => p === s.file.path || s.file.path.startsWith(`${p}/`))
      if (hit) void s.onDiskChange()
    }
  }
}
