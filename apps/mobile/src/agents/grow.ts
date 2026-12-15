// Поле ввода, растущее по тексту: до половины видимой высоты окна (с открытой клавиатурой
// видимая высота меньше), дальше прокрутка внутри поля.
import { useLayoutEffect, type RefObject } from "react"

/** Высота поля по содержимому: не меньше `min` пикселей, не больше половины видимой области. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string, min = 40) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => {
      const view = window.visualViewport?.height ?? window.innerHeight
      const max = Math.max(min, Math.floor(view / 2))
      el.style.height = "auto"
      const want = Math.max(min, el.scrollHeight + (el.offsetHeight - el.clientHeight))
      el.style.height = `${Math.min(want, max)}px`
      el.style.overflowY = want > max ? "auto" : "hidden"
    }
    fit()
    const vv = window.visualViewport
    vv?.addEventListener("resize", fit)
    window.addEventListener("resize", fit)
    return () => {
      vv?.removeEventListener("resize", fit)
      window.removeEventListener("resize", fit)
    }
  }, [ref, value, min])
}

/** Текст длинный: у поля показывать «На весь экран» (от трёх строк). */
export const isTall = (text: string) => text.split("\n").length >= 3 || text.length > 90
