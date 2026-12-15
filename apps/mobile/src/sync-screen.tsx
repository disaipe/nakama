// Экраны синхронизации телефона (docs/plans/mobile.md, этап 4Б): подключение и хранилище,
// состояние, устройства, конфликты (пошаговое слияние блок за блоком) и история версий.
// Состояние, конфликты, слияние и история: SyncModel библиотеки (plugins/markdown-library/src/sync.ts)
// поверх `ctx.sync` телефона (ctx.ts).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useT, type PluginContext, type SyncAccount, type SyncConflict, type SyncDevice, type SyncStatus, type SyncVault, type SyncVersion } from "@nakama/plugin-api"
import { Check, EllipsisVertical, Lock, Pencil, Trash2 } from "lucide-react"

import { useObservable } from "../../../plugins/markdown-library/src/observable"
import type { SyncModel } from "../../../plugins/markdown-library/src/sync"
import { formatSize, formatTime, skippedKey } from "../../../plugins/markdown-library/src/sync-format"
import { PasswordInput } from "@nakama/plugin-api/ui"
import { invoke } from "@tauri-apps/api/core"
import { renameDevice } from "./ctx"
import { t as appT } from "./i18n"
import { changes, contextOf, diffSegments, mergeText, type Choice, type Segment } from "./merge"
import { Sheet, SheetItem } from "./sheet"
import { backLayers, ghost, input, outline, primary } from "./ui"
import type { HeaderComponent } from "./note-editor"

const label = (path: string) => (path.split("/").pop() ?? path).replace(/\.(md|markdown)$/i, "")
type BackgroundSettings = { interval: number; wifiOnly: boolean }
/** Минуты; WorkManager не запускает периодическую задачу чаще раза в 15 минут. */
const BACKGROUND_INTERVALS = [0, 15, 30, 60, 180, 360]

/** Строка для показа: без перевода строки; пустая строка не схлопывается. */
const shown = (line: string) => line.replace(/\r?\n$/, "") || " "

export function createSyncScreens(ctx: PluginContext, sync: SyncModel, root: string, Header: HeaderComponent) {
  const lang = ctx.i18n.language

  function Card({ title, children, testid }: { title?: ReactNode; children: ReactNode; testid?: string }) {
    return (
      <section className="rounded-lg border p-3" data-testid={testid}>
        {title && <div className="pb-2 font-medium">{title}</div>}
        {children}
      </section>
    )
  }

  function Lines({ lines, className, testid }: { lines: string[]; className?: string; testid?: string }) {
    return (
      <pre className={`overflow-x-auto rounded-md px-2 py-1 font-mono text-[13px] leading-5 whitespace-pre-wrap break-words ${className ?? ""}`} data-testid={testid}>
        {lines.map((l, i) => (
          <div key={i}>{shown(l)}</div>
        ))}
      </pre>
    )
  }

  /** Ошибка операции: текст под формой (как на десктопе: `describe`). */
  function useRun(after?: () => Promise<unknown> | void) {
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const run = (op: () => Promise<unknown>) => async () => {
      setBusy(true)
      setError("")
      try {
        await op()
        await after?.()
      } catch (e) {
        setError(sync.describe(e))
      } finally {
        setBusy(false)
      }
    }
    return { busy, error, run, setError }
  }

  function ErrorLine({ text }: { text: string }) {
    return text ? (
      <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="sync-error">
        {text}
      </div>
    ) : null
  }

  /** Подключение к серверу кодом приглашения. */
  function ConnectForm({ onDone }: { onDone: () => Promise<void> }) {
    const t = useT(ctx)
    const [url, setUrl] = useState("")
    const [code, setCode] = useState("")
    const [device, setDevice] = useState("")
    const { busy, error, run } = useRun(onDone)
    useEffect(() => {
      void ctx.sync.deviceName().then((n) => setDevice((d) => d || n))
    }, [])
    return (
      <div className="flex flex-col gap-3" data-testid="sync-connect">
        <div className="text-sm text-muted-foreground">{appT("notConnected")}</div>
        <ErrorLine text={error} />
        <input className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t("sync.connect.url")} inputMode="url" autoCapitalize="off" data-testid="sync-url" />
        <input className={input} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("sync.connect.code")} autoCapitalize="off" data-testid="sync-code" />
        <p className="text-xs text-muted-foreground">{t("sync.connect.codeHint")}</p>
        <input className={input} value={device} onChange={(e) => setDevice(e.target.value)} placeholder={appT("deviceName")} data-testid="sync-device-name" />
        <button className={primary} disabled={busy || !url.trim() || !code.trim() || !device.trim()} data-testid="sync-connect-button" onClick={run(() => ctx.sync.connect(url.trim(), code.trim(), device.trim()))}>
          {t("sync.connect")}
        </button>
      </div>
    )
  }

  /** Выбор хранилища: существующее на сервере или новое (с шифрованием или без). */
  function BindForm({ account, onDone }: { account: SyncAccount; onDone: () => Promise<void> }) {
    const t = useT(ctx)
    const [vaults, setVaults] = useState<SyncVault[] | null>(null)
    const [pass, setPass] = useState("")
    const [name, setName] = useState("")
    const [encrypt, setEncrypt] = useState(false)
    const [newPass, setNewPass] = useState("")
    const [repeat, setRepeat] = useState("")
    const { busy, error, run, setError } = useRun(onDone)
    useEffect(() => {
      ctx.sync.vaults(account.id).then(setVaults, (e) => {
        setVaults([])
        setError(sync.describe(e))
      })
    }, [account.id, setError])
    const bind = (options: Parameters<PluginContext["sync"]["bind"]>[1]) =>
      run(async () => {
        sync.setStatus(await ctx.sync.bind(root, options))
        await sync.load()
      })
    const mismatch = encrypt && repeat !== "" && newPass !== repeat
    return (
      <div className="flex flex-col gap-3" data-testid="sync-bind">
        <ErrorLine text={error} />
        <div className="text-sm font-medium">{appT("vaults")}</div>
        {vaults === null && <p className="text-sm text-muted-foreground">{appT("loading")}</p>}
        {vaults?.some((v) => v.encrypted) && (
          <PasswordInput className={input} value={pass} onChange={(e) => setPass(e.target.value)} placeholder={t("sync.bind.passphrase")} data-testid="sync-pass" />
        )}
        {vaults?.map((v) => (
          <button
            key={v.id}
            className={`${outline} justify-start`}
            disabled={busy || (v.encrypted && !pass)}
            data-vault={v.name}
            onClick={bind({ account: account.id, vault: v.id, passphrase: v.encrypted ? pass : undefined })}
          >
            {v.encrypted && <Lock className="size-4" />}
            <span className="truncate">{appT("connectVault", { name: v.name })}</span>
          </button>
        ))}
        <div className="pt-3 text-sm font-medium">{t("sync.bind.new")}</div>
        <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("sync.bind.name")} data-testid="sync-vault-name" />
        <label className="flex items-center gap-3 text-sm">
          <input type="checkbox" className="size-5 accent-primary" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} data-testid="sync-encrypt" />
          {t("sync.bind.encrypt")}
        </label>
        {encrypt && (
          <>
            <p className="text-xs text-muted-foreground">{t("sync.bind.encryptHint")}</p>
            <PasswordInput className={input} value={newPass} onChange={(e) => setNewPass(e.target.value)} placeholder={t("sync.bind.passphrase")} data-testid="sync-new-pass" />
            <PasswordInput className={input} value={repeat} onChange={(e) => setRepeat(e.target.value)} placeholder={t("sync.bind.passphraseRepeat")} data-testid="sync-new-pass2" />
            {mismatch && <p className="text-xs text-destructive">{t("sync.bind.mismatch")}</p>}
            <p className="text-xs text-muted-foreground">{t("sync.bind.passphraseHint")}</p>
          </>
        )}
        <button
          className={primary}
          disabled={busy || !name.trim() || (encrypt && (!newPass || newPass !== repeat))}
          data-testid="sync-create-vault"
          onClick={bind({ account: account.id, name: name.trim(), encrypted: encrypt, passphrase: encrypt ? newPass : undefined })}
        >
          {appT("createVault")}
        </button>
      </div>
    )
  }

  /** Состояние хранилища: синхронизировать, пауза, отключить, файлы вне синхронизации. */
  function StatusCard({ status }: { status: SyncStatus }) {
    const t = useT(ctx)
    const { busy, run } = useRun()
    return (
      <Card
        testid="sync-status"
        title={
          <span className="flex items-center gap-2">
            {status.encrypted && <Lock className="size-4 text-muted-foreground" />}
            {t("sync.vault", { name: status.vaultName })}
          </span>
        }
      >
        <div className="text-sm" data-testid="sync-state" data-state={status.state}>
          {t(`sync.state.${status.state}`)}
        </div>
        <div className="text-xs text-muted-foreground">
          {status.encrypted ? t("sync.encrypted") : t("sync.notEncrypted")}
          {status.lastSync ? ` · ${t("sync.lastSync", { time: formatTime(lang, status.lastSync) })}` : ""}
        </div>
        {status.error && <div className="pt-1 text-sm text-destructive">{status.error}</div>}
        {status.skipped.length > 0 && (
          <details className="pt-2 text-xs text-muted-foreground">
            <summary>{t("sync.skipped", { count: status.skipped.length })}</summary>
            {status.skipped.map((s) => (
              <div key={s.path} className="truncate">
                {t(skippedKey(s), s.reason === "tooLarge" ? { path: s.path, size: formatSize(lang, s.size), limit: formatSize(lang, s.limit) } : { path: s.path, message: s.message })}
              </div>
            ))}
          </details>
        )}
        <div className="flex flex-wrap gap-2 pt-3">
          <button className={primary} disabled={busy || status.state === "paused"} data-testid="sync-now" onClick={run(() => sync.syncNow(root))}>
            {t("sync.now")}
          </button>
          <button className={outline} disabled={busy} data-testid="sync-pause" onClick={run(() => sync.pause(root, status.state !== "paused"))}>
            {status.state === "paused" ? t("sync.resume") : t("sync.pause")}
          </button>
          <button className={`${ghost} text-destructive`} disabled={busy} data-testid="sync-unbind" onClick={run(() => sync.unbind(root, status.vaultName))}>
            {t("sync.unbind")}
          </button>
        </div>
      </Card>
    )
  }

  /** Конфликты хранилища: касание открывает пошаговое слияние. */
  function ConflictList({ status, onOpen }: { status: SyncStatus; onOpen: (path: string) => void }) {
    const t = useT(ctx)
    const [list, setList] = useState<SyncConflict[]>([])
    useEffect(() => {
      ctx.sync.conflicts(root).then(setList, () => setList([]))
    }, [status.conflicts, status.state])
    if (!list.length) return null
    return (
      <Card title={appT("conflictsTitle")} testid="sync-conflicts">
        {list.map((c) => (
          <button key={c.path} className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-2 text-left active:bg-accent" data-conflict={c.path} onClick={() => onOpen(c.path)}>
            <span className="w-full truncate text-sm font-medium">{label(c.path)}</span>
            <span className="w-full truncate text-xs text-muted-foreground">
              {sync.deviceLabel(status.account, c.device)} · {formatTime(lang, c.time)}
            </span>
          </button>
        ))}
        <p className="pt-1 text-xs text-muted-foreground">{t("sync.conflicts", { count: list.length })}</p>
      </Card>
    )
  }

  /** Ввод нового имени в листе. */
  function RenameSheet({ initial, onSubmit, onClose }: { initial: string; onSubmit: (name: string) => Promise<void>; onClose: () => void }) {
    const [name, setName] = useState(initial)
    const { busy, error, run } = useRun()
    return (
      <Sheet title={appT("renameDevice")} onClose={onClose} testid="device-rename-sheet">
        <div className="flex flex-col gap-3 p-2">
          <ErrorLine text={error} />
          <input className={input} value={name} autoFocus onChange={(e) => setName(e.target.value)} data-testid="device-rename-input" />
          <div className="flex justify-end gap-2">
            <button className={outline} onClick={onClose}>
              {appT("cancel")}
            </button>
            <button className={primary} disabled={busy || !name.trim()} data-testid="device-rename-save" onClick={run(() => onSubmit(name.trim()))}>
              {appT("save")}
            </button>
          </div>
        </div>
      </Sheet>
    )
  }

  /** Устройства подключения: список, переименование, отзыв, код приглашения. */
  function Devices({ account, onRenamedSelf }: { account: SyncAccount; onRenamedSelf: () => Promise<void> }) {
    const t = useT(ctx)
    const [list, setList] = useState<SyncDevice[] | null>(null)
    const [invite, setInvite] = useState<{ code: string; expires: number } | null>(null)
    const [actions, setActions] = useState<SyncDevice | null>(null)
    const [renaming, setRenaming] = useState<SyncDevice | null>(null)
    const { busy, error, run, setError } = useRun()
    const reload = useCallback(() => sync.loadDevices(account.id).then(setList), [account.id])
    useEffect(() => {
      reload().catch((e) => setError(sync.describe(e)))
    }, [reload, setError])
    const revoke = async (d: SyncDevice) => {
      setActions(null)
      const ok = await ctx.ui.confirm({ title: t("sync.devices.revokeTitle", { name: d.name }), description: t("sync.devices.revokeBody"), confirmLabel: t("sync.devices.revoke"), danger: true })
      if (ok) await run(async () => {
        await ctx.sync.revoke(account.id, d.id)
        await reload()
      })()
    }
    return (
      <Card title={t("sync.devices")} testid="sync-devices">
        <ErrorLine text={error} />
        {list === null && !error && <p className="text-sm text-muted-foreground">{appT("loading")}</p>}
        {list?.map((d) => (
          <div key={d.id} className="flex items-center gap-2 py-1" data-device={d.name} data-current={d.current}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm">{d.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {d.current ? t("sync.devices.this") : d.lastSeen ? t("sync.devices.lastSeen", { time: formatTime(lang, d.lastSeen) }) : ""}
              </div>
            </div>
            <button className={ghost} aria-label={appT("actions")} data-device-menu={d.name} onClick={() => setActions(d)}>
              <EllipsisVertical className="size-5" />
            </button>
          </div>
        ))}
        {invite ? (
          <div className="mt-2 rounded-lg border bg-muted/40 px-3 py-2" data-testid="sync-invite">
            <div className="font-mono text-xl tracking-widest select-all" data-testid="sync-invite-code">
              {invite.code}
            </div>
            <p className="text-xs text-muted-foreground">{t("sync.devices.inviteHint", { url: account.url, time: formatTime(lang, invite.expires) })}</p>
          </div>
        ) : (
          <button className={`${outline} mt-2 w-full`} disabled={busy} data-testid="sync-invite-button" onClick={run(async () => setInvite(await ctx.sync.invite(account.id)))}>
            {t("sync.devices.invite")}
          </button>
        )}
        {actions && (
          <Sheet title={actions.name} onClose={() => setActions(null)} testid="device-sheet">
            <SheetItem
              icon={<Pencil className="size-5" />}
              label={appT("rename")}
              testid="rename"
              onClick={() => {
                setRenaming(actions)
                setActions(null)
              }}
            />
            {!actions.current && <SheetItem icon={<Trash2 className="size-5" />} label={t("sync.devices.revoke")} danger testid="revoke" onClick={() => void revoke(actions)} />}
          </Sheet>
        )}
        {renaming && (
          <RenameSheet
            initial={renaming.name}
            onClose={() => setRenaming(null)}
            onSubmit={async (name) => {
              await renameDevice(account.id, renaming.id, name)
              setRenaming(null)
              await reload()
              if (renaming.current) await onRenamedSelf()
            }}
          />
        )}
      </Card>
    )
  }

  /** Фоновая синхронизация (WorkManager): частота и «только по Wi-Fi». В окне на ПК фона нет: раздела тоже. */
  function BackgroundCard() {
    const [settings, setSettings] = useState<BackgroundSettings | null>(null)
    const [error, setError] = useState("")
    useEffect(() => {
      invoke<BackgroundSettings>("background_get").then(setSettings, () => setSettings(null))
    }, [])
    if (!settings) return null
    const save = async (next: BackgroundSettings) => {
      setError("")
      try {
        await invoke("background_set", { settings: next })
        setSettings(next)
      } catch (e) {
        setError(String(e))
      }
    }
    return (
      <Card title={appT("background")} testid="sync-background">
        <ErrorLine text={error} />
        <label className="flex items-center justify-between gap-3 py-1 text-sm">
          {appT("backgroundInterval")}
          <select
            className={`${input} w-auto`}
            value={settings.interval}
            data-testid="sync-background-interval"
            onChange={(e) => void save({ ...settings, interval: Number(e.target.value) })}
          >
            {BACKGROUND_INTERVALS.map((m) => (
              <option key={m} value={m}>
                {m === 0 ? appT("backgroundOff") : m < 60 ? appT("minutes", { n: m }) : appT("hours", { n: m / 60 })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-3 py-1 text-sm">
          <input
            type="checkbox"
            className="size-5 accent-primary"
            checked={settings.wifiOnly}
            disabled={settings.interval === 0}
            data-testid="sync-background-wifi"
            onChange={(e) => void save({ ...settings, wifiOnly: e.target.checked })}
          />
          {appT("backgroundWifi")}
        </label>
        <p className="pt-1 text-xs text-muted-foreground">{appT("backgroundHint")}</p>
      </Card>
    )
  }

  /** Окно «Синхронизация». */
  function SyncScreen({ onBack, onConflict }: { onBack: () => void; onConflict: (path: string) => void }) {
    useObservable(sync)
    const [accounts, setAccounts] = useState<SyncAccount[] | null>(null)
    const reload = useCallback(async () => {
      setAccounts(await ctx.sync.accounts())
      await sync.load()
    }, [])
    useEffect(() => {
      ctx.sync.accounts().then(setAccounts, () => setAccounts([]))
      void sync.load()
    }, [])
    const status = sync.statusOf(root)
    const account = accounts?.find((a) => a.id === status?.account) ?? accounts?.[0] ?? null
    return (
      <>
        <Header title={appT("sync")} onBack={onBack} />
        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="sync-screen">
          <div className="flex flex-col gap-4">
            {accounts === null && <p className="text-sm text-muted-foreground">{appT("loading")}</p>}
            {accounts !== null && !account && <ConnectForm onDone={reload} />}
            {account && (
              <div className="text-sm text-muted-foreground" data-testid="sync-account">
                {appT("connected", { url: account.url, device: account.deviceName })}
              </div>
            )}
            {account && !status && <BindForm account={account} onDone={reload} />}
            {status && <StatusCard status={status} />}
            {status && <ConflictList status={status} onOpen={onConflict} />}
          </div>
        </div>
      </>
    )
  }

  // ---------- конфликт: пошаговое слияние ----------

  /** Шаг слияния: вступление, блок с номером или итог. */
  type Phase = "intro" | number | "review"

  function ConflictScreen({ path, onBack }: { path: string; onBack: () => void }) {
    const t = useT(ctx)
    useObservable(sync)
    const file = useMemo(() => ({ root, path }), [path])
    const [phase, setPhase] = useState<Phase>("intro")
    const [choices, setChoices] = useState<Choice[]>([])
    const [busy, setBusy] = useState(false)
    useEffect(() => {
      void sync.startMerge(file)
      return () => sync.cancelMerge()
    }, [file])
    const merge = sync.merge && sync.merge.file.path === path ? sync.merge : null
    const segments = useMemo<Segment[] | null>(() => (merge ? diffSegments(merge.local, merge.remote) : null), [merge])
    const blocks = segments ? changes(segments) : []
    const conflict = sync.conflictOf(file)
    const status = sync.statusOf(root)
    // Шаг назад внутри слияния: системная «Назад» сначала возвращает к предыдущему блоку.
    const stepLayer = useRef<(() => void) | null>(null)
    useEffect(() => {
      if (phase === "intro") return
      const off = backLayers.push(() => setPhase((p) => (p === "review" ? (blocks.length ? blocks.length - 1 : "intro") : p === 0 ? "intro" : typeof p === "number" ? p - 1 : p)))
      stepLayer.current = off
      return off
    }, [phase, blocks.length])
    /** Уйти с экрана: слой шага снять сразу, иначе «Назад» вернёт к блоку, а не уведёт. */
    const leave = () => {
      stepLayer.current?.()
      onBack()
    }

    const finish = async (op: () => Promise<void>) => {
      setBusy(true)
      try {
        await op()
        // SyncModel сам сообщает об ошибке; конфликт решён, если его больше нет.
        if (!sync.conflictOf(file)) leave()
      } finally {
        setBusy(false)
      }
    }
    const choose = (c: Choice) => {
      if (typeof phase !== "number") return
      const next = [...choices]
      next[phase] = c
      setChoices(next)
      setPhase(phase + 1 < blocks.length ? phase + 1 : "review")
    }

    let body: ReactNode
    if (!segments) body = <p className="text-sm text-muted-foreground">{appT("loading")}</p>
    else if (phase === "intro") {
      body = (
        <div className="flex flex-col gap-3" data-testid="merge-intro">
          {conflict && status && (
            <p className="text-sm">
              <strong>{t("sync.conflict.title")}</strong> {t("sync.conflict.body", { device: sync.deviceLabel(status.account, conflict.device), time: formatTime(lang, conflict.time) })}
            </p>
          )}
          <p className="text-sm text-muted-foreground" data-testid="merge-count" data-count={blocks.length}>
            {blocks.length ? appT("mergeIntro", { count: blocks.length }) : appT("mergeNoDiff")}
          </p>
          {blocks.length > 0 && (
            <button className={primary} disabled={busy} data-testid="merge-start" onClick={() => setPhase(0)}>
              {appT("mergeStart")}
            </button>
          )}
          {!blocks.length && (
            <button className={primary} disabled={busy} data-testid="merge-save" onClick={() => void finish(() => sync.saveMerge(merge!.local))}>
              {t("sync.merge.save")}
            </button>
          )}
          <button className={outline} disabled={busy} data-testid="merge-keep-local" onClick={() => void finish(() => sync.resolve(file, "local"))}>
            {t("sync.conflict.keepLocal")}
          </button>
          <button className={outline} disabled={busy} data-testid="merge-take-remote" onClick={() => void finish(() => sync.resolve(file, "remote"))}>
            {t("sync.conflict.takeRemote")}
          </button>
        </div>
      )
    } else if (typeof phase === "number") {
      const block = blocks[phase]
      const ctxLines = contextOf(segments, phase)
      const option = (c: Choice, text: string) => (
        <button className={`${choices[phase] === c ? primary : outline} flex-1`} aria-pressed={choices[phase] === c} data-choice={c} onClick={() => choose(c)}>
          {choices[phase] === c && <Check className="size-4" />}
          {text}
        </button>
      )
      body = (
        <div className="flex flex-col gap-3" data-testid="merge-step" data-step={phase}>
          <div className="text-sm font-medium" data-testid="merge-progress">
            {appT("mergeStep", { n: phase + 1, total: blocks.length })}
          </div>
          {ctxLines.before.length > 0 && <Lines lines={ctxLines.before} className="text-muted-foreground" />}
          <div>
            <div className="pb-1 text-xs font-medium text-muted-foreground">{appT("mergeMine")}</div>
            {block.local.length ? <Lines lines={block.local} className="bg-diff-added-bg" testid="merge-local" /> : <p className="px-2 text-sm text-muted-foreground italic">{appT("mergeEmpty")}</p>}
          </div>
          <div>
            <div className="pb-1 text-xs font-medium text-muted-foreground">{appT("mergeServer")}</div>
            {block.remote.length ? <Lines lines={block.remote} className="bg-diff-incoming-bg" testid="merge-remote" /> : <p className="px-2 text-sm text-muted-foreground italic">{appT("mergeEmpty")}</p>}
          </div>
          {ctxLines.after.length > 0 && <Lines lines={ctxLines.after} className="text-muted-foreground" />}
          <div className="flex gap-2">
            {option("local", appT("mergeMine"))}
            {option("remote", appT("mergeServer"))}
            {option("both", appT("mergeBoth"))}
          </div>
          <button className={ghost} data-testid="merge-prev" onClick={() => setPhase(phase === 0 ? "intro" : phase - 1)}>
            {appT("mergePrev")}
          </button>
        </div>
      )
    } else {
      let k = 0
      body = (
        <div className="flex flex-col gap-3" data-testid="merge-review">
          <div className="text-sm font-medium">{appT("mergeReview")}</div>
          <p className="text-xs text-muted-foreground">{appT("mergeReviewHint")}</p>
          <pre className="rounded-md border px-2 py-1 font-mono text-[13px] leading-5 whitespace-pre-wrap break-words" data-testid="merge-result">
            {segments.map((s, i) => {
              if (s.kind === "same") return s.lines.map((l, j) => <div key={`${i}-${j}`}>{shown(l)}</div>)
              const c = choices[k++] ?? "local"
              const lines = c === "local" ? s.local : c === "remote" ? s.remote : [...s.local, ...s.remote]
              return (
                <div key={i} className="-mx-2 border-l-2 border-primary bg-highlight/15 px-2" data-merged={c}>
                  {lines.map((l, j) => (
                    <div key={j}>{shown(l)}</div>
                  ))}
                </div>
              )
            })}
          </pre>
          <button className={primary} disabled={busy} data-testid="merge-save" onClick={() => void finish(() => sync.saveMerge(mergeText(segments, choices)))}>
            {t("sync.merge.save")}
          </button>
          <button className={outline} disabled={busy} data-testid="merge-change" onClick={() => setPhase(0)}>
            {appT("mergeChange")}
          </button>
        </div>
      )
    }
    return (
      <>
        <Header title={label(path)} onBack={leave} />
        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="conflict-screen">
          {body}
        </div>
      </>
    )
  }

  // ---------- история версий ----------

  function HistoryScreen({ path, onBack }: { path: string; onBack: () => void }) {
    const t = useT(ctx)
    useObservable(sync)
    const file = useMemo(() => ({ root, path }), [path])
    useEffect(() => {
      void sync.openHistory(file)
      return () => sync.closeHistory()
    }, [file])
    const h = sync.history?.file === file ? sync.history : null
    // Открытая версия: своё состояние экрана (у SyncModel нет «снять выбор»).
    const [openSeq, setOpenSeq] = useState<number | null>(null)
    const selected = h?.selected && h.selected.seq === openSeq ? h.selected : null
    const status = sync.statusOf(root)
    const device = (v: SyncVersion) => (status ? sync.deviceLabel(status.account, v.device) : v.device.slice(0, 8))
    // Открытая версия закрывается системной «Назад» раньше экрана.
    const close = useCallback(() => setOpenSeq(null), [])
    const versionLayer = useRef<(() => void) | null>(null)
    useEffect(() => {
      if (openSeq === null) return
      const off = backLayers.push(close)
      versionLayer.current = off
      return off
    }, [openSeq, close])
    const restore = async () => {
      if (!selected) return
      const ok = await ctx.ui.confirm({ title: appT("historyRestoreTitle", { time: formatTime(lang, selected.time) }), description: appT("historyRestoreBody"), confirmLabel: t("sync.history.restore") })
      if (!ok) return
      await sync.restore()
      if (!sync.history) {
        // Слой открытой версии снять сразу: иначе «Назад» закроет версию, а не экран.
        versionLayer.current?.()
        onBack()
      }
    }
    return (
      <>
        <Header title={t("sync.history.title", { name: label(path) })} onBack={selected ? close : onBack} />
        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="history-screen">
          {h?.error && <div className="pb-2 text-sm text-destructive">{h.error}</div>}
          {!h?.versions && <p className="text-sm text-muted-foreground">{appT("loading")}</p>}
          {h?.versions?.length === 0 && !h.error && <p className="text-sm text-muted-foreground">{t("sync.history.empty")}</p>}
          {!selected &&
            h?.versions?.map((v) => (
              <button
                key={v.seq}
                className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-2 text-left active:bg-accent"
                data-version={v.seq}
                onClick={() => {
                  setOpenSeq(v.seq)
                  void sync.selectVersion(v, true)
                }}
              >
                <span className="text-sm">{formatTime(lang, v.time)}</span>
                <span className="w-full truncate text-xs text-muted-foreground">
                  {device(v)}
                  {v.blob ? ` · ${formatSize(lang, v.size)}` : ""}
                  {v.head ? ` · ${t("sync.history.current")}` : ""}
                  {v.conflict ? ` · ${t("sync.history.conflict")}` : ""}
                  {!v.blob ? ` · ${t("sync.history.deleted")}` : ""}
                </span>
              </button>
            ))}
          {selected && (
            <div className="flex flex-col gap-3" data-testid="history-version" data-seq={selected.seq}>
              <div className="text-sm text-muted-foreground">
                {formatTime(lang, selected.time)} · {device(selected)}
              </div>
              {selected.blob && h?.preview === null && <p className="text-sm text-muted-foreground">{appT("loading")}</p>}
              {h?.preview !== null && h?.preview !== undefined && <Lines lines={h.preview.match(/[^\n]*\n|[^\n]+$/g) ?? []} className="border" testid="history-preview" />}
              <button className={primary} disabled={!selected.blob || selected.head || h?.preview == null} data-testid="history-restore" onClick={() => void restore()}>
                {t("sync.history.restore")}
              </button>
            </div>
          )}
        </div>
      </>
    )
  }

  // ---------- общие настройки (вкладка «Настройки», settings.tsx) ----------

  /**
   * Подключение к серверу (общее для всех разделов): адрес и это устройство, «Отключиться от
   * сервера»; без подключения: форма кода приглашения. `onChange`: подключились или отключились.
   */
  function ServerCard({ account, onChange }: { account: SyncAccount | null; onChange: () => Promise<void> }) {
    const t = useT(ctx)
    const disconnect = async (a: SyncAccount) => {
      const ok = await ctx.ui.confirm({ title: t("sync.disconnect.title", { url: a.url }), description: t("sync.disconnect.body"), confirmLabel: t("sync.disconnect"), danger: true })
      if (!ok) return
      try {
        await ctx.sync.disconnect(a.id)
        sync.forget(root)
        await onChange()
      } catch (e) {
        sync.toastError("sync.failed", e)
      }
    }
    if (!account) return <ConnectForm onDone={onChange} />
    return (
      <div className="flex flex-col rounded-lg border text-sm" data-testid="settings-server">
        <div className="flex justify-between gap-3 px-3 py-2">
          <span className="text-muted-foreground">{appT("settings.address")}</span>
          <span className="min-w-0 truncate" data-testid="settings-server-url">
            {account.url}
          </span>
        </div>
        <div className="flex justify-between gap-3 border-t px-3 py-2">
          <span className="text-muted-foreground">{appT("settings.thisDevice")}</span>
          <span className="min-w-0 truncate">{account.deviceName}</span>
        </div>
        <button className={`${ghost} justify-start rounded-none border-t text-destructive`} data-testid="sync-disconnect" onClick={() => void disconnect(account)}>
          {appT("disconnect")}
        </button>
      </div>
    )
  }

  /** Экран «Устройства» (общий): устройства сервера, переименование, отзыв, приглашение. */
  function DevicesScreen({ account, onBack, onRenamedSelf }: { account: SyncAccount; onBack: () => void; onRenamedSelf: () => Promise<void> }) {
    const t = useT(ctx)
    return (
      <>
        <Header title={t("sync.devices")} onBack={onBack} />
        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="settings-devices">
          <Devices account={account} onRenamedSelf={onRenamedSelf} />
        </div>
      </>
    )
  }

  /** Экран «Фоновая синхронизация» (общий: заметки и канал агентов). */
  function BackgroundScreen({ onBack }: { onBack: () => void }) {
    return (
      <>
        <Header title={appT("background")} onBack={onBack} />
        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="settings-background">
          <BackgroundCard />
        </div>
      </>
    )
  }

  return { SyncScreen, ConflictScreen, HistoryScreen, ServerCard, DevicesScreen, BackgroundScreen }
}
