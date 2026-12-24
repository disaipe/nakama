/**
 * Открытый документ: текст в CodeMirror, автосохранение и согласование с диском.
 *
 * Файл на диске это источник истины. Пишем только после настоящей правки и только
 * с проверкой версии: если файл изменили снаружи, запись не выполняется, и
 * пользователь выбирает версию сам. Внешнее изменение при отсутствии своих правок
 * подхватывается молча.
 */
import { EditorState, type Extension } from "@codemirror/state"
import { EditorView, type ViewUpdate } from "@codemirror/view"
import { FileError, type PluginContext, type TextFile } from "@nakama/plugin-api"

import { createEditorState, lineSeparatorOf } from "./editor"
import { EditorUi } from "./editor-ui"
import type { Edit } from "./links"
import { headingsOf, type Heading } from "./outline"
import { documentStats, textStats, type TextStats } from "./stats"
import { Observable } from "./observable"

export interface FileRef {
  root: string
  path: string
}

export type SaveStatus = "loading" | "saved" | "dirty" | "saving"

export type Problem =
  | { kind: "open-failed"; message: string }
  | { kind: "conflict"; disk: TextFile }
  | { kind: "deleted" }
  | { kind: "save-failed"; message: string }

export const AUTOSAVE_DELAY_MS = 1000

export class DocSession extends Observable {
  status: SaveStatus = "loading"
  problem: Problem | null = null
  state: EditorState | null = null

  /** Текст и версия, которые сейчас лежат на диске (по нашим сведениям). */
  private savedText = ""
  private version = ""
  private view: EditorView | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> | null = null
  private disposed = false
  /** Подписчики на правки и движение курсора (оглавление). Отдельно от notify: чаще и без перерисовки страницы. */
  private docListeners = new Set<() => void>()
  /** Меняется при каждой правке или движении курсора. */
  docRevision = 0

  /** Дополнения редактора от библиотеки (картинки под строками). */
  private extensions: Extension
  /** Окно ссылки и панели поверх редактора (editor-overlays.tsx). */
  readonly ui = new EditorUi()

  constructor(
    private ctx: PluginContext,
    public file: FileRef,
    extensions: (session: DocSession) => Extension = () => [],
  ) {
    super()
    this.extensions = extensions(this)
  }

  /** Файл переименовали или перенесли вместе с папкой: документ остаётся тем же. */
  moveTo(file: FileRef) {
    this.file = file
    this.notify()
  }

  get name() {
    return this.file.path.split("/").pop() ?? this.file.path
  }

  /** Текст документа с исходными переводами строк. */
  text(): string {
    return this.state?.sliceDoc() ?? ""
  }

  async load() {
    try {
      const disk = await this.ctx.files.readText(this.file.root, this.file.path)
      this.adopt(disk)
      this.status = "saved"
    } catch (e) {
      this.problem = { kind: "open-failed", message: e instanceof Error ? e.message : String(e) }
    }
    this.notify()
  }

  /** Подключить вид CodeMirror (страница открыта). Состояние и история правок у сессии. */
  attach(parent: HTMLElement): EditorView | null {
    if (!this.state) return null
    this.view = new EditorView({ state: this.state, parent })
    return this.view
  }

  /** Подключённый вид (панели поверх редактора). */
  get editorView(): EditorView | null {
    return this.view
  }

  detach() {
    if (this.view) this.state = this.view.state
    this.view?.destroy()
    this.view = null
  }

  /**
   * Файл переместили (переименовали): у него новая версия на диске при том же содержимом.
   * Принять её, иначе своя правка (ссылки после перемещения) выглядела бы конфликтом с диском.
   */
  async resync() {
    if (this.disposed || !this.state) return
    await this.saving
    try {
      const disk = await this.ctx.files.readText(this.file.root, this.file.path)
      if (disk.content === this.savedText) this.version = disk.version
    } catch (e) {
      this.ctx.log.warn("resync", this.file.path, e)
    }
  }

  /** Сохранить сейчас (Ctrl+S, смена файла, закрытие окна). */
  async flush() {
    clearTimeout(this.timer)
    await this.save()
  }

  async dispose() {
    await this.flush()
    this.detach()
    this.disposed = true
  }

  /** На диске изменился этот файл или папка, где он лежит. */
  async onDiskChange() {
    if (this.disposed || !this.state) return
    // Наша собственная запись тоже приходит событием: дождёмся её и сверим версию.
    await this.saving
    let disk: TextFile
    try {
      disk = await this.ctx.files.readText(this.file.root, this.file.path)
    } catch (e) {
      if (e instanceof FileError && e.code === "not_found") {
        clearTimeout(this.timer)
        this.setProblem({ kind: "deleted" })
      }
      return
    }
    if (disk.version === this.version) return
    const mine = this.text()
    if (disk.content === mine) {
      // Тот же текст (например, файл «тронули» без изменений).
      this.version = disk.version
      this.savedText = disk.content
      this.status = "saved"
      this.setProblem(null)
    } else if (mine === this.savedText) {
      // Своих правок нет: молча показываем новую версию.
      this.replaceText(disk)
      this.setProblem(null)
    } else {
      clearTimeout(this.timer)
      this.setProblem({ kind: "conflict", disk })
    }
  }

  takeDisk() {
    if (this.problem?.kind !== "conflict") return
    this.replaceText(this.problem.disk)
    this.setProblem(null)
  }

  async keepMine() {
    if (this.problem?.kind !== "conflict") return
    this.setProblem(null)
    await this.save({ force: true })
  }

  async retrySave() {
    if (this.problem?.kind !== "save-failed") return
    this.setProblem(null)
    await this.save()
  }

  // ---------- внутреннее ----------

  private adopt(disk: TextFile) {
    this.savedText = disk.content
    this.version = disk.version
    this.state = createEditorState(disk.content, lineSeparatorOf(disk.content), this.onUpdate, this.extensions)
  }

  /** Заменить текст версией с диска, сохранив историю правок (Ctrl+Z вернёт свою). */
  private replaceText(disk: TextFile) {
    this.savedText = disk.content
    this.version = disk.version
    this.status = "saved"
    const target = this.view ?? null
    const state = target ? target.state : this.state!
    const sep = lineSeparatorOf(disk.content)
    if ((sep ?? "\n") !== state.lineBreak) {
      // Сменились переводы строк: нужен новый state с другим разделителем.
      this.detachAndRecreate(disk.content, sep)
      return
    }
    const tr = { changes: { from: 0, to: state.doc.length, insert: disk.content } }
    if (target) target.dispatch(tr)
    else this.state = state.update(tr).state
    this.emitDoc()
    this.notify()
  }

  private detachAndRecreate(content: string, sep: string | undefined) {
    const parent = this.view?.dom.parentElement ?? null
    this.view?.destroy()
    this.view = null
    this.state = createEditorState(content, sep, this.onUpdate, this.extensions)
    if (parent) this.attach(parent)
    this.emitDoc()
    this.notify()
  }

  private headingsCache: { doc: unknown; list: Heading[] } | null = null

  /** Заголовки документа; пересчитываются, только если текст изменился. */
  headings(): Heading[] {
    if (!this.state) return []
    if (this.headingsCache?.doc !== this.state.doc) {
      this.headingsCache = { doc: this.state.doc, list: headingsOf(this.state) }
    }
    return this.headingsCache.list
  }

  private statsCache: { doc: unknown; lang: string; stats: TextStats } | null = null

  /** Сведения о всём тексте; пересчитываются, только если текст изменился. */
  stats(lang: string): TextStats | null {
    if (!this.state) return null
    const c = this.statsCache
    if (c?.doc !== this.state.doc || c.lang !== lang) {
      this.statsCache = { doc: this.state.doc, lang, stats: documentStats(this.text(), lang) }
    }
    return this.statsCache!.stats
  }

  /** Сведения о выделенном тексте (все выделения вместе) или `null`, если ничего не выделено. */
  selectionStats(lang: string): TextStats | null {
    const state = this.state
    if (!state || state.selection.ranges.every((r) => r.empty)) return null
    const text = state.selection.ranges.map((r) => state.sliceDoc(r.from, r.to)).join("\n")
    return textStats(text, lang)
  }

  /**
   * Правки от программы (обновление ссылок): по тексту с `\n` вместо исходных переводов строк:
   * в нём те же позиции, что в CodeMirror. Попадают в историю (Ctrl+Z) и в автосохранение.
   */
  applyEdits(compute: (text: string) => Edit[]): number {
    if (!this.state) return 0
    const edits = compute(this.state.doc.toString())
    if (edits.length === 0) return 0
    if (this.view) {
      this.view.dispatch({ changes: edits })
    } else {
      this.state = this.state.update({ changes: edits }).state
      this.emitDoc()
      this.afterEdit()
    }
    return edits.length
  }

  /** Подписка на правки текста и движение курсора. */
  onDocChange = (fn: () => void) => {
    this.docListeners.add(fn)
    return () => {
      this.docListeners.delete(fn)
    }
  }

  /** Показать позицию в редакторе: курсор в начало, прокрутка к строке. */
  reveal(pos: number) {
    const view = this.view
    if (!view) return false
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 120 }) })
    view.focus()
    return true
  }

  private emitDoc() {
    this.docRevision++
    this.docListeners.forEach((fn) => fn())
  }

  private onUpdate = (update: ViewUpdate) => {
    this.state = update.state
    if (update.docChanged || update.selectionSet) this.emitDoc()
    if (update.docChanged) this.afterEdit()
  }

  /** Текст изменился: статус и автосохранение через секунду. */
  private afterEdit() {
    const dirty = this.text() !== this.savedText
    const next: SaveStatus = this.saving ? "saving" : dirty ? "dirty" : "saved"
    if (next !== this.status) {
      this.status = next
      this.notify()
    }
    clearTimeout(this.timer)
    // Пока есть нерешённая проблема (конфликт, удаление), автоматически не пишем.
    if (dirty && !this.problem) this.timer = setTimeout(() => void this.save(), AUTOSAVE_DELAY_MS)
  }

  private async save({ force = false } = {}): Promise<void> {
    // Записи идут строго по очереди.
    while (this.saving) await this.saving
    const text = this.text()
    if (!this.state || this.disposed || this.problem || text === this.savedText) return
    this.status = "saving"
    this.notify()
    this.saving = (async () => {
      try {
        const { version } = await this.ctx.files.writeText(this.file.root, this.file.path, text, {
          expectedVersion: force ? undefined : this.version,
        })
        this.version = version
        this.savedText = text
      } catch (e) {
        if (e instanceof FileError && e.code === "conflict") {
          try {
            const disk = await this.ctx.files.readText(this.file.root, this.file.path)
            this.problem = { kind: "conflict", disk }
          } catch {
            this.problem = { kind: "deleted" }
          }
        } else if (e instanceof FileError && e.code === "not_found") {
          this.problem = { kind: "deleted" }
        } else {
          this.problem = { kind: "save-failed", message: e instanceof Error ? e.message : String(e) }
        }
      }
    })()
    await this.saving
    this.saving = null
    // Пока писали, могли напечатать ещё.
    const dirty = this.text() !== this.savedText
    this.status = dirty ? "dirty" : "saved"
    this.notify()
    if (dirty && !this.problem) this.timer = setTimeout(() => void this.save(), AUTOSAVE_DELAY_MS)
  }

  private setProblem(problem: Problem | null) {
    this.problem = problem
    this.notify()
  }
}
