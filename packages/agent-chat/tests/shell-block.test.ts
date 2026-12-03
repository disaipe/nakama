import assert from "node:assert/strict"
import { test } from "node:test"

import { isShellBlock, shellCommand } from "../src/shell-block.ts"

test("языки оболочки, регистр не важен", () => {
  for (const lang of ["bash", "sh", "Shell", "zsh", "fish", "console"]) assert.equal(isShellBlock(lang), true, lang)
  for (const lang of ["", "ts", "python", "json", "text"]) assert.equal(isShellBlock(lang), false, lang)
})

test("обычный блок: как есть, без пустых строк по краям", () => {
  assert.equal(shellCommand("npm run build -w plugins/terminal\n", "bash"), "npm run build -w plugins/terminal")
  assert.equal(shellCommand("\ncd /tmp\nls -la\n\n", "sh"), "cd /tmp\nls -la")
})

test("приглашение $ срезается, только если оно у каждой строки", () => {
  assert.equal(shellCommand("$ cd /tmp\n$ ls", "bash"), "cd /tmp\nls")
  assert.equal(shellCommand("echo $ HOME\n$ ls", "bash"), "echo $ HOME\n$ ls")
})

test("сеанс console: только команды и их продолжения, вывод пропускается", () => {
  const code = "$ git status\nOn branch master\nnothing to commit\n$ npm run build \\\n  -w plugins/terminal\nbuilt in 1s"
  assert.equal(shellCommand(code, "console"), "git status\nnpm run build \\\n  -w plugins/terminal")
})

test("console без приглашений: весь текст", () => {
  assert.equal(shellCommand("make test", "console"), "make test")
})

test("CRLF превращается в переводы строк", () => {
  assert.equal(shellCommand("a\r\nb\r\n", "bash"), "a\nb")
})
