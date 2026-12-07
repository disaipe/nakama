//! Настройки фоновой синхронизации (WorkManager, `BackgroundSync.kt`): частота и
//! «только по Wi-Fi». На десктопе (окно для разработки интерфейса) фона нет: команды
//! отвечают ошибкой, окно синхронизации прячет раздел.

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Минуты между запусками, 0: выключено.
    pub interval: u32,
    pub wifi_only: bool,
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("background")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager as _;
                let handle =
                    _api.register_android_plugin("ru.disaipe.nakama.mobile", "BackgroundPlugin")?;
                _app.manage(Handle(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
struct Handle<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
fn handle(app: &AppHandle) -> Result<tauri::plugin::PluginHandle<tauri::Wry>, String> {
    use tauri::Manager as _;
    app.try_state::<Handle<tauri::Wry>>()
        .map(|h| h.0.clone())
        .ok_or_else(|| "BackgroundPlugin is not registered".to_string())
}

#[tauri::command]
pub fn background_get(app: AppHandle) -> Result<Settings, String> {
    #[cfg(target_os = "android")]
    {
        handle(&app)?
            .run_mobile_plugin("get", ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("unsupported".into())
    }
}

#[tauri::command]
pub fn background_set(app: AppHandle, settings: Settings) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        handle(&app)?
            .run_mobile_plugin::<serde_json::Value>("set", settings)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, settings);
        Err("unsupported".into())
    }
}
