/**
 * Живой просмотр (как Live Preview в Obsidian): вне строки с курсором разметка прячется:
 * `#` заголовков, `**`, `` ` ``, `[](адрес)` ссылок, `>` цитат; маркеры списков: точки,
 * задачи: флажки, выноски `> [!note]`: цветные блоки, таблицы: настоящие таблицы.
 * Текст файла не меняется: это только оформление поверх исходного markdown.
 */
import { syntaxTree } from "@codemirror/language"
import { type EditorState, type Extension, type Range } from "@codemirror/state"
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view"

import { editableProps, type PropsHost } from "./props-widget.ts"
import { CALLOUT_TYPES } from "./slash.ts"
import { editableTables, refreshTables, type TableEnv } from "./table-widget.ts"
import { parseWiki, WIKI_RE, wikiLabel } from "./wiki.ts"

/**
 * Перестроить оформление: настройку переключили, а состояние документа (и поле таблиц)
 * живёт в сессии дольше вида, новый вид отправляет это сразу после создания.
 */
export const refreshLive = refreshTables

export interface LiveEnv extends Pick<TableEnv, "onCell" | "openLink">, PropsHost {}

const hide = Decoration.replace({})
const linkMark = Decoration.mark({ class: "ml-lp-link" })
const codeMark = Decoration.mark({ class: "ml-lp-inline-code" })
const doneMark = Decoration.mark({ class: "ml-lp-done" })

/** Номера строк, где есть выделение или курсор: там разметка видна. */
export function activeLines(state: EditorState): Set<number> {
  const out = new Set<number>()
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number
    const b = state.doc.lineAt(r.to).number
    for (let n = a; n <= b; n++) out.add(n)
  }
  return out
}

/** Выделение пересекает диапазон `from..to` (включая края). */
const touches = (state: EditorState, from: number, to: number) => state.selection.ranges.some((r) => r.to >= from && r.from <= to)

class BulletWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const s = document.createElement("span")
    s.className = "ml-lp-bullet"
    s.textContent = "•"
    return s
  }
}

class CheckboxWidget extends WidgetType {
  checked: boolean
  constructor(checked: boolean) {
    super()
    this.checked = checked
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input")
    box.type = "checkbox"
    box.className = "ml-lp-checkbox"
    box.checked = this.checked
    box.setAttribute("data-ml-task", this.checked ? "done" : "open")
    box.addEventListener("mousedown", (e) => {
      e.preventDefault()
      // Флажок это `[ ]` / `[x]`: меняется один символ.
      const pos = view.posAtDOM(box)
      const mark = view.state.sliceDoc(pos, pos + 3)
      if (!/^\[[ xX]\]$/.test(mark)) return
      view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: mark[1] === " " ? "x" : " " }, userEvent: "input.task" })
    })
    return box
  }
  ignoreEvent() {
    return true
  }
}

class LabelWidget extends WidgetType {
  text: string
  cls: string
  constructor(text: string, cls: string) {
    super()
    this.text = text
    this.cls = cls
  }
  eq(other: LabelWidget) {
    return other.text === this.text && other.cls === this.cls
  }
  toDOM() {
    const s = document.createElement("span")
    s.className = this.cls
    s.textContent = this.text
    return s
  }
}

const CALLOUT_RE = /^(\s*(?:>\s?)*?>\s?)\[!([\w-]+)\]([-+]?)(\s*)(.*)$/

function inlineDecorations(view: EditorView, env: LiveEnv): DecorationSet {
  if (!env.on()) return Decoration.none
  const { state } = view
  const active = activeLines(state)
  const lineOf = (pos: number) => state.doc.lineAt(pos)
  const inactive = (pos: number) => !active.has(lineOf(pos).number)
  const out: Range<Decoration>[] = []
  const add = (from: number, to: number, deco: Decoration = hide) => {
    if (to > from || deco.spec.widget) out.push(deco.range(from, to))
  }
  const lineClass = (pos: number, cls: string) => out.push(Decoration.line({ class: cls }).range(lineOf(pos).from))
  const tree = syntaxTree(state)
  // Во frontmatter, показанном разметкой, `[[…]]` остаётся текстом YAML.
  const top = tree.topNode.firstChild
  const yamlTo = top?.name === "Frontmatter" ? top.to : 0
  for (const { from, to } of view.visibleRanges) {
    // [[wiki]]: lezer их не знает, по строкам; разметку внутри них (`_` в имени) не трогаем.
    const wikis: { from: number; to: number }[] = []
    if (env.wiki()) {
      for (let pos = from; pos <= to; ) {
        const line = lineOf(pos)
        if (line.from >= yamlTo && !active.has(line.number) && line.text.includes("[[")) {
          for (const m of line.text.matchAll(WIKI_RE)) {
            const a = line.from + m.index
            const b = a + m[0].length
            const at = tree.resolveInner(a + 1, 1)
            if (/Code|HTML|Comment/.test(at.name) || at.parent?.name === "InlineCode" || at.parent?.name === "FencedCode") continue
            wikis.push({ from: a, to: b })
            if (m[1] === "!") add(a, b)
            else add(a, b, Decoration.replace({ widget: new LabelWidget(wikiLabel(parseWiki(m[2])), "ml-lp-link") }))
          }
        }
        pos = line.to + 1
      }
    }
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name
        if (wikis.some((w) => node.from < w.to && node.to > w.from && !(node.from <= w.from && node.to >= w.to))) return false
        if (name === "Table" || name === "Frontmatter" || name === "HTMLBlock" || name === "CommentBlock") return false
        if (name === "FencedCode") {
          const first = lineOf(node.from)
          const last = lineOf(node.to)
          const open = !touches(state, first.from, last.to)
          for (let n = first.number; n <= last.number; n++) {
            const cls = ["ml-lp-codeblock", n === first.number && "ml-lp-codeblock-first", n === last.number && "ml-lp-codeblock-last"]
            lineClass(state.doc.line(n).from, cls.filter(Boolean).join(" "))
          }
          if (open) {
            const marks = node.node.getChildren("CodeMark")
            const info = node.node.getChild("CodeInfo")
            if (marks[0]) {
              add(marks[0].from, info ? info.to : marks[0].to)
              if (info) add(info.to, info.to, Decoration.widget({ widget: new LabelWidget(state.sliceDoc(info.from, info.to), "ml-lp-code-lang"), side: 1 }))
            }
            if (marks.length > 1 && lineOf(marks[marks.length - 1].from).number !== first.number) add(marks[marks.length - 1].from, marks[marks.length - 1].to)
          }
          return false
        }
        if (name === "Blockquote") {
          const first = lineOf(node.from)
          const last = lineOf(node.to)
          const m = CALLOUT_RE.exec(first.text)
          const type = m?.[2].toLowerCase()
          const kind = type && CALLOUT_TYPES.includes(type) ? type : "note"
          for (let n = first.number; n <= last.number; n++) {
            const cls = m ? `ml-lp-callout ml-lp-callout-${kind}${n === first.number ? " ml-lp-callout-title" : ""}` : "ml-lp-quote"
            lineClass(state.doc.line(n).from, cls)
          }
          if (m && inactive(first.from)) {
            const at = first.from + m[1].length
            const label = m[5] ? "" : env.t(`callout.${kind}`) || type!
            add(at, at + 3 + m[2].length + m[3].length + m[4].length, Decoration.replace({ widget: new LabelWidget(label, `ml-lp-callout-label ml-lp-callout-label-${kind}`) }))
          }
          return
        }
        if (name === "QuoteMark") {
          if (inactive(node.from)) {
            const next = state.sliceDoc(node.to, node.to + 1)
            add(node.from, node.to + (next === " " ? 1 : 0))
          }
          return
        }
        if (/^ATXHeading/.test(name)) {
          if (inactive(node.from)) {
            const marks = node.node.getChildren("HeaderMark")
            for (const mk of marks) {
              const next = state.sliceDoc(mk.to, mk.to + 1)
              // Закрывающие `##` вместе с пробелом перед ними.
              if (mk.from > node.from) add(mk.from - (state.sliceDoc(mk.from - 1, mk.from) === " " ? 1 : 0), mk.to)
              else add(mk.from, mk.to + (next === " " ? 1 : 0))
            }
          }
          return
        }
        if (name === "EmphasisMark" || name === "StrikethroughMark") {
          if (inactive(node.from)) add(node.from, node.to)
          return
        }
        if (name === "InlineCode") {
          if (inactive(node.from)) {
            add(node.from, node.to, codeMark)
            for (const mk of node.node.getChildren("CodeMark")) add(mk.from, mk.to)
          }
          return false
        }
        if (name === "Escape") {
          if (inactive(node.from)) add(node.from, node.from + 1)
          return
        }
        if (name === "Link") {
          const marks = node.node.getChildren("LinkMark")
          const hasUrl = marks.some((mk) => state.sliceDoc(mk.from, mk.to) === "(")
          if (!hasUrl || marks.length < 2 || !inactive(node.from) || lineOf(node.from).number !== lineOf(node.to).number) return
          const textFrom = marks[0].to
          const textTo = marks[1].from
          if (textTo <= textFrom) return
          add(node.from, textFrom)
          add(textFrom, textTo, linkMark)
          add(textTo, node.to)
          // Внутри подписи своё оформление (жирный и т. п.); адрес и метки уже скрыты.
          return
        }
        if (name === "LinkMark" || name === "LinkTitle") return
        if (name === "URL") {
          const parent = node.node.parent?.name
          if (parent === "Link" || parent === "Image" || parent === "LinkReference") return
          add(node.from, node.to, linkMark)
          return
        }
        if (name === "Autolink") {
          if (inactive(node.from)) for (const mk of node.node.getChildren("LinkMark")) add(mk.from, mk.to)
          return
        }
        if (name === "Image") {
          // Картинка показывается под строкой (editor-images.ts): разметку спрятать.
          if (inactive(node.from) && lineOf(node.from).number === lineOf(node.to).number) add(node.from, node.to)
          return false
        }
        if (name === "HorizontalRule") {
          if (inactive(node.from)) {
            lineClass(node.from, "ml-lp-hr")
            add(node.from, node.to)
          }
          return
        }
        if (name === "ListMark") {
          const item = node.node.parent
          if (!item || !inactive(node.from)) return
          const task = item.getChild("Task")
          if (task && lineOf(task.from).number === lineOf(node.from).number) {
            add(node.from, task.from)
            return
          }
          if (item.parent?.name === "BulletList") add(node.from, node.to, Decoration.replace({ widget: new BulletWidget() }))
          return
        }
        if (name === "TaskMarker") {
          const mark = state.sliceDoc(node.from, node.to)
          const checked = mark !== "[ ]"
          if (checked) {
            const line = lineOf(node.from)
            // Зачёркнут текст задачи, без пробела после флажка.
            const start = node.to + (line.text.slice(node.to - line.from).length - line.text.slice(node.to - line.from).trimStart().length)
            if (start < line.to) add(start, line.to, doneMark)
          }
          if (inactive(node.from)) add(node.from, node.to, Decoration.replace({ widget: new CheckboxWidget(checked) }))
          return
        }
      },
    })
  }
  return Decoration.set(out, true)
}

export function livePreview(env: LiveEnv): Extension {
  const inline = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = inlineDecorations(view, env)
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.decorations = inlineDecorations(u.view, env)
        }
      }
    },
    { decorations: (v) => v.decorations },
  )
  return [
    inline,
    editableProps(env),
    editableTables({ on: env.on, onCell: env.onCell, openLink: env.openLink }),
    EditorView.editorAttributes.of(() => (env.on() ? { class: "ml-live" } : null)),
  ]
}
