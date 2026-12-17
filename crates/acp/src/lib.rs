//! Агенты по Agent Client Protocol (ACP): pi через `pi-acp`, Claude Code, Codex и другие
//! (`docs/plans/agent-chat.md`, этап 3).
//!
//! **Записи** (`registry.rs`): агент: программа, аргументы, файл окружения. Записи плагина
//! хранит ядро (`acp.json`); запуск только одобренного пользователем (отпечаток, диалог
//! ядра в `agents-host.ts`). argv собирает Rust из записи, плагин присылает только id.
//!
//! **Соединение** (`conn.rs`): процесс агента в ядре, одно на пару (плагин, агент), переживает
//! перезагрузку окна; выключение плагина и выход из nakama его закрывают. `initialize`
//! выполняет ядро; плагину доступны только методы из `ALLOWED`, `mcpServers` всегда пустой
//! (кроме сервера очереди задач по полю `nakamaTasks`: его запись собирает ядро, `tasks_server`),
//! `cwd` проверяется. Файл окружения (`env_file.rs`) перечитывается при каждом запуске.
//!
//! **Каталог** (`catalog.rs`): свои агенты с релизами на GitHub (pi: форк `disaipe/pi-acp`);
//! установка в `<app_data>/agents/<id>/` по кнопке, после диалога ядра (`agents-host.ts`),
//! с проверкой `sha256`; запись реестра с `source` одобрена вместе с установкой. ACP Registry
//! пока не подключён. Доверие к проекту pi (решение 7) и вход через терминал (`authMethods`)
//! пока не сделаны.
//!
//! Крейт без Tauri (`docs/plans/agent-host.md`, этап 2): его использует окно nakama и позже
//! `nakama-host` без окна. События агента уходят в приёмник `conn::Sink` (колбэк), окно
//! передаёт туда свой канал Tauri. Возможности окна (диалоги выбора, буфер обмена,
//! программа по умолчанию) подставляет приложение (`Platform`); без окна их нет, и такие
//! вызовы отвечают `denied`. Команды Tauri: модуль `commands` (возможность `tauri`).

pub mod catalog;
#[cfg(feature = "tauri")]
pub mod commands;
pub mod conn;
pub mod env_file;
pub mod files;
pub mod registry;
pub mod skills;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use serde_json::{Value, json};

use catalog::{Catalog, Entry};
use conn::{Conn, Launch, Sink, Status};
use files::FileGrants;
use registry::{AgentInfo, AgentRecord, Registry, expand_home, home};

/// Срок запроса плагина по умолчанию и наибольший (`session/prompt`: ход агента длится долго).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT_MAX: Duration = Duration::from_secs(6 * 3600);
/// Параметры запроса плагина больше не принимаются (картинки в `session/prompt`).
const MAX_PARAMS: usize = 48 << 20;
/// Файл окружения больше не читается.
const MAX_ENV_FILE: u64 = 1 << 20;

/// Методы ACP, которые плагин может вызвать. `initialize` и `authenticate`: только ядро.
const ALLOWED: &[&str] = &[
    "session/new",
    "session/load",
    "session/resume",
    "session/list",
    "session/delete",
    "session/fork",
    "session/close",
    "session/prompt",
    "session/cancel",
    "session/set_config_option",
    "session/set_mode",
    // Имя сессии (у агентов с `sessionCapabilities.title`): сессии задач очереди зовутся «T14: …».
    "session/set_title",
];
/// Уведомления (ответа нет).
const NOTIFICATIONS: &[&str] = &["session/cancel"];
/// Методы с папкой сессии: `cwd` и `additionalDirectories` проверяются, `mcpServers` пустой.
const WITH_CWD: &[&str] = &[
    "session/new",
    "session/load",
    "session/resume",
    "session/fork",
];

// ---------- ошибки ----------

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Нет записи, программы, соединения или запроса агента.
    NotFound,
    /// Запуск не одобрен пользователем (ядро спросит и повторит).
    NotApproved,
    /// Метод недоступен плагинам.
    Denied,
    /// Неверные параметры или файл окружения.
    Invalid,
    /// Ошибка агента (`agent`: его `{code, message, data}`).
    Agent,
    /// Нет ответа в срок: исход неизвестен.
    Timeout,
    /// Процесс агента не запущен или завершился.
    Disconnected,
    /// Агент посреди хода (обновление и удаление ждут его конца).
    Busy,
    Io,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<Value>,
}

impl AgentError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            agent: None,
        }
    }

    /// Ошибка JSON-RPC от агента. Причина часто лежит в `data`, а `message` общий («Internal
    /// error» у goose и VT Code): текст из `data` добавляется к сообщению.
    pub fn agent(error: Value) -> Self {
        let base = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("agent error");
        let message = match error.get("data").and_then(error_detail) {
            Some(d) if !base.contains(&d) => format!("{base}: {d}"),
            _ => base.to_string(),
        };
        Self {
            code: ErrorCode::Agent,
            message,
            agent: Some(error),
        }
    }
}

/// Причина ошибки из `data` JSON-RPC: строка или поле `message`/`details`/`detail`/`reason`
/// объекта; без управляющих последовательностей терминала, одной строкой, не длиннее 500 знаков.
fn error_detail(data: &Value) -> Option<String> {
    let text = match data {
        Value::String(s) => s.as_str(),
        Value::Object(o) => ["message", "details", "detail", "reason"]
            .iter()
            .find_map(|k| o.get(*k).and_then(Value::as_str))?,
        _ => return None,
    };
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // CSI `ESC [ … буква`: цвета в тексте ошибки (VT Code).
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(if c.is_control() { ' ' } else { c });
    }
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if out.is_empty() {
        return None;
    }
    Some(if out.chars().count() > 500 {
        out.chars().take(500).collect::<String>() + "…"
    } else {
        out
    })
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Result<T> = std::result::Result<T, AgentError>;

fn invalid(message: impl Into<String>) -> AgentError {
    AgentError::new(ErrorCode::Invalid, message)
}

// ---------- проверка запросов плагина ----------

fn check_dir(value: &Value, what: &str) -> Result<()> {
    let path = value
        .as_str()
        .ok_or_else(|| invalid(format!("{what} must be a path")))?;
    let p = Path::new(path);
    if !p.is_absolute() || !p.is_dir() {
        return Err(invalid(format!(
            "{what} must be an existing absolute folder"
        )));
    }
    Ok(())
}

/// Параметры метода плагина: только разрешённое, папки проверены, MCP-серверов нет.
pub fn prepare(method: &str, params: Value) -> Result<Value> {
    if !ALLOWED.contains(&method) {
        return Err(AgentError::new(
            ErrorCode::Denied,
            format!("method {method} is not available to plugins"),
        ));
    }
    let mut params = match params {
        Value::Null => json!({}),
        Value::Object(_) => params,
        _ => return Err(invalid("params must be an object")),
    };
    if serde_json::to_vec(&params).map_or(0, |v| v.len()) > MAX_PARAMS {
        return Err(invalid("params are too large"));
    }
    if WITH_CWD.contains(&method) {
        check_dir(params.get("cwd").unwrap_or(&Value::Null), "cwd")?;
        if let Some(dirs) = params.get("additionalDirectories") {
            let list = dirs
                .as_array()
                .ok_or_else(|| invalid("additionalDirectories must be a list"))?;
            for d in list {
                check_dir(d, "additionalDirectories")?;
            }
        }
        let tasks = params
            .as_object_mut()
            .and_then(|o| o.remove(TASKS_PARAM))
            .filter(|v| !v.is_null());
        params["mcpServers"] = match tasks {
            Some(t) => json!([tasks_server(&t)?]),
            None => json!([]),
        };
    }
    Ok(params)
}

/// Поле параметров `session/new|load|resume|fork`: MCP-сервер очереди задач для сессии задачи.
/// Чужих MCP-серверов плагин не передаёт: запись собирает ядро из проверенных полей, команда:
/// свой бинарник (`nakama mcp-tasks` в окне, `nakama-host mcp-tasks` в хосте).
pub const TASKS_PARAM: &str = "nakamaTasks";

/// Запись `mcpServers` сервера `nakama-tasks` из `{project, task, attempt, tools}`.
fn tasks_server(t: &Value) -> Result<Value> {
    let project = t.get("project").and_then(Value::as_str).unwrap_or("");
    let p = Path::new(project);
    if !p.is_absolute() || !p.join(".nakama").join("tasks").is_dir() {
        return Err(invalid(format!(
            "{TASKS_PARAM}.project must be an absolute folder with .nakama/tasks"
        )));
    }
    let task = t.get("task").and_then(Value::as_str).unwrap_or("");
    let digits = task.strip_prefix('T').unwrap_or("");
    if digits.is_empty() || digits.len() > 9 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid(format!("{TASKS_PARAM}.task must look like T17")));
    }
    let attempt = t
        .get("attempt")
        .and_then(Value::as_u64)
        .filter(|n| (1..=1000).contains(n))
        .ok_or_else(|| invalid(format!("{TASKS_PARAM}.attempt must be 1..1000")))?;
    let tools = match t.get("tools").and_then(Value::as_str).unwrap_or("worker") {
        tools @ ("worker" | "planner") => tools,
        _ => {
            return Err(invalid(format!(
                "{TASKS_PARAM}.tools must be worker or planner"
            )));
        }
    };
    let exe = std::env::current_exe()
        .map_err(|e| AgentError::new(ErrorCode::Io, format!("own executable: {e}")))?;
    Ok(json!({
        "name": "nakama-tasks",
        "command": exe.to_string_lossy(),
        "args": ["mcp-tasks", "--project", project, "--task", task,
                 "--attempt", attempt.to_string(), "--tools", tools],
        "env": [],
    }))
}

/// Прочитать файл окружения записи: переменные или ошибка (без значений и имён).
pub fn read_env(env_file: &str) -> Result<Vec<(String, String)>> {
    if env_file.is_empty() {
        return Ok(Vec::new());
    }
    let path = expand_home(env_file, home().as_deref())
        .ok_or_else(|| invalid("the environment file must be an absolute path or ~/…"))?;
    let meta = fs::metadata(&path).map_err(|e| {
        AgentError::new(
            ErrorCode::NotFound,
            format!("environment file {}: {e}", path.display()),
        )
    })?;
    if !meta.is_file() || meta.len() > MAX_ENV_FILE {
        return Err(invalid(format!(
            "environment file {}: not a regular file up to 1 MB",
            path.display()
        )));
    }
    let text = fs::read_to_string(&path).map_err(|e| {
        AgentError::new(
            ErrorCode::Io,
            format!("environment file {}: {e}", path.display()),
        )
    })?;
    env_file::parse(&text, &|name| std::env::var(name).ok())
        .map_err(|e| invalid(format!("environment file {}: {e}", path.display())))
}

// ---------- возможности окна ----------

/// Возможности окна, которых нет у хоста без экрана: системные диалоги выбора, буфер обмена,
/// открытие программой по умолчанию. Вызываются не в главном потоке (команды ждут их в
/// `spawn_blocking`), диалог может блокировать.
pub struct Platform {
    /// Папка в системном диалоге (заголовок окна); `None`: отмена.
    pub pick_folder: Box<dyn Fn(Option<String>) -> Option<PathBuf> + Send + Sync>,
    /// Файлы в системном диалоге; пусто: отмена.
    pub pick_files: Box<dyn Fn(Option<String>) -> Vec<PathBuf> + Send + Sync>,
    /// Файлы, скопированные в файловом менеджере.
    pub clipboard_files: Box<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// Картинка из буфера обмена в PNG.
    pub clipboard_png: Box<dyn Fn() -> Option<Vec<u8>> + Send + Sync>,
    /// Открыть файл или папку программой по умолчанию.
    pub open_path: OpenPath,
}

/// Открыть путь программой по умолчанию; ошибка: текст для плагина.
pub type OpenPath = Box<dyn Fn(&Path) -> std::result::Result<(), String> + Send + Sync>;

// ---------- состояние ----------

/// Агент с идущим ходом (подтверждение при закрытии nakama).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Busy {
    pub plugin: String,
    pub agent: String,
    pub name: String,
}

pub struct AgentsState {
    registry: Registry,
    catalog: Catalog,
    conns: Mutex<HashMap<(String, String), Arc<Conn>>>,
    /// Папки сессий и выбранные пользователем файлы (поле ввода чата).
    pub files: FileGrants,
    /// Возможности окна; `None`: хост без окна.
    platform: Option<Platform>,
}

impl AgentsState {
    /// Каталог: папка `agents/` рядом с файлом реестра, релизы из сети.
    pub fn new(registry: Registry) -> Self {
        let dir = registry.dir().join("agents");
        Self::with_catalog(registry, Catalog::real(dir))
    }

    pub fn with_catalog(registry: Registry, catalog: Catalog) -> Self {
        Self {
            registry,
            catalog,
            conns: Mutex::new(HashMap::new()),
            files: FileGrants::default(),
            platform: None,
        }
    }

    /// Состояние в папке данных приложения: реестр `acp.json`, установки в `agents/`.
    /// `platform`: возможности окна (`None`: хост без окна).
    pub fn open(dir: &Path, platform: Option<Platform>) -> std::result::Result<Self, String> {
        fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let mut state = Self::new(Registry::load(dir.join("acp.json")));
        state.platform = platform;
        Ok(state)
    }

    fn platform(&self) -> Result<&Platform> {
        self.platform.as_ref().ok_or_else(|| {
            AgentError::new(ErrorCode::Denied, "not available without the app window")
        })
    }

    pub fn agents(&self, plugin: &str) -> Vec<AgentInfo> {
        self.registry.list(plugin)
    }

    pub fn save(&self, plugin: &str, record: AgentRecord) -> Result<AgentInfo> {
        let id = record.id.clone();
        let info = self.registry.put(plugin, record)?;
        // Запуск изменился: работающий процесс со старыми настройками закрыть.
        if !id.is_empty() && !info.approved {
            self.disconnect(plugin, Some(&id));
        }
        Ok(info)
    }

    pub fn remove(&self, plugin: &str, id: &str) -> Result<()> {
        self.disconnect(plugin, Some(id));
        self.registry.remove(plugin, id)
    }

    pub fn approve(&self, plugin: &str, id: &str, fingerprint: &str) -> Result<()> {
        self.registry.approve(plugin, id, fingerprint)
    }

    /// Агенты каталога (`refresh`: проверить релизы сразу, иначе не чаще `CHECK_EVERY`).
    pub fn catalog(&self, plugin: &str, refresh: bool) -> Vec<Entry> {
        self.catalog.refresh(refresh);
        self.catalog
            .entries(|src| self.registry.by_source(plugin, src).map(|r| r.id))
    }

    fn check_idle(&self, plugin: &str, agent: &str) -> Result<()> {
        if self.live(plugin, agent).is_some_and(|c| c.busy()) {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "the agent is answering; try after the turn",
            ));
        }
        Ok(())
    }

    /// Поставить или обновить агента каталога до релиза `tag` (его видел пользователь в
    /// диалоге ядра): запись плагина с программой из установки, одобренная; работающий
    /// процесс прежней версии закрывается.
    pub fn install(
        &self,
        plugin: &str,
        id: &str,
        tag: &str,
        env_file: Option<String>,
        progress: &dyn Fn(catalog::Progress),
    ) -> Result<AgentInfo> {
        let src = catalog::source(id)?;
        let existing = self.registry.by_source(plugin, id);
        if let Some(r) = &existing {
            self.check_idle(plugin, &r.id)?;
        }
        let (program, args) = self.catalog.install(id, tag, progress)?;
        if let Some(r) = &existing {
            self.disconnect(plugin, Some(&r.id));
        }
        let (agent_id, old_env) = existing.map(|r| (r.id, r.env_file)).unwrap_or_default();
        self.registry.put_installed(
            plugin,
            AgentRecord {
                id: agent_id,
                name: src.name.into(),
                command: program.display().to_string(),
                args,
                env_file: env_file.unwrap_or(old_env),
                source: Some(id.into()),
            },
        )
    }

    /// Удалить агента каталога: запись плагина, процесс и папку установки.
    pub fn uninstall(&self, plugin: &str, id: &str) -> Result<()> {
        catalog::source(id)?;
        if let Some(r) = self.registry.by_source(plugin, id) {
            self.check_idle(plugin, &r.id)?;
            self.remove(plugin, &r.id)?;
        }
        self.catalog.uninstall(id)
    }

    /// Сколько переменных в файле окружения записи (проверка из настроек).
    pub fn check_env(&self, plugin: &str, id: &str) -> Result<usize> {
        let info = self.registry.get(plugin, id)?;
        Ok(read_env(&info.record.env_file)?.len())
    }

    fn live(&self, plugin: &str, agent: &str) -> Option<Arc<Conn>> {
        let key = (plugin.to_string(), agent.to_string());
        self.conns
            .lock()
            .unwrap()
            .get(&key)
            .filter(|c| c.alive())
            .cloned()
    }

    /// Подключиться: работающий процесс получает новое окно, иначе запуск заново.
    pub fn connect(&self, plugin: &str, agent: &str, sink: Sink) -> Result<Status> {
        if let Some(conn) = self.live(plugin, agent) {
            conn.set_sink(sink);
            return Ok(conn.status());
        }
        let info = self.registry.get(plugin, agent)?;
        let program = info.program.clone().ok_or_else(|| {
            AgentError::new(
                ErrorCode::NotFound,
                format!("program not found: {}", info.record.command),
            )
        })?;
        if !info.approved {
            return Err(AgentError::new(
                ErrorCode::NotApproved,
                "the user has not approved this agent",
            ));
        }
        let env = read_env(&info.record.env_file)?;
        let cwd = home().unwrap_or_else(|| "/".into());
        let conn = Conn::start(
            Launch {
                label: format!("{plugin}/{agent}"),
                agent: agent.to_string(),
                program: Path::new(&program),
                args: &info.record.args,
                cwd: &cwd,
                env,
            },
            sink,
        )?;
        let status = conn.status();
        let old = self
            .conns
            .lock()
            .unwrap()
            .insert((plugin.to_string(), agent.to_string()), conn);
        if let Some(old) = old {
            old.close();
        }
        Ok(status)
    }

    pub fn status(&self, plugin: &str, agent: &str) -> Option<Status> {
        let key = (plugin.to_string(), agent.to_string());
        self.conns.lock().unwrap().get(&key).map(|c| c.status())
    }

    pub fn request(
        &self,
        plugin: &str,
        agent: &str,
        method: &str,
        params: Value,
        timeout: Option<u64>,
        ticket: Option<String>,
    ) -> Result<Value> {
        let params = prepare(method, params)?;
        let conn = self.live(plugin, agent).ok_or_else(|| {
            AgentError::new(ErrorCode::Disconnected, "the agent is not connected")
        })?;
        if NOTIFICATIONS.contains(&method) {
            conn.notify(method, params)?;
            // Ответа агента нет: метка сразу, окно не ждёт.
            if let Some(ticket) = ticket {
                conn.reply_mark(&ticket);
            }
            return Ok(Value::Null);
        }
        let timeout = timeout
            .map(Duration::from_millis)
            .unwrap_or(REQUEST_TIMEOUT)
            .min(REQUEST_TIMEOUT_MAX);
        let result = conn.call(method, params.clone(), timeout, ticket)?;
        // Папки, открытые агенту: в них поле ввода дополняет `@путь`.
        if WITH_CWD.contains(&method) {
            self.files.grant_session_dirs(plugin, &params);
        }
        Ok(result)
    }

    pub fn respond(&self, plugin: &str, agent: &str, id: &str, body: Value) -> Result<()> {
        let conn = self.live(plugin, agent).ok_or_else(|| {
            AgentError::new(ErrorCode::Disconnected, "the agent is not connected")
        })?;
        conn.respond(id, body)
    }

    /// Закрыть соединение агента (`None`: все соединения плагина).
    pub fn disconnect(&self, plugin: &str, agent: Option<&str>) {
        let closed: Vec<Arc<Conn>> = {
            let mut conns = self.conns.lock().unwrap();
            let keys: Vec<_> = conns
                .keys()
                .filter(|(p, a)| p == plugin && agent.is_none_or(|x| x == a))
                .cloned()
                .collect();
            keys.iter().filter_map(|k| conns.remove(k)).collect()
        };
        for c in closed {
            c.close();
        }
    }

    pub fn busy(&self) -> Vec<Busy> {
        let conns: Vec<_> = self
            .conns
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.busy())
            .map(|((p, a), _)| (p.clone(), a.clone()))
            .collect();
        conns
            .into_iter()
            .map(|(plugin, agent)| {
                let name = self
                    .registry
                    .get(&plugin, &agent)
                    .map_or_else(|_| agent.clone(), |i| i.record.name);
                Busy {
                    plugin,
                    agent,
                    name,
                }
            })
            .collect()
    }

    /// Папка новой сессии в системном диалоге (`cwd` агента); `None`: отмена.
    pub fn pick_folder(&self, title: Option<String>) -> Result<Option<String>> {
        let picked = (self.platform()?.pick_folder)(title);
        Ok(picked.map(|p| p.display().to_string()))
    }

    /// Файлы для вложения в системном диалоге; пусто: отмена. Выбранные ядро запоминает:
    /// только их картинки плагин может прочитать (`FileGrants::read_image`).
    pub fn pick_files(&self, plugin: &str, title: Option<String>) -> Result<Vec<String>> {
        let paths: Vec<String> = (self.platform()?.pick_files)(title)
            .into_iter()
            .map(|p| p.display().to_string())
            .collect();
        self.files.pick(plugin, &paths);
        Ok(paths)
    }

    /// Файлы, скопированные в файловом менеджере (только обычные файлы): запоминаются как
    /// выбранные.
    pub fn clipboard_files(&self, plugin: &str) -> Result<Vec<String>> {
        let paths: Vec<String> = (self.platform()?.clipboard_files)()
            .into_iter()
            .filter(|p| p.is_file())
            .map(|p| p.display().to_string())
            .collect();
        self.files.pick(plugin, &paths);
        Ok(paths)
    }

    /// Картинка из буфера обмена: PNG в base64; нет её: `None`.
    pub fn clipboard_image(&self) -> Result<Option<String>> {
        let png = (self.platform()?.clipboard_png)();
        Ok(png.map(|b| base64::engine::general_purpose::STANDARD.encode(b)))
    }

    /// Файл из папки сессии агента программой по умолчанию (исполняемые: `denied`).
    pub fn open_file(&self, plugin: &str, path: &str) -> Result<()> {
        let platform = self.platform()?;
        let file = self.files.file_to_open(plugin, path)?;
        (platform.open_path)(&file).map_err(|e| AgentError::new(ErrorCode::Io, e))
    }

    /// Папка сессии агента в файловом менеджере (только внутри папок сессий плагина).
    pub fn open_folder(&self, plugin: &str, path: &str) -> Result<()> {
        let platform = self.platform()?;
        let dir = self.files.folder_to_open(plugin, path)?;
        (platform.open_path)(&dir).map_err(|e| AgentError::new(ErrorCode::Io, e))
    }

    /// Выход из nakama: все процессы агентов закрыть.
    pub fn shutdown(&self) {
        let all: Vec<Arc<Conn>> = self.conns.lock().unwrap().drain().map(|(_, c)| c).collect();
        for c in all {
            c.close();
        }
    }
}

/// Опись навыков агентов (`skills.rs`): каталоги, навыки, оценка использования. Только чтение.
pub fn skills_report() -> Result<skills::Report> {
    let home = home().ok_or_else(|| AgentError::new(ErrorCode::NotFound, "no home directory"))?;
    Ok(skills::report(&home))
}

#[cfg(test)]
mod tests;
