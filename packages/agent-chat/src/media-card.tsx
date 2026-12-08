import { useState, type MouseEvent, type ReactNode } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, ExternalLinkIcon, EyeIcon, FileCodeIcon, FileIcon, FileTextIcon, FolderOpenIcon } from "lucide-react"

import { copyText } from "./clipboard.ts"
import type { CommitHost } from "./commit-links.ts"
import { TipBody } from "./tip-body.tsx"
import { errorCode, type AgentFiles } from "./files.ts"
import { mediaActions, mediaFolder, mediaKind, mediaName, type MediaAction } from "./media.ts"
import { MessageImage } from "./message-image.tsx"
import { viewKind, type PathRef } from "./path-links.ts"
import { Tip } from "@nakama/plugin-api/ui"

/** Файл агента (`MEDIA:`): где он доступен и как открыть его папку. */
export interface MediaHost {
  /** Чтение файлов агента ядром. */
  files: AgentFiles
  /** Папка в файловом менеджере; у удалённого подключения нет. */
  openFolder?: (path: string) => void
  /** Файл агента по абсолютному пути: рядом с чатом, двоичный программой (как «Файлы агента» панели). */
  openMedia?: (path: string) => void
  /** Путь из текста ответа → абсолютный (от папки сессии); без него пути остаются кодом. */
  resolvePath?: (path: string) => Promise<string | null>
  /** Показать путь из текста ответа (просмотр, картинка, программа). */
  viewPath?: (ref: PathRef) => void
  /** Файл программой по умолчанию; у удалённого подключения нет. */
  openFile?: (path: string) => void
  /**
   * Команда из блока кода в терминал (плагин «Терминал»): в строку ввода, `run`: и Enter, `choose`:
   * спросить, в какой сеанс. Нет: удалённое подключение (команда для другой машины) или терминал выключен.
   */
  toTerminal?: (command: string, options: { run: boolean; choose: boolean }) => void
  /** Хеши коммитов ссылками на плагин Git (коммит в его репозиториях); нет: хеши остаются текстом. */
  commits?: CommitHost
}

/**
 * Путь в тексте ответа (`` `docs/a.md` ``, `[план](docs/plan.md)`): ссылка со значком файла.
 * Щелчок: просмотр (`viewPath`), правый щелчок: меню («Просмотр», «Открыть программой»,
 * «Открыть папку файла», «Копировать путь») с путём, который ядро отсчитало от папки сессии.
 */
export function PathLink({ ctx, host, pathRef, children }: { ctx: PluginContext; host: MediaHost; pathRef: PathRef; children: ReactNode }) {
  const menu = async (e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    // После `await` у события нет `currentTarget`: место меню запомнить сразу.
    const at = { clientX: e.clientX, clientY: e.clientY, currentTarget: e.currentTarget }
    const full = await host.resolvePath!(pathRef.path)
    if (!full) return
    const t = ctx.i18n.t
    ctx.ui.contextMenu(at, [
      ...(host.viewPath ? [{ label: t("path.view"), icon: EyeIcon, onSelect: () => host.viewPath!(pathRef) }] : []),
      ...(host.openFile ? [{ label: t("path.openExternal"), icon: ExternalLinkIcon, onSelect: () => host.openFile!(full) }] : []),
      ...mediaMenu(ctx, host, full),
    ])
  }
  return (
    <Tip content={<TipBody
          ctx={ctx}
          title={pathRef.path}
          actions={[
            { how: "click", text: ctx.i18n.t("path.click") },
            { how: "rightClick", text: ctx.i18n.t("rightClick.more") },
          ]}
        />}>
      <button
        type="button"
        data-hermes-path={pathRef.path}
        data-hermes-path-line={pathRef.line}
        onClick={(e) => {
          e.stopPropagation()
          if (host.viewPath) host.viewPath(pathRef)
          else void menu(e)
        }}
        onContextMenu={(e) => void menu(e)}
        className="inline-flex max-w-full items-baseline gap-1 align-baseline text-left underline decoration-dotted underline-offset-[3px] hover:decoration-solid"
      >
        <FileIcon className="size-3 shrink-0 self-center opacity-70" />
        <span className="min-w-0 break-all">{children}</span>
      </button>
    </Tip>
  )
}

function mediaMenu(ctx: PluginContext, host: MediaHost, path: string): MenuItem[] {
  const t = ctx.i18n.t
  return [
    ...(host.openFolder ? [{ label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => host.openFolder!(mediaFolder(path)) }] : []),
    { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, path, "pathCopied") },
  ]
}

/**
 * Карточка файла: имя и папка. Щелчок: файл рядом с чатом (markdown, текст, код, HTML-превью;
 * `openMedia`, как «Файлы агента» в панели), двоичный (pdf, docx) программой по умолчанию.
 * Правый щелчок: меню («Просмотр», «Открыть программой», «Открыть папку файла», «Копировать путь»).
 */
export function MediaFile({ ctx, host, path, inline = false }: { ctx: PluginContext; host: MediaHost; path: string; inline?: boolean }) {
  const t = useT(ctx)
  const html = mediaKind(path) === "html"
  const external = viewKind(path) === "external"
  const open = host.openMedia ?? (host.viewPath ? (p: string) => host.viewPath!({ path: p }) : null)
  const plan = mediaActions(external, !!host.openFile)
  const run: Record<MediaAction, (() => void) | null> = {
    view: open && (() => open(path)),
    openExternal: host.openFile ? () => host.openFile!(path) : null,
    openFolder: host.openFolder ? () => host.openFolder!(mediaFolder(path)) : null,
    copyPath: () => void copyText(ctx, path, "pathCopied"),
  }
  const item: Record<MediaAction, Omit<MenuItem, "onSelect">> = {
    view: { label: t("path.view"), icon: EyeIcon },
    openExternal: { label: t("path.openExternal"), icon: ExternalLinkIcon },
    openFolder: { label: t("media.openFolder"), icon: FolderOpenIcon },
    copyPath: { label: t("project.copyPath"), icon: CopyIcon },
  }
  const click = plan.click && run[plan.click]
  const menu = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
    // Иначе правый щелчок дойдёт до сообщения, и его меню («Копировать как Markdown») заменит это.
    e.stopPropagation()
    const r = e.currentTarget.getBoundingClientRect()
    const items = plan.menu.flatMap((a): MenuItem[] => {
      const onSelect = run[a]
      return onSelect ? [{ ...item[a], onSelect } as MenuItem] : []
    })
    ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.left, clientY: r.bottom, currentTarget: e.currentTarget }, items)
  }
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if (!click) return menu(e)
    e.stopPropagation()
    click()
  }
  const hint = !click ? "media.hint" : plan.click === "openExternal" ? "media.externalHint" : html ? "media.htmlHint" : "media.viewHint"
  // Что за файл (путь) и что с ним сделать: щелчок, а с меню и правый щелчок.
  const tip = (
    <TipBody
      ctx={ctx}
      title={path}
      // Без своего действия щелчок открывает меню: строка «Ещё» не нужна.
      actions={[{ how: "click", text: t(hint) }, ...(click && plan.menu.length ? [{ how: "rightClick" as const, text: t("rightClick.more") }] : [])]}
    />
  )
  const Icon = html ? FileCodeIcon : /\.(md|markdown|txt)$/i.test(path) ? FileTextIcon : FileIcon
  if (inline) {
    return (
      <Tip content={tip}>
        <button
          type="button"
          data-hermes-media={path}
          data-hermes-media-kind={html ? "html" : undefined}
          onClick={onClick}
          onContextMenu={menu}
          className="inline-flex max-w-full items-baseline gap-1 align-baseline text-primary underline underline-offset-2"
        >
          <Icon className="size-3.5 shrink-0 self-center" />
          <span className="truncate">{mediaName(path)}</span>
        </button>
      </Tip>
    )
  }
  return (
    <Tip content={tip}>
      <button
        type="button"
        data-hermes-media={path}
        data-hermes-media-kind={html ? "html" : undefined}
        onClick={onClick}
        onContextMenu={menu}
        className="my-1.5 flex w-full max-w-md min-w-0 items-center gap-2.5 rounded-md border bg-background/40 px-3 py-2 text-left hover:bg-muted/60"
      >
        <Icon className="size-5 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-medium">{mediaName(path)}</span>
          <span className="truncate text-xs text-muted-foreground">{mediaFolder(path)}</span>
        </span>
      </button>
    </Tip>
  )
}

/**
 * Файл агента строкой ответа (`MEDIA:`): картинка картинкой, остальное карточкой; HTML тоже
 * карточкой с превью рядом с чатом, как в Hermes desktop. Живой виджет в ленте: `::preview`.
 */
export function MediaCard({ ctx, host, path }: { ctx: PluginContext; host: MediaHost; path: string }) {
  const [failed, setFailed] = useState(false)
  if (mediaKind(path) === "image" && !failed) {
    return (
      <div className="my-1.5" data-hermes-media-image={path}>
        <MessageImage ctx={ctx} src={path} files={host.files} onError={(e) => errorCode(e) !== "not_found" && setFailed(true)} />
      </div>
    )
  }
  return <MediaFile ctx={ctx} host={host} path={path} />
}
