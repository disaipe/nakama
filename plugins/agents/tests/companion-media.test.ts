import assert from "node:assert/strict"
import { test } from "node:test"

import type { PluginContext } from "@nakama/plugin-api"
import type { Item } from "@nakama/agent-chat/chat-model.ts"
import { MEDIA_PREFIX } from "@nakama/agent-chat/companion-model.ts"

import { CompanionMedia, canvasPreview, type Preview } from "../src/companion-media.ts"

/** Канал компаньона в памяти: пути и записанное. */
function fakeCtx() {
  const files = new Map<string, unknown>()
  const ctx = {
    companion: {
      list: async (dir: string) => [...files.keys()].filter((p) => p.startsWith(dir)),
      write: async (path: string, value: unknown) => {
        files.set(path, value)
        return true
      },
      read: async (path: string) => files.get(path) ?? null,
      remove: async (path: string) => files.delete(path),
    },
    log: { warn: () => {}, info: () => {}, error: () => {} },
  }
  return { ctx: ctx as unknown as PluginContext, files }
}

const png = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64")
const items: Item[] = [{ kind: "assistant", id: "a1", text: "", streaming: false, images: [png, "https://example.com/x.png"] }]

test("копия картинки делается выбранным способом (ядро хоста), не canvas", async () => {
  const { ctx, files } = fakeCtx()
  const calls: { bytes: number; mime: string }[] = []
  const preview = async (bytes: Uint8Array, mime: string): Promise<Preview> => {
    calls.push({ bytes: bytes.length, mime })
    return { mime: "image/jpeg", data: "QUJD", width: 1280, height: 640, ow: 2000, oh: 1000 }
  }
  const media = new CompanionMedia(ctx, () => ({}) as never, () => "hosts/h1/", preview)
  // Новая копия: `true` (связь повторит ход живого канала уже со ссылкой), готовая: `false`.
  assert.equal(await media.ensure("agent/s1", items), true)
  assert.equal(await media.ensure("agent/s1", items), false)
  // Только своя картинка (`data:`), ссылка `https:` остаётся ссылкой.
  assert.deepEqual(calls, [{ bytes: 7, mime: "image/png" }])
  const [path, file] = [...files.entries()][0] as [string, Record<string, unknown>]
  assert.match(path, /^hosts\/h1\/media\/[0-9a-f]{32}\.json$/)
  assert.equal(file.mime, "image/jpeg")
  assert.equal(file.data, "QUJD")
  assert.deepEqual([file.width, file.height], [1280, 640])
  assert.deepEqual(file.original, { mime: "image/png", width: 2000, height: 1000, size: 7 })
  const ref = media.ref(png)
  assert.equal(typeof ref === "string" && ref.startsWith(MEDIA_PREFIX), true)
  assert.equal(media.ref("https://example.com/x.png"), undefined)
})

test("копия не получилась: причина у картинки, без файла", async () => {
  const { ctx, files } = fakeCtx()
  const media = new CompanionMedia(ctx, () => ({}) as never, () => "hosts/h1/", async () => {
    throw new Error("unsupported image format")
  })
  assert.equal(await media.ensure("agent/s1", items), false)
  assert.equal(files.size, 0)
  assert.deepEqual(media.ref(png), { error: "unsupported image format" })
})

test("по умолчанию копию делает canvas окна", () => {
  // Без окна canvas нет: способ по умолчанию остаётся у окна, хост передаёт свой.
  assert.equal(typeof canvasPreview, "function")
  assert.equal(CompanionMedia.length >= 3, true)
})
