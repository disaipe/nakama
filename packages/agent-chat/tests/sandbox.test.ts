import assert from "node:assert/strict"
import { test } from "node:test"
import vm from "node:vm"

import { prependToHead, SANDBOX_STORAGE_SCRIPT, sandboxDocument } from "@nakama/plugin-api"
import { previewDocument } from "../src/preview.ts"

const THEME = { vars: { "--foreground": "#000" }, font: "sans-serif", dark: false }
// Массив из другого контекста vm: сравнивать копию в этом.
const here = (v: unknown) => JSON.parse(JSON.stringify(v))
const body = (script: string) => script.replace(/^<script>/, "").replace(/<\/script>$/, "")

/** Окно песочницы: чтение `localStorage`/`sessionStorage` выбрасывает, как без `allow-same-origin`. */
function sandboxWindow() {
  const win: Record<string, unknown> = {}
  for (const n of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(win, n, {
      configurable: true,
      get() {
        throw new Error("SecurityError: The operation is insecure.")
      },
    })
  }
  win.window = win
  return vm.createContext(win)
}

test("хранилище в памяти: страница, читающая localStorage в песочнице, не обрывается", () => {
  const win = sandboxWindow()
  vm.runInContext(body(SANDBOX_STORAGE_SCRIPT), win)
  // Как макет: чтение при старте, запись при щелчке.
  const out = here(vm.runInContext(
    `var s = JSON.parse(localStorage.getItem("k") || "{}"); localStorage.setItem("k", JSON.stringify({ a: 1 }));
     sessionStorage.setItem("x", 2);
     [s.a === undefined, localStorage.getItem("k"), localStorage.length, localStorage.key(0), localStorage.key(5), sessionStorage.getItem("x")]`,
    win,
  ))
  assert.deepEqual(out, [true, '{"a":1}', 1, "k", null, "2"])
  vm.runInContext(`localStorage.removeItem("k"); sessionStorage.clear()`, win)
  assert.deepEqual(here(vm.runInContext(`[localStorage.getItem("k"), localStorage.length, sessionStorage.length]`, win)), [null, 0, 0])
})

test("доступное хранилище не подменяется", () => {
  const real = { getItem: () => "real" }
  const win = vm.createContext({ localStorage: real, sessionStorage: real })
  vm.runInContext(`var window = this;` + body(SANDBOX_STORAGE_SCRIPT), win)
  assert.equal(vm.runInContext(`localStorage.getItem("a")`, win), "real")
})

test("prependToHead: после <head>, иначе после <html> или doctype, иначе в начало", () => {
  assert.equal(prependToHead('<!doctype html><html lang="ru"><head><title>x</title></head>', "S"), '<!doctype html><html lang="ru"><head>S<title>x</title></head>')
  assert.equal(prependToHead("<!DOCTYPE html><html><body>b</body></html>", "S"), "<!DOCTYPE html><html>S<body>b</body></html>")
  assert.equal(prependToHead("<!doctype html><p>b", "S"), "<!doctype html>S<p>b")
  assert.equal(prependToHead("<p>b</p>", "S"), "S<p>b</p>")
})

test("хранилище стоит раньше скриптов страницы: в странице «Файл» и в превью агента", () => {
  const page = "<!doctype html><html><head><style>a{}</style></head><body><script>localStorage.getItem('k')</script></body></html>"
  for (const doc of [sandboxDocument(page), previewDocument(page, "t", THEME)]) {
    const shim = doc.indexOf(SANDBOX_STORAGE_SCRIPT)
    assert.ok(shim > 0 && shim < doc.indexOf("localStorage.getItem('k')"))
    assert.ok(doc.startsWith("<!doctype html><html><head>"))
  }
})
