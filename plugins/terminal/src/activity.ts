/** Длительность для уведомления: «5 с», «1 мин 20 с», «2 ч 3 мин». */
export function formatDuration(ms: number, units: { h: string; m: string; s: string }): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h) return m ? `${h} ${units.h} ${m} ${units.m}` : `${h} ${units.h}`
  if (m) return s ? `${m} ${units.m} ${s} ${units.s}` : `${m} ${units.m}`
  return `${s} ${units.s}`
}

/** Метка оболочки OSC 133 / 633 (VS Code): начало команды, её строка, конец с кодом. */
export type ShellMark = { kind: "start" } | { kind: "command"; command: string } | { kind: "end"; code: number | null } | null

export function parseShellMark(osc: 133 | 633, data: string): ShellMark {
  const [cmd, ...rest] = data.split(";")
  if (cmd === "C") return { kind: "start" }
  if (cmd === "D") {
    const code = rest[0] === undefined || rest[0] === "" ? null : Number(rest[0])
    return { kind: "end", code: Number.isFinite(code) ? code : null }
  }
  // 633;E;<строка команды>[;nonce]: в строке `\` и `;` экранированы как \\ и \x3b.
  if (osc === 633 && cmd === "E" && rest.length) {
    const command = rest[0].replace(/\\x([0-9a-fA-F]{2})|\\\\/g, (_m, hex: string | undefined) => (hex ? String.fromCharCode(parseInt(hex, 16)) : "\\"))
    return { kind: "command", command }
  }
  return null
}
