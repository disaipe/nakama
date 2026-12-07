/** Меню файла агента в правой панели («Файлы агента»): общее у плагина hermes и «Агентов». */
import type { MenuItem } from "@nakama/plugin-api"
import { CopyIcon, ExternalLinkIcon, FolderOpenIcon, MessageSquareIcon } from "lucide-react"

import { mediaFolder } from "./media.ts"

export interface AgentFileOps {
  open: () => void
  /** Прокрутить ленту к сообщению с файлом. */
  reveal: () => void
  /** Папка файла в файловом менеджере; нет: агент на другой машине. */
  openFolder?: (folder: string) => void
  copyPath: () => void
}

/** Открыть, показать в чате, папка файла, путь. */
export function agentFileMenu(t: (key: string) => string, path: string, ops: AgentFileOps): MenuItem[] {
  return [
    { label: t("files.open"), icon: ExternalLinkIcon, onSelect: ops.open },
    { label: t("files.showInChat"), icon: MessageSquareIcon, onSelect: ops.reveal },
    { type: "separator" },
    ...(ops.openFolder ? [{ label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => ops.openFolder!(mediaFolder(path)) }] : []),
    { label: t("project.copyPath"), icon: CopyIcon, onSelect: ops.copyPath },
  ]
}
