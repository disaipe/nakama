/**
 * Отмена правок (Ctrl+Z) в текстовых полях: своя история вместо встроенной WebKitGTK. Встроенная
 * в окне приложения не работает, а у полей React её сбрасывает любая подстановка текста кодом
 * (автодополнение, очистка после отправки). Ядро ставит обработчик один раз на окно
 * (`installTextUndo`), и отмену получают все `<textarea>` и текстовые `<input>` ядра и плагинов.
 *
 * Клавиши по физической клавише, в любой раскладке: Ctrl+Z: отменить; Ctrl+Shift+Z, Ctrl+Y:
 * вернуть. Набор подряд отменяется кусками: по словам и паузам, вставка и удаление выделенного:
 * отдельными шагами. Текст, подставленный кодом, отменяется к виду до подстановки.
 *
 * Поле со своей историей (редактор, терминал) помечается `data-native-undo` (или лежит внутри
 * такого элемента); `[data-capture-keys]` (терминал: Ctrl+Z уходит программе) не трогается.
 * Обработчик поля, который сам занялся Ctrl+Z, зовёт `preventDefault()`: общая история молчит.
 */

/** Текст поля и выделение. */
export interface TextSnapshot {
  value: string
  start: number
  end: number
}

/** Вид правки: подряд идущие правки одного вида сливаются в один шаг. */
export type EditKind = "insert" | "delete" | "other"

/** Пауза в наборе, после которой начинается новый шаг. */
export const GROUP_PAUSE_MS = 1000
/** Шагов в истории поля не больше. */
export const HISTORY_LIMIT = 200

/** Вид правки по `InputEvent.inputType`. */
export function editKind(inputType: string): EditKind {
  if (inputType === "insertText" || inputType === "insertCompositionText") return "insert"
  if (inputType === "deleteContentBackward" || inputType === "deleteContentForward") return "delete"
  return "other"
}

const isSpace = (s: string) => /^\s+$/.test(s)

/** История одного поля. Чистая логика: время и снимки поля передаёт вызывающий. */
export class TextHistory {
  private done: TextSnapshot[] = []
  private undone: TextSnapshot[] = []
  /** Каким поле было после последней известной правки (своей или отмены). */
  private current: TextSnapshot
  private kind: EditKind | null = null
  private at = 0
  private lastData = ""

  constructor(initial: TextSnapshot) {
    this.current = initial
  }

  /** Пользователь сейчас изменит поле; `field`: поле до правки. */
  before(field: TextSnapshot, kind: EditKind, data: string | null, now: number) {
    const changedByCode = field.value !== this.current.value
    // Текст подставили кодом: вид до подстановки становится отдельным шагом.
    if (changedByCode) this.push(this.current)
    const caretStayed = field.start === this.current.end && field.end === this.current.end
    let merge = !changedByCode && caretStayed && kind !== "other" && kind === this.kind && now - this.at < GROUP_PAUSE_MS
    // Пробел после слова начинает новый шаг: Ctrl+Z отменяет по словам.
    if (merge && kind === "insert" && data && isSpace(data) && !isSpace(this.lastData)) merge = false
    if (!merge) this.push(field)
    this.undone = []
    this.kind = kind
    this.at = now
    this.lastData = data ?? ""
  }

  /** Поле после правки пользователя. */
  after(field: TextSnapshot) {
    this.current = field
  }

  /** Ctrl+Z: каким сделать поле; `null`: отменять нечего. */
  undo(field: TextSnapshot): TextSnapshot | null {
    let target: TextSnapshot | undefined
    if (field.value !== this.current.value) target = this.current // отменить подстановку кодом
    else while ((target = this.done.pop()) && target.value === field.value);
    if (!target) return null
    this.undone.push(field)
    return this.moved(target)
  }

  /** Ctrl+Shift+Z / Ctrl+Y: вернуть отменённое; `null`: нечего (или поле с тех пор изменили кодом). */
  redo(field: TextSnapshot): TextSnapshot | null {
    if (field.value !== this.current.value) {
      this.undone = []
      return null
    }
    const target = this.undone.pop()
    if (!target) return null
    this.push(field)
    return this.moved(target)
  }

  private moved(target: TextSnapshot): TextSnapshot {
    this.current = target
    this.kind = null
    return target
  }

  private push(s: TextSnapshot) {
    const top = this.done[this.done.length - 1]
    if (top && top.value === s.value) return
    this.done.push(s)
    if (this.done.length > HISTORY_LIMIT) this.done.shift()
  }
}

type Field = HTMLTextAreaElement | HTMLInputElement

const histories = new WeakMap<Field, TextHistory>()
const TEXT_INPUTS = new Set(["text", "search", "url", "email", "tel"])
let applying = false
let installed: (() => void) | null = null

function fieldOf(target: EventTarget | null): Field | null {
  const el = target as Field | null
  if (!el || !(el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUTS.has((el as HTMLInputElement).type)))) return null
  if (el.readOnly || el.disabled || el.closest("[data-native-undo], [data-capture-keys]")) return null
  return el
}

const snapshot = (el: Field): TextSnapshot => ({ value: el.value, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length })

/** Записать значение так, чтобы React и обработчики `input` увидели правку. */
function write(el: Field, s: TextSnapshot, inputType: string) {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  applying = true
  try {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, s.value)
    el.setSelectionRange(s.start, s.end)
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }))
  } finally {
    applying = false
  }
}

function step(el: Field, redo: boolean) {
  const h = histories.get(el)
  const field = snapshot(el)
  const target = h && (redo ? h.redo(field) : h.undo(field))
  if (target) write(el, target, redo ? "historyRedo" : "historyUndo")
}

/** Поставить общую отмену на окно (ядро, один раз). Возвращает снятие. */
export function installTextUndo(win: Window = window): () => void {
  if (installed) return installed
  const onBeforeInput = (e: InputEvent) => {
    const el = fieldOf(e.target)
    if (!el || applying) return
    // «Отменить» из меню поля: тоже своя история.
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault()
      step(el, e.inputType === "historyRedo")
      return
    }
    const field = snapshot(el)
    let h = histories.get(el)
    if (!h) histories.set(el, (h = new TextHistory(field)))
    h.before(field, editKind(e.inputType), e.data, Date.now())
  }
  const onInput = (e: Event) => {
    const el = fieldOf(e.target)
    if (!el || applying) return
    histories.get(el)?.after(snapshot(el))
  }
  // После обработчиков поля (всплытие до окна): кто занялся клавишей сам, зовёт preventDefault.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey)) return
    if (e.code !== "KeyZ" && e.code !== "KeyY") return
    const el = fieldOf(e.target)
    if (!el) return
    e.preventDefault()
    step(el, e.code === "KeyY" || e.shiftKey)
  }
  win.addEventListener("beforeinput", onBeforeInput, true)
  win.addEventListener("input", onInput, true)
  win.addEventListener("keydown", onKeyDown)
  installed = () => {
    win.removeEventListener("beforeinput", onBeforeInput, true)
    win.removeEventListener("input", onInput, true)
    win.removeEventListener("keydown", onKeyDown)
    installed = null
  }
  return installed
}

/**
 * Забыть историю поля: следующее Ctrl+Z не вернёт прежний текст. Для поля, которое очищают
 * намеренно (сообщение ушло агенту).
 */
export function forgetTextUndo(el: Element | null | undefined) {
  if (el) histories.delete(el as Field)
}
