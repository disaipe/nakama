import { memo, useMemo, useState, type ComponentType, type MouseEvent, type ReactNode } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { CheckIcon, CopyIcon, PlayIcon, SquareTerminalIcon } from "lucide-react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { copyText } from "./clipboard.ts"
import { CommitRef } from "./commit-link.tsx"
import { COMMIT_TAG, commitsInCode, isCommitWord, remarkCommits } from "./commit-links.ts"
import { highlight } from "./highlight.ts"
import { mediaFromHref, renderMediaTags } from "./media.ts"
import { MediaFile, PathLink, type MediaHost } from "./media-card.tsx"
import { pathFromHref, pathRef } from "./path-links.ts"
import { isShellBlock, shellCommand } from "./shell-block.ts"
import { FileProperties } from "@nakama/plugin-api/properties"
import { splitProperties } from "@nakama/plugin-api/properties-model"
import { Tip } from "@nakama/plugin-api/ui"
import { TipBody } from "./tip-body.tsx"

const INLINE_CODE = "rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]"

/** Текст узла разметки (подпись ссылки) для пути-ссылки, внутри которой нельзя рисовать кнопку. */
function nodeText(node: unknown): string {
  const n = node as { type?: string; value?: string; children?: unknown[] } | undefined
  if (!n) return ""
  if (n.type === "text") return n.value ?? ""
  return (n.children ?? []).map(nodeText).join("")
}

const CODE_BUTTON =
  "flex h-6 items-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:opacity-100"

function CodeBlock({ ctx, code, info, terminal }: { ctx: PluginContext; code: string; info: string; terminal?: MediaHost["toTerminal"] }) {
  const t = useT(ctx)
  const [copied, setCopied] = useState(false)
  const tokens = useMemo(() => highlight(code, info), [code, info])
  // Команда из блока оболочки: в строку ввода терминала (правый щелчок: выбрать, в какой).
  const command = terminal && isShellBlock(info) ? shellCommand(code, info) : ""
  const send = (e: MouseEvent, run: boolean) => {
    e.preventDefault()
    terminal!(command, { run, choose: e.type === "contextmenu" })
  }
  return (
    <div className="group/code relative my-2 min-w-0">
      {info && <div className="absolute top-1 left-2 text-[10px] text-muted-foreground uppercase select-none">{info}</div>}
      <div className="absolute top-0.5 right-1 flex items-center gap-0.5 opacity-0 group-hover/code:opacity-100 focus-within:opacity-100" data-hermes-code-tools="">
        {command && (
          <>
            <Tip content={<TipBody ctx={ctx} title={t("code.toTerminalHint")} actions={[{ how: "rightClick", text: t("code.chooseTerminal") }]} />}>
              <button type="button" className={CODE_BUTTON} data-hermes-code-terminal="" onClick={(e) => send(e, false)} onContextMenu={(e) => send(e, false)}>
                <SquareTerminalIcon className="size-3.5" />
                {t("code.toTerminal")}
              </button>
            </Tip>
            <Tip content={<TipBody ctx={ctx} title={t("code.runHint")} actions={[{ how: "rightClick", text: t("code.chooseTerminal") }]} />}>
              <button type="button" className={CODE_BUTTON} data-hermes-code-run="" onClick={(e) => send(e, true)} onContextMenu={(e) => send(e, true)}>
                <PlayIcon className="size-3.5" />
                {t("code.run")}
              </button>
            </Tip>
          </>
        )}
        <Tip content={t("copyCode")}>
          <button
            type="button"
            aria-label={t("copyCode")}
            className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => {
              void navigator.clipboard.writeText(code).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}
          >
            {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          </button>
        </Tip>
      </div>
      <pre className="max-w-full overflow-x-auto rounded-md border bg-muted/40 px-3 pt-5 pb-2 font-mono text-xs leading-relaxed">
        <code>{tokens ? tokens.map((tok, i) => (tok.cls ? <span key={i} className={tok.cls}>{tok.text}</span> : tok.text)) : code}</code>
      </pre>
    </div>
  )
}

/**
 * Ответ агента в Markdown (GFM: таблицы, списки задач). Ссылки не открываются в окне
 * приложения: щелчок копирует адрес, Ctrl+щелчок открывает в браузере; картинки показываются ссылкой.
 */
export const Markdown = memo(function Markdown({
  ctx,
  text,
  media,
  file = false,
}: {
  ctx: PluginContext
  text: string
  /** Ответ агента: `MEDIA:` в тексте ссылкой на файл. */
  media?: MediaHost
  /** Текст файла, а не сообщение: frontmatter в начале показать таблицей свойств. */
  file?: boolean
}) {
  const t = useT(ctx)
  const doc = useMemo(() => (file ? splitProperties(text) : null), [file, text])
  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <>{children}</>,
      code: ({ className, children }) => {
        const info = /language-([\w+#.-]+)/.exec(className ?? "")?.[1] ?? ""
        const code = String(children ?? "")
        // Блок: с языком или многострочный; иначе код внутри строки.
        if (info || code.includes("\n")) return <CodeBlock ctx={ctx} code={code.replace(/\n$/, "")} info={info} terminal={media?.toTerminal} />
        // Хеш коммита (`98d8200`) ссылкой на коммит в Git, если он там нашёлся.
        if (media?.commits && isCommitWord(code, "code")) {
          return (
            <CommitRef ctx={ctx} host={media.commits} hash={code}>
              <code className={INLINE_CODE}>{children}</code>
            </CommitRef>
          )
        }
        // Путь к файлу (`docs/a.md`, `src/a.ts:43`) ссылкой на файл.
        const ref = media?.resolvePath && pathRef(code)
        if (ref) {
          return (
            <PathLink ctx={ctx} host={media} pathRef={ref}>
              <code className={INLINE_CODE}>{children}</code>
            </PathLink>
          )
        }
        // Хеш внутри кода со строкой (`51728b9 feat(agents): …`, как у `git log --oneline`).
        const parts = media?.commits ? commitsInCode(code) : null
        if (parts) {
          return (
            <code className={INLINE_CODE}>
              {parts.map((p, i) =>
                p.hash ? (
                  <CommitRef key={i} ctx={ctx} host={media!.commits!} hash={p.text}>
                    {p.text}
                  </CommitRef>
                ) : (
                  p.text
                ),
              )}
            </code>
          )
        }
        return <code className={INLINE_CODE}>{children}</code>
      },
      a: ({ href, children, node }) => {
        const file = media && mediaFromHref(href)
        if (file) return <MediaFile ctx={ctx} host={media} path={file} inline />
        // Подпись из одного кода текстом: иначе путь в ней сам стал бы кнопкой внутри ссылки.
        const kids = (node as { children?: { tagName?: string }[] } | undefined)?.children ?? []
        const code = kids.length === 1 && kids[0]!.tagName === "code"
        const label = nodeText(node)
        const ref = media?.resolvePath && pathFromHref(href)
        if (ref) {
          return (
            <PathLink ctx={ctx} host={media} pathRef={ref}>
              {code ? <code className={INLINE_CODE}>{label}</code> : <span className="text-primary">{label}</span>}
            </PathLink>
          )
        }
        return (
          <Tip content={<TipBody
                ctx={ctx}
                title={href ?? ""}
                actions={[
                  { how: "click", text: ctx.i18n.t("link.click") },
                  { how: "ctrlClick", text: ctx.i18n.t("link.ctrlClick") },
                ]}
              />}>
            <a
              href={href}
              className="text-primary underline underline-offset-2"
              onClick={(e) => {
                e.preventDefault()
                if (!href) return
                if (e.ctrlKey || e.metaKey) {
                  ctx.ui.openUrl(href).catch((err: unknown) =>
                    ctx.ui.toast(ctx.i18n.t("errors.openLink"), { kind: "error", description: err instanceof Error ? err.message : String(err) }),
                  )
                } else void copyText(ctx, href, "linkCopied")
              }}
            >
              {code ? <code className={INLINE_CODE}>{label}</code> : children}
            </a>
          </Tip>
        )
      },
      img: ({ src, alt }) => (
        <a
          href={typeof src === "string" ? src : undefined}
          className="text-primary underline underline-offset-2"
          onClick={(e) => {
            e.preventDefault()
            if (typeof src === "string") void copyText(ctx, src, "linkCopied")
          }}
        >
          {alt || (typeof src === "string" ? src : "")}
        </a>
      ),
      table: ({ children }) => (
        <div className="max-w-full overflow-x-auto">
          <table>{children}</table>
        </div>
      ),
      // Хеш коммита в тексте (`remarkCommits`).
      ...({
        [COMMIT_TAG]: ({ hash, children }: { hash?: string; children?: ReactNode }) =>
          media?.commits && hash ? (
            <CommitRef ctx={ctx} host={media.commits} hash={hash}>
              {children}
            </CommitRef>
          ) : (
            <>{children}</>
          ),
      } as Components),
    }),
    [ctx, media],
  )
  // Ссылки в свойствах ведут себя как в тексте.
  const Anchor = components.a as ComponentType<{ href: string; children: ReactNode }>
  const plugins = useMemo(() => (media?.commits ? [remarkGfm, remarkCommits] : [remarkGfm]), [media])
  return (
    <div className="prose prose-sm max-w-none min-w-0 break-words dark:prose-invert prose-pre:my-0 prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-headings:mt-3 prose-headings:mb-1.5 prose-code:before:content-none prose-code:after:content-none">
      {doc?.model && <FileProperties model={doc.model} yaml={doc.yaml} title={t("properties")} link={(link, label) => <Anchor href={link.url}>{label}</Anchor>} />}
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {media ? renderMediaTags(text) : (doc?.body ?? text)}
      </ReactMarkdown>
    </div>
  )
})

