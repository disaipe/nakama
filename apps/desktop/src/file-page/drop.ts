/**
 * Файлы, брошенные в окно из файлового менеджера, открываются на странице «Файл», в группе
 * вкладок под курсором. Перетаскивание файлов снаружи ведёт ядро (`file_drop.rs`): WebKitGTK
 * странице его не отдаёт, а сам показал бы брошенный файл вместо приложения.
 *
 * Перетаскивание внутри окна (строки списков, текст в редакторе) и ссылки из браузера в поле ввода
 * или редактор работают как раньше; брошенное мимо цели не открывается вместо приложения.
 */
import { listen } from "@tauri-apps/api/event"
import { toast } from "sonner"

import i18n from "@/i18n"
import { writeLog } from "@/lib/log"
import { focusGroup, type Group } from "@/plugins/tabs"
import { openFile } from "./open"

interface Dropped {
  files: string[]
  /** Брошенное, что не файл (папки). */
  other: number
  x: number
  y: number
}

const editable = (t: EventTarget | null) =>
  t instanceof Element && !!t.closest("input, textarea, [contenteditable=''], [contenteditable=true], .cm-content")

function groupAt(x: number, y: number): Group | null {
  const g = document.elementFromPoint(x, y)?.closest("[data-group]")?.getAttribute("data-group")
  return g === "1" ? 1 : g === "0" ? 0 : null
}

/** Пока что-то ведут над окном, `iframe` не ловят мышь (`index.css`): брошенная во фрейм ссылка
 * ушла бы мимо обработчиков страницы, и WebKit открыл бы её вместо приложения. */
function setDragging(on: boolean) {
  if (on) document.documentElement.dataset.dragging = ""
  else delete document.documentElement.dataset.dragging
}

export function startFileDrop() {
  listen<boolean>("file-drop://active", ({ payload }) => setDragging(payload)).catch(() => {})
  document.addEventListener("dragstart", () => setDragging(true), true)
  document.addEventListener("dragenter", () => setDragging(true), true)
  // После броска: WebKit уже выбрал цель.
  for (const type of ["drop", "dragend"]) window.addEventListener(type, () => setTimeout(() => setDragging(false)), true)
  listen<Dropped>("file-drop://drop", ({ payload: { files, other, x, y } }) => {
    setDragging(false)
    const group = groupAt(x, y)
    if (files.length && group !== null) focusGroup(group)
    for (const path of files) openFile(path)
    if (other) toast(i18n.t("file.dropSkipped", { count: other }))
  }).catch((err) => writeLog("error", "app", "file drop unavailable:", err))
  // Брошенное мимо цели (свои строки списков, ссылка из браузера): без отмены WebKit откроет
  // ссылку вместо приложения.
  window.addEventListener("dragover", (e) => {
    if (e.defaultPrevented || editable(e.target)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none"
  })
  window.addEventListener("drop", (e) => {
    if (!e.defaultPrevented && !editable(e.target)) e.preventDefault()
  })
}
