//! Файлы плагинов nakama (`ctx.files`), общие для десктопа и мобильного приложения.
//! Команды Tauri в модуле `files`: в корне крейта их нельзя объявить `pub`.

mod files;

pub use files::*;

/// Настройки приложения и плагинов в JSON-файлах (`settings/`), команды `settings_*`.
pub mod settings;
