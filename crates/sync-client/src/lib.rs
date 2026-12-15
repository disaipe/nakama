//! Клиент синхронизации корней с сервером `nakama-server` (`docs/plans/sync.md`):
//! общий для десктопа и мобильного приложения (`docs/plans/mobile.md`).
//!
//! `Manager` без Tauri: подключения к серверам, привязки корней, фоновый поток на
//! каждую привязку и поток событий сервера на каждое подключение. Платформенное
//! приложение подставляет само: хранилище секретов (`secrets::Secrets`), удаление
//! файлов (`engine::Remover`, на десктопе корзина) и уведомление интерфейса о смене
//! состояния. Команды Tauri: модуль `commands` (возможность `tauri`), проверку корня
//! передаёт приложение.
//!
//! Поток привязки синхронизирует: при запуске, после изменений на диске (пауза
//! 1,5 с), по событию сервера, по запросу и раз в 5 минут. Нет сети: повтор через
//! 30 с. Одновременно с синхронизацией привязки её конфликты и историю не трогают
//! (общая блокировка `busy`).

pub mod client;
#[cfg(feature = "tauri")]
pub mod commands;
pub mod companion;
pub mod engine;
pub mod fs;
pub mod live;
pub mod scan;
pub mod secrets;
pub mod store;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde::Serialize;
use sync_proto::api::{CreateVault, Vault};
use sync_proto::crypto::{self, VaultKey};

use client::{Client, ClientError, Event};
use engine::{Engine, Remover, Report, Skipped, SyncError};
use secrets::{Secrets, key_name, token_name};
use store::{Account, Binding, Store};

/// Пауза после изменения на диске: правки подряд уходят одним проходом.
const DEBOUNCE: Duration = Duration::from_millis(1500);
/// Страховочная синхронизация, даже без событий.
const PERIOD: Duration = Duration::from_secs(5 * 60);
/// Повтор, если сервер недоступен.
const RETRY: Duration = Duration::from_secs(30);

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Idle,
    Syncing,
    /// Сервер недоступен: повтор позже.
    Offline,
    Error,
    /// Нет ключа шифрования на этом устройстве: подключить заново с паролем.
    Locked,
    Paused,
}

/// Состояние привязки для интерфейса (событие `sync://status`).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub binding: String,
    pub plugin: String,
    pub root: String,
    pub account: String,
    pub vault: String,
    pub vault_name: String,
    pub encrypted: bool,
    pub state: State,
    pub last_sync: Option<i64>,
    pub error: Option<String>,
    pub conflicts: usize,
    pub skipped: Vec<Skipped>,
}

/// Ошибка для интерфейса: код + сообщение.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Offline,
    Unauthorized,
    NotFound,
    Invalid,
    WrongPassword,
    Denied,
    /// Синхронизация остановлена ради сохранности файлов.
    Refused,
    Server,
    Io,
    /// Сервер не умеет этого (старая версия): например, живой канал.
    Unsupported,
}

impl Error {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<ClientError> for Error {
    fn from(e: ClientError) -> Self {
        let code = match &e {
            ClientError::Offline(_) => ErrorCode::Offline,
            ClientError::Unauthorized => ErrorCode::Unauthorized,
            ClientError::NotFound => ErrorCode::NotFound,
            ClientError::Server { .. } => ErrorCode::Server,
            ClientError::Invalid(_) => ErrorCode::Invalid,
        };
        Self::new(code, e.to_string())
    }
}

impl From<SyncError> for Error {
    fn from(e: SyncError) -> Self {
        match e {
            SyncError::Client(c) => c.into(),
            SyncError::Refused(m) => Self::new(ErrorCode::Refused, m),
            SyncError::Crypto(c) => Self::new(ErrorCode::Invalid, c.to_string()),
            other => Self::new(ErrorCode::Io, other.to_string()),
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::new(ErrorCode::Io, format!("состояние синхронизации: {e}"))
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Новая привязка: существующее хранилище или новое.
#[derive(Debug, Clone)]
pub struct BindRequest {
    pub plugin: String,
    /// Канонический путь корня.
    pub root: String,
    pub account: String,
    pub target: BindTarget,
    /// Пароль шифрованного хранилища.
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone)]
pub enum BindTarget {
    Existing(String),
    New { name: String, encrypted: bool },
}

enum Msg {
    Sync,
    Stop,
}

pub struct Manager {
    dir: PathBuf,
    store: Store,
    secrets: Box<dyn Secrets>,
    remove: Box<Remover>,
    emit: Box<dyn Fn(&Status) + Send + Sync>,
    workers: Mutex<HashMap<String, Sender<Msg>>>,
    busy: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    statuses: Mutex<HashMap<String, Status>>,
    streams: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Фоновые потоки (без них только `sync_now`, для тестов).
    threads: bool,
}

fn random_id() -> String {
    sync_proto::hex(&sync_proto::random_bytes::<16>())
}

impl Manager {
    /// `dir`: `<папка данных>/sync`; `remove`: удаление файла (корзина);
    /// `emit`: уведомление интерфейса о смене состояния.
    pub fn new(
        dir: &Path,
        secrets: Box<dyn Secrets>,
        remove: Box<Remover>,
        emit: Box<dyn Fn(&Status) + Send + Sync>,
    ) -> Result<Arc<Self>> {
        Self::with_threads(dir, secrets, remove, emit, true)
    }

    pub fn with_threads(
        dir: &Path,
        secrets: Box<dyn Secrets>,
        remove: Box<Remover>,
        emit: Box<dyn Fn(&Status) + Send + Sync>,
        threads: bool,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(dir).map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?;
        let store = Store::open(&dir.join("sync.db"))?;
        Ok(Arc::new(Self {
            dir: dir.to_path_buf(),
            store,
            secrets,
            remove,
            emit,
            workers: Mutex::new(HashMap::new()),
            busy: Mutex::new(HashMap::new()),
            statuses: Mutex::new(HashMap::new()),
            streams: Mutex::new(HashMap::new()),
            threads,
        }))
    }

    /// Запустить потоки всех подключений и привязок.
    pub fn start(self: &Arc<Self>) -> Result<()> {
        for a in self.store.accounts()? {
            self.start_stream(&a);
        }
        for b in self.store.bindings()? {
            self.start_worker(&b);
        }
        Ok(())
    }

    /// Остановить все потоки (тесты; приложение просто завершается).
    #[cfg(test)]
    pub fn shutdown(&self) {
        for (_, tx) in self.workers.lock().unwrap().drain() {
            let _ = tx.send(Msg::Stop);
        }
        for (_, stop) in self.streams.lock().unwrap().drain() {
            stop.store(true, Ordering::Relaxed);
        }
    }

    // ---- Подключения ----

    pub fn accounts(&self) -> Result<Vec<Account>> {
        Ok(self.store.accounts()?)
    }

    fn client(&self, account: &str) -> Result<Client> {
        let a = self
            .store
            .account(account)?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "подключение не найдено"))?;
        let token = self
            .secrets
            .get(&token_name(account))
            .map_err(|e| Error::new(ErrorCode::Io, e))?
            .ok_or(Error::new(
                ErrorCode::Unauthorized,
                "нет токена устройства: подключитесь заново",
            ))?;
        Ok(Client::new(&a.url, Some(token))?)
    }

    /// Подключиться к серверу кодом приглашения.
    pub fn connect(self: &Arc<Self>, url: &str, code: &str, device_name: &str) -> Result<Account> {
        let anon = Client::new(url, None)?;
        anon.health()?;
        let r = anon.redeem(code, device_name)?;
        let account = Account {
            id: random_id(),
            url: client::normalize_url(url)?,
            device_id: r.device_id,
            device_name: device_name.to_string(),
        };
        self.secrets
            .set(&token_name(&account.id), &r.token)
            .map_err(|e| Error::new(ErrorCode::Io, e))?;
        self.store.add_account(&account, now_ms())?;
        self.start_stream(&account);
        Ok(account)
    }

    /// Отключиться: привязки этого сервера снимаются, файлы на диске остаются.
    pub fn disconnect(&self, account: &str) -> Result<()> {
        for b in self
            .store
            .bindings()?
            .into_iter()
            .filter(|b| b.account == account)
        {
            self.unbind(&b.id)?;
        }
        if let Some(stop) = self.streams.lock().unwrap().remove(account) {
            stop.store(true, Ordering::Relaxed);
        }
        self.store.remove_account(account)?;
        let _ = self.secrets.delete(&token_name(account));
        Ok(())
    }

    pub fn remote_vaults(&self, account: &str) -> Result<Vec<Vault>> {
        Ok(self.client(account)?.vaults()?)
    }

    pub fn devices(&self, account: &str) -> Result<Vec<sync_proto::api::Device>> {
        Ok(self.client(account)?.devices()?)
    }

    pub fn invite(&self, account: &str) -> Result<sync_proto::api::Invite> {
        Ok(self.client(account)?.invite()?)
    }

    pub fn revoke(&self, account: &str, device: &str) -> Result<()> {
        Ok(self.client(account)?.revoke(device)?)
    }

    /// Переименовать устройство на сервере; своё: и в подключении (`deviceName`).
    pub fn rename_device(&self, account: &str, device: &str, name: &str) -> Result<()> {
        let name = name.trim();
        self.client(account)?.rename_device(device, name)?;
        if let Some(a) = self.store.account(account)?
            && a.device_id == device
        {
            self.store.set_device_name(account, name)?;
        }
        Ok(())
    }

    // ---- Привязки ----

    pub fn binding_of(&self, plugin: &str, root: &str) -> Result<Binding> {
        self.store
            .binding_of(plugin, root)?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "папка не синхронизируется"))
    }

    /// Привязать корень к хранилищу и запустить синхронизацию.
    pub fn bind(self: &Arc<Self>, req: BindRequest) -> Result<Status> {
        if self.store.binding_of(&req.plugin, &req.root)?.is_some() {
            return Err(Error::new(ErrorCode::Invalid, "папка уже синхронизируется"));
        }
        let client = self.client(&req.account)?;
        let (vault, key) = match req.target {
            BindTarget::New { name, encrypted } => {
                let (encryption, key) = if encrypted {
                    let pass = req
                        .passphrase
                        .as_deref()
                        .filter(|p| !p.is_empty())
                        .ok_or(Error::new(ErrorCode::Invalid, "нужен пароль шифрования"))?;
                    let (enc, key) = crypto::new_encryption(pass)
                        .map_err(|e| Error::new(ErrorCode::Invalid, e.to_string()))?;
                    (Some(enc), Some(key))
                } else {
                    (None, None)
                };
                let vault = client.create_vault(&CreateVault {
                    name,
                    encryption,
                    settings: None,
                })?;
                (vault, key)
            }
            BindTarget::Existing(id) => {
                let vault = client.vault(&id)?;
                let key = match &vault.encryption {
                    None => None,
                    Some(enc) => {
                        let pass = req.passphrase.as_deref().unwrap_or_default();
                        Some(VaultKey::unlock(pass, enc).map_err(|e| match e {
                            crypto::CryptoError::WrongPassword => {
                                Error::new(ErrorCode::WrongPassword, e.to_string())
                            }
                            _ => Error::new(ErrorCode::Invalid, e.to_string()),
                        })?)
                    }
                };
                (vault, key)
            }
        };
        let binding = Binding {
            id: random_id(),
            account: req.account,
            plugin: req.plugin,
            root: req.root,
            vault: vault.id,
            vault_name: vault.name,
            encrypted: key.is_some(),
            cursor: 0,
            paused: false,
            last_sync: None,
        };
        if let Some(k) = &key {
            self.secrets
                .set(&key_name(&binding.id), &B64.encode(k.to_bytes()))
                .map_err(|e| Error::new(ErrorCode::Io, e))?;
        }
        self.store.add_binding(&binding)?;
        self.start_worker(&binding);
        Ok(self.status_of(&binding))
    }

    /// Снять привязку: файлы на диске остаются, состояние и конфликты удаляются.
    pub fn unbind(&self, binding: &str) -> Result<()> {
        if let Some(tx) = self.workers.lock().unwrap().remove(binding) {
            let _ = tx.send(Msg::Stop);
        }
        let lock = self.busy(binding);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        self.store.remove_binding(binding)?;
        let _ = self.secrets.delete(&key_name(binding));
        let _ = std::fs::remove_dir_all(self.conflicts_dir(binding));
        self.statuses.lock().unwrap().remove(binding);
        Ok(())
    }

    pub fn set_paused(&self, binding: &str, paused: bool) -> Result<()> {
        self.store.set_paused(binding, paused)?;
        self.trigger(binding);
        Ok(())
    }

    pub fn update_vault(
        &self,
        binding: &str,
        patch: &sync_proto::api::UpdateVault,
    ) -> Result<Vault> {
        let b = self
            .store
            .binding(binding)?
            .ok_or(Error::new(ErrorCode::NotFound, "привязка не найдена"))?;
        Ok(self.client(&b.account)?.update_vault(&b.vault, patch)?)
    }

    pub fn statuses(&self, plugin: &str) -> Result<Vec<Status>> {
        Ok(self
            .store
            .bindings()?
            .into_iter()
            .filter(|b| b.plugin == plugin)
            .map(|b| self.status_of(&b))
            .collect())
    }

    fn status_of(&self, b: &Binding) -> Status {
        let conflicts = self.store.conflicts(&b.id).map_or(0, |c| c.len());
        let mut statuses = self.statuses.lock().unwrap();
        let s = statuses.entry(b.id.clone()).or_insert_with(|| Status {
            binding: b.id.clone(),
            plugin: b.plugin.clone(),
            root: b.root.clone(),
            account: b.account.clone(),
            vault: b.vault.clone(),
            vault_name: b.vault_name.clone(),
            encrypted: b.encrypted,
            state: State::Idle,
            last_sync: b.last_sync,
            error: None,
            conflicts,
            skipped: Vec::new(),
        });
        s.conflicts = conflicts;
        if b.paused {
            s.state = State::Paused;
        } else if s.state == State::Paused {
            s.state = State::Idle;
        }
        s.clone()
    }

    fn update_status(&self, binding: &str, f: impl FnOnce(&mut Status)) {
        let Ok(Some(b)) = self.store.binding(binding) else {
            return;
        };
        self.status_of(&b);
        let status = {
            let mut statuses = self.statuses.lock().unwrap();
            let Some(s) = statuses.get_mut(binding) else {
                return;
            };
            f(s);
            s.clone()
        };
        (self.emit)(&status);
    }

    /// Приложение вернулось на экран (телефон): сеть могла пропасть, пока оно было
    /// в фоне. Каналы событий переподключить сразу, не дожидаясь паузы между
    /// попытками (до минуты), и синхронизировать все привязки.
    pub fn resume(self: &Arc<Self>) -> Result<()> {
        for a in self.store.accounts()? {
            self.start_stream(&a);
        }
        for b in self.store.bindings()? {
            self.trigger(&b.id);
        }
        Ok(())
    }

    /// Синхронизировать сейчас (после паузы `DEBOUNCE`).
    pub fn trigger(&self, binding: &str) {
        if let Some(tx) = self.workers.lock().unwrap().get(binding) {
            let _ = tx.send(Msg::Sync);
        }
    }

    /// Файлы корня изменились на диске.
    pub fn local_changed(&self, plugin: &str, root: &str) {
        if let Ok(Some(b)) = self.store.binding_of(plugin, root) {
            self.trigger(&b.id);
        }
    }

    fn conflicts_dir(&self, binding: &str) -> PathBuf {
        self.dir.join("conflicts").join(binding)
    }

    fn busy(&self, binding: &str) -> Arc<Mutex<()>> {
        self.busy
            .lock()
            .unwrap()
            .entry(binding.to_string())
            .or_default()
            .clone()
    }

    fn key(&self, b: &Binding) -> Result<Option<VaultKey>> {
        if !b.encrypted {
            return Ok(None);
        }
        let text = self
            .secrets
            .get(&key_name(&b.id))
            .map_err(|e| Error::new(ErrorCode::Io, e))?
            .ok_or(Error::new(
                ErrorCode::WrongPassword,
                "нет ключа шифрования на этом устройстве",
            ))?;
        let bytes: [u8; 32] = B64
            .decode(text)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or(Error::new(ErrorCode::Invalid, "ключ шифрования повреждён"))?;
        Ok(Some(VaultKey::from_bytes(bytes)))
    }

    /// Выполнить `f` с движком привязки, не одновременно с её синхронизацией.
    pub fn with_engine<T>(
        &self,
        binding: &str,
        f: impl FnOnce(&Engine) -> std::result::Result<T, SyncError>,
    ) -> Result<T> {
        let b = self
            .store
            .binding(binding)?
            .ok_or(Error::new(ErrorCode::NotFound, "привязка не найдена"))?;
        let client = self.client(&b.account)?;
        let key = self.key(&b)?;
        let conflicts = self.conflicts_dir(binding);
        let root = PathBuf::from(&b.root);
        let lock = self.busy(binding);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        // Служебные файлы канала компаньона удаляются сразу, не в корзину пользователя.
        let direct: &Remover = &|p: &Path| std::fs::remove_file(p);
        let remove = if b.plugin.starts_with(companion::OWNER_PREFIX) {
            direct
        } else {
            self.remove.as_ref()
        };
        let engine = Engine {
            binding: &b,
            root: &root,
            store: &self.store,
            client: &client,
            key: key.as_ref(),
            conflicts_dir: &conflicts,
            remove,
        };
        Ok(f(&engine)?)
    }

    pub fn conflicts(&self, binding: &str) -> Result<Vec<store::Conflict>> {
        Ok(self.store.conflicts(binding)?)
    }

    /// Решить конфликт и сразу синхронизировать.
    pub fn resolve(&self, binding: &str, path: &str, choice: engine::Choice) -> Result<()> {
        self.with_engine(binding, |e| e.resolve(path, choice))?;
        self.update_status(binding, |_| {});
        self.trigger(binding);
        Ok(())
    }

    /// Один проход синхронизации в этом потоке (поток привязки и тесты).
    pub fn sync_now(&self, binding: &str) -> Result<Report> {
        self.update_status(binding, |s| s.state = State::Syncing);
        let result = self.with_engine(binding, |e| e.sync());
        match &result {
            Ok(report) => {
                let now = now_ms();
                let _ = self.store.set_last_sync(binding, now);
                self.update_status(binding, |s| {
                    s.state = State::Idle;
                    s.error = None;
                    s.last_sync = Some(now);
                    s.skipped = report.skipped.clone();
                });
            }
            Err(e) => {
                let state = match e.code {
                    ErrorCode::Offline => State::Offline,
                    ErrorCode::WrongPassword => State::Locked,
                    _ => State::Error,
                };
                // Нет связи: обычное дело (сон телефона, смена сети), поток сам повторит.
                // Интерфейс показывает состояние, а текст ошибки HTTP-клиента только в журнале.
                let error = if state == State::Offline {
                    log::info!(
                        "sync {}: {}",
                        binding.get(..8).unwrap_or(binding),
                        e.message
                    );
                    None
                } else {
                    Some(e.message.clone())
                };
                self.update_status(binding, |s| {
                    s.state = state;
                    s.error = error;
                });
            }
        }
        result
    }

    // ---- Потоки ----

    fn start_worker(self: &Arc<Self>, b: &Binding) {
        if !self.threads {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.workers
            .lock()
            .unwrap()
            .insert(b.id.clone(), tx.clone());
        let me = Arc::downgrade(self);
        let id = b.id.clone();
        let _ = tx.send(Msg::Sync);
        thread::Builder::new()
            .name(format!("sync-{}", &id[..8]))
            .spawn(move || {
                let mut wait = PERIOD;
                loop {
                    match rx.recv_timeout(wait) {
                        Ok(Msg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                        Ok(Msg::Sync) => {
                            // Правки подряд одним проходом.
                            let until = Instant::now() + DEBOUNCE;
                            loop {
                                let left = until.saturating_duration_since(Instant::now());
                                match rx.recv_timeout(left) {
                                    Ok(Msg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                                    Ok(Msg::Sync) => {}
                                    Err(RecvTimeoutError::Timeout) => break,
                                }
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                    let Some(me) = me.upgrade() else { return };
                    let paused = matches!(me.store.binding(&id), Ok(Some(b)) if b.paused);
                    if paused {
                        me.update_status(&id, |s| s.state = State::Paused);
                        wait = PERIOD;
                        continue;
                    }
                    wait = match me.sync_now(&id) {
                        Err(e) if e.code == ErrorCode::Offline => RETRY,
                        Err(e) => {
                            log::warn!("sync {}: {}", &id[..8], e.message);
                            PERIOD
                        }
                        Ok(_) => PERIOD,
                    };
                }
            })
            .expect("поток синхронизации запускается");
    }

    fn start_stream(self: &Arc<Self>, a: &Account) {
        if !self.threads {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        if let Some(old) = self
            .streams
            .lock()
            .unwrap()
            .insert(a.id.clone(), stop.clone())
        {
            old.store(true, Ordering::Relaxed);
        }
        let me = Arc::downgrade(self);
        let account = a.id.clone();
        thread::Builder::new()
            .name(format!("sync-events-{}", &account[..8]))
            .spawn(move || {
                let mut backoff = Duration::from_secs(5);
                while !stop.load(Ordering::Relaxed) {
                    let Some(m) = me.upgrade() else { return };
                    let events = m.client(&account).and_then(|c| Ok(c.events()?));
                    drop(m);
                    match events {
                        Ok(events) => {
                            backoff = Duration::from_secs(5);
                            for ev in events {
                                if stop.load(Ordering::Relaxed) {
                                    return;
                                }
                                let Some(m) = me.upgrade() else { return };
                                match ev {
                                    Ok(Event::Ready | Event::Resync) => {
                                        m.trigger_account(&account, None)
                                    }
                                    Ok(Event::Change(c)) => {
                                        m.trigger_account(&account, Some(&c.vault))
                                    }
                                    Err(_) => break,
                                }
                            }
                        }
                        Err(e) if e.code == ErrorCode::Unauthorized => {
                            backoff = Duration::from_secs(60);
                        }
                        Err(_) => {}
                    }
                    // Пауза с проверкой остановки.
                    let until = Instant::now() + backoff;
                    while Instant::now() < until && !stop.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(250));
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                }
            })
            .expect("поток событий запускается");
    }

    fn trigger_account(&self, account: &str, vault: Option<&str>) {
        let Ok(bindings) = self.store.bindings() else {
            return;
        };
        for b in bindings {
            if b.account == account && vault.is_none_or(|v| v == b.vault) {
                self.trigger(&b.id);
            }
        }
    }
}
