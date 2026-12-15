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
    // и WebView ей перекрывается. Нижний отступ содержимого: вся высота клавиатуры (вместе с
    // панелью навигации под ней). WebView над клавиатурой уже не лежит на панели навигации, и
    // env(safe-area-inset-bottom) страницы в это время 0: отступ без панели навигации оставлял
    // низ страницы под клавиатурой на её высоту.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      view.setPadding(0, 0, 0, ime)
      insets
    }
  }
}
