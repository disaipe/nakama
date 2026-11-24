/** Аргументы и окружение профиля в виде строк для полей ввода и обратно. */

/** Строка аргументов → список: пробелы разделяют, кавычки '…' и "…" и `\` экранируют. */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  let cur = ""
  let has = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === "\\" && quote === '"' && i + 1 < text.length && /["\\$`]/.test(text[i + 1])) cur += text[++i]
      else cur += c
    } else if (c === "'" || c === '"') {
      quote = c
      has = true
    } else if (c === "\\" && i + 1 < text.length) {
      cur += text[++i]
      has = true
    } else if (/\s/.test(c)) {
      if (has) out.push(cur)
      cur = ""
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

/** Слово для оболочки: в кавычках, если в нём пробелы или спецсимволы. */
export function quoteArg(word: string): string {
  return word !== "" && /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

export const joinArgs = (args: string[]) => args.map(quoteArg).join(" ")

/**
 * Строки `KEY=value` → переменные; пустые строки пропускаются, ошибки — номера строк.
 * Значение — как есть, с пробелами по краям (`PS1=$ ` — пробел после `$` значим).
 */
export function parseEnv(text: string): { env: Record<string, string>; bad: number[] } {
  const env: Record<string, string> = {}
  const bad: number[] = []
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "")
    if (!line.trim()) return
    const eq = line.indexOf("=")
    const key = eq > 0 ? line.slice(0, eq).trim() : ""
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) bad.push(i + 1)
    else env[key] = line.slice(eq + 1)
  })
  return { env, bad }
}

export const formatEnv = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")
