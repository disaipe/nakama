// Протокол 2 канала компаньона (docs/plans/agent-host.md): папки хостов, перенос файлов протокола 1,
// совместимость телефона (хост протокола 1 в корне), ключи сессий с хостом, живой канал «телефон слушает».
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  LEGACY_HOST,
  PROTOCOL,
  applyOutcome,
  headPath,
  hostBase,
  hostIds,
  hostOfDevice,
  hostPath,
  inboxEntry,
  inboxPath,
  isLiveHello,
  legacyFiles,
  legacyOwned,
  liveHello,
  liveViewers,
  mergeIndexes,
  newcomers,
  newerProtocol,
  outboxPath,
  parseLiveTurn,
  phoneKey,
  splitPhoneKey,
  type IndexFile,
  type SentCommand,
} from "../src/companion-model.ts"

test("протокол 2: всё хоста в его папке, протокол 1: в корне", () => {
  assert.equal(PROTOCOL, 2)
  assert.equal(hostBase("d1"), "hosts/d1/")
  assert.equal(hostPath("d1", "host.json"), "hosts/d1/host.json")
  assert.equal(hostPath("d1", headPath("a=2Fs1")), "hosts/d1/sessions/a=2Fs1/head.json")
  assert.equal(hostPath("d1", inboxPath("p1", "c1")), "hosts/d1/inbox/p1/c1.json")
  assert.equal(hostPath("d1", outboxPath("c1")), "hosts/d1/outbox/c1.json")
  assert.equal(hostPath(LEGACY_HOST, "host.json"), "host.json")
  assert.equal(hostPath(LEGACY_HOST, inboxPath("p1", "c1")), "inbox/p1/c1.json")
})

test("команды хосту: только из его папки inbox", () => {
  assert.deepEqual(inboxEntry("hosts/d1/inbox/p1/c1.json", "hosts/d1/"), { device: "p1", id: "c1" })
  assert.equal(inboxEntry("hosts/d2/inbox/p1/c1.json", "hosts/d1/"), null, "чужая папка")
  assert.equal(inboxEntry("inbox/p1/c1.json", "hosts/d1/"), null, "корень протокола 1 хост 2 не читает")
  assert.deepEqual(inboxEntry("inbox/p1/c1.json"), { device: "p1", id: "c1" })
})

test("хосты канала по host.json в их папках", () => {
  const paths = ["host.json", "hosts/b/host.json", "hosts/b/sessions/index.json", "hosts/a/host.json", "hosts/c/sessions/index.json", "hosts/a/x/host.json"]
  assert.deepEqual(hostIds(paths), ["a", "b"])
  assert.deepEqual(hostIds([]), [])
})

test("перенос: файлы протокола 1, которые писал ПК, без команд телефонов", () => {
  const paths = ["host.json", "sessions/index.json", "sessions/a=2Fs1/head.json", "media/x.json", "files/y.json", "outbox/c1.json", "inbox/p1/c2.json", "hosts/d1/host.json", "hosts/d1/sessions/index.json"]
  assert.deepEqual(legacyFiles(paths), ["host.json", "sessions/index.json", "sessions/a=2Fs1/head.json", "media/x.json", "files/y.json", "outbox/c1.json"])
  assert.equal(legacyOwned({ name: "my-pc", protocol: 1 }, "my-pc"), true)
  assert.equal(legacyOwned({ name: "other-pc", protocol: 1 }, "my-pc"), false, "чужой ПК со старой версией")
  assert.equal(legacyOwned({ name: "my-pc", protocol: 2 }, "my-pc"), false)
  assert.equal(legacyOwned(null, "my-pc"), false)
})

test("ключ сессии телефона с хостом", () => {
  assert.equal(phoneKey("d1", "acp-x/s1"), "d1:acp-x/s1")
  assert.deepEqual(splitPhoneKey("d1:acp-x/s1"), { host: "d1", key: "acp-x/s1" })
  assert.deepEqual(splitPhoneKey("d1:a:b"), { host: "d1", key: "a:b" }, "двоеточие в ключе хоста")
  assert.equal(splitPhoneKey("acp-x/s1"), null)
  assert.equal(splitPhoneKey(":x"), null)
  assert.equal(splitPhoneKey("d1:"), null)
})

const index = (updated: number, keys: { key: string; parent?: string }[]): IndexFile => ({
  protocol: 2,
  updated,
  sessions: keys.map((k) => ({ key: k.key, dir: k.key.replace("/", "=2F"), agent: "a", title: k.key, cwd: "/home/u/p", updated, running: false, waiting: 0, mirrored: true, ...(k.parent ? { parent: k.parent } : {}) })),
})

test("общий список сессий: ключи и родители веток с хостом, одинаковые ключи разных хостов не путаются", () => {
  const m = mergeIndexes([
    { id: "d1", index: index(100, [{ key: "a/s1" }, { key: "a/s2", parent: "a/s1" }]) },
    { id: "d2", index: index(300, [{ key: "a/s1" }]) },
    { id: "d3", index: null },
  ])!
  assert.deepEqual(
    m.sessions.map((s) => [s.key, s.host, s.parent ?? null, s.dir]),
    [
      ["d1:a/s1", "d1", null, "a=2Fs1"],
      ["d1:a/s2", "d1", "d1:a/s1", "a=2Fs2"],
      ["d2:a/s1", "d2", null, "a=2Fs1"],
    ],
  )
  assert.equal(m.updated, 300)
  assert.equal(mergeIndexes([{ id: "d1", index: null }]), null)
  assert.equal(mergeIndexes([]), null)
})

test("совместимость: хост протокола 1 в корне показывается одним хостом", () => {
  const m = mergeIndexes([{ id: LEGACY_HOST, index: index(5, [{ key: "a/s1" }]) }])!
  assert.equal(m.sessions[0].key, "legacy:a/s1")
  assert.deepEqual(splitPhoneKey(m.sessions[0].key), { host: LEGACY_HOST, key: "a/s1" })
  // Живой канал протокола 1: отправитель без своей папки = ПК в корне.
  assert.equal(hostOfDevice("pc-device", [{ id: LEGACY_HOST }]), LEGACY_HOST)
  assert.equal(hostOfDevice("d1", [{ id: "d1" }, { id: LEGACY_HOST }]), "d1")
  assert.equal(hostOfDevice("d9", [{ id: "d1" }]), null)
  // Ход протокола 1 телефон с протоколом 2 принимает, формат новее: нет.
  const turn = { kind: "turn", key: "a/s1", at: 1, from: 0, total: 0, items: [], running: false, status: null, model: null, error: null, permissions: [], forms: [], questions: [], queued: 0 }
  assert.ok(parseLiveTurn({ ...turn, protocol: 1 }))
  assert.ok(parseLiveTurn({ ...turn, protocol: 2 }))
  assert.equal(parseLiveTurn({ ...turn, protocol: 3 }), null)
  assert.equal(newerProtocol({ protocol: 1 }), false)
  assert.equal(newerProtocol({ protocol: 3 }), true)
})

test("итог команды: сессия хоста становится ключом телефона с хостом", () => {
  const c: SentCommand = { id: "c1", createdAt: 1, kind: "new", host: "d1", state: "sent", text: "x" }
  assert.equal(applyOutcome(c, { id: "c1", state: "accepted", session: "a/s9", at: 2 }, 2).session, "d1:a/s9")
  const old: SentCommand = { id: "c2", createdAt: 1, kind: "new", state: "sent", text: "x" }
  assert.equal(applyOutcome(old, { id: "c2", state: "accepted", session: "a/s9", at: 2 }, 2).session, "a/s9", "старая команда протокола 1")
})

test("живой канал: ход только телефонам, приславшим hello; новый слушатель получает hello заново", () => {
  assert.equal(isLiveHello(liveHello()), true)
  assert.equal(isLiveHello({ kind: "turn" }), false)
  assert.equal(isLiveHello({ kind: "hello", role: "host", protocol: 2 }), false)
  assert.equal(isLiveHello(null), false)
  const phones = new Set(["p1"])
  assert.deepEqual(liveViewers(["h2", "p1"], phones), ["p1"])
  assert.deepEqual(liveViewers(["h2"], phones), [], "другой хост слушает: ход не слать")
  assert.deepEqual(newcomers(["h1"], ["h1", "h2"]), ["h2"])
  assert.deepEqual(newcomers(["h1", "h2"], ["h1"]), [])
})
