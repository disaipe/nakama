// Команды ядра: те же, что у десктопа (крейты nakama-files и sync-client).
import { invoke } from "@tauri-apps/api/core"

/** Плагин, от имени которого работает библиотека (корень и права как у десктопа). */
export const PLUGIN = "markdown-library"

export interface Node {
  name: string
  path: string
  kind: "dir" | "file"
  children?: Node[]
}
export interface TextFile {
  content: string
  version: string
}
export interface CoreError {
  code: string
  message: string
}
export interface Account {
  id: string
  url: string
  deviceId: string
  deviceName: string
}
export interface Vault {
  id: string
  name: string
  encryption: unknown | null
}
export interface Status {
  binding: string
  root: string
  account: string
  vaultName: string
  encrypted: boolean
  state: "idle" | "syncing" | "offline" | "error" | "locked" | "paused"
  lastSync: number | null
  error: string | null
  conflicts: number
}

export const errText = (e: unknown) =>
  typeof e === "object" && e && "message" in e ? String((e as CoreError).message) : String(e)
export const errCode = (e: unknown) => (typeof e === "object" && e && "code" in e ? (e as CoreError).code : "")

export async function libraryRoot(): Promise<string> {
  const roots = await invoke<{ path: string }[]>("files_roots", { plugin: PLUGIN })
  return roots[0]!.path
}

export const files = (root: string) => ({
  tree: () => invoke<Node[]>("files_tree", { plugin: PLUGIN, root, extensions: ["md"], keepEmptyDirs: true }),
  read: (path: string) => invoke<TextFile>("files_read_text", { plugin: PLUGIN, root, path }),
  write: (path: string, content: string, expectedVersion: string | null) =>
    invoke<{ version: string }>("files_write_text", { plugin: PLUGIN, root, path, content, expectedVersion }),
  create: (dir: string, name: string, content: string) =>
    invoke<{ path: string }>("files_create_file", { plugin: PLUGIN, root, dir, name, content }),
  trash: (path: string) => invoke<void>("files_trash", { plugin: PLUGIN, root, path }),
})

export const sync = {
  deviceName: () => invoke<string>("sync_device_name"),
  accounts: () => invoke<Account[]>("sync_accounts"),
  connect: (url: string, code: string, deviceName: string) => invoke<Account>("sync_connect", { url, code, deviceName }),
  disconnect: (account: string) => invoke<void>("sync_disconnect", { account }),
  vaults: (account: string) => invoke<Vault[]>("sync_remote_vaults", { account }),
  bind: (args: { root: string; account: string; vault?: string; name?: string; encrypted?: boolean; passphrase?: string | null }) =>
    invoke<Status>("sync_bind", { args: { plugin: PLUGIN, ...args } }),
  unbind: (root: string) => invoke<void>("sync_unbind", { plugin: PLUGIN, root }),
  status: () => invoke<Status[]>("sync_status", { plugin: PLUGIN }),
  now: (root: string) => invoke<void>("sync_now", { plugin: PLUGIN, root }),
  pause: (root: string, paused: boolean) => invoke<void>("sync_pause", { plugin: PLUGIN, root, paused }),
}
