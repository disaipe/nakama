//! Агенты по Agent Client Protocol (ACP): pi через `pi-acp`, Claude Code, Codex и другие
//! (`docs/plans/agent-chat.md`, этап 3).
//!
//! **Записи** (`registry.rs`): агент: программа, аргументы, файл окружения. Записи плагина
//! хранит ядро (`acp.json`); запуск только одобренного пользователем (отпечаток, диалог
//! ядра в `agents-host.ts`). argv собирает Rust из записи, плагин присылает только id.
//!
//! **Соединение** (`conn.rs`): процесс агента в ядре, одно на пару (плагин, агент), переживает
//! перезагрузку окна; выключение плагина и выход из nakama его закрывают. `initialize`
//! выполняет ядро; плагину доступны только методы из `ALLOWED`, `mcpServers` всегда пустой,
//! `cwd` проверяется. Файл окружения (`env_file.rs`) перечитывается при каждом запуске.
//!
//! **Каталог** (`catalog.rs`): свои агенты с релизами на GitHub (pi: форк `disaipe/pi-acp`);
//! установка в `<app_data>/agents/<id>/` по кнопке, после диалога ядра (`agents-host.ts`),
//! с проверкой `sha256`; запись реестра с `source` одобрена вместе с установкой. ACP Registry
//! пока не подключён. Доверие к проекту pi (решение 7) и вход через терминал (`authMethods`)
//! пока не сделаны.

pub mod catalog;
pub mod conn;
pub mod env_file;
pub mod files;
pub mod registry;
pub mod skills;

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use catalog::{Catalog, Entry};
use conn::{Conn, Launch, Sink, Status};
use files::{DirEntry, FileGrants, TextFile};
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
        params["mcpServers"] = json!([]);
    }
    Ok(params)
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
        }
    }

    pub fn load<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        Ok(Self::new(Registry::load(dir.join("acp.json"))))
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

    /// Выход из nakama: все процессы агентов закрыть.
    pub fn shutdown(&self) {
        let all: Vec<Arc<Conn>> = self.conns.lock().unwrap().drain().map(|(_, c)| c).collect();
        for c in all {
            c.close();
        }
    }
}

// ---------- команды ----------

fn join_err(e: impl std::fmt::Display) -> AgentError {
    AgentError::new(ErrorCode::Io, e.to_string())
}

#[tauri::command]
pub fn agents_list(state: State<AgentsState>, plugin: String) -> Vec<AgentInfo> {
    state.agents(&plugin)
}

#[tauri::command]
pub fn agents_save(
    state: State<AgentsState>,
    plugin: String,
    agent: AgentRecord,
) -> Result<AgentInfo> {
    state.save(&plugin, agent)
}

#[tauri::command]
pub fn agents_remove(state: State<AgentsState>, plugin: String, agent: String) -> Result<()> {
    state.remove(&plugin, &agent)
}

#[tauri::command]
pub fn agents_approve(
    state: State<AgentsState>,
    plugin: String,
    agent: String,
    fingerprint: String,
) -> Result<()> {
    state.approve(&plugin, &agent, &fingerprint)
}

#[tauri::command]
pub fn agents_check_env(state: State<AgentsState>, plugin: String, agent: String) -> Result<usize> {
    state.check_env(&plugin, &agent)
}

/// Подключиться (или подключить окно к работающему процессу): сообщения в `events`
/// (`{kind: "status" | "event" | "request", …}`).
#[tauri::command]
pub async fn agents_connect(
    app: AppHandle,
    plugin: String,
    agent: String,
    events: Channel<Value>,
) -> Result<Status> {
    // Запуск и `initialize` ждут ответа агента: не в потоке команд.
    tauri::async_runtime::spawn_blocking(move || {
        let sink: Sink = Box::new(move |message| events.send(message).is_ok());
        app.state::<AgentsState>().connect(&plugin, &agent, sink)
    })
    .await
    .map_err(join_err)?
}

#[tauri::command]
pub fn agents_status(state: State<AgentsState>, plugin: String, agent: String) -> Option<Status> {
    state.status(&plugin, &agent)
}

#[tauri::command]
pub async fn agents_request(
    app: AppHandle,
    plugin: String,
    agent: String,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
    ticket: Option<String>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentsState>().request(
            &plugin,
            &agent,
            &method,
            params.unwrap_or(Value::Null),
            timeout_ms,
            ticket,
        )
    })
    .await
    .map_err(join_err)?
}

#[tauri::command]
pub fn agents_respond(
    state: State<AgentsState>,
    plugin: String,
    agent: String,
    id: String,
    body: Value,
) -> Result<()> {
    state.respond(&plugin, &agent, &id, body)
}

#[tauri::command]
pub fn agents_disconnect(state: State<AgentsState>, plugin: String, agent: Option<String>) {
    state.disconnect(&plugin, agent.as_deref());
}

#[tauri::command]
pub fn agents_busy(state: State<AgentsState>) -> Vec<Busy> {
    state.busy()
}

/// Папка новой сессии в системном диалоге (`cwd` агента).
#[tauri::command]
pub async fn agents_pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(join_err)?;
    Ok(picked
        .and_then(|p| p.into_path().ok())
        .map(|p| p.display().to_string()))
}

/// Файлы для вложения в системном диалоге; пусто: отмена. Выбранные ядро запоминает:
/// только их картинки плагин может прочитать (`agents_read_image`).
#[tauri::command]
pub async fn agents_pick_files(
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
        .map_err(join_err)?;
    let paths: Vec<String> = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .map(|p| p.display().to_string())
        .collect();
    app.state::<AgentsState>().files.pick(&plugin, &paths);
    Ok(paths)
}

/// Файлы, скопированные в файловом менеджере (только обычные файлы): запоминаются как выбранные.
#[tauri::command]
pub async fn agents_clipboard_files(app: AppHandle, plugin: String) -> Result<Vec<String>> {
    let paths = tauri::async_runtime::spawn_blocking(crate::clipboard::file_list)
        .await
        .map_err(join_err)?;
    let paths: Vec<String> = paths
        .into_iter()
        .filter(|p| p.is_file())
        .map(|p| p.display().to_string())
        .collect();
    app.state::<AgentsState>().files.pick(&plugin, &paths);
    Ok(paths)
}

/// Картинка из буфера обмена (снимок экрана, его WebKitGTK странице не отдаёт): PNG в base64.
#[tauri::command]
pub async fn agents_clipboard_image() -> Result<Option<String>> {
    use base64::Engine as _;
    let png = tauri::async_runtime::spawn_blocking(crate::clipboard::image_png)
        .await
        .map_err(join_err)?;
    Ok(png.map(|b| base64::engine::general_purpose::STANDARD.encode(b)))
}

/// Записи папки внутри папок сессий агентов плагина (дополнение `@путь`).
#[tauri::command]
pub async fn agents_list_dir(
    app: AppHandle,
    plugin: String,
    path: String,
) -> Result<Vec<DirEntry>> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentsState>().files.list_dir(&plugin, &path)
    })
    .await
    .map_err(join_err)?
}

/// Картинка, выбранная пользователем или из папки сессии агента, `data:`-адресом.
#[tauri::command]
pub async fn agents_read_image(app: AppHandle, plugin: String, path: String) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentsState>().files.read_image(&plugin, &path)
    })
    .await
    .map_err(join_err)?
}

/// Текстовый файл из ответа агента: только внутри папок сессий агентов плагина.
#[tauri::command]
pub async fn agents_read_text(app: AppHandle, plugin: String, path: String) -> Result<TextFile> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentsState>().files.read_text(&plugin, &path)
    })
    .await
    .map_err(join_err)?
}

/// Файл из папки сессии агента программой по умолчанию (исполняемые: `denied`).
#[tauri::command]
pub async fn agents_open_file(app: AppHandle, plugin: String, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tauri::async_runtime::spawn_blocking(move || {
        let file = app
            .state::<AgentsState>()
            .files
            .file_to_open(&plugin, &path)?;
        app.opener()
            .open_path(file.to_string_lossy(), None::<&str>)
            .map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(join_err)?
}

/// Папка сессии агента в файловом менеджере (только внутри папок сессий плагина).
#[tauri::command]
pub async fn agents_open_folder(app: AppHandle, plugin: String, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app
            .state::<AgentsState>()
            .files
            .folder_to_open(&plugin, &path)?;
        app.opener()
            .open_path(dir.to_string_lossy(), None::<&str>)
            .map_err(|e| AgentError::new(ErrorCode::Io, e.to_string()))
    })
    .await
    .map_err(join_err)?
}

/// Агенты каталога (сеть: не чаще `CHECK_EVERY`, `refresh`: сразу).
#[tauri::command]
pub async fn agents_catalog(
    app: AppHandle,
    plugin: String,
    refresh: Option<bool>,
) -> Result<Vec<Entry>> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(app
            .state::<AgentsState>()
            .catalog(&plugin, refresh.unwrap_or(false)))
    })
    .await
    .map_err(join_err)?
}

/// Установка или обновление агента каталога (диалог показало ядро, `agents-host.ts`).
#[tauri::command]
pub async fn agents_install(
    app: AppHandle,
    plugin: String,
    id: String,
    tag: String,
    env_file: Option<String>,
    events: Channel<catalog::Progress>,
) -> Result<AgentInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentsState>()
            .install(&plugin, &id, &tag, env_file, &|p| {
                let _ = events.send(p);
            })
    })
    .await
    .map_err(join_err)?
}

/// Опись навыков агентов (`skills.rs`): каталоги, навыки, оценка использования. Только чтение.
#[tauri::command]
pub async fn agents_skills() -> Result<skills::Report> {
    tauri::async_runtime::spawn_blocking(|| {
        let home =
            home().ok_or_else(|| AgentError::new(ErrorCode::NotFound, "no home directory"))?;
        Ok(skills::report(&home))
    })
    .await
    .map_err(join_err)?
}

#[tauri::command]
pub async fn agents_uninstall(app: AppHandle, plugin: String, id: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || app.state::<AgentsState>().uninstall(&plugin, &id))
        .await
        .map_err(join_err)?
}

#[cfg(test)]
mod tests;
