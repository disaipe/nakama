/**
 * `ctx.companion`: канал компаньона плагина (docs/plans/agent-companion.md). Папку и привязку
 * к шифрованному хранилищу держит ядро (`crates/sync-client/src/companion.rs`); включение
 * канала подтверждает пользователь в диалоге ядра.
 */
import { listen } from "@tauri-apps/api/event"
import { SyncError, type CompanionLiveEvent, type CompanionStatus, type ConfirmOptions, type Dispose, type PluginCompanion, type SyncAccount, type SyncErrorCode, type SyncStatus, type SyncVault } from "@nakama/plugin-api"

import i18n from "@/i18n"

import { detail } from "./agents-host"

/** Состояние из Rust, с лишними для плагина полями. */
type RawStatus = SyncStatus & { plugin: string; binding?: string }

const toStatus = ({ plugin: _plugin, binding: _binding, ...s }: RawStatus): CompanionStatus => s

/** Владелец привязки канала в событиях `sync://status`. */
export const companionKey = (pluginId: string) => `companion:${pluginId}`

interface Deps {
  id: string
  name: string
  track: (dispose: () => void) => Dispose
  guard: <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => void
  confirm: (pluginId: string, options: ConfirmOptions) => Promise<boolean>
  /** Вызов команды синхронизации: ошибки уже `SyncError`. */
  call: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>
  /** Подписка на `sync://status` по владельцу привязки. */
  subscribe: (key: string, listener: (status: RawStatus) => void) => () => void
}

export function createCompanion({ id, name, track, guard, confirm, call, subscribe }: Deps): PluginCompanion {
  const plugin = id

  const approve = async (options: { account: string; vault?: string; name?: string }) => {
    const accounts = await call<SyncAccount[]>("sync_accounts", {})
    const account = accounts.find((a) => a.id === options.account)
    let vaultName = options.name ?? ""
    if (options.vault) {
      const vaults = await call<SyncVault[]>("sync_remote_vaults", { account: options.account })
      vaultName = vaults.find((v) => v.id === options.vault)?.name ?? options.vault
    }
    return confirm(id, {
      title: i18n.t("companion.enableTitle"),
      description: i18n.t("companion.enableIntro", { plugin: name }),
      details: [
        detail("server", account?.url ?? options.account, true),
        detail("vault", options.vault ? vaultName : i18n.t("companion.newVault", { name: vaultName })),
      ],
      note: i18n.t("companion.enableNote"),
      confirmLabel: i18n.t("companion.enable"),
    })
  }

  return {
    status: async () => {
      const s = await call<RawStatus | null>("companion_status", { plugin })
      return s ? toStatus(s) : null
    },
    enable: async ({ account, vault, name: vaultName, passphrase, host }) => {
      if (!(await approve({ account, vault, name: vaultName }))) return false
      await call("companion_enable", { plugin, args: { account, vault, name: vaultName, passphrase, host: !!host } })
      return true
    },
    disable: () => call("companion_disable", { plugin }),
    read: async <T>(path: string) => {
      const text = await call<string | null>("companion_read", { plugin, path })
      return text == null ? null : (JSON.parse(text) as T)
    },
    write: (path, value) => call<boolean>("companion_write", { plugin, path, text: JSON.stringify(value) }),
    remove: (path) => call<boolean>("companion_remove", { plugin, path }),
    list: (dir = "") => call<string[]>("companion_list", { plugin, dir }),
    syncNow: () => call("companion_sync", { plugin }),
    onStatus: (listener) => {
      const fn = guard((s: RawStatus) => listener(toStatus(s)))
      return track(subscribe(companionKey(id), fn))
    },
    live: {
      supported: () => call<boolean>("companion_live_supported", { plugin }),
      send: (value) => call<number>("companion_live_send", { plugin, text: JSON.stringify(value) }),
      listen: (listener) => track(listenLive(plugin, guard(listener), call)),
    },
  }
}

// ---------- живой канал ----------

type RawLive =
  | { kind: "ready" | "presence"; others: string[] }
  | { kind: "message"; device: string; time: number; text: string }
  | { kind: "resync" }
  | { kind: "closed"; error: { code?: string; message?: string } | null }

/** Слушатели по плагину: поток в Rust открыт, пока есть хоть один. */
const liveListeners = new Map<string, Set<(e: CompanionLiveEvent) => void>>()
let liveSubscribed: Promise<unknown> | null = null

function toLive(raw: RawLive): CompanionLiveEvent | null {
  switch (raw.kind) {
    case "message":
      try {
        return { kind: "message", device: raw.device, time: raw.time, value: JSON.parse(raw.text) as unknown }
      } catch {
        return null
      }
    case "closed":
      return { kind: "closed", error: raw.error ? new SyncError((raw.error.code ?? "io") as SyncErrorCode, raw.error.message ?? String(raw.error.code)) : null }
    default:
      return raw
  }
}

function listenLive(plugin: string, listener: (e: CompanionLiveEvent) => void, call: Deps["call"]): () => void {
  liveSubscribed ??= listen<{ plugin: string; event: RawLive }>("companion://live", ({ payload }) => {
    const set = liveListeners.get(payload.plugin)
    const ev = set?.size ? toLive(payload.event) : null
    if (ev) for (const fn of set!) fn(ev)
  })
  let set = liveListeners.get(plugin)
  if (!set) liveListeners.set(plugin, (set = new Set()))
  set.add(listener)
  if (set.size === 1) void liveSubscribed.then(() => call("companion_live_listen", { plugin, on: true })).catch(() => {})
  return () => {
    if (!set.delete(listener) || set.size) return
    void call("companion_live_listen", { plugin, on: false }).catch(() => {})
  }
}
