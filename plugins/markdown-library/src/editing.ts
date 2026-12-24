/**
 * Интерактивная правка markdown: меню «/», подсказки ссылок, Ctrl+B/I/Shift+X/K, таблицы,
 * вставка адреса поверх выделения и таблиц из текста с табуляциями, Ctrl+клик по ссылке,
 * контекстное меню (оформление, абзац, буфер обмена), живой просмотр. Собирает расширения для документа библиотеки.
 */
import { autocompletion, completionStatus } from "@codemirror/autocomplete"
import { EditorSelection, Prec, type Extension } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"

import type { MenuItem } from "@nakama/plugin-api"

import { inCodeBlock } from "./block-format.ts"
import { docText } from "./doc-text.ts"
import { editorMenu } from "./editor-menu.ts"
import type { EditorUi } from "./editor-ui"
import { toggleMark, type Mark } from "./format.ts"
import { pathSource, wikiSource, type LinkSources } from "./link-complete.ts"
import { displayUrl, inCode, linkAt, pasteUrlSpec, unescapeLabel, type LinkInfo } from "./link-edit.ts"
import { livePreview, type LiveEnv } from "./live-preview.ts"
import { codeLanguageSource, slashSource, type GlyphCompletion } from "./slash.ts"
import { tableKeys } from "./table-edit.ts"
import { tsvToTable } from "./table.ts"

export interface EditingEnv extends LinkSources, Pick<LiveEnv, "searchTag" | "tags" | "collapsed"> {
  ui: EditorUi
  t: (key: string, vars?: Record<string, string | number>) => string
  /** Открыть ссылку (Ctrl+клик, «Открыть» в карточке). */
  open: (link: LinkInfo, newTab: boolean) => void
  /** Живой просмотр (настройка; при смене редактор пересоздаётся). */
  live: () => boolean
  /** Контекстное меню ядра (`ctx.ui.contextMenu`). */
  contextMenu: (event: { clientX: number; clientY: number; currentTarget?: EventTarget | null }, items: MenuItem[]) => void
  /** Асинхронное действие меню с уведомлением об ошибке. */
  attempt: (op: () => Promise<void>) => void
}

/** Окно ссылки для выделения или ссылки под курсором (Ctrl+K). */
export function openLinkEditor(view: EditorView, ui: EditorUi, mode: "link" | "image" = "link", at?: number) {
  const { state } = view
  const main = state.selection.main
  const pos = at ?? main.head
  const info = at === undefined ? linkAt(state, main.from) : null
  if (info && (main.empty || (main.from >= info.from && main.to <= info.to))) {
    ui.openLink({
      mode: info.kind === "image" ? "image" : "link",
      info,
      from: info.from,
      to: info.to,
      text: info.kind === "link" || info.kind === "image" ? unescapeLabel(info.text) : info.text,
      url: displayUrl(info.url),
    })
    return
  }
  const from = at ?? main.from
  const to = at ?? main.to
  const selected = state.sliceDoc(from, to)
  const isUrl = /^(https?:\/\/|mailto:)\S+$/i.test(selected.trim())
  ui.openLink({ mode, info: null, from, to: Math.max(to, pos), text: isUrl || selected.includes("\n") ? "" : selected, url: isUrl ? selected.trim() : "" })
}

/** Окно ссылки для куска документа `from..to` (Ctrl+K в ячейке таблицы). */
export function openLinkEditorRange(view: EditorView, ui: EditorUi, from: number, to: number) {
  const { state } = view
  const info = linkAt(state, from)
  if (info && from >= info.from && to <= info.to) {
    ui.openLink({
      mode: info.kind === "image" ? "image" : "link",
      info,
      from: info.from,
      to: info.to,
      text: info.kind === "link" || info.kind === "image" ? unescapeLabel(info.text) : info.text,
      url: displayUrl(info.url),
    })
    return
  }
  const selected = state.sliceDoc(from, to)
  const isUrl = /^(https?:\/\/|mailto:)\S+$/i.test(selected.trim())
  ui.openLink({ mode: "link", info: null, from, to, text: isUrl ? "" : selected, url: isUrl ? selected.trim() : "" })
}

const mark = (m: Mark) => (view: EditorView) => {
  view.dispatch(toggleMark(view.state, m))
  return true
}

const glyphs = {
  render(completion: GlyphCompletion) {
    const s = document.createElement("span")
    s.className = "ml-ac-glyph"
    s.textContent = completion.glyph ?? ""
    return s
  },
  position: 20,
}

export function markdownEditing(env: EditingEnv): Extension {
  const slashEnv = { t: env.t, openLink: (view: EditorView, mode: "link" | "image", at: number) => openLinkEditor(view, env.ui, mode, at) }
  return [
    autocompletion({
      override: [slashSource(slashEnv), codeLanguageSource(slashEnv), wikiSource(env), pathSource(env)],
      icons: false,
      addToOptions: [glyphs],
      maxRenderedOptions: 80,
      tooltipClass: () => "ml-ac",
    }),
    Prec.high(
      keymap.of([
        { key: "Mod-b", run: mark("**") },
        { key: "Mod-i", run: mark("*") },
        { key: "Mod-Shift-x", run: mark("~~") },
        {
          key: "Mod-k",
          run: (view) => {
            openLinkEditor(view, env.ui)
            return true
          },
        },
      ]),
    ),
    tableKeys(),
    Prec.highest(
      EditorView.domEventHandlers({
        paste(event, view) {
          const data = event.clipboardData
          if (!data || [...data.items].some((i) => i.kind === "file")) return false
          const plain = data.getData("text/plain")
          // Адрес поверх выделенного текста: ссылка с этим текстом.
          const link = pasteUrlSpec(view.state, plain)
          if (link) {
            event.preventDefault()
            view.dispatch(link)
            return true
          }
          // Текст с табуляциями без HTML (из терминала, таблицы без разметки): таблица.
          if (data.types.includes("text/html") || inCode(view.state, view.state.selection.main.from)) return false
          const table = tsvToTable(plain)
          if (!table) return false
          event.preventDefault()
          const { state } = view
          const { from, to } = state.selection.main
          const line = state.doc.lineAt(from)
          const before = from > line.from ? "\n\n" : ""
          const insert = docText(`${before}${table.join("\n")}\n`)
          view.dispatch({ changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length), scrollIntoView: true, userEvent: "input.paste" })
          return true
        },
        contextmenu(event, view) {
          // Клавиша «Меню» / Shift+F10 это событие без координат: меню у курсора.
          const keyboard = event.clientX === 0 && event.clientY === 0
          const main = view.state.selection.main
          const pos = keyboard ? main.head : view.posAtCoords({ x: event.clientX, y: event.clientY })
          // В блоке кода разметка не нужна: там системное меню.
          if (pos === null || inCodeBlock(view.state, pos)) return false
          event.preventDefault()
          // Щелчок мимо выделения переносит курсор туда; внутри выделения оно остаётся.
          if (pos < main.from || pos > main.to) view.dispatch({ selection: EditorSelection.cursor(pos) })
          const at = keyboard ? view.coordsAtPos(pos) : null
          const point = at ? { clientX: at.left, clientY: at.bottom } : { clientX: event.clientX, clientY: event.clientY }
          env.contextMenu(
            { ...point, currentTarget: view.contentDOM },
            editorMenu(view, { t: (k) => env.t(k), openLink: (v) => openLinkEditor(v, env.ui), attempt: env.attempt }),
          )
          return true
        },
        mousedown(event, view) {
          if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
          if (pos === null) return false
          const link = linkAt(view.state, pos)
          if (!link) return false
          event.preventDefault()
          env.open(link, false)
          return true
        },
      }),
    ),
    EditorView.updateListener.of((u) => {
      if (u.docChanged || u.selectionSet || u.geometryChanged || u.focusChanged || u.viewportChanged) env.ui.changed()
    }),
    // Открыто меню подсказок: Esc закрывает его, а не окно ссылки (и наоборот).
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.key === "Escape" && env.ui.link && completionStatus(view.state) === null) {
          env.ui.closeLink()
          return true
        }
        return false
      },
    }),
    livePreview({
      on: env.live,
      wiki: env.wiki,
      t: env.t,
      open: env.open,
      searchTag: env.searchTag,
      tags: env.tags,
      collapsed: env.collapsed,
      onCell: (cell) => env.ui.setCell(cell),
      openLink: (view, from, to) => openLinkEditorRange(view, env.ui, from, to),
    }),
  ]
}
