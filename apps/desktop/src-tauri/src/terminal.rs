//! Встроенный терминал: профили запуска и сеансы в псевдотерминале (PTY).
//!
//! **Профили** хранит ядро (`<app_data_dir>/terminal.json`): название, программа,
//! аргументы, папка, переменные окружения. Плагин запускает профиль только по id,
//! команду собирает Rust. Профиль запускается, лишь когда пользователь одобрил
//! именно эту команду: одобрение — отпечаток (хеш) команды, папки и окружения;
//! любое изменение профиля требует нового одобрения (диалог рисует ядро, `host.ts`).
//! Профиль по умолчанию — оболочка пользователя из `$SHELL` — одобрен сразу.
//!
//! Плагины не изолированы (см. `plugins.rs`): одобрение защищает от ошибки плагина
//! и от тихого запуска чужой команды, а не от злого умысла.
//!
//! **Папка запуска**, переданная плагином, — существующий каталог внутри домашнего;
//! папка самого профиля одобрена вместе с ним и может быть любой.
//!
//! **Сеанс** живёт в Rust, а не в окне: перезагрузка плагина или окна не убивает
//! оболочку — плагин снова подключается (`attach`) и получает последний вывод
//! (до `RING_MAX` байт). Вывод уходит в `Channel` пачками; окно подтверждает
//! обработанные байты (`ack`), и при `HIGH_WATER` неподтверждённых чтение из PTY
//! приостанавливается — программа с бесконечным выводом не раздувает память.
//! Завершение процесса — событие `terminal://exit`. Профиль с `tmux` запускается внутри
//! сеанса tmux своего сервера (`tmux.rs`): закрытие приложения его не завершает, и вкладка
//! потом подключается к нему снова (`terminal_spawn` с `tmux`). Выход из приложения закрывает
//! PTY, и ядро ОС шлёт процессам сеанса SIGHUP, как при закрытии окна терминала.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::activity::{self, Activity, Tracker};
use crate::askpass::{Askpass, Remembered};
use crate::files::write_atomic;
use crate::ssh::{ConfigHost, SavedHost, SshConfig};
use crate::tmux::{self, Tmux, TmuxSession};

/// Событие для диалога ядра: `ssh` спрашивает пароль, passphrase или подтверждение.
pub const ASKPASS_EVENT: &str = "terminal://askpass";

/// Событие для фронтенда: сохранённые секреты ssh изменились — список хостов перечитать.
pub const SSH_CHANGED_EVENT: &str = "terminal://ssh-changed";

/// Событие для фронтенда: процесс сеанса завершился.
pub const EXIT_EVENT: &str = "terminal://exit";

/// Сколько последнего вывода хранить для повторного подключения.
const RING_MAX: usize = 1024 * 1024;
/// Неподтверждённых окном байт больше — чтение из PTY ждёт.
const HIGH_WATER: usize = 1024 * 1024;
/// Сколько копить вывод перед отправкой: меньше сообщений при потоке.
const COALESCE: Duration = Duration::from_millis(4);
const MAX_NAME: usize = 100;
const MAX_FIELD: usize = 4096;

// ---------- ошибки ----------

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NotFound,
    /// Профиль (именно эта команда) ещё не одобрен пользователем.
    NotApproved,
    /// Недопустимые данные профиля или размеры.
    Invalid,
    /// Папка запуска вне разрешённых.
    Denied,
    Io,
}

#[derive(Debug, Serialize)]
pub struct TerminalError {
    code: ErrorCode,
    message: String,
}

impl TerminalError {
    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for TerminalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

type Result<T> = std::result::Result<T, TerminalError>;

fn new_id(prefix: char) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("{prefix}{ms:x}{:x}", SEQ.fetch_add(1, Ordering::Relaxed))
}

// ---------- профили ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// Пустой при создании — id выдаёт Rust.
    #[serde(default)]
    pub id: String,
    pub name: String,
    /// Программа: путь или имя из `PATH`.
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Папка запуска; `~` — домашняя. Пусто — домашняя или папка, переданная плагином.
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Запускать внутри tmux (сеанс переживает закрытие приложения).
    #[serde(default)]
    pub tmux: bool,
    /// Вид терминала (в отпечаток не входят — ничего не запускают): копировать выделенное
    /// сразу и показывать по правому клику меню приложения (иначе — меню tmux или ничего).
    #[serde(default)]
    pub copy_on_select: bool,
    #[serde(default = "enabled")]
    pub context_menu: bool,
}

fn enabled() -> bool {
    true
}

impl Profile {
    /// Отпечаток всего, что определяет запуск; название и id не входят.
    pub fn fingerprint(&self) -> String {
        let data = serde_json::json!([self.command, self.args, self.cwd, self.env, self.tmux]);
        sync_proto::content_hash(data.to_string().as_bytes())
    }

    fn validate(&self) -> Result<()> {
        let bad = |m: &str| Err(TerminalError::new(ErrorCode::Invalid, m));
        let name = self.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return bad("name: 1–100 characters");
        }
        if self.command.trim().is_empty() {
            return bad("command is empty");
        }
        let fields = std::iter::once(&self.command)
            .chain(&self.args)
            .chain(std::iter::once(&self.cwd))
            .chain(self.env.values());
        for f in fields {
            if f.contains('\0') || f.len() > MAX_FIELD {
                return bad("field contains NUL or is too long");
            }
        }
        if self.args.len() > 64 || self.env.len() > 64 {
            return bad("too many arguments or variables");
        }
        for key in self.env.keys() {
            let mut chars = key.chars();
            let ok = chars
                .next()
                .is_some_and(|c| c == '_' || c.is_ascii_alphabetic())
                && chars.all(|c| c == '_' || c.is_ascii_alphanumeric());
            if !ok {
                return bad("invalid variable name");
            }
        }
        if !self.cwd.is_empty() && !self.cwd.starts_with('/') && !self.cwd.starts_with('~') {
            return bad("folder must be absolute or start with ~");
        }
        Ok(())
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    profiles: Vec<Profile>,
    #[serde(default)]
    default: String,
    /// Отпечатки одобренных пользователем профилей.
    #[serde(default)]
    approved: BTreeSet<String>,
    /// Свои SSH-хосты (не из `~/.ssh/config`).
    #[serde(default)]
    hosts: Vec<SavedHost>,
    /// Хосты с «Запоминать пароль» и имена сохранённых запросов (секреты — в хранилище).
    #[serde(default)]
    askpass: Remembered,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInfo {
    #[serde(flatten)]
    profile: Profile,
    approved: bool,
    fingerprint: String,
}

#[derive(Debug, Serialize)]
pub struct ProfilesInfo {
    profiles: Vec<ProfileInfo>,
    default: String,
}

/// Профили и одобрения; файл — `terminal.json`.
pub struct Profiles {
    store: Mutex<Store>,
    path: PathBuf,
    /// Ключи, выбранные пользователем в системном диалоге (до перезапуска).
    picked_keys: Mutex<BTreeSet<String>>,
}

/// Оболочка пользователя: `$SHELL`, иначе `/bin/sh`.
fn login_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/sh".into())
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

impl Profiles {
    pub fn load(path: PathBuf) -> Self {
        let mut store: Store = fs::read_to_string(&path)
            .ok()
            .and_then(|text| {
                serde_json::from_str(&text)
                    .map_err(|e| log::warn!("{}: {e}; default profile only", path.display()))
                    .ok()
            })
            .unwrap_or_default();
        if store.profiles.is_empty() {
            // Оболочка пользователя — его собственный выбор, одобрять нечего.
            let shell = login_shell();
            let name = Path::new(&shell)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| shell.clone());
            let profile = Profile {
                id: new_id('p'),
                name,
                command: shell,
                args: Vec::new(),
                cwd: String::new(),
                env: BTreeMap::new(),
                tmux: false,
                copy_on_select: false,
                context_menu: true,
            };
            store.approved.insert(profile.fingerprint());
            store.default = profile.id.clone();
            store.profiles.push(profile);
        }
        if !store.profiles.iter().any(|p| p.id == store.default) {
            store.default = store.profiles[0].id.clone();
        }
        Self {
            store: Mutex::new(store),
            path,
            picked_keys: Mutex::new(BTreeSet::new()),
        }
    }

    fn save(&self, store: &Store) -> Result<()> {
        let text = serde_json::to_string_pretty(store).expect("terminal store serialize");
        write_atomic(&self.path, text.as_bytes())
            .map_err(|e| TerminalError::new(ErrorCode::Io, e.to_string()))
    }

    pub fn info(&self) -> ProfilesInfo {
        let store = self.store.lock().unwrap();
        ProfilesInfo {
            profiles: store
                .profiles
                .iter()
                .map(|p| {
                    let fingerprint = p.fingerprint();
                    ProfileInfo {
                        approved: store.approved.contains(&fingerprint),
                        profile: p.clone(),
                        fingerprint,
                    }
                })
                .collect(),
            default: store.default.clone(),
        }
    }

    /// Создать (`id` пуст) или изменить профиль. Изменённая команда снова требует одобрения.
    pub fn put(&self, mut profile: Profile) -> Result<Profile> {
        profile.name = profile.name.trim().to_string();
        profile.command = profile.command.trim().to_string();
        profile.cwd = profile.cwd.trim().to_string();
        profile.validate()?;
        let mut store = self.store.lock().unwrap();
        if profile.id.is_empty() {
            profile.id = new_id('p');
            store.profiles.push(profile.clone());
        } else {
            let slot = store
                .profiles
                .iter_mut()
                .find(|p| p.id == profile.id)
                .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such profile"))?;
            *slot = profile.clone();
        }
        prune(&mut store);
        self.save(&store)?;
        Ok(profile)
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        if store.profiles.len() == 1 {
            return Err(TerminalError::new(
                ErrorCode::Invalid,
                "the last profile cannot be removed",
            ));
        }
        let before = store.profiles.len();
        store.profiles.retain(|p| p.id != id);
        if store.profiles.len() == before {
            return Err(TerminalError::new(ErrorCode::NotFound, "no such profile"));
        }
        if store.default == id {
            store.default = store.profiles[0].id.clone();
        }
        prune(&mut store);
        self.save(&store)
    }

    pub fn hosts(&self) -> Vec<SavedHost> {
        self.store.lock().unwrap().hosts.clone()
    }

    fn host(&self, id: &str) -> Result<SavedHost> {
        self.store
            .lock()
            .unwrap()
            .hosts
            .iter()
            .find(|h| h.id == id)
            .cloned()
            .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such host"))
    }

    /// Создать (`id` пуст) или изменить свой SSH-хост. Одобрения не нужно: запускается
    /// только `ssh` с адресом, ключи и команды плагин передать не может.
    pub fn put_host(&self, mut host: SavedHost) -> Result<SavedHost> {
        host.name = host.name.trim().to_string();
        host.host = host.host.trim().to_string();
        host.user = host.user.trim().to_string();
        host.group = host.group.trim().to_string();
        host.validate()
            .map_err(|m| TerminalError::new(ErrorCode::Invalid, m))?;
        host.identity_file = host.identity_file.filter(|k| !k.is_empty());
        let mut store = self.store.lock().unwrap();
        // Ключ — только выбранный пользователем в диалоге (или прежний этого хоста).
        if let Some(key) = &host.identity_file {
            let same = store
                .hosts
                .iter()
                .any(|h| h.id == host.id && h.identity_file.as_ref() == Some(key));
            if !same && !self.picked_keys.lock().unwrap().contains(key) {
                return Err(TerminalError::new(
                    ErrorCode::Invalid,
                    "choose the key file in the dialog",
                ));
            }
        }
        if host.id.is_empty() {
            host.id = new_id('h');
            store.hosts.push(host.clone());
        } else {
            let slot = store
                .hosts
                .iter_mut()
                .find(|h| h.id == host.id)
                .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such host"))?;
            *slot = host.clone();
        }
        self.save(&store)?;
        Ok(host)
    }

    pub fn pick_key(&self, path: String) {
        self.picked_keys.lock().unwrap().insert(path);
    }

    pub fn askpass(&self) -> Remembered {
        self.store.lock().unwrap().askpass.clone()
    }

    fn set_askpass(&self, r: &Remembered) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        store.askpass = r.clone();
        self.save(&store)
    }

    pub fn remove_host(&self, id: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        let before = store.hosts.len();
        store.hosts.retain(|h| h.id != id);
        if store.hosts.len() == before {
            return Err(TerminalError::new(ErrorCode::NotFound, "no such host"));
        }
        self.save(&store)
    }

    pub fn set_default(&self, id: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        if !store.profiles.iter().any(|p| p.id == id) {
            return Err(TerminalError::new(ErrorCode::NotFound, "no such profile"));
        }
        store.default = id.to_string();
        self.save(&store)
    }

    /// Одобрить профиль — только ту его версию, которую видел пользователь (`fingerprint`).
    pub fn approve(&self, id: &str, fingerprint: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        let profile = store
            .profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such profile"))?;
        if profile.fingerprint() != fingerprint {
            return Err(TerminalError::new(
                ErrorCode::NotApproved,
                "the profile changed since it was shown",
            ));
        }
        store.approved.insert(fingerprint.to_string());
        self.save(&store)
    }

    /// Профиль для запуска: `id` или по умолчанию; ошибка, если его команда не одобрена.
    fn launchable(&self, id: Option<&str>) -> Result<Profile> {
        let store = self.store.lock().unwrap();
        let id = id.unwrap_or(&store.default);
        let profile = store
            .profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such profile"))?;
        if !store.approved.contains(&profile.fingerprint()) {
            return Err(TerminalError::new(
                ErrorCode::NotApproved,
                format!("profile {} is not approved", profile.id),
            ));
        }
        Ok(profile.clone())
    }
}

/// Одобрения только для существующих версий профилей.
fn prune(store: &mut Store) {
    let alive: BTreeSet<String> = store.profiles.iter().map(Profile::fingerprint).collect();
    store.approved.retain(|f| alive.contains(f));
}

fn expand_home(path: &str) -> Option<PathBuf> {
    match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => {
            Some(home()?.join(rest.trim_start_matches('/')))
        }
        Some(_) => None,
        None => Some(PathBuf::from(path)),
    }
}

/// Папка запуска: переданная плагином (каталог внутри домашнего) → папка профиля → домашняя.
fn resolve_cwd(profile: &Profile, requested: Option<&str>) -> Result<PathBuf> {
    if let Some(dir) = requested.filter(|d| !d.is_empty()) {
        let path = Path::new(dir);
        let canon = path
            .canonicalize()
            .map_err(|e| TerminalError::new(ErrorCode::NotFound, format!("{dir}: {e}")))?;
        let home = home()
            .and_then(|h| h.canonicalize().ok())
            .ok_or_else(|| TerminalError::new(ErrorCode::Denied, "no home directory"))?;
        if !path.is_absolute() || !canon.starts_with(&home) || !canon.is_dir() {
            return Err(TerminalError::new(
                ErrorCode::Denied,
                format!("{dir}: not a folder inside the home directory"),
            ));
        }
        return Ok(canon);
    }
    if !profile.cwd.is_empty() {
        let dir = expand_home(&profile.cwd)
            .ok_or_else(|| TerminalError::new(ErrorCode::Invalid, "invalid folder"))?;
        if !dir.is_dir() {
            return Err(TerminalError::new(
                ErrorCode::NotFound,
                format!("{}: no such folder", dir.display()),
            ));
        }
        return Ok(dir);
    }
    home().ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no home directory"))
}

/// Что запустить: argv, папка, окружение; `tmux` — сервер и имя сеанса, если внутри него.
#[derive(Debug, Clone)]
pub struct Launch {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub tmux: Option<(Tmux, String)>,
}

fn launch_of(profile: &Profile, cwd: PathBuf) -> Launch {
    let mut argv = vec![profile.command.clone()];
    argv.extend(profile.args.iter().cloned());
    Launch {
        argv,
        cwd,
        env: profile.env.clone(),
        tmux: None,
    }
}

// ---------- сеансы ----------

/// Получатель вывода; `false` — получатель пропал (окно закрыто).
pub type Sink = Box<dyn Fn(Vec<u8>) -> bool + Send + Sync>;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExitInfo {
    code: u32,
    signal: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    id: String,
    profile: String,
    cwd: String,
    exit: Option<ExitInfo>,
    /// Имя сеанса tmux, если терминал работает внутри него.
    tmux: Option<String>,
}

#[derive(Default)]
struct Output {
    /// Последний вывод — для повторного подключения.
    ring: VecDeque<u8>,
    /// Ещё не отправленное получателю.
    pending: Vec<u8>,
    sink: Option<Sink>,
    /// Отправлено, но окно ещё не подтвердило обработку.
    unacked: usize,
    /// Чтение из PTY закончилось.
    eof: bool,
}

struct Session {
    plugin: String,
    info: Mutex<SessionInfo>,
    out: Mutex<Output>,
    /// Пробуждает отправителя (новый вывод) и читателя (подтверждение, отключение).
    wake: Condvar,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Сервер и имя сеанса tmux: закрытие вкладки завершает и его.
    tmux: Option<(Tmux, String)>,
    /// Корневой процесс (оболочка) — для `activity.rs`.
    pid: Option<u32>,
}

impl Session {
    fn exited(&self) -> bool {
        self.info.lock().unwrap().exit.is_some()
    }

    /// Ввод программе; после её выхода — молча ничего.
    fn input(&self, data: &[u8]) -> Result<()> {
        if self.exited() {
            return Ok(());
        }
        let mut w = self.writer.lock().unwrap();
        w.write_all(data).and_then(|_| w.flush()).map_err(io_err)
    }
}

type OnExit = Arc<dyn Fn(&str, &str, &ExitInfo) + Send + Sync>;

#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<String, Arc<Session>>>,
}

fn size(cols: u16, rows: u16) -> Result<PtySize> {
    if !(2..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Err(TerminalError::new(ErrorCode::Invalid, "invalid size"));
    }
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn io_err(e: impl std::fmt::Display) -> TerminalError {
    TerminalError::new(ErrorCode::Io, e.to_string())
}

impl Sessions {
    /// Корни для опроса занятости: оболочки обычных сеансов и процессы панелей tmux.
    fn roots(&self, panes: &HashMap<String, u32>) -> Vec<activity::Root> {
        let map = self.map.lock().unwrap();
        let live: Vec<_> = map.values().filter(|s| !s.exited()).collect();
        let mut out: Vec<activity::Root> = live
            .iter()
            .filter(|s| s.tmux.is_none())
            .filter_map(|s| {
                Some(activity::Root {
                    plugin: s.plugin.clone(),
                    id: Some(s.info.lock().unwrap().id.clone()),
                    tmux: None,
                    pid: s.pid?,
                })
            })
            .collect();
        for (name, &pid) in panes {
            let Some((plugin, _)) = name.split_once('_') else {
                continue;
            };
            if !tmux::valid_name(plugin, name) {
                continue;
            }
            let id = live
                .iter()
                .find(|s| s.plugin == plugin && s.tmux.as_ref().is_some_and(|(_, n)| n == name))
                .map(|s| s.info.lock().unwrap().id.clone());
            out.push(activity::Root {
                plugin: plugin.to_string(),
                id,
                tmux: Some(name.clone()),
                pid,
            });
        }
        out
    }

    fn get(&self, plugin: &str, id: &str) -> Result<Arc<Session>> {
        self.map
            .lock()
            .unwrap()
            .get(id)
            .filter(|s| s.plugin == plugin)
            .cloned()
            .ok_or_else(|| TerminalError::new(ErrorCode::NotFound, "no such session"))
    }

    pub fn spawn(
        &self,
        plugin: &str,
        profile: &str,
        launch: Launch,
        cols: u16,
        rows: u16,
        on_exit: OnExit,
    ) -> Result<SessionInfo> {
        let tmux = launch.tmux.clone();
        let pair = native_pty_system()
            .openpty(size(cols, rows)?)
            .map_err(io_err)?;
        let mut cmd = CommandBuilder::new(&launch.argv[0]);
        cmd.args(&launch.argv[1..]);
        cmd.cwd(&launch.cwd);
        // Настройка отрисовки окна приложения (`main.rs`) оболочке не нужна.
        cmd.env_remove("WEBKIT_DISABLE_COMPOSITING_MODE");
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "nakama");
        for (k, v) in &launch.env {
            cmd.env(k, v);
        }
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
            TerminalError::new(
                ErrorCode::NotFound,
                format!("{}: {e}", launch.argv.join(" ")),
            )
        })?;
        // Пока slave открыт у нас, чтение не увидит конца после выхода процесса.
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(io_err)?;
        let writer = pair.master.take_writer().map_err(io_err)?;
        let id = new_id('s');
        let info = SessionInfo {
            id: id.clone(),
            profile: profile.to_string(),
            cwd: launch.cwd.display().to_string(),
            exit: None,
            tmux: tmux.as_ref().map(|(_, name)| name.clone()),
        };
        let session = Arc::new(Session {
            plugin: plugin.to_string(),
            info: Mutex::new(info.clone()),
            out: Mutex::new(Output::default()),
            wake: Condvar::new(),
            writer: Mutex::new(writer),
            killer: Mutex::new(child.clone_killer()),
            master: Mutex::new(Some(pair.master)),
            tmux,
            pid: child.process_id(),
        });
        self.map.lock().unwrap().insert(id.clone(), session.clone());
        log::info!("terminal: {plugin} started {id} ({})", launch.argv[0]);

        let s = session.clone();
        let reading = thread::Builder::new()
            .name(format!("pty-read-{id}"))
            .spawn(move || read_loop(&s, reader))
            .map_err(io_err)?;
        let s = session.clone();
        thread::Builder::new()
            .name(format!("pty-send-{id}"))
            .spawn(move || send_loop(&s))
            .map_err(io_err)?;
        let s = session;
        thread::Builder::new()
            .name(format!("pty-wait-{id}"))
            .spawn(move || {
                let status = child.wait();
                // Остаток вывода — до события о выходе. Фоновый процесс может держать
                // PTY открытым — тогда не ждём его дольше секунды.
                let end = std::time::Instant::now() + Duration::from_secs(1);
                while !reading.is_finished() && std::time::Instant::now() < end {
                    thread::sleep(Duration::from_millis(10));
                }
                let exit = match status {
                    Ok(st) => ExitInfo {
                        code: st.exit_code(),
                        signal: st.signal().map(str::to_string),
                    },
                    Err(_) => ExitInfo {
                        code: 1,
                        signal: None,
                    },
                };
                let id = {
                    let mut info = s.info.lock().unwrap();
                    info.exit = Some(exit.clone());
                    info.id.clone()
                };
                {
                    let mut out = s.out.lock().unwrap();
                    out.eof = true;
                    flush(&mut out);
                    s.wake.notify_all();
                }
                log::info!("terminal: {id} exited ({})", exit.code);
                on_exit(&s.plugin, &id, &exit);
            })
            .map_err(io_err)?;
        Ok(info)
    }

    /// Подключить получателя: сначала последний вывод, потом новый. Прежний отключается.
    pub fn attach(&self, plugin: &str, id: &str, sink: Sink) -> Result<SessionInfo> {
        let s = self.get(plugin, id)?;
        let mut out = s.out.lock().unwrap();
        let backlog: Vec<u8> = out.ring.iter().copied().collect();
        out.pending.clear();
        out.unacked = backlog.len();
        let alive = backlog.is_empty() || sink(backlog);
        out.sink = alive.then_some(sink);
        if !alive {
            out.unacked = 0;
        }
        s.wake.notify_all();
        drop(out);
        Ok(s.info.lock().unwrap().clone())
    }

    pub fn detach(&self, plugin: &str, id: &str) -> Result<()> {
        let s = self.get(plugin, id)?;
        let mut out = s.out.lock().unwrap();
        out.sink = None;
        out.unacked = 0;
        s.wake.notify_all();
        Ok(())
    }

    /// Окно обработало `bytes` байт вывода.
    pub fn ack(&self, plugin: &str, id: &str, bytes: usize) -> Result<()> {
        let s = self.get(plugin, id)?;
        let mut out = s.out.lock().unwrap();
        out.unacked = out.unacked.saturating_sub(bytes);
        s.wake.notify_all();
        Ok(())
    }

    /// Команда `terminal_write` пишет вне потока команд; здесь — для тестов.
    #[cfg(test)]
    fn write(&self, plugin: &str, id: &str, data: &[u8]) -> Result<()> {
        self.get(plugin, id)?.input(data)
    }

    pub fn resize(&self, plugin: &str, id: &str, cols: u16, rows: u16) -> Result<()> {
        let s = self.get(plugin, id)?;
        let size = size(cols, rows)?;
        if let Some(m) = s.master.lock().unwrap().as_ref() {
            m.resize(size).map_err(io_err)?;
        }
        Ok(())
    }

    /// Закрыть сеанс: процессу — SIGHUP (как при закрытии окна терминала), сеанс забыть.
    /// Сеанс tmux завершается вместе с ним, а с `keep_tmux` — остаётся работать в фоне.
    pub fn close(&self, plugin: &str, id: &str, keep_tmux: bool) -> Result<()> {
        let s = self.get(plugin, id)?;
        self.map.lock().unwrap().remove(id);
        if let Some((server, name)) = &s.tmux
            && !keep_tmux
        {
            server.kill(name);
        }
        if !s.exited() {
            let _ = s.killer.lock().unwrap().kill();
        }
        s.master.lock().unwrap().take();
        let mut out = s.out.lock().unwrap();
        out.sink = None;
        out.eof = true;
        s.wake.notify_all();
        log::info!("terminal: {plugin} closed {id}");
        Ok(())
    }

    pub fn list(&self, plugin: &str) -> Vec<SessionInfo> {
        let mut list: Vec<SessionInfo> = self
            .map
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.plugin == plugin)
            .map(|s| s.info.lock().unwrap().clone())
            .collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }
}

fn flush(out: &mut Output) {
    if out.pending.is_empty() {
        return;
    }
    let chunk = std::mem::take(&mut out.pending);
    let len = chunk.len();
    match &out.sink {
        Some(sink) if sink(chunk) => out.unacked += len,
        Some(_) => {
            out.sink = None;
            out.unacked = 0;
        }
        None => {}
    }
}

fn read_loop(s: &Session, mut reader: Box<dyn Read + Send>) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut out = s.out.lock().unwrap();
        let data = &buf[..n];
        out.ring.extend(data);
        let over = out.ring.len().saturating_sub(RING_MAX);
        if over > 0 {
            out.ring.drain(..over);
            // Начало буфера — с новой строки, а не с середины escape-последовательности.
            if let Some(nl) = out.ring.iter().position(|&b| b == b'\n') {
                out.ring.drain(..=nl);
            }
        }
        if out.sink.is_some() {
            out.pending.extend_from_slice(data);
        }
        s.wake.notify_all();
        // Окно не успевает — не читаем дальше, программа подождёт на записи в PTY.
        while out.sink.is_some() && out.unacked >= HIGH_WATER && !out.eof {
            out = s.wake.wait(out).unwrap();
        }
    }
    let mut out = s.out.lock().unwrap();
    out.eof = true;
    s.wake.notify_all();
}

fn send_loop(s: &Session) {
    loop {
        let mut out = s.out.lock().unwrap();
        while out.pending.is_empty() && !out.eof {
            out = s.wake.wait(out).unwrap();
        }
        if out.eof && out.pending.is_empty() {
            return;
        }
        drop(out);
        // Поток вывода собирается в одну пачку.
        thread::sleep(COALESCE);
        let mut out = s.out.lock().unwrap();
        flush(&mut out);
    }
}

// ---------- состояние и команды ----------

pub struct TerminalState {
    profiles: Arc<Profiles>,
    sessions: Arc<Sessions>,
    tmux: Tmux,
    /// Занятость терминалов (опрос раз в секунду, `activity.rs`).
    activity: Arc<Mutex<Tracker>>,
    /// Запросы ssh через `SSH_ASKPASS`; не запустился — пароли спрашивает ssh в терминале.
    askpass: Option<Arc<Askpass>>,
}

impl TerminalState {
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let profiles = Arc::new(Profiles::load(dir.join("terminal.json")));
        let emitter = app.clone();
        let changed = app.clone();
        let store = profiles.clone();
        let askpass = Askpass::start(
            &dir,
            Box::new(crate::sync::secrets::Keyring::with_service(
                "nakama-ssh",
                &dir.display().to_string(),
            )),
            profiles.askpass(),
            Box::new(move |ask| {
                let _ = emitter.emit(ASKPASS_EVENT, ask);
            }),
            Box::new(move |r| {
                if let Err(e) = store.set_askpass(r) {
                    log::warn!("terminal: save askpass: {e}");
                }
                let _ = changed.emit(SSH_CHANGED_EVENT, ());
            }),
        )
        .map_err(|e| log::warn!("terminal: askpass disabled: {e}"))
        .ok();
        let sessions = Arc::new(Sessions::default());
        let tmux = Tmux::new(&dir);
        let activity = Arc::new(Mutex::new(Tracker::default()));
        watch_activity(
            app.clone(),
            sessions.clone(),
            tmux.clone(),
            activity.clone(),
        )
        .map_err(|e| format!("activity thread: {e}"))?;
        Ok(Self {
            profiles,
            sessions,
            tmux,
            activity,
            askpass,
        })
    }
}

/// Событие для фронтенда: терминал занят или освободился (`activity.rs`).
pub const ACTIVITY_EVENT: &str = "terminal://activity";

/// Раз в секунду: процессы переднего плана терминалов; панели tmux — раз в три секунды.
fn watch_activity<R: Runtime>(
    app: AppHandle<R>,
    sessions: Arc<Sessions>,
    tmux: Tmux,
    tracker: Arc<Mutex<Tracker>>,
) -> std::io::Result<()> {
    thread::Builder::new()
        .name("terminal-activity".into())
        .spawn(move || {
            let mut panes = HashMap::new();
            let mut tick = 0u64;
            loop {
                if tick.is_multiple_of(3) {
                    panes = tmux.pane_pids();
                }
                tick += 1;
                let now: Vec<_> = sessions
                    .roots(&panes)
                    .into_iter()
                    .filter_map(|r| activity::probe(r.pid).map(|fg| (r, fg)))
                    .collect();
                let events = tracker.lock().unwrap().step(now, activity::now_ms());
                for ev in events {
                    let _ = app.emit(ACTIVITY_EVENT, ev);
                }
                thread::sleep(Duration::from_secs(1));
            }
        })?;
    Ok(())
}

#[derive(Clone, Serialize)]
struct ExitEvent<'a> {
    plugin: &'a str,
    id: &'a str,
    exit: &'a ExitInfo,
}

#[tauri::command]
pub fn terminal_profiles(state: State<TerminalState>) -> ProfilesInfo {
    state.profiles.info()
}

#[tauri::command]
pub fn terminal_save_profile(state: State<TerminalState>, profile: Profile) -> Result<Profile> {
    state.profiles.put(profile)
}

#[tauri::command]
pub fn terminal_remove_profile(state: State<TerminalState>, id: String) -> Result<()> {
    state.profiles.remove(&id)
}

#[tauri::command]
pub fn terminal_set_default(state: State<TerminalState>, id: String) -> Result<()> {
    state.profiles.set_default(&id)
}

#[tauri::command]
pub fn terminal_approve(
    state: State<TerminalState>,
    id: String,
    fingerprint: String,
) -> Result<()> {
    state.profiles.approve(&id, &fingerprint)
}

/// Новый сеанс по профилю или — `tmux` — подключение к работающему сеансу tmux плагина
/// (после перезапуска приложения; ничего нового не запускает, одобрение не нужно).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn terminal_spawn(
    app: AppHandle,
    state: State<'_, TerminalState>,
    plugin: String,
    profile: Option<String>,
    cwd: Option<String>,
    tmux: Option<String>,
    ssh: Option<SshTarget>,
    ssh_tmux: Option<bool>,
    cols: u16,
    rows: u16,
) -> Result<SessionInfo> {
    let on_exit: OnExit = Arc::new(move |plugin, id, exit| {
        let _ = app.emit(EXIT_EVENT, ExitEvent { plugin, id, exit });
    });
    let server = state.tmux.clone();
    if let Some(name) = tmux {
        if !server.exists(&plugin, &name) {
            return Err(TerminalError::new(
                ErrorCode::NotFound,
                format!("no tmux session {name}"),
            ));
        }
        let launch = Launch {
            argv: server.attach(&name),
            cwd: home().unwrap_or_else(|| PathBuf::from("/")),
            env: BTreeMap::new(),
            tmux: Some((server, name)),
        };
        let profile = profile.unwrap_or_default();
        return state
            .sessions
            .spawn(&plugin, &profile, launch, cols, rows, on_exit);
    }
    let (id, mut launch, in_tmux) = match ssh {
        // SSH: argv собирает Rust из alias конфига или своего хоста, папка — домашняя.
        Some(target) => {
            let config = SshConfig::locate().ok_or_else(|| io_err("no home directory"))?;
            let (argv, label) = match &target {
                SshTarget::Config { alias } => {
                    if !config.hosts().iter().any(|h| &h.alias == alias) {
                        return Err(TerminalError::new(
                            ErrorCode::NotFound,
                            format!("{alias}: not in {}", config.path.display()),
                        ));
                    }
                    (config.argv(alias), alias.clone())
                }
                SshTarget::Saved { id } => {
                    let host = state.profiles.host(id)?;
                    (host.argv(Some(&config)), host.name)
                }
            };
            // «Запоминать пароль» — запросы ssh идут в диалог ядра и хранилище секретов.
            let env: BTreeMap<String, String> = state
                .askpass
                .as_ref()
                .and_then(|a| a.env_for(&plugin, &target.key(), &label))
                .unwrap_or_default()
                .into_iter()
                .collect();
            let launch = Launch {
                argv,
                cwd: home().unwrap_or_else(|| PathBuf::from("/")),
                env,
                tmux: None,
            };
            (String::new(), launch, ssh_tmux.unwrap_or(false))
        }
        None => {
            let p = state.profiles.launchable(profile.as_deref())?;
            let dir = resolve_cwd(&p, cwd.as_deref())?;
            (p.id.clone(), launch_of(&p, dir), p.tmux)
        }
    };
    // Токен askpass живёт, пока жив ssh: без tmux — до выхода процесса, в tmux — пока
    // работает приложение (ssh в сеансе tmux переживает клиента).
    let on_exit: OnExit = match (&state.askpass, in_tmux) {
        (Some(a), false) if launch.env.contains_key(crate::askpass::TOKEN_ENV) => {
            let a = a.clone();
            let env: Vec<(String, String)> = launch.env.clone().into_iter().collect();
            Arc::new(move |plugin, id, exit| {
                a.end(&env);
                on_exit(plugin, id, exit);
            })
        }
        _ => on_exit,
    };
    if in_tmux {
        if tmux::version().is_none() {
            return Err(TerminalError::new(
                ErrorCode::NotFound,
                "tmux 3.2 or newer is not installed",
            ));
        }
        server.prepare().map_err(io_err)?;
        let name = format!("{plugin}_{}", new_id('t'));
        launch.argv = server.new_session(&name, &launch.cwd, cols, rows, &launch.env, &launch.argv);
        launch.env.clear();
        launch.tmux = Some((server, name));
    }
    state
        .sessions
        .spawn(&plugin, &id, launch, cols, rows, on_exit)
}

/// Куда подключиться по SSH: alias из `~/.ssh/config` или свой хост.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SshTarget {
    Config { alias: String },
    Saved { id: String },
}

impl SshTarget {
    /// `config:<alias>` или `saved:<id>` — как ключ избранного в плагине.
    pub fn key(&self) -> String {
        match self {
            Self::Config { alias } => format!("config:{alias}"),
            Self::Saved { id } => format!("saved:{id}"),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHosts {
    config: Vec<ConfigHost>,
    saved: Vec<SavedHost>,
    /// Хосты с «Запоминать пароль» и с сохранёнными секретами (`config:…`, `saved:…`).
    remember: Vec<String>,
    stored: Vec<String>,
    /// Путь конфига (для подсказки) и есть ли `ssh`.
    config_path: String,
    ssh: bool,
}

/// SSH-хосты: из `~/.ssh/config` (читается при каждом вызове) и свои.
#[tauri::command]
pub async fn terminal_ssh_hosts(state: State<'_, TerminalState>) -> Result<SshHosts> {
    let saved = state.profiles.hosts();
    let r = state.profiles.askpass();
    let remember: Vec<String> = r.targets.iter().cloned().collect();
    let stored: Vec<String> = r
        .stored
        .iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, _)| k.clone())
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        let config = SshConfig::locate().ok_or_else(|| io_err("no home directory"))?;
        let ssh = std::process::Command::new("ssh")
            .arg("-V")
            .stdin(std::process::Stdio::null())
            .output()
            .is_ok_and(|o| o.status.success());
        Ok(SshHosts {
            config: config.hosts(),
            saved,
            remember,
            stored,
            config_path: config.path.display().to_string(),
            ssh,
        })
    })
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub fn terminal_save_host(state: State<TerminalState>, host: SavedHost) -> Result<SavedHost> {
    state.profiles.put_host(host)
}

#[tauri::command]
pub fn terminal_remove_host(state: State<TerminalState>, id: String) -> Result<()> {
    state.profiles.remove_host(&id)?;
    if let Some(a) = &state.askpass {
        a.forget(&format!("saved:{id}"));
    }
    Ok(())
}

/// Ключ для своего хоста — в системном диалоге (папка `~/.ssh`); `null` — отмена.
#[tauri::command]
pub async fn terminal_pick_identity(
    app: AppHandle,
    state: State<'_, TerminalState>,
    title: Option<String>,
) -> Result<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    if let Some(c) = SshConfig::locate() {
        dialog = dialog.set_directory(c.home.join(".ssh"));
    }
    let Some(picked) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(io_err)?;
    let path = path.display().to_string();
    state.profiles.pick_key(path.clone());
    Ok(Some(path))
}

/// Включить или выключить «Запоминать пароль» хоста; выключение удаляет сохранённые секреты.
#[tauri::command]
pub fn terminal_ssh_remember(
    state: State<TerminalState>,
    target: SshTarget,
    enabled: bool,
) -> Result<()> {
    let a = state
        .askpass
        .as_ref()
        .ok_or_else(|| io_err("askpass is not available"))?;
    a.set_remember(&target.key(), enabled).map_err(io_err)
}

/// Ответ из диалога ядра на запрос ssh (`null` — отмена).
#[tauri::command]
pub fn terminal_askpass_reply(
    state: State<TerminalState>,
    request: String,
    answer: Option<String>,
    remember: bool,
) {
    if let Some(a) = &state.askpass {
        a.reply(&request, answer, remember);
    }
}

/// Правый клик в терминале tmux: меню приложения (`true` — tmux своё меню не показывает)
/// или меню tmux. Настройка сеанса tmux `@nakama_app_menu`, её читает привязка в `tmux.conf`.
#[tauri::command]
pub async fn terminal_tmux_app_menu(
    state: State<'_, TerminalState>,
    plugin: String,
    id: String,
    enabled: bool,
) -> Result<()> {
    let session = state.sessions.get(&plugin, &id)?;
    let Some((server, name)) = session.tmux.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || server.set_app_menu(&name, enabled))
        .await
        .map_err(io_err)?;
    Ok(())
}

/// Программа в терминале tmux сама обрабатывает мышь (mc, htop): правый клик — ей.
#[tauri::command]
pub async fn terminal_tmux_mouse(
    state: State<'_, TerminalState>,
    plugin: String,
    id: String,
) -> Result<bool> {
    let session = state.sessions.get(&plugin, &id)?;
    let Some((server, name)) = session.tmux.clone() else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || server.mouse_captured(&name))
        .await
        .map_err(io_err)
}

/// Версия tmux, если он установлен и подходит (3.2+), иначе `null`.
#[tauri::command]
pub async fn terminal_tmux_version() -> Option<String> {
    tauri::async_runtime::spawn_blocking(tmux::version)
        .await
        .ok()
        .flatten()
}

/// Какие терминалы плагина сейчас заняты (после перезагрузки плагина; дальше — события).
#[tauri::command]
pub fn terminal_activity(state: State<TerminalState>, plugin: String) -> Vec<Activity> {
    state.activity.lock().unwrap().current(&plugin)
}

/// Сеансы tmux плагина на своём сервере — в том числе без вкладки (оставленные в фоне).
#[tauri::command]
pub async fn terminal_tmux_sessions(
    state: State<'_, TerminalState>,
    plugin: String,
) -> Result<Vec<TmuxSession>> {
    let server = state.tmux.clone();
    tauri::async_runtime::spawn_blocking(move || server.list(&plugin))
        .await
        .map_err(io_err)
}

/// Имя сеанса tmux плагина от пользователя (пустое — снять); видно в списке сеансов.
#[tauri::command]
pub async fn terminal_tmux_rename(
    state: State<'_, TerminalState>,
    plugin: String,
    name: String,
    title: String,
) -> Result<()> {
    let server = state.tmux.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !server.exists(&plugin, &name) {
            return Err(TerminalError::new(
                ErrorCode::NotFound,
                format!("no tmux session {name}"),
            ));
        }
        if !server.set_title(&name, &title) {
            return Err(io_err("tmux set-option failed"));
        }
        Ok(())
    })
    .await
    .map_err(io_err)?
}

/// Завершить сеанс tmux плагина, к которому не подключена вкладка.
#[tauri::command]
pub async fn terminal_tmux_kill(
    state: State<'_, TerminalState>,
    plugin: String,
    name: String,
) -> Result<()> {
    let server = state.tmux.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !server.exists(&plugin, &name) {
            return Err(TerminalError::new(
                ErrorCode::NotFound,
                format!("no tmux session {name}"),
            ));
        }
        server.kill(&name);
        Ok(())
    })
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub fn terminal_attach(
    state: State<TerminalState>,
    plugin: String,
    id: String,
    output: Channel<InvokeResponseBody>,
) -> Result<SessionInfo> {
    let sink: Sink = Box::new(move |bytes| output.send(InvokeResponseBody::Raw(bytes)).is_ok());
    state.sessions.attach(&plugin, &id, sink)
}

#[tauri::command]
pub fn terminal_detach(state: State<TerminalState>, plugin: String, id: String) -> Result<()> {
    state.sessions.detach(&plugin, &id)
}

#[tauri::command]
pub fn terminal_ack(
    state: State<TerminalState>,
    plugin: String,
    id: String,
    bytes: usize,
) -> Result<()> {
    state.sessions.ack(&plugin, &id, bytes)
}

#[tauri::command]
pub async fn terminal_write(
    state: State<'_, TerminalState>,
    plugin: String,
    id: String,
    data: String,
) -> Result<()> {
    // Запись может ждать, пока программа читает ввод, — не в потоке команд.
    let session = state.sessions.get(&plugin, &id)?;
    tauri::async_runtime::spawn_blocking(move || session.input(data.as_bytes()))
        .await
        .map_err(io_err)?
}

#[tauri::command]
pub fn terminal_resize(
    state: State<TerminalState>,
    plugin: String,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<()> {
    state.sessions.resize(&plugin, &id, cols, rows)
}

#[tauri::command]
pub fn terminal_close(
    state: State<TerminalState>,
    plugin: String,
    id: String,
    keep_tmux: Option<bool>,
) -> Result<()> {
    state
        .sessions
        .close(&plugin, &id, keep_tmux.unwrap_or(false))
}

#[tauri::command]
pub fn terminal_sessions(state: State<TerminalState>, plugin: String) -> Vec<SessionInfo> {
    state.sessions.list(&plugin)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    fn profiles() -> (tempfile::TempDir, Profiles) {
        let dir = tempfile::tempdir().unwrap();
        let p = Profiles::load(dir.path().join("terminal.json"));
        (dir, p)
    }

    fn draft(name: &str, command: &str) -> Profile {
        Profile {
            id: String::new(),
            name: name.into(),
            command: command.into(),
            args: vec![],
            cwd: String::new(),
            env: BTreeMap::new(),
            tmux: false,
            copy_on_select: false,
            context_menu: true,
        }
    }

    #[test]
    fn default_profile_is_login_shell_and_approved() {
        let (_d, p) = profiles();
        let info = p.info();
        assert_eq!(info.profiles.len(), 1);
        assert_eq!(info.profiles[0].profile.command, login_shell());
        assert!(info.profiles[0].approved);
        assert_eq!(info.default, info.profiles[0].profile.id);
        assert!(p.launchable(None).is_ok());
    }

    #[test]
    fn new_and_changed_profiles_need_approval() {
        let (dir, p) = profiles();
        let made = p.put(draft("Python", "python3")).unwrap();
        assert!(!made.id.is_empty());
        let err = p.launchable(Some(&made.id)).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotApproved);

        // Одобрение — только для показанной версии.
        assert_eq!(
            p.approve(&made.id, "stale").unwrap_err().code,
            ErrorCode::NotApproved
        );
        p.approve(&made.id, &made.fingerprint()).unwrap();
        assert!(p.launchable(Some(&made.id)).is_ok());

        // Переименование одобрение не снимает, смена команды — снимает.
        let mut renamed = made.clone();
        renamed.name = "Py".into();
        p.put(renamed.clone()).unwrap();
        assert!(p.launchable(Some(&made.id)).is_ok());
        let mut changed = renamed;
        changed.args = vec!["-q".into()];
        p.put(changed).unwrap();
        assert_eq!(
            p.launchable(Some(&made.id)).unwrap_err().code,
            ErrorCode::NotApproved
        );

        // Состояние переживает перезапуск; старые одобрения вычищены.
        let again = Profiles::load(dir.path().join("terminal.json"));
        let info = again.info();
        assert_eq!(info.profiles.len(), 2);
        assert_eq!(again.store.lock().unwrap().approved.len(), 1);
    }

    #[test]
    fn profile_validation() {
        let (_d, p) = profiles();
        let invalid = |f: &dyn Fn(&mut Profile)| {
            let mut x = draft("x", "sh");
            f(&mut x);
            p.put(x).unwrap_err().code
        };
        assert_eq!(invalid(&|x| x.name = "  ".into()), ErrorCode::Invalid);
        assert_eq!(invalid(&|x| x.command = "".into()), ErrorCode::Invalid);
        assert_eq!(invalid(&|x| x.cwd = "rel/dir".into()), ErrorCode::Invalid);
        assert_eq!(
            invalid(&|x| {
                x.env.insert("1BAD".into(), "v".into());
            }),
            ErrorCode::Invalid
        );
        assert_eq!(
            invalid(&|x| x.args = vec!["a\0b".into()]),
            ErrorCode::Invalid
        );
        assert_eq!(invalid(&|x| x.id = "missing".into()), ErrorCode::NotFound);
    }

    #[test]
    fn remove_keeps_one_profile_and_moves_default() {
        let (_d, p) = profiles();
        let first = p.info().default;
        let second = p.put(draft("b", "sh")).unwrap();
        p.set_default(&second.id).unwrap();
        p.remove(&second.id).unwrap();
        assert_eq!(p.info().default, first);
        assert_eq!(p.remove(&first).unwrap_err().code, ErrorCode::Invalid);
    }

    #[test]
    fn saved_hosts_persist() {
        let (dir, p) = profiles();
        let draft = SavedHost {
            id: String::new(),
            name: " Box ".into(),
            host: "example.org".into(),
            user: String::new(),
            port: Some(22),
            group: "Work".into(),
            identity_file: None,
        };
        let made = p.put_host(draft.clone()).unwrap();
        assert!(made.id.starts_with('h') && made.name == "Box");
        let mut bad = made.clone();
        bad.host = "-oX".into();
        assert_eq!(p.put_host(bad).unwrap_err().code, ErrorCode::Invalid);
        let again = Profiles::load(dir.path().join("terminal.json"));
        assert_eq!(again.hosts(), vec![made.clone()]);
        again.remove_host(&made.id).unwrap();
        assert!(again.hosts().is_empty());
        assert_eq!(
            again.remove_host(&made.id).unwrap_err().code,
            ErrorCode::NotFound
        );
    }

    #[test]
    fn cwd_rules() {
        let home = home().unwrap();
        let p = draft("x", "sh");
        assert_eq!(resolve_cwd(&p, None).unwrap(), home);
        assert_eq!(
            resolve_cwd(&p, Some("/")).unwrap_err().code,
            ErrorCode::Denied
        );
        assert_eq!(
            resolve_cwd(&p, Some(home.to_str().unwrap())).unwrap(),
            home.canonicalize().unwrap()
        );
        // Папку профиля одобрил пользователь — она может быть любой.
        let mut own = draft("x", "sh");
        own.cwd = "/".into();
        assert_eq!(resolve_cwd(&own, None).unwrap(), PathBuf::from("/"));
        own.cwd = "~".into();
        assert_eq!(resolve_cwd(&own, None).unwrap(), home);
    }

    /// Получатель для тестов: всё полученное — в канал.
    fn collector() -> (Sink, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        (Box::new(move |b| tx.lock().unwrap().send(b).is_ok()), rx)
    }

    fn read_until(rx: &mpsc::Receiver<Vec<u8>>, needle: &str, acc: &mut String) -> bool {
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if let Ok(b) = rx.recv_timeout(Duration::from_millis(50)) {
                acc.push_str(&String::from_utf8_lossy(&b));
            }
            if acc.contains(needle) {
                return true;
            }
        }
        false
    }

    fn sh(script: &str) -> Launch {
        Launch {
            argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
            cwd: std::env::temp_dir(),
            env: BTreeMap::from([("NAKAMA_T".into(), "value-42".into())]),
            tmux: None,
        }
    }

    fn exit_hook() -> (OnExit, mpsc::Receiver<ExitInfo>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        (
            Arc::new(move |_p: &str, _id: &str, e: &ExitInfo| {
                let _ = tx.lock().unwrap().send(e.clone());
            }),
            rx,
        )
    }

    #[test]
    fn session_runs_in_pty_with_env_and_input() {
        let sessions = Sessions::default();
        let (on_exit, exits) = exit_hook();
        let info = sessions
            .spawn(
                "terminal",
                "p",
                sh("echo tty=$(test -t 0 && echo yes) env=$NAKAMA_T term=$TERM; read x; echo got=$x; exit 3"),
                80,
                24,
                on_exit,
            )
            .unwrap();
        let (sink, rx) = collector();
        sessions.attach("terminal", &info.id, sink).unwrap();
        let mut acc = String::new();
        assert!(read_until(&rx, "term=xterm-256color", &mut acc), "{acc}");
        assert!(acc.contains("tty=yes env=value-42"), "{acc}");
        // Чужой плагин сеанс не видит.
        assert_eq!(
            sessions.write("other", &info.id, b"x").unwrap_err().code,
            ErrorCode::NotFound
        );
        sessions.write("terminal", &info.id, b"hello\r").unwrap();
        assert!(read_until(&rx, "got=hello", &mut acc), "{acc}");
        let exit = exits.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, 3);
        assert_eq!(sessions.list("terminal")[0].exit, Some(exit));
        sessions.close("terminal", &info.id, false).unwrap();
        assert!(sessions.list("terminal").is_empty());
    }

    #[test]
    fn reattach_replays_recent_output() {
        let sessions = Sessions::default();
        let (on_exit, _exits) = exit_hook();
        let info = sessions
            .spawn("terminal", "p", sh("echo first; sleep 30"), 80, 24, on_exit)
            .unwrap();
        // Без получателя вывод копится в буфере.
        let end = Instant::now() + Duration::from_secs(10);
        let s = sessions.get("terminal", &info.id).unwrap();
        while Instant::now() < end
            && !String::from_utf8_lossy(
                &s.out
                    .lock()
                    .unwrap()
                    .ring
                    .iter()
                    .copied()
                    .collect::<Vec<_>>(),
            )
            .contains("first")
        {
            thread::sleep(Duration::from_millis(20));
        }
        let (sink, rx) = collector();
        sessions.attach("terminal", &info.id, sink).unwrap();
        let mut acc = String::new();
        assert!(read_until(&rx, "first", &mut acc), "{acc}");
        sessions.resize("terminal", &info.id, 100, 30).unwrap();
        assert_eq!(
            sessions
                .resize("terminal", &info.id, 0, 30)
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        sessions.close("terminal", &info.id, false).unwrap();
    }

    #[test]
    fn unacked_output_pauses_reading() {
        let sessions = Sessions::default();
        let (on_exit, _exits) = exit_hook();
        let info = sessions
            .spawn("terminal", "p", sh("yes 0123456789abcdef"), 80, 24, on_exit)
            .unwrap();
        let (sink, rx) = collector();
        sessions.attach("terminal", &info.id, sink).unwrap();
        // Ничего не подтверждаем: отправка останавливается около HIGH_WATER.
        thread::sleep(Duration::from_millis(800));
        let mut got = 0usize;
        while let Ok(b) = rx.try_recv() {
            got += b.len();
        }
        assert!(got >= HIGH_WATER / 2, "got {got}");
        assert!(got < HIGH_WATER + 256 * 1024, "got {got}");
        // Подтвердили — поток продолжается.
        sessions.ack("terminal", &info.id, got).unwrap();
        let more = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!more.is_empty());
        sessions.close("terminal", &info.id, false).unwrap();
    }

    /// Сервер tmux теста — останавливается в конце, даже если тест упал.
    struct TmuxServer(tempfile::TempDir);
    impl Drop for TmuxServer {
        fn drop(&mut self) {
            let _ = std::process::Command::new("tmux")
                .args([
                    "-S",
                    &self.0.path().join("tmux.sock").display().to_string(),
                    "kill-server",
                ])
                .output();
        }
    }

    #[test]
    fn tmux_session_survives_client_and_reattaches() {
        if tmux::version().is_none() {
            eprintln!("tmux 3.2+ не установлен — тест пропущен");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let server = Tmux::new(dir.path());
        let guard = TmuxServer(dir);
        server.prepare().unwrap();
        let sessions = Sessions::default();
        let name = "terminal_t1".to_string();
        let launch = Launch {
            argv: server.new_session(
                &name,
                &std::env::temp_dir(),
                80,
                24,
                &BTreeMap::from([
                    ("NAKAMA_T".into(), "in tmux".into()),
                    ("PS1".into(), "> ".into()),
                ]),
                // Оболочка без настроек: приглашение — из PS1 профиля (через `sh -c` оно бы пропало).
                &["/bin/bash".into(), "--norc".into(), "--noprofile".into()],
            ),
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            tmux: Some((server.clone(), name.clone())),
        };
        let (on_exit, exits) = exit_hook();
        let first = sessions
            .spawn("terminal", "p", launch, 80, 24, on_exit.clone())
            .unwrap();
        assert_eq!(first.tmux.as_deref(), Some("terminal_t1"));
        let (sink, rx) = collector();
        sessions.attach("terminal", &first.id, sink).unwrap();
        let mut acc = String::new();
        // Не «> »: если клиент подключился после приглашения, tmux перерисует экран целиком,
        // а пробел в конце строки не выводит.
        assert!(read_until(&rx, ">", &mut acc), "{acc}");
        // Под нагрузкой (тесты параллельно) оболочка в tmux может ещё не читать ввод — повторить.
        let mut seen = false;
        for _ in 0..5 {
            sessions
                .write("terminal", &first.id, b"echo \"v=$NAKAMA_T t=$TERM\"\r")
                .unwrap();
            let end = Instant::now() + Duration::from_secs(2);
            while Instant::now() < end && !seen {
                if let Ok(b) = rx.recv_timeout(Duration::from_millis(50)) {
                    acc.push_str(&String::from_utf8_lossy(&b));
                }
                seen = acc.contains("v=in tmux t=tmux-256color");
            }
            if seen {
                break;
            }
        }
        assert!(seen, "{acc}");
        sessions
            .write("terminal", &first.id, b"echo mark-$((6*7))\r")
            .unwrap();
        assert!(read_until(&rx, "mark-42", &mut acc), "{acc}");

        // Вкладка «закрылась» с сохранением (как закрытие приложения): клиент ушёл, сеанс жив.
        sessions.close("terminal", &first.id, true).unwrap();
        exits.recv_timeout(Duration::from_secs(10)).unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end
            && server
                .list("terminal")
                .first()
                .is_some_and(|s| s.attached > 0)
        {
            thread::sleep(Duration::from_millis(50));
        }
        let list = server.list("terminal");
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].attached, 0);
        assert!(server.exists("terminal", &name));
        assert!(!server.exists("other", &name));
        assert!(server.list("other").is_empty());

        // Снова подключиться: экран сеанса tmux перерисовывается, оболочка та же.
        let launch = Launch {
            argv: server.attach(&name),
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            tmux: Some((server.clone(), name.clone())),
        };
        let second = sessions
            .spawn("terminal", "p", launch, 100, 30, on_exit)
            .unwrap();
        let (sink, rx) = collector();
        sessions.attach("terminal", &second.id, sink).unwrap();
        let mut acc = String::new();
        assert!(read_until(&rx, "mark-42", &mut acc), "{acc}");

        // Правый клик: конфиг загрузился (своя привязка), настройка сеанса и мышь программы.
        let keys = std::process::Command::new("tmux")
            .args([
                "-S",
                &guard.0.path().join("tmux.sock").display().to_string(),
            ])
            .args(["list-keys", "-T", "root"])
            .output()
            .unwrap();
        let keys = String::from_utf8_lossy(&keys.stdout);
        let keys = keys
            .lines()
            .find(|l| l.split_whitespace().nth(3) == Some("MouseDown3Pane"))
            .unwrap_or_default();
        assert!(
            keys.contains("@nakama_app_menu") && keys.contains("display-menu"),
            "{keys}"
        );
        assert!(server.set_app_menu(&name, true));
        assert!(!server.mouse_captured(&name));
        sessions
            .write("terminal", &second.id, b"printf '\\033[?1000h'; sleep 30\r")
            .unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end && !server.mouse_captured(&name) {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(server.mouse_captured(&name));

        // Обычное закрытие вкладки завершает и сеанс tmux.
        sessions.close("terminal", &second.id, false).unwrap();
        assert!(server.list("terminal").is_empty());
        drop(guard);
    }
}
