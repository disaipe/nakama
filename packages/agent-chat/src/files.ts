/**
 * Файлы агента для общего чата: картинки вложений, HTML-превью, текст по пути из ответа.
 * Читает их ядро; у каждого драйвера свой способ (Hermes: `ctx.hermes`), компоненты пакета
 * видят только этот интерфейс.
 */

export interface AgentFiles {
  /** Ключ кэша картинок (подключение, профиль): файлы разных агентов не путаются. */
  readonly key: string
  /** Агент на другой машине: открыть программой этого компьютера нельзя. */
  readonly remote: boolean
  /** Картинка по пути или адресу → `data:`-адрес. */
  readImage(path: string): Promise<string>
  /** HTML-файл виджета (`::preview`) → текст документа. */
  readPreview(path: string): Promise<string>
  /** Текстовый файл по пути из ответа; относительный путь отсчитывается от папки сессии. */
  readText(path: string, session: string): Promise<{ path: string; text: string }>
  /** Файл программой по умолчанию (на этом компьютере). */
  openExternal(path: string): Promise<void>
}

/**
 * Код отказа ядра у ошибки любого драйвера (`not_found`, `denied`, `invalid`…): ошибки ядра
 * несут поле `code` (`HermesError` и подобные); у прочих ошибок кода нет.
 */
export function errorCode(e: unknown): string | null {
  const code = e instanceof Error ? (e as Error & { code?: unknown }).code : undefined
  return typeof code === "string" ? code : null
}
