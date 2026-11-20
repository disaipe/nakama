/** Пути внутри библиотеки: относительные, разделитель `/`. */

/** Путь `target` относительно файла `from` → путь от корня или `null`, если выходит за корень. */
export function resolveRelative(from: string, target: string): string | null {
  const parts = from.split("/").slice(0, -1)
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(seg)
  }
  return parts.length ? parts.join("/") : null
}

/** Ссылка во внешний мир (http:, mailto: и т. п.), а не на файл библиотеки. */
export const isExternal = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url)

/** Адрес без #якоря и ?query, с декодированными %20 и т. п. */
export function stripUrl(url: string): string {
  const clean = url.split("#")[0].split("?")[0]
  try {
    return decodeURI(clean)
  } catch {
    return clean
  }
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
}

export const imageType = (path: string) => IMAGE_TYPES[path.split(".").pop()?.toLowerCase() ?? ""]
