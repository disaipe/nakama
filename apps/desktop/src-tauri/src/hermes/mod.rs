//! Чат с Hermes: соединения ядра с gateway Hermes (`docs/plans/hermes-chat.md`).
//!
//! **Подключения** (`backend.rs`): этот компьютер, SSH-хост, адрес dashboard. Список хранит
//! ядро (`hermes.json`), не плагин: новое удалённое подключение пользователь одобряет в диалоге
//! ядра (отпечаток: куда и что запускается), пароль в системном хранилище секретов.
//!
//! **Программа.** Ядро запускает только `hermes gateway attach --json --recover` (argv
//! собирает Rust; профиль: `-p <имя>`), и только ту программу, которую одобрил пользователь:
//! одобрение: отпечаток пути к ней (`<app_data_dir>/hermes.json`), диалог рисует ядро
//! (`host.ts`). Путь по умолчанию: `hermes` из `PATH`, затем `~/.local/bin/hermes`.
//!
//! **Соединение** (`conn.rs`) держит ядро, а не окно: gateway принимает локальный тикет
//! только без заголовка Origin, который WebView ставит всегда, а у плагинов нет сети.
//! Тикет в окно и журнал не попадает. Соединение одно на пару (плагин, профиль) и переживает
//! перезагрузку окна; выключение плагина его закрывает. Методы и параметры только из
//! списка (`policy.rs`). Текст сообщений в журнал не пишется: только методы и коды.

pub mod attach;
pub mod backend;
pub mod conn;
pub mod media;
pub mod policy;

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::files::write_atomic;
use crate::sync::secrets::Secrets;
use backend::{Backend, ConnectionSpec, LOCAL, LocalBackend, SshBackend, Target, UrlBackend};
use conn::{Attach, Conn, Endpoint, Meta, Status, Timing};

/// Сколько ждать `hermes gateway attach` (он сам ждёт запуска gateway до 60 с).
const ATTACH_TIMEOUT: Duration = Duration::from_secs(75);
/// Срок запроса плагина по умолчанию и наибольший (`/compress` большой сессии: вызов модели
/// на минуты; дольше: плагин повторяет запрос с тем же `request_id`, gateway вернёт итог).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT_MAX: Duration = Duration::from_secs(600);
/// Папки сессии и проектов для просмотра файла агента (`session.info`, `projects.list`).
const FOLDERS_TIMEOUT: Duration = Duration::from_secs(15);

// ---------- ошибки ----------

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Нет программы `hermes`, соединения или запроса агента.
    NotFound,
    /// Программа не одобрена пользователем (ядро спросит и повторит).
    NotApproved,
    /// Метод или операция недоступны плагинам.
    Denied,
    /// Неверные параметры.
    Invalid,
    /// Ошибка gateway (`gateway`: его ответ: `code`, `message`, `data.reason`).
    Gateway,
    /// Подключению «адрес» нужен вход (нет пароля, он не подошёл или сессия истекла).
    SignIn,
    /// Нет ответа в срок: исход неизвестен.
    Timeout,
    /// Соединение потеряно или закрыто: исход неизвестен.
    Disconnected,
    Io,
}

#[derive(Debug, Clone, Serialize)]
pub struct HermesError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gateway: Option<Value>,
}

impl HermesError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            gateway: None,
        }
    }
}

impl std::fmt::Display for HermesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Result<T> = std::result::Result<T, HermesError>;

// ---------- программа и одобрение ----------

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    /// Путь или имя программы от пользователя; пусто: найти самому.
    #[serde(default)]
    program: String,
    /// Отпечатки одобренных путей.
    #[serde(default)]
    approved: BTreeSet<String>,
    /// Удалённые подключения (этот компьютер всегда, в списке не хранится).
    #[serde(default)]
    connections: Vec<ConnectionSpec>,
    /// Отпечатки одобренных подключений (`ConnectionSpec::fingerprint`).
    #[serde(default)]
    approved_connections: BTreeSet<String>,
}

/// Подключение для плагина: описание, одобрено ли, есть ли вход (у «адреса»).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    #[serde(flatten)]
    pub spec: ConnectionSpec,
    pub approved: bool,
    pub fingerprint: String,
    /// У «адреса»: сохранён пароль или есть сессия; у остальных `true`.
    pub signed_in: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramInfo {
    /// Заданное пользователем (пусто: по умолчанию).
    pub program: String,
    /// Найденный путь; `None`: программы нет.
    pub path: Option<String>,
    pub approved: bool,
    pub fingerprint: Option<String>,
}

pub struct Program {
    store: Mutex<Store>,
    file: PathBuf,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Путь к программе: заданный (абсолютный, `~/…` или имя из `PATH`) или `hermes` из `PATH`,
/// затем `~/.local/bin/hermes` (приложение из меню рабочего стола может не видеть его в `PATH`).
fn resolve(program: &str, path_var: Option<&str>, home: Option<&Path>) -> Option<PathBuf> {
    let name = if program.trim().is_empty() {
        "hermes"
    } else {
        program.trim()
    };
    if let Some(rest) = name.strip_prefix("~/") {
        return home.map(|h| h.join(rest)).filter(|p| executable(p));
    }
    if name.contains('/') {
        let p = PathBuf::from(name);
        return (p.is_absolute() && executable(&p)).then_some(p);
    }
    let found = path_var
        .into_iter()
        .flat_map(|v| v.split(':'))
        .filter(|d| d.starts_with('/'))
        .map(|d| Path::new(d).join(name))
        .find(|p| executable(p));
    found.or_else(|| {
        program
            .trim()
            .is_empty()
            .then(|| home.map(|h| h.join(".local/bin/hermes")))
            .flatten()
            .filter(|p| executable(p))
    })
}

fn fingerprint(path: &Path) -> String {
    sync_proto::content_hash(path.to_string_lossy().as_bytes())
}

impl Program {
    pub fn load(file: PathBuf) -> Self {
        let store = fs::read_to_string(&file)
            .ok()
            .and_then(|t| {
                serde_json::from_str(&t)
                    .map_err(|e| log::warn!("{}: {e}", file.display()))
                    .ok()
            })
            .unwrap_or_default();
        Self {
            store: Mutex::new(store),
            file,
        }
    }

    fn save(&self, store: &Store) -> Result<()> {
        let text = serde_json::to_string_pretty(store).expect("hermes store serialize");
        write_atomic(&self.file, text.as_bytes())
            .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))
    }

    fn resolved(&self, store: &Store) -> Option<PathBuf> {
        resolve(
            &store.program,
            std::env::var("PATH").ok().as_deref(),
            home().as_deref(),
        )
    }

    pub fn info(&self) -> ProgramInfo {
        let store = self.store.lock().unwrap();
        let path = self.resolved(&store);
        let fingerprint = path.as_deref().map(fingerprint);
        ProgramInfo {
            program: store.program.clone(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
            approved: fingerprint
                .as_ref()
                .is_some_and(|f| store.approved.contains(f)),
            fingerprint,
        }
    }

    pub fn set(&self, program: String) -> Result<ProgramInfo> {
        if program.len() > 4096 || program.chars().any(char::is_control) {
            return Err(HermesError::new(ErrorCode::Invalid, "bad program path"));
        }
        {
            let mut store = self.store.lock().unwrap();
            store.program = program.trim().to_string();
            self.save(&store)?;
        }
        Ok(self.info())
    }

    /// Одобрить именно тот путь, который видел пользователь.
    pub fn approve(&self, fp: &str) -> Result<()> {
        let mut store = self.store.lock().unwrap();
        let current = self.resolved(&store).as_deref().map(fingerprint);
        if current.as_deref() != Some(fp) {
            return Err(HermesError::new(
                ErrorCode::NotApproved,
                "the program changed since it was shown",
            ));
        }
        store.approved.insert(fp.to_string());
        self.save(&store)
    }

    /// Одобренный путь для запуска.
    fn launchable(&self) -> Result<PathBuf> {
        let store = self.store.lock().unwrap();
        let path = self.resolved(&store).ok_or_else(|| {
            HermesError::new(
                ErrorCode::NotFound,
                "Hermes is not installed (no hermes program)",
            )
        })?;
        if !store.approved.contains(&fingerprint(&path)) {
            return Err(HermesError::new(
                ErrorCode::NotApproved,
                "the hermes program is not approved",
            ));
        }
        Ok(path)
    }

    /// Описание подключения по id (`local` есть всегда).
    fn connection(&self, id: &str) -> Result<ConnectionSpec> {
        if id == LOCAL {
            return Ok(ConnectionSpec::local());
        }
        self.store
            .lock()
            .unwrap()
            .connections
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or_else(|| HermesError::new(ErrorCode::NotFound, "no such Hermes connection"))
    }

    fn connections(&self) -> (Vec<ConnectionSpec>, BTreeSet<String>) {
        let store = self.store.lock().unwrap();
        let mut list = vec![ConnectionSpec::local()];
        list.extend(store.connections.iter().cloned());
        (list, store.approved_connections.clone())
    }

    /// Новое (пустой id) или изменённое подключение. Изменилось, куда ходит ядро, значит, нужно
    /// новое одобрение (отпечаток другой).
    fn save_connection(
        &self,
        mut spec: ConnectionSpec,
        hosts: &[String],
    ) -> Result<ConnectionSpec> {
        spec.validate(hosts)?;
        let mut store = self.store.lock().unwrap();
        if spec.id.is_empty() {
            spec.id = new_connection_id();
            store.connections.push(spec.clone());
        } else {
            let slot = store
                .connections
                .iter_mut()
                .find(|c| c.id == spec.id)
                .ok_or_else(|| {
                    HermesError::new(ErrorCode::NotFound, "no such Hermes connection")
                })?;
            if std::mem::discriminant(&slot.target) != std::mem::discriminant(&spec.target) {
                return Err(HermesError::new(
                    ErrorCode::Invalid,
                    "the connection kind cannot change",
                ));
            }
            *slot = spec.clone();
        }
        self.save(&store)?;
        Ok(spec)
    }

    fn remove_connection(&self, id: &str) -> Result<()> {
        if id == LOCAL {
            return Err(HermesError::new(
                ErrorCode::Invalid,
                "the local connection cannot be removed",
            ));
        }
        let mut store = self.store.lock().unwrap();
        let before = store.connections.len();
        store.connections.retain(|c| c.id != id);
        if store.connections.len() == before {
            return Err(HermesError::new(
                ErrorCode::NotFound,
                "no such Hermes connection",
            ));
        }
        self.save(&store)
    }

    /// Одобрить именно то подключение, которое видел пользователь.
    fn approve_connection(&self, id: &str, fp: &str) -> Result<()> {
        let spec = self.connection(id)?;
        if spec.fingerprint() != fp {
            return Err(HermesError::new(
                ErrorCode::NotApproved,
                "the connection changed since it was shown",
            ));
        }
        let mut store = self.store.lock().unwrap();
        store.approved_connections.insert(fp.to_string());
        self.save(&store)
    }

    fn connection_approved(&self, spec: &ConnectionSpec) -> bool {
        !spec.remote()
            || self
                .store
                .lock()
                .unwrap()
                .approved_connections
                .contains(&spec.fingerprint())
    }
}

fn new_connection_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("c{ms:x}{:x}", SEQ.fetch_add(1, Ordering::Relaxed))
}

/// Id подключения от плагина: `local` или выданный Rust.
fn valid_connection(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Имя профиля Hermes: как у `hermes -p`.
fn valid_profile(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(['-', '.'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[derive(Deserialize)]
struct AttachReply {
    state: String,
    url: Option<String>,
    protocols: Option<Vec<String>>,
    reason_code: Option<String>,
    detail: Option<String>,
}

/// Разобрать вывод `hermes gateway attach --json`.
fn parse_attach(stdout: &[u8]) -> Result<Endpoint> {
    let reply: AttachReply = serde_json::from_slice(stdout).map_err(|_| {
        HermesError::new(ErrorCode::Gateway, "hermes gateway attach gave no answer")
    })?;
    match (reply.state.as_str(), reply.url, reply.protocols) {
        ("ready", Some(url), Some(protocols)) if !protocols.is_empty() => {
            Ok(Endpoint::local(url, protocols))
        }
        (state, ..) => {
            // Причина и первая строка подсказки (без путей вывода целиком).
            let detail = reply
                .detail
                .as_deref()
                .and_then(|d| d.lines().next())
                .map(|d| format!(": {}", d.chars().take(300).collect::<String>()))
                .unwrap_or_default();
            Err(HermesError::new(
                ErrorCode::Gateway,
                format!(
                    "gateway {state}: {}{detail}",
                    reply.reason_code.as_deref().unwrap_or("not ready")
                ),
            ))
        }
    }
}

/// Настоящий `attach`: запустить одобренную программу и прочитать адрес с тикетом.
fn system_attach(program: Arc<Program>) -> Attach {
    Arc::new(move |profile: Option<&str>| {
        let path = program.launchable()?;
        let mut cmd = Command::new(&path);
        if let Some(p) = profile {
            cmd.args(["-p", p]);
        }
        cmd.args([
            "gateway",
            "attach",
            "--json",
            "--recover",
            "--timeout",
            "60",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
        let mut child = cmd
            .spawn()
            .map_err(|e| HermesError::new(ErrorCode::NotFound, format!("run hermes: {e}")))?;
        let mut stdout = child.stdout.take().expect("piped stdout");
        let reader = std::thread::spawn(move || {
            let mut out = Vec::new();
            let _ = stdout.read_to_end(&mut out);
            out
        });
        let deadline = Instant::now() + ATTACH_TIMEOUT;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(HermesError::new(
                        ErrorCode::Timeout,
                        "hermes gateway attach did not finish",
                    ));
                }
            }
        }
        let out = reader.join().unwrap_or_default();
        parse_attach(&out)
    })
}

// ---------- состояние и команды ----------

/// Соединение: плагин, подключение, профиль.
type Key = (String, String, Option<String>);

/// Работающее подключение и описание, по которому оно создано.
type Running = (ConnectionSpec, Arc<dyn Backend>);

pub struct HermesState {
    program: Arc<Program>,
    /// `attach` этого компьютера (в тестах тестовый gateway).
    attach: Attach,
    secrets: Arc<dyn Secrets>,
    timing: Timing,
    conns: Mutex<HashMap<Key, Arc<Conn>>>,
    /// Работающие подключения (туннели SSH, вход в dashboard) по id подключения.
    backends: Mutex<HashMap<String, Running>>,
    /// Файлы, выбранные пользователем для вложений, по плагинам (`attach.rs`).
    picked: Mutex<HashMap<String, BTreeSet<String>>>,
}

impl HermesState {
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let program = Arc::new(Program::load(dir.join("hermes.json")));
        // Имя записи включает папку данных: у e2e (`XDG_DATA_HOME`): свои пароли.
        let secrets = Arc::new(crate::sync::secrets::Keyring::with_service(
            "nakama-hermes",
            &dir.display().to_string(),
        ));
        Ok(Self::new(
            program.clone(),
            system_attach(program),
            secrets,
            Timing::default(),
        ))
    }

    fn new(
        program: Arc<Program>,
        attach: Attach,
        secrets: Arc<dyn Secrets>,
        timing: Timing,
    ) -> Self {
        Self {
            program,
            attach,
            secrets,
            timing,
            conns: Mutex::new(HashMap::new()),
            backends: Mutex::new(HashMap::new()),
            picked: Mutex::new(HashMap::new()),
        }
    }

    /// Подключение по id: работающее (то же описание) или новое.
    fn backend(&self, connection: &str) -> Result<(ConnectionSpec, Arc<dyn Backend>)> {
        let spec = self.program.connection(connection)?;
        let mut backends = self.backends.lock().unwrap();
        if let Some((s, b)) = backends.get(connection)
            && *s == spec
        {
            return Ok((spec, b.clone()));
        }
        let backend: Arc<dyn Backend> = match &spec.target {
            Target::Local => Arc::new(LocalBackend(self.attach.clone())),
            Target::Ssh { host, program } => {
                Arc::new(SshBackend::new(host.clone(), program.clone()))
            }
            Target::Url { url, username } => Arc::new(UrlBackend::new(
                spec.id.clone(),
                url.clone(),
                username.clone(),
                self.secrets.clone(),
            )),
        };
        if let Some((_, old)) =
            backends.insert(connection.to_string(), (spec.clone(), backend.clone()))
        {
            old.stop();
        }
        Ok((spec, backend))
    }

    /// У «адреса»: сохранён пароль (вход по нему ядро сделает само), у остальных всегда.
    fn signed_in(&self, spec: &ConnectionSpec) -> bool {
        !matches!(spec.target, Target::Url { .. })
            || self
                .secrets
                .get(&backend::secret_name(&spec.id))
                .is_ok_and(|p| p.is_some())
    }

    pub fn connections(&self) -> Vec<ConnectionInfo> {
        let (list, approved) = self.program.connections();
        list.into_iter()
            .map(|spec| ConnectionInfo {
                approved: !spec.remote() || approved.contains(&spec.fingerprint()),
                fingerprint: spec.fingerprint(),
                signed_in: self.signed_in(&spec),
                spec,
            })
            .collect()
    }

    /// Закрыть соединения подключения (изменили или удалили его) и остановить туннель.
    fn drop_connection(&self, connection: &str) {
        self.conns.lock().unwrap().retain(|(_, c, _), conn| {
            let hit = c == connection;
            if hit {
                conn.stop();
            }
            !hit
        });
        if let Some((_, b)) = self.backends.lock().unwrap().remove(connection) {
            b.stop();
        }
    }

    pub fn save_connection(&self, spec: ConnectionSpec) -> Result<ConnectionInfo> {
        let hosts: Vec<String> = crate::ssh::SshConfig::locate()
            .map(|c| c.hosts().into_iter().map(|h| h.alias).collect())
            .unwrap_or_default();
        let before = (!spec.id.is_empty())
            .then(|| self.program.connection(&spec.id).ok())
            .flatten();
        let saved = self.program.save_connection(spec, &hosts)?;
        if before.is_some_and(|b| b != saved) {
            self.drop_connection(&saved.id);
        }
        Ok(self
            .connections()
            .into_iter()
            .find(|c| c.spec.id == saved.id)
            .expect("saved connection"))
    }

    pub fn remove_connection(&self, id: &str) -> Result<()> {
        self.program.remove_connection(id)?;
        self.drop_connection(id);
        let _ = self.secrets.delete(&backend::secret_name(id));
        Ok(())
    }

    /// Вход в подключение «адрес» паролем из диалога ядра.
    pub fn sign_in(&self, connection: &str, password: &str) -> Result<()> {
        let (spec, _) = self.backend(connection)?;
        let Target::Url { url, username } = &spec.target else {
            return Err(HermesError::new(
                ErrorCode::Invalid,
                "this connection has no sign-in",
            ));
        };
        let fresh = UrlBackend::new(
            spec.id.clone(),
            url.clone(),
            username.clone(),
            self.secrets.clone(),
        );
        fresh.sign_in(password)?;
        // Соединения, остановленные без входа, начнут заново.
        self.conns
            .lock()
            .unwrap()
            .retain(|(_, c, _), conn| c != connection || !conn.finished());
        self.backends
            .lock()
            .unwrap()
            .insert(connection.to_string(), (spec, Arc::new(fresh)));
        Ok(())
    }

    pub fn sign_out(&self, connection: &str) -> Result<()> {
        self.secrets
            .delete(&backend::secret_name(connection))
            .map_err(|e| HermesError::new(ErrorCode::Io, e))?;
        self.drop_connection(connection);
        Ok(())
    }

    /// Соединение плагина с профилем подключения: работающее или новое. Сразу, без ожидания.
    pub fn connect(
        &self,
        plugin: &str,
        connection: &str,
        profile: Option<String>,
        sink: conn::Sink,
    ) -> Result<Status> {
        if let Some(p) = &profile
            && !valid_profile(p)
        {
            return Err(HermesError::new(ErrorCode::Invalid, "bad profile name"));
        }
        if !valid_connection(connection) {
            return Err(HermesError::new(ErrorCode::Invalid, "bad connection id"));
        }
        // Одобрение и вход до потока: диалог ядра спросит и повторит.
        let spec = self.program.connection(connection)?;
        match &spec.target {
            Target::Local => {
                self.program.launchable()?;
            }
            _ if !self.program.connection_approved(&spec) => {
                return Err(HermesError::new(
                    ErrorCode::NotApproved,
                    "the Hermes connection is not approved",
                ));
            }
            Target::Url { .. } if !self.signed_in(&spec) => {
                return Err(HermesError::new(ErrorCode::SignIn, "sign in to Hermes"));
            }
            _ => {}
        }
        let key = (plugin.to_string(), connection.to_string(), profile.clone());
        let mut conns = self.conns.lock().unwrap();
        let conn = match conns.get(&key) {
            Some(c) if !c.finished() => c.clone(),
            _ => {
                let label = format!(
                    "{plugin}/{connection}/{}",
                    profile.as_deref().unwrap_or("default")
                );
                let (spec, backend) = self.backend(connection)?;
                let attach: Attach = Arc::new(move |p: Option<&str>| backend.attach(p));
                let meta = Meta {
                    connection: connection.to_string(),
                    remote: spec.remote(),
                };
                let c = Conn::start(label, profile, attach, self.timing.clone(), meta)
                    .map_err(|e| HermesError::new(ErrorCode::Io, format!("thread: {e}")))?;
                conns.insert(key, c.clone());
                c
            }
        };
        drop(conns);
        conn.set_sink(sink);
        Ok(conn.status())
    }

    fn get(&self, plugin: &str, connection: &str, profile: Option<String>) -> Result<Arc<Conn>> {
        self.conns
            .lock()
            .unwrap()
            .get(&(plugin.to_string(), connection.to_string(), profile))
            .cloned()
            .ok_or_else(|| HermesError::new(ErrorCode::NotFound, "not connected to Hermes"))
    }

    pub fn status(
        &self,
        plugin: &str,
        connection: &str,
        profile: Option<String>,
    ) -> Option<Status> {
        self.get(plugin, connection, profile)
            .ok()
            .map(|c| c.status())
    }

    pub fn request(
        &self,
        plugin: &str,
        connection: &str,
        profile: Option<String>,
        method: &str,
        params: Value,
        timeout: Option<u64>,
    ) -> Result<Value> {
        let timeout = timeout
            .map(Duration::from_millis)
            .unwrap_or(REQUEST_TIMEOUT)
            .min(REQUEST_TIMEOUT_MAX);
        let conn = self.get(plugin, connection, profile)?;
        let remote = conn.status().remote;
        let params = {
            let picked = self.picked.lock().unwrap();
            let none = BTreeSet::new();
            attach::resolve(method, params, picked.get(plugin).unwrap_or(&none), remote)?
        };
        conn.request(method, params, timeout)
    }

    /// Запомнить файлы, выбранные пользователем в диалоге ядра, для вложений плагина.
    pub fn pick(&self, plugin: &str, paths: &[String]) {
        self.picked
            .lock()
            .unwrap()
            .entry(plugin.to_string())
            .or_default()
            .extend(paths.iter().cloned());
    }

    pub fn respond(
        &self,
        plugin: &str,
        connection: &str,
        profile: Option<String>,
        id: Value,
        body: Value,
    ) -> Result<()> {
        self.get(plugin, connection, profile)?.respond(id, body)
    }

    /// Закрыть соединение профиля подключения или, без `which`, все соединения плагина.
    /// Подключения, которыми больше никто не пользуется, останавливаются (туннели SSH).
    pub fn disconnect(&self, plugin: &str, which: Option<(String, Option<String>)>) {
        let mut conns = self.conns.lock().unwrap();
        conns.retain(|(p, c, prof), conn| {
            let hit = p == plugin && which.as_ref().is_none_or(|(wc, wp)| wc == c && wp == prof);
            if hit {
                conn.stop();
            }
            !hit
        });
        let used: BTreeSet<String> = conns.keys().map(|(_, c, _)| c.clone()).collect();
        drop(conns);
        self.backends.lock().unwrap().retain(|id, (_, b)| {
            let keep = used.contains(id) || id == LOCAL;
            if !keep {
                b.stop();
            }
            keep
        });
    }

    /// Папки, где лежат файлы агента, берутся со слов gateway, а не плагина: `cwd` сессии
    /// (`session.info`, нужна живая сессия) и папки проектов (`projects.list`).
    fn session_folders(
        &self,
        conn: &Conn,
        session: Option<&str>,
    ) -> Result<(Option<String>, Vec<String>)> {
        let cwd = match session {
            Some(id) => conn
                .request(
                    "session.info",
                    serde_json::json!({ "session_id": id }),
                    FOLDERS_TIMEOUT,
                )?
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|c| c.starts_with('/'))
                .map(String::from),
            None => None,
        };
        let mut roots: Vec<String> = cwd.iter().cloned().collect();
        // Без проектов (старый Hermes): только папка сессии.
        if let Ok(v) = conn.request("projects.list", serde_json::json!({}), FOLDERS_TIMEOUT) {
            for p in v["projects"].as_array().into_iter().flatten() {
                if p["archived"] == true {
                    continue;
                }
                let folders = p["folders"].as_array().into_iter().flatten();
                roots.extend(
                    folders
                        .filter_map(|f| f["path"].as_str())
                        .chain(p["primary_path"].as_str())
                        .filter(|x| x.starts_with('/'))
                        .map(String::from),
                );
            }
        }
        Ok((cwd, roots))
    }

    /// Файл из ответа агента: абсолютный путь (`media::resolve_path`: от папки сессии и дома),
    /// папки, где его можно показать, и подключение хоста (`None`: этот компьютер).
    #[allow(clippy::type_complexity)]
    fn agent_file(
        &self,
        plugin: &str,
        connection: &str,
        profile: Option<String>,
        session: Option<&str>,
        path: &str,
    ) -> Result<(String, Vec<String>, Option<Arc<dyn Backend>>)> {
        let conn = self.get(plugin, connection, profile.clone())?;
        let (cwd, roots) = self.session_folders(&conn, session)?;
        let remote = connection != LOCAL && self.program.connection(connection)?.remote();
        let backend = if remote {
            Some(self.remote_backend(connection)?)
        } else {
            None
        };
        let tilde = path.trim() == "~" || path.trim().starts_with("~/");
        let home = match &backend {
            _ if !tilde => None,
            Some(b) => b.default_cwd(profile.as_deref())?,
            None => std::env::var("HOME").ok(),
        };
        let full = media::resolve_path(path, cwd.as_deref(), home.as_deref())?;
        Ok((full, roots, backend))
    }

    /// Удалённое подключение для работы с файлами хоста (через его HTTP-сервер).
    fn remote_backend(&self, connection: &str) -> Result<Arc<dyn Backend>> {
        let (spec, backend) = self.backend(connection)?;
        if !spec.remote() {
            return Err(HermesError::new(
                ErrorCode::Invalid,
                "this connection uses files of this computer",
            ));
        }
        if !self.program.connection_approved(&spec) {
            return Err(HermesError::new(
                ErrorCode::NotApproved,
                "the Hermes connection is not approved",
            ));
        }
        Ok(backend)
    }
}

#[tauri::command]
pub fn hermes_program(state: State<HermesState>) -> ProgramInfo {
    state.program.info()
}

#[tauri::command]
pub fn hermes_set_program(state: State<HermesState>, program: String) -> Result<ProgramInfo> {
    state.program.set(program)
}

#[tauri::command]
pub fn hermes_approve(state: State<HermesState>, fingerprint: String) -> Result<()> {
    state.program.approve(&fingerprint)
}

#[tauri::command]
pub async fn hermes_connections(app: AppHandle) -> Result<Vec<ConnectionInfo>> {
    // Пароли читает хранилище секретов (D-Bus), не в потоке команд.
    tauri::async_runtime::spawn_blocking(move || app.state::<HermesState>().connections())
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))
}

#[tauri::command]
pub async fn hermes_save_connection(
    app: AppHandle,
    connection: ConnectionSpec,
) -> Result<ConnectionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<HermesState>().save_connection(connection)
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub async fn hermes_remove_connection(app: AppHandle, id: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || app.state::<HermesState>().remove_connection(&id))
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub fn hermes_approve_connection(
    state: State<HermesState>,
    id: String,
    fingerprint: String,
) -> Result<()> {
    state.program.approve_connection(&id, &fingerprint)
}

/// Пароль из диалога ядра (плагин его не видит): вход и сохранение в хранилище секретов.
#[tauri::command]
pub async fn hermes_sign_in(app: AppHandle, connection: String, password: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<HermesState>().sign_in(&connection, &password)
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub async fn hermes_sign_out(app: AppHandle, connection: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || app.state::<HermesState>().sign_out(&connection))
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Хосты `~/.ssh/config` для подключения по SSH (читается при каждом вызове).
#[tauri::command]
pub async fn hermes_ssh_hosts() -> Result<Vec<crate::ssh::ConfigHost>> {
    tauri::async_runtime::spawn_blocking(|| {
        crate::ssh::SshConfig::locate()
            .map(|c| c.hosts())
            .unwrap_or_default()
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))
}

/// Подключиться (или подключить окно к работающему соединению): сообщения в `events`
/// (`{kind: "status" | "event" | "request", …}`).
#[tauri::command]
pub async fn hermes_connect(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    events: Channel<Value>,
) -> Result<Status> {
    // Описание подключения и пароль из хранилища секретов (D-Bus): не в потоке команд.
    tauri::async_runtime::spawn_blocking(move || {
        let sink: conn::Sink = Box::new(move |message| events.send(message).is_ok());
        app.state::<HermesState>().connect(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            sink,
        )
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub fn hermes_status(
    state: State<HermesState>,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
) -> Option<Status> {
    state.status(&plugin, connection.as_deref().unwrap_or(LOCAL), profile)
}

#[tauri::command]
pub async fn hermes_request(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value> {
    // Ожидание ответа не должно держать поток команд.
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<HermesState>().request(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            &method,
            params.unwrap_or(Value::Null),
            timeout_ms,
        )
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

#[tauri::command]
pub async fn hermes_respond(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    id: Value,
    body: Value,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<HermesState>().respond(
            &plugin,
            connection.as_deref().unwrap_or(LOCAL),
            profile,
            id,
            body,
        )
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Файлы для вложения в системном диалоге; пусто: отмена. Выбранные ядро запоминает:
/// только их плагин может вложить по пути (`attach.rs`).
#[tauri::command]
pub async fn hermes_pick_files(
    app: AppHandle,
    plugin: String,
    title: Option<String>,
) -> Result<Vec<String>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_files())
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?;
    let paths: Vec<String> = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .map(|p| p.display().to_string())
        .collect();
    app.state::<HermesState>().pick(&plugin, &paths);
    Ok(paths)
}

/// Папка (проекта, новой сессии) в системном диалоге; `None`: отмена.
#[tauri::command]
pub async fn hermes_pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?;
    Ok(picked
        .and_then(|p| p.into_path().ok())
        .map(|p| p.display().to_string()))
}

/// Файлы, скопированные в буфер обмена (файловый менеджер кладёт туда список путей): только
/// обычные файлы. Скопировал их пользователь, ядро запоминает их как выбранные для вложения.
#[tauri::command]
pub async fn hermes_clipboard_files(app: AppHandle, plugin: String) -> Result<Vec<String>> {
    let paths = tauri::async_runtime::spawn_blocking(crate::clipboard::file_list)
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?;
    let paths: Vec<String> = paths
        .into_iter()
        .filter(|p| p.is_file())
        .map(|p| p.display().to_string())
        .collect();
    app.state::<HermesState>().pick(&plugin, &paths);
    Ok(paths)
}

/// Картинка из буфера обмена (снимок экрана): PNG в base64 для `image.attach_bytes`; нет: `None`.
/// WebKitGTK её странице не отдаёт, поэтому плагин просит ядро при вставке без данных.
#[tauri::command]
pub async fn hermes_clipboard_image() -> Result<Option<String>> {
    use base64::Engine as _;
    let png = tauri::async_runtime::spawn_blocking(crate::clipboard::image_png)
        .await
        .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?;
    Ok(png.map(|b| base64::engine::general_purpose::STANDARD.encode(b)))
}

/// Картинка вложения как `data:`-адрес (`media.rs`): у этого компьютера из папки Hermes или
/// выбранная пользователем; у удалённого подключения с хоста (SSH по SSH, адрес через HTTP-сервер
/// Hermes `/api/fs/read-data-url` с его правилами).
#[tauri::command]
pub async fn hermes_read_image(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    path: String,
) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        let connection = connection.as_deref().unwrap_or(LOCAL);
        if connection != LOCAL && state.program.connection(connection)?.remote() {
            if !media::image_name(&path) {
                return Err(HermesError::new(ErrorCode::Denied, "not an image"));
            }
            return state
                .remote_backend(connection)?
                .read_image(&path, profile.as_deref());
        }
        let picked = state
            .picked
            .lock()
            .unwrap()
            .get(&plugin)
            .cloned()
            .unwrap_or_default();
        media::read_image(&path, &media::hermes_roots(), &picked)
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// HTML-превью из ответа агента (`::preview{file="…"}`) как текст (`media.rs`); у удалённого
/// подключения с хоста (`/api/fs/read-text`).
#[tauri::command]
pub async fn hermes_read_preview(
    app: AppHandle,
    connection: Option<String>,
    profile: Option<String>,
    path: String,
) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        let connection = connection.as_deref().unwrap_or(LOCAL);
        if connection != LOCAL && state.program.connection(connection)?.remote() {
            if !media::html_name(&path) {
                return Err(HermesError::new(ErrorCode::Denied, "not an HTML file"));
            }
            return state
                .remote_backend(connection)?
                .read_html(&path, profile.as_deref());
        }
        media::read_html(&path)
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Путь из ответа агента (`` `docs/a.md` ``, `~/x`, `/etc/y`) как абсолютный: относительный
/// от папки сессии `session` (её называет gateway), `~` от дома (у удалённого на хосте).
/// Файл не читается и может не существовать.
#[tauri::command]
pub async fn hermes_resolve_path(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    path: String,
) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        let connection = connection.as_deref().unwrap_or(LOCAL);
        let (full, _, _) =
            state.agent_file(&plugin, connection, profile, session.as_deref(), &path)?;
        Ok(full)
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Текстовый файл из ответа агента для просмотра (`media::read_text`, до 2 МБ, не двоичный):
/// только внутри папки сессии, папок проектов и (у этого компьютера) папки Hermes. Путь как в
/// `hermes_resolve_path`; ответ: настоящий путь и текст.
#[tauri::command]
pub async fn hermes_read_text(
    app: AppHandle,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    path: String,
) -> Result<media::TextFile> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        let connection = connection.as_deref().unwrap_or(LOCAL);
        let (full, roots, backend) = state.agent_file(
            &plugin,
            connection,
            profile.clone(),
            session.as_deref(),
            &path,
        )?;
        match backend {
            Some(b) => b.read_text(&full, profile.as_deref(), &roots),
            None => {
                let mut roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
                roots.extend(media::hermes_roots());
                media::read_text(&full, &roots)
            }
        }
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Папка на хосте удалённого подключения (`/api/fs/list`): только каталоги, по имени.
#[tauri::command]
pub async fn hermes_list_dirs(
    app: AppHandle,
    connection: String,
    profile: Option<String>,
    path: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        state
            .remote_backend(&connection)?
            .list_dirs(&path, profile.as_deref())
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Рабочая папка по умолчанию на хосте удалённого подключения (`/api/fs/default-cwd`).
#[tauri::command]
pub async fn hermes_default_cwd(
    app: AppHandle,
    connection: String,
    profile: Option<String>,
) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<HermesState>();
        state
            .remote_backend(&connection)?
            .default_cwd(profile.as_deref())
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Файл агента программой по умолчанию: только документ этого компьютера (`media.rs`).
#[tauri::command]
pub async fn hermes_open_file(app: AppHandle, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tauri::async_runtime::spawn_blocking(move || {
        let file = media::file_to_open(&path)?;
        app.opener()
            .open_path(file.to_string_lossy(), None::<&str>)
            .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// Папка проекта в файловом менеджере: только существующий каталог (`media.rs`).
#[tauri::command]
pub async fn hermes_open_folder(app: AppHandle, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = media::folder_to_open(&path)?;
        app.opener()
            .open_path(dir.to_string_lossy(), None::<&str>)
            .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(|e| HermesError::new(ErrorCode::Io, e.to_string()))?
}

/// `all`: все соединения плагина (выключение плагина), иначе только профиль подключения.
#[tauri::command]
pub fn hermes_disconnect(
    state: State<HermesState>,
    plugin: String,
    connection: Option<String>,
    profile: Option<String>,
    all: Option<bool>,
) {
    let which = if all.unwrap_or(false) {
        None
    } else {
        Some((connection.unwrap_or_else(|| LOCAL.into()), profile))
    };
    state.disconnect(&plugin, which);
}

#[cfg(test)]
mod tests;
