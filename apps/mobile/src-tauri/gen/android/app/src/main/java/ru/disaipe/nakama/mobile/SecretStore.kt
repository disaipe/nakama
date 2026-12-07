package ru.disaipe.nakama.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Секреты синхронизации (токен устройства, ключи хранилищ), src-tauri/src/secrets.rs.
 * Значение шифруется AES-256-GCM ключом из Android Keystore (ключ не извлекается из
 * устройства), шифротекст с IV лежит в SharedPreferences приложения. Из резервной копии
 * на другом телефоне значение не расшифровать: оно считается отсутствующим, и
 * синхронизацию подключают заново.
 *
 * Вызывается из Rust через JNI (Bridge.init передаёт объект): и из окна, и из фоновой
 * синхронизации, где Tauri не запущен.
 */
class SecretStore(context: Context) {
  private val prefs = context.getSharedPreferences("nakama-secrets", Context.MODE_PRIVATE)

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

  @Synchronized
  fun get(name: String): String? {
    val stored = prefs.getString(name, null) ?: return null
    return try {
      decrypt(stored)
    } catch (e: Exception) {
      // Ключ Keystore другой (восстановлено из копии) или запись повреждена.
      prefs.edit().remove(name).apply()
      null
    }
  }

  /** Исключение при ошибке: Rust получает его как ошибку записи. */
  @Synchronized
  fun set(name: String, value: String) {
    check(prefs.edit().putString(name, encrypt(value)).commit()) { "secret was not saved" }
  }

  @Synchronized
  fun delete(name: String) {
    prefs.edit().remove(name).commit()
  }

  companion object {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val ALIAS = "nakama-secrets"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
  }
}
