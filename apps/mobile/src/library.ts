// Библиотека телефона: одна папка, документы markdown-library (DocSession, markdownEditing,
// картинки) и переходы по ссылкам. Модули библиотеки подключаются импортом, без копий;
// здесь только то, что на десктопе делают вкладки и `Library` (plugins/markdown-library/src/library.ts).
import { ViewPlugin, type EditorView } from "@codemirror/view"
import { invoke } from "@tauri-apps/api/core"
import { FileError, type PluginContext } from "@nakama/plugin-api"

import { PLUGIN } from "./api"
import { Assets } from "../../../plugins/markdown-library/src/assets"
import { attachmentLink, numberedName, pastedName } from "../../../plugins/markdown-library/src/attachments"
import { DocSession, type FileRef } from "../../../plugins/markdown-library/src/document"
import { markdownEditing } from "../../../plugins/markdown-library/src/editing"
import { attachmentPaste } from "../../../plugins/markdown-library/src/editor-paste"
import { createImageSource, editorImages } from "../../../plugins/markdown-library/src/editor-images"
import { translations } from "../../../plugins/markdown-library/src/i18n"
import { headingLine, headingsInText, linkAt, splitAnchor, type LinkInfo } from "../../../plugins/markdown-library/src/link-edit"
import { applyEdits, buildNameIndex, linkEdits, mappedPath, mayLink, oldPathOf, type Rename } from "../../../plugins/markdown-library/src/links"
import { activeLines } from "../../../plugins/markdown-library/src/live-preview"
import { Observable } from "../../../plugins/markdown-library/src/observable"
import { fileKind, isExternal, renamedFileName, resolveRelative, stripUrl } from "../../../plugins/markdown-library/src/paths"
import { parseQuery, searchDoc, tagQuery, type Match } from "../../../plugins/markdown-library/src/search"
import { collapsedProps, docMode } from "../../../plugins/markdown-library/src/settings"
import { tagsOf } from "../../../plugins/markdown-library/src/frontmatter"
import { countTags } from "../../../plugins/markdown-library/src/properties"
import { resolveWiki } from "../../../plugins/markdown-library/src/wiki"

/** Узел дерева библиотеки, над которым действие (переименовать, перенести, удалить). */
export interface NodeRef {
  path: string
  kind: "file" | "dir"
}

/** Результат поиска по одной заметке. */
export interface SearchGroup {
  path: string
  matches: Match[]
  /** Совпало имя файла. */
  byName: boolean
}

const MD_EXT = /\.(md|markdown)$/i
const nameOf = (path: string) => path.split("/").pop() ?? path
const dirOf = (path: string) => path.split("/").slice(0, -1).join("/")

/**
 * Касание ссылки в живом просмотре открывает её (на десктопе: Ctrl+щелчок). Строка, где стоит
 * курсор (разметка видна, идёт правка), ведёт себя как обычно: касание ставит курсор. Следом за
 * касанием WebView шлёт touchend, mousedown и click: их гасим, иначе CodeMirror поставит курсор
 * и откроет клавиатуру уже на новом экране.
 */
export function touchLinks(open: (link: LinkInfo) => void, live: () => boolean) {
  return ViewPlugin.define((view) => {
    let start: { x: number; y: number; t: number; link: LinkInfo } | null = null
    let swallowUntil = 0
    const down = (e: PointerEvent) => {
      start = null
      if (e.pointerType !== "touch" || !live()) return
      // Таблица свойств сама открывает свои ссылки.
      if ((e.target as Element).closest("[data-ml-props]")) return
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
      if (pos === null) return
      const link = linkAt(view.state, pos)
      if (!link) return
      // Строка с курсором показывает разметку (как её рисует живой просмотр): там касание правит.
      if (activeLines(view.state).has(view.state.doc.lineAt(pos).number)) return
      start = { x: e.clientX, y: e.clientY, t: e.timeStamp, link }
    }
    const up = (e: PointerEvent) => {
      const s = start
      start = null
      if (!s || e.pointerType !== "touch") return
      // Прокрутка или долгое нажатие (выделение): не переход.
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10 || e.timeStamp - s.t > 500) return
      swallowUntil = performance.now() + 700
      e.preventDefault()
      e.stopPropagation()
      open(s.link)
    }
    const swallow = (e: Event) => {
      if (performance.now() > swallowUntil) return
      e.preventDefault()
      e.stopPropagation()
    }
    const events = [
      ["pointerdown", down],
      ["pointerup", up],
      ["touchend", swallow],
      ["mousedown", swallow],
      ["mouseup", swallow],
      ["click", swallow],
    ] as const
    for (const [type, fn] of events) view.dom.addEventListener(type, fn as EventListener, true)
    return { destroy: () => events.forEach(([type, fn]) => view.dom.removeEventListener(type, fn as EventListener, true)) }
  })
}

/** Куда прокрутить документ после перехода по ссылке с якорем (`#заголовок`). */
export interface Reveal {
  path: string
  line: number
}

/**
 * Долгое нажатие на Android приходит событием `contextmenu`; markdown-library отменяет его ради
 * своего меню, и системного выделения с ручками нет. Событие останавливается на `.cm-editor`
 * при погружении и до обработчиков CodeMirror не доходит (обработчик, вернувший `true`,
 * CodeMirror отменил бы сам): выделение остаётся системным.
 */
export const touchSelection = ViewPlugin.define((view) => {
  const stop = (e: Event) => e.stopPropagation()
  view.dom.addEventListener("contextmenu", stop, true)
  return { destroy: () => view.dom.removeEventListener("contextmenu", stop, true) }
})

export class MobileLibrary extends Observable {
  readonly assets: Assets
  private pendingReveal: Reveal | null = null

  constructor(
    readonly ctx: PluginContext,
    readonly root: string,
    /** Открыть заметку (экран редактора). */
    private navigate: (path: string) => void,
    /** Открыть экран поиска с запросом. */
    private navigateSearch: (query: string) => void,
  ) {
    super()
    ctx.i18n.addTranslations(translations)
    this.assets = new Assets(ctx)
    ctx.files.onChange((change) => {
      if (change.root === root) this.assets.onFsChange(change)
    })
  }

  /** Открытые документы: синхронизация дописывает их перед заменой файла (`flush`). */
  private sessions = new Set<DocSession>()

  /** Документ заметки с теми же расширениями редактора, что у десктопа (без меню и вставки файлов). */
  createSession(path: string): DocSession {
    const ctx = this.ctx
    const session = new DocSession(ctx, { root: this.root, path }, (s) => [
      touchSelection,
      touchLinks(
        (link) => void this.openLink(s.file, link),
        () => docMode(ctx) === "live",
      ),
      editorImages(createImageSource(ctx, this.assets, () => s.file)),
      // Картинка из буфера (клавиатура телефона вставляет её файлом): в корень, ссылкой в текст.
      // Файлов из файлового менеджера и «картинки без данных» (WebKitGTK) на телефоне нет:
      // такие вставки возвращают пустой список, и вставляется текст.
      attachmentPaste((clip) => (clip.files.length ? this.attachFiles(clip.files) : Promise.resolve([])), () => s.file.path),
      markdownEditing({
        ui: s.ui,
        t: (key, vars) => ctx.i18n.t(key, vars),
        docPath: () => s.file.path,
        files: () => this.assets.ready(s.file.root),
        headings: (p) => this.headingsOf(s, p),
        wiki: () => ctx.settings.get<boolean>("wikiLinks", true),
        live: () => docMode(ctx) === "live",
        open: (link) => void this.openLink(s.file, link),
        searchTag: (tag) => this.searchTag(tag),
        tags: () => this.allTags(),
        collapsed: collapsedProps(ctx),
        contextMenu: () => {},
        attempt: (op) => void op().catch((e) => ctx.ui.toast(ctx.i18n.t("error.action"), { kind: "error", description: String(e) })),
      }),
    ])
    this.sessions.add(session)
    return session
  }

  /** Закрыть документ экрана (дописав несохранённое). */
  async closeSession(session: DocSession) {
    try {
      await session.dispose()
    } finally {
      this.sessions.delete(session)
    }
  }

  /** Дописать несохранённое заметки `path` (в том числе закрывающейся). */
  async flush(path: string) {
    await Promise.all([...this.sessions].filter((s) => s.file.path === path).map((s) => s.flush()))
  }

  private async headingsOf(s: DocSession, path: string | null): Promise<string[]> {
    if (path === null || path === s.file.path) return s.headings().map((h) => h.text)
    if (fileKind(path) !== "note") return []
    try {
      const { content } = await this.ctx.files.readText(this.root, path)
      return headingsInText(content).map((h) => h.text)
    } catch {
      return []
    }
  }

  /** Открыть заметку (`how` у десктопа: вкладка; здесь всегда экран редактора). */
  open(file: FileRef) {
    if (fileKind(file.path) === "note") this.navigate(file.path)
    else this.ctx.ui.toast(this.ctx.i18n.t("file.noPreview", { ext: file.path.split(".").pop() ?? "" }))
  }

  /** Переход по ссылке документа: как `Library.openLink` десктопа. */
  async openLink(from: FileRef, link: LinkInfo) {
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
    if (anchor && fileKind(path) === "note") {
      try {
        const line = headingLine((await this.ctx.files.readText(from.root, path)).content, anchor)
        if (line >= 0) this.pendingReveal = { path, line }
      } catch (e) {
        this.ctx.log.warn("openLink", path, e)
      }
    }
    this.open({ root: from.root, path })
  }

  /** Отложенная прокрутка для открытого документа (один раз). */
  takeReveal(path: string): Reveal | null {
    const r = this.pendingReveal
    if (!r || r.path !== path) return null
    this.pendingReveal = null
    return r
  }

  /** Куда ведёт ссылка: путь, `null` (не найдено) или `undefined` (неизвестно, внешняя). Как у десктопа. */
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
    if (fileKind(abs) === "other") return undefined
    return files ? (files.includes(abs) ? abs : null) : undefined
  }

  /** Текст в буфер обмена с уведомлением. */
  async copyText(text: string, toast = "link.copied") {
    try {
      await navigator.clipboard.writeText(text)
      this.ctx.ui.toast(this.ctx.i18n.t(toast), { kind: "success", description: text })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("error.action"), { kind: "error", description: String(e) })
    }
  }

  // ---------- вложения ----------

  /**
   * Сохранить файлы (выбор файла, картинка из буфера) в корень библиотеки, как десктоп по
   * умолчанию (`Library.pasteAttachments`; выбора папки вложений на телефоне нет). Занятое
   * имя: `имя 1.ext`. Пути сохранённых; ошибка: уведомление и пустой список.
   */
  async attachFiles(list: File[]): Promise<string[]> {
    const now = new Date()
    const saved: string[] = []
    try {
      for (const f of list) {
        const bytes = new Uint8Array(await f.arrayBuffer())
        saved.push(await this.createUniqueBinary("", pastedName(f.name, f.type, now), bytes))
      }
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("error.paste"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
    return saved
  }

  private async createUniqueBinary(dir: string, name: string, bytes: Uint8Array) {
    for (let n = 0; n < 1000; n++) {
      try {
        return (await this.ctx.files.createBinary(this.root, dir, numberedName(name, n), bytes)).path
      } catch (e) {
        if (!(e instanceof FileError && e.code === "exists")) throw e
      }
    }
    throw new Error(`no free name for ${name}`)
  }

  /**
   * Вставить ссылки на файлы в документ у курсора (картинка: `![](…)`, как вставка на десктопе).
   * Кнопка «Вложить файл»: если в строке перед курсором есть текст, ссылки идут с новой строки.
   */
  insertAttachments(view: EditorView, docPath: string, paths: string[]) {
    if (!paths.length) return
    const { state } = view
    const head = state.selection.main.from
    const line = state.doc.lineAt(head)
    const lead = state.sliceDoc(line.from, head).trim() ? state.lineBreak : ""
    view.dispatch(state.replaceSelection(lead + paths.map((p) => attachmentLink(docPath, p)).join(state.lineBreak)), {
      userEvent: "input.paste",
      scrollIntoView: true,
    })
  }

  // ---------- дерево: создание, переименование, перенос, корзина ----------

  private movedListeners = new Set<(from: string, to: string | null) => void>()

  /** Путь переехал (`to`) или удалён (`null`): экраны в истории переходов следуют за ним. */
  onMoved(fn: (from: string, to: string | null) => void) {
    this.movedListeners.add(fn)
    return () => void this.movedListeners.delete(fn)
  }

  /** Ошибка файловой команды → понятный текст (как у десктопа). */
  private nice(e: unknown, name: string): Error {
    const t = this.ctx.i18n.t
    if (e instanceof FileError && e.code === "exists") return new Error(t("error.exists", { name }), { cause: e })
    if (e instanceof FileError && e.code === "invalid_name") return new Error(t("error.invalidName"), { cause: e })
    return e instanceof Error ? e : new Error(String(e))
  }

  /** Новая заметка в папке `dir`: `.md` дописывается, первая строка: заголовок. Путь новой заметки. */
  async createNote(dir: string, typed: string): Promise<string> {
    const name = typed.trim()
    const file = MD_EXT.test(name) ? name : `${name}.md`
    try {
      return (await this.ctx.files.createFile(this.root, dir, file, `# ${name.replace(MD_EXT, "")}\n\n`)).path
    } catch (e) {
      throw this.nice(e, file)
    }
  }

  async createDir(dir: string, typed: string): Promise<string> {
    const name = typed.trim()
    try {
      return (await this.ctx.files.createDir(this.root, dir, name)).path
    } catch (e) {
      throw this.nice(e, name)
    }
  }

  /** Переименовать; у заметки `.md` сохраняется, если не введено своё расширение. Ссылки на неё правятся. */
  async rename(node: NodeRef, typed: string): Promise<string> {
    const oldName = nameOf(node.path)
    const name = node.kind === "file" ? renamedFileName(oldName, typed.trim()) : typed.trim()
    if (!name || name === oldName) return node.path
    const before = await this.assets.ready(this.root)
    let path: string
    try {
      path = (await this.ctx.files.rename(this.root, node.path, name)).path
    } catch (e) {
      throw this.nice(e, name)
    }
    this.movedListeners.forEach((fn) => fn(node.path, path))
    await this.updateLinks({ from: node.path, to: path, kind: node.kind }, before)
    return path
  }

  /** Перенести в папку `dir` ("" = корень библиотеки). Ссылки правятся, как при переименовании. */
  async move(node: NodeRef, dir: string): Promise<string> {
    if (dirOf(node.path) === dir) return node.path
    const before = await this.assets.ready(this.root)
    let path: string
    try {
      path = (await this.ctx.files.move(this.root, node.path, this.root, dir)).path
    } catch (e) {
      throw this.nice(e, nameOf(node.path))
    }
    this.movedListeners.forEach((fn) => fn(node.path, path))
    await this.updateLinks({ from: node.path, to: path, kind: node.kind }, before)
    return path
  }

  /** В корзину после подтверждения; `false`: пользователь передумал. */
  async trash(node: NodeRef): Promise<boolean> {
    const t = this.ctx.i18n.t
    const name = node.kind === "file" ? nameOf(node.path).replace(MD_EXT, "") : nameOf(node.path)
    const ok = await this.ctx.ui.confirm({
      title: t("delete.title", { name }),
      description: t(node.kind === "file" ? "delete.fileBody" : "delete.dirBody"),
      confirmLabel: t("delete.confirm"),
      danger: true,
    })
    if (!ok) return false
    await this.ctx.files.trash(this.root, node.path)
    this.movedListeners.forEach((fn) => fn(node.path, null))
    return true
  }

  /**
   * Ссылки на переименованный файл или папку во всех заметках (как `Library.updateLinks`
   * десктопа). Открытых документов на телефоне в этот момент нет: правка на диске с проверкой
   * версии, изменённый снаружи файл не затирается, а попадает в уведомление об ошибке.
   */
  private async updateLinks(rename: Rename, before: string[]) {
    const index = buildNameIndex(before)
    const docs = before.map((p) => mappedPath(p, rename)).filter((p) => fileKind(p) === "note")
    const updated: string[] = []
    const failed: string[] = []
    const one = async (path: string) => {
      const oldPath = oldPathOf(path, rename)
      try {
        const disk = await this.ctx.files.readText(this.root, path)
        const text = disk.content
        const edits = oldPath !== path || mayLink(text, rename) ? linkEdits(text, oldPath, rename, index, path) : []
        if (edits.length === 0) return
        await this.ctx.files.writeText(this.root, path, applyEdits(text, edits), { expectedVersion: disk.version })
        updated.push(path)
      } catch (e) {
        this.ctx.log.warn("links", path, e)
        failed.push(path)
      }
    }
    await this.pool(docs, one)
    const t = this.ctx.i18n.t
    if (updated.length) {
      this.ctx.ui.toast(t("links.updated", { count: updated.length }), {
        kind: "success",
        description: updated.map((p) => p.replace(MD_EXT, "")).join(", "),
      })
    }
    if (failed.length) this.ctx.ui.toast(t("links.failedTitle"), { kind: "error", description: failed.join(", ") })
  }

  /** `fn` для каждого элемента, не больше 8 одновременно. */
  private async pool<T>(items: T[], fn: (item: T) => Promise<void>) {
    const queue = [...items]
    await Promise.all(
      Array.from({ length: Math.min(8, queue.length) }, async () => {
        for (let x = queue.shift(); x !== undefined; x = queue.shift()) await fn(x)
      }),
    )
  }

  // ---------- поиск ----------

  private searchRun = 0

  /** Поиск заметок с тегом (касание плашки в свойствах). */
  searchTag(tag: string) {
    this.navigateSearch(tagQuery(tag))
  }

  /** Теги всех заметок со счётчиками; читаются только заметки, где есть поле `tag…`. */
  private async allTags() {
    const notes = (await this.assets.ready(this.root)).filter((p) => fileKind(p) === "note")
    let paths = notes
    try {
      paths = await invoke<string[]>("files_containing", { plugin: PLUGIN, root: this.root, paths: notes, query: "tag" })
    } catch (e) {
      this.ctx.log.warn("files_containing", e)
    }
    const docs: string[][] = []
    await this.pool(paths, async (path) => {
      try {
        docs.push(tagsOf((await this.ctx.files.readText(this.root, path)).content).map((r) => r.tag))
      } catch (e) {
        this.ctx.log.warn("tags", path, e)
      }
    })
    return countTags(docs)
  }

  /**
   * Поиск по всем заметкам (без учёта регистра) и по именам файлов, как на десктопе.
   * `null`: запрос устарел (начат новый). Не больше 1000 совпадений.
   */
  async search(query: string): Promise<{ groups: SearchGroup[]; truncated: boolean } | null> {
    const run = ++this.searchRun
    const q = query.trim()
    if (!q) return { groups: [], truncated: false }
    const notes = (await this.assets.ready(this.root)).filter((p) => fileKind(p) === "note")
    // Какие заметки содержат запрос, отбирает ядро (одним вызовом); страница читает только их
    // и находит строки тем же `searchDoc`, что десктоп. Совпадения по имени: без чтения.
    // С `tag:имя` кандидаты: заметки, где встречается первый тег; сам тег проверяет `searchDoc`.
    const parsed = parseQuery(q)
    const tag = parsed.tags[0]
    const lower = q.toLocaleLowerCase()
    const byName = (path: string) => !tag && nameOf(path).replace(MD_EXT, "").toLocaleLowerCase().includes(lower)
    let hits: Set<string>
    try {
      hits = new Set(await invoke<string[]>("files_containing", { plugin: PLUGIN, root: this.root, paths: notes, query: tag ?? q }))
    } catch (e) {
      // Старое ядро без команды: читать все заметки, как раньше.
      this.ctx.log.warn("files_containing", e)
      hits = new Set(notes)
    }
    if (run !== this.searchRun) return null
    const groups: SearchGroup[] = []
    const LIMIT = 1000
    let total = 0
    await this.pool(
      notes.filter((p) => hits.has(p) || byName(p)),
      async (path) => {
        if (run !== this.searchRun || total >= LIMIT) return
        try {
          const text = hits.has(path) ? (await this.ctx.files.readText(this.root, path)).content : ""
          const found = searchDoc(text, nameOf(path).replace(MD_EXT, ""), parsed)
          if (found) {
            groups.push({ path, ...found })
            total += found.matches.length
          }
        } catch (e) {
          this.ctx.log.warn("search", path, e)
        }
      },
    )
    if (run !== this.searchRun) return null
    // Сначала совпадения по имени, затем по пути.
    groups.sort((a, b) => Number(b.byName) - Number(a.byName) || a.path.localeCompare(b.path))
    return { groups, truncated: total >= LIMIT }
  }

  /** Открыть заметку со строкой `line` вверху экрана (результат поиска). */
  openAt(path: string, line: number) {
    this.pendingReveal = { path, line }
    this.navigate(path)
  }
}
