package ru.disaipe.nakama.mobile

import android.app.Activity
import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.TimeUnit

/**
 * Фоновая синхронизация: периодическая задача WorkManager (не чаще раза в 15 минут,
 * Android может откладывать её в режиме экономии). Частота и «только по Wi-Fi»
 * задаются в окне синхронизации (BackgroundPlugin), хранятся здесь.
 */
object BackgroundSync {
  private const val WORK = "nakama-sync"
  private const val PREFS = "nakama-background"
  const val DEFAULT_INTERVAL = 30

  private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  /** Минуты между запусками; 0: выключено. */
  fun interval(c: Context): Int = prefs(c).getInt("interval", DEFAULT_INTERVAL)

  fun wifiOnly(c: Context): Boolean = prefs(c).getBoolean("wifiOnly", false)

  fun save(c: Context, interval: Int, wifiOnly: Boolean) {
    prefs(c).edit().putInt("interval", interval).putBoolean("wifiOnly", wifiOnly).commit()
    schedule(c, ExistingPeriodicWorkPolicy.UPDATE)
  }

  /** При запуске приложения KEEP: расписание не сдвигается от каждого открытия. */
  fun schedule(c: Context, policy: ExistingPeriodicWorkPolicy = ExistingPeriodicWorkPolicy.KEEP) {
    val work = WorkManager.getInstance(c)
    val minutes = interval(c)
    if (minutes <= 0) {
      work.cancelUniqueWork(WORK)
      return
    }
    val network = if (wifiOnly(c)) NetworkType.UNMETERED else NetworkType.CONNECTED
    val request = PeriodicWorkRequestBuilder<SyncWorker>(minutes.coerceAtLeast(15).toLong(), TimeUnit.MINUTES)
      .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build())
      .build()
    work.enqueueUniquePeriodicWork(WORK, policy, request)
  }
}

class SyncWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result {
    Bridge.ensure(applicationContext)
    val ok = Bridge.backgroundSync(applicationContext.dataDir.absolutePath)
    Log.i("nakama", "background sync: " + if (ok) "ok" else "failed")
    // Ошибка (нет связи, сервер) не повод повторять раньше срока: следующий запуск по расписанию.
    return Result.success()
  }
}

@InvokeArg
class BackgroundArgs {
  var interval: Int = BackgroundSync.DEFAULT_INTERVAL
  var wifiOnly: Boolean = false
}

/** Команды окна: src-tauri/src/background.rs. */
@TauriPlugin
class BackgroundPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun get(invoke: Invoke) {
    val result = JSObject()
    result.put("interval", BackgroundSync.interval(activity))
    result.put("wifiOnly", BackgroundSync.wifiOnly(activity))
    invoke.resolve(result)
  }

  @Command
  fun set(invoke: Invoke) {
    val args = invoke.parseArgs(BackgroundArgs::class.java)
    BackgroundSync.save(activity, args.interval, args.wifiOnly)
    invoke.resolve(JSObject())
  }
}
