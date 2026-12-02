// Общие части экранов телефона (docs/plans/mobile.md): шапка, уведомления, значок и окно
// синхронизации. Корень и переходы: root.tsx, дерево: tree.tsx, поиск: search.tsx,
// редактор: note-editor.tsx.
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { ChevronLeft, Cloud, CloudOff, RefreshCw } from "lucide-react"
import { errText, sync, type Account, type Status, type Vault } from "./api"
import { toasts } from "./ctx"
import { t } from "./i18n"
import { ghost, input, outline, primary } from "./ui"

export function Header({ title, onBack, children }: { title: string; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="safe-top shrink-0 border-b">
      <div className="flex h-14 items-center gap-1 px-2">
        {onBack && (
          <button className={ghost} onClick={onBack} aria-label={t("back")}>
            <ChevronLeft className="size-5" />
          </button>
        )}
        <h1 className="min-w-0 flex-1 truncate px-2 text-lg font-semibold">{title}</h1>
        {children}
      </div>
    </header>
  )
}

/** Уведомления `ctx.ui.toast` под шапкой: внизу их закрывали бы листы и панель оформления. */
export function Toasts() {
  const list = useSyncExternalStore(toasts.subscribe, toasts.get)
  if (list.length === 0) return null
  return (
    <div className="safe-top pointer-events-none fixed inset-x-0 top-14 z-50 flex flex-col items-center gap-2 p-3" data-testid="toasts">
      {list.map((x) => (
        <button
          key={x.id}
          className={`pointer-events-auto w-full max-w-md rounded-lg border bg-popover px-3 py-2 text-left text-sm text-popover-foreground shadow-md ${x.kind === "error" ? "border-destructive/50" : ""}`}
          data-toast={x.kind ?? "info"}
          onClick={() => toasts.remove(x.id)}
        >
          <div className={x.kind === "error" ? "font-medium text-destructive" : "font-medium"}>{x.message}</div>
          {x.description && <div className="truncate text-xs text-muted-foreground">{x.description}</div>}
        </button>
      ))}
    </div>
  )
}

export function SyncBadge({ status, onClick }: { status: Status | null; onClick: () => void }) {
  const bad = status && ["offline", "error", "locked"].includes(status.state)
  return (
    <button className={ghost} onClick={onClick} aria-label={t("sync")} data-testid="sync-badge" data-state={status?.state ?? "none"}>
      {status?.state === "syncing" ? (
        <RefreshCw className="size-5 animate-spin" />
      ) : bad || !status ? (
        <CloudOff className={`size-5 ${bad ? "text-destructive" : "text-muted-foreground"}`} />
      ) : (
        <Cloud className="size-5" />
      )}
      {!!status?.conflicts && <span className="text-xs text-destructive">{status.conflicts}</span>}
    </button>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  )
}

export function SyncScreen({ root, status, reloadStatus, onBack }: { root: string; status: Status | null; reloadStatus: () => void; onBack: () => void }) {
  const [account, setAccount] = useState<Account | null>(null)
  const [vaults, setVaults] = useState<Vault[]>([])
  const [url, setUrl] = useState("")
  const [code, setCode] = useState("")
  const [device, setDevice] = useState("")
  const [name, setName] = useState("")
  const [pass, setPass] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const reload = useCallback(
    () =>
      sync.accounts().then(async (list) => {
        const a = list[0] ?? null
        setAccount(a)
        setVaults(a ? await sync.vaults(a.id).catch(() => []) : [])
        reloadStatus()
      }),
    [reloadStatus],
  )
  useEffect(() => {
    void reload()
    void sync.deviceName().then(setDevice)
  }, [reload])
  const run = (op: () => Promise<unknown>) => async () => {
    setBusy(true)
    setError("")
    try {
      await op()
      await reload()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Header title={t("sync")} onBack={onBack} />
      <div className="safe-bottom min-h-0 flex-1 overflow-y-auto p-4" data-testid="sync-screen">
        <div className="flex flex-col gap-3">
          {error && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
          {!account && (
            <>
              <div className="text-sm text-muted-foreground">{t("notConnected")}</div>
              <input className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t("server")} inputMode="url" autoCapitalize="off" />
              <input className={input} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("inviteCode")} autoCapitalize="off" />
              <input className={input} value={device} onChange={(e) => setDevice(e.target.value)} placeholder={t("deviceName")} />
              <button className={primary} disabled={busy || !url || !code} onClick={run(() => sync.connect(url.trim(), code.trim(), device.trim()))}>
                {t("connect")}
              </button>
            </>
          )}
          {account && (
            <div className="text-sm text-muted-foreground">{t("connected", { url: account.url, device: account.deviceName })}</div>
          )}
          {account && status && (
            <div className="rounded-md border p-3">
              <div className="pb-2 font-medium">
                {status.vaultName}
                {status.encrypted && <span className="text-muted-foreground"> · {t("encryptedMark")}</span>}
              </div>
              <Row label={t("state")}>{t(`state.${status.state}`)}</Row>
              <Row label={t("lastSync")}>{status.lastSync ? new Date(status.lastSync).toLocaleString() : t("never")}</Row>
              <Row label={t("conflicts")}>{status.conflicts}</Row>
              {status.error && <div className="pt-1 text-sm text-destructive">{status.error}</div>}
              <div className="flex flex-wrap gap-2 pt-3">
                <button className={primary} disabled={busy} onClick={run(() => sync.now(root))}>
                  {t("syncNow")}
                </button>
                <button className={outline} disabled={busy} onClick={run(() => sync.pause(root, status.state !== "paused"))}>
                  {status.state === "paused" ? t("resume") : t("pause")}
                </button>
                <button className={outline} disabled={busy} onClick={run(() => sync.unbind(root))}>
                  {t("unbind")}
                </button>
              </div>
            </div>
          )}
          {account && !status && (
            <>
              <input className={input} type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder={t("password")} />
              {vaults.length > 0 && <div className="pt-2 text-sm font-medium">{t("vaults")}</div>}
              {vaults.map((v) => (
                <button
                  key={v.id}
                  className={`${outline} justify-start`}
                  disabled={busy || (!!v.encryption && !pass)}
                  onClick={run(() => sync.bind({ root, account: account.id, vault: v.id, passphrase: v.encryption ? pass : null }))}
                >
                  {t("connectVault", { name: v.name })}
                  {v.encryption ? ` · ${t("encryptedMark")}` : ""}
                </button>
              ))}
              <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("vaultName")} />
              <button className={outline} disabled={busy || !name} onClick={run(() => sync.bind({ root, account: account.id, name, encrypted: false }))}>
                {t("newVault")}
              </button>
              <button
                className={outline}
                disabled={busy || !name || !pass}
                onClick={run(() => sync.bind({ root, account: account.id, name, encrypted: true, passphrase: pass }))}
              >
                {t("newEncryptedVault")}
              </button>
            </>
          )}
          {account && (
            <button className={`${ghost} text-destructive`} disabled={busy} onClick={run(() => sync.disconnect(account.id))}>
              {t("disconnect")}
            </button>
          )}
        </div>
      </div>
    </>
  )
}
