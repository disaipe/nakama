//! Синхронизация корней плагинов: клиент в крейте `sync-client` (общий с мобильным
//! приложением), здесь команды Tauri поверх его `Manager`.

pub use sync_client::*;

pub mod commands;
