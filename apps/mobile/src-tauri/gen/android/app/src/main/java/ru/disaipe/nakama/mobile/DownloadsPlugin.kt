package ru.disaipe.nakama.mobile

import android.app.Activity
import android.content.ContentValues
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class DownloadArgs {
  var name: String = "image"
  var mime: String = "application/octet-stream"
  /** Содержимое, base64. */
  var data: String = ""
}

/**
 * Сохранение файла в «Загрузки» телефона (MediaStore, Android 10 и новее: без разрешений).
 * Команды окна: src-tauri/src/downloads.rs.
 */
@TauriPlugin
class DownloadsPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun save(invoke: Invoke) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      invoke.reject("unsupported")
      return
    }
    try {
      val args = invoke.parseArgs(DownloadArgs::class.java)
      val bytes = Base64.decode(args.data, Base64.DEFAULT)
      val resolver = activity.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, args.name)
        put(MediaStore.Downloads.MIME_TYPE, args.mime)
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("MediaStore insert failed")
      resolver.openOutputStream(uri).use { out ->
        (out ?: throw IllegalStateException("no output stream")).write(bytes)
      }
      values.clear()
      values.put(MediaStore.Downloads.IS_PENDING, 0)
      resolver.update(uri, values, null, null)
      val result = JSObject()
      result.put("path", "Download/${args.name}")
      invoke.resolve(result)
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.toString())
    }
  }
}
