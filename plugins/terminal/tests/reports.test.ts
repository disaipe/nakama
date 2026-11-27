import assert from "node:assert/strict"
import { test } from "node:test"

import { isTerminalReport } from "../src/reports.ts"

test("ответы терминала узнаются, нажатия клавиш — нет", () => {
  // То, что xterm.js отвечал tmux в живом прогоне, и другие отчёты.
  for (const r of [
    "\x1b[?1;2c",
    "\x1b[>0;276;0c",
    "\x1b[?1;2c\x1b[>0;276;0c",
    "\x1b[12;5R",
    "\x1b[0n",
    "\x1b[?2004;2$y",
    "\x1b]11;rgb:1f1f/1f1f/1f1f\x1b\\",
    "\x1b]10;rgb:ffff/ffff/ffff\x07",
    "\x1bP>|xterm.js(5.5.0)\x1b\\",
    "\x1b[8;24;80t",
  ]) {
    assert.equal(isTerminalReport(r), true, JSON.stringify(r))
  }
  for (const k of ["a", "ls\r", "\x1b[A", "\x1b[1;5C", "\x1b", "\x1b[I", "\x1b[O", "\x1b[200~text\x1b[201~", "1;2c", "", "\x1b[?1;2cx"]) {
    assert.equal(isTerminalReport(k), false, JSON.stringify(k))
  }
})
