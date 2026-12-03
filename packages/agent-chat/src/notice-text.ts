/** Текст служебной строки чата (ответ команды агента): как её рисовать. */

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
