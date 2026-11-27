import assert from "node:assert/strict"
import { test } from "node:test"

import {
  addRequest,
  bareChoice,
  clarifyAnswers,
  emptyChat,
  EMPTY_STAGE,
  fromTranscript,
  setDraft,
  splitImageMarkers,
  splitPreviews,
  stagedAnswer,
  toggleChoice,
  type ClarifyItem,
  type UserItem,
} from "../src/model.ts"
import { ackMessage, clampHeight, previewDocument, readFrameMessage } from "../src/preview.ts"

test("картинки в сообщении: маркеры Hermes отдельными строками уходят из текста", () => {
  // Как в state.db: подпись, путь вложения из Hermes desktop и пометка [screenshot].
  const text =
    "Выглядит плохо.\n\n[Image attached at: /home/u/.hermes/cache/documents/native-inputs/50717759/dashboard_image_92d221.png]\n[screenshot]"
  assert.deepEqual(splitImageMarkers(text), {
    text: "Выглядит плохо.",
    images: ["/home/u/.hermes/cache/documents/native-inputs/50717759/dashboard_image_92d221.png"],
  })
  // Маркер внутри фразы — текст; без картинок [screenshot] не трогается.
  const inline = "Explain [Image attached at: /not/an/attachment.png] in this sentence."
  assert.deepEqual(splitImageMarkers(inline), { text: inline, images: [] })
  assert.deepEqual(splitImageMarkers("[screenshot]"), { text: "[screenshot]", images: [] })
  // Только картинки, адрес вместо пути.
  assert.deepEqual(splitImageMarkers("[Image attached: https://x/y.png]\n[Image attached at: /a b.png]"), { text: "", images: ["https://x/y.png", "/a b.png"] })

  const [u] = fromTranscript([{ role: "user", row_id: 1, text }]) as UserItem[]
  assert.equal(u.text, "Выглядит плохо.")
  assert.equal(u.images?.length, 1)
})

const single: ClarifyItem = { qid: "q1", question: "Проекты: чьи?", choices: ["Hermes (Recommended)", "Свои"], multi: false }
const multi: ClarifyItem = { qid: "q2", question: "Что нужно?", choices: ["Создать", "Удалить"], multi: true }

test("clarify: пакет вопросов из запроса gateway — каждый со своими вариантами", () => {
  const s = addRequest(emptyChat(), {
    id: 7,
    method: "clarify",
    params: {
      session_id: "s",
      questions: [
        { qid: "q1", question: "Проекты: чьи?", choices: ["Hermes (Recommended)", "Свои"] },
        { qid: "q2", question: "Что нужно?", choices: ["Создать", "Удалить", " "], multi_select: true },
        { qid: "q3", question: "Свободный вопрос", choices: null, multi_select: true },
      ],
    },
  })
  const [q] = s.questions
  assert.equal(q.kind, "clarify")
  assert.equal(q.rpcId, 7)
  assert.deepEqual(q.questions, [single, multi, { qid: "q3", question: "Свободный вопрос", choices: [], multi: false }])
})

test("clarify: ответ — вариант без метки, свой текст, несколько — JSON-списком; пустые — null", () => {
  assert.equal(bareChoice("Hermes (Recommended)"), "Hermes")
  // Один выбор: вариант заменяет вариант, свой текст снимает вариант.
  let a = toggleChoice(single, EMPTY_STAGE, single.choices[0])
  assert.equal(stagedAnswer(single, a), "Hermes")
  a = toggleChoice(single, a, single.choices[1])
  assert.deepEqual(a.choices, ["Свои"])
  a = setDraft(single, a, "  третий  ")
  assert.deepEqual(a, { choices: [], draft: "  третий  " })
  assert.equal(stagedAnswer(single, a), "третий")
  // Несколько: переключение, свой текст — ещё одним пунктом.
  let b = toggleChoice(multi, EMPTY_STAGE, "Создать")
  b = toggleChoice(multi, b, "Удалить")
  b = toggleChoice(multi, b, "Создать")
  b = setDraft(multi, b, "архив")
  assert.equal(stagedAnswer(multi, b), JSON.stringify(["Удалить", "архив"]))
  assert.equal(stagedAnswer(multi, EMPTY_STAGE), null)
  assert.deepEqual(clarifyAnswers([single, multi], { q1: a }), { q1: "третий", q2: null })
})

test("превью: директива отдельной строкой вне блока кода", () => {
  const text = 'Макет:\n\n::preview{file="/tmp/a.html"}\n\nИ пример:\n```md\n::preview{file="/tmp/b.html"}\n```\n::preview{file="/tmp/c.html" height="480"}'
  const parts = splitPreviews(text)
  assert.deepEqual(
    parts.map((p) => (p.kind === "preview" ? `P:${p.file}:${p.height}` : `M:${p.text.trim()}`)),
    ["M:Макет:", "P:/tmp/a.html:null", 'M:И пример:\n```md\n::preview{file="/tmp/b.html"}\n```', "P:/tmp/c.html:480"],
  )
  assert.deepEqual(splitPreviews("просто текст"), [{ kind: "markdown", text: "просто текст" }])
  // Внутри строки — не директива.
  assert.equal(splitPreviews('см. ::preview{file="/x.html"} выше').length, 1)
})

test("превью: пролог в начале head, сообщения только своего типа и метки", () => {
  const theme = { vars: { "--foreground": "oklch(0.2 0 0)", "--card": "" }, font: "Inter, sans-serif", dark: true }
  const doc = previewDocument("<!doctype html><html><head><title>x</title></head><body>hi</body></html>", "tok", theme)
  assert.ok(doc.startsWith("<!doctype html><html><head><meta charset"))
  assert.ok(doc.includes("--foreground:oklch(0.2 0 0)"))
  assert.ok(!doc.includes("--card:"))
  assert.ok(doc.includes("color-scheme:dark"))
  assert.ok(doc.includes('"tok"'))
  assert.ok(previewDocument("<div>x</div>", "t", theme).endsWith("<div>x</div>"))

  assert.equal(readFrameMessage({ type: "hermes-inline-preview-size", token: "other", height: 300 }, "tok", 0, 0), null)
  assert.deepEqual(readFrameMessage({ type: "hermes-inline-preview-size", token: "tok", height: 5000 }, "tok", 0, 0), { kind: "size", height: 1200 })
  assert.equal(clampHeight(10), 120)
  const intent = (prompt: unknown, now = 5000, last = 0) => readFrameMessage({ type: "hermes-inline-preview-intent", token: "tok", id: 1, prompt }, "tok", now, last)
  assert.deepEqual(intent(" цена eth "), { kind: "intent", id: 1, prompt: "цена eth" })
  assert.equal(intent("  ")?.kind, "reject")
  assert.deepEqual(intent("x".repeat(501)), { kind: "reject", id: 1, ack: { ok: false, error: "too_long", maxLength: 500 } })
  assert.deepEqual(intent("ещё", 5300, 5000), { kind: "reject", id: 1, ack: { ok: false, error: "throttled", retryAfterMs: 700 } })
  assert.deepEqual(ackMessage("tok", 1, { ok: true }), { type: "hermes-inline-preview-intent-ack", token: "tok", id: 1, ack: { ok: true } })
})
