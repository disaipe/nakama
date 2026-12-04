import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { agentChatTranslations } from "../src/i18n.ts"
import type { NoticeKind } from "../src/machine.ts"

const SRC = new URL("../src/", import.meta.url)

/** Все исходники пакета (с подпапками). */
function sources(dir: URL = SRC): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...sources(new URL(`${e.name}/`, dir)))
    else if (/\.tsx?$/.test(e.name)) out.push(readFileSync(new URL(e.name, dir), "utf8"))
  }
  return out
}

/**
 * Ключи, которые компоненты пакета переводят: `t("…")` (и ветки условия в `t(…)`), третий аргумент `copyText` и начала
 * составных ключей `` t(`note.${kind}`) ``.
 */
function usedKeys(): { keys: Set<string>; prefixes: Set<string> } {
  const keys = new Set<string>(["copied", "media.hint", "media.externalHint", "media.htmlHint", "media.viewHint"])
  const prefixes = new Set<string>()
  for (const text of sources()) {
    for (const m of text.matchAll(/\bt\(\s*"([^"]+)"/g)) keys.add(m[1]!)
    // Ключ из условия: `t(retry ? "msg.retry" : "msg.rewind")`.
    for (const m of text.matchAll(/\bt\(([^()]*\?[^()]*)\)/g)) for (const k of m[1]!.matchAll(/"([a-z]+\.[A-Za-z.-]+)"/g)) keys.add(k[1]!)
    for (const m of text.matchAll(/\bt\(\s*`([^`$]+)\$\{/g)) prefixes.add(m[1]!)
    for (const m of text.matchAll(/copyText\([^,]+,[^,]+,\s*"([^"]+)"/g)) keys.add(m[1]!)
  }
  return { keys, prefixes }
}

/** Ключ без суффикса множественного числа i18next: `note.group_few` → `note.group`. */
const base = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, "")

const strings = (lang: string) => agentChatTranslations[lang] as Record<string, string>

test("каждая строка компонентов пакета есть на обоих языках", () => {
  const { keys } = usedKeys()
  for (const lang of ["en", "ru"]) {
    const have = new Set(Object.keys(strings(lang)).map(base))
    const missing = [...keys].filter((k) => !have.has(k))
    assert.deepEqual(missing, [], `нет перевода (${lang})`)
  }
})

test("лишних строк в пакете нет", () => {
  const { keys, prefixes } = usedKeys()
  const extra = Object.keys(strings("en")).filter((k) => !keys.has(base(k)) && ![...prefixes].some((p) => k.startsWith(p)))
  assert.deepEqual(extra, [])
})

test("у каждого вида уведомления есть название и сводка на обоих языках", () => {
  const kinds: NoticeKind[] = ["process", "watch", "agents", "cron", "other"]
  for (const lang of ["en", "ru"]) {
    const have = new Set(Object.keys(strings(lang)).map(base))
    for (const kind of kinds) {
      assert.ok(have.has(`note.${kind}`), `note.${kind} (${lang})`)
      assert.ok(have.has(`note.sum.${kind}`), `note.sum.${kind} (${lang})`)
    }
  }
})

test("формы множественного числа: в en две, в ru четыре", () => {
  for (const [lang, forms] of [
    ["en", ["one", "other"]],
    ["ru", ["one", "few", "many", "other"]],
  ] as const) {
    const keys = Object.keys(strings(lang))
    const plural = new Set(keys.filter((k) => k !== base(k)).map(base))
    for (const b of plural) for (const f of forms) assert.ok(keys.includes(`${b}_${f}`), `${b}_${f} (${lang})`)
  }
})
