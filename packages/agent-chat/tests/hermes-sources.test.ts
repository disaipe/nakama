import assert from "node:assert/strict"
import { test } from "node:test"

import { knownSources, sourceKey, sourceLabel, toggleSource, visibleSessions } from "../src/hermes/sources.ts"

test("источник: окно, терминал и пустой это Hermes; остальные по имени", () => {
  for (const s of ["gui", "desktop", "local", "cli", "tui", "", "Desktop"]) assert.equal(sourceKey(s), "hermes", s)
  assert.equal(sourceKey(undefined), "hermes")
  assert.equal(sourceKey("Telegram"), "telegram")
  assert.equal(sourceKey("cron"), "cron")
  assert.equal(sourceLabel("hermes"), "Hermes")
  assert.equal(sourceLabel("telegram"), "Telegram")
  assert.equal(sourceLabel("api_server"), "API")
  assert.equal(sourceLabel("respeaker"), "Respeaker")
  assert.equal(sourceLabel("home_bot"), "Home Bot")
})

test("скрытые источники: сессия текущей вкладки видна всегда", () => {
  const list = [
    { id: "a", source: "gui" },
    { id: "b", source: "cron" },
    { id: "c", source: "telegram" },
    { id: "d", source: "cron" },
  ]
  assert.equal(visibleSessions(list, [], null), list)
  assert.deepEqual(visibleSessions(list, ["cron"], null).map((s) => s.id), ["a", "c"])
  assert.deepEqual(visibleSessions(list, ["cron", "hermes"], "d").map((s) => s.id), ["c", "d"])
})

test("пункты «Источники»: Hermes первым, скрытые остаются в списке; переключение", () => {
  assert.deepEqual(knownSources([{ source: "telegram" }, { source: "local" }, { source: "cron" }], ["respeaker"]), ["hermes", "cron", "respeaker", "telegram"])
  assert.deepEqual(toggleSource(["cron"], "telegram"), ["cron", "telegram"])
  assert.deepEqual(toggleSource(["cron", "telegram"], "cron"), ["telegram"])
})
