/** Системный буфер обмена: Clipboard API, а где его нет (или запрещён) — через выделение и `execCommand`. */

export async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement("textarea")
    area.value = text
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.append(area)
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    if (!ok) throw new Error("clipboard is not available")
  }
}

/** Содержимое буфера для вставки: текст и, если есть, HTML (его переводит в markdown вставка редактора). */
export async function readClipboard(): Promise<{ text: string; html: string | null }> {
  try {
    for (const item of await navigator.clipboard.read()) {
      const get = async (type: string) => (item.types.includes(type) ? (await item.getType(type)).text() : null)
      const text = await get("text/plain")
      const html = await get("text/html")
      if (text !== null || html !== null) return { text: text ?? "", html }
    }
  } catch {
    // Нет `read()` — только текст.
  }
  return { text: await navigator.clipboard.readText(), html: null }
}
