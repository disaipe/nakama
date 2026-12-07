package ru.disaipe.nakama.mobile

import android.content.Context

/**
 * Вход в Rust (src-tauri/src/android.rs) без Tauri: и окно (MainActivity), и фоновая
 * синхронизация (SyncWorker) сначала вызывают ensure, она передаёт Rust контекст
 * приложения (проверка сертификатов HTTPS) и хранилище секретов.
 */
object Bridge {
  init {
    System.loadLibrary("nakama_mobile_lib")
  }

  private var ready = false

  @Synchronized
  fun ensure(context: Context) {
    if (ready) return
    val app = context.applicationContext
    init(app, SecretStore(app))
    ready = true
  }

  @JvmStatic external fun init(context: Context, secrets: SecretStore)

  /** Один проход синхронизации всех привязок; false: были ошибки (подробности в журнале). */
  @JvmStatic external fun backgroundSync(dataDir: String): Boolean
}
