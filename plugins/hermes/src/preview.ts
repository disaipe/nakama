/**
 * HTML-превью агента (`::preview{file="…"}`) в песочнице: документ для `srcdoc` и проверка
 * сообщений из него. Чистые функции (тест — `tests/preview.test.ts`); рамку рисует `preview-frame.tsx`.
 *
 * Как в Hermes desktop: `iframe sandbox="allow-scripts"` без `allow-same-origin` — скрипты
 * работают, но до приложения документ не дотянется. Перед документом — пролог: токены темы
 * под общими именами (`--foreground`, `--muted-foreground`, `--accent`, `--border`, `--card`),
 * шрифт, нулевые поля, прозрачный фон; свои стили страницы их перекрывают. Высоту документ
 * сообщает сам (`postMessage` с меткой рамки), `window.hermes.send(prompt)` и
 * `data-hermes-send="…"` отправляют агенту сообщение.
 */

export const PREVIEW_MIN_HEIGHT = 120
export const PREVIEW_MAX_HEIGHT = 1200
export const PREVIEW_DEFAULT_HEIGHT = 280
/** Сообщение от виджета — фраза, а не данные; длиннее — отказ (не обрезка). */
export const INTENT_MAX_LENGTH = 500
/** Не чаще раза в секунду на рамку — щелчки человека. */
export const INTENT_THROTTLE_MS = 1000

const SIZE = "hermes-inline-preview-size"
const INTENT = "hermes-inline-preview-intent"
const ACK = "hermes-inline-preview-intent-ack"

export interface PreviewTheme {
  vars: Record<string, string>
  font: string
  dark: boolean
}

const esc = (s: string) => s.replace(/[<>]/g, "")

/** Скрипт пролога: высота содержимого и `window.hermes.send`. */
function prologueScript(token: string): string {
  const t = JSON.stringify(token)
  return `<script>(function(){var t=${t},n=0,w={},last=0;
function size(){var b=document.body;if(!b)return;var h=Math.ceil(Math.max(b.scrollHeight,b.getBoundingClientRect().height));
if(Math.abs(h-last)<4)return;last=h;parent.postMessage({type:${JSON.stringify(SIZE)},token:t,height:h},"*")}
addEventListener("load",size);if(window.ResizeObserver)addEventListener("DOMContentLoaded",function(){new ResizeObserver(size).observe(document.body);size()});
addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||d.type!==${JSON.stringify(ACK)}||d.token!==t||!w[d.id])return;var r=w[d.id];delete w[d.id];r(d.ack)});
function send(p){if(typeof p!=="string"||!p.trim())return Promise.resolve({ok:false,error:"invalid"});var id=++n;return new Promise(function(res){
var k=setTimeout(function(){if(w[id]){delete w[id];res({ok:false,error:"undelivered"})}},5000);w[id]=function(a){clearTimeout(k);res(a)};
parent.postMessage({type:${JSON.stringify(INTENT)},token:t,id:id,prompt:p},"*")})}
window.hermes={send:send,maxLength:${INTENT_MAX_LENGTH}};
addEventListener("click",function(e){var el=e.target&&e.target.closest?e.target.closest("[data-hermes-send]"):null;if(el)send(el.getAttribute("data-hermes-send")||"")},true)})()</script>`
}

/** Документ рамки: пролог (тема, высота, `hermes.send`) + страница агента. */
export function previewDocument(html: string, token: string, theme: PreviewTheme): string {
  const vars = Object.entries(theme.vars)
    .filter(([, v]) => v.trim())
    .map(([k, v]) => `${k}:${esc(v.trim())}`)
    .join(";")
  const style = `<style>:root{${vars};color-scheme:${theme.dark ? "dark" : "light"}}html,body{margin:0;padding:0;background:transparent}body{font-family:${esc(theme.font)};color:var(--foreground)}</style>`
  const prologue = `<meta charset="utf-8">${style}${prologueScript(token)}`
  // Пролог — в начало <head> (или после <html>/doctype): перед doctype страница ушла бы в quirks mode.
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html)
    if (m) return html.slice(0, m.index + m[0].length) + prologue + html.slice(m.index + m[0].length)
  }
  return prologue + html
}

export const clampHeight = (h: number) => Math.min(PREVIEW_MAX_HEIGHT, Math.max(PREVIEW_MIN_HEIGHT, Math.round(h)))

export type IntentAck = { ok: true } | { ok: false; error: "invalid" | "too_long" | "throttled" | "undelivered"; retryAfterMs?: number; maxLength?: number }

export type FrameMessage =
  | { kind: "size"; height: number }
  | { kind: "intent"; id: number | null; prompt: string }
  | { kind: "reject"; id: number | null; ack: IntentAck }

/**
 * Сообщение из рамки: только своего типа и со своей меткой (чужое — `null`, без ответа).
 * Намерение: пустое и слишком длинное — отказ, чаще раза в секунду — отказ с `retryAfterMs`.
 */
export function readFrameMessage(data: unknown, token: string, now: number, lastIntentAt: number): FrameMessage | null {
  if (!data || typeof data !== "object") return null
  const d = data as { type?: unknown; token?: unknown; height?: unknown; id?: unknown; prompt?: unknown }
  if (d.token !== token) return null
  if (d.type === SIZE) return typeof d.height === "number" && Number.isFinite(d.height) ? { kind: "size", height: clampHeight(d.height) } : null
  if (d.type !== INTENT) return null
  const id = typeof d.id === "number" && Number.isSafeInteger(d.id) ? d.id : null
  const prompt = typeof d.prompt === "string" ? d.prompt.trim() : ""
  if (!prompt) return { kind: "reject", id, ack: { ok: false, error: "invalid" } }
  if (prompt.length > INTENT_MAX_LENGTH) return { kind: "reject", id, ack: { ok: false, error: "too_long", maxLength: INTENT_MAX_LENGTH } }
  if (lastIntentAt > 0 && now - lastIntentAt < INTENT_THROTTLE_MS) {
    return { kind: "reject", id, ack: { ok: false, error: "throttled", retryAfterMs: INTENT_THROTTLE_MS - (now - lastIntentAt) } }
  }
  return { kind: "intent", id, prompt }
}

export const ackMessage = (token: string, id: number, ack: IntentAck) => ({ type: ACK, token, id, ack })
