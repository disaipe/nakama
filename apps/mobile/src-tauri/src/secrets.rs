//! Секреты синхронизации (токен устройства, ключи шифрованных хранилищ).
//!
//! Android: `SecretStore.kt` через JNI (`android.rs`): значения зашифрованы AES-GCM
//! ключом из Android Keystore (ключ не покидает устройство), шифротекст в
//! SharedPreferences. Доступно и фоновой синхронизации, где Tauri не запущен.
//! Запуск на десктопе (разработка интерфейса): системное хранилище, как у десктопа.

use std::path::Path;

use sync_client::secrets::Secrets;

/// Хранилище секретов этой платформы.
pub fn backend(data: &Path) -> Box<dyn Secrets> {
    #[cfg(target_os = "android")]
    {
        let _ = data;
        Box::new(crate::android::Keystore)
    }
    #[cfg(not(target_os = "android"))]
    {
        Box::new(sync_client::secrets::Keyring::new(
            &data.display().to_string(),
        ))
    }
}
