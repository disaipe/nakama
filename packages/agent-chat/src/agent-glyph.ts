/** Буква агента без логотипа: первая буква имени (у pi: «π», как на странице «Агенты»). Общая для ПК и телефона. */
export function agentGlyph(name: string): string {
  const n = name.trim()
  if (n.toLowerCase() === "pi") return "π"
  return (Array.from(n)[0] ?? "?").toUpperCase()
}
