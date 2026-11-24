import { test } from "node:test"
import assert from "node:assert/strict"

import { FAVORITES, SAVED, groupItems, matches, sshItems, toggleFavorite } from "../src/ssh-list.ts"

const config = [
  { alias: "srv-main", hostName: "10.0.0.1", user: "admin", port: null, proxyJump: null, group: "Серверы", comment: null },
  { alias: "srv-admin", hostName: "10.0.0.2", user: "root", port: "2222", proxyJump: null, group: "Серверы", comment: "главный" },
  { alias: "laptop", hostName: null, user: null, port: null, proxyJump: null, group: null, comment: null },
]
const saved = [
  { id: "h1", name: "NAS", host: "nas.local", user: "", port: 2200, group: "" },
  { id: "h2", name: "VPS", host: "1.2.3.4", user: "me", port: null, group: "Облако" },
]

test("sshItems: подписи и цели", () => {
  const items = sshItems(config, saved)
  assert.equal(items.length, 5)
  assert.equal(items[1].address, "root@10.0.0.2:2222")
  assert.equal(items[2].address, "laptop")
  assert.deepEqual(items[3].target, { kind: "saved", id: "h1" })
  assert.equal(items[3].address, "nas.local:2200")
  assert.equal(items[3].group, SAVED)
})

test("matches: все слова, без регистра, по адресу и комментарию", () => {
  const [, admin] = sshItems(config, saved)
  assert.ok(matches(admin, "SRV 2222"))
  assert.ok(matches(admin, "главный"))
  assert.ok(matches(admin, "серверы root"))
  assert.ok(!matches(admin, "srv main"))
  assert.ok(matches(admin, "  "))
})

test("groupItems: избранное первым, разделы по порядку, поиск", () => {
  const items = sshItems(config, saved)
  const all = groupItems(items, ["saved:h2", "config:srv-main"], "")
  assert.deepEqual(
    all.map((g) => [g.id, g.items.map((i) => i.title)]),
    [
      [FAVORITES, ["VPS", "srv-main"]],
      ["Серверы", ["srv-main", "srv-admin"]],
      [null, ["laptop"]],
      [SAVED, ["NAS"]],
      ["Облако", ["VPS"]],
    ],
  )
  const found = groupItems(items, ["config:srv-main"], "srv")
  assert.deepEqual(
    found.map((g) => [g.id, g.items.map((i) => i.title)]),
    [
      [FAVORITES, ["srv-main"]],
      ["Серверы", ["srv-admin"]],
    ],
  )
  // Избранное пропавшего хоста не показывается.
  assert.deepEqual(groupItems(items, ["config:gone"], "nas")[0].items.map((i) => i.title), ["NAS"])
  assert.deepEqual(toggleFavorite(toggleFavorite([], "a"), "a"), [])
})
