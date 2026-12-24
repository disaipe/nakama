/**
 * Свойства документа (frontmatter) таблицей в живом просмотре.
 *
 * Значение правится на месте и сразу пишется в документ (меняется только оно, `properties.ts`),
 * имя: по Enter или уходу из поля. Ctrl+Z / Ctrl+Y: общая история документа. Разметкой блок
 * показывается по кнопке «Разметка» (пока в нём курсор), при выделении и если YAML с ошибкой.
 * У документа без frontmatter вместо таблицы кнопка «Добавить свойство».
 */
import { isolateHistory, redo, undo } from "@codemirror/commands"
import { EditorSelection, EditorState, Facet, Prec, StateEffect, StateField, type Extension } from "@codemirror/state"
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from "@codemirror/view"

import { docText } from "./doc-text.ts"
import type { LinkInfo } from "./link-edit.ts"
import type { Edit } from "./links.ts"
import {
  addItems,
  addProp,
  hasKey,
  linkInfo,
  parseProperties,
  quoteOf,
  removeItem,
  removeProp,
  renameKey,
  segmentsOf,
  setRaw,
  setText,
  type Prop,
  type Properties,
  type Quote,
  type Segment,
} from "./properties.ts"
import { refreshTables } from "./table-widget.ts"

export interface PropsHost {
  /** Живой просмотр включён. */
  on: () => boolean
  wiki: () => boolean
  t: (key: string, vars?: Record<string, string | number>) => string
  open: (link: LinkInfo, newTab: boolean) => void
  /** Поиск по тегу. */
  searchTag: (tag: string) => void
  /** Теги библиотеки, частые первыми. */
  tags: () => Promise<{ tag: string; count: number }[]>
  /** Блок свёрнут (общее для всех документов). */
  collapsed: { get: () => boolean; set: (v: boolean) => void; subscribe: (fn: () => void) => () => void }
}

const propsHost = Facet.define<PropsHost, PropsHost | null>({ combine: (v) => v[0] ?? null })

/** Показать свойства разметкой (пока курсор в них). */
const setRawProps = StateEffect.define<boolean>()

interface Shown {
  deco: DecorationSet
  /** Конец блока, показанного таблицей; `null`: таблицы нет. */
  to: number | null
  raw: boolean
}

const OPEN = /^\uFEFF?---[ \t]*$/

/** Начало документа по закрывающую `---`; без frontmatter: первая строка. */
function headOf(state: EditorState): string {
  const { doc } = state
  const first = doc.line(1).text
  if (!OPEN.test(first)) return first
  let text = first
  for (const it = doc.iterLines(2); !it.next().done; ) {
    text += `\n${it.value}`
    if (/^---[ \t]*$/.test(it.value)) return text
  }
  return first
}

function build(state: EditorState, raw: boolean): Shown {
  const host = state.facet(propsHost)
  const nothing: Shown = { deco: Decoration.none, to: null, raw: false }
  if (!host?.on()) return nothing
  const above = (widget: WidgetType) => ({ ...nothing, deco: Decoration.set(Decoration.widget({ widget, block: true, side: -1 }).range(0)) })
  const head = headOf(state)
  const model = parseProperties(head)
  // `---` без закрывающей: блок ещё набирают.
  if (!model.block) return OPEN.test(head) ? nothing : above(new PropsWidget("", model))
  if (model.error) {
    return above(new ErrorWidget(host.t("props.error", { line: model.error.line, reason: host.t(`props.error.${model.error.code}`) })))
  }
  const { to } = model.block
  const { ranges } = state.selection
  if (raw && ranges.some((r) => r.from <= to)) return { ...nothing, raw }
  if (ranges.some((r) => !r.empty && r.from <= to)) return nothing
  return { deco: Decoration.set(Decoration.replace({ widget: new PropsWidget(head, model), block: true }).range(0, to)), to, raw: false }
}

const propsField = StateField.define<Shown>({
  create: (state) => build(state, false),
  update(value, tr) {
    let raw = value.raw
    let changed = tr.docChanged || !!tr.selection
    for (const e of tr.effects) {
      if (e.is(setRawProps)) {
        raw = e.value
        changed = true
      } else if (e.is(refreshTables)) changed = true
    }
    return changed ? build(tr.state, raw) : value
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
})

/** Начало текста под таблицей свойств (конец документа, если под ней ничего нет). */
const textStart = (state: EditorState, to: number) => Math.min(to + 1, state.doc.length)

// ---------- элементы ----------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text) e.textContent = text
  return e
}

function button(cls: string, text: string, onClick: (e: MouseEvent) => void, label?: string) {
  const b = el("button", cls, text)
  b.type = "button"
  if (label) {
    b.setAttribute("aria-label", label)
    b.title = label
  }
  b.addEventListener("click", onClick)
  return b
}

function caretToEnd(node: HTMLElement) {
  const sel = getSelection()
  sel?.selectAllChildren(node)
  sel?.collapseToEnd()
}

/** Текст поля одной строкой: вставленные переносы становятся пробелами. */
const oneLine = (node: HTMLElement) => (node.textContent ?? "").replace(/\s*\r?\n\s*/g, " ").trim()

function setEditable(node: HTMLElement, on: boolean) {
  if (on) {
    node.contentEditable = "plaintext-only"
    node.setAttribute("data-ml-field", "")
    node.setAttribute("role", "textbox")
  } else {
    for (const name of ["contenteditable", "data-ml-field", "role"]) node.removeAttribute(name)
  }
}

interface Row {
  prop: Prop
  dom: HTMLElement
  key: HTMLElement
  value: HTMLElement
  /** Поле «+ тег» списка: живёт, пока меняются плашки. */
  input: HTMLInputElement | null
  /** Какое значение сейчас нарисовано. */
  shown: string
}

/** Таблица одного вида редактора: строки обновляются на месте, фокус и каретка остаются. */
class PropsBox {
  dom = el("div", "ml-props")
  private rows: Row[] = []
  private list = el("div", "ml-props-rows")
  private note = el("p", "ml-props-note")
  private count = el("span", "ml-props-count")
  private head = el("div", "ml-props-head")
  private toggle: HTMLButtonElement
  private add: HTMLButtonElement
  private draft: HTMLElement | null = null
  private off: () => void
  private host: PropsHost
  private view: EditorView
  private text = ""
  private model: Properties

  constructor(view: EditorView, text: string, model: Properties) {
    this.view = view
    this.model = model
    this.host = view.state.facet(propsHost)!
    const { t, collapsed } = this.host
    this.dom.setAttribute("data-ml-props", "")
    this.toggle = button("ml-props-toggle", "", () => collapsed.set(!collapsed.get()))
    this.toggle.append(el("span", "ml-props-chevron", "▾"), t("code.properties"), this.count)
    this.toggle.setAttribute("data-ml-props-toggle", "")
    const raw = button("ml-props-raw", t("props.raw"), () => this.showRaw())
    raw.setAttribute("data-ml-props-raw", "")
    this.head.append(this.toggle, raw)
    this.add = button("ml-props-add", `+ ${t("props.add")}`, () => this.startDraft())
    this.add.setAttribute("data-ml-props-add", "")
    this.note.setAttribute("role", "status")
    this.note.hidden = true
    this.dom.append(this.head, this.list, this.note, this.add)
    // Щелчок мимо полей не уводит курсор редактора и не забирает фокус у поля.
    this.dom.addEventListener("mousedown", (e) => {
      if (!(e.target as Element).closest("input, [data-ml-field]")) e.preventDefault()
    })
    this.dom.addEventListener("keydown", (e) => this.onKey(e))
    this.off = collapsed.subscribe(() => this.fold())
    this.update(text, model)
  }

  destroy() {
    this.off()
  }

  update(text: string, model: Properties) {
    this.text = text
    this.model = model
    const old = this.rows
    // Число свойств то же: строки по порядку (могли переименовать), иначе по имени.
    const same = old.length === model.props.length
    this.rows = model.props.map((prop, i) => {
      const row = same ? old[i] : old.find((r) => r.prop.key === prop.key)
      if (!row) return this.makeRow(prop)
      row.prop = prop
      this.renderRow(row)
      return row
    })
    for (const r of old) if (!this.rows.includes(r)) r.dom.remove()
    this.rows.forEach((r, i) => {
      if (this.list.children[i] !== r.dom) this.list.insertBefore(r.dom, this.list.children[i] ?? null)
    })
    this.fold()
  }

  private fold() {
    const closed = !!this.model.block && this.host.collapsed.get()
    this.head.hidden = !this.model.block
    this.list.hidden = closed
    this.add.hidden = closed
    this.count.textContent = closed ? ` · ${this.rows.length}` : ""
    this.toggle.setAttribute("aria-expanded", String(!closed))
    this.view.requestMeasure()
  }

  private say(text: string) {
    this.note.textContent = text
    this.note.hidden = !text
  }

  private apply(changes: Edit[], isolate = true) {
    this.say("")
    if (!changes.length) return
    const lines = changes.map((c) => ({ ...c, insert: docText(c.insert) }))
    this.view.dispatch({ changes: lines, userEvent: "input.property", annotations: isolate ? isolateHistory.of("full") : [] })
  }

  /** Выйти в текст под таблицей. */
  private leave() {
    const { state } = this.view
    this.view.dispatch({ selection: EditorSelection.cursor(textStart(state, this.model.block?.to ?? -1)), scrollIntoView: true })
    this.view.focus()
  }

  private showRaw(prop?: Prop) {
    const at = prop?.valueFrom ?? this.model.block?.bodyFrom ?? 0
    this.view.dispatch({ effects: setRawProps.of(true), selection: EditorSelection.cursor(at) })
    this.view.focus()
  }

  /** Фокус в последнее значение (↑ из текста под таблицей, новое свойство). */
  focusLast() {
    const row = this.rows[this.rows.length - 1]
    if (!row || this.list.hidden) this.toggle.focus()
    else this.focusValue(row)
  }

  private focusValue(row: Row) {
    if (row.input) row.input.focus()
    else if (row.prop.kind === "text") this.edit(row)
    else row.value.querySelector<HTMLElement>("button")?.focus()
  }

  private onKey(e: KeyboardEvent) {
    if (e.isComposing || e.defaultPrevented) return
    const mod = e.ctrlKey || e.metaKey
    const target = e.target as HTMLElement
    const index = this.rows.findIndex((r) => r.dom.contains(target))
    const row = this.rows[index]
    if (mod && !e.altKey && (e.code === "KeyZ" || e.code === "KeyY")) {
      // Недописанное имя или тег отменяет само поле, записанное: история документа.
      const pending = target === this.draft || (target instanceof HTMLInputElement && !!target.value) || (row?.key === target && oneLine(target) !== row.prop.key)
      if (pending) return
      e.preventDefault()
      if (e.code === "KeyY" || e.shiftKey) redo(this.view)
      else undo(this.view)
    } else if (e.key === "Tab") {
      const all = [...this.dom.querySelectorAll<HTMLElement>("button, input, [data-ml-field]")].filter((x) => x.tabIndex >= 0 && x.getClientRects().length > 0)
      const next = all[all.indexOf(target) + (e.shiftKey ? -1 : 1)]
      e.preventDefault()
      if (next) next.focus()
      else this.leave()
    } else if (e.key === "Escape") {
      e.preventDefault()
      this.leave()
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && !e.shiftKey && !e.altKey && row) {
      e.preventDefault()
      const next = this.rows[index + (e.key === "ArrowUp" ? -1 : 1)]
      if (!next) {
        if (e.key === "ArrowDown") this.leave()
      } else if (target === row.key) next.key.focus()
      else this.focusValue(next)
    }
  }

  // ---------- строка ----------

  private makeRow(prop: Prop): Row {
    const row: Row = { prop, dom: el("div", "ml-props-row"), key: el("div", "ml-props-key"), value: el("div", "ml-props-value"), input: null, shown: "" }
    this.keyField(
      row.key,
      () => row.prop.key,
      (name) => {
        if (hasKey(this.model, name, row.prop)) return false
        this.apply(renameKey(row.prop, name))
        return true
      },
    )
    this.valueField(row)
    const del = button("ml-props-del", "×", () => {
      // С переводом строки после `---`: последнее свойство убирается вместе с блоком.
      const text = this.view.state.doc.sliceString(0, (this.model.block?.to ?? 0) + 1, "\n")
      this.apply(removeProp(text, this.model, row.prop))
    })
    del.setAttribute("data-ml-props-del", "")
    row.dom.append(row.key, row.value, del)
    this.renderRow(row)
    return row
  }

  private renderRow(row: Row) {
    const { prop } = row
    const { t } = this.host
    row.dom.dataset.mlProp = prop.key
    row.value.setAttribute("aria-label", prop.key)
    const del = row.dom.lastElementChild as HTMLElement
    del.title = t("props.delete", { name: prop.key })
    del.setAttribute("aria-label", del.title)
    if (row.key !== document.activeElement) row.key.textContent = prop.key
    if (row.value === document.activeElement && prop.kind === "text") {
      // Своя правка: текст уже тот; отмена или правка снаружи: заменить.
      if (oneLine(row.value) !== prop.text) {
        row.value.textContent = prop.text
        caretToEnd(row.value)
      }
      row.shown = ""
      return
    }
    const shown = JSON.stringify([prop.kind, prop.tags, prop.kind === "list" ? prop.items : prop.text])
    if (shown === row.shown) return
    row.shown = shown
    row.value.dataset.kind = prop.kind
    if (prop.kind === "list") return this.renderList(row)
    row.input = null
    if (prop.kind === "complex") {
      setEditable(row.value, false)
      row.value.replaceChildren(button("ml-props-complex", prop.text, () => this.showRaw(row.prop), t("props.complex")))
      return
    }
    const parts = segmentsOf(prop.text, this.host.wiki())
    const links = parts.some((p) => p.link)
    row.value.classList.toggle("ml-props-linked", links)
    // Со ссылкой: щелчок по ней открывает, правка: щелчок рядом или F2.
    setEditable(row.value, !links)
    row.value.replaceChildren(...parts.map((p) => (p.link ? this.linkButton(p.link, p.text, row) : document.createTextNode(p.text))))
  }

  private linkButton(link: NonNullable<Segment["link"]>, text: string, row: Row) {
    const b = button("ml-props-link", text, (e) => {
      e.stopPropagation()
      this.host.open(linkInfo(link), e.ctrlKey || e.metaKey)
    })
    b.title = link.url
    b.setAttribute("data-ml-props-link", link.url)
    b.addEventListener("keydown", (e) => {
      if (e.key !== "F2" || row.prop.kind !== "text") return
      e.preventDefault()
      this.edit(row)
    })
    return b
  }

  // ---------- значение ----------

  /** Начать правку значения текстом. */
  private edit(row: Row) {
    setEditable(row.value, true)
    row.value.textContent = row.prop.text
    row.value.focus()
    caretToEnd(row.value)
  }

  private valueField(row: Row) {
    const v = row.value
    /** Запись значения до правки: Esc возвращает её, кавычки остаются прежними. */
    let before: { raw: string; quote: Quote } | null = null
    let composing = false
    const raw = () => this.text.slice(row.prop.valueFrom, row.prop.valueTo)
    const write = () => {
      if (row.prop.kind !== "text") return
      const text = oneLine(v)
      if (text !== row.prop.text) this.apply(setText(row.prop, text, before?.quote ?? ""), false)
    }
    v.addEventListener("click", (e) => {
      if ((e.target as Element).closest("button")) return
      if (row.prop.kind === "text" && v !== document.activeElement) this.edit(row)
      else if (row.prop.kind === "list" && e.target === v) row.input?.focus()
    })
    v.addEventListener("focus", () => {
      before = { raw: raw(), quote: quoteOf(this.text, row.prop) }
    })
    v.addEventListener("blur", () => {
      composing = false
      before = null
      row.shown = ""
      // После обновления редактора: поле могли убрать вместе со строкой.
      setTimeout(() => this.rows.includes(row) && this.renderRow(row))
    })
    v.addEventListener("compositionstart", () => (composing = true))
    v.addEventListener("compositionend", () => {
      composing = false
      write()
    })
    v.addEventListener("input", () => {
      if (!composing) write()
    })
    v.addEventListener("keydown", (e) => {
      if (e.isComposing || v !== e.target) return
      if (e.key === "Enter") {
        e.preventDefault()
        this.add.focus()
      } else if (e.key === "Escape" && before && before.raw !== raw()) {
        this.apply(setRaw(row.prop, before.raw))
      }
    })
  }

  // ---------- имя ----------

  /** Поле имени: `commit` возвращает `false`, если имя занято. */
  private keyField(node: HTMLElement, current: () => string, commit: (name: string, byKey: boolean) => boolean) {
    const { t } = this.host
    setEditable(node, true)
    node.spellcheck = false
    node.setAttribute("aria-label", t("props.name"))
    const done = (byKey: boolean) => {
      const name = oneLine(node)
      if (!name || name === current()) node.textContent = current()
      else if (!commit(name, byKey)) {
        node.textContent = current()
        this.say(t("props.duplicate", { name }))
      }
    }
    node.addEventListener("blur", () => setTimeout(() => node.isConnected && done(false)))
    node.addEventListener("keydown", (e) => {
      if (e.isComposing) return
      if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && node === this.draft)) {
        e.preventDefault()
        const row = this.rows.find((r) => r.key === node)
        done(true)
        if (row) this.focusValue(row)
      } else if (e.key === "Escape") node.textContent = current()
    })
  }

  /** Новое свойство: в файл попадает, когда введено имя. */
  private startDraft() {
    if (this.draft) return this.draft.focus()
    const line = el("div", "ml-props-row")
    const key = el("div", "ml-props-key")
    key.dataset.placeholder = this.host.t("props.name")
    key.setAttribute("data-ml-props-draft", "")
    line.append(key, el("div", "ml-props-value"))
    this.draft = key
    const drop = () => {
      if (this.draft === key) this.draft = null
      line.remove()
    }
    this.keyField(
      key,
      () => "",
      (name, byKey) => {
        if (hasKey(this.model, name)) return false
        drop()
        this.apply(addProp(this.text, this.model, name))
        // Документ без frontmatter мог получить новый виджет: строку искать в том, что на экране.
        if (byKey) boxOf(this.view)?.focusLast()
        return true
      },
    )
    key.addEventListener("blur", () => setTimeout(() => key.isConnected && key !== document.activeElement && !oneLine(key) && drop()))
    this.dom.insertBefore(line, this.note)
    key.focus()
  }

  // ---------- список ----------

  private renderList(row: Row) {
    const { prop } = row
    const { t } = this.host
    setEditable(row.value, false)
    row.value.classList.remove("ml-props-linked")
    if (!row.input) {
      row.input = this.itemInput(row)
      row.value.replaceChildren(row.input)
    }
    row.input.placeholder = `+ ${t(prop.tags ? "props.tag" : "props.item")}`
    row.input.setAttribute("aria-label", t(prop.tags ? "props.addTag" : "props.addItem"))
    row.value.querySelectorAll(".ml-props-chip").forEach((c) => c.remove())
    prop.items.forEach((text, i) => {
      const chip = el("span", "ml-props-chip")
      if (prop.tags) {
        const b = button("", text, () => this.host.searchTag(text))
        b.title = t("props.findTag")
        b.setAttribute("data-ml-tag", text)
        chip.append(b)
      } else {
        const label = el("span", "")
        label.append(...segmentsOf(text, this.host.wiki()).map((p) => (p.link ? this.linkButton(p.link, p.text, row) : document.createTextNode(p.text))))
        chip.append(label)
      }
      chip.append(button("ml-props-chip-del", "×", () => this.apply(removeItem(this.text, row.prop, i)), t("props.removeItem", { name: text })))
      row.value.insertBefore(chip, row.input)
    })
  }

  private itemInput(row: Row) {
    const input = el("input", "ml-props-input")
    const menu = el("div", "ml-props-menu")
    menu.setAttribute("role", "listbox")
    let known: { tag: string; count: number }[] = []
    let active = -1
    const close = () => {
      menu.remove()
      active = -1
    }
    const add = (text: string) => {
      input.value = ""
      close()
      this.apply(addItems(this.text, row.prop, row.prop.tags ? text.split(",").map((s) => s.trim().replace(/^#/, "")) : [text.trim()]))
    }
    const show = () => {
      const q = input.value.trim().replace(/^#/, "").toLocaleLowerCase()
      const have = new Set(row.prop.items.map((x) => x.toLocaleLowerCase()))
      const found = known.filter((k) => k.tag.toLocaleLowerCase().includes(q) && !have.has(k.tag.toLocaleLowerCase())).slice(0, 50)
      if (!found.length || document.activeElement !== input) return close()
      menu.replaceChildren(
        ...found.map((k, i) => {
          const b = button("", k.tag, () => add(k.tag))
          b.tabIndex = -1
          b.setAttribute("role", "option")
          b.setAttribute("aria-selected", String(i === active))
          b.append(el("span", "", String(k.count)))
          return b
        }),
      )
      row.value.append(menu)
      menu.children[active]?.scrollIntoView({ block: "nearest" })
    }
    input.addEventListener("focus", () => {
      if (!row.prop.tags) return
      this.host.tags().then(
        (tags) => {
          known = tags
          show()
        },
        () => {},
      )
    })
    input.addEventListener("input", () => {
      active = -1
      show()
    })
    input.addEventListener("blur", () => {
      close()
      // Набранное, но не подтверждённое не теряется.
      setTimeout(() => input.isConnected && input.value.trim() && add(input.value))
    })
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return
      const open = menu.isConnected
      if (e.key === "Enter") {
        e.preventDefault()
        if (active >= 0) menu.querySelectorAll("button")[active]?.click()
        else if (input.value.trim()) add(input.value)
        else this.add.focus()
      } else if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault()
        const n = menu.children.length
        active = e.key === "ArrowDown" ? (active + 1) % n : (active <= 0 ? n : active) - 1
        show()
      } else if (e.key === "Escape" && (open || input.value)) {
        e.preventDefault()
        input.value = ""
        close()
      }
    })
    return input
  }
}

const boxesOf = new WeakMap<HTMLElement, PropsBox>()

/** Таблица свойств, которая сейчас на экране в этом виде. */
function boxOf(view: EditorView): PropsBox | undefined {
  const dom = view.contentDOM.querySelector<HTMLElement>("[data-ml-props]")
  return dom ? boxesOf.get(dom) : undefined
}

class PropsWidget extends WidgetType {
  source: string
  model: Properties
  constructor(source: string, model: Properties) {
    super()
    this.source = source
    this.model = model
  }
  eq(other: PropsWidget) {
    return other.source === this.source && !other.model.block === !this.model.block
  }
  /** Текст для правок: блок целиком; без frontmatter важен только BOM в начале. */
  private text(view: EditorView) {
    return this.model.block ? this.source : view.state.sliceDoc(0, 1)
  }
  toDOM(view: EditorView) {
    const box = new PropsBox(view, this.text(view), this.model)
    boxesOf.set(box.dom, box)
    return box.dom
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const box = boxesOf.get(dom)
    if (!box) return false
    box.update(this.text(view), this.model)
    return true
  }
  destroy(dom: HTMLElement) {
    boxesOf.get(dom)?.destroy()
  }
  ignoreEvent() {
    return true
  }
  get estimatedHeight() {
    return this.model.block ? (this.model.props.length + 2) * 30 : 30
  }
}

class ErrorWidget extends WidgetType {
  text: string
  constructor(text: string) {
    super()
    this.text = text
  }
  eq(other: ErrorWidget) {
    return other.text === this.text
  }
  toDOM() {
    const p = el("p", "ml-props-error", this.text)
    p.setAttribute("data-ml-props-error", "")
    return p
  }
}

// ---------- курсор и край таблицы ----------

/** Конец таблицы, под которой оказался курсор (там его не видно, а набор испортил бы YAML). */
function stuckAt(state: EditorState): number | null {
  const { to } = state.field(propsField)
  const main = state.selection.main
  return to !== null && main.empty && main.head <= to && main.head !== textStart(state, to) ? to : null
}

const cursorOut = EditorView.updateListener.of((u) => {
  if (!u.transactions.length || stuckAt(u.state) === null) return
  setTimeout(() => {
    if (!u.view.dom.isConnected) return
    const to = stuckAt(u.view.state)
    if (to !== null) u.view.dispatch({ selection: EditorSelection.cursor(textStart(u.view.state, to)) })
  })
})

/** Набор и удаление у края таблицы не портят закрывающую `---`. */
const guard = EditorState.transactionFilter.of((tr) => {
  const to = tr.startState.field(propsField, false)?.to ?? null
  if (to === null || !tr.docChanged || tr.isUserEvent("input.property")) return tr
  let start = Infinity
  let end = 0
  let text = ""
  tr.changes.iterChanges((from, till, _a, _b, insert) => {
    if (from >= start) return
    start = from
    end = till
    text = insert.sliceString(0, 1)
  })
  if (start > to) return tr
  // Backspace в начале текста: перевод строки после `---` остаётся.
  if (tr.isUserEvent("delete")) return []
  // Под таблицей нет строки: набранный текст начинается с новой.
  if (tr.isUserEvent("input") && start === end && start === tr.startState.doc.length && text !== "\n") {
    return [tr, { changes: { from: to, insert: tr.startState.lineBreak }, sequential: true }]
  }
  return tr
})

/** Под таблицей нет ни одной строки: поставить курсор негде, набор начинает новую. */
const firstLine = EditorView.domEventHandlers({
  keydown(e, view) {
    const { state } = view
    const main = state.selection.main
    if (state.field(propsField).to !== state.doc.length || !main.empty || main.head !== state.doc.length) return false
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || (e.key.length !== 1 && e.key !== "Enter")) return false
    view.dispatch(state.replaceSelection(state.lineBreak + (e.key === "Enter" ? "" : e.key)), { userEvent: "input.type", scrollIntoView: true })
    return true
  },
})

/** ↑ с первой строки текста: в последнее свойство. */
function up(view: EditorView): boolean {
  const { state } = view
  const { to } = state.field(propsField)
  const { main, ranges } = state.selection
  if (to === null || !main.empty || ranges.length > 1) return false
  const line = state.doc.lineAt(main.head)
  if (line.from > textStart(state, to)) return false
  const next = view.moveVertically(main, false).head
  // Строка перенесена на несколько: сначала курсор поднимается внутри неё.
  if (next >= line.from && next < main.head && view.coordsAtPos(next)!.top < view.coordsAtPos(main.head)!.top) return false
  boxOf(view)?.focusLast()
  return true
}

export function editableProps(host: PropsHost): Extension {
  return [propsHost.of(host), propsField, cursorOut, guard, firstLine, Prec.high(keymap.of([{ key: "ArrowUp", run: up }]))]
}
