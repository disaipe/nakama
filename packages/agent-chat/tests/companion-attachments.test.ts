import assert from "node:assert/strict"
import { test } from "node:test"

import {
  ATTACH_COUNT,
  ATTACH_LIMIT,
  attachmentPath,
  attachmentProblem,
  attachmentsReady,
  base64Size,
  checkAttachment,
  cleanFileName,
  hostPath,
  imageName,
  inboxDir,
  inboxEntry,
  isImageMime,
  parseCommand,
  type HostAgent,
} from "../src/companion-model.ts"

const now = 1_700_000_000_000

test("команда с вложениями: список проверяется, текст может быть пустым", () => {
  const att = [{ name: "shot.png", mime: "image/png", size: 10 }]
  assert.deepEqual(parseCommand({ id: "c0001", createdAt: now, kind: "prompt", session: "a/1", text: "", attachments: att }, "c0001"), {
    id: "c0001",
    createdAt: now,
    kind: "prompt",
    session: "a/1",
    text: "",
    attachments: att,
  })
  const made = parseCommand({ id: "c0002", createdAt: now, kind: "new", agent: "a", project: "/p", text: "см. файл", attachments: att }, "c0002")
  assert.deepEqual(made && "attachments" in made ? made.attachments : null, att)
  // Без вложений пустой текст по-прежнему не годится.
  assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "prompt", session: "a/1", text: "" }, "c0001"), null)
  // Пустой список, слишком много, больше предела, без типа: команда не принимается.
  const bad = [[], Array.from({ length: ATTACH_COUNT + 1 }, () => att[0]), [{ ...att[0], size: ATTACH_LIMIT + 1 }], [{ name: "x", size: 1 }], [{ ...att[0], size: -1 }], "x"]
  for (const attachments of bad) assert.equal(parseCommand({ id: "c0001", createdAt: now, kind: "prompt", session: "a/1", text: "x", attachments }, "c0001"), null, JSON.stringify(attachments))
  // Другим командам вложения не нужны: поле не переносится.
  assert.deepEqual(parseCommand({ id: "c0001", createdAt: now, kind: "cancel", session: "a/1", attachments: att }, "c0001"), { id: "c0001", createdAt: now, kind: "cancel", session: "a/1" })
})

test("файлы вложений рядом с командой не считаются командами, готовность по списку канала", () => {
  const p = attachmentPath("dev1", "c0001", 0)
  assert.equal(p, "inbox/dev1/c0001.att/0.json")
  const base = "hosts/h1/"
  assert.equal(inboxEntry(base + p, base), null)
  assert.deepEqual(inboxEntry(base + "inbox/dev1/c0001.json", base), { device: "dev1", id: "c0001" })
  const cmd = parseCommand({ id: "c0001", createdAt: now, kind: "prompt", session: "a/1", text: "x", attachments: [{ name: "a", mime: "text/plain", size: 1 }, { name: "b", mime: "text/plain", size: 1 }] }, "c0001")!
  const listed = [hostPath("h1", "inbox/dev1/c0001.json"), hostPath("h1", attachmentPath("dev1", "c0001", 0))]
  assert.equal(attachmentsReady(cmd, "dev1", listed, base), false)
  assert.equal(attachmentsReady(cmd, "dev1", [...listed, hostPath("h1", attachmentPath("dev1", "c0001", 1))], base), true)
  // Вложения другого устройства не подходят.
  assert.equal(attachmentsReady(cmd, "dev2", [...listed, hostPath("h1", attachmentPath("dev1", "c0001", 1))], base), false)
  const plain = parseCommand({ id: "c0003", createdAt: now, kind: "prompt", session: "a/1", text: "x" }, "c0003")!
  assert.equal(attachmentsReady(plain, "dev1", [], base), true)
})

test("содержимое вложения сверяется с записью команды", () => {
  const ref = { name: "a.txt", mime: "text/plain", size: 5 }
  const data = Buffer.from("hello").toString("base64")
  assert.equal(base64Size(data), 5)
  assert.equal(base64Size(Buffer.from("hell").toString("base64")), 4)
  assert.equal(base64Size(""), 0)
  assert.equal(checkAttachment({ protocol: 2, name: "a.txt", mime: "text/plain", data }, ref), null)
  assert.match(checkAttachment({ protocol: 2, name: "a.txt", mime: "text/plain", data: Buffer.from("hell").toString("base64") }, ref)!, /size/)
  assert.match(checkAttachment({ protocol: 2, name: "a.txt", mime: "image/png", data }, ref)!, /type/)
  assert.match(checkAttachment({ data: "не base64" }, ref)!, /invalid/)
  assert.match(checkAttachment(null, ref)!, /invalid/)
})

test("лимит вложений до отправки: число и размер", () => {
  assert.equal(attachmentProblem([{ name: "a", size: ATTACH_LIMIT }]), null)
  assert.deepEqual(attachmentProblem([{ name: "a", size: 1 }, { name: "big.mov", size: ATTACH_LIMIT + 1 }]), { kind: "large", name: "big.mov" })
  assert.deepEqual(attachmentProblem(Array.from({ length: ATTACH_COUNT + 1 }, (_, i) => ({ name: `f${i}`, size: 1 }))), { kind: "count" })
  assert.equal(ATTACH_LIMIT, 2_900_000)
})

test("имя файла вложения очищается: без папок, скрытых и управляющих знаков", () => {
  assert.equal(cleanFileName("../../etc/passwd"), "passwd")
  assert.equal(cleanFileName("C:\\Users\\u\\отчёт.pdf"), "отчёт.pdf")
  assert.equal(cleanFileName(".bashrc"), "bashrc")
  assert.equal(cleanFileName(".."), "file")
  assert.equal(cleanFileName("a\u0000b\nc.txt"), "abc.txt")
  assert.equal(cleanFileName('a<b>:"c|d?*.txt'), "a_b___c_d__.txt")
  assert.equal(cleanFileName("   "), "file")
  const long = cleanFileName("x".repeat(300) + ".md")
  assert.equal(Array.from(long).length, 120)
  assert.ok(long.endsWith(".md"))
})

test("имя картинки получает расширение своего типа", () => {
  assert.equal(imageName("photo.jpeg", "image/jpeg"), "photo.jpeg")
  assert.equal(imageName("photo.JPG", "image/jpeg"), "photo.JPG")
  assert.equal(imageName("image", "image/png"), "image.png")
  assert.equal(imageName("shot.png", "image/webp"), "shot.png.webp")
  assert.equal(isImageMime("image/png"), true)
  assert.equal(isImageMime("image/svg+xml"), false)
  assert.equal(isImageMime("text/plain"), false)
})

test("папка вложений: .nakama/inbox/<день> внутри папки сессии", () => {
  const day = new Date(2026, 11, 3, 23, 59)
  assert.equal(inboxDir("/home/u/my-project", day), "/home/u/my-project/.nakama/inbox/2026-12-03")
  assert.equal(inboxDir("/home/u/my-project/", day), "/home/u/my-project/.nakama/inbox/2026-12-03")
})

test("агент хоста несёт источник записи (логотип на телефоне), своя команда без него", () => {
  const catalog: HostAgent = { id: "a1", name: "Claude Code", glyph: "C", source: "claude" }
  const own: HostAgent = { id: "a2", name: "my-agent", glyph: "M" }
  // JSON канала: поле есть только у агента каталога и Hermes.
  assert.deepEqual(JSON.parse(JSON.stringify([catalog, own])), [catalog, { id: "a2", name: "my-agent", glyph: "M" }])
})
