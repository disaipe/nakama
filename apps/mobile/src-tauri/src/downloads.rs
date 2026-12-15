//! Сохранение файла в «Загрузки» (оригинал картинки из ленты агента). Android:
//! `DownloadsPlugin.kt` (MediaStore). Десктоп (окно для разработки интерфейса):
//! папка `downloads/` в папке данных приложения.

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Download {
    pub name: String,
    pub mime: String,
    /// Содержимое, base64.
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Saved {
    /// Где файл (для подписи): `Download/<имя>` на телефоне.
    pub path: String,
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("downloads")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager as _;
                let handle =
                    _api.register_android_plugin("ru.disaipe.nakama.mobile", "DownloadsPlugin")?;
                _app.manage(Handle(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
struct Handle<R: Runtime>(tauri::plugin::PluginHandle<R>);

/// Имя без путей и служебных знаков.
fn clean_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let s: String = base
        .chars()
        .map(|c| {
            if c.is_control() || ":*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let s = s.trim().trim_start_matches('.').to_string();
    if s.is_empty() { "image".into() } else { s }
}

#[tauri::command]
pub fn media_save(app: AppHandle, mut file: Download) -> Result<Saved, String> {
    file.name = clean_name(&file.name);
    #[cfg(target_os = "android")]
    {
        use tauri::Manager as _;
        let handle = app
            .try_state::<Handle<tauri::Wry>>()
            .map(|h| h.0.clone())
            .ok_or_else(|| "DownloadsPlugin is not registered".to_string())?;
        handle
            .run_mobile_plugin::<Saved>("save", file)
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        use base64::Engine as _;
        use tauri::Manager as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(file.data.as_bytes())
            .map_err(|e| e.to_string())?;
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("downloads");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(&file.name);
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        Ok(Saved {
            path: path.to_string_lossy().into_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::clean_name;

    #[test]
    fn name_without_path_and_specials() {
        assert_eq!(clean_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_name("C:\\x\\a:b.png"), "a_b.png");
        assert_eq!(clean_name("..."), "image");
        assert_eq!(clean_name("shot.png"), "shot.png");
    }
}
