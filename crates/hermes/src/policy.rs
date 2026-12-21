//! Что плагин может попросить у Hermes: список методов и проверка параметров.
//!
//! Плагин присылает метод и параметры; ядро отправляет в gateway только методы из списка
//! (`ALLOWED`) и только с допустимыми параметрами. Плагины не изолированы (`plugins.rs`):
//! список защищает от ошибки плагина и тихого расширения прав, а не от злого умысла.

use serde_json::{Map, Value, json};

use super::{ErrorCode, HermesError, Result};

/// Методы gateway, доступные плагину.
pub const ALLOWED: &[&str] = &[
    "runtime.describe",
    "profiles.list",
    "session.list",
    "session.create",
    "session.resume",
    "session.detach",
    "session.info",
    // Только чтение: счётчики сессии для `/status` (модель, контекст, токены, скорость).
    "session.stats",
    "session.transcript",
    "session.events.since",
    "session.interrupt",
    "session.mutate",
    "prompt.submit",
    "prompt.cancel",
    "prompt.receipt",
    // Ход, потерянный при перезапуске Hermes (`pending` со статусом `unknown`): отбросить его,
    // чтобы очередь пошла дальше (ввод не повторяется), или ещё раз проверить задачу хода,
    // которая, возможно, ещё идёт (`detached_hold`). Как кнопки Hermes desktop.
    "prompt.resolve_unknown",
    "prompt.recheck_detached_hold",
    "approval.respond",
    "clarify.respond",
    "commands.catalog",
    "slash.exec",
    "config.set",
    "config.get",
    "complete.slash",
    "complete.path",
    "model.options",
    "image.attach_bytes",
    "file.attach",
    "projects.list",
    "projects.tree",
    "projects.create",
    "projects.update",
    "projects.archive",
    "projects.delete",
    "projects.add_folder",
    "projects.remove_folder",
    "projects.set_primary",
    // Только чтение: у каких сессий ещё работают субагенты и фоновые процессы (для точки в списке).
    "subagent.roster",
    // Команды чата (`/steer`, `/btw`, `/bg`, `/rollback`, `/agents`, `/stop`): всегда для одной
    // сессии (`session_id` обязателен, см. `SESSION_REQUIRED`). `session.redirect`: сообщение во
    // время хода при `busy_input_mode: interrupt` (как Hermes desktop).
    "session.steer",
    "session.redirect",
    // Только чтение ключей из `CONFIG_READ_KEYS` (что делать с сообщением во время хода).
    "config.get",
    "prompt.btw",
    "prompt.background",
    "rollback.list",
    "rollback.diff",
    "rollback.restore",
    "subagent.list",
    "process.list",
    "process.stop",
    // Задачи по расписанию профиля: список, создание, пауза, возобновление, удаление.
    "cron.manage",
];

/// Методы, которым без `session_id` gateway отвечает про всё сразу (`process.stop` без сессии
/// останавливает все процессы): плагин обязан назвать сессию.
const SESSION_REQUIRED: &[&str] = &[
    "session.steer",
    "session.redirect",
    "prompt.btw",
    "prompt.background",
    "rollback.list",
    "rollback.diff",
    "rollback.restore",
    "subagent.list",
    "process.list",
    "process.stop",
];

/// Методы, которые принимают `profile` (контракт gateway): ядро ставит в них профиль соединения.
/// Мультипрофильный gateway обслуживает все профили на одном сокете и без `profile` в запросе
/// работает с профилем по умолчанию, независимо от того, через какой профиль выдан тикет.
pub const PROFILE_METHODS: &[&str] = &[
    "profiles.list",
    "session.list",
    "session.create",
    "session.resume",
    "session.transcript",
    "session.events.since",
    "session.interrupt",
    "prompt.submit",
    "approval.respond",
    "commands.catalog",
    "slash.exec",
    "config.set",
    "complete.slash",
    "complete.path",
    "model.options",
    "image.attach_bytes",
    "file.attach",
    "projects.list",
    "projects.tree",
    "projects.create",
    "projects.update",
    "projects.archive",
    "projects.delete",
    "projects.add_folder",
    "projects.remove_folder",
    "projects.set_primary",
    "subagent.roster",
    "session.steer",
    "session.redirect",
    "prompt.btw",
    "prompt.background",
    "rollback.list",
    "rollback.diff",
    "rollback.restore",
    "subagent.list",
    "process.list",
    "process.stop",
    "cron.manage",
];

/// Поставить профиль соединения в параметры метода, который его принимает.
pub fn bind_profile(method: &str, params: Value, profile: Option<&str>) -> Value {
    match (profile, params) {
        (Some(name), Value::Object(mut map)) if PROFILE_METHODS.contains(&method) => {
            map.insert("profile".into(), Value::String(name.into()));
            Value::Object(map)
        }
        (_, params) => params,
    }
}

/// Параметры `session.create`, которые ставит только ядро или которые плагину не положены:
/// ключ и адрес модели, отключение подтверждений и защит, чужое окружение и редактор.
const CREATE_DENIED: &[&str] = &[
    "source",
    "client",
    "api_key",
    "base_url",
    "yolo",
    "safe_mode",
    "ignore_user_config",
    "ignore_rules",
    "accept_hooks",
    "client_env",
    "editor",
];

/// Операции `session.mutate`: переименовать, закрепить, архивировать, удалить, сменить модель
/// и уровень рассуждений сессии, перенести в папку (проект); команды чата: сжать (`/compress`),
/// ветка (`/branch`), откат ходов (`/undo`, `/retry`).
const MUTATE_OPERATIONS: &[&str] = &[
    "rename",
    "sidebar",
    "archive",
    "delete",
    "model",
    "reasoning",
    "workspace",
    "compress",
    "branch",
    "rewind",
];

/// Ключи `config.set`, которые плагин может менять (только для своей сессии).
const CONFIG_KEYS: &[&str] = &["show_reasoning"];

/// Ключи `config.get`, которые плагин может читать (для своей сессии): `busy`: что делать с
/// сообщением во время хода (`display.busy_input_mode`).
const CONFIG_READ_KEYS: &[&str] = &["busy"];

/// Имя клиента в `session.create` (видно в Hermes как `client.name`).
pub const CLIENT_NAME: &str = "nakama";

/// Что gateway принимает в `session.create` (`runtime.describe` → `session_create`).
#[derive(Debug, Clone, Default)]
pub struct CreateContract {
    pub sources: Vec<String>,
    pub parameters: Vec<String>,
}

impl CreateContract {
    pub fn from_describe(describe: &Value) -> Self {
        let list = |key: &str| {
            describe["session_create"][key]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default()
        };
        Self {
            sources: list("sources"),
            parameters: list("parameters"),
        }
    }
}

fn invalid(message: impl Into<String>) -> HermesError {
    HermesError::new(ErrorCode::Invalid, message)
}

/// Проверить запрос плагина и вернуть параметры, которые уйдут в gateway.
pub fn prepare(method: &str, params: Value, contract: &CreateContract) -> Result<Value> {
    if !ALLOWED.contains(&method) {
        return Err(HermesError::new(
            ErrorCode::Denied,
            format!("method is not available to plugins: {method}"),
        ));
    }
    let mut params: Map<String, Value> = match params {
        Value::Null => Map::new(),
        Value::Object(map) => map,
        _ => return Err(invalid("params must be an object")),
    };
    // Профиль задаёт соединение (`hermes -p <имя>`, ядро ставит его в запрос), а не плагин.
    if params.contains_key("profile") {
        return Err(invalid("profile is chosen by the connection"));
    }
    if SESSION_REQUIRED.contains(&method)
        && !params
            .get("session_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        return Err(invalid(format!("{method} needs session_id")));
    }
    match method {
        "session.create" => prepare_create(&mut params, contract)?,
        "session.mutate" => {
            let op = params
                .get("operation")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !MUTATE_OPERATIONS.contains(&op) {
                return Err(HermesError::new(
                    ErrorCode::Denied,
                    format!("session.mutate operation is not available: {op}"),
                ));
            }
        }
        "config.get" => {
            let key = params.get("key").and_then(Value::as_str).unwrap_or("");
            if !CONFIG_READ_KEYS.contains(&key) {
                return Err(HermesError::new(
                    ErrorCode::Denied,
                    format!("config key is not available: {key}"),
                ));
            }
            if !params.get("session_id").is_some_and(Value::is_string) {
                return Err(invalid("config.get needs session_id"));
            }
        }
        "config.set" => {
            let key = params.get("key").and_then(Value::as_str).unwrap_or("");
            if !CONFIG_KEYS.contains(&key) {
                return Err(HermesError::new(
                    ErrorCode::Denied,
                    format!("config key is not available: {key}"),
                ));
            }
            if !params.get("session_id").is_some_and(Value::is_string) {
                return Err(invalid("config.set needs session_id"));
            }
        }
        "prompt.submit" => {
            let id = params
                .get("input_id")
                .or_else(|| params.get("submission_id"));
            if !id.and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
                return Err(invalid("prompt.submit needs input_id"));
            }
        }
        // Вложения: картинка только байтами (файл с диска ядро читает само, `attach.rs`),
        // файл путём, который выбрал пользователь (проверяет ядро), или байтами.
        "image.attach_bytes" if params.contains_key("path") => {
            return Err(invalid("image path is read by the core"));
        }
        "file.attach" if params.contains_key("staged_upload") => {
            return Err(invalid("staged_upload is not available"));
        }
        _ => {}
    }
    Ok(Value::Object(params))
}

fn prepare_create(params: &mut Map<String, Value>, contract: &CreateContract) -> Result<()> {
    if let Some(key) = CREATE_DENIED.iter().find(|k| params.contains_key(**k)) {
        return Err(invalid(format!(
            "session.create parameter is not available: {key}"
        )));
    }
    if !contract.sources.iter().any(|s| s == "gui") {
        return Err(HermesError::new(
            ErrorCode::Gateway,
            "this Hermes does not accept GUI sessions (update Hermes)",
        ));
    }
    params.insert("source".into(), json!("gui"));
    if contract.parameters.iter().any(|p| p == "client") {
        params.insert(
            "client".into(),
            json!({ "name": CLIENT_NAME, "version": env!("CARGO_PKG_VERSION") }),
        );
    }
    Ok(())
}

/// Сессии, на которые подписался сокет после успешного ответа (для повторного `resume`).
pub enum Subscription {
    Add(String),
    Remove(Vec<String>),
    None,
}

pub fn subscription(method: &str, params: &Value, result: &Value) -> Subscription {
    let id = |v: &Value| v.as_str().map(String::from);
    match method {
        "session.create" | "session.resume" => id(&result["session_id"])
            .or_else(|| id(&params["session_id"]))
            .map_or(Subscription::None, Subscription::Add),
        "session.detach" => {
            id(&params["session_id"]).map_or(Subscription::None, |s| Subscription::Remove(vec![s]))
        }
        "session.mutate" if params["operation"] == "delete" => {
            let mut ids: Vec<String> = result["deleted_ids"]
                .as_array()
                .map(|a| a.iter().filter_map(id).collect())
                .unwrap_or_default();
            ids.extend(id(&params["session_id"]));
            Subscription::Remove(ids)
        }
        _ => Subscription::None,
    }
}

/// Запросы gateway к клиенту, на которые отвечает окно: `approval`/`clarify`: плагин,
/// `sudo`/`secret`: диалог ядра. На остальные ядро сразу отвечает `-32601`.
pub const WINDOW_REQUESTS: &[&str] = &["approval", "clarify", "sudo", "secret"];

/// События без данных, которые gateway шлёт десятками за ход: склеиваются ядром.
pub const COALESCED: &[&str] = &["sessions.changed", "platforms.changed", "projects.changed"];

#[cfg(test)]
mod tests {
    use super::*;

    fn contract() -> CreateContract {
        CreateContract {
            sources: vec!["gui".into(), "tui".into()],
            parameters: vec!["cwd".into(), "title".into(), "client".into()],
        }
    }

    #[test]
    fn chat_commands_need_a_session() {
        for m in SESSION_REQUIRED {
            assert!(ALLOWED.contains(m) && PROFILE_METHODS.contains(m), "{m}");
            let e = prepare(m, json!({}), &contract()).unwrap_err();
            assert_eq!(e.code, ErrorCode::Invalid, "{m}");
            let e = prepare(m, json!({ "session_id": "" }), &contract()).unwrap_err();
            assert_eq!(e.code, ErrorCode::Invalid, "{m}");
        }
        assert!(prepare("process.stop", json!({ "session_id": "s1" }), &contract()).is_ok());
        for op in ["compress", "branch", "rewind"] {
            let p = json!({ "session_id": "s1", "operation": op, "payload": {} });
            assert!(prepare("session.mutate", p, &contract()).is_ok(), "{op}");
        }
    }

    #[test]
    fn unknown_method_is_denied() {
        let e = prepare("shell.exec", json!({}), &contract()).unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);
        assert!(prepare("session.list", Value::Null, &contract()).is_ok());
    }

    #[test]
    fn lost_turn_methods_are_allowed_without_profile() {
        let p = json!({"session_id": "s", "admission_id": "a", "execution_generation": 3});
        for m in ["prompt.resolve_unknown", "prompt.recheck_detached_hold"] {
            assert_eq!(prepare(m, p.clone(), &contract()).unwrap(), p, "{m}");
            // Канонические методы gateway не принимают лишних ключей: профиль не ставится.
            let bound = bind_profile(m, p.clone(), Some("work"));
            assert!(bound.get("profile").is_none(), "{m}");
        }
    }

    #[test]
    fn create_gets_source_and_client() {
        let p = prepare("session.create", json!({"cwd": "/tmp"}), &contract()).unwrap();
        assert_eq!(p["source"], "gui");
        assert_eq!(p["client"]["name"], CLIENT_NAME);
        assert_eq!(p["cwd"], "/tmp");
        let old = CreateContract {
            sources: vec!["gui".into()],
            parameters: vec!["cwd".into()],
        };
        let p = prepare("session.create", json!({}), &old).unwrap();
        assert!(p.get("client").is_none());
    }

    #[test]
    fn create_rejects_dangerous_parameters() {
        for key in ["api_key", "yolo", "source", "client", "base_url"] {
            let e = prepare("session.create", json!({ key: "x" }), &contract()).unwrap_err();
            assert_eq!(e.code, ErrorCode::Invalid, "{key}");
        }
        let none = CreateContract::default();
        assert_eq!(
            prepare("session.create", json!({}), &none)
                .unwrap_err()
                .code,
            ErrorCode::Gateway
        );
    }

    #[test]
    fn attachments_and_session_model_rules() {
        let c = contract();
        assert!(
            prepare(
                "session.mutate",
                json!({"operation": "model", "payload": {"model": "x"}}),
                &c
            )
            .is_ok()
        );
        assert!(prepare("session.mutate", json!({"operation": "reasoning"}), &c).is_ok());
        assert_eq!(
            prepare("session.mutate", json!({"operation": "import"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        let p = json!({"session_id": "s", "path": "/etc/passwd"});
        assert_eq!(
            prepare("image.attach_bytes", p, &c).unwrap_err().code,
            ErrorCode::Invalid
        );
        let staged = json!({"session_id": "s", "staged_upload": {}});
        assert_eq!(
            prepare("file.attach", staged, &c).unwrap_err().code,
            ErrorCode::Invalid
        );
        assert!(prepare("complete.slash", json!({"text": "/he"}), &c).is_ok());
    }

    #[test]
    fn profile_goes_only_into_methods_that_take_it() {
        let p = bind_profile("session.list", json!({"limit": 5}), Some("work"));
        assert_eq!(p, json!({"limit": 5, "profile": "work"}));
        let p = bind_profile(
            "session.mutate",
            json!({"operation": "rename"}),
            Some("work"),
        );
        assert!(p.get("profile").is_none());
        let p = bind_profile("session.list", json!({}), None);
        assert!(p.get("profile").is_none());
        // Субагенты другого профиля плагину не видны: roster читает базу профиля из запроса.
        let p = bind_profile("subagent.roster", json!({}), Some("work"));
        assert_eq!(p, json!({"profile": "work"}));
        // Задачи по расписанию в хранилище профиля соединения, не профиля по умолчанию.
        let p = bind_profile("cron.manage", json!({"action": "list"}), Some("work"));
        assert_eq!(p, json!({"action": "list", "profile": "work"}));
        for m in PROFILE_METHODS {
            assert!(ALLOWED.contains(m), "{m}");
        }
    }

    #[test]
    fn profile_and_bad_params_are_invalid() {
        let c = contract();
        assert_eq!(
            prepare("session.list", json!({"profile": "x"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert_eq!(
            prepare("session.list", json!([1]), &c).unwrap_err().code,
            ErrorCode::Invalid
        );
    }

    #[test]
    fn mutate_config_and_submit_rules() {
        let c = contract();
        assert!(prepare("session.mutate", json!({"operation": "rename"}), &c).is_ok());
        assert_eq!(
            prepare("session.mutate", json!({"operation": "reset"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert!(
            prepare(
                "config.set",
                json!({"session_id": "s", "key": "show_reasoning", "value": "1"}),
                &c
            )
            .is_ok()
        );
        assert_eq!(
            prepare(
                "config.set",
                json!({"session_id": "s", "key": "approvals.mode"}),
                &c
            )
            .unwrap_err()
            .code,
            ErrorCode::Denied
        );
        assert!(prepare("config.get", json!({"session_id": "s", "key": "busy"}), &c).is_ok());
        assert_eq!(
            prepare("config.get", json!({"session_id": "s", "key": "model"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Denied
        );
        assert_eq!(
            prepare("config.get", json!({"key": "busy"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert_eq!(
            prepare("prompt.submit", json!({"session_id": "s", "text": "x"}), &c)
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        assert!(
            prepare(
                "prompt.submit",
                json!({"session_id": "s", "text": "x", "input_id": "i"}),
                &c
            )
            .is_ok()
        );
    }

    #[test]
    fn subscriptions_follow_create_resume_detach_delete() {
        assert!(matches!(
            subscription("session.create", &json!({}), &json!({"session_id": "a"})),
            Subscription::Add(s) if s == "a"
        ));
        assert!(matches!(
            subscription("session.detach", &json!({"session_id": "a"}), &json!({})),
            Subscription::Remove(v) if v == ["a"]
        ));
        assert!(matches!(
            subscription(
                "session.mutate",
                &json!({"session_id": "a", "operation": "delete"}),
                &json!({"deleted_ids": ["a", "b"]})
            ),
            Subscription::Remove(v) if v.contains(&"b".to_string())
        ));
        assert!(matches!(
            subscription("session.list", &json!({}), &json!({})),
            Subscription::None
        ));
    }

    #[test]
    fn contract_from_describe() {
        let c = CreateContract::from_describe(&json!({
            "session_create": {"sources": ["gui"], "parameters": ["cwd", "client"]}
        }));
        assert_eq!(c.sources, ["gui"]);
        assert_eq!(c.parameters, ["cwd", "client"]);
    }
}
