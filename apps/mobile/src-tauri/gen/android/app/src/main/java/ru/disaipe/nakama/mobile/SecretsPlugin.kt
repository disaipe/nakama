package ru.disaipe.nakama.mobile

import android.app.Activity
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class SecretName {
  lateinit var name: String
}

@InvokeArg
class SecretEntry {
  lateinit var name: String
  lateinit var value: String
}

/**
 * Секреты синхронизации (токен устройства, ключи хранилищ): src-tauri/src/secrets.rs.
 * Значение шифруется AES-256-GCM ключом из Android Keystore (ключ не извлекается из
 * устройства), шифротекст с IV лежит в SharedPreferences приложения. Из резервной копии
 * на другом телефоне значение не расшифровать: оно считается отсутствующим, и
 * синхронизацию подключают заново.
 */
@TauriPlugin
class SecretsPlugin(private val activity: Activity) : Plugin(activity) {
  private val prefs = activity.getSharedPreferences("nakama-secrets", Context.MODE_PRIVATE)

  private fun key(): SecretKey {
    val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    (store.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    generator.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }

  private fun encrypt(plain: String): String {
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, key())
    val sealed = cipher.iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
    return Base64.encodeToString(sealed, Base64.NO_WRAP)
  }

  private fun decrypt(stored: String): String {
    val sealed = Base64.decode(stored, Base64.NO_WRAP)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, IV_BYTES))
    return String(cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES), Charsets.UTF_8)
  }

  @Command
  fun get(invoke: Invoke) {
    val args = invoke.parseArgs(SecretName::class.java)
    val result = JSObject()
    val stored = prefs.getString(args.name, null)
    if (stored != null) {
      try {
        result.put("value", decrypt(stored))
      } catch (e: Exception) {
        // Ключ Keystore другой (восстановлено из копии) или запись повреждена.
        prefs.edit().remove(args.name).apply()
      }
    }
    invoke.resolve(result)
  }

  @Command
  fun set(invoke: Invoke) {
    val args = invoke.parseArgs(SecretEntry::class.java)
    try {
      if (!prefs.edit().putString(args.name, encrypt(args.value)).commit()) {
        invoke.reject("secret was not saved")
        return
      }
      invoke.resolve(JSObject())
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.toString())
    }
  }

  @Command
  fun delete(invoke: Invoke) {
    val args = invoke.parseArgs(SecretName::class.java)
    prefs.edit().remove(args.name).commit()
    invoke.resolve(JSObject())
  }

  companion object {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val ALIAS = "nakama-secrets"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
  }
}
