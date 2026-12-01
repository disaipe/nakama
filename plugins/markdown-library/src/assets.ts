/**
 * Файлы корня для wiki-ссылок (заметки и картинки: `[[имя]]` ищется по всей папке-корню)
 * и общий кэш картинок: просмотр и редактор берут одну и ту же картинку один раз.
 */
import type { FileChange, FileNode, PluginContext } from "@nakama/plugin-api"

import { Observable } from "./observable"
import { imageType, SUPPORTED_EXTENSIONS } from "./paths"

export class Assets extends Observable {
  private lists = new Map<string, { files: string[] | null; job: Promise<void> | null; stale: boolean }>()
  private images = new Map<string, Promise<string>>()
  /** Размер файла картинки в байтах, когда она прочитана. */
  private sizes = new Map<string, number>()

  constructor(private ctx: PluginContext) {
    super()
  }

  /**
   * Заметки и картинки корня (пути от корня). `null` значит ещё читается: когда список
   * будет готов, придёт notify. Изменения на диске перечитывают список.
   */
  files(root: string): string[] | null {
    let entry = this.lists.get(root)
    if (!entry) {
      entry = { files: null, job: null, stale: true }
      this.lists.set(root, entry)
    }
    if (entry.stale && !entry.job) this.load(root)
    return entry.files
  }

  /** Список, когда он прочитан (для редактора: виджет ждёт его сам). */
  async ready(root: string): Promise<string[]> {
    for (;;) {
      const files = this.files(root)
      const entry = this.lists.get(root)!
      if (files && !entry.stale) return files
      if (entry.job) await entry.job
      else if (files) return files
    }
  }

  private load(root: string) {
    const entry = this.lists.get(root)!
    entry.stale = false
    entry.job = (async () => {
      try {
        const tree = await this.ctx.files.tree(root, { extensions: SUPPORTED_EXTENSIONS })
        const out: string[] = []
        const walk = (nodes: FileNode[] | null | undefined) => nodes?.forEach((n) => (n.kind === "file" ? out.push(n.path) : walk(n.children)))
        walk(tree)
        const changed = entry.files?.join("\0") !== out.join("\0")
        entry.files = out
        if (changed) this.notify()
      } catch (e) {
        this.ctx.log.warn("assets", root, e)
        if (!entry.files) {
          entry.files = []
          this.notify()
        }
      } finally {
        entry.job = null
      }
    })()
  }

  /** Адрес картинки (object URL) из файла корня; одна загрузка на файл, пока он не изменится. */
  image(root: string, path: string): Promise<string> {
    const key = `${root}\0${path}`
    let job = this.images.get(key)
    if (!job) {
      const type = imageType(path) ?? "application/octet-stream"
      job = this.ctx.files.readBytes(root, path).then((bytes) => {
        this.sizes.set(key, bytes.length)
        return URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
      })
      job.catch(() => this.images.delete(key))
      this.images.set(key, job)
    }
    return job
  }

  size(root: string, path: string): number | undefined {
    return this.sizes.get(`${root}\0${path}`)
  }

  /** Событие наблюдателя: список перечитать, изменённые картинки загрузить заново. */
  onFsChange(change: FileChange) {
    const entry = this.lists.get(change.root)
    if (entry) {
      entry.stale = true
      if (!entry.job) this.load(change.root)
    }
    let dropped = false
    for (const [key, job] of this.images) {
      const [root, path] = key.split("\0")
      if (root !== change.root || !change.paths.some((p) => p === path || path.startsWith(`${p}/`))) continue
      this.images.delete(key)
      void job.then((url) => setTimeout(() => URL.revokeObjectURL(url), 5000), () => {})
      dropped = true
    }
    if (dropped) this.notify()
  }

  dispose() {
    for (const job of this.images.values()) void job.then((url) => URL.revokeObjectURL(url), () => {})
    this.images.clear()
    this.lists.clear()
  }
}
