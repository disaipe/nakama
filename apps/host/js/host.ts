/**
 * Точка входа логики `nakama-host` (docs/plans/agent-host.md, этап 3): тот же код плагина
 * agents, что в окне (`AgentsStore`, драйверы ACP и Hermes, `PhoneLink`), без React и окна.
 * Связь с ядром: мост stdio (`bridge.ts`), `ctx` хоста (`ctx.ts`). Роль хоста в канале
 * телефона: `host` (у окна `pc`); копии картинок делает ядро (`media_preview`).
 */
import "./shims.ts"

import { createInterface } from "node:readline"

import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { CHAT_STATE_KEYS } from "@nakama/agent-chat/session-tree.ts"

import { COMPANION_STATE_KEYS, PhoneLink } from "../../../plugins/agents/src/companion.ts"
import type { Preview } from "../../../plugins/agents/src/companion-media.ts"
import { translations } from "../../../plugins/agents/src/i18n.ts"
import { AGENTS_STATE_KEYS, AgentsStore } from "../../../plugins/agents/src/store.ts"

import { Bridge } from "./bridge.ts"
import { createHostContext, log } from "./ctx.ts"

const bridge = new Bridge({ write: (line) => void process.stdout.write(line + "\n") })

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on("line", (line) => bridge.receive(line))
// Ядро закрыло stdin (вышло или упало): логике незачем жить.
input.on("close", () => {
  bridge.closeAll("nakama-host closed the bridge")
  process.exit(0)
})

process.on("unhandledRejection", (e) => log.warn("unhandled:", e instanceof Error ? (e.stack ?? e.message) : e))
process.on("uncaughtException", (e) => log.error("uncaught:", e.stack ?? e.message))

const language = /^ru/i.test(process.env.LANG ?? process.env.LC_ALL ?? "") ? "ru" : "en"

async function main() {
  const [info, settings, state] = await Promise.all([
    bridge.call<{ name: string; data: string; version: string }>("host_info"),
    bridge.call<Record<string, unknown>>("settings_load", { doc: "settings" }),
    bridge.call<Record<string, unknown>>("settings_load", { doc: "state" }),
  ])
  log.info(`logic started: host "${info.name}", nakama-host ${info.version}`)
  const host = createHostContext(bridge, { settings, state, language })
  const ctx = host.ctx
  ctx.i18n.addTranslations(agentChatTranslations)
  ctx.i18n.addTranslations(translations)
  ctx.state.moveFromSettings([...CHAT_STATE_KEYS, ...AGENTS_STATE_KEYS, ...COMPANION_STATE_KEYS])

  const store = new AgentsStore(ctx)
  store.init()
  const preview = (bytes: Uint8Array, mime: string) => bridge.call<Preview>("media_preview", { data: Buffer.from(bytes).toString("base64"), mime })
  const link = new PhoneLink(ctx, store, { role: "host", preview })

  // Командная строка поменяла агентов, настройки или связь с телефоном.
  bridge.on("agents", () => {
    void store.loadAgents().then(() => link.applySettings())
  })
  bridge.on("settings", () => link.applySettings())
  bridge.on("phone", () => void link.refresh())

  let stopping = false
  bridge.on("shutdown", () => {
    if (stopping) return
    stopping = true
    log.info("logic stopping")
    link.dispose()
    store.dispose()
    host.dispose()
    // Последние вызовы (отключение агентов, настройки) успевают уйти в ядро.
    setTimeout(() => process.exit(0), 300)
  })

  await store.loadAgents()
  await link.init()
  log.info(`phone link: ${link.status ? "on" : "off"}, agents: ${store.agents.map((a) => `${a.id}${a.approved ? "" : " (not approved)"}`).join(", ") || "none"}`)
}

main().catch((e: unknown) => {
  log.error("start failed:", e instanceof Error ? (e.stack ?? e.message) : JSON.stringify(e))
  process.exit(1)
})
