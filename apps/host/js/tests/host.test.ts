import assert from "node:assert/strict"
import { test } from "node:test"

import { AgentError, HermesError, SyncError } from "@nakama/plugin-api"

import { Bridge } from "../bridge.ts"
import { createHostContext, KeyDoc } from "../ctx.ts"

/** Мост с ядром-заглушкой: ответ на вызов по имени метода. */
function fakeCore(answer: (cmd: string, args: Record<string, unknown>) => { ok?: unknown; err?: unknown }) {
  const sent: { cmd: string; args: Record<string, unknown> }[] = []
  const bridge: Bridge = new Bridge({
    write(line) {
      const m = JSON.parse(line) as { id: number; cmd: string; args: Record<string, unknown> }
      sent.push({ cmd: m.cmd, args: m.args })
      queueMicrotask(() => bridge.receive(JSON.stringify({ id: m.id, ...answer(m.cmd, m.args) })))
    },
  })
  return { bridge, sent }
}

test("вызов: ответ, ошибка ядра, события и каналы", async () => {
  const { bridge, sent } = fakeCore((cmd) => (cmd === "bad" ? { err: { code: "invalid", message: "no" } } : { ok: { cmd } }))
  assert.deepEqual(await bridge.call("agents_list", { plugin: "agents" }), { cmd: "agents_list" })
  await assert.rejects(bridge.call("bad"), (e: unknown) => (e as { code: string }).code === "invalid")
  assert.deepEqual(sent.map((s) => s.cmd), ["agents_list", "bad"])
  const got: unknown[] = []
  const off = bridge.on("phone", (m) => got.push(m.data))
  const ch = bridge.channel((d) => got.push(["ch", d]))
  bridge.receive(JSON.stringify({ ev: "phone", data: 1 }))
  bridge.receive(JSON.stringify({ ev: "channel", channel: ch.id, data: 2 }))
  bridge.receive("not json")
  ch.close()
  off()
  bridge.receive(JSON.stringify({ ev: "phone", data: 3 }))
  bridge.receive(JSON.stringify({ ev: "channel", channel: ch.id, data: 4 }))
  assert.deepEqual(got, [1, ["ch", 2]])
})

test("ядро пропало: ждущие вызовы получают отказ", async () => {
  const bridge = new Bridge({ write: () => {} })
  const p = bridge.call("agents_list")
  bridge.closeAll("gone")
  await assert.rejects(p, (e: unknown) => (e as { code: string }).code === "disconnected")
})

test("настройки: запись по ключу в ядро и правки командной строки", () => {
  const writes: [string, unknown][] = []
  const doc = new KeyDoc({ a: 1 }, (k, v) => writes.push([k, v]))
  let n = 0
  doc.subscribe(() => n++)
  assert.equal(doc.get("a", 0), 1)
  doc.set("a", 1)
  doc.set("b", [1])
  doc.apply({ a: null, c: true })
  assert.deepEqual(writes, [["b", [1]]])
  assert.equal(doc.get("a", 0), 0)
  assert.equal(doc.get("c", false), true)
  assert.equal(n, 2)
})

test("ctx хоста: ошибки ядра становятся ошибками контракта, неодобренный агент не запускается", async () => {
  const { bridge, sent } = fakeCore((cmd) => {
    if (cmd === "agents_connect") return { err: { code: "not_approved", message: "not approved" } }
    if (cmd === "hermes_program") return { ok: { program: "", path: "/usr/bin/hermes", approved: false, fingerprint: "f" } }
    if (cmd === "companion_read") return { ok: '{"x":1}' }
    if (cmd === "sync_accounts") return { err: { code: "offline", message: "no network" } }
    return { ok: null }
  })
  const { ctx } = createHostContext(bridge, { settings: { "phone.allProjects": true }, state: {}, language: "ru" })
  await assert.rejects(ctx.agents.connect("a1"), (e: unknown) => e instanceof AgentError && e.code === "declined")
  // Канал событий процесса передан ядру строкой.
  assert.equal(typeof sent.find((s) => s.cmd === "agents_connect")?.args.events, "string")
  assert.equal(sent.find((s) => s.cmd === "agents_connect")?.args.plugin, "agents")
  assert.deepEqual(await ctx.hermes.program(), { program: "", path: "/usr/bin/hermes", approved: false })
  assert.deepEqual(await ctx.companion.read("hosts/h/host.json"), { x: 1 })
  await assert.rejects(ctx.sync.accounts(), (e: unknown) => e instanceof SyncError && e.code === "offline")
  await assert.rejects(ctx.companion.enable({ account: "a", passphrase: "p" }), (e: unknown) => e instanceof SyncError && e.code === "denied")
  await assert.rejects(ctx.hermes.pickFolder(), (e: unknown) => e instanceof HermesError && e.code === "denied")
  assert.equal(await ctx.ui.confirm({ title: "?" }), false)
  assert.equal(ctx.settings.get("phone.allProjects", false), true)
  // Правка командной строки приходит событием и видна логике.
  bridge.receive(JSON.stringify({ ev: "settings", data: { "phone.allProjects": false } }))
  assert.equal(ctx.settings.get("phone.allProjects", true), false)
  ctx.state.set("phone.log", [1])
  assert.deepEqual(sent.at(-1), { cmd: "state_set", args: { key: "phone.log", value: [1] } })
})

test("состояние связи канала: только своё событие синхронизации", () => {
  const { bridge } = fakeCore(() => ({ ok: null }))
  const { ctx } = createHostContext(bridge, { settings: {}, state: {}, language: "en" })
  const got: string[] = []
  ctx.companion.onStatus((s) => got.push(s.vault))
  bridge.receive(JSON.stringify({ ev: "sync", data: { plugin: "markdown-library", vault: "x" } }))
  bridge.receive(JSON.stringify({ ev: "sync", data: { plugin: "companion:agents", binding: "b", vault: "v1" } }))
  assert.deepEqual(got, ["v1"])
})
