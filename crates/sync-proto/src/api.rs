//! Запросы и ответы HTTP API сервера (`/v1/...`). JSON, поля в camelCase.
//!
//! Время: миллисекунды Unix. `seq` это сквозной номер изменения на сервере:
//! растёт с каждой записью, по нему клиент забирает «всё после N».

use serde::{Deserialize, Serialize};

/// Ответ `GET /v1/health` (без авторизации).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub protocol: String,
    pub version: String,
    /// Возможности сервера сверх базового протокола (`live`: живой канал).
    /// Старый сервер поля не присылает: пустой список.
    #[serde(default)]
    pub features: Vec<String>,
}

/// Возможность сервера: живой канал хранилища (`/v1/vaults/{id}/live`).
pub const FEATURE_LIVE: &str = "live";

/// Тело ошибки любого запроса.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Нет токена, токен неизвестен или устройство отозвано.
    Unauthorized,
    NotFound,
    Invalid,
    /// Файл больше `maxFileSize` хранилища.
    TooLarge,
    /// Хеш принятого содержимого не совпал с адресом.
    HashMismatch,
    /// В изменении содержимое, которого нет на сервере (сначала `PUT blobs`).
    MissingBlob,
    /// Слишком много неверных кодов приглашения, нужно подождать.
    RateLimited,
    Internal,
}

// ---- Устройства и приглашения ----

/// `POST /v1/invites` → код для подключения нового устройства.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub code: String,
    pub expires: i64,
}

/// `POST /v1/redeem` (без авторизации): обменять код приглашения на токен.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RedeemRequest {
    pub code: String,
    pub device_name: String,
}

/// Новое имя устройства: `PATCH /v1/devices/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenameDevice {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RedeemResponse {
    pub device_id: String,
    /// Показывается один раз; сервер хранит только его хеш.
    pub token: String,
}

/// `GET /v1/devices`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created: i64,
    pub last_seen: Option<i64>,
    /// Устройство, которое сделало запрос.
    pub current: bool,
}

// ---- Хранилища ----

/// Настройки хранилища; меняются `PATCH /v1/vaults/{id}`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultSettings {
    /// Предел размера файла в байтах; больше: не синхронизируется.
    pub max_file_size: u64,
    /// Сколько дней хранить прежние и конфликтные версии; 0: только текущие.
    pub history_days: u32,
}

impl Default for VaultSettings {
    fn default() -> Self {
        Self {
            max_file_size: 100 * 1024 * 1024,
            history_days: 30,
        }
    }
}

/// Параметры сквозного шифрования хранилища (`None`: без шифрования).
/// Сервер их только хранит и отдаёт: ключ выводит клиент из пароля.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Encryption {
    /// Всегда `argon2id`.
    pub kdf: String,
    /// Соль, base64.
    pub salt: String,
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    /// Зашифрованная контрольная строка, base64: проверка пароля.
    pub check: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Vault {
    pub id: String,
    pub name: String,
    pub encryption: Option<Encryption>,
    pub settings: VaultSettings,
    pub created: i64,
    /// Последний `seq` записей хранилища (0: пусто).
    pub head: u64,
}

/// `POST /v1/vaults`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CreateVault {
    pub name: String,
    #[serde(default)]
    pub encryption: Option<Encryption>,
    /// Не задано: значения сервера по умолчанию.
    #[serde(default)]
    pub settings: Option<VaultSettings>,
}

/// `PATCH /v1/vaults/{id}`: только переданные поля.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateVault {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub max_file_size: Option<u64>,
    #[serde(default)]
    pub history_days: Option<u32>,
}

// ---- Записи и изменения ----

/// Версия записи (файла) хранилища.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Путь (без шифрования) или HMAC пути (с шифрованием).
    pub key: String,
    pub seq: u64,
    /// Хеш содержимого; `None`: файл удалён (надгробие).
    pub blob: Option<String>,
    /// Размер содержимого на сервере (для зашифрованных размер шифротекста).
    pub size: u64,
    /// Время изменения файла на устройстве.
    pub mtime: i64,
    /// Зашифрованные метаданные (путь), base64; без шифрования: `None`.
    pub meta: Option<String>,
    /// Устройство, записавшее версию.
    pub device: String,
    /// Время записи на сервере.
    pub time: i64,
}

/// Одно изменение в `POST /v1/vaults/{id}/commit`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeInput {
    pub key: String,
    /// `seq` версии, поверх которой правили; `None`: записи у клиента не было.
    pub base: Option<u64>,
    /// `None`: удалить.
    pub blob: Option<String>,
    #[serde(default)]
    pub mtime: i64,
    #[serde(default)]
    pub meta: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitRequest {
    pub changes: Vec<ChangeInput>,
}

/// Итог одного изменения пакета (в том же порядке).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CommitResult {
    /// Записано (или уже было таким же): текущая версия: `seq`.
    Applied { seq: u64 },
    /// `base` устарел: изменение сохранено конфликтной версией `seq` (в истории),
    /// текущая версия сервера: `head`.
    Conflict { seq: u64, head: Entry },
    /// Не принято.
    Rejected { code: ErrorCode, message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitResponse {
    pub results: Vec<CommitResult>,
}

/// `GET /v1/vaults/{id}/changes?since=<seq>&limit=<n>`: текущие версии записей,
/// изменившихся после `since`, по возрастанию `seq`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangesPage {
    pub entries: Vec<Entry>,
    /// Курсор для следующего запроса.
    pub next: u64,
    /// Есть ещё страницы.
    pub more: bool,
}

/// Версия в истории записи (`GET /v1/vaults/{id}/history?key=...`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    #[serde(flatten)]
    pub entry: Entry,
    pub base: Option<u64>,
    /// Конфликтная версия (не стала текущей).
    pub conflict: bool,
    /// Текущая версия записи.
    pub head: bool,
}

/// Событие потока `GET /v1/events` (SSE, `event: change`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEvent {
    pub vault: String,
    pub seq: u64,
}

// ---- Живой канал хранилища ----
//
// Короткие сообщения между устройствами одного шифрованного хранилища без записи на
// сервер: сервер пересылает их подписчикам и ничего не хранит. Содержимое шифрует
// клиент ключом хранилища (`VaultKey::seal_live`), сервер видит только шифротекст.

/// Предел `data` одного сообщения (base64 шифротекста).
pub const LIVE_MAX_DATA: usize = 512 * 1024;

/// `POST /v1/vaults/{id}/live`: отправить сообщение подписчикам хранилища.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSend {
    /// Шифротекст, base64.
    pub data: String,
}

/// Ответ на `LiveSend`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSent {
    /// Номер сообщения на сервере (растёт; после перезапуска сервера с 1).
    pub seq: u64,
    /// Сколько потоков других устройств получат сообщение (0: никто не слушает).
    pub listeners: u32,
}

/// Событие `message` потока `GET /v1/vaults/{id}/live` (свои сообщения устройство не получает).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveMessage {
    pub seq: u64,
    /// Устройство-отправитель (по токену запроса).
    pub device: String,
    /// Время приёма сервером.
    pub time: i64,
    pub data: String,
}

/// Событие `ready` (сразу после подключения) и `presence` (изменился состав
/// слушателей): устройства с открытым потоком этого хранилища, включая своё.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LivePresence {
    pub devices: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_without_features_is_old_server() {
        let h: Health = serde_json::from_str(r#"{"protocol":"v1","version":"0.2.0"}"#).unwrap();
        assert!(h.features.is_empty());
    }

    /// Старый клиент (`Health` без `features`) читает ответ нового сервера.
    #[test]
    fn old_client_reads_new_health() {
        #[derive(Deserialize)]
        struct OldHealth {
            protocol: String,
        }
        let new = Health {
            protocol: "v1".into(),
            version: "0.3.0".into(),
            features: vec![FEATURE_LIVE.into()],
        };
        let old: OldHealth = serde_json::from_value(serde_json::to_value(new).unwrap()).unwrap();
        assert_eq!(old.protocol, "v1");
    }

    #[test]
    fn commit_result_json() {
        let r = CommitResult::Applied { seq: 5 };
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"status":"applied","seq":5}"#
        );
        let r: CommitResult =
            serde_json::from_str(r#"{"status":"rejected","code":"missing_blob","message":"x"}"#)
                .unwrap();
        assert_eq!(
            r,
            CommitResult::Rejected {
                code: ErrorCode::MissingBlob,
                message: "x".into()
            }
        );
    }

    #[test]
    fn history_entry_is_flat() {
        let h = HistoryEntry {
            entry: Entry {
                key: "a.md".into(),
                seq: 1,
                blob: None,
                size: 0,
                mtime: 0,
                meta: None,
                device: "d".into(),
                time: 0,
            },
            base: None,
            conflict: false,
            head: true,
        };
        let v = serde_json::to_value(&h).unwrap();
        assert_eq!(v["key"], "a.md");
        assert_eq!(v["head"], true);
    }
}
