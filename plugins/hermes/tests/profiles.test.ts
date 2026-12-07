import assert from "node:assert/strict"
import { test } from "node:test"

import { isDraft, parseResource, tabResource } from "../src/agent.ts"
import { chosenProfile, toProfiles } from "../src/profiles.ts"
import { parentDir } from "@nakama/agent-chat/hermes/folder-ask.ts"

test("ресурс вкладки: профиль по умолчанию без префикса, другой: @профиль/", () => {
  assert.equal(tabResource(null, "s1"), "s1")
  assert.equal(tabResource("work", "s1"), "@work/s1")
  assert.deepEqual(parseResource("@work/s1"), { connection: "local", profile: "work", id: "s1" })
  assert.deepEqual(parseResource("local-abc"), { connection: "local", profile: null, id: "local-abc" })
  assert.ok(isDraft("new:123"))
  assert.ok(isDraft("@work/new:123"))
  assert.ok(!isDraft("@work/s1"))
})

test("список профилей: по умолчанию первым и как null, остальные по имени", () => {
  const list = toProfiles({
    profiles: [
      { name: "zeta", display_name: "", model: "m2" },
      { name: "default", is_default: true, model: "m1" },
      { name: "alpha", display_name: "Alpha" },
      { name: "" },
    ],
  })
  assert.deepEqual(
    list.map((p) => [p.name, p.title]),
    [
      [null, "default"],
      ["alpha", "Alpha"],
      ["zeta", "zeta"],
    ],
  )
  assert.deepEqual(toProfiles(null), [])
})

test("ресурс вкладки удалённого подключения: ~подключение/профиль/id, этот компьютер как раньше", () => {
  assert.equal(tabResource("local", null, "s1"), "s1")
  assert.equal(tabResource("local", "work", "s1"), "@work/s1")
  assert.equal(tabResource("c1a2", null, "s1"), "~c1a2//s1")
  assert.equal(tabResource("c1a2", "work", "new:9"), "~c1a2/work/new:9")
  assert.deepEqual(parseResource("~c1a2//s1"), { connection: "c1a2", profile: null, id: "s1" })
  assert.deepEqual(parseResource("~c1a2/work/new:9"), { connection: "c1a2", profile: "work", id: "new:9" })
  assert.ok(isDraft("~c1a2/work/new:9"))
  assert.ok(!isDraft("~c1a2//s1"))
})

test("выбранный профиль подключения: своя запись, у этого компьютера прежняя настройка", () => {
  assert.equal(chosenProfile({}, "work", "local"), "work")
  assert.equal(chosenProfile({ local: "" }, "work", "local"), null)
  assert.equal(chosenProfile({ c1: "rev" }, "work", "c1"), "rev")
  assert.equal(chosenProfile({}, "work", "c1"), null)
})

test("папка выше на хосте", () => {
  assert.equal(parentDir("/home/u/proj"), "/home/u")
  assert.equal(parentDir("/home/"), "/")
  assert.equal(parentDir("/"), "/")
})
