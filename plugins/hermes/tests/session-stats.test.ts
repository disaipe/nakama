import assert from "node:assert/strict"
import { test } from "node:test"

import type { Item } from "../src/model.ts"
import { agentFiles, contextMeter, parseStats, sameFiles, sessionFacts } from "../src/session-stats.ts"

// Живой ответ session.stats (Hermes, 27.11.2026).
const LIVE = {
  input_tokens: 22, output_tokens: 3431, cache_read_tokens: 788315, cache_write_tokens: 75988, prompt_tokens: 864325,
  completion_tokens: 3431, total_tokens: 867756, reasoning_tokens: 832, api_calls: 10, last_prompt_tokens: 99856,
  context_tokens: 87528, context_length: 1000000, config_context_length: null, context_source: "provider_usage",
  compression_count: 0, avg_latency_s: 5.04, tokens_per_s: 68.08, last_turn_tokens: 3431, rate_limit: null,
  active_subagents: 0, model: "claude-opus-5-5", provider: "anthropic", fallback_model: null,
}
const fmt = { rate: (n: string) => `${n} tok/s`, seconds: (n: string) => `${n} s`, unknown: { value: "unknown", title: "after reply" } }
const noLive = { model: null, provider: null, reasoning: null, usage: null }

test("сессия: строки /status из живого ответа session.stats", () => {
  const f = sessionFacts(parseStats(LIVE), noLive, "en", fmt)
  assert.deepEqual(
    f.rows.map((r) => [r.key, r.value]),
    [
      ["model", "claude-opus-5-5"],
      ["provider", "anthropic"],
      ["context", "87.5K / 1M · 9%"],
      ["total", "867.8K"],
      ["cache", "91%"],
      ["io", "864.3K / 3.4K"],
      ["thinking", "832"],
      ["calls", "10"],
      ["speed", "68 tok/s · 5.0 s"],
      ["compressions", "0"],
    ],
  )
  assert.equal(f.context, 0.087528)
  assert.equal(f.rows.find((r) => r.key === "context")?.title, "87,528 / 1,000,000")
})

test("сессия: без живого агента контекст 0 показывается как «неизвестно» с подсказкой", () => {
  // Ответ session.stats для выгруженного агента (usage_stats(None)): context_tokens 0, предела нет.
  const stats = parseStats({ ...LIVE, last_prompt_tokens: 0, context_tokens: 0, context_length: null, avg_latency_s: null, tokens_per_s: null })
  assert.equal(stats.contextTokens, null)
  const f = sessionFacts(stats, noLive, "en", fmt)
  assert.deepEqual(f.rows.find((r) => r.key === "context"), { key: "context", value: "unknown", title: "after reply" })
  assert.equal(f.context, null)
  // Живое значение из чата важнее неизвестного из статистики.
  const live = { ...noLive, usage: { contextTokens: 1200, contextLength: 10000 } }
  assert.equal(sessionFacts(stats, live, "en", fmt).rows.find((r) => r.key === "context")?.value, "1.2K / 10K · 12%")
})

test("сессия: живое состояние чата важнее статистики, пустое не показывается", () => {
  const live = { model: "gpt-x", provider: "openai", reasoning: "high", usage: { contextTokens: 500, contextLength: null } }
  const f = sessionFacts(parseStats({ model: "old", total_tokens: 0 }), live, "ru", fmt)
  assert.deepEqual(f.rows.map((r) => [r.key, r.value]), [["model", "gpt-x"], ["provider", "openai"], ["reasoning", "high"], ["context", "500"]])
  assert.equal(f.context, null)
  assert.deepEqual(sessionFacts(null, noLive, "ru", fmt), { rows: [], context: null })
  // Intl ставит неразрывные пробелы.
  const ru = sessionFacts(parseStats(LIVE), noLive, "ru", fmt).rows.find((r) => r.key === "context")!.value.replace(/\u00a0/g, " ")
  assert.equal(ru, "87,5 тыс. / 1 млн · 9%")
})

const a = (id: string, text: string, streaming = false): Item => ({ kind: "assistant", id, text, streaming })

test("файлы агента: MEDIA из ответов, без повторов, свежие сверху, код и идущий ответ не считаются", () => {
  const items: Item[] = [
    a("r1", "Готово: MEDIA:/w/task.md\nMEDIA:/w/bench.php"),
    { kind: "user", id: "u1", text: "MEDIA:/w/mine.png" } as Item,
    a("r2", "Обновил MEDIA:/w/task.md и `MEDIA:/w/code.md`\n```\nMEDIA:/w/block.md\n```\nMEDIA:/w/shot.png"),
    a("r3", "MEDIA:/w/half.md", true),
  ]
  const files = agentFiles(items)
  assert.deepEqual(files, [
    { path: "/w/shot.png", itemId: "r2" },
    { path: "/w/task.md", itemId: "r2" },
    { path: "/w/bench.php", itemId: "r1" },
  ])
  assert.ok(sameFiles(files, agentFiles(items)))
  assert.ok(!sameFiles(files, files.slice(1)))
})

test("индикатор контекста: процент и пороги цвета 75% и 90% по видимому проценту", () => {
  assert.deepEqual(contextMeter(116_912, 1_000_000), { percent: 12, level: "normal" })
  assert.deepEqual(contextMeter(744_000, 1_000_000), { percent: 74, level: "normal" })
  // 74,6% видно как «75%», и цвет уже жёлтый.
  assert.deepEqual(contextMeter(746_000, 1_000_000), { percent: 75, level: "warning" })
  assert.deepEqual(contextMeter(895_000, 1_000_000), { percent: 90, level: "critical" })
  assert.deepEqual(contextMeter(1_200_000, 1_000_000), { percent: 100, level: "critical" })
  assert.deepEqual(contextMeter(0, 1_000_000), { percent: 0, level: "normal" })
  // Предел неизвестен: процента нет.
  assert.deepEqual(contextMeter(5000, null), { percent: null, level: "normal" })
})
