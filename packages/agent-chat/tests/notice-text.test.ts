import assert from "node:assert/strict"
import { test } from "node:test"

import { hardBreaks, looksPreformatted, splitNotice } from "../src/notice-text.ts"

test("ответ команды: Markdown или псевдографика как есть; первая строка это команда", () => {
  assert.ok(!looksPreformatted("📊 **Hermes Gateway Status**\n\n**Session ID:** `x`"))
  assert.ok(looksPreformatted("+----------------------+\n|  (^_^) Scheduled Tasks |\n+----------------------+"))
  assert.ok(looksPreformatted("Commands:\n    /cron list"))
  assert.ok(looksPreformatted("curator: ENABLED\n  runs: 5") === false)
  assert.deepEqual(splitNotice("/status\n**ok**"), { command: "/status", body: "**ok**" })
  assert.deepEqual(splitNotice("/compress is not supported in nakama yet."), { command: "/compress is not supported in nakama yet.", body: "" })
  assert.deepEqual(splitNotice("Planning: x"), { command: null, body: "Planning: x" })
})

test("переносы строк ответа команды сохраняются, блоки кода и абзацы как есть", () => {
  assert.equal(hardBreaks("**ID:** x\n**Model:** y\n\nabzac"), "**ID:** x  \n**Model:** y\n\nabzac")
  assert.equal(hardBreaks("a\n```\nb\nc\n```"), "a\n```\nb\nc\n```", "перед блоком кода перенос не нужен")
})
