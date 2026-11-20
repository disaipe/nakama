import {
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  type ImgHTMLAttributes,
  type ReactNode,
} from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { WrapTextIcon } from "lucide-react"
import { openUrl } from "@tauri-apps/plugin-opener"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkFrontmatter from "remark-frontmatter"
import remarkGfm from "remark-gfm"

import { Button } from "@/components/ui/button"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import type { FileRef } from "./document"
import { splitLines, tokenize, type Token } from "./highlight"
import { languageName } from "./languages"
import type { Library } from "./library"
import { imageType, isExternal, resolveRelative, stripUrl } from "./paths"

/** Frontmatter показываем блоком YAML (как «свойства»), а не текстом посреди документа. */
function remarkFrontmatterAsCode() {
  return (tree: { children: { type: string; value?: string }[] }) => {
    tree.children = tree.children.map((node) =>
      node.type === "yaml"
        ? { type: "code", lang: "yaml", value: node.value ?? "", data: { hProperties: { "data-frontmatter": "" } } }
        : node,
    )
  }
}

const remarkPlugins = [remarkGfm, remarkFrontmatter, remarkFrontmatterAsCode]

export function createPreview(ctx: PluginContext, library: Library) {
  /** Картинка по относительному пути читается из библиотеки (у окна нет прямого доступа к диску). */
  function LibraryImage({ file, src, alt, title }: ImgHTMLAttributes<HTMLImageElement> & { file: FileRef }) {
    const raw = typeof src === "string" ? src : ""
    const [url, setUrl] = useState<string | null>(null)
    useEffect(() => {
      if (!raw || isExternal(raw)) return
      const path = resolveRelative(file.path, stripUrl(raw))
      const type = path && imageType(path)
      if (!path || !type) return
      let objectUrl: string | null = null
      let cancelled = false
      ctx.files
        .readBytes(file.root, path)
        .then((bytes) => {
          if (cancelled) return
          objectUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
          setUrl(objectUrl)
        })
        .catch((e) => ctx.log.warn("image", path, e))
      return () => {
        cancelled = true
        if (objectUrl) URL.revokeObjectURL(objectUrl)
      }
    }, [file.root, file.path, raw])
    const shown = isExternal(raw) ? raw : url
    return shown ? <img src={shown} alt={alt} title={title} /> : <span className="text-muted-foreground">[{alt || raw}]</span>
  }

  /** Ссылки не должны уводить окно приложения: внешние — в браузер, .md — открыть в библиотеке. */
  function LibraryLink({ file, href, children, title }: AnchorHTMLAttributes<HTMLAnchorElement> & { file: FileRef }) {
    const onClick = (e: React.MouseEvent) => {
      e.preventDefault()
      if (!href || href.startsWith("#")) return
      if (isExternal(href)) {
        if (/^(https?|mailto):/i.test(href)) void openUrl(href)
        return
      }
      const path = resolveRelative(file.path, stripUrl(href))
      // Ctrl+клик или средняя кнопка — в новой вкладке.
      if (path && /\.(md|markdown)$/i.test(path)) library.open({ root: file.root, path }, e.ctrlKey || e.button === 1 ? "new" : "browse")
    }
    return (
      <a href={href} title={title ?? href} onClick={onClick} onAuxClick={(e) => e.button === 1 && onClick(e)}>
        {children}
      </a>
    )
  }

  const piece = (tok: Token, i: number) =>
    tok.cls ? (
      <span key={i} className={tok.cls}>
        {tok.text}
      </span>
    ) : (
      tok.text
    )

  /**
   * Блок ``` — компонент shadcn code-block: шапка с языком, «Переносить строки» и «Копировать»,
   * номера строк — настройкой. Подсветка — теми же разборщиками, что в редакторе.
   */
  function FencedCode({ code, lang, frontmatter }: { code: string; lang: string | undefined; frontmatter: boolean }) {
    const t = useT(ctx)
    const [lineNumbers] = useSetting<boolean>(ctx, "codeLineNumbers", false)
    const [wrap, setWrap] = useState(false)
    const text = code.replace(/\n$/, "")
    const lines = useMemo(() => {
      const tokens = (lang && tokenize(text, lang)) || [{ text }]
      return splitLines(tokens)
    }, [text, lang])
    const title = frontmatter ? t("code.properties") : lang ? languageName(lang) : null
    const actions = (
      <CodeBlockActions>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("code.wrap")}
          title={t("code.wrap")}
          aria-pressed={wrap}
          className="aria-pressed:bg-muted"
          onClick={() => setWrap(!wrap)}
          data-ml-code-wrap
        >
          <WrapTextIcon />
        </Button>
        <CodeBlockCopyButton value={text} labels={{ copy: t("code.copy"), copied: t("code.copied") }} data-ml-code-copy />
      </CodeBlockActions>
    )
    return (
      <CodeBlock
        // Вне prose: у typography свои отступы и фон для pre. Размер — от шрифта документа.
        className="not-prose my-[1.25em] text-[0.875em] data-[size=sm]:text-[0.8em]"
        size={frontmatter ? "sm" : "default"}
        data-ml-code={lang ?? ""}
        data-frontmatter={frontmatter ? "" : undefined}
      >
        {title ? (
          <CodeBlockHeader>
            <CodeBlockTitle className="font-mono text-xs font-normal text-muted-foreground">{title}</CodeBlockTitle>
            {actions}
          </CodeBlockHeader>
        ) : (
          actions
        )}
        <CodeBlockContent wrap={wrap} lineNumbers={lineNumbers}>
          {lines.map((line, n) => (
            <CodeBlockLine key={n}>{line.length > 0 ? line.map(piece) : ""}</CodeBlockLine>
          ))}
        </CodeBlockContent>
      </CodeBlock>
    )
  }

  /** Текст и язык из `<pre><code class="language-x">` (так блок отдаёт react-markdown). */
  function Pre({ children, ...rest }: HTMLAttributes<HTMLPreElement>) {
    const child = Array.isArray(children) ? children[0] : children
    if (isValidElement<{ className?: string; children?: ReactNode; "data-frontmatter"?: string }>(child)) {
      const { className, children: inner } = child.props
      const code = typeof inner === "string" ? inner : Array.isArray(inner) ? inner.join("") : null
      if (code !== null) {
        const lang = /(?:^|\s)language-(\S+)/.exec(className ?? "")?.[1]
        return <FencedCode code={code} lang={lang} frontmatter={child.props["data-frontmatter"] !== undefined} />
      }
    }
    return <pre {...rest}>{children}</pre>
  }

  return function Preview({ file, text }: { file: FileRef; text: string }) {
    // Стабильные компоненты: иначе картинки перечитывались бы при каждой отрисовке.
    const { root, path } = file
    const components = useMemo<Components>(() => {
      const ref = { root, path }
      return {
        img: (props) => <LibraryImage {...props} file={ref} />,
        a: (props) => <LibraryLink {...props} file={ref} />,
        pre: ({ node: _node, ...props }) => <Pre {...props} />,
      }
    }, [root, path])
    return (
      <article
        data-testid="ml-preview"
        // Шрифт и размер — из настроек (переменные задаёт страница редактора).
        style={{ fontFamily: "var(--ml-font, inherit)", fontSize: "var(--ml-font-size, 15px)" }}
        className="prose prose-neutral dark:prose-invert max-w-none py-2 [&_:is(h1,h2,h3,h4,h5,h6)]:scroll-mt-28"
      >
        <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
          {text}
        </ReactMarkdown>
      </article>
    )
  }
}
