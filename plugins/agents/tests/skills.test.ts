import assert from "node:assert/strict"
import { test } from "node:test"

import type { SkillsReport } from "@nakama/plugin-api"

import { groupSkills, selectSkills, skillStats } from "../src/skills-model.ts"

const report: SkillsReport = {
  agents: ["pi", "claude", "hermes"],
  locations: [
    { kind: "shared", path: "/h/.agents/skills", agents: ["pi", "codex"], exists: true },
    { kind: "claude", path: "/h/.claude/skills", agents: ["claude"], exists: true },
    { kind: "hermes", path: "/h/.hermes/skills", agents: ["hermes"], exists: true },
  ],
  skills: [
    { name: "draw", description: "Рисует схемы", location: 0, path: "/h/.agents/skills/draw", file: "/h/.agents/skills/draw/SKILL.md", link: null, category: null, disabled: false },
    { name: "draw", description: "", location: 1, path: "/h/.claude/skills/draw", file: "/h/.agents/skills/draw/SKILL.md", link: "/h/.agents/skills/draw", category: null, disabled: false },
    { name: "draw", description: "", location: 2, path: "/h/.hermes/skills/draw", file: "/h/.hermes/skills/draw/SKILL.md", link: null, category: null, disabled: true },
    { name: "gone", description: "", location: 1, path: "/h/.claude/skills/gone", file: null, link: "/nowhere", category: null, disabled: false },
    { name: "deploy", description: "Выкладка на сервер", location: 2, path: "/h/.hermes/skills/ops/deploy", file: "/h/.hermes/skills/ops/deploy/SKILL.md", link: null, category: "ops", disabled: false },
  ],
  usage: [
    { agent: "hermes", skill: "deploy", count: 5, lastUsed: "2026-01-01T00:00:00+00:00" },
    { agent: "pi", skill: "draw", count: 1, lastUsed: "2026-02-01T00:00:00Z" },
  ],
}

test("навыки сводятся по имени: агенты, выключенные, конфликт, битая ссылка", () => {
  const groups = groupSkills(report)
  const draw = groups.find((g) => g.name === "draw")!
  assert.deepEqual(draw.agents, ["pi", "claude", "codex"])
  assert.deepEqual(draw.disabled, ["hermes"])
  assert.equal(draw.description, "Рисует схемы")
  assert.equal(draw.conflict, true)
  assert.equal(groups.find((g) => g.name === "gone")!.broken, true)
  assert.deepEqual(skillStats(groups), { total: 3, used: 2, shared: 1, problems: 2 })
})

test("фильтры и порядок", () => {
  const groups = groupSkills(report)
  const q = { text: "", agent: null, filter: "all", sort: "recent" } as const
  assert.deepEqual(selectSkills(groups, q).map((g) => g.name), ["draw", "deploy", "gone"])
  assert.deepEqual(selectSkills(groups, { ...q, sort: "count" }).map((g) => g.name), ["deploy", "draw", "gone"])
  assert.deepEqual(selectSkills(groups, { ...q, agent: "hermes" }).map((g) => g.name), ["deploy", "draw"])
  // Использование считается по выбранному агенту: Hermes `draw` не вызывал.
  assert.deepEqual(selectSkills(groups, { ...q, agent: "hermes", filter: "unused" }).map((g) => g.name), ["draw"])
  assert.deepEqual(selectSkills(groups, { ...q, filter: "problems" }).map((g) => g.name), ["draw", "gone"])
  assert.deepEqual(selectSkills(groups, { ...q, text: "СЕРВЕР выклад" }).map((g) => g.name), ["deploy"])
})
