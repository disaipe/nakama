/** Вкладка файла с хоста удалённого подключения (`remote-file-page.tsx`): id страницы и ресурс. */

export const REMOTE_FILE_PAGE = "remote-file"

/** Что открыто во вкладке: сессия (её подключение читает файл), путь и строки. */
export interface RemoteFileRef {
  key: string
  path: string
  line?: number
  endLine?: number
}

export const remoteFileResource = (ref: RemoteFileRef) => JSON.stringify(ref)

export function parseRef(resource: string | null): RemoteFileRef | null {
  try {
    const r = JSON.parse(resource ?? "") as Partial<RemoteFileRef>
    return typeof r.key === "string" && typeof r.path === "string" ? { key: r.key, path: r.path, line: r.line, endLine: r.endLine } : null
  } catch {
    return null
  }
}
