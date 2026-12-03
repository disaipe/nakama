/** Команда плагина «Терминал»: текст в строку ввода терминала (см. его `main.tsx`). */
export const TERMINAL_INSERT = "terminal.insert"

/** Языки блоков кода, команды из которых можно отправить в терминал. */
const SHELL = new Set(["bash", "sh", "shell", "zsh", "fish", "console", "shell-session", "sh-session", "terminal"])
/** Языки «сеанса»: строки с приглашением `$ ` вперемешку с выводом. */
const SESSION = new Set(["console", "shell-session", "sh-session", "terminal"])

const PROMPT = /^\s*\$ /

export function isShellBlock(info: string): boolean {
  return SHELL.has(info.toLowerCase())
}

/**
 * Команда из блока оболочки для терминала. Блок сеанса (`console`) с приглашениями: только строки
 * с `$ ` (без него) и их продолжения после `\`; вывод пропускается. Обычный блок: приглашение `$ `
 * срезается, только если оно у каждой непустой строки. Пустые строки по краям убираются.
 */
export function shellCommand(code: string, info: string): string {
  const lines = code.replace(/\r\n?/g, "\n").split("\n")
  let out: string[]
  if (SESSION.has(info.toLowerCase()) && lines.some((l) => PROMPT.test(l))) {
    out = []
    let continued = false
    for (const line of lines) {
      if (PROMPT.test(line)) out.push(line.replace(PROMPT, ""))
      else if (continued) out.push(line)
      else continue
      continued = /\\$/.test(line)
    }
  } else {
    const full = lines.filter((l) => l.trim())
    out = full.length > 0 && full.every((l) => PROMPT.test(l)) ? lines.map((l) => l.replace(PROMPT, "")) : lines
  }
  return out.join("\n").replace(/^\s*\n/, "").trimEnd()
}
