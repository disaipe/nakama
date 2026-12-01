import assert from "node:assert/strict"
import { test } from "node:test"

import { busyMode, commandTurnText, completionKind, hardBreaks, preview, retryText, rollbackRequest, undoCount, userTurnFromEnd, looksPreformatted, splitNotice, userDisplayText, parseCatalog, parseDispatch, planSlash, splitSlash } from "../src/slash.ts"

// Кусок настоящего `commands.catalog` (Hermes пользователя).
const catalog = parseCatalog({
  canon: { "/new": "/new", "/reset": "/new", "/compact": "/compress", "/q": "/queue", "/fork": "/branch", "/ctx": "/context" },
  commands: { "/new": { desktop: null }, "/kanban": { desktop: "advanced" }, "/cron": { desktop: "terminal" } },
})

test("разбор команды: имя без регистра, остаток строки", () => {
  assert.deepEqual(splitSlash("/Plan  сделай план\nвторая строка"), { name: "/plan", arg: "сделай план\nвторая строка" })
  assert.deepEqual(splitSlash("/new"), { name: "/new", arg: "" })
  assert.equal(splitSlash("/home/me/file.txt"), null, "путь не команда")
  assert.equal(splitSlash("текст"), null)
  assert.equal(catalog.surface["/cron"], "terminal")
})

test("план: свои действия, синонимы из каталога, следующие этапы, внешние, остальное: Hermes", () => {
  assert.deepEqual(planSlash("/reset", catalog), { kind: "local", action: "new", name: "/new", arg: "" })
  assert.deepEqual(planSlash("/q потом это", catalog), { kind: "local", action: "queue", name: "/queue", arg: "потом это" })
  assert.deepEqual(planSlash("/model gpt-5 --provider openai", catalog), { kind: "local", action: "model", name: "/model", arg: "gpt-5 --provider openai" })
  assert.deepEqual(planSlash("/compact про API", catalog), { kind: "local", action: "compress", name: "/compress", arg: "про API" })
  assert.deepEqual(planSlash("/fork", catalog), { kind: "local", action: "branch", name: "/branch", arg: "" })
  assert.deepEqual(planSlash("/background собери отчёт", catalog), { kind: "local", action: "bg", name: "/background", arg: "собери отчёт" })
  assert.deepEqual(planSlash("/save", catalog), { kind: "later", name: "/save" })
  assert.deepEqual(planSlash("/pet", catalog), { kind: "absent", name: "/pet" })
  assert.deepEqual(planSlash("/ctx", catalog), { kind: "gateway", name: "/context", arg: "" })
  assert.deepEqual(planSlash("/3d-print-replica-modeling probe", catalog), { kind: "gateway", name: "/3d-print-replica-modeling", arg: "probe" })
  // /profile без имени: сведения от Hermes, с именем: переключение.
  assert.equal(planSlash("/profile", catalog)?.kind, "gateway")
  assert.equal(planSlash("/profile work", catalog)?.kind, "local")
})

test("подсказка: внешние скрыты, следующие этапы помечены", () => {
  assert.equal(completionKind("/skin", catalog), "hide")
  assert.equal(completionKind("/compact", catalog), "ok")
  assert.equal(completionKind("/save", catalog), "later")
  assert.equal(completionKind("/plan", catalog), "ok")
})

test("ответ slash.exec по типам (живые ответы Hermes)", () => {
  assert.deepEqual(parseDispatch({ type: "exec", output: "📖 Hermes Commands" }), { type: "exec", output: "📖 Hermes Commands" })
  assert.deepEqual(parseDispatch({ type: "send", message: "[/plan \u2014 plan mode]\n\nFor this turn…", display: "/plan probe only", notice: "Planning: probe only" }), {
    type: "send",
    message: "[/plan \u2014 plan mode]\n\nFor this turn…",
    notice: "Planning: probe only",
    display: "/plan probe only",
  })
  assert.deepEqual(parseDispatch({ type: "skill", name: "work", message: "[IMPORTANT: …", display: "/work probe" }), {
    type: "skill",
    name: "work",
    message: "[IMPORTANT: …",
    display: "/work probe",
  })
  assert.deepEqual(parseDispatch({ type: "prefill", message: "старый текст" }), { type: "prefill", message: "старый текст", notice: "" })
  assert.deepEqual(parseDispatch({ type: "alias", target: "compress" }), { type: "alias", target: "compress" })
  // Старый gateway: текст без типа.
  assert.deepEqual(parseDispatch({ output: "ok", warning: "careful" }), { type: "exec", output: "ok\ncareful" })
  // Кривой send без message: как текст, не отправка пустого.
  assert.equal(parseDispatch({ type: "send" }).type, "exec")
})

test("сообщение команды в истории показывается её именем", () => {
  assert.equal(commandTurnText("[/plan \u2014 plan mode]\n\nFor this turn, you are in PLAN MODE"), "/plan")
  assert.equal(commandTurnText("[/learn] The user wants you to learn"), "/learn")
  assert.equal(commandTurnText("[/init] The user wants you to generate"), "/init")
  assert.equal(commandTurnText("[IMPORTANT: The user has invoked the \"x\" skill"), null)
  assert.equal(commandTurnText("[ссылка](http://x)"), null)
  assert.equal(commandTurnText("обычный текст"), null)
})

test("пузырь пользователя: навык и команда вызовом, обычный текст как есть", () => {
  assert.equal(userDisplayText('[IMPORTANT: The user has invoked the "work" skill, indicating…'), "/work")
  assert.equal(userDisplayText("[/plan \u2014 plan mode]\n\nFor this turn"), "/plan")
  assert.equal(userDisplayText("привет"), "привет")
})

test("ответ команды: Markdown или псевдографика как есть; первая строка это команда", () => {
  assert.ok(!looksPreformatted("📊 **Hermes Gateway Status**\n\n**Session ID:** `x`"))
  assert.ok(looksPreformatted("+----------------------+\n|  (^_^) Scheduled Tasks |\n+----------------------+"))
  assert.ok(looksPreformatted("Commands:\n    /cron list"))
  assert.ok(looksPreformatted("curator: ENABLED\n  runs: 5") === false)
  assert.deepEqual(splitNotice("/status\n**ok**"), { command: "/status", body: "**ok**" })
  assert.deepEqual(splitNotice("/compress is not supported in nakama yet."), { command: "/compress is not supported in nakama yet.", body: "" })
  assert.deepEqual(splitNotice("Planning: x"), { command: null, body: "Planning: x" })
})

test("переносы строк ответа команды сохраняются, блоки кода и абзацы как есть", () => {
  assert.equal(hardBreaks("**ID:** x\n**Model:** y\n\nabzac"), "**ID:** x  \n**Model:** y\n\nabzac")
  assert.equal(hardBreaks("a\n```\nb\nc\n```"), "a\n```\nb\nc\n```", "перед блоком кода перенос не нужен")
})

test("/undo и /retry: N-й с конца ход человека; служебные, сжатые и пересказ: мимо", () => {
  const rows = [
    { role: "user", content: "первый", row_id: 1 },
    { role: "assistant", content: "ответ", row_id: 2 },
    { role: "user", content: "[CONTEXT COMPACTION] пересказ", row_id: 3 },
    { role: "user", content: "старый", row_id: 4, archived: true },
    { role: "user", content: "служебный", row_id: 5, display_kind: "system_note" },
    { role: "user", content: "поправка", row_id: 6, display_kind: "steer" },
    { role: "user", content: "без id" },
    { role: "user", content: "последний", row_id: 8 },
  ]
  assert.equal(userTurnFromEnd(rows, 1)?.row_id, 8)
  assert.equal(userTurnFromEnd(rows, 2)?.row_id, 6)
  assert.equal(userTurnFromEnd(rows, 3)?.row_id, 1)
  assert.equal(userTurnFromEnd(rows, 4), null)
  assert.equal(undoCount(""), 1)
  assert.equal(undoCount("3"), 3)
  assert.equal(undoCount("0"), null)
  assert.equal(undoCount("два"), null)
})

test("/retry повторяет только текст: картинки и неизвестные части: нельзя", () => {
  assert.equal(retryText("привет"), "привет")
  assert.equal(retryText([{ type: "text", text: "а" }, { type: "input_text", text: "б" }]), "аб")
  assert.equal(retryText("  "), "")
  assert.equal(retryText([{ type: "image_url", image_url: "x" }]), null)
  assert.equal(retryText([{ type: "text", text: "а", cache: true }]), null)
  assert.equal(retryText(null), null)
})

test("/rollback: список, разница, восстановление; неверное: подсказка", () => {
  assert.deepEqual(rollbackRequest(""), { method: "rollback.list", params: {} })
  assert.deepEqual(rollbackRequest("list"), { method: "rollback.list", params: {} })
  assert.deepEqual(rollbackRequest("diff 2"), { method: "rollback.diff", params: { hash: "2" } })
  assert.deepEqual(rollbackRequest("2 src/a b.ts --all"), { method: "rollback.restore", params: { hash: "2", file_path: "src/a b.ts", all: true } })
  assert.equal(rollbackRequest("diff"), null)
  assert.equal(rollbackRequest("list --all"), null)
  assert.equal(preview("x".repeat(60)).length, 51)
})

test("busyMode: значение busy_input_mode Hermes, неизвестное: interrupt (как Hermes desktop)", () => {
  assert.equal(busyMode("interrupt"), "interrupt")
  assert.equal(busyMode(" Steer "), "steer")
  assert.equal(busyMode("queue"), "queue")
  assert.equal(busyMode("weird"), "interrupt")
  assert.equal(busyMode(undefined), "interrupt")
})
