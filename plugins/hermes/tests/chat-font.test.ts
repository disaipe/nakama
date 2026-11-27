import assert from "node:assert/strict"
import { test } from "node:test"

import { chatFontSize, chatFontVars } from "../src/chat-font.ts"

test("шрифт чата: свой размер в пределах 11–24, без своего — null (размер приложения)", () => {
  assert.equal(chatFontSize(16), 16)
  assert.equal(chatFontSize(15.6), 16)
  assert.equal(chatFontSize(3), 11)
  assert.equal(chatFontSize(100), 24)
  assert.equal(chatFontSize("18"), null)
  assert.equal(chatFontSize(Number.NaN), null)
  assert.equal(chatFontSize(undefined), null)
  assert.equal(chatFontSize(null), null)
})

test("шрифт чата: шрифт приложения не задаёт семейство, неизвестное значение — как приложение", () => {
  assert.deepEqual(chatFontVars(14, "app"), { "--hm-chat-size": "14px" })
  assert.deepEqual(chatFontVars(14, "comic"), { "--hm-chat-size": "14px" })
  assert.match(chatFontVars(18, "mono")["--hm-chat-font"], /monospace$/)
  assert.match(chatFontVars(18, "serif")["--hm-chat-font"], /serif$/)
  assert.equal(chatFontVars(18, "serif")["--hm-chat-size"], "18px")
})

test("шрифт чата: без своего размера переменная не задаётся — CSS берёт размер приложения", () => {
  assert.deepEqual(chatFontVars(null, "app"), {})
  assert.deepEqual(Object.keys(chatFontVars(null, "mono")), ["--hm-chat-font"])
})
