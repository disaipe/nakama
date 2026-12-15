// Пути в ответах агента ссылками на телефоне: `MediaHost` для `Markdown` и слой листа и просмотра
// файла (files.tsx). Путь вне папки сессии ПК не отдаст: у такого в листе только «Копировать путь».
import { useMemo, useState, type ReactNode } from "react"
import { AgentError, type PluginContext } from "@nakama/plugin-api"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import type { MediaHost } from "@nakama/agent-chat/media-card.tsx"
import { resolveSessionPath, type PathRef } from "@nakama/agent-chat/path-links.ts"
import { PathLayer } from "./files"
import type { PhoneLink } from "./link"

/** Файлы ПК телефон сам не читает: всё через команду `file`. */
const NO_FILES: AgentFiles = {
  key: "phone",
  remote: true,
  readImage: () => Promise.reject(new AgentError("unsupported", "phone")),
  readPreview: () => Promise.reject(new AgentError("unsupported", "phone")),
  readText: () => Promise.reject(new AgentError("unsupported", "phone")),
  openExternal: () => Promise.reject(new AgentError("unsupported", "phone")),
}

export function usePathLinks({ ctx, link, session, cwd, online }: { ctx: PluginContext; link: PhoneLink; session: string; cwd: string | null; online: boolean }): { host: MediaHost; layer: ReactNode } {
  const [picked, setPicked] = useState<PathRef | null>(null)
  const [viewing, setViewing] = useState<PathRef | null>(null)
  const host = useMemo<MediaHost>(
    () => ({
      files: NO_FILES,
      resolvePath: async (path) => resolveSessionPath(path, cwd),
      viewPath: (ref) => setPicked(ref),
    }),
    [cwd],
  )
  const layer = <PathLayer ctx={ctx} link={link} session={session} cwd={cwd} online={online} picked={picked} viewing={viewing} setPicked={setPicked} setViewing={setViewing} />
  return { host, layer }
}
