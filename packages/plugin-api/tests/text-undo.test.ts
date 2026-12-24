// Тесты src/text-undo.ts: история отмены текстового поля.
import assert from "node:assert/strict"
import { test } from "node:test"

import { editKind, GROUP_PAUSE_MS, HISTORY_LIMIT, TextHistory, type TextSnapshot } from "../src/text-undo.ts"

const at = (value: string, caret = value.length): TextSnapshot => ({ value, start: caret, end: caret })

/** Поле с историей: набор и удаление как в браузере (beforeinput → правка → input). */
function field(initial = "") {
  let s = at(initial)
  let now = 1000
  const h = new TextHistory(s)
  const edit = (inputType: string, data: string | null, next: TextSnapshot) => {
    h.before(s, editKind(inputType), data, now)
    s = next
    h.after(s)
  }
  return {
    h,
    get value() {
      return s.value
    },
    get caret() {
      return s.start
    },
    wait: (ms: number) => void (now += ms),
    type(text: string) {
      for (const ch of text) {
        const v = s.value.slice(0, s.start) + ch + s.value.slice(s.end)
        edit("insertText", ch, at(v, s.start + 1))
        now += 50
      }
    },
    backspace(n = 1) {
      for (let i = 0; i < n; i++) {
        edit("deleteContentBackward", null, at(s.value.slice(0, s.start - 1) + s.value.slice(s.start), s.start - 1))
        now += 50
      }
    },
    paste(text: string) {
      edit("insertFromPaste", null, at(s.value.slice(0, s.start) + text + s.value.slice(s.end), s.start + text.length))
    },
    /** Текст подставлен кодом (автодополнение, очистка): событий ввода нет. */
    setByCode(value: string) {
      s = at(value)
    },
    moveCaret(pos: number) {
      s = at(s.value, pos)
    },
    undo() {
      const t = h.undo(s)
      if (t) s = t
      return t !== null
    },
    redo() {
      const t = h.redo(s)
      if (t) s = t
      return t !== null
    },
  }
}

test("набор подряд отменяется по словам, курсор встаёт на место правки", () => {
  const f = field()
  f.type("hello world")
  assert.ok(f.undo())
  assert.equal(f.value, "hello")
  assert.equal(f.caret, 5)
  assert.ok(f.undo())
  assert.equal(f.value, "")
  assert.equal(f.undo(), false)
})

test("пауза и перенос курсора начинают новый шаг", () => {
  const f = field()
  f.type("abc")
  f.wait(GROUP_PAUSE_MS + 1)
  f.type("def")
  f.moveCaret(0)
  f.type("X")
  f.undo()
  assert.equal(f.value, "abcdef")
  f.undo()
  assert.equal(f.value, "abc")
  f.undo()
  assert.equal(f.value, "")
})

test("удаление и вставка: свои шаги, отдельно от набора", () => {
  const f = field()
  f.type("one")
  f.backspace(2)
  f.paste("PASTE")
  assert.equal(f.value, "oPASTE")
  f.undo()
  assert.equal(f.value, "o")
  f.undo()
  assert.equal(f.value, "one")
  f.undo()
  assert.equal(f.value, "")
})

test("вернуть отменённое; новая правка обнуляет возврат", () => {
  const f = field()
  f.type("a b")
  f.undo()
  f.undo()
  assert.equal(f.value, "")
  assert.ok(f.redo())
  assert.equal(f.value, "a")
  assert.ok(f.redo())
  assert.equal(f.value, "a b")
  assert.equal(f.redo(), false)
  f.undo()
  f.type("c")
  assert.equal(f.redo(), false)
  assert.equal(f.value, "ac")
})

test("текст, подставленный кодом, отменяется к виду до подстановки", () => {
  const f = field()
  f.type("/he")
  f.setByCode("/help ")
  assert.ok(f.undo())
  assert.equal(f.value, "/he")
  // Подстановка, потом набор: сначала набор, затем подстановка, затем набранное до неё.
  f.setByCode("/help ")
  f.type("x")
  f.undo()
  assert.equal(f.value, "/help ")
  f.undo()
  assert.equal(f.value, "/he")
  f.undo()
  assert.equal(f.value, "")
})

test("возврат после правки кодом не применяет старое", () => {
  const f = field()
  f.type("abc")
  f.undo()
  f.setByCode("zzz")
  assert.equal(f.redo(), false)
  assert.equal(f.value, "zzz")
})

test("история не растёт без предела", () => {
  const f = field()
  for (let i = 0; i < HISTORY_LIMIT + 50; i++) {
    f.paste("x")
  }
  let n = 0
  while (f.undo()) n++
  assert.equal(n, HISTORY_LIMIT)
})

test("вид правки по inputType", () => {
  assert.equal(editKind("insertText"), "insert")
  assert.equal(editKind("insertCompositionText"), "insert")
  assert.equal(editKind("deleteContentBackward"), "delete")
  assert.equal(editKind("insertFromPaste"), "other")
  assert.equal(editKind("deleteByCut"), "other")
  assert.equal(editKind("insertLineBreak"), "other")
})
