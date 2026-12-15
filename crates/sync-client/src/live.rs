//! Живой канал компаньона (`docs/plans/agent-companion.md`, этап 4): короткие сообщения
//! между устройствами хранилища канала мимо файлов, через `/v1/vaults/{id}/live`.
//!
//! Сообщение шифруется ключом хранилища (`VaultKey::seal_live`): в проверку подлинности
//! входят хранилище, устройство-отправитель и время отправки. Получатель отбрасывает
//! сообщения, которые не расшифровываются (чужой ключ, подмена сервером), старше или
//! «новее» `MAX_AGE_MS` (повтор старого сообщения сервером) и уже виденные (повтор
//! свежего). Сервер ничего не хранит: сообщение доходит только до открытых потоков,
//! поэтому состояние, которое должно пережить обрыв, остаётся в файлах канала.

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::Serialize;
use sync_proto::api::{FEATURE_LIVE, LIVE_MAX_DATA};
use sync_proto::crypto::{OVERHEAD, VaultKey};

use crate::client::{Client, LiveEvent, LiveEvents};
use crate::{Error, ErrorCode, Manager, Result, now_ms};

/// Допуск времени отправки (в обе стороны: расхождение часов устройств).
pub const MAX_AGE_MS: i64 = 2 * 60 * 1000;
/// Предел текста одного сообщения (с шифрованием и base64 укладывается в предел сервера).
pub const MAX_TEXT: usize = (LIVE_MAX_DATA / 4) * 3 - OVERHEAD as usize - 8 - 1024;
/// Сколько последних сообщений помнить для отсева повторов.
const SEEN: usize = 512;

/// Событие живого канала для приложения.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LiveIn {
    /// Поток открыт; `others`: другие устройства с открытым потоком.
    Ready { others: Vec<String> },
    /// Изменился состав слушателей.
    Presence { others: Vec<String> },
    /// Сообщение другого устройства (расшифровано и проверено).
    Message {
        device: String,
        time: i64,
        text: String,
    },
    /// Поток пропустил сообщения: состояние взять из файлов канала.
    Resync,
    /// Пульс сервера (раз в 15 с).
    Ping,
    /// Поток прервался; `listen` переподключится сам (старый сервер: через 5 минут),
    /// кроме `not_found`/`denied`.
    Closed { error: Option<Error> },
}

/// Хранилище канала, ключ и своё устройство.
pub(crate) struct Target {
    pub(crate) client: Client,
    pub(crate) vault: String,
    pub(crate) device: String,
    pub(crate) key: VaultKey,
}

impl Manager {
    pub(crate) fn live_target(&self, owner: &str) -> Result<Target> {
        let b = self
            .store
            .bindings()?
            .into_iter()
            .find(|b| b.plugin == format!("{}{owner}", crate::companion::OWNER_PREFIX))
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "связь с телефоном не включена"))?;
        let key = self.key(&b)?.ok_or_else(|| {
            Error::new(
                ErrorCode::Denied,
                "хранилище без шифрования: живого канала нет",
            )
        })?;
        let account = self
            .store
            .account(&b.account)?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "подключение не найдено"))?;
        Ok(Target {
            client: self.client(&b.account)?,
            vault: b.vault,
            device: account.device_id,
            key,
        })
    }

    /// Есть ли живой канал у сервера канала (старый сервер: `false`).
    pub fn companion_live_supported(&self, owner: &str) -> Result<bool> {
        let t = self.live_target(owner)?;
        Ok(t.client
            .health()?
            .features
            .iter()
            .any(|f| f == FEATURE_LIVE))
    }

    /// Отправить сообщение по живому каналу; ответ: сколько потоков других устройств его
    /// получат (0: никто не слушает, сообщение пропало). Старый сервер: `unsupported`.
    pub fn companion_live_send(&self, owner: &str, text: &str) -> Result<u32> {
        if text.len() > MAX_TEXT {
            return Err(Error::new(
                ErrorCode::Invalid,
                format!("сообщение больше {} КБ", MAX_TEXT / 1024),
            ));
        }
        let t = self.live_target(owner)?;
        let sealed = t
            .key
            .seal_live(&t.vault, &t.device, now_ms(), text.as_bytes());
        match t.client.live_send(&t.vault, B64.encode(sealed)) {
            Ok(sent) => Ok(sent.listeners),
            Err(crate::client::ClientError::NotFound) => Err(unsupported(&t.client)),
            Err(e) => Err(e.into()),
        }
    }

    /// Открыть поток живого канала (блокирующий итератор). Старый сервер: `unsupported`.
    pub fn companion_live_open(&self, owner: &str) -> Result<LiveStream> {
        let t = self.live_target(owner)?;
        let events = match t.client.live(&t.vault) {
            Ok(e) => e,
            Err(crate::client::ClientError::NotFound) => return Err(unsupported(&t.client)),
            Err(e) => return Err(e.into()),
        };
        Ok(LiveStream {
            events,
            vault: t.vault,
            me: t.device,
            key: t.key,
            seen: Seen::default(),
        })
    }

    /// Слушать живой канал в своём потоке: события в `on`, переподключение с паузой
    /// (1 с, вдвое до 30 с) после обрыва. Остановка: `LiveHandle::stop` или удаление
    /// стража; поток заметит её на ближайшем событии или пульсе (до 15 с).
    pub fn companion_live_listen(
        self: &Arc<Self>,
        owner: &str,
        on: impl Fn(LiveIn) + Send + 'static,
    ) -> LiveHandle {
        let stop = Arc::new(AtomicBool::new(false));
        let handle = LiveHandle { stop: stop.clone() };
        let me = Arc::downgrade(self);
        let owner = owner.to_string();
        thread::Builder::new()
            .name(format!("companion-live-{owner}"))
            .spawn(move || {
                let mut backoff = Duration::from_secs(1);
                // Одна память повторов на все переподключения.
                let mut seen = Seen::default();
                while !stop.load(Ordering::Relaxed) {
                    let Some(m) = me.upgrade() else { return };
                    let opened = m.companion_live_open(&owner);
                    drop(m);
                    let error = match opened {
                        Ok(mut stream) => {
                            std::mem::swap(&mut stream.seen, &mut seen);
                            let mut error = None;
                            for ev in stream.by_ref() {
                                if stop.load(Ordering::Relaxed) {
                                    return;
                                }
                                match ev {
                                    Ok(ev) => {
                                        if matches!(ev, LiveIn::Ready { .. }) {
                                            backoff = Duration::from_secs(1);
                                        }
                                        on(ev);
                                    }
                                    Err(e) => {
                                        error = Some(e);
                                        break;
                                    }
                                }
                            }
                            std::mem::swap(&mut stream.seen, &mut seen);
                            error
                        }
                        Err(e) => Some(e),
                    };
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    let next = after_close(error.as_ref(), backoff);
                    on(LiveIn::Closed { error });
                    let Some(wait) = next else { return };
                    let until = Instant::now() + wait;
                    while Instant::now() < until && !stop.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(100));
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                }
            })
            .expect("поток живого канала запускается");
        handle
    }
}

/// Сервер без живого канала проверяется снова через столько: его могли обновить,
/// и канал должен включиться без перезапуска приложения.
pub const UNSUPPORTED_RETRY: Duration = Duration::from_secs(5 * 60);

/// Что делать после обрыва потока: пауза до переподключения или `None` (канал
/// выключен, хранилище не шифрованное: ждать нечего). Старый сервер: проверить
/// снова через `UNSUPPORTED_RETRY`; прочие обрывы: `backoff`.
fn after_close(error: Option<&Error>, backoff: Duration) -> Option<Duration> {
    match error.map(|e| e.code) {
        Some(ErrorCode::Unsupported) => Some(UNSUPPORTED_RETRY),
        Some(ErrorCode::NotFound | ErrorCode::Denied) => None,
        _ => Some(backoff),
    }
}

fn unsupported(client: &Client) -> Error {
    // 404 бывает и у удалённого хранилища: различить по возможностям сервера.
    match client.health() {
        Ok(h) if !h.features.iter().any(|f| f == FEATURE_LIVE) => Error::new(
            ErrorCode::Unsupported,
            "сервер синхронизации не поддерживает живой канал: обновите сервер",
        ),
        Ok(_) => Error::new(
            ErrorCode::NotFound,
            "хранилище канала не найдено на сервере",
        ),
        Err(e) => e.into(),
    }
}

/// Страж потока `companion_live_listen`: удаление останавливает поток.
pub struct LiveHandle {
    stop: Arc<AtomicBool>,
}

impl LiveHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

impl Drop for LiveHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Отсев повторов: nonce последних сообщений (у каждого сообщения свой случайный).
#[derive(Default)]
struct Seen {
    set: HashSet<Vec<u8>>,
    order: VecDeque<Vec<u8>>,
}

impl Seen {
    /// `false`: уже было.
    fn insert(&mut self, nonce: &[u8]) -> bool {
        if !self.set.insert(nonce.to_vec()) {
            return false;
        }
        self.order.push_back(nonce.to_vec());
        if self.order.len() > SEEN
            && let Some(old) = self.order.pop_front()
        {
            self.set.remove(&old);
        }
        true
    }
}

/// Поток живого канала: расшифрованные и проверенные события.
pub struct LiveStream {
    events: LiveEvents,
    vault: String,
    me: String,
    key: VaultKey,
    seen: Seen,
}

impl LiveStream {
    fn others(&self, devices: Vec<String>) -> Vec<String> {
        devices.into_iter().filter(|d| *d != self.me).collect()
    }

    /// Расшифровать и проверить сообщение; не прошло: `None` (с записью в журнал).
    fn open(&mut self, device: &str, data: &str, now: i64) -> Option<(i64, String)> {
        let Ok(sealed) = B64.decode(data) else {
            log::warn!("живой канал: сообщение не в base64");
            return None;
        };
        let Ok((time, plain)) = self.key.open_live(&self.vault, device, &sealed) else {
            log::warn!("живой канал: сообщение не расшифровалось (чужой ключ или подмена)");
            return None;
        };
        if (now - time).abs() > MAX_AGE_MS {
            log::warn!(
                "живой канал: сообщение вне допуска времени ({} мс)",
                now - time
            );
            return None;
        }
        let nonce = &sealed[..24.min(sealed.len())];
        if !self.seen.insert(nonce) {
            log::warn!("живой канал: повтор сообщения");
            return None;
        }
        match String::from_utf8(plain) {
            Ok(text) => Some((time, text)),
            Err(_) => {
                log::warn!("живой канал: сообщение не UTF-8");
                None
            }
        }
    }
}

impl Iterator for LiveStream {
    type Item = Result<LiveIn>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let ev = match self.events.next()? {
                Ok(ev) => ev,
                Err(e) => return Some(Err(e.into())),
            };
            let out = match ev {
                LiveEvent::Ready(p) => LiveIn::Ready {
                    others: self.others(p.devices),
                },
                LiveEvent::Presence(p) => LiveIn::Presence {
                    others: self.others(p.devices),
                },
                LiveEvent::Resync => LiveIn::Resync,
                LiveEvent::Ping => LiveIn::Ping,
                LiveEvent::Message(m) => match self.open(&m.device, &m.data, now_ms()) {
                    Some((time, text)) => LiveIn::Message {
                        device: m.device,
                        time,
                        text,
                    },
                    None => continue,
                },
            };
            return Some(Ok(out));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seen_forgets_oldest() {
        let mut s = Seen::default();
        assert!(s.insert(b"a"));
        assert!(!s.insert(b"a"));
        for i in 0..SEEN {
            assert!(s.insert(format!("n{i}").as_bytes()));
        }
        // `a` вытеснен.
        assert!(s.insert(b"a"));
    }

    #[test]
    fn text_limit_fits_server_limit() {
        let sealed = MAX_TEXT + 8 + OVERHEAD as usize;
        assert!(sealed.div_ceil(3) * 4 <= LIVE_MAX_DATA);
    }

    /// Старый сервер: проверить снова через 5 минут (сервер могли обновить);
    /// канал выключен или хранилище без шифрования: не переподключаться; обрыв сети:
    /// обычная пауза.
    #[test]
    fn retry_after_close() {
        let b = Duration::from_secs(4);
        let err = |code| Error::new(code, "x");
        assert_eq!(
            after_close(Some(&err(ErrorCode::Unsupported)), b),
            Some(UNSUPPORTED_RETRY)
        );
        assert_eq!(after_close(Some(&err(ErrorCode::NotFound)), b), None);
        assert_eq!(after_close(Some(&err(ErrorCode::Denied)), b), None);
        assert_eq!(after_close(Some(&err(ErrorCode::Offline)), b), Some(b));
        assert_eq!(after_close(None, b), Some(b));
    }

    /// Старый сервер (без `live` в `health`, 404 на `/live`): ошибка `unsupported`,
    /// а не «не найдено» (по ней `listen` ждёт обновления сервера, а не стучится).
    #[test]
    fn old_server_is_unsupported() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                }
                let (status, body) = if first.contains("/v1/health") {
                    ("200 OK", r#"{"protocol":"v1","version":"0.2.0"}"#)
                } else {
                    ("404 Not Found", "")
                };
                let mut s = stream;
                let _ = write!(
                    s,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let client = Client::new(&url, Some("t".into())).unwrap();
        assert!(matches!(
            client.live("v"),
            Err(crate::client::ClientError::NotFound)
        ));
        assert_eq!(unsupported(&client).code, ErrorCode::Unsupported);
        assert!(client.health().unwrap().features.is_empty());
    }
}
