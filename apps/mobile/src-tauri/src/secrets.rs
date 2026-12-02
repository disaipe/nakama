//! Секреты синхронизации (токен устройства, ключи шифрованных хранилищ).
//!
//! Android: `SecretsPlugin.kt` (gen/android): значения зашифрованы AES-GCM ключом из
//! Android Keystore (ключ не покидает устройство), шифротекст в SharedPreferences.
//! Запуск на десктопе (разработка интерфейса): системное хранилище, как у десктопа.

use std::path::Path;

use sync_client::secrets::Secrets;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Runtime};

#[cfg(target_os = "android")]
mod android {
    use serde::{Deserialize, Serialize};
    use sync_client::secrets::Secrets;
    use tauri::Wry;
    use tauri::plugin::PluginHandle;

    pub struct Keystore(pub PluginHandle<Wry>);

    #[derive(Serialize)]
    struct Name<'a> {
        name: &'a str,
    }

    #[derive(Serialize)]
    struct Entry<'a> {
        name: &'a str,
        value: &'a str,
    }

    #[derive(Deserialize)]
    struct Value {
        #[serde(default)]
        value: Option<String>,
    }

    fn err(e: impl std::fmt::Display) -> String {
        format!("хранилище секретов: {e}")
    }

    impl Secrets for Keystore {
        fn get(&self, name: &str) -> Result<Option<String>, String> {
            self.0
                .run_mobile_plugin::<Value>("get", Name { name })
                .map(|v| v.value)
                .map_err(err)
        }

        fn set(&self, name: &str, value: &str) -> Result<(), String> {
            self.0
                .run_mobile_plugin::<serde_json::Value>("set", Entry { name, value })
                .map(|_| ())
                .map_err(err)
        }

        fn delete(&self, name: &str) -> Result<(), String> {
            self.0
                .run_mobile_plugin::<serde_json::Value>("delete", Name { name })
                .map(|_| ())
                .map_err(err)
        }
    }
}

/// Плагин `secrets`: на Android регистрирует `SecretsPlugin` (Kotlin).
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("secrets")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager as _;
                let handle =
                    _api.register_android_plugin("ru.disaipe.nakama.mobile", "SecretsPlugin")?;
                _app.manage(KeystoreHandle(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
struct KeystoreHandle<R: Runtime>(tauri::plugin::PluginHandle<R>);

/// Хранилище секретов этой платформы.
pub fn backend(app: &AppHandle, data: &Path) -> Result<Box<dyn Secrets>, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager as _;
        let _ = data;
        let handle = app
            .try_state::<KeystoreHandle<tauri::Wry>>()
            .ok_or("Keystore plugin is not registered")?;
        Ok(Box::new(android::Keystore(handle.0.clone())))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(Box::new(sync_client::secrets::Keyring::new(
            &data.display().to_string(),
        )))
    }
}
