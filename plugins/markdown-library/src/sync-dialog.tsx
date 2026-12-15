/**
 * Диалог «Синхронизация» папки библиотеки: подключение к серверу и выбор хранилища, а у
 * синхронизируемой папки: состояние, настройки хранилища, устройства и отключение.
 */
import { useEffect, useState, type ReactNode } from "react"
import { useT, type PluginContext, type SyncAccount, type SyncDevice, type SyncStatus, type SyncVault } from "@nakama/plugin-api"
import { cn } from "cn"
import { LockIcon, RefreshCwIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { PasswordInput } from "@nakama/plugin-api/ui"
import type { Library } from "./library"
import { Field, Modal, Section } from "./modal"
import { useObservable } from "./observable"
import { formatSize, settingsForm, settingsPatch, skippedKey } from "./sync-format"

const NEW = "\0new"

export function createSyncDialog(ctx: PluginContext, library: Library) {
  const sync = library.sync

  function Status({ status }: { status: SyncStatus }) {
    const t = useT(ctx)
    const lang = ctx.i18n.language
    return (
      <div className="flex flex-col gap-1 text-sm" data-ml-sync-status={status.state}>
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="font-medium">{t(`sync.state.${status.state}`)}</span>
          {status.lastSync && (
            <span className="text-xs text-muted-foreground">{t("sync.lastSync", { time: ctx.app.formatDate(status.lastSync) })}</span>
          )}
        </div>
        {status.error && <p className="text-xs text-destructive">{status.error}</p>}
        {status.conflicts > 0 && <p className="text-xs text-warning">{t("sync.conflicts", { count: status.conflicts })}</p>}
        {status.skipped.length > 0 && (
          <div className="text-xs text-muted-foreground">
            <p>{t("sync.skipped", { count: status.skipped.length })}</p>
            <ul className="mt-0.5 list-disc pl-4">
              {status.skipped.slice(0, 5).map((s) => (
                <li key={s.path} className="truncate" title={s.path}>
                  {t(skippedKey(s), {
                    path: s.path,
                    size: s.reason === "tooLarge" ? formatSize(lang, s.size) : "",
                    limit: s.reason === "tooLarge" ? formatSize(lang, s.limit) : "",
                    message: s.reason === "failed" ? s.message : "",
                  })}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    )
  }

  /** Настройки хранилища: предел размера файла и срок истории. */
  function VaultSettings({ root, status }: { root: string; status: SyncStatus }) {
    const t = useT(ctx)
    const [vault, setVault] = useState<SyncVault | null>(null)
    const [form, setForm] = useState({ maxMb: "", days: "" })
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    useEffect(() => {
      let alive = true
      ctx.sync.vaults(status.account).then(
        (list) => {
          const v = list.find((x) => x.id === status.vault) ?? null
          if (!alive || !v) return
          setVault(v)
          setForm(settingsForm(v.settings))
        },
        (e) => alive && setError(sync.describe(e)),
      )
      return () => {
        alive = false
      }
    }, [status.account, status.vault])
    if (!vault) return error ? <p className="text-xs text-destructive">{error}</p> : <p className="text-xs text-muted-foreground">{t("loading")}</p>
    const patch = settingsPatch(vault.settings, form)
    const save = async () => {
      if (!patch) return
      setBusy(true)
      try {
        const v = await ctx.sync.updateVault(root, patch)
        setVault(v)
        setForm(settingsForm(v.settings))
        setError(null)
        void ctx.sync.syncNow(root)
      } catch (e) {
        setError(sync.describe(e))
      }
      setBusy(false)
    }
    return (
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("sync.settings.maxSize")} hint={t("sync.settings.maxSizeHint")}>
            <Input
              inputMode="decimal"
              value={form.maxMb}
              data-ml-sync-max-size
              onChange={(e) => setForm({ ...form, maxMb: e.target.value })}
            />
          </Field>
          <Field label={t("sync.settings.history")} hint={t("sync.settings.historyHint")}>
            <Input inputMode="numeric" value={form.days} data-ml-sync-history-days onChange={(e) => setForm({ ...form, days: e.target.value })} />
          </Field>
        </div>
        {!patch && <p className="text-xs text-destructive">{t("sync.settings.invalid")}</p>}
        {error && <p className="text-xs text-destructive">{error}</p>}
        <div>
          <Button size="sm" variant="outline" disabled={busy || !patch || Object.keys(patch).length === 0} data-ml-sync-save-settings onClick={() => void save()}>
            {t("sync.settings.save")}
          </Button>
        </div>
      </div>
    )
  }

  /** Устройства сервера: код приглашения для нового, отзыв старого. */
  function Devices({ account }: { account: string }) {
    const t = useT(ctx)
    const [list, setList] = useState<SyncDevice[] | null>(null)
    const [invite, setInvite] = useState<{ code: string; expires: number } | null>(null)
    const [error, setError] = useState<string | null>(null)
    const url = (sync.accountsCache ?? []).find((a) => a.id === account)?.url ?? ""
    useEffect(() => {
      let alive = true
      sync.loadDevices(account).then(
        (l) => alive && setList(l),
        (e) => alive && setError(sync.describe(e)),
      )
      return () => {
        alive = false
      }
    }, [account])
    const revoke = async (d: SyncDevice) => {
      const ok = await ctx.ui.confirm({
        title: t("sync.devices.revokeTitle", { name: d.name }),
        description: t("sync.devices.revokeBody"),
        confirmLabel: t("sync.devices.revoke"),
        danger: true,
      })
      if (!ok) return
      try {
        await ctx.sync.revoke(account, d.id)
        setList(await sync.loadDevices(account))
      } catch (e) {
        setError(sync.describe(e))
      }
    }
    return (
      <div className="flex flex-col gap-2 text-sm">
        {error && <p className="text-xs text-destructive">{error}</p>}
        {list?.map((d) => (
          <div key={d.id} className="flex items-center gap-2" data-ml-sync-device={d.name}>
            <div className="min-w-0 flex-1">
              <div className="truncate">
                {d.name}
                {d.current && <span className="ml-1.5 text-xs text-muted-foreground">({t("sync.devices.this")})</span>}
              </div>
              {d.lastSeen && <div className="text-xs text-muted-foreground">{t("sync.devices.lastSeen", { time: ctx.app.formatDate(d.lastSeen) })}</div>}
            </div>
            {!d.current && (
              <Button size="xs" variant="ghost" className="text-destructive" onClick={() => void revoke(d)}>
                {t("sync.devices.revoke")}
              </Button>
            )}
          </div>
        ))}
        {invite ? (
          <div className="rounded-lg border bg-muted/40 px-3 py-2" data-ml-sync-invite>
            <div className="font-mono text-lg tracking-widest select-all" data-ml-sync-invite-code>
              {invite.code}
            </div>
            <p className="text-xs text-muted-foreground">{t("sync.devices.inviteHint", { url, time: ctx.app.formatDate(invite.expires) })}</p>
          </div>
        ) : (
          <div>
            <Button
              size="sm"
              variant="outline"
              data-ml-sync-invite-button
              onClick={() =>
                void ctx.sync.invite(account).then(setInvite, (e) => setError(sync.describe(e)))
              }
            >
              {t("sync.devices.invite")}
            </Button>
          </div>
        )}
      </div>
    )
  }

  function Bound({ root, name, status }: { root: string; name: string; status: SyncStatus }) {
    const t = useT(ctx)
    const paused = status.state === "paused"
    return (
      <div className="flex flex-col gap-4">
        <Section title={t("sync.vault", { name: status.vaultName })}>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {status.encrypted && <LockIcon className="size-3.5" />}
            {t(status.encrypted ? "sync.encrypted" : "sync.notEncrypted")}
          </div>
          <Status status={status} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={paused || status.state === "syncing"} data-ml-sync-now onClick={() => void sync.syncNow(root)}>
              <RefreshCwIcon className={cn(status.state === "syncing" && "animate-spin")} />
              {t("sync.now")}
            </Button>
            <Button size="sm" variant="outline" data-ml-sync-pause onClick={() => void sync.pause(root, !paused)}>
              {t(paused ? "sync.resume" : "sync.pause")}
            </Button>
          </div>
        </Section>
        <Section title={t("sync.settings")}>
          <VaultSettings root={root} status={status} />
        </Section>
        <Section title={t("sync.devices")}>
          <Devices account={status.account} />
        </Section>
        <Section title={t("sync.unbind")}>
          <p className="text-xs text-muted-foreground">{t("sync.unbind.hint")}</p>
          <div>
            <Button size="sm" variant="outline" className="text-destructive" data-ml-sync-unbind onClick={() => void sync.unbind(root, name)}>
              {t("sync.unbind")}
            </Button>
          </div>
        </Section>
      </div>
    )
  }

  /** Новый сервер: адрес, код приглашения, имя устройства. */
  function Connect({ onConnected }: { onConnected: (a: SyncAccount) => void }) {
    const t = useT(ctx)
    const [url, setUrl] = useState("")
    const [code, setCode] = useState("")
    const [device, setDevice] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    useEffect(() => {
      void ctx.sync.deviceName().then((n) => setDevice((d) => d || n))
    }, [])
    const submit = async () => {
      setBusy(true)
      setError(null)
      try {
        onConnected(await ctx.sync.connect(url.trim(), code.trim(), device.trim()))
      } catch (e) {
        setError(sync.describe(e))
      }
      setBusy(false)
    }
    const ready = url.trim() && code.trim() && device.trim()
    return (
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (ready) void submit()
        }}
      >
        <Field label={t("sync.connect.url")}>
          <Input data-autofocus placeholder="https://sync.example.com" value={url} data-ml-sync-url onChange={(e) => setUrl(e.target.value)} />
        </Field>
        <Field label={t("sync.connect.code")} hint={t("sync.connect.codeHint")}>
          <Input placeholder="ABCD-EFGH" value={code} data-ml-sync-code onChange={(e) => setCode(e.target.value)} />
        </Field>
        <Field label={t("sync.connect.device")}>
          <Input value={device} data-ml-sync-device-name onChange={(e) => setDevice(e.target.value)} />
        </Field>
        {error && <p className="text-xs text-destructive" data-ml-sync-error>{error}</p>}
        <div>
          <Button type="submit" size="sm" disabled={busy || !ready} data-ml-sync-connect>
            {t("sync.connect")}
          </Button>
        </div>
      </form>
    )
  }

  /** Хранилище для папки: существующее (шифрованное с паролем) или новое. */
  function Bind({ root, name, account }: { root: string; name: string; account: SyncAccount }) {
    const t = useT(ctx)
    const [vaults, setVaults] = useState<SyncVault[] | null>(null)
    const [choice, setChoice] = useState<string>(NEW)
    const [vaultName, setVaultName] = useState(name)
    const [encrypted, setEncrypted] = useState(false)
    const [pass, setPass] = useState("")
    const [pass2, setPass2] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    useEffect(() => {
      let alive = true
      setVaults(null)
      ctx.sync.vaults(account.id).then(
        (l) => alive && setVaults(l),
        (e) => alive && setError(sync.describe(e)),
      )
      return () => {
        alive = false
      }
    }, [account.id])
    const existing = vaults?.find((v) => v.id === choice) ?? null
    const needPass = existing ? existing.encrypted : encrypted
    const mismatch = !existing && encrypted && pass !== pass2
    const ready = (existing || vaultName.trim()) && (!needPass || pass) && !mismatch
    const submit = async () => {
      setBusy(true)
      setError(null)
      try {
        const status = await ctx.sync.bind(root, {
          account: account.id,
          ...(existing ? { vault: existing.id } : { name: vaultName.trim(), encrypted }),
          ...(needPass ? { passphrase: pass } : {}),
        })
        sync.setStatus(status)
        ctx.ui.toast(t("sync.bound", { name }), { kind: "success" })
      } catch (e) {
        setError(sync.describe(e))
      }
      setBusy(false)
    }
    const option = (id: string, label: ReactNode) => (
      <label key={id} className={cn("flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm", choice === id ? "border-primary bg-muted/50" : "hover:bg-muted/40")}>
        <input type="radio" name="ml-sync-vault" checked={choice === id} onChange={() => setChoice(id)} data-ml-sync-vault={id === NEW ? "new" : id} />
        {label}
      </label>
    )
    return (
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (ready) void submit()
        }}
      >
        <div className="flex flex-col gap-1.5">
          {vaults === null && !error && <p className="text-xs text-muted-foreground">{t("loading")}</p>}
          {vaults?.map((v) =>
            option(
              v.id,
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="truncate">{v.name}</span>
                {v.encrypted && <LockIcon className="size-3.5 shrink-0 opacity-70" aria-label={t("sync.encrypted")} />}
              </span>,
            ),
          )}
          {option(NEW, <span>{t("sync.bind.new")}</span>)}
        </div>
        {!existing && (
          <>
            <Field label={t("sync.bind.name")}>
              <Input value={vaultName} data-ml-sync-vault-name onChange={(e) => setVaultName(e.target.value)} />
            </Field>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={encrypted} data-ml-sync-encrypt onChange={(e) => setEncrypted(e.target.checked)} />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">{t("sync.bind.encrypt")}</span>
                <span className="text-xs text-muted-foreground">{t("sync.bind.encryptHint")}</span>
              </span>
            </label>
          </>
        )}
        {needPass && (
          <Field label={t("sync.bind.passphrase")} hint={existing ? undefined : t("sync.bind.passphraseHint")}>
            <PasswordInput component={Input} autoComplete="new-password" value={pass} data-ml-sync-pass onChange={(e) => setPass(e.target.value)} />
          </Field>
        )}
        {needPass && !existing && (
          <Field label={t("sync.bind.passphraseRepeat")}>
            <PasswordInput component={Input} autoComplete="new-password" value={pass2} aria-invalid={mismatch || undefined} data-ml-sync-pass2 onChange={(e) => setPass2(e.target.value)} />
          </Field>
        )}
        {mismatch && pass2 && <p className="text-xs text-destructive">{t("sync.bind.mismatch")}</p>}
        {error && <p className="text-xs text-destructive" data-ml-sync-error>{error}</p>}
        <div>
          <Button type="submit" size="sm" disabled={busy || !ready} data-ml-sync-bind>
            {t("sync.bind")}
          </Button>
        </div>
      </form>
    )
  }

  function Unbound({ root, name }: { root: string; name: string }) {
    const t = useT(ctx)
    const [accounts, setAccounts] = useState<SyncAccount[] | null>(null)
    const [selected, setSelected] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)
    const load = async (select?: string) => {
      try {
        const list = await ctx.sync.accounts()
        sync.accountsCache = list
        setAccounts(list)
        setSelected((s) => select ?? (s && list.some((a) => a.id === s) ? s : (list[0]?.id ?? NEW)))
      } catch (e) {
        setError(sync.describe(e))
      }
    }
    useEffect(() => {
      void load()
    }, [])
    const disconnect = async (a: SyncAccount) => {
      const ok = await ctx.ui.confirm({
        title: t("sync.disconnect.title", { url: a.url }),
        description: t("sync.disconnect.body"),
        confirmLabel: t("sync.disconnect"),
        danger: true,
      })
      if (!ok) return
      try {
        await ctx.sync.disconnect(a.id)
        await sync.load()
        await load()
      } catch (e) {
        setError(sync.describe(e))
      }
    }
    if (error) return <p className="text-sm text-destructive">{error}</p>
    if (!accounts) return <p className="text-sm text-muted-foreground">{t("loading")}</p>
    const account = accounts.find((a) => a.id === selected) ?? null
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t("sync.intro")}</p>
        <Section title={t("sync.server")}>
          {accounts.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {accounts.map((a) => (
                <div key={a.id} className={cn("flex items-center gap-2 rounded-lg border px-3 py-2 text-sm", selected === a.id ? "border-primary bg-muted/50" : "")}>
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input type="radio" name="ml-sync-account" checked={selected === a.id} onChange={() => setSelected(a.id)} data-ml-sync-account={a.url} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{a.url}</span>
                      <span className="block truncate text-xs text-muted-foreground">{t("sync.asDevice", { name: a.deviceName })}</span>
                    </span>
                  </label>
                  <Button size="xs" variant="ghost" className="text-destructive" onClick={() => void disconnect(a)}>
                    {t("sync.disconnect")}
                  </Button>
                </div>
              ))}
              <label className={cn("flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm", selected === NEW ? "border-primary bg-muted/50" : "")}>
                <input type="radio" name="ml-sync-account" checked={selected === NEW} onChange={() => setSelected(NEW)} data-ml-sync-account="new" />
                {t("sync.otherServer")}
              </label>
            </div>
          )}
          {selected === NEW && <Connect onConnected={(a) => void load(a.id)} />}
        </Section>
        {account && (
          <Section title={t("sync.bind.title")}>
            <Bind key={account.id} root={root} name={name} account={account} />
          </Section>
        )}
      </div>
    )
  }

  return function SyncDialog() {
    const t = useT(ctx)
    useObservable(sync)
    useObservable(library)
    const root = sync.dialog
    if (!root) return null
    const name = library.roots.find((r) => r.info.path === root)?.info.name ?? root
    const status = sync.statusOf(root)
    return (
      <Modal title={t("sync.title", { name })} onClose={() => sync.closeDialog()} testId="ml-sync-dialog" closeLabel={t("close")}>
        {status ? <Bound key={`b${root}`} root={root} name={name} status={status} /> : <Unbound key={`u${root}`} root={root} name={name} />}
      </Modal>
    )
  }
}
