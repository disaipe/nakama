/** Состояние библиотеки: папки, деревья, раскрытые узлы и открытые во вкладках документы. */
import { FileError, type FileChange, type FileNode, type FileRoot, type PluginContext, type TabOpenMode } from "@nakama/plugin-api"

import { Assets } from "./assets"
import { DocSession, type FileRef } from "./document"
import { createImageSource, editorImages } from "./editor-images"
import { applyEdits, buildNameIndex, linkEdits, mayLink, oldPathOf, type Rename } from "./links"
import { Observable } from "./observable"
import { movedKeys, numberedName, pastedName } from "./attachments"
import { attachmentPaste } from "./editor-paste"
import { writeClipboard } from "./clipboard"
import { markdownEditing } from "./editing"
import { headingLine, headingsInText, splitAnchor, type LinkInfo } from "./link-edit"
import { headingsOf } from "./outline"
import { resolveWiki } from "./wiki"
import { linksTo, type Match, parseQuery, searchDoc, tagQuery } from "./search"
import { isFavorite, movedFavorites, removedFavorites, toggleFavorite, type Favorite } from "./favorites"
import { fileKind, isExternal, renamedFileName, resolveRelative, stripUrl, SUPPORTED_EXTENSIONS } from "./paths"
import { SyncModel } from "./sync"
import { NavHistory, type NavEntry } from "./nav-history"
import { collapsedProps, docMode, type Layout } from "./settings"
import { tagsOf } from "./frontmatter"
import { countTags } from "./properties"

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

/** Результаты поиска и ссылок на файл: документ и его строки. */
export interface ResultGroup {
  file: FileRef
  matches: Match[]
  /** Совпало имя файла (поиск). */
  byName?: boolean
}

/** Куда прокрутить документ после открытия (результат поиска, ссылка на файл). */
export interface Reveal {
  resource: string
  line: number
  col: number
  length: number
  query?: string
}

export interface NodeRef {
  root: string
  path: string
  kind: "file" | "dir"
}

/** Переименование в дереве; новый файл открывается после ввода имени (иначе редактор заберёт фокус). */
export type RenameTarget = NodeRef & { openAfter?: boolean }

/** Ресурс вкладки документа: абсолютный путь файла. */
export const resourceOf = (file: FileRef) => `${file.root}/${file.path}`
/** Текст вкладки: имя файла без .md. */
export const tabTitleOf = (resource: string) => (resource.split("/").pop() ?? resource).replace(MD_EXT, "")

export class Library extends Observable {
  roots: RootState[] = []
  ready = false
  error?: string
  /**
   * Документы открытых вкладок (по ресурсу): у каждого своё состояние редактора и история правок.
   * Создаётся, когда вкладку впервые делают активной; закрыли вкладку: документ сохраняется и уходит.
   */
  private sessions = new Map<string, DocSession>()
  private sessionSubs = new Map<DocSession, () => void>()
  /** Элемент, имя которого сейчас правится в дереве. */
  renaming: RenameTarget | null = null

  private expanded: Set<string>
  /** Корни раскрыты по умолчанию: запоминаем свёрнутые. */
  private collapsedRoots: Set<string>
  private reloading = new Map<string, Promise<void>>()

  /** Заметки и картинки корней для `[[…]]`, общий кэш картинок. */
  readonly assets: Assets
  /** Синхронизация папок с сервером. */
  readonly sync: SyncModel
  /** История переходов «Назад» / «Вперёд», своя у каждой группы вкладок. */
  readonly nav = new NavHistory()

  constructor(private ctx: PluginContext) {
    super()
    this.assets = new Assets(ctx)
    this.sync = new SyncModel(ctx, async (file) => {
      await this.sessionOf(file)?.flush()
    })
    this.expanded = new Set(ctx.state.get<string[]>("expanded", []))
    this.collapsedRoots = new Set(ctx.state.get<string[]>("collapsedRoots", []))
    ctx.onDispose(ctx.tabs.subscribe(() => this.syncSessions()))
    // «Показывать все файлы» переключили: деревья перечитать.
    let all = this.showAll()
    ctx.onDispose(
      ctx.settings.subscribe(() => {
        if (all === this.showAll()) return
        all = this.showAll()
        for (const r of this.roots) void this.reloadTree(r.info.path)
      }),
    )
  }

  // ---------- поиск по библиотеке и ссылки на файл ----------

  /** Секция «Поиск» открыта (Ctrl+Shift+F); `focus` меняется: поле ввода получает фокус; `preset`: запрос задан не из поля. */
  search = { open: false, focus: 0, preset: 0, query: "", running: false, results: [] as ResultGroup[], truncated: false }
  backlinks: { target: FileRef; running: boolean; results: ResultGroup[] } | null = null
  pendingReveal: Reveal | null = null
  private texts = new Map<string, string>()
  private searchRun = 0

  openSearch() {
    this.search = { ...this.search, open: true, focus: this.search.focus + 1 }
    this.notify()
  }

  /** Поиск документов с тегом (щелчок по плашке в свойствах). */
  searchTag(tag: string) {
    const query = tagQuery(tag)
    this.search = { ...this.search, query, preset: this.search.preset + 1 }
    this.openSearch()
    void this.runSearch(query)
  }

  /** Теги всех документов библиотеки со счётчиками, частые первыми. */
  private async allTags() {
    const docs: string[][] = []
    await this.eachDoc(
      this.roots.map((r) => r.info.path),
      (_file, text) => void docs.push(tagsOf(text).map((r) => r.tag)),
      () => true,
    )
    return countTags(docs)
  }

  closeSearch() {
    this.searchRun++
    this.search = { ...this.search, open: false, running: false }
    this.notify()
  }

  /** Текст документа: открытый из редактора (с несохранённым), иначе с диска (с кэшем до изменения файла). */
  private async textOf(file: FileRef): Promise<string> {
    const s = this.sessionOf(file)
    if (s?.state) return s.text()
    const key = resourceOf(file)
    const cached = this.texts.get(key)
    if (cached !== undefined) return cached
    const { content } = await this.ctx.files.readText(file.root, file.path)
    this.texts.set(key, content)
    return content
  }

  /** Тексты всех документов библиотеки по очереди (не больше 8 чтений одновременно). */
  private async eachDoc(roots: string[], fn: (file: FileRef, text: string) => boolean | void, alive: () => boolean) {
    const queue = roots.flatMap((root) => this.markdownFiles(root).map((path) => ({ root, path })))
    let stop = false
    await Promise.all(
      Array.from({ length: Math.min(8, queue.length) }, async () => {
        for (let f = queue.shift(); f && !stop && alive(); f = queue.shift()) {
          try {
            if (fn(f, await this.textOf(f)) === false) stop = true
          } catch (e) {
            this.ctx.log.warn("search", f.path, e)
          }
        }
      }),
    )
  }

  /** Поиск текста во всех документах (без учёта регистра) и по именам файлов; `tag:имя`: по тегам. */
  async runSearch(query: string) {
    const run = ++this.searchRun
    const q = query.trim()
    this.search = { ...this.search, query, running: !!q, results: [], truncated: false }
    this.notify()
    if (!q) return
    const parsed = parseQuery(q)
    const groups: ResultGroup[] = []
    let total = 0
    const LIMIT = 1000
    await this.eachDoc(
      this.roots.map((r) => r.info.path),
      (file, text) => {
        const found = searchDoc(text, nameOf(file.path), parsed)
        if (found) {
          groups.push({ file, ...found })
          total += found.matches.length
        }
        return total < LIMIT
      },
      () => run === this.searchRun,
    )
    if (run !== this.searchRun) return
    // Порядок как в дереве: по папке библиотеки и пути.
    const order = new Map(this.roots.map((r, i) => [r.info.path, i]))
    groups.sort((a, b) => (order.get(a.file.root) ?? 0) - (order.get(b.file.root) ?? 0) || a.file.path.localeCompare(b.file.path))
    this.search = { ...this.search, running: false, results: groups, truncated: total >= LIMIT }
    this.notify()
  }

  /** «Найти ссылки»: документы этой папки библиотеки, которые ссылаются на файл. */
  async findBacklinks(target: FileRef) {
    this.backlinks = { target, running: true, results: [] }
    this.notify()
    const files = this.allFiles(target.root)
    const groups: ResultGroup[] = []
    const current = this.backlinks
    await this.eachDoc(
      [target.root],
      (file, text) => {
        if (file.path === target.path) return
        const matches = linksTo(text, file.path, target.path, files)
        if (matches.length) groups.push({ file, matches })
      },
      () => this.backlinks === current,
    )
    if (this.backlinks !== current) return
    groups.sort((a, b) => a.file.path.localeCompare(b.file.path))
    this.backlinks = { target, running: false, results: groups }
    this.notify()
  }

  closeBacklinks() {
    this.backlinks = null
    this.notify()
  }

  /** Открыть документ на совпадении: редактор выделит его, просмотр подсветит (поиск). */
  openAt(file: FileRef, m: Match, query?: string, how: TabOpenMode = "browse") {
    this.pendingReveal = { resource: resourceOf(file), line: m.line, col: m.col, length: m.length, query }
    this.open(file, how)
    this.notify()
  }

  /** Заголовки документа `path` (`null`: открытого в сессии `s`) для подсказок ссылок. */
  private async headingsOf(s: DocSession, path: string | null): Promise<string[]> {
    if (path === null || path === s.file.path) return s.state ? headingsOf(s.state).map((h) => h.text) : []
    if (fileKind(path) !== "note") return []
    try {
      const { content } = await this.ctx.files.readText(s.file.root, path)
      return headingsInText(content).map((h) => h.text)
    } catch {
      return []
    }
  }

  /**
   * Открыть ссылку из редактора: внешнюю в браузере, файл библиотеки во вкладке,
   * `#раздел` на этом заголовке (и в этом же документе).
   */
  async openLink(from: FileRef, link: LinkInfo, newTab = false) {
    const how: TabOpenMode = newTab ? "new" : "browse"
    let path: string | null
    let anchor: string
    if (link.kind === "wiki") {
      const hash = link.url.indexOf("#")
      const target = (hash < 0 ? link.url : link.url.slice(0, hash)).trim()
      anchor = hash < 0 ? "" : link.url.slice(hash + 1).trim()
      path = target ? resolveWiki(target, from.path, await this.assets.ready(from.root)) : from.path
    } else {
      if (isExternal(link.url)) {
        if (/^(https?|mailto):/i.test(link.url)) await this.ctx.ui.openUrl(link.url)
        return
      }
      const split = splitAnchor(link.url)
      anchor = split.anchor
      path = split.path ? resolveRelative(from.path, stripUrl(split.path)) : from.path
    }
    if (!path) {
      this.ctx.ui.toast(this.ctx.i18n.t("link.notFound"), { kind: "error", description: link.url })
      return
    }
    const file = { root: from.root, path }
    if (anchor && fileKind(path) === "note") {
      try {
        const open = this.sessionOf(file)
        const text = open?.text() ?? (await this.ctx.files.readText(file.root, path)).content
        const line = headingLine(text, anchor)
        if (line >= 0) {
          const lineText = text.split(/\r?\n/)[line]
          this.openAt(file, { line, col: 0, length: lineText.length, text: lineText }, undefined, how)
          return
        }
      } catch (e) {
        this.ctx.log.warn("openLink", path, e)
      }
    }
    this.open(file, how)
  }

  // ---------- история переходов (Назад / Вперёд) ----------

  /**
   * Есть ли ещё файл ресурса в библиотеке (записи удалённых «Назад» пропускает). Пока списки файлов
   * не прочитаны, считается, что есть.
   */
  navExists = (resource: string): boolean => {
    const file = this.fileOf(resource)
    if (!file) return false
    const node = this.nodeAt(file.root, file.path)
    if (node) return true
    if (fileKind(file.path) === "other") {
      // Список файлов знает только знакомые типы, дерево: прочие при «Показывать все файлы».
      return node === undefined || !this.showAll()
    }
    const files = this.assets.files(file.root)
    if (files) return files.includes(file.path)
    return node === undefined
  }

  canGoBack(group: number) {
    return this.nav.canBack(group, this.navExists)
  }

  canGoForward(group: number) {
    return this.nav.canForward(group, this.navExists)
  }

  /** «Назад» в группе: документ открывается как по ссылке (`browse`), вкладками решает настройка. */
  goBack(group: number) {
    this.goTo(this.nav.back(group, this.navExists))
  }

  goForward(group: number) {
    this.goTo(this.nav.forward(group, this.navExists))
  }

  private goTo(entry: NavEntry | null) {
    const file = entry && this.fileOf(entry.resource)
    if (!entry || !file) return
    // Документ открывается заново (вкладку заменили): курсор на строку, где с него ушли. Живой
    // документ помнит позицию сам; в просмотре позиция не восстанавливается.
    if (entry.line !== undefined && !this.sessions.has(entry.resource) && fileKind(file.path) === "note" && docMode(this.ctx) !== "preview") {
      this.pendingReveal = { resource: entry.resource, line: entry.line, col: 0, length: 0 }
    }
    this.open(file, "browse")
    this.notify()
  }

  /** Забрать отложенную прокрутку для документа (один раз). */
  takeReveal(file: FileRef): Reveal | null {
    const r = this.pendingReveal
    if (!r || r.resource !== resourceOf(file)) return null
    this.pendingReveal = null
    return r
  }

  // ---------- копирование, перемещение (буфер дерева и перетаскивание) ----------

  /** Скопированный или вырезанный в дереве элемент (Ctrl+C / Ctrl+X); вставка: Ctrl+V на папке. */
  clipboard: { op: "copy" | "cut"; node: NodeRef } | null = null
  /** Что тянут мышью и над чем сейчас (подсветка папки назначения). */
  dragging: NodeRef | null = null
  dropTarget: string | null = null

  setClipboard(op: "copy" | "cut", node: NodeRef) {
    this.clipboard = { op, node: { root: node.root, path: node.path, kind: node.kind } }
    this.notify()
  }

  clearClipboard() {
    if (!this.clipboard) return
    this.clipboard = null
    this.notify()
  }

  isCut(node: NodeRef) {
    const c = this.clipboard
    return c?.op === "cut" && c.node.root === node.root && c.node.path === node.path
  }

  setDropTarget(key: string | null) {
    if (this.dropTarget === key) return
    this.dropTarget = key
    this.notify()
  }

  /** Куда класть: в папку: в неё, на файл: в его папку, на корень: в корень. */
  static destOf(target: NodeRef): { root: string; dir: string } {
    return { root: target.root, dir: target.kind === "dir" ? target.path : target.path.split("/").slice(0, -1).join("/") }
  }

  /**
   * Можно ли положить `node` в папку `dir` корня `root`: не в саму себя и не внутрь себя.
   * Перетаскивание (`drag`) в папку, где он и так лежит, ничего не делать, даже с Ctrl:
   * копию рядом с собой делают Ctrl+C / Ctrl+V.
   */
  static canDrop(node: NodeRef, root: string, dir: string, op: "copy" | "move", drag = false) {
    if (node.root === root && node.kind === "dir" && (dir === node.path || dir.startsWith(`${node.path}/`))) return false
    const parent = node.path.split("/").slice(0, -1).join("/")
    return !((op === "move" || drag) && node.root === root && parent === dir)
  }

  /** Ctrl+V на элементе дерева: вставить скопированное или вырезанное. */
  paste(target: NodeRef) {
    const c = this.clipboard
    if (!c) return Promise.resolve()
    const { root, dir } = Library.destOf(target)
    if (c.op === "cut") {
      this.clipboard = null
      return this.transfer(c.node, root, dir, "move")
    }
    return this.transfer(c.node, root, dir, "copy")
  }

  /** Открытые документы внутри перемещённого `node`: принять новую версию файлов на диске. */
  private async resyncUnder(node: FileRef) {
    const prefix = resourceOf(node)
    await Promise.all([...this.sessions].filter(([r]) => r === prefix || r.startsWith(`${prefix}/`)).map(([, s]) => s.resync()))
  }

  /** Сохранить открытые документы внутри `node`, прежде чем трогать файлы на диске. */
  private async flushUnder(node: NodeRef) {
    const prefix = resourceOf(node)
    await Promise.all([...this.sessions].filter(([r]) => r === prefix || r.startsWith(`${prefix}/`)).map(([, s]) => s.flush()))
  }

  /**
   * Переместить или скопировать файл/папку в папку `dir` корня `root`. Внутри одной папки
   * библиотеки ссылки на перемещённое (и внутри перемещённых документов) исправляются,
   * у копий документов ведут на те же файлы, что у оригиналов.
   */
  transfer(node: NodeRef, root: string, dir: string, op: "copy" | "move", drag = false) {
    if (!Library.canDrop(node, root, dir, op, drag)) return Promise.resolve()
    return this.attempt(async () => {
      await this.flushUnder(node)
      const before = this.allFiles(node.root)
      try {
        // Перетаскивание не раскрывает папку назначения (её раскрывает только удержание над ней).
        if (op === "move") await this.moveTo(node, root, dir, before, !drag)
        else await this.copyTo(node, root, dir, before, !drag)
      } catch (e) {
        if (e instanceof FileError && e.code === "exists") throw new Error(this.ctx.i18n.t("error.exists", { name: nameOf(node.path) }), { cause: e })
        throw e
      }
    })
  }

  private async moveTo(node: NodeRef, root: string, dir: string, before: string[], reveal: boolean) {
    if (root !== node.root) {
      // В другую папку библиотеки: документы закрываются (с сохранением), отметки снимаются;
      // ссылки между папками библиотеки не исправляются: пути у них разные.
      await this.dropSessionsUnder(resourceOf(node))
      this.ctx.tabs.close(EDITOR_PAGE, resourceOf(node))
      const moved = await this.ctx.files.move(node.root, node.path, root, dir)
      this.nav.retarget(resourceOf(node), resourceOf({ root, path: moved.path }))
      const favs = this.storedFavorites()
      const left = removedFavorites(favs, node.root, node.path)
      if (left.length !== favs.length) this.saveFavorites(left)
      this.moveSettings(node.root, node.path, null)
      if (dir && reveal) this.setExpanded(root, dir, true)
      await Promise.all([this.reloadTree(node.root), this.reloadTree(root)])
      return
    }
    const { path } = await this.ctx.files.move(node.root, node.path, root, dir)
    this.movePaths(root, node.path, path)
    await this.resyncUnder({ root, path })
    if (dir && reveal) this.setExpanded(root, dir, true)
    await this.reloadTree(root)
    await this.updateLinks(root, { from: node.path, to: path, kind: node.kind }, before)
  }

  private async copyTo(node: NodeRef, root: string, dir: string, before: string[], reveal: boolean) {
    const { path } = await this.ctx.files.copy(node.root, node.path, root, dir)
    if (dir && reveal) this.setExpanded(root, dir, true)
    await this.reloadTree(root)
    if (root !== node.root) return
    // Копии документов в другой папке: относительные ссылки на те же файлы, что у оригинала.
    const index = buildNameIndex(before)
    const none: Rename = { from: "\0", to: "\0", kind: "file" }
    const copies = this.markdownFiles(root).filter((p) => p === path || p.startsWith(`${path}/`))
    for (const copy of copies) {
      const source = node.path + copy.slice(path.length)
      try {
        const disk = await this.ctx.files.readText(root, copy)
        const edits = linkEdits(disk.content, source, none, index, copy)
        if (edits.length) await this.ctx.files.writeText(root, copy, applyEdits(disk.content, edits), { expectedVersion: disk.version })
      } catch (e) {
        this.ctx.log.warn("links", copy, e)
      }
    }
  }

  // ---------- ширина текста документа ----------

  /** Своя ширина документа; `null`: как в настройках. */
  docLayout(file: FileRef): Layout | null {
    return this.ctx.settings.get<Record<string, Layout>>("docLayout", {})[resourceOf(file)] ?? null
  }

  setDocLayout(file: FileRef, layout: Layout | null) {
    const all = { ...this.ctx.settings.get<Record<string, Layout>>("docLayout", {}) }
    if (layout) all[resourceOf(file)] = layout
    else delete all[resourceOf(file)]
    this.ctx.settings.set("docLayout", all)
    this.notify()
  }

  // ---------- вложения ----------

  /** Папка вложений корня (путь от корня); `""`: сам корень (и если выбранную папку убрали). */
  attachmentDir(root: string): string {
    const dir = this.ctx.settings.get<Record<string, string>>("attachmentDirs", {})[root] ?? ""
    if (!dir) return ""
    return this.nodeAt(root, dir) === null ? "" : dir
  }

  setAttachmentDir(root: string, dir: string) {
    const all = { ...this.ctx.settings.get<Record<string, string>>("attachmentDirs", {}) }
    if (dir) all[root] = dir
    else delete all[root]
    this.ctx.settings.set("attachmentDirs", all)
    this.notify()
  }

  /**
   * Вставка из буфера в документ `file`: файлы из файлового менеджера копирует приложение
   * (`pasteFiles`), данные картинки (`files`) записываются в папку вложений. Ссылки для
   * вставки в текст; пустой список: вставлять нечего (обычная вставка).
   */
  async pasteAttachments(file: FileRef, clip: { files: File[]; fileUris: boolean; image: boolean }): Promise<string[]> {
    const dir = this.attachmentDir(file.root)
    const now = new Date()
    try {
      const saved: string[] = []
      // Адреса из буфера плагину не видны (WebKit их прячет): список файлов берёт ядро.
      if (clip.fileUris || clip.files.length > 0) {
        saved.push(...(await this.ctx.files.pasteFiles(file.root, dir)).map((f) => f.path))
      } else if (clip.image) {
        // Картинку WebKitGTK тоже не отдал: ядро запишет её PNG в папку вложений.
        this.ctx.log.info("paste without data: reading the image from the clipboard")
        const imageName = pastedName("", "image/png", now)
        saved.push(...(await this.ctx.files.pasteFiles(file.root, dir, { imageName })).map((f) => f.path))
      }
      if (saved.length === 0) {
        for (const f of clip.files) {
          const bytes = new Uint8Array(await f.arrayBuffer())
          const name = pastedName(f.name, f.type, now)
          saved.push(await this.createUniqueBinary(file.root, dir, name, bytes))
        }
      }
      if (saved.length) {
        if (dir) this.setExpanded(file.root, dir, true)
        await this.reloadTree(file.root)
      }
      return saved
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("error.paste"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      return []
    }
  }

  private async createUniqueBinary(root: string, dir: string, name: string, bytes: Uint8Array) {
    for (let n = 0; n < 1000; n++) {
      try {
        return (await this.ctx.files.createBinary(root, dir, numberedName(name, n), bytes)).path
      } catch (e) {
        if (!(e instanceof FileError && e.code === "exists")) throw e
      }
    }
    throw new Error(`no free name for ${name}`)
  }

  // ---------- избранное ----------

  /** Избранное папок библиотеки (отметки убранных папок хранятся и вернутся вместе с папкой). */
  get favorites(): Favorite[] {
    const roots = new Set(this.roots.map((r) => r.info.path))
    return this.storedFavorites().filter((f) => roots.has(f.root))
  }

  private storedFavorites() {
    return this.ctx.settings.get<Favorite[]>("favorites", [])
  }

  private saveFavorites(list: Favorite[]) {
    this.ctx.settings.set("favorites", list)
    this.notify()
  }

  isFavorite(node: NodeRef) {
    return isFavorite(this.storedFavorites(), node.root, node.path)
  }

  toggleFavorite(node: NodeRef) {
    this.saveFavorites(toggleFavorite(this.storedFavorites(), node))
  }

  /** Узел дерева по пути; `undefined`: дерево ещё не прочитано, `null`: такого нет. */
  nodeAt(root: string, path: string): FileNode | null | undefined {
    const tree = this.roots.find((r) => r.info.path === root)?.tree
    if (!tree) return undefined
    let nodes: FileNode[] | undefined = tree
    let found: FileNode | null = null
    const parts = path.split("/")
    for (let i = 0; i < parts.length; i++) {
      const want = parts.slice(0, i + 1).join("/")
      found = nodes?.find((n) => n.path === want) ?? null
      if (!found) return null
      nodes = found.children
    }
    return found
  }

  private showAll() {
    return this.ctx.settings.get<boolean>("showAllFiles", false)
  }

  /** Файл вкладки `resource`, если это не заметка (картинка, PDF, другое), для просмотра. */
  viewFileAt(resource: string | null): FileRef | null {
    const file = resource ? this.fileOf(resource) : null
    return file && fileKind(file.path) !== "note" ? file : null
  }

  /** Документ вкладки `resource` (страница берёт ресурс своей группы). */
  sessionAt(resource: string | null): DocSession | null {
    return resource ? (this.sessions.get(resource) ?? null) : null
  }

  /** Документ активной вкладки группы в фокусе (заголовок страницы, оглавление). */
  get session(): DocSession | null {
    return this.sessionAt(this.ctx.tabs.active(EDITOR_PAGE))
  }

  /** Файл по ресурсу вкладки: папка библиотеки: самый длинный подходящий префикс. */
  fileOf(resource: string): FileRef | null {
    const root = this.roots
      .map((r) => r.info.path)
      .filter((p) => resource.startsWith(`${p}/`))
      .sort((a, b) => b.length - a.length)[0]
    return root ? { root, path: resource.slice(root.length + 1) } : null
  }

  /** Вкладки изменились: документы для видимых (обе группы) создать, для закрытых сохранить и убрать. */
  private syncSessions() {
    for (const shown of this.ctx.tabs.shown(EDITOR_PAGE)) {
      if (this.sessions.has(shown)) continue
      const file = this.fileOf(shown)
      // Документ с текстом только у заметок; остальное показывает просмотр (viewFileAt).
      if (file && fileKind(file.path) === "note") this.addSession(shown, file)
    }
    const open = new Set(this.ctx.tabs.list(EDITOR_PAGE))
    for (const [r, s] of this.sessions) if (!open.has(r)) void this.dropSession(r, s)
    this.notify()
  }

  private addSession(resource: string, file: FileRef) {
    const session = new DocSession(this.ctx, file, (s) => [
      editorImages(createImageSource(this.ctx, this.assets, () => s.file)),
      attachmentPaste(
        (clip) => this.pasteAttachments(s.file, clip),
        () => s.file.path,
      ),
      markdownEditing({
        ui: s.ui,
        t: (key, vars) => this.ctx.i18n.t(key, vars),
        docPath: () => s.file.path,
        files: () => this.assets.ready(s.file.root),
        headings: (path) => this.headingsOf(s, path),
        wiki: () => this.ctx.settings.get<boolean>("wikiLinks", true),
        live: () => docMode(this.ctx) === "live",
        open: (link, newTab) => void this.openLink(s.file, link, newTab),
        searchTag: (tag) => this.searchTag(tag),
        tags: () => this.allTags(),
        collapsed: collapsedProps(this.ctx),
        contextMenu: (event, items) => this.ctx.ui.contextMenu(event, items),
        attempt: (op) => void this.attempt(op),
      }),
    ])
    this.sessions.set(resource, session)
    this.sessionSubs.set(
      session,
      session.subscribe(() => {
        // Первая правка: временная вкладка становится постоянной.
        if (session.status === "dirty") this.ctx.tabs.keep(EDITOR_PAGE, resourceOf(session.file))
        // Изменения документа (заголовок, статус): изменения библиотеки для подписчиков.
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

  /** Сохранить и убрать документы внутри `prefix` (папку удаляют), до самой операции с диском. */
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
    this.assets.dispose()
  }

  async load() {
    try {
      const infos = await this.ctx.files.roots()
      this.roots = infos.map((info) => ({ info, tree: null }))
      this.ready = true
      // Папки известны: документ восстановленной вкладки можно открыть.
      this.syncSessions()
      void this.sync.load()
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
    // Папка уходит из библиотеки, и из синхронизации (файлы на диске и на сервере остаются).
    if (this.sync.statusOf(root)) {
      try {
        await this.ctx.sync.unbind(root)
      } catch (e) {
        this.ctx.log.warn(`sync unbind: ${this.sync.describe(e)}`)
      }
      this.sync.forget(root)
    }
    await this.dropSessionsUnder(root)
    this.ctx.tabs.close(EDITOR_PAGE, root)
    this.nav.drop((r) => r.startsWith(`${root}/`))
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
          ? {
              info,
              tree: await this.ctx.files.tree(root, { extensions: this.showAll() ? undefined : SUPPORTED_EXTENSIONS, keepEmptyDirs: true }),
              error: undefined,
            }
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
    this.ctx.state.set("expanded", [...this.expanded])
    this.ctx.state.set("collapsedRoots", [...this.collapsedRoots])
  }

  /** Файл: документ активной вкладки (подсветка в дереве). */
  isOpen(file: FileRef) {
    return this.ctx.tabs.active(EDITOR_PAGE) === resourceOf(file)
  }

  /**
   * Открыть файл во вкладке: `browse`: клик в дереве, `keep`: двойной клик, `new`: новая вкладка.
   * Что именно произойдёт (временная вкладка, текущая), решает настройка приложения.
   */
  open(file: FileRef, how: TabOpenMode = "browse") {
    const resource = resourceOf(file)
    this.ctx.tabs.open({ page: EDITOR_PAGE, resource, title: tabTitleOf(resource), tooltip: resource }, how)
  }

  /** «Показать в библиотеке» из меню вкладки: раскрыть папки до файла и прокрутить к нему. */
  showInTree(resource: string, opts: { expand?: boolean } = {}) {
    const file = this.fileOf(resource)
    if (!file) return
    this.collapsedRoots.delete(file.root)
    // Папку из «Избранного» раскрыть вместе с ней самой.
    const parts = opts.expand ? file.path.split("/") : file.path.split("/").slice(0, -1)
    parts.forEach((_, i) => this.expanded.add(nodeKey(file.root, parts.slice(0, i + 1).join("/"))))
    this.saveExpanded()
    this.notify()
    this.ctx.sidebar.reveal("tree")
    requestAnimationFrame(() =>
      document.querySelector(`[data-ml-root="${CSS.escape(file.root)}"] [data-ml-node="${CSS.escape(file.path)}"]`)?.scrollIntoView({ block: "nearest" }),
    )
  }

  // ---------- операции с файлами ----------

  /** Операция из меню: ошибка в уведомление приложения. */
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

  /** Свободное имя: «Без названия.md», «Без названия 1.md», ...: создание повторяется при `exists`. */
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
   * Переименовать. Для файлов правится имя без расширения, `.md` сохраняется,
   * если пользователь не ввёл своё. Возвращает текст ошибки (поле ввода остаётся) или null.
   */
  async commitRename(node: RenameTarget, input: string): Promise<string | null> {
    const oldName = nameOf(node.path)
    const typed = input.trim()
    const newName = node.kind === "file" ? renamedFileName(oldName, typed) : typed
    if (!typed || newName === oldName) {
      this.cancelRename()
      return null
    }
    // Список файлов до переименования: по нему разрешаются [[имя]] в документах.
    const before = this.allFiles(node.root)
    try {
      const { path } = await this.ctx.files.rename(node.root, node.path, newName)
      this.renaming = null
      this.movePaths(node.root, node.path, path)
      await this.resyncUnder({ root: node.root, path })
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

  private allFiles(root: string): string[] {
    const out: string[] = []
    const walk = (nodes: FileNode[] | null | undefined) =>
      nodes?.forEach((n) => (n.kind === "file" ? out.push(n.path) : walk(n.children)))
    walk(this.roots.find((r) => r.info.path === root)?.tree)
    return out
  }

  private markdownFiles(root: string): string[] {
    return this.allFiles(root).filter((p) => fileKind(p) === "note")
  }

  /**
   * Ссылки на переименованный файл или папку во всех документах этой папки-корня.
   * Открытый документ правится в редакторе (с Ctrl+Z и автосохранением), остальные
   * на диске с проверкой версии: изменённый снаружи файл не затирается, а попадает в список ошибок.
   */
  private async updateLinks(root: string, rename: Rename, before: string[]) {
    const index = buildNameIndex(before)
    const docs = this.markdownFiles(root)
    const updated: string[] = []
    const failed: string[] = []
    const one = async (path: string) => {
      const oldPath = oldPathOf(path, rename)
      // Документ переехал сам (внутри перемещённой папки): его ссылки проверяются все.
      const compute = (text: string) =>
        oldPath !== path || mayLink(text, rename) ? linkEdits(text, oldPath, rename, index, path) : []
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

  /** После переименования: открытые документы, их вкладки и раскрытые папки на новые пути. */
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
    this.nav.retarget(fromR, resourceOf({ root, path: to }))
    const favs = this.storedFavorites()
    const moved = movedFavorites(favs, root, from, to)
    if (moved.some((f, i) => f !== favs[i])) this.ctx.settings.set("favorites", moved)
    this.moveSettings(root, from, to)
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

  /** Ширина документов и папка вложений следуют за переименованием; `to === null`: удалено. */
  private moveSettings(root: string, from: string, to: string | null) {
    const layouts = this.ctx.settings.get<Record<string, Layout>>("docLayout", {})
    const fromR = resourceOf({ root, path: from })
    const next = movedKeys(layouts, fromR, to === null ? null : resourceOf({ root, path: to }))
    if (JSON.stringify(next) !== JSON.stringify(layouts)) this.ctx.settings.set("docLayout", next)
    const dirs = this.ctx.settings.get<Record<string, string>>("attachmentDirs", {})
    const dir = dirs[root]
    if (dir && (dir === from || dir.startsWith(`${from}/`))) {
      const all = { ...dirs }
      if (to === null) delete all[root]
      else all[root] = to + dir.slice(from.length)
      this.ctx.settings.set("attachmentDirs", all)
    }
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
      this.nav.drop((r) => r === resource || r.startsWith(`${resource}/`))
      const favs = this.storedFavorites()
      const left = removedFavorites(favs, node.root, node.path)
      if (left.length !== favs.length) this.saveFavorites(left)
      this.moveSettings(node.root, node.path, null)
      await this.reloadTree(node.root)
    })
  }

  openExternal(root: string, path: string) {
    return this.attempt(() => this.ctx.files.openExternal(root, path))
  }

  reveal(root: string, path: string) {
    return this.attempt(() => this.ctx.files.reveal(root, path))
  }

  /** Абсолютный путь в буфер обмена. */
  copyPath(root: string, path: string) {
    return this.copyText(path ? `${root}/${path}` : root)
  }

  /** Текст в буфер обмена с уведомлением `toast` (путь, адрес ссылки). */
  copyText(text: string, toast = "copied") {
    return this.attempt(async () => {
      await writeClipboard(text)
      this.ctx.ui.toast(this.ctx.i18n.t(toast), { kind: "success", description: text })
    })
  }

  /**
   * Файл, на который ведёт ссылка из `from`: путь, `null`: в библиотеке его нет,
   * `undefined`: внешняя ссылка или список файлов ещё не прочитан.
   */
  linkPath(from: FileRef, link: LinkInfo): string | null | undefined {
    const files = this.assets.files(from.root)
    if (link.kind === "wiki") {
      const target = link.url.split("#")[0].trim()
      if (!target) return from.path
      return files ? resolveWiki(target, from.path, files) : undefined
    }
    if (isExternal(link.url)) return undefined
    const { path } = splitAnchor(link.url)
    if (!path) return from.path
    const abs = resolveRelative(from.path, stripUrl(path))
    if (!abs) return null
    // Список файлов только знакомых типов: про остальные не знаем.
    if (fileKind(abs) === "other") return undefined
    return files ? (files.includes(abs) ? abs : null) : undefined
  }

  /** Событие наблюдателя: перечитать дерево и, если задет открытый файл, сам файл. */
  onFsChange(change: FileChange) {
    if (!this.roots.some((r) => r.info.path === change.root)) return
    void this.reloadTree(change.root)
    this.assets.onFsChange(change)
    for (const key of [...this.texts.keys()]) {
      if (change.paths.some((p) => key === `${change.root}/${p}` || key.startsWith(`${change.root}/${p}/`))) this.texts.delete(key)
    }
    for (const s of this.sessions.values()) {
      if (s.file.root !== change.root) continue
      const hit = change.paths.some((p) => p === s.file.path || s.file.path.startsWith(`${p}/`))
      if (hit) void s.onDiskChange()
    }
  }
}
