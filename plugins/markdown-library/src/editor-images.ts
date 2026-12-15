/** Картинки в редакторе: под строкой с `![](путь)` или `![[картинка.png]]`: сама картинка (как Live Preview в Obsidian). */
import type { PluginContext } from "@nakama/plugin-api"
import { syntaxTree } from "@codemirror/language"
import { StateField, type EditorState, type Extension } from "@codemirror/state"
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view"

import type { Assets } from "./assets"
import type { FileRef } from "./document"
import { isExternal, resolveRelative, stripUrl } from "./paths"
import { cellImages } from "./table-widget"
import { imageRefs, imagesAnchor, resolveWiki, type ImageRef } from "./wiki"

export interface ImageSource {
  /** Адрес для `<img>`; `null`: файл не найден. */
  resolve(ref: ImageRef): Promise<string | null>
  /** Показывать ли `![[…]]` (настройка «Wiki-ссылки»). */
  wiki(): boolean
  /** Файлы корня или картинки изменились: перечитать. */
  subscribe(fn: () => void): () => void
}

export function createImageSource(ctx: PluginContext, assets: Assets, file: () => FileRef): ImageSource {
  return {
    async resolve(ref) {
      const { root, path: doc } = file()
      if (ref.kind === "md" && isExternal(ref.src)) return ref.src
      const path =
        ref.kind === "md" ? resolveRelative(doc, stripUrl(ref.src)) : resolveWiki(ref.src, doc, await assets.ready(root))
      return path ? assets.image(root, path) : null
    },
    wiki: () => ctx.settings.get<boolean>("wikiLinks", true),
    subscribe: (fn) => assets.subscribe(fn),
  }
}

const key = (r: ImageRef) => `${r.kind}\0${r.src}\0${r.alt}\0${r.width ?? ""}\0${r.height ?? ""}`

class ImagesWidget extends WidgetType {
  constructor(
    private refs: ImageRef[],
    private source: ImageSource,
  ) {
    super()
  }

  eq(other: ImagesWidget) {
    return other.refs.map(key).join("\n") === this.refs.map(key).join("\n")
  }

  toDOM() {
    const box = document.createElement("div")
    box.className = "ml-cm-images"
    box.setAttribute("data-ml-editor-images", "")
    const refs = this.refs.filter((r) => r.kind === "md" || this.source.wiki())
    if (refs.length === 0) box.hidden = true
    let generation = 0
    const render = () => {
      const run = ++generation
      void Promise.all(refs.map((r) => this.source.resolve(r).catch(() => null))).then((urls) => {
        if (run !== generation) return
        box.replaceChildren(
          ...refs.map((r, i) => {
            const url = urls[i]
            if (!url) {
              const miss = document.createElement("span")
              miss.className = "ml-cm-image-missing"
              miss.textContent = `[${r.alt || r.src}]`
              return miss
            }
            const img = document.createElement("img")
            img.src = url
            img.alt = r.alt
            img.draggable = false
            img.setAttribute("data-ml-editor-image", r.src)
            if (r.width) img.width = r.width
            if (r.height) img.height = r.height
            return img
          }),
        )
      })
    }
    render()
    unsubscribes.set(box, this.source.subscribe(render))
    return box
  }

  destroy(dom: HTMLElement) {
    unsubscribes.get(dom)?.()
    unsubscribes.delete(dom)
  }

  get estimatedHeight() {
    return 200
  }
}

const unsubscribes = new WeakMap<HTMLElement, () => void>()

function build(state: EditorState, source: ImageSource): DecorationSet {
  const byLine = new Map<number, ImageRef[]>()
  // `![[…]]` разбираются всегда: настройку проверяет виджет (редактор пересоздаётся при её смене).
  // Дерево разбора: редактора (оно обновляется по частям), а не новый полный разбор документа:
  // на заметке в несколько тысяч строк он занимал около 100 мс на каждое нажатие клавиши.
  for (const ref of imageRefs(state.sliceDoc(), true, syntaxTree(state))) byLine.set(ref.lineEnd, [...(byLine.get(ref.lineEnd) ?? []), ref])
  return Decoration.set(
    [...byLine].map(([pos, refs]) => Decoration.widget({ widget: new ImagesWidget(refs, source), block: true, side: 1 }).range(pos)),
  )
}

/** Левый отступ блоков картинок: до начала текста их строки или пункта списка (замер по экрану: табы, маркеры Live Preview). */
const indentImages = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.measure(view)
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.geometryChanged || u.selectionSet || u.transactions.length) this.measure(u.view)
    }
    measure(view: EditorView) {
      view.requestMeasure({
        key: this,
        read: () => {
          const text = view.state.sliceDoc()
          const tree = syntaxTree(view.state)
          return [...view.contentDOM.querySelectorAll<HTMLElement>("[data-ml-editor-images]")].map((box) => {
            const line = view.state.doc.lineAt(view.posAtDOM(box))
            const at = view.coordsAtPos(imagesAnchor(text, line.from, tree), 1)
            const margin = parseFloat(box.style.marginLeft) || 0
            // Край блока без отступа; текст строки и картинки сдвинуты внутрь на одинаковые 2px.
            const left = box.getBoundingClientRect().left - margin
            return { box, indent: at ? Math.max(0, Math.round(at.left - left - 2)) : 0 }
          })
        },
        write: (all) => {
          for (const { box, indent } of all) {
            const value = indent > 1 ? `${indent}px` : ""
            if (box.style.marginLeft !== value) box.style.marginLeft = value
          }
        },
      })
    }
  },
)

export function editorImages(source: ImageSource): Extension {
  const field = StateField.define<DecorationSet>({
    create: (state) => build(state, source),
    // Разбор дошёл до новой части документа (он идёт по частям): картинки ниже появляются.
    update: (deco, tr) => (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? build(tr.state, source) : deco),
    provide: (field) => EditorView.decorations.from(field),
  })
  // Картинки в ячейках таблиц живого просмотра (table-widget.ts) из того же источника.
  return [field, indentImages, cellImages.of(source)]
}
