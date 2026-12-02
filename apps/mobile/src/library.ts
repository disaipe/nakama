// Библиотека телефона: одна папка, документы markdown-library (DocSession, markdownEditing,
// картинки) и переходы по ссылкам. Модули библиотеки подключаются импортом, без копий;
// здесь только то, что на десктопе делают вкладки и `Library` (plugins/markdown-library/src/library.ts).
import { ViewPlugin } from "@codemirror/view"
import type { PluginContext } from "@nakama/plugin-api"

import { Assets } from "../../../plugins/markdown-library/src/assets"
import { DocSession, type FileRef } from "../../../plugins/markdown-library/src/document"
import { markdownEditing } from "../../../plugins/markdown-library/src/editing"
import { createImageSource, editorImages } from "../../../plugins/markdown-library/src/editor-images"
import { translations } from "../../../plugins/markdown-library/src/i18n"
import { headingLine, headingsInText, splitAnchor, type LinkInfo } from "../../../plugins/markdown-library/src/link-edit"
import { Observable } from "../../../plugins/markdown-library/src/observable"
import { fileKind, isExternal, resolveRelative, stripUrl } from "../../../plugins/markdown-library/src/paths"
import { docMode } from "../../../plugins/markdown-library/src/settings"
import { resolveWiki } from "../../../plugins/markdown-library/src/wiki"

/** Куда прокрутить документ после перехода по ссылке с якорем (`#заголовок`). */
export interface Reveal {
  path: string
  line: number
}

/**
 * Долгое нажатие на Android приходит событием `contextmenu`; markdown-library отменяет его ради
 * своего меню, и системного выделения с ручками нет. Событие останавливается на `.cm-editor`
 * при погружении и до обработчиков CodeMirror не доходит (обработчик, вернувший `true`,
 * CodeMirror отменил бы сам): выделение остаётся системным.
 */
export const touchSelection = ViewPlugin.define((view) => {
  const stop = (e: Event) => e.stopPropagation()
  view.dom.addEventListener("contextmenu", stop, true)
  return { destroy: () => view.dom.removeEventListener("contextmenu", stop, true) }
})

export class MobileLibrary extends Observable {
  readonly assets: Assets
  private pendingReveal: Reveal | null = null

  constructor(
    readonly ctx: PluginContext,
    readonly root: string,
    /** Открыть заметку (экран редактора). */
    private navigate: (path: string) => void,
  ) {
    super()
    ctx.i18n.addTranslations(translations)
    this.assets = new Assets(ctx)
    ctx.files.onChange((change) => {
      if (change.root === root) this.assets.onFsChange(change)
    })
  }

  /** Документ заметки с теми же расширениями редактора, что у десктопа (без меню и вставки файлов). */
  createSession(path: string): DocSession {
    const ctx = this.ctx
    return new DocSession(ctx, { root: this.root, path }, (s) => [
      touchSelection,
      editorImages(createImageSource(ctx, this.assets, () => s.file)),
      markdownEditing({
        ui: s.ui,
        t: (key, vars) => ctx.i18n.t(key, vars),
        docPath: () => s.file.path,
        files: () => this.assets.ready(s.file.root),
        headings: (p) => this.headingsOf(s, p),
        wiki: () => ctx.settings.get<boolean>("wikiLinks", true),
        live: () => docMode(ctx) === "live",
        open: (link) => void this.openLink(s.file, link),
        contextMenu: () => {},
        attempt: (op) => void op().catch((e) => ctx.ui.toast(ctx.i18n.t("error.action"), { kind: "error", description: String(e) })),
      }),
    ])
  }

  private async headingsOf(s: DocSession, path: string | null): Promise<string[]> {
    if (path === null || path === s.file.path) return s.headings().map((h) => h.text)
    if (fileKind(path) !== "note") return []
    try {
      const { content } = await this.ctx.files.readText(this.root, path)
      return headingsInText(content).map((h) => h.text)
    } catch {
      return []
    }
  }

  /** Открыть заметку (`how` у десктопа: вкладка; здесь всегда экран редактора). */
  open(file: FileRef) {
    if (fileKind(file.path) === "note") this.navigate(file.path)
    else this.ctx.ui.toast(this.ctx.i18n.t("file.noPreview", { ext: file.path.split(".").pop() ?? "" }))
  }

  /** Переход по ссылке документа: как `Library.openLink` десктопа. */
  async openLink(from: FileRef, link: LinkInfo) {
    let path: string | null
    let anchor: string
    if (link.kind === "wiki") {
      const hash = link.url.indexOf("#")
      const target = (hash < 0 ? link.url : link.url.slice(0, hash)).trim()
      anchor = hash < 0 ? "" : link.url.slice(hash + 1).trim()
      path = target ? resolveWiki(target, from.path, await this.assets.ready(from.root)) : from.path
    } else {
      if (isExternal(link.url)) {
        if (/^(https?|mailto):/i.test(link.url)) await this.ctx.ui.openUrl(link.url)
        return
      }
      const split = splitAnchor(link.url)
      anchor = split.anchor
      path = split.path ? resolveRelative(from.path, stripUrl(split.path)) : from.path
    }
    if (!path) {
      this.ctx.ui.toast(this.ctx.i18n.t("link.notFound"), { kind: "error", description: link.url })
      return
    }
    if (anchor && fileKind(path) === "note") {
      try {
        const line = headingLine((await this.ctx.files.readText(from.root, path)).content, anchor)
        if (line >= 0) this.pendingReveal = { path, line }
      } catch (e) {
        this.ctx.log.warn("openLink", path, e)
      }
    }
    this.open({ root: from.root, path })
  }

  /** Отложенная прокрутка для открытого документа (один раз). */
  takeReveal(path: string): Reveal | null {
    const r = this.pendingReveal
    if (!r || r.path !== path) return null
    this.pendingReveal = null
    return r
  }

  /** Куда ведёт ссылка: путь, `null` (не найдено) или `undefined` (неизвестно, внешняя). Как у десктопа. */
  linkPath(from: FileRef, link: LinkInfo): string | null | undefined {
    const files = this.assets.files(from.root)
    if (link.kind === "wiki") {
      const target = link.url.split("#")[0].trim()
      if (!target) return from.path
      return files ? resolveWiki(target, from.path, files) : undefined
    }
    if (isExternal(link.url)) return undefined
    const { path } = splitAnchor(link.url)
    if (!path) return from.path
    const abs = resolveRelative(from.path, stripUrl(path))
    if (!abs) return null
    if (fileKind(abs) === "other") return undefined
    return files ? (files.includes(abs) ? abs : null) : undefined
  }

  /** Текст в буфер обмена с уведомлением. */
  async copyText(text: string, toast = "link.copied") {
    try {
      await navigator.clipboard.writeText(text)
      this.ctx.ui.toast(this.ctx.i18n.t(toast), { kind: "success", description: text })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("error.action"), { kind: "error", description: String(e) })
    }
  }
}
