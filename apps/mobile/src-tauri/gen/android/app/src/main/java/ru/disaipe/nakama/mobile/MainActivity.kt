package ru.disaipe.nakama.mobile

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // До Tauri: Rust берёт контекст и секреты отсюда (android.rs).
    Bridge.ensure(this)
    BackgroundSync.schedule(this)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Окно под системными панелями (edge-to-edge) не сжимается при открытой клавиатуре,
    // и WebView ей перекрывается. Нижний отступ содержимого: высота клавиатуры без
    // панели навигации (её место и так занимает отступ safe-area страницы).
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
      view.setPadding(0, 0, 0, (ime - nav).coerceAtLeast(0))
      insets
    }
  }
}
