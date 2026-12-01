/**
 * Слэш-команды Hermes в окне: что выполняет окно само, что выполняет Hermes (`slash.exec`), чего в nakama нет.
 * Чистые функции без `ctx`, проверяются модульными тестами.
 *
 * Список команд, синонимы и описания у Hermes (`commands.catalog`); здесь только то, что решает
 * окно: свои действия (как у Hermes desktop), команды следующих этапов и внешние функции Hermes
 * desktop, которых в nakama не будет.
 */

/** Команды, которые окно выполняет само (Hermes для сессии gateway их не выполняет). */
export type LocalAction =
  | "new"
  | "stop"
  | "model"
  | "sessions"
  | "queue"
  | "profile"
  | "compress"
  | "branch"
  | "undo"
  | "retry"
  | "steer"
  | "btw"
  | "bg"
  | "rollback"
  | "agents"

const LOCAL: Record<string, LocalAction> = {
  "/new": "new",
  "/clear": "new",
  "/stop": "stop",
  "/model": "model",
  "/resume": "sessions",
  "/sessions": "sessions",
  "/queue": "queue",
  // Без имени: сведения о профиле от Hermes; с именем: переключить профиль секции.
  "/profile": "profile",
  // Как у Hermes desktop: свои методы gateway (`session.mutate`, `session.steer`, `prompt.btw`…).
  "/compress": "compress",
  "/branch": "branch",
  "/undo": "undo",
  "/retry": "retry",
  "/steer": "steer",
  "/btw": "btw",
  "/bg": "bg",
  "/background": "bg",
  "/rollback": "rollback",
  "/agents": "agents",
}

/** Команды клиента, которые появятся на следующих этапах (сжатие, ветки, откат, субагенты…). */
const LATER = new Set([
  "/save",
  "/history",
  "/config",
  "/rollback",
  "/browser",
  "/handoff",
])

/** Внешние функции Hermes desktop и терминала: питомцы, темы, голосовое пробуждение, палитра. */
const ABSENT = new Set([
  "/pet",
  "/hatch",
  "/generate-pet",
  "/skin",
  "/wake",
  "/palette",
  "/timestamps",
  "/journey",
  "/memory-graph",
  "/statusbar",
  "/battery",
  "/indicator",
  "/redraw",
])

export interface SlashCatalog {
  /** Синоним → основное имя (`/reset` → `/new`). */
  canon: Record<string, string>
  /** Где команда не выполняется по мнению Hermes (`terminal`, `composer-voice`…); `null`: выполняется. */
  surface: Record<string, string | null>
}

export const EMPTY_CATALOG: SlashCatalog = { canon: {}, surface: {} }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export function parseCatalog(raw: unknown): SlashCatalog {
  const r = obj(raw)
  const canon: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj(r.canon))) if (typeof v === "string") canon[k.toLowerCase()] = v
  const surface: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(obj(r.commands))) {
    const d = obj(v).desktop
    surface[k.toLowerCase()] = typeof d === "string" ? d : null
  }
  return { canon, surface }
}

/** `/Name аргументы` → имя в нижнем регистре со слэшем и остаток строки. */
export function splitSlash(text: string): { name: string; arg: string } | null {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  return m ? { name: `/${m[1].toLowerCase()}`, arg: (m[2] ?? "").trim() } : null
}

export type SlashPlan =
  | { kind: "local"; action: LocalAction; name: string; arg: string }
  | { kind: "later"; name: string }
  | { kind: "absent"; name: string }
  | { kind: "gateway"; name: string; arg: string }

/** Что делать с командой: по основному имени (синонимы из каталога Hermes). */
export function planSlash(text: string, catalog: SlashCatalog): SlashPlan | null {
  const s = splitSlash(text)
  if (!s) return null
  const name = catalog.canon[s.name] ?? s.name
  const local = LOCAL[name] ?? LOCAL[s.name]
  if (local && !(local === "profile" && !s.arg)) return { kind: "local", action: local, name, arg: s.arg }
  if (LATER.has(name)) return { kind: "later", name }
  if (ABSENT.has(name)) return { kind: "absent", name }
  return { kind: "gateway", name, arg: s.arg }
}

/** Как показывать команду в подсказке ввода: скрыть, с пометкой «пока нет» или как есть. */
export function completionKind(display: string, catalog: SlashCatalog): "hide" | "later" | "ok" {
  const s = splitSlash(display)
  if (!s) return "ok"
  const name = catalog.canon[s.name] ?? s.name
  if (ABSENT.has(name)) return "hide"
  if (LATER.has(name)) return "later"
  return "ok"
}

/** Ответ `slash.exec` (как `parseCommandDispatch` у Hermes): обычный текст: `exec`. */
export type Dispatch =
  | { type: "exec"; output: string }
  | { type: "alias"; target: string }
  | { type: "prefill"; message: string; notice: string }
  | { type: "send"; message: string; notice: string; display: string }
  | { type: "skill"; message: string; display: string; name: string }

const str = (v: unknown) => (typeof v === "string" ? v : "")

export function parseDispatch(raw: unknown): Dispatch {
  const r = obj(raw)
  switch (r.type) {
    case "alias":
      if (typeof r.target === "string") return { type: "alias", target: r.target }
      break
    case "prefill":
      if (typeof r.message === "string") return { type: "prefill", message: r.message, notice: str(r.notice) }
      break
    case "send":
      if (typeof r.message === "string") return { type: "send", message: r.message, notice: str(r.notice), display: str(r.display) }
      break
    case "skill":
      if (typeof r.name === "string") return { type: "skill", message: str(r.message), display: str(r.display), name: r.name }
      break
  }
  // exec / plugin и старые ответы без `type`: текст.
  return { type: "exec", output: [r.output, r.message, r.notice, r.warning].map(str).filter(Boolean).join("\n") }
}

/** Пузырь пользователя для отправленной командой подсказки агенту: `/plan …`, а не текст для модели. */
export function slashBubble(d: { display: string; message: string }, typed: string): string {
  return d.display.trim() || typed.trim()
}

/**
 * Сообщение, которое команда отправила агенту, в истории (там лежит текст для модели):
 * `[/plan` с пояснением Hermes через длинное тире`]…` даёт `/plan`. Навыки Hermes уже показывает своим вызовом.
 */
export function commandTurnText(text: string): string | null {
  const m = /^\[(\/[a-z][\w-]*)(?:[\s\u2014:-][^\]\n]*)?\]/.exec(text)
  return m ? m[1] : null
}

/** Текст пузыря пользователя: команда или навык их вызовом, а не текстом для модели. */
export function userDisplayText(text: string): string {
  const skill = /^\[IMPORTANT: The user has invoked the "([^"]+)"/.exec(text)
  if (skill) return skill[1].startsWith("/") ? skill[1] : `/${skill[1]}`
  return commandTurnText(text) ?? text
}

/**
 * Ответ команды: Markdown (`**Hermes Commands**`, `` `/new` ``), но часть команд рисует таблицы и
 * рамки псевдографикой (`/cron`): их как есть, моноширинным, иначе Markdown склеит строки.
 */
export function looksPreformatted(text: string): boolean {
  return /^\s*[+|][-=+|]{3,}|^ {4,}\S|[─│┌┐└┘├┤┬┴┼]/m.test(text)
}

/** Строка ответа команды: `/status` первой строкой, дальше ответ. */
export function splitNotice(text: string): { command: string | null; body: string } {
  const m = /^(\/[^\n]*)(?:\n([\s\S]*))?$/.exec(text)
  return m ? { command: m[1], body: m[2] ?? "" } : { command: null, body: text }
}

/**
 * Ответы команд пишутся как сообщения мессенджера: перенос строки это перенос. В Markdown
 * одиночный перевод строки склеивает строки, поэтому нужен жёсткий перенос (кроме блоков кода).
 */
export function hardBreaks(text: string): string {
  return text
    .split(/(```[\s\S]*?```)/)
    .map((part, i) => (i % 2 ? part : part.replace(/([^\n])\n(?=[^\n])/g, "$1  \n")))
    .join("")
}

// ── этап Б: откат ходов, точки отката, субагенты ─────────────────────────────────────────────

const COMPACTION_MARKERS = ["[CONTEXT COMPACTION", "[CONTEXT SUMMARY]:", "[END OF PRIOR CONTEXT"]
const TEXT_PARTS = new Set(["input_text", "output_text", "text"])

/** Строка снимка `session.resume` (`messages`). */
export interface SnapshotRow {
  role?: unknown
  content?: unknown
  row_id?: unknown
  display_kind?: unknown
  archived?: unknown
}

/** Ход, написанный человеком (как у Hermes): не служебный, сохранён, не сжат, не пересказ при сжатии. */
export function isUserTurn(row: SnapshotRow): boolean {
  return (
    row.role === "user" &&
    (!row.display_kind || row.display_kind === "steer") &&
    Number.isSafeInteger(row.row_id) &&
    !row.archived &&
    !(typeof row.content === "string" && COMPACTION_MARKERS.some((m) => (row.content as string).includes(m)))
  )
}

/** N-й с конца ход пользователя или `null`, если ходов меньше. */
export function userTurnFromEnd(rows: readonly SnapshotRow[], turnsBack: number): SnapshotRow | null {
  const turns = rows.filter(isUserTurn)
  return turns.length >= turnsBack ? turns[turns.length - turnsBack] : null
}

/** Текст хода для `/retry` без потерь: `""`: текста нет, `null`: картинки или неизвестные части (повторить нельзя). */
export function retryText(content: unknown): string | null {
  const parts = typeof content === "string" ? [content] : Array.isArray(content) ? content : [null]
  let text = ""
  for (const part of parts) {
    if (typeof part === "string") text += part
    else if (part && typeof part === "object" && TEXT_PARTS.has((part as { type?: string }).type ?? "") && typeof (part as { text?: unknown }).text === "string" && Object.keys(part).length === 2)
      text += (part as { text: string }).text
    else return null
  }
  return text.trim() ? text : ""
}

/** `/undo [N]`: сколько ходов откатить; `null`: неверный аргумент. */
export function undoCount(arg: string): number | null {
  const a = arg.trim()
  if (!a) return 1
  return /^[1-9]\d*$/.test(a) ? Number(a) : null
}

export type RollbackRequest = { method: "rollback.list" | "rollback.diff" | "rollback.restore"; params: Record<string, unknown> }

/** `/rollback [list] | diff <N> | <N> [файл] [--all]` → метод gateway и параметры; `null`: неверно. */
export function rollbackRequest(arg: string): RollbackRequest | null {
  const words = arg.trim().split(/\s+/).filter(Boolean)
  const all = words.includes("--all")
  const rest = words.filter((w) => w !== "--all")
  const first = rest[0]?.toLowerCase() ?? ""
  if (!first || first === "list" || first === "ls") return rest.length <= 1 && !all ? { method: "rollback.list", params: {} } : null
  if (first === "diff") return rest.length === 2 && !all ? { method: "rollback.diff", params: { hash: rest[1] } } : null
  const file = rest.slice(1).join(" ")
  return { method: "rollback.restore", params: { hash: rest[0], ...(file ? { file_path: file } : {}), ...(all ? { all: true } : {}) } }
}

/** Начало текста для строки подтверждения (`/steer`, `/btw`). */
export function preview(text: string, max = 50): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Что делать с сообщением во время хода (`display.busy_input_mode` Hermes). */
export type BusyMode = "interrupt" | "steer" | "queue"

/** Значение Hermes → режим; неизвестное: `interrupt`, как у Hermes desktop. */
export function busyMode(value: unknown): BusyMode {
  const v = typeof value === "string" ? value.trim().toLowerCase() : ""
  return v === "steer" || v === "queue" ? v : "interrupt"
}
