/**
 * Правка файла рабочего каталога из просмотра изменений: текст, сравнение (индекс или HEAD),
 * автосохранение и согласование с диском — как документ в markdown-library.
 *
 * Файл на диске — источник истины. Пишем только после настоящей правки и с проверкой версии:
 * изменили снаружи — запись не выполняется, пользователь выбирает версию сам. Внешнее изменение
 * без своих правок подхватывается молча. Сам редактор (CodeMirror) — в `file-editor.tsx`:
 * сессия переживает смену вида (две колонки, одна, весь файл).
 */
import { GitError, type GitTextFile, type PluginContext } from "@nakama/plugin-api"

import { Observable } from "./observable.ts"

export const AUTOSAVE_DELAY_MS = 1000

export type EditStatus = "loading" | "saved" | "dirty" | "saving"

export type EditProblem =
  | { kind: "open-failed"; message: string }
  | { kind: "conflict"; disk: GitTextFile }
  | { kind: "deleted" }
  | { kind: "save-failed"; message: string }

/** Что правим: файл рабочего каталога и с чем сравниваем (`none` — новый файл). */
export interface EditTarget {
  path: string
  file: string
  base: "index" | "none"
}

export const editKey = (t: EditTarget) => `${t.path}\0${t.file}\0${t.base}`

/** Минимум, который сессии нужен от `ctx.git`: удобно подменять в тестах. */
export type EditGit = Pick<PluginContext["git"], "readFile" | "baseText" | "writeFile">

/** Переводы строк файла: CRLF сохраняются как CRLF, иначе — LF. */
export function lineSeparatorOf(text: string): "\r\n" | undefined {
  return text.includes("\r\n") ? "\r\n" : undefined
}

export class EditSession extends Observable {
  status: EditStatus = "loading"
  problem: EditProblem | null = null
  /** С чем сравниваем: индекс (нет в индексе — HEAD: конфликт), у нового файла — пусто. */
  base = ""
  /** Растёт, когда текст заменён снаружи (версия с диска) — редактор подменяет документ. */
  textRevision = 0
  /** Растёт, когда изменилась версия для сравнения (подготовили, закоммитили). */
  baseRevision = 0

  /** Текст и версия на диске (по нашим сведениям). */
  private savedText = ""
  private version = ""
  /** Текст без подключённого редактора (до первого показа и между сменами вида). */
  private current = ""
  private getText: (() => string) | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> | null = null
  private disposed = false

  private git: EditGit
  readonly target: EditTarget
  private describe: (e: unknown) => string

  constructor(git: EditGit, target: EditTarget, describe: (e: unknown) => string) {
    super()
    this.git = git
    this.target = target
    this.describe = describe
  }

  /** Текст файла с его переводами строк. */
  text(): string {
    return this.getText ? this.getText() : this.current
  }

  async load() {
    try {
      const [disk, base] = await Promise.all([this.git.readFile(this.target.path, this.target.file), this.loadBase()])
      if (this.disposed) return
      this.savedText = this.current = disk.content
      this.version = disk.version
      this.base = base
      this.status = "saved"
    } catch (e) {
      if (this.disposed) return
      this.problem = isCode(e, "not_found") ? { kind: "deleted" } : { kind: "open-failed", message: this.describe(e) }
    }
    this.notify()
  }

  /** Редактор показан: текст берётся из него. */
  attach(getText: () => string) {
    this.getText = getText
  }

  /** Редактор убран: запомнить его текст для следующего. */
  detach(getText: () => string) {
    if (this.getText !== getText) return
    this.current = getText()
    this.getText = null
  }

  /** Правка в редакторе: статус и автосохранение через секунду. */
  edited() {
    const dirty = this.text() !== this.savedText
    const next: EditStatus = this.saving ? "saving" : dirty ? "dirty" : "saved"
    if (next !== this.status) {
      this.status = next
      this.notify()
    }
    clearTimeout(this.timer)
    // Пока есть нерешённая проблема (конфликт, удаление), автоматически не пишем.
    if (dirty && !this.problem) this.timer = setTimeout(() => void this.save(), AUTOSAVE_DELAY_MS)
  }

  /** Сохранить сейчас (Ctrl+S, смена файла или вида, закрытие окна). */
  async flush() {
    clearTimeout(this.timer)
    await this.save()
  }

  async dispose() {
    await this.flush()
    this.disposed = true
  }

  /** Файлы рабочего каталога изменились — сверить с диском. */
  async onDiskChange() {
    if (this.disposed || this.status === "loading") return
    // Наша собственная запись тоже приходит событием — дождёмся её и сверим версию.
    await this.saving
    let disk: GitTextFile
    try {
      disk = await this.git.readFile(this.target.path, this.target.file)
    } catch (e) {
      if (isCode(e, "not_found")) {
        clearTimeout(this.timer)
        this.setProblem({ kind: "deleted" })
      }
      return
    }
    if (this.disposed || disk.version === this.version) return
    const mine = this.text()
    if (disk.content === mine) {
      this.version = disk.version
      this.savedText = disk.content
      this.status = "saved"
      this.setProblem(null)
    } else if (mine === this.savedText) {
      this.replaceText(disk)
      this.setProblem(null)
    } else {
      clearTimeout(this.timer)
      this.setProblem({ kind: "conflict", disk })
    }
  }

  /** Индекс или HEAD изменились — перечитать версию для сравнения. */
  async onBaseChange() {
    if (this.disposed || this.status === "loading") return
    try {
      const base = await this.loadBase()
      if (this.disposed || base === this.base) return
      this.base = base
      this.baseRevision++
      this.notify()
    } catch (e) {
      console.warn("[git] base text", e)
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

  private async loadBase(): Promise<string> {
    const { path, file, base } = this.target
    if (base === "none") return ""
    // Конфликт: в индексе нет единой версии — сравниваем со своей (HEAD).
    return (await this.git.baseText(path, file, "index")) ?? (await this.git.baseText(path, file, "head")) ?? ""
  }

  private replaceText(disk: GitTextFile) {
    this.savedText = disk.content
    this.version = disk.version
    if (!this.getText) this.current = disk.content
    this.status = "saved"
    this.textRevision++
    this.notify()
  }

  /** Текст, который редактор должен показать после `textRevision` (версия с диска). */
  get diskText() {
    return this.savedText
  }

  private async save({ force = false } = {}): Promise<void> {
    // Записи идут строго по очереди.
    while (this.saving) await this.saving
    const text = this.text()
    if (this.disposed || this.status === "loading" || this.problem || text === this.savedText) return
    this.status = "saving"
    this.notify()
    this.saving = (async () => {
      try {
        const { version } = await this.git.writeFile(this.target.path, this.target.file, text, {
          expectedVersion: force ? undefined : this.version,
        })
        this.version = version
        this.savedText = text
      } catch (e) {
        if (isCode(e, "changed")) {
          try {
            const disk = await this.git.readFile(this.target.path, this.target.file)
            this.problem = { kind: "conflict", disk }
          } catch {
            this.problem = { kind: "deleted" }
          }
        } else if (isCode(e, "not_found")) {
          this.problem = { kind: "deleted" }
        } else {
          this.problem = { kind: "save-failed", message: this.describe(e) }
        }
      }
    })()
    await this.saving
    this.saving = null
    // Пока писали, могли напечатать ещё.
    const dirty = this.text() !== this.savedText
    this.status = dirty ? "dirty" : "saved"
    this.notify()
    if (dirty && !this.problem && !this.disposed) this.timer = setTimeout(() => void this.save(), AUTOSAVE_DELAY_MS)
  }

  private setProblem(problem: EditProblem | null) {
    this.problem = problem
    this.notify()
  }
}

function isCode(e: unknown, code: string) {
  return (e instanceof GitError || (typeof e === "object" && e !== null && "code" in e)) && (e as { code: string }).code === code
}
