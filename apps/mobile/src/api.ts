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
