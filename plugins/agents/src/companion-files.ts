// Файлы из ответов для телефона (docs/plans/agent-companion.md, «Файлы из ответов»): текст файла по
// команде `file` в `files/<id>.json`. Читает тот же `AgentFiles`, что просмотр на ПК: только внутри
// папок сессий, путь от папки сессии.
import type { PluginContext } from "@nakama/plugin-api"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import { FILE_LIMIT, FILE_TTL_MS, PROTOCOL, fileId, filePath, type FileSnapshot, type Reason } from "@nakama/agent-chat/companion-model.ts"

export class CompanionFiles {
  /** Когда записан файл (уборка по сроку без чтения файлов). */
  private writtenAt = new Map<string, number>()

  constructor(
    private ctx: PluginContext,
    private filesOf: (session: string) => AgentFiles,
    /** Папка хоста в канале (`hosts/<id>/`): пути `files/…` от неё. */
    private base: () => string,
  ) {}

  reset() {
    this.writtenAt.clear()
  }

  /** Текст файла `path` (как в ответе) сессии `session` в канал: `null` или причина отказа с текстом. */
  async open(session: string, path: string): Promise<{ reason: Reason; message?: string } | null> {
    let read: { path: string; text: string }
    try {
      read = await this.filesOf(session).readText(path, session)
    } catch (e) {
      return { reason: "file", message: e instanceof Error ? e.message : String(e) }
    }
    const size = new TextEncoder().encode(read.text).length
    if (size > FILE_LIMIT) return { reason: "large" }
    const id = await fileId(session, path)
    const snap: FileSnapshot = { protocol: PROTOCOL, id, session, path, full: read.path, size, text: read.text, at: Date.now() }
    await this.ctx.companion.write(this.base() + filePath(id), snap)
    this.writtenAt.set(id, snap.at)
    return null
  }

  /** Уборка: файлы старше `FILE_TTL_MS`. */
  async collect(): Promise<void> {
    const now = Date.now()
    const base = this.base()
    for (const p of await this.ctx.companion.list(base + "files")) {
      const m = /^files\/([0-9a-f]{32})\.json$/.exec(p.slice(base.length))
      if (!m) continue
      const id = m[1]
      // Записанный до перезапуска: время из файла, один раз.
      if (!this.writtenAt.has(id)) this.writtenAt.set(id, (await this.ctx.companion.read<FileSnapshot>(p).catch(() => null))?.at ?? 0)
      if (now - (this.writtenAt.get(id) ?? 0) < FILE_TTL_MS) continue
      await this.ctx.companion.remove(p)
      this.writtenAt.delete(id)
    }
  }
}
