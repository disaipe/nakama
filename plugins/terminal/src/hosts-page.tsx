import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { TerminalError, useT, type PluginContext, type TerminalSshHost, type TerminalSshTarget } from "@nakama/plugin-api"
import { EraserIcon, FolderOpenIcon, PlugIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { targetKey, type Terminals } from "./terminals.ts"

interface Draft {
  name: string
  host: string
  user: string
  port: string
  group: string
  key: string
}

const draftOf = (h?: TerminalSshHost): Draft => ({
  name: h?.name ?? "",
  host: h?.host ?? "",
  user: h?.user ?? "",
  port: h?.port ? String(h.port) : "",
  group: h?.group ?? "",
  key: h?.identityFile ?? "",
})

const GROUP_EXAMPLE = `Include config.d/*.conf   # группа = имя файла: config.d/work.conf → work

###############
#   Сервера   #
###############

# комментарий прямо над Host — описание хоста
Host web
  HostName web.example.org`

/** Какой хост открыть на странице: id или `new`. */
export const EDIT_HOST_KEY = "editHost"

/** Страница «SSH-хосты»: свои хосты (хосты ~/.ssh/config правятся в самом файле). */
export function createHostsPage(ctx: PluginContext, terms: Terminals) {
  function HostCard({ host, onDone }: { host?: TerminalSshHost; onDone?: () => void }) {
    const t = useT(ctx)
    const [draft, setDraft] = useState<Draft>(() => draftOf(host))
    const [error, setError] = useState<string | null>(null)
    const base = draftOf(host)
    const dirty = (Object.keys(base) as (keyof Draft)[]).some((k) => base[k] !== draft[k])
    const field = (key: Exclude<keyof Draft, "key">) => ({
      value: draft[key],
      onChange: (e: { target: { value: string } }) => setDraft({ ...draft, [key]: e.target.value }),
      "data-field": key,
    })
    const save = async () => {
      const port = draft.port.trim() ? Number(draft.port.trim()) : null
      if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) return setError(t("ssh.badPort"))
      try {
        await ctx.terminal.saveSshHost({
          id: host?.id ?? "",
          name: draft.name,
          host: draft.host,
          user: draft.user,
          port,
          group: draft.group,
          identityFile: draft.key || null,
        })
        setError(null)
        await terms.refreshSsh()
        onDone?.()
      } catch (e) {
        setError(e instanceof TerminalError && e.code === "invalid" ? t("errors.invalidHost", { message: e.message }) : String(e))
      }
    }
    const remove = async () => {
      if (!host) return
      const ok = await ctx.ui.confirm({ title: t("ssh.removeTitle", { name: host.name }), confirmLabel: t("remove"), danger: true })
      if (!ok) return
      await ctx.terminal.removeSshHost(host.id)
      await terms.refreshSsh()
    }
    return (
      <form
        className="flex flex-col gap-3 rounded-lg border p-4"
        data-term-host-card={host?.id ?? "new"}
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <h3 className="truncate font-medium">{host ? host.name : t("ssh.newHost")}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            {t("field.name")}
            <Input {...field("name")} />
          </label>
          <label className="grid gap-1 text-sm">
            {t("ssh.group")}
            <Input {...field("group")} placeholder={t("ssh.saved")} />
          </label>
          <label className="grid gap-1 text-sm">
            {t("ssh.host")}
            <Input {...field("host")} placeholder="example.org" className="font-mono" />
          </label>
          <div className="grid grid-cols-[1fr_6rem] gap-3">
            <label className="grid gap-1 text-sm">
              {t("ssh.user")}
              <Input {...field("user")} placeholder={t("ssh.userHint")} className="font-mono" />
            </label>
            <label className="grid gap-1 text-sm">
              {t("ssh.port")}
              <Input {...field("port")} placeholder="22" inputMode="numeric" className="font-mono" />
            </label>
          </div>
        </div>
        <div className="grid gap-1 text-sm">
          {t("ssh.key")}
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={draft.key} data-field="key">
              {draft.key || t("ssh.keyDefault")}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-term-action="pick-key"
              onClick={() =>
                void ctx.terminal.pickSshKey({ title: t("ssh.keyPick") }).then((path) => path && setDraft((d) => ({ ...d, key: path })))
              }
            >
              <FolderOpenIcon />
              {t("ssh.keyChoose")}
            </Button>
            {draft.key && (
              <Button type="button" size="icon-sm" variant="ghost" title={t("ssh.keyClear")} onClick={() => setDraft({ ...draft, key: "" })}>
                <XIcon />
              </Button>
            )}
          </div>
        </div>
        {host && <RememberBox target={{ kind: "saved", id: host.id }} />}
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={!dirty} data-term-action="save-host">
            {t("save")}
          </Button>
          {host ? (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => void terms.connect({ kind: "saved", id: host.id })}>
                <PlugIcon />
                {t("ssh.connect")}
              </Button>
              <Button type="button" size="sm" variant="outline" className="ml-auto text-destructive" onClick={() => void remove()}>
                <Trash2Icon />
                {t("remove")}
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="outline" onClick={onDone}>
              {t("cancel")}
            </Button>
          )}
        </div>
      </form>
    )
  }

  /** «Запоминать пароль и passphrase» — сразу, без «Сохранить». */
  function RememberBox({ target }: { target: TerminalSshTarget }) {
    const t = useT(ctx)
    const key = targetKey(target)
    const on = terms.ssh.remember.includes(key)
    const stored = terms.ssh.stored.includes(key)
    return (
      <div className="flex flex-wrap items-start gap-2 text-sm">
        <label className="flex min-w-0 flex-1 items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            data-field="remember"
            checked={on}
            onChange={(e) => void terms.setRemember(target, e.target.checked ? "on" : "off")}
          />
          <span className="grid gap-0.5">
            {t("ssh.remember")}
            <span className="text-xs text-muted-foreground">{t(on ? (stored ? "ssh.rememberStored" : "ssh.rememberEmpty") : "ssh.rememberHint")}</span>
          </span>
        </label>
        {stored && (
          <Button type="button" size="sm" variant="ghost" data-term-action="forget" onClick={() => void terms.setRemember(target, "forget")}>
            <EraserIcon />
            {t("ssh.forget")}
          </Button>
        )}
      </div>
    )
  }

  return function HostsPage() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)
    const target = useSyncExternalStore(ctx.settings.subscribe, () => ctx.settings.get<string | null>(EDIT_HOST_KEY, null))
    const [adding, setAdding] = useState(false)
    const root = useRef<HTMLDivElement>(null)

    useEffect(() => {
      if (!target) return
      if (target === "new") setAdding(true)
      requestAnimationFrame(() => {
        const card = root.current?.querySelector<HTMLElement>(`[data-term-host-card="${target}"]`)
        card?.scrollIntoView({ block: "nearest" })
        card?.querySelector<HTMLInputElement>("input")?.focus()
      })
      ctx.settings.set(EDIT_HOST_KEY, null)
    }, [target])

    return (
      <div ref={root} data-testid="term-hosts-page" className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t("ssh.intro", { path: terms.ssh.configPath, count: terms.ssh.config.length })}</p>
        <details className="rounded-lg border px-4 py-3 text-sm" data-testid="term-ssh-help">
          <summary className="cursor-pointer font-medium">{t("ssh.helpTitle")}</summary>
          <div className="mt-3 grid gap-3 text-muted-foreground">
            <p>{t("ssh.helpList")}</p>
            <p>{t("ssh.helpGroups")}</p>
            <pre className="w-fit rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">{GROUP_EXAMPLE}</pre>
            <p>{t("ssh.helpComment")}</p>
            <p>{t("ssh.helpAuth")}</p>
            <p>{t("ssh.helpRemember")}</p>
          </div>
        </details>
        {adding ? (
          <HostCard onDone={() => setAdding(false)} />
        ) : (
          <Button variant="outline" size="sm" className="self-start" data-term-action="add-host" onClick={() => setAdding(true)}>
            <PlusIcon />
            {t("ssh.addHost")}
          </Button>
        )}
        {terms.ssh.saved.map((h) => (
          <HostCard key={`${h.id}:${h.name}:${h.host}:${h.user}:${h.port}:${h.group}:${h.identityFile}`} host={h} />
        ))}
      </div>
    )
  }
}
