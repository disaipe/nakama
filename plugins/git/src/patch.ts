/**
 * Патч для частичного индексирования: выбранные строки (или целые ханки) одного файла.
 * Чистая логика без React — для тестов. Счётчики строк в заголовках ханков git пересчитает
 * сам (`apply --recount`).
 */
import type { DiffLine, Hunk } from "./diff.ts"

/**
 * `forward` — патч применяется как есть (подготовить изменения рабочего каталога);
 * `reverse` — применяется обратным (убрать из подготовленного, отменить в рабочем каталоге).
 */
export type PatchDirection = "forward" | "reverse"

/**
 * Собрать патч. Невыбранные изменения не должны попасть в результат: при прямом применении
 * невыбранное добавление выпадает, а невыбранное удаление становится контекстом; при обратном —
 * наоборот (сторона «после» уже содержит добавления). `null` — ничего не выбрано.
 */
export function buildPatch(
  header: string,
  hunks: readonly Hunk[],
  selected: (line: DiffLine) => boolean,
  direction: PatchDirection,
): string | null {
  const out: string[] = []
  for (const hunk of hunks) {
    if (!hunk.lines.some((l) => l.kind !== "ctx" && selected(l))) continue
    const body: string[] = []
    const emit = (sign: string, l: DiffLine) => {
      body.push(`${sign}${l.text}${l.cr ? "\r" : ""}`)
      if (l.noEol) body.push("\\ No newline at end of file")
    }
    for (const l of hunk.lines) {
      if (l.kind === "ctx") emit(" ", l)
      else if (selected(l)) emit(l.kind === "add" ? "+" : "-", l)
      // Невыбранное: остаётся строкой той стороны, к которой применяется патч.
      else if ((l.kind === "del") === (direction === "forward")) emit(" ", l)
    }
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${body.join("\n")}\n`)
  }
  if (out.length === 0) return null
  return (header.endsWith("\n") ? header : `${header}\n`) + out.join("")
}

/** Строки изменений с `from` до `to` включительно в порядке файла (для выделения с Shift). */
export function rangeOf(lines: readonly DiffLine[], from: DiffLine, to: DiffLine): DiffLine[] {
  const a = lines.indexOf(from)
  const b = lines.indexOf(to)
  if (a < 0 || b < 0) return []
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  return lines.slice(lo, hi + 1).filter((l) => l.kind !== "ctx")
}
