import assert from "node:assert/strict"
import { test } from "node:test"

import { acpModelGroups, filterPickerGroups } from "../src/model-options.ts"

const option = {
  id: "model",
  name: "Model",
  category: "model",
  description: null,
  currentValue: "openai/gpt-5",
  options: [
    { value: "anthropic/claude-sonnet", name: "Claude Sonnet" },
    { value: "anthropic/claude-opus", name: "Claude Opus" },
    { value: "openai/gpt-5", name: "GPT-5" },
  ],
}

test("модели ACP группами по провайдеру, группа текущей первой при показе", () => {
  const groups = acpModelGroups(option)
  assert.deepEqual(
    groups.map((g) => [g.slug, g.current, g.models.map((m) => m.label)]),
    [
      ["anthropic", false, ["Claude Sonnet", "Claude Opus"]],
      ["openai", true, ["GPT-5"]],
    ],
  )
  assert.deepEqual(
    filterPickerGroups(groups, "").map((g) => g.slug),
    ["openai", "anthropic"],
  )
  // Без провайдера в значении: одна группа с именем настройки.
  const flat = acpModelGroups({ ...option, currentValue: "fast", options: [{ value: "fast", name: "Fast" }, { value: "smart", name: "Smart" }] })
  assert.deepEqual(flat.map((g) => [g.slug, g.name, g.current]), [["", "Model", true]])
  // pi-acp: провайдер и в подписи; внутри группы подпись без него.
  const pi = acpModelGroups({ ...option, currentValue: "anthropic/claude-opus-4-5", options: [{ value: "anthropic/claude-opus-4-5", name: "anthropic/Claude Opus 4.5" }, { value: "anthropic/x", name: "openai/X" }] })
  assert.deepEqual(pi[0]!.models.map((m) => m.label), ["Claude Opus 4.5", "openai/X"])
})

test("поиск по подписи, значению и имени группы", () => {
  const groups = acpModelGroups(option)
  assert.deepEqual(
    filterPickerGroups(groups, "opus").map((g) => [g.slug, g.models.map((m) => m.value), g.total]),
    [["anthropic", ["anthropic/claude-opus"], 2]],
  )
  assert.deepEqual(
    filterPickerGroups(groups, "OPENAI").map((g) => g.models.length),
    [1],
  )
  assert.deepEqual(filterPickerGroups(groups, "gpt-5").map((g) => g.slug), ["openai"])
  assert.deepEqual(filterPickerGroups(groups, "zzz"), [])
})
