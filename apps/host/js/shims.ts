/**
 * Подмена окружения окна для логики плагина agents в Node (до импорта её модулей):
 * - stdout занят протоколом моста: `console.log/info/debug` уходят в stderr (журнал службы);
 * - `window` с пустыми подписками: `AgentsStore.init` слушает фокус окна, которого у хоста нет.
 */
const toErr =
  (prefix: string) =>
  (...args: unknown[]) =>
    console.error(prefix, ...args)

console.log = toErr("[log]")
console.info = toErr("[info]")
console.debug = toErr("[debug]")
console.warn = toErr("[warn]")

const g = globalThis as unknown as { window?: unknown }
g.window ??= {
  addEventListener: () => {},
  removeEventListener: () => {},
}

export {}
