import { test } from "node:test"
import assert from "node:assert/strict"

import { compileFind, findInText, FIND_OPTIONS_DEFAULT as D } from "../../../packages/plugin-api/src/find.ts"

const all = (text: string, query: string, o = {}) => {
  const re = compileFind(query, { ...D, ...o })
  if (!(re instanceof RegExp)) return re
  return findInText(text, re).map((m) => text.slice(m.start, m.end))
}

test("без учёта регистра по умолчанию; спецсимволы запроса — буквально", () => {
  assert.deepEqual(all("Foo foo FOO", "foo"), ["Foo", "foo", "FOO"])
  assert.deepEqual(all("a.b axb", "a.b"), ["a.b"])
  assert.equal(compileFind("", D), null)
})

test("с учётом регистра", () => {
  assert.deepEqual(all("Foo foo", "foo", { caseSensitive: true }), ["foo"])
})

test("слово целиком — и для кириллицы", () => {
  assert.deepEqual(all("cat concat cat_x cat.", "cat", { wholeWord: true }), ["cat", "cat"])
  assert.deepEqual(all("кот котик кот", "кот", { wholeWord: true }), ["кот", "кот"])
})

test("регулярное выражение; ошибка — Error; пустые совпадения пропускаются", () => {
  assert.deepEqual(all("a1 b22 c", "\\d+", { regex: true }), ["1", "22"])
  assert.ok(compileFind("(", { ...D, regex: true }) instanceof Error)
  assert.deepEqual(all("abc", "x*", { regex: true }), [])
})
