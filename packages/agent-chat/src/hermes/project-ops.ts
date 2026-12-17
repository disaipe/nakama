/**
 * Правка проектов Hermes (как Hermes desktop): данные хранит Hermes (`projects.*` gateway), плагин
 * только просит. Общий код плагина hermes и драйвера Hermes в «Агентах».
 */
import { describeHermesError, type HermesRequest } from "./client.ts"
import { toProject, type Project } from "./projects-model.ts"

/** Что нужно правке от окна: запросы, папка в системном диалоге, подтверждение, сообщения. */
export interface ProjectOpsHost {
  request: HermesRequest
  t: (key: string, options?: Record<string, unknown>) => string
  /** Папка в системном диалоге (`null`: отмена). */
  pickFolder: (title: string) => Promise<string | null>
  confirm: (options: { title: string; description?: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>
  /** Ошибка: заголовок и подробности. */
  error: (title: string, description: string) => void
  /** Перечитать проекты и список после правки (и после ошибки: правка могла пройти частично). */
  refresh: () => Promise<void>
  /** Папка в файловом менеджере этого компьютера; нет: Hermes на другой машине. */
  openFolder?: (path: string) => Promise<void>
}

/** Имя нового проекта по папке: последний компонент пути. */
export const projectNameOf = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path

/** Параметры `projects.update` для цвета и значка: `""` сбрасывает, нет поля: не трогать. */
export function lookParams(id: string, look: { color?: string | null; icon?: string | null }): Record<string, unknown> {
  const params: Record<string, unknown> = { id }
  if (look.color !== undefined) params.color = look.color ?? ""
  if (look.icon !== undefined) params.icon = look.icon ?? ""
  return params
}

export class HermesProjects {
  private readonly host: ProjectOpsHost

  constructor(host: ProjectOpsHost) {
    this.host = host
  }

  /** Новый проект: папка `folder` или из системного диалога, имя по папке. Созданный (или `null`). */
  async create(folder?: string): Promise<Project | null> {
    const path = folder ?? (await this.host.pickFolder(this.host.t("project.pickFolder")))
    if (!path) return null
    let created: Project | null = null
    await this.call(this.host.t("errors.project"), async () => {
      const r = await this.host.request<{ project?: unknown }>("projects.create", { name: projectNameOf(path), folders: [path], primary_path: path })
      created = toProject(r.project)
    })
    return created
  }

  /** Новое имя (пустое и прежнее: ничего). */
  async rename(project: Project, name: string) {
    const n = name.trim()
    if (!n || n === project.name) return
    await this.call(this.host.t("errors.project"), () => this.host.request("projects.update", { id: project.id, name: n }))
  }

  /** Цвет и значок (`null`: сбросить). */
  async setLook(id: string, look: { color?: string | null; icon?: string | null }) {
    await this.call(this.host.t("errors.project"), () => this.host.request("projects.update", lookParams(id, look)))
  }

  async addFolder(id: string) {
    const path = await this.host.pickFolder(this.host.t("project.addFolder"))
    if (path) await this.call(this.host.t("errors.project"), () => this.host.request("projects.add_folder", { id, path }))
  }

  async removeFolder(id: string, path: string) {
    await this.call(this.host.t("errors.project"), () => this.host.request("projects.remove_folder", { id, path }))
  }

  async setPrimary(id: string, path: string) {
    await this.call(this.host.t("errors.project"), () => this.host.request("projects.set_primary", { id, path }))
  }

  async archive(id: string) {
    await this.call(this.host.t("errors.project"), () => this.host.request("projects.archive", { id }))
  }

  /** Удалить после подтверждения (сессии и папки остаются). */
  async remove(project: Project) {
    const t = this.host.t
    const ok = await this.host.confirm({
      title: t("project.deleteTitle", { name: project.name }),
      description: t("project.deleteDescription"),
      confirmLabel: t("project.delete"),
      danger: true,
    })
    if (ok) await this.call(this.host.t("errors.project"), () => this.host.request("projects.delete", { id: project.id }))
  }

  /** Папку можно открыть файловым менеджером этого компьютера (Hermes здесь же). */
  get canOpenFolder(): boolean {
    return !!this.host.openFolder
  }

  /** Папка проекта в файловом менеджере (ошибка: сообщением). */
  async openFolder(path: string) {
    try {
      await this.host.openFolder?.(path)
    } catch (e) {
      this.host.error(this.host.t("errors.openFolder"), describeHermesError(e))
    }
  }

  /**
   * Перенести сессию в проект: её папка: основная папка проекта (агент работает дальше там).
   * `done`: после правки, до обновления списка (поправить строку сразу).
   */
  async moveSession(sessionId: string, cwd: string, mutate: (id: string, operation: string, payload: Record<string, unknown>) => Promise<unknown>, done?: () => void) {
    await this.call(this.host.t("errors.move"), async () => {
      await mutate(sessionId, "workspace", { cwd })
      done?.()
    })
  }

  /** Запрос с сообщением об ошибке (`title`) и обновлением списка после. */
  async call(title: string, fn: () => Promise<unknown>) {
    try {
      await fn()
    } catch (e) {
      this.host.error(title, describeHermesError(e))
    }
    await this.host.refresh()
  }
}
