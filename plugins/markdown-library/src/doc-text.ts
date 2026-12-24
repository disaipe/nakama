/** Текст для вставки в документ. */
import { Text } from "@codemirror/state"

/**
 * Строки по любому переводу строки. В файле с CRLF CodeMirror делит вставленную строку только по
 * `\r\n`, и одиночный `\n` попал бы в файл как есть. Перевод строки в позициях всегда один символ:
 * длину вставки считать по тексту с `\n` или по `Text.length`.
 */
export const docText = (text: string): Text => Text.of(text.split(/\r\n?|\n/))
