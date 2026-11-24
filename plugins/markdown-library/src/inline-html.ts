/** Строчная разметка markdown → HTML для ячеек таблицы живого просмотра (без внешних зависимостей). */
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)

/** Строчная разметка ячейки таблицы → HTML (текст экранирован заранее). */
export function inlineHtml(text: string): string {
  const codes: string[] = []
  let s = text.replace(/`([^`]+)`/g, (_m, c: string) => {
    codes.push(c)
    return `\uE000${codes.length - 1}\uE001`
  })
  s = escapeHtml(s)
    .replace(/\\([\\`*_[\]|~#])/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '<span class="ml-lp-link">$2</span>')
    .replace(/\[\[([^\]]+)\]\]/g, '<span class="ml-lp-link">$1</span>')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '<span class="ml-lp-link">$1</span>')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "<strong>$2</strong>")
    .replace(/(\*|_)(?=\S)(.+?)(?<=\S)\1/g, "<em>$2</em>")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<del>$1</del>")
    // Перенос строки в ячейке таблицы записывается как <br>.
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
  return s.replace(/\uE000(\d+)\uE001/g, (_m, i: string) => `<code class="ml-lp-inline-code">${escapeHtml(codes[Number(i)])}</code>`)
}
