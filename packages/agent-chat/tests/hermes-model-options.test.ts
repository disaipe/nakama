import assert from "node:assert/strict"
import { test } from "node:test"

import { modelOptions, type HermesRequest } from "../src/hermes/client.ts"

const stub = (result: unknown) => {
  const calls: { method: string; params: unknown }[] = []
  const request: HermesRequest = async <T>(method: string, params?: object) => {
    calls.push({ method, params })
    return result as T
  }
  return { calls, request }
}

test("modelOptions просит только провайдеров, подключённых пользователем", async () => {
  const { calls, request } = stub({ providers: [] })
  await modelOptions(request, null)
  await modelOptions(request, "s1")
  assert.deepEqual(
    calls.map((c) => c.params),
    [{ explicit_only: true }, { explicit_only: true, session_id: "s1" }],
  )
})

test("modelOptions отбрасывает провайдеров без входа и без моделей", async () => {
  const { request } = stub({
    model: "m1",
    provider: "anthropic",
    providers: [
      { slug: "anthropic", name: "Anthropic", models: ["m1"], is_current: true },
      { slug: "openai", name: "OpenAI", models: ["m2"], authenticated: false },
      { slug: "empty", name: "Empty", models: [] },
    ],
  })
  const r = await modelOptions(request, null)
  assert.deepEqual(
    r.providers.map((p) => p.slug),
    ["anthropic"],
  )
})
