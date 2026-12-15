//! Блокирующий HTTP-клиент сервера синхронизации (`/v1/...`).
//!
//! Работает в потоках синхронизации (не в async-командах Tauri: оттуда через
//! `spawn_blocking`). Адрес: `https://`; `http://` только для своего компьютера
//! (`localhost`, `127.0.0.1`, `[::1]`), иначе токен ушёл бы по сети открытым.

use std::fmt;
use std::io::{BufRead, BufReader, Read};
use std::time::Duration;

use reqwest::StatusCode;
use reqwest::blocking::{Client as Http, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use sync_proto::api::{
    ChangeEvent, ChangeInput, ChangesPage, CommitRequest, CommitResult, CreateVault, Device,
    ErrorBody, ErrorCode, Health, HistoryEntry, Invite, LiveMessage, LivePresence, LiveSend,
    LiveSent, RedeemRequest, RedeemResponse, RenameDevice, UpdateVault, Vault,
};
use sync_proto::{Hasher, PROTOCOL};

const TIMEOUT: Duration = Duration::from_secs(30);
/// Загрузка и скачивание большого файла дольше обычного запроса.
const BLOB_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq)]
pub enum ClientError {
    /// Сервер недоступен (сеть, DNS, таймаут).
    Offline(String),
    /// Токен не принят: устройство отозвано или подключение удалено на сервере.
    Unauthorized,
    NotFound,
    /// Ответ сервера с кодом ошибки протокола.
    Server {
        code: ErrorCode,
        message: String,
    },
    /// Неверный адрес или ответ не по протоколу.
    Invalid(String),
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::Offline(m) => write!(f, "сервер недоступен: {m}"),
            ClientError::Unauthorized => f.write_str("устройство не подключено или отозвано"),
            ClientError::NotFound => f.write_str("не найдено на сервере"),
            ClientError::Server { message, .. } => f.write_str(message),
            ClientError::Invalid(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for ClientError {}

pub type Result<T> = std::result::Result<T, ClientError>;

impl From<reqwest::Error> for ClientError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_decode() {
            ClientError::Invalid(format!("ответ не по протоколу: {e}"))
        } else {
            ClientError::Offline(e.to_string())
        }
    }
}

/// Проверить и нормализовать адрес сервера (без `/` в конце).
pub fn normalize_url(url: &str) -> Result<String> {
    let url = url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| ClientError::Invalid(format!("неверный адрес сервера: {url}")))?;
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    match parsed.scheme() {
        "https" => {}
        "http" if local => {}
        _ => {
            return Err(ClientError::Invalid(
                "адрес сервера должен начинаться с https://".into(),
            ));
        }
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(ClientError::Invalid(format!(
            "неверный адрес сервера: {url}"
        )));
    }
    Ok(url.to_string())
}

#[derive(Clone)]
pub struct Client {
    base: String,
    token: Option<String>,
    http: Http,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

impl Client {
    pub fn new(base: &str, token: Option<String>) -> Result<Self> {
        let http = Http::builder()
            .timeout(TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            .user_agent(concat!("nakama/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| ClientError::Invalid(e.to_string()))?;
        Ok(Self {
            base: normalize_url(base)?,
            token,
            http,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{PROTOCOL}/{path}", self.base)
    }

    fn auth(&self, req: RequestBuilder) -> RequestBuilder {
        match &self.token {
            Some(t) => req.bearer_auth(t),
            None => req,
        }
    }

    fn send(&self, req: RequestBuilder) -> Result<Response> {
        let res = self.auth(req).send()?;
        check(res)
    }

    fn json<T: DeserializeOwned>(&self, req: RequestBuilder) -> Result<T> {
        Ok(self.send(req)?.json()?)
    }

    pub fn health(&self) -> Result<Health> {
        let h: Health = self.json(self.http.get(self.url("health")))?;
        if h.protocol != PROTOCOL {
            return Err(ClientError::Invalid(format!(
                "сервер говорит на протоколе {}, нужен {PROTOCOL}",
                h.protocol
            )));
        }
        Ok(h)
    }

    pub fn redeem(&self, code: &str, device_name: &str) -> Result<RedeemResponse> {
        self.json(self.http.post(self.url("redeem")).json(&RedeemRequest {
            code: code.into(),
            device_name: device_name.into(),
        }))
    }

    pub fn invite(&self) -> Result<Invite> {
        self.json(self.http.post(self.url("invites")))
    }

    pub fn devices(&self) -> Result<Vec<Device>> {
        self.json(self.http.get(self.url("devices")))
    }

    pub fn revoke(&self, device: &str) -> Result<()> {
        self.send(self.http.delete(self.url(&format!("devices/{device}"))))?;
        Ok(())
    }

    pub fn rename_device(&self, device: &str, name: &str) -> Result<()> {
        let body = RenameDevice { name: name.into() };
        self.send(
            self.http
                .patch(self.url(&format!("devices/{device}")))
                .json(&body),
        )?;
        Ok(())
    }

    pub fn vaults(&self) -> Result<Vec<Vault>> {
        self.json(self.http.get(self.url("vaults")))
    }

    pub fn vault(&self, id: &str) -> Result<Vault> {
        self.json(self.http.get(self.url(&format!("vaults/{id}"))))
    }

    pub fn create_vault(&self, req: &CreateVault) -> Result<Vault> {
        self.json(self.http.post(self.url("vaults")).json(req))
    }

    pub fn update_vault(&self, id: &str, patch: &UpdateVault) -> Result<Vault> {
        self.json(
            self.http
                .patch(self.url(&format!("vaults/{id}")))
                .json(patch),
        )
    }

    pub fn has_blob(&self, vault: &str, hash: &str) -> Result<bool> {
        let url = self.url(&format!("vaults/{vault}/blobs/{hash}"));
        match self.send(self.http.head(url)) {
            Ok(_) => Ok(true),
            Err(ClientError::NotFound) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub fn put_blob(&self, vault: &str, hash: &str, bytes: Vec<u8>) -> Result<()> {
        let url = self.url(&format!("vaults/{vault}/blobs/{hash}"));
        self.send(self.http.put(url).timeout(BLOB_TIMEOUT).body(bytes))?;
        Ok(())
    }

    /// Скачать содержимое и проверить его хеш (`limit`: предел размера).
    pub fn get_blob(&self, vault: &str, hash: &str, limit: u64) -> Result<Vec<u8>> {
        let url = self.url(&format!("vaults/{vault}/blobs/{hash}"));
        let res = self.send(self.http.get(url).timeout(BLOB_TIMEOUT))?;
        let mut bytes = Vec::new();
        res.take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| ClientError::Offline(e.to_string()))?;
        if bytes.len() as u64 > limit {
            return Err(ClientError::Invalid("содержимое больше предела".into()));
        }
        let mut h = Hasher::default();
        h.update(&bytes);
        if h.finish() != hash {
            return Err(ClientError::Invalid(
                "хеш скачанного содержимого не совпал".into(),
            ));
        }
        Ok(bytes)
    }

    pub fn commit(&self, vault: &str, changes: Vec<ChangeInput>) -> Result<Vec<CommitResult>> {
        let url = self.url(&format!("vaults/{vault}/commit"));
        let res: sync_proto::api::CommitResponse =
            self.json(self.http.post(url).json(&CommitRequest { changes }))?;
        Ok(res.results)
    }

    pub fn changes(&self, vault: &str, since: u64, limit: u32) -> Result<ChangesPage> {
        let url = self.url(&format!("vaults/{vault}/changes"));
        self.json(
            self.http
                .get(url)
                .query(&[("since", since), ("limit", u64::from(limit))]),
        )
    }

    pub fn history(&self, vault: &str, key: &str) -> Result<Vec<HistoryEntry>> {
        let url = self.url(&format!("vaults/{vault}/history"));
        self.json(self.http.get(url).query(&[("key", key)]))
    }

    /// Поток событий сервера. Блокирует поток до события; без тайм-аута чтения:
    /// сервер шлёт комментарий-«пульс» каждые 25 с.
    pub fn events(&self) -> Result<Events> {
        let http = Http::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(None)
            .build()
            .map_err(|e| ClientError::Invalid(e.to_string()))?;
        let res = self.send(http.get(self.url("events")))?;
        Ok(Events {
            sse: SseReader {
                reader: BufReader::new(Box::new(res)),
            },
        })
    }

    /// Отправить сообщение живого канала хранилища (`data`: шифротекст в base64).
    pub fn live_send(&self, vault: &str, data: String) -> Result<LiveSent> {
        let url = self.url(&format!("vaults/{vault}/live"));
        self.json(self.http.post(url).json(&LiveSend { data }))
    }

    /// Поток живого канала хранилища. Как и `events`, без тайм-аута чтения: сервер
    /// шлёт пульс каждые 15 с (`LiveEvent::Ping`). Старый сервер: `NotFound`.
    pub fn live(&self, vault: &str) -> Result<LiveEvents> {
        let http = Http::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(None)
            .build()
            .map_err(|e| ClientError::Invalid(e.to_string()))?;
        let res = self.send(http.get(self.url(&format!("vaults/{vault}/live"))))?;
        Ok(LiveEvents {
            sse: SseReader {
                reader: BufReader::new(Box::new(res)),
            },
        })
    }
}

fn check(res: Response) -> Result<Response> {
    let status = res.status();
    if status.is_success() {
        return Ok(res);
    }
    match status {
        StatusCode::UNAUTHORIZED => Err(ClientError::Unauthorized),
        StatusCode::NOT_FOUND => Err(ClientError::NotFound),
        _ => match res.json::<ErrorBody>() {
            Ok(body) => Err(ClientError::Server {
                code: body.code,
                message: body.message,
            }),
            Err(_) => Err(ClientError::Invalid(format!("сервер ответил {status}"))),
        },
    }
}

/// Событие потока `/v1/events`.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// Подключились: всё, что было до этого, забрать через `changes`.
    Ready,
    Change(ChangeEvent),
    /// Пропущены события: забрать `changes` у всех хранилищ.
    Resync,
}

/// Чтение потока SSE: события (имя, данные) и комментарии-«пульс».
enum Raw {
    Event { name: String, data: String },
    Comment,
}

struct SseReader {
    reader: BufReader<Box<dyn Read + Send>>,
}

impl SseReader {
    fn next_raw(&mut self) -> Option<Result<Raw>> {
        let mut name = String::new();
        let mut data = String::new();
        loop {
            let mut line = String::new();
            match self.reader.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => {}
                Err(e) => return Some(Err(ClientError::Offline(e.to_string()))),
            }
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                // Конец события.
                if !name.is_empty() {
                    return Some(Ok(Raw::Event { name, data }));
                }
                data.clear();
            } else if let Some(v) = line.strip_prefix("event:") {
                name = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(v.trim_start());
            } else if line.starts_with(':') && name.is_empty() && data.is_empty() {
                return Some(Ok(Raw::Comment));
            }
        }
    }
}

pub struct Events {
    sse: SseReader,
}

impl Iterator for Events {
    type Item = Result<Event>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            match self.sse.next_raw()? {
                Err(e) => return Some(Err(e)),
                Ok(Raw::Comment) => {}
                Ok(Raw::Event { name, data }) => {
                    let event = match name.as_str() {
                        "ready" => Some(Event::Ready),
                        "resync" => Some(Event::Resync),
                        "change" => serde_json::from_str(&data).ok().map(Event::Change),
                        _ => None,
                    };
                    if let Some(e) = event {
                        return Some(Ok(e));
                    }
                }
            }
        }
    }
}

/// Событие потока живого канала `/v1/vaults/{id}/live` (данные ещё зашифрованы).
#[derive(Debug, Clone, PartialEq)]
pub enum LiveEvent {
    /// Подключились; устройства с открытым потоком (своё тоже).
    Ready(LivePresence),
    Presence(LivePresence),
    Message(LiveMessage),
    /// Поток отстал и пропустил сообщения.
    Resync,
    /// Пульс сервера (раз в 15 с): повод проверить остановку.
    Ping,
}

pub struct LiveEvents {
    sse: SseReader,
}

impl Iterator for LiveEvents {
    type Item = Result<LiveEvent>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let (name, data) = match self.sse.next_raw()? {
                Err(e) => return Some(Err(e)),
                Ok(Raw::Comment) => return Some(Ok(LiveEvent::Ping)),
                Ok(Raw::Event { name, data }) => (name, data),
            };
            let event = match name.as_str() {
                "ready" => serde_json::from_str(&data).ok().map(LiveEvent::Ready),
                "presence" => serde_json::from_str(&data).ok().map(LiveEvent::Presence),
                "message" => serde_json::from_str(&data).ok().map(LiveEvent::Message),
                "resync" => Some(LiveEvent::Resync),
                _ => None,
            };
            if let Some(e) = event {
                return Some(Ok(e));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(
            normalize_url("https://sync.example.com/").unwrap(),
            "https://sync.example.com"
        );
        assert_eq!(
            normalize_url(" http://127.0.0.1:8470 ").unwrap(),
            "http://127.0.0.1:8470"
        );
        assert!(normalize_url("http://sync.example.com").is_err());
        assert!(normalize_url("ftp://x").is_err());
        assert!(normalize_url("sync.example.com").is_err());
        assert!(normalize_url("https://x/?a=1").is_err());
    }

    #[test]
    fn parses_event_stream() {
        let text = "event: ready\ndata: \n\n: пульс\n\nevent: change\ndata: {\"vault\":\"v\",\"seq\":3}\n\nevent: resync\ndata: \n\n";
        let events: Vec<_> = Events { sse: reader(text) }.map(|e| e.unwrap()).collect();
        assert_eq!(
            events,
            vec![
                Event::Ready,
                Event::Change(ChangeEvent {
                    vault: "v".into(),
                    seq: 3
                }),
                Event::Resync
            ]
        );
    }

    fn reader(text: &str) -> SseReader {
        SseReader {
            reader: BufReader::new(Box::new(std::io::Cursor::new(text.as_bytes().to_vec()))),
        }
    }

    #[test]
    fn parses_live_stream() {
        let text = concat!(
            "event: ready\ndata: {\"devices\":[\"p\"]}\n\n",
            ":\n\n",
            "event: message\ndata: {\"seq\":4,\"device\":\"d\",\"time\":9,\"data\":\"AAAA\"}\n\n",
            "event: unknown\ndata: x\n\n",
            "event: presence\ndata: {\"devices\":[\"d\",\"p\"]}\n\n",
            "event: resync\ndata: \n\n",
        );
        let events: Vec<_> = LiveEvents { sse: reader(text) }
            .map(|e| e.unwrap())
            .collect();
        assert_eq!(
            events,
            vec![
                LiveEvent::Ready(LivePresence {
                    devices: vec!["p".into()]
                }),
                LiveEvent::Ping,
                LiveEvent::Message(LiveMessage {
                    seq: 4,
                    device: "d".into(),
                    time: 9,
                    data: "AAAA".into()
                }),
                LiveEvent::Presence(LivePresence {
                    devices: vec!["d".into(), "p".into()]
                }),
                LiveEvent::Resync
            ]
        );
    }
}
