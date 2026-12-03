import assert from "node:assert/strict"
import { test } from "node:test"

import { splitPreviews } from "../src/chat-model.ts"
import { lineMedia, mediaActions, mediaFolder, mediaFromHref, mediaKind, mediaName, mediaPaths, renderMediaTags } from "../src/media.ts"

// Формы из настоящих ответов агента (state.db пользователя).
const REPORT = "/home/me/Dev/my-project/.scratch/review/my-project/develop/2026-11-26T12-05-44/report.md"

test("renderMediaTags: строка директивы → ссылка #media:", () => {
  const out = renderMediaTags(`Что делаем по п. 1–5?\n\nMEDIA:${REPORT}`)
  assert.equal(out, `Что делаем по п. 1–5?\n\n[report.md](#media:${encodeURIComponent(REPORT)})`)
  assert.equal(mediaFromHref(`#media:${encodeURIComponent(REPORT)}`), REPORT)
})

test("renderMediaTags: внутри текста, точка предложения остаётся снаружи; пробелы в имени", () => {
  assert.equal(renderMediaTags("см. MEDIA:/tmp/a.pdf. Дальше"), `см. [a.pdf](#media:${encodeURIComponent("/tmp/a.pdf")}). Дальше`)
  assert.deepEqual(mediaPaths("- MEDIA:/tmp/My Report.xlsx и ещё"), ["/tmp/My Report.xlsx"])
  assert.deepEqual(mediaPaths("MEDIA:'/tmp/stop!.md'"), ["/tmp/stop!.md"])
})

test("renderMediaTags: в коде описание директивы, не файл; не путь как есть", () => {
  const prose = "добавлять строку `MEDIA:<путь к report.md>`, чтобы отчёт открывался"
  assert.equal(renderMediaTags(prose), prose)
  const fence = "```\nMEDIA:/tmp/a.png\n```\nMEDIA:/tmp/b.png"
  assert.deepEqual(mediaPaths(fence), ["/tmp/b.png"])
  assert.equal(renderMediaTags("MEDIA:..."), "MEDIA:...")
  assert.equal(renderMediaTags("без директив"), "без директив")
})

test("mediaKind / mediaName / mediaFolder", () => {
  assert.equal(mediaKind("/a/shot.PNG"), "image")
  assert.equal(mediaKind("/a/w.html"), "html")
  assert.equal(mediaKind(REPORT), "file")
  assert.equal(mediaName(REPORT), "report.md")
  assert.equal(mediaFolder(REPORT), REPORT.slice(0, -"/report.md".length))
  assert.equal(mediaFromHref("https://x"), null)
})

test("lineMedia и splitPreviews: строка-директива отдельной карточкой, в тексте ссылкой", () => {
  assert.equal(lineMedia(`MEDIA:${REPORT}`), REPORT)
  assert.equal(lineMedia("- MEDIA:/tmp/a.png"), "/tmp/a.png")
  assert.equal(lineMedia("см. MEDIA:/tmp/a.png"), null)
  assert.deepEqual(splitPreviews(`Отчёт:\n\nMEDIA:${REPORT}\n\`\`\`\nMEDIA:/tmp/x.png\n\`\`\``), [
    { kind: "markdown", text: "Отчёт:\n" },
    { kind: "media", path: REPORT },
    { kind: "markdown", text: "```\nMEDIA:/tmp/x.png\n```" },
  ])
})

test("mediaActions: markdown и текст открываются рядом с чатом, двоичный программой", () => {
  // Этот компьютер: .md (help-texts.md из ответа агента) щелчком в панель, в меню всё.
  assert.deepEqual(mediaActions(false, true), { click: "view", menu: ["view", "openExternal", "openFolder", "copyPath"] })
  // pdf, docx: «Просмотр» нет, щелчок открывает программой.
  assert.deepEqual(mediaActions(true, true), { click: "openExternal", menu: ["openExternal", "openFolder", "copyPath"] })
  // Удалённое подключение: текст просмотром, двоичный открыть нечем (щелчок покажет меню).
  assert.deepEqual(mediaActions(false, false), { click: "view", menu: ["view", "copyPath"] })
  assert.deepEqual(mediaActions(true, false), { click: null, menu: ["copyPath"] })
})
