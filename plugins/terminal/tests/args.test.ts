import { test } from "node:test"
import assert from "node:assert/strict"

import { formatEnv, joinArgs, parseEnv, quoteArg, splitArgs } from "../src/args.ts"

test("splitArgs: пробелы, кавычки, экранирование", () => {
  assert.deepEqual(splitArgs(""), [])
  assert.deepEqual(splitArgs("  -l   -i "), ["-l", "-i"])
  assert.deepEqual(splitArgs(`-c 'echo "hi there"'`), ["-c", 'echo "hi there"'])
  assert.deepEqual(splitArgs(`a "b c" d\\ e ''`), ["a", "b c", "d e", ""])
  assert.deepEqual(splitArgs(`"x\\"y" 'a\\b'`), ['x"y', "a\\b"])
})

test("joinArgs ↔ splitArgs", () => {
  const args = ["-c", "echo 'one' two", "", "~/dir", "a$b"]
  assert.deepEqual(splitArgs(joinArgs(args)), args)
  assert.equal(quoteArg("plain-word_1.2"), "plain-word_1.2")
  assert.equal(quoteArg("it's"), `'it'\\''s'`)
})

test("parseEnv: строки KEY=value, ошибки по номерам строк", () => {
  const { env, bad } = parseEnv("FOO=1\n\n BAR = x=y \n1BAD=2\nnoeq\nEMPTY=\r")
  assert.deepEqual(env, { FOO: "1", BAR: " x=y ", EMPTY: "" })
  assert.deepEqual(bad, [4, 5])
  assert.equal(formatEnv({ A: "1", B: "two words" }), "A=1\nB=two words")
  // Пробел в конце значения значим и переживает показ в поле и сохранение.
  const ps1 = { PS1: "$ ", X: "  a  " }
  assert.deepEqual(parseEnv(formatEnv(ps1)).env, ps1)
})
