/**
 * Мост логики к ядру `nakama-host` (apps/host/src/bridge.rs): строки JSON по stdio.
 *
 * - Вызов: `{id, cmd, args}` в stdout, ответ `{id, ok}` или `{id, err}` в stdin.
 * - Событие ядра: `{ev, data}` в stdin (`sync`, `live`, `settings`, `agents`, `phone`,
 *   `shutdown`); канал событий вызова (как `Channel` Tauri): `{ev: "channel", channel, data}`.
 *
 * stdout занят протоколом: журнал логики только в stderr (`console.*` перенаправлен в `host.ts`).
 * Модуль без Node-специфики в логике: ввод и вывод передаются извне (тесты подставляют свои).
 */

export type Message = Record<string, unknown>

export interface BridgeIO {
  /** Записать строку протокола (без перевода строки). */
  write(line: string): void
}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void }

export class Bridge {
  private seq = 0
  private pending = new Map<number, Pending>()
  private channels = new Map<string, (data: unknown) => void>()
  private listeners = new Map<string, Set<(msg: Message) => void>>()
  private io: BridgeIO

  constructor(io: BridgeIO) {
    this.io = io
  }

  /** Вызвать метод ядра; ошибка ядра (`{code, message}`) приходит отказом как есть. */
  call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      try {
        this.io.write(JSON.stringify({ id, cmd, args }))
      } catch (e) {
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  /** Канал событий для вызова (`events` в аргументах); `close` убирает его. */
  channel(onMessage: (data: unknown) => void): { id: string; close: () => void } {
    const id = `c${++this.seq}`
    this.channels.set(id, onMessage)
    return { id, close: () => void this.channels.delete(id) }
  }

  /** Подписка на событие ядра `ev`. */
  on(ev: string, fn: (msg: Message) => void): () => void {
    let set = this.listeners.get(ev)
    if (!set) this.listeners.set(ev, (set = new Set()))
    set.add(fn)
    return () => void set.delete(fn)
  }

  /** Строка от ядра (ответ или событие). Непонятное пропускается. */
  receive(line: string) {
    let msg: Message
    try {
      msg = JSON.parse(line) as Message
    } catch {
      return
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if ("err" in msg) p.reject(msg.err)
      else p.resolve(msg.ok ?? null)
      return
    }
    if (msg.ev === "channel" && typeof msg.channel === "string") {
      this.channels.get(msg.channel)?.(msg.data)
      return
    }
    if (typeof msg.ev === "string") this.listeners.get(msg.ev)?.forEach((fn) => fn(msg))
  }

  /** Ядро пропало: ждущие вызовы получают отказ. */
  closeAll(reason: string) {
    for (const p of this.pending.values()) p.reject({ code: "disconnected", message: reason })
    this.pending.clear()
  }
}
