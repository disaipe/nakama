import { memo, useMemo, useState, type MouseEvent, type ReactNode } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { CheckIcon, CopyIcon, PlayIcon, SquareTerminalIcon } from "lucide-react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { copyText } from "./clipboard.ts"
import { highlight } from "./highlight.ts"
import { mediaFromHref, renderMediaTags } from "./media.ts"
import { MediaFile, PathLink, type MediaHost } from "./media-card.tsx"
import { pathFromHref, pathRef } from "./path-links.ts"
import { isShellBlock, shellCommand } from "./shell-block.ts"
import { Tip } from "@nakama/plugin-api/ui"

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
            <Tip content={t("code.toTerminalHint")}>
              <button type="button" className={CODE_BUTTON} data-hermes-code-terminal="" onClick={(e) => send(e, false)} onContextMenu={(e) => send(e, false)}>
                <SquareTerminalIcon className="size-3.5" />
                {t("code.toTerminal")}
              </button>
            </Tip>
            <Tip content={t("code.runHint")}>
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
export const Markdown = memo(function Markdown({ ctx, text, media }: { ctx: PluginContext; text: string; /** Ответ агента: `MEDIA:` в тексте ссылкой на файл. */ media?: MediaHost }) {
  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <>{children}</>,
      code: ({ className, children }) => {
        const info = /language-([\w+#.-]+)/.exec(className ?? "")?.[1] ?? ""
        const code = String(children ?? "")
        // Блок: с языком или многострочный; иначе код внутри строки.
        if (info || code.includes("\n")) return <CodeBlock ctx={ctx} code={code.replace(/\n$/, "")} info={info} terminal={media?.toTerminal} />
        // Путь к файлу (`docs/a.md`, `src/a.ts:43`) ссылкой на файл.
        const ref = media?.resolvePath && pathRef(code)
        if (ref) {
          return (
            <PathLink ctx={ctx} host={media} pathRef={ref}>
              <code className={INLINE_CODE}>{children}</code>
            </PathLink>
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
          <Tip content={ctx.i18n.t("copyLink", { url: href ?? "" })}>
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
    }),
    [ctx, media],
  )
  return (
    <div className="prose prose-sm max-w-none min-w-0 break-words dark:prose-invert prose-pre:my-0 prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-headings:mt-3 prose-headings:mb-1.5 prose-code:before:content-none prose-code:after:content-none">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {media ? renderMediaTags(text) : text}
      </ReactMarkdown>
    </div>
  )
})

export function Plain({ children }: { children: ReactNode }) {
  return <div className="text-sm break-words whitespace-pre-wrap">{children}</div>
}
