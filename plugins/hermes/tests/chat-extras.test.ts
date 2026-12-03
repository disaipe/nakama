import assert from "node:assert/strict"
import { test } from "node:test"

import { type ClarifyItem, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import { addRequest, emptyChat, fromTranscript, splitImageMarkers } from "../src/model.ts"

test("картинки в сообщении: маркеры Hermes отдельными строками уходят из текста", () => {
  // Как в state.db: подпись, путь вложения из Hermes desktop и пометка [screenshot].
  const text =
    "Выглядит плохо.\n\n[Image attached at: /home/u/.hermes/cache/documents/native-inputs/50717759/dashboard_image_92d221.png]\n[screenshot]"
  assert.deepEqual(splitImageMarkers(text), {
    text: "Выглядит плохо.",
    images: ["/home/u/.hermes/cache/documents/native-inputs/50717759/dashboard_image_92d221.png"],
  })
  // Маркер внутри фразы: текст; без картинок [screenshot] не трогается.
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

test("clarify: пакет вопросов из запроса gateway, каждый со своими вариантами", () => {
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
