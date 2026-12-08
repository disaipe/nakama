import { useEffect, useState, type MouseEvent, type ReactNode } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { Tip } from "@nakama/plugin-api/ui"
import { CopyIcon, GitCommitHorizontalIcon, PanelRightIcon, SquareArrowOutUpRightIcon } from "lucide-react"

import { copyText } from "./clipboard.ts"
import type { CommitHost, CommitLink } from "./commit-links.ts"
import { TipBody } from "./tip-body.tsx"

/**
 * Хеш коммита в ответе агента. Пока плагин Git не нашёл коммит (или не нашёл вовсе): как есть.
 * Найден: ссылка; щелчок: репозиторий в Git рядом с чатом, Ctrl+щелчок: в пространстве Git,
 * правый щелчок: меню с копированием хеша.
 */
export function CommitRef({ ctx, host, hash, children }: { ctx: PluginContext; host: CommitHost; hash: string; children: ReactNode }) {
  const t = useT(ctx)
  const [found, setFound] = useState<CommitLink | null>(null)
  const link = found?.oid.startsWith(hash) ? found : host.known(hash)
  useEffect(() => {
    if (link) return
    let live = true
    host.find(hash).then(
      (c) => live && setFound(c),
      () => {},
    )
    return () => {
      live = false
    }
  }, [host, hash, link])
  if (!link) return <>{children}</>
  const show = (e: MouseEvent, space: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    host.show(link, { space })
  }
  return (
    <Tip
      content={
        <TipBody
          ctx={ctx}
          title={
            <>
              <span className="font-mono">{link.oid.slice(0, 7)}</span> {link.summary}
            </>
          }
          actions={[
            { how: "click", text: t("commit.click") },
            { how: "ctrlClick", text: t("commit.ctrlClick") },
            { how: "rightClick", text: t("rightClick.more") },
          ]}
        />
      }
    >
      <button
        type="button"
        data-commit-link={link.oid}
        onClick={(e) => show(e, e.ctrlKey || e.metaKey)}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          ctx.ui.contextMenu(e, [
            { label: t("commit.showSide"), icon: PanelRightIcon, onSelect: () => host.show(link, { space: false }) },
            { label: t("commit.showSpace"), icon: SquareArrowOutUpRightIcon, onSelect: () => host.show(link, { space: true }) },
            { type: "separator" },
            { label: t("commit.copy"), icon: CopyIcon, onSelect: () => void copyText(ctx, link.oid, "commit.copied") },
          ])
        }}
        className="inline-flex max-w-full items-baseline gap-1 align-baseline text-left underline decoration-dotted underline-offset-[3px] hover:decoration-solid"
      >
        <GitCommitHorizontalIcon className="size-3 shrink-0 self-center opacity-70" />
        <span className="min-w-0 break-all">{children}</span>
      </button>
    </Tip>
  )
}
