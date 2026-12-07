package ru.disaipe.nakama.mobile

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // До Tauri: Rust берёт контекст и секреты отсюда (android.rs).
    Bridge.ensure(this)
    BackgroundSync.schedule(this)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
