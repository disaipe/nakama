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
import { useObservable } from "./observable"
import { imageType, isExternal, resolveRelative, stripUrl } from "./paths"
import { createPropertiesView } from "./properties-view"
import { parseProperties } from "./properties"
import { remarkWiki, resolveWiki } from "./wiki"

/** Frontmatter с ошибкой в YAML: блоком кода «Свойства» (разобранный показывает `PropertiesView`). */
function remarkFrontmatterAsCode() {
  return (tree: { children: { type: string; value?: string }[] }) => {
    tree.children = tree.children.map((node) =>
      node.type === "yaml"
        ? { type: "code", lang: "yaml", value: node.value ?? "", data: { hProperties: { "data-frontmatter": "" } } }
        : node,
    )
  }
}

function remarkDropFrontmatter() {
  return (tree: { children: { type: string }[] }) => {
    tree.children = tree.children.filter((node) => node.type !== "yaml")
  }
}

const basePlugins = [remarkGfm, remarkFrontmatter]

/** Свойства, которые `remarkWiki` кладёт на картинку и ссылку `[[…]]`. */
type WikiProps = { "data-ml-path"?: string; "data-ml-wiki"?: string }

export function createPreview(ctx: PluginContext, library: Library) {
  const PropertiesView = createPropertiesView(ctx, library)

  /**
   * Картинка из библиотеки (у окна нет прямого доступа к диску): `![](путь)` от папки документа,
   * `![[имя]]`: путь уже найден `remarkWiki`. Загрузка через общий кэш (тот же, что у редактора).
   */
  function LibraryImage({ file, src, alt, title, width, height, ...rest }: ImgHTMLAttributes<HTMLImageElement> & WikiProps & { file: FileRef }) {
    const raw = typeof src === "string" ? src : ""
    const wiki = rest["data-ml-wiki"] !== undefined
    const path = wiki ? rest["data-ml-path"] || null : raw && !isExternal(raw) ? resolveRelative(file.path, stripUrl(raw)) : null
    // Ревизия кэша: картинку изменили на диске: загрузить заново.
    useObservable(library.assets)
    const revision = library.assets.revision
    // url: null, не удалось прочитать.
    const [loaded, setLoaded] = useState<{ path: string; url: string | null } | null>(null)
    useEffect(() => {
      if (!path || !imageType(path)) return
      let cancelled = false
      library.assets
        .image(file.root, path)
        .then(
          (url) => !cancelled && setLoaded({ path, url }),
          (e) => {
            ctx.log.warn("image", path, e)
            if (!cancelled) setLoaded({ path, url: null })
          },
        )
      return () => {
        cancelled = true
      }
    }, [file.root, path, revision])
    const external = !wiki && isExternal(raw)
    const current = loaded && loaded.path === path ? loaded : null
    const shown = external ? raw : current?.url
    // Ещё читается: пустое место, а не «[имя]»: иначе картинка выглядела бы ненайденной.
    if (!shown && !external && path && imageType(path) && !current) return <span data-ml-image-loading={path} />
    return shown ? (
      <img src={shown} alt={alt} title={title} width={width} height={height} data-ml-image={path ?? raw} />
    ) : (
      <span className="text-muted-foreground" data-ml-image-missing={path ?? raw}>
        [{alt || raw}]
      </span>
    )
  }

  /** Ссылки не должны уводить окно приложения: внешние в браузер, .md открыть в библиотеке. */
  function LibraryLink({ file, href, children, title, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & WikiProps & { file: FileRef }) {
    if (rest["data-ml-wiki"] !== undefined) {
      // [[заметка]]: путь найден remarkWiki; не найдена, ссылка приглушена и никуда не ведёт.
      const path = rest["data-ml-path"] || null
      const open = (e: React.MouseEvent) => {
        e.preventDefault()
        if (path) library.open({ root: file.root, path }, e.ctrlKey || e.button === 1 ? "new" : "browse")
      }
      return (
        <a
          href={path ?? undefined}
          title={path ?? ctx.i18n.t("wikiNotFound")}
          className={path ? undefined : "cursor-default text-muted-foreground no-underline opacity-70"}
          data-ml-wiki-link={path ?? ""}
          onClick={open}
          onAuxClick={(e) => e.button === 1 && open(e)}
        >
          {children}
        </a>
      )
    }
    const onClick = (e: React.MouseEvent) => {
      e.preventDefault()
      if (!href || href.startsWith("#")) return
      if (isExternal(href)) {
        if (/^(https?|mailto):/i.test(href)) void ctx.ui.openUrl(href).catch((e) => ctx.log.warn("openUrl", href, e))
        return
      }
      const path = resolveRelative(file.path, stripUrl(href))
      // Ctrl+клик или средняя кнопка: в новой вкладке. Не заметки (картинка, PDF): в просмотре.
      if (path) library.open({ root: file.root, path }, e.ctrlKey || e.button === 1 ? "new" : "browse")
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
   * Блок ```: компонент shadcn code-block: шапка с языком, «Переносить строки» и «Копировать»,
   * номера строк настройкой. Подсветка теми же разборщиками, что в редакторе.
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
        // Вне prose: у typography свои отступы и фон для pre. Размер от шрифта документа.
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
    const [wiki] = useSetting<boolean>(ctx, "wikiLinks", true)
    useObservable(library.assets)
    const files = wiki ? library.assets.files(root) : null
    const model = useMemo(() => parseProperties(text.replace(/\r\n/g, "\n")), [text])
    const broken = model.error !== null
    const remarkPlugins = useMemo(() => {
      const base = [...basePlugins, broken ? remarkFrontmatterAsCode : remarkDropFrontmatter]
      return wiki ? [...base, remarkWiki({ resolve: (target) => resolveWiki(target, path, files ?? []) })] : base
    }, [wiki, files, path, broken])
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
        // Шрифт и размер из настроек (переменные задаёт страница редактора).
        style={{ fontFamily: "var(--ml-font, inherit)", fontSize: "var(--ml-font-size, var(--content-font-size))" }}
        className="prose prose-neutral dark:prose-invert max-w-none py-2 [&_:is(h1,h2,h3,h4,h5,h6)]:scroll-mt-28"
      >
        {!broken && <PropertiesView model={model} file={file} wiki={wiki} />}
        <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
          {text}
        </ReactMarkdown>
      </article>
    )
  }
}
