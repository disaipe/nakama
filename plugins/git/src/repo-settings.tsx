import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { GitError, useT, type GitRemote, type PluginContext } from "@nakama/plugin-api"
import { CheckIcon, KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Observable, useObservable } from "./observable.ts"
import { treeName, type Repos } from "./repos.ts"

/** Открытый диалог настроек: рабочий каталог и удалённые репозитории. */
export class RepoSettings extends Observable {
  path: string | null = null
  remotes: GitRemote[] = []
  loading = false
  error?: string

  private ctx: PluginContext
  private repos: Repos
  /** Кнопка, с которой открыли, — фокус вернётся на неё. */
  private opener: HTMLElement | null = null

  constructor(ctx: PluginContext, repos: Repos) {
    super()
    this.ctx = ctx
    this.repos = repos
  }

  open(path: string) {
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    this.path = path
    this.remotes = []
    void this.load()
  }

  close() {
    this.path = null
    this.notify()
    this.opener?.focus()
  }

  async load() {
    const path = this.path
    if (!path) return
    this.loading = true
    this.notify()
    try {
      const remotes = await this.ctx.git.remoteList(path)
      if (this.path !== path) return
      this.remotes = remotes
      this.error = undefined
    } catch (e) {
      this.error = this.repos.describe(e)
    }
    this.loading = false
    this.notify()
  }

  /** Текст ошибки для поля или `null` — получилось. */
  private async run(work: () => Promise<void>): Promise<string | null> {
    try {
      await work()
      await this.load()
      // Удалённые ветки и счётчики ↑↓ — сразу.
      if (this.path) void this.repos.refresh(this.repos.repoOf(this.path)?.repo.path ?? this.path)
      return null
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      if (code === "exists") return this.ctx.i18n.t("remotes.exists")
      if (code === "invalid") return this.ctx.i18n.t("remotes.invalid")
      return this.repos.describe(e)
    }
  }

  add(name: string, url: string) {
    return this.run(() => this.ctx.git.addRemote(this.path!, name.trim(), url.trim()))
  }

  /** Переименовать и/или сменить адрес; пустой адрес — не менять. */
  edit(remote: GitRemote, name: string, url: string) {
    return this.run(async () => {
      const newName = name.trim()
      const newUrl = url.trim()
      if (newUrl && newUrl !== remote.url) await this.ctx.git.setRemoteUrl(this.path!, remote.name, newUrl)
      if (newName && newName !== remote.name) await this.ctx.git.renameRemote(this.path!, remote.name, newName)
    })
  }

  async remove(remote: GitRemote) {
    const ok = await this.ctx.ui.confirm({
      title: this.ctx.i18n.t("remotes.removeTitle", { name: remote.name }),
      description: this.ctx.i18n.t("remotes.removeDescription"),
      confirmLabel: this.ctx.i18n.t("remotes.remove"),
      danger: true,
    })
    if (!ok) return null
    return this.run(() => this.ctx.git.removeRemote(this.path!, remote.name))
  }
}

/**
 * Диалог «Настройки репозитория». Рисуется внутри страницы плагина (fixed поверх окна), а не в
 * портале: стили плагина действуют только в его разметке.
 */
export function createRepoSettingsDialog(ctx: PluginContext, repos: Repos, settings: RepoSettings) {
  function RemoteRow({ remote }: { remote: GitRemote }) {
    const t = useT(ctx)
    const [editing, setEditing] = useState(false)
    const [name, setName] = useState(remote.name)
    const [url, setUrl] = useState("")
    const [error, setError] = useState<string | null>(null)
    const first = useRef<HTMLInputElement>(null)
    useEffect(() => {
      if (editing) first.current?.focus()
    }, [editing])
    const start = () => {
      setName(remote.name)
      // Адрес с паролем или токеном не показываем — его вводят заново.
      setUrl(remote.secret ? "" : remote.url)
      setError(null)
      setEditing(true)
    }
    const save = async () => {
      const err = await settings.edit(remote, name, url)
      if (err) setError(err)
      else setEditing(false)
    }
    if (editing) {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.code === "Enter" || e.code === "NumpadEnter") {
          e.preventDefault()
          void save()
        } else if (e.code === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          setEditing(false)
        }
      }
      return (
        <li className="flex flex-col gap-1.5 rounded-md border px-2 py-2" data-git-remote={remote.name} data-editing onKeyDown={onKeyDown}>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              ref={first}
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label={t("remotes.name")}
              className="h-7 w-32 font-mono text-xs md:text-xs"
              data-git-remote-name
            />
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={remote.secret ? t("remotes.secretPlaceholder") : t("remotes.url")}
              aria-label={t("remotes.url")}
              className="h-7 min-w-48 flex-1 font-mono text-xs md:text-xs"
              data-git-remote-url
            />
            <Button size="icon-sm" title={t("remotes.save")} aria-label={t("remotes.save")} data-git-remote-save onClick={() => void save()}>
              <CheckIcon />
            </Button>
            <Button size="icon-sm" variant="ghost" title={t("cancel")} aria-label={t("cancel")} onClick={() => setEditing(false)}>
              <XIcon />
            </Button>
          </div>
          {error && (
            <p className="text-xs text-destructive" role="alert" data-git-remote-error>
              {error}
            </p>
          )}
        </li>
      )
    }
    return (
      <li className="group/remote flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60" data-git-remote={remote.name}>
        <span className="w-28 shrink-0 truncate font-mono text-sm font-medium" title={remote.name}>
          {remote.name}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-xs" title={remote.url} data-git-remote-shown-url>
            {remote.url}
          </span>
          {remote.pushUrl && (
            <span className="truncate font-mono text-xs text-muted-foreground" title={remote.pushUrl}>
              push: {remote.pushUrl}
            </span>
          )}
        </span>
        {remote.secret && (
          <span title={t("remotes.secret")} aria-label={t("remotes.secret")}>
            <KeyRoundIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </span>
        )}
        <Button variant="ghost" size="icon-xs" title={t("remotes.edit")} aria-label={`${t("remotes.edit")}: ${remote.name}`} data-git-remote-edit onClick={start}>
          <PencilIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t("remotes.remove")}
          aria-label={`${t("remotes.remove")}: ${remote.name}`}
          data-git-remote-remove
          onClick={() => void settings.remove(remote)}
        >
          <Trash2Icon />
        </Button>
      </li>
    )
  }

  function AddRemote({ first }: { first: boolean }) {
    const t = useT(ctx)
    const [name, setName] = useState(first ? "origin" : "")
    const [url, setUrl] = useState("")
    const [error, setError] = useState<string | null>(null)
    const add = async () => {
      if (!name.trim() || !url.trim()) return
      const err = await settings.add(name, url)
      if (err) return setError(err)
      setName("")
      setUrl("")
      setError(null)
    }
    return (
      <div
        className="flex flex-col gap-1.5"
        onKeyDown={(e) => {
          if (e.code === "Enter" || e.code === "NumpadEnter") {
            e.preventDefault()
            void add()
          }
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setError(null)
            }}
            placeholder={t("remotes.name")}
            aria-label={t("remotes.name")}
            className="h-7 w-32 font-mono text-xs md:text-xs"
            data-git-new-remote-name
          />
          <Input
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              setError(null)
            }}
            placeholder={t("remotes.urlPlaceholder")}
            aria-label={t("remotes.url")}
            className="h-7 min-w-48 flex-1 font-mono text-xs md:text-xs"
            data-git-new-remote-url
          />
          <Button size="sm" variant="outline" disabled={!name.trim() || !url.trim()} data-git-remote-add onClick={() => void add()}>
            <PlusIcon />
            {t("remotes.add")}
          </Button>
        </div>
        {error && (
          <p className="text-xs text-destructive" role="alert" data-git-new-remote-error>
            {error}
          </p>
        )}
      </div>
    )
  }

  return function RepoSettingsDialog() {
    const t = useT(ctx)
    useObservable(settings)
    const panel = useRef<HTMLDivElement>(null)
    const open = settings.path !== null
    useEffect(() => {
      if (open) panel.current?.focus()
    }, [open])
    if (!open) return null
    const tree = repos.list.flatMap((r) => r.trees).find((tr) => tr.wt.path === settings.path)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        settings.close()
      }
      // Tab не уходит из диалога.
      if (e.code === "Tab") {
        const items = [...(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? [])]
        if (items.length === 0) return
        const i = items.indexOf(document.activeElement as HTMLElement)
        const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1
        e.preventDefault()
        items[next].focus()
      }
    }
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) settings.close()
        }}
      >
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby="git-repo-settings-title"
          tabIndex={-1}
          className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-xl border bg-background p-5 text-foreground shadow-lg outline-none"
          data-testid="git-repo-settings"
          onKeyDown={onKeyDown}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <h2 id="git-repo-settings-title" className="truncate text-lg font-semibold">
                {t("settings.title", { name: tree ? treeName(tree) : "" })}
              </h2>
              <p className="truncate text-xs text-muted-foreground" title={settings.path ?? ""}>
                {settings.path}
              </p>
            </div>
            <Button variant="ghost" size="icon-sm" title={t("close")} aria-label={t("close")} data-git-settings-close onClick={() => settings.close()}>
              <XIcon />
            </Button>
          </div>
          <section className="flex flex-col gap-2" data-testid="git-remotes">
            <h3 className="text-sm font-semibold">{t("remotes.title")}</h3>
            <p className="text-xs text-muted-foreground">{t("remotes.hint")}</p>
            {settings.error && <p className="text-sm text-destructive">{settings.error}</p>}
            {!settings.loading && settings.remotes.length === 0 && !settings.error && (
              <p className="text-sm text-muted-foreground" data-testid="git-remotes-empty">
                {t("remotes.empty")}
              </p>
            )}
            {settings.remotes.length > 0 && (
              <ul className="flex flex-col gap-0.5">
                {settings.remotes.map((r) => (
                  <RemoteRow key={r.name} remote={r} />
                ))}
              </ul>
            )}
            <AddRemote key={settings.remotes.length === 0 ? "first" : "more"} first={settings.remotes.length === 0} />
          </section>
        </div>
      </div>
    )
  }
}
