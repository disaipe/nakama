import assert from "node:assert/strict"
import { test } from "node:test"

import { formatField, parseDoc, readFields, renderDoc, setFields } from "../src/queue/frontmatter.ts"

const SAMPLE = [
  "---",
  "id: T17",
  "title: Экспорт истории в CSV",
  "status: ready            # backlog | ready | running",
  "role: coder",
  "agent:",
  "parents: [T15, T16]",
  "",
  "# ручной комментарий",
  "attempts:",
  "  - n: 1",
  "    agent: claude-code",
  "    started: 2026-12-10T19:05:00+03:00",
  "    outcome: review",
  "waiting: null",
  "extra: \"a: b\"",
  "---",
  "",
  "## Постановка",
  "текст",
  "",
].join("\n")

test("frontmatter: разбор полей подмножества YAML", () => {
  const f = readFields(parseDoc(SAMPLE))
  assert.equal(f.id, "T17")
  assert.equal(f.title, "Экспорт истории в CSV")
  assert.equal(f.status, "ready")
  assert.equal(f.agent, null)
  assert.deepEqual(f.parents, ["T15", "T16"])
  assert.deepEqual(f.attempts, [{ n: 1, agent: "claude-code", started: "2026-12-10T19:05:00+03:00", outcome: "review" }])
  assert.equal(f.waiting, null)
  assert.equal(f.extra, "a: b")
})

test("frontmatter: без правок текст тот же байт в байт (LF, CRLF, BOM)", () => {
  for (const text of [SAMPLE, SAMPLE.replace(/\n/g, "\r\n"), "\uFEFF" + SAMPLE.replace(/\n/g, "\r\n"), "без frontmatter\n", ""]) {
    assert.equal(renderDoc(parseDoc(text)), text)
    assert.equal(setFields(text, {}), text)
  }
})

test("frontmatter: то же значение не трогает строку (комментарий и пробелы остаются)", () => {
  assert.equal(setFields(SAMPLE, { status: "ready", parents: ["T15", "T16"], id: "T17" }), SAMPLE)
})

test("frontmatter: правка скаляра сохраняет комментарий строки, остальное байт в байт", () => {
  const out = setFields(SAMPLE, { status: "running" })
  assert.equal(out, SAMPLE.replace("status: ready            #", "status: running            #"))
})

test("frontmatter: CRLF и BOM сохраняются, новые строки получают CRLF", () => {
  const crlf = "\uFEFF" + SAMPLE.replace(/\n/g, "\r\n")
  const out = setFields(crlf, { waiting: "разрешение: bun add", priority: 2 })
  assert.ok(out.startsWith("\uFEFF---\r\n"))
  assert.ok(!/[^\r]\n/.test(out), "все переводы строки CRLF")
  assert.ok(out.includes("waiting: \"разрешение: bun add\"\r\n"))
  assert.ok(out.includes("extra: \"a: b\"\r\npriority: 2\r\n---\r\n"))
  assert.deepEqual(readFields(parseDoc(out)).waiting, "разрешение: bun add")
})

test("frontmatter: блок-список заменяется целиком, соседние строки не меняются", () => {
  const out = setFields(SAMPLE, {
    attempts: [
      { n: 1, agent: "claude-code", outcome: "complete" },
      { n: 2, agent: "pi", model: "anthropic/claude-haiku-4-5" },
    ],
  })
  assert.ok(out.includes("# ручной комментарий\nattempts:\n  - n: 1\n    agent: claude-code\n    outcome: complete\n  - n: 2\n    agent: pi\n    model: anthropic/claude-haiku-4-5\nwaiting: null\n"))
  assert.deepEqual(readFields(parseDoc(out)).attempts, [
    { n: 1, agent: "claude-code", outcome: "complete" },
    { n: 2, agent: "pi", model: "anthropic/claude-haiku-4-5" },
  ])
  assert.ok(out.endsWith("---\n\n## Постановка\nтекст\n"))
})

test("frontmatter: удаление поля и файл без frontmatter", () => {
  assert.ok(!setFields(SAMPLE, { extra: undefined }).includes("extra"))
  assert.equal(setFields("текст\r\n", { id: "T1" }), "---\r\nid: T1\r\n---\r\nтекст\r\n")
})

test("frontmatter: строки, похожие на другие типы, в кавычках и читаются обратно", () => {
  for (const v of ["true", "null", "42", "- x", "a # b", "[x]", "", " lead", "кавычка \"x\"", "1.5"]) {
    const out = setFields("---\n---\n", { v })
    assert.equal(readFields(parseDoc(out)).v, v, `значение ${JSON.stringify(v)} в ${out}`)
  }
  assert.deepEqual(formatField("parents", []), ["parents: []"])
  const list = setFields("---\n---\n", { xs: ["a, b", "c"] })
  assert.deepEqual(readFields(parseDoc(list)).xs, ["a, b", "c"])
})

test("frontmatter: блок-список без отступа и словарь", () => {
  const f = readFields(parseDoc("---\nparents:\n- T1\n- T2\nwaiting:\n  kind: question\n  text: что делать?\n---\n"))
  assert.deepEqual(f.parents, ["T1", "T2"])
  assert.deepEqual(f.waiting, { kind: "question", text: "что делать?" })
})
