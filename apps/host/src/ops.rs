//! Операции командной строки над ядром (`nakama-host status`, `connect`, `phone`, `agents`,
//! `projects`, `hermes`). Выполняются там, где открыто ядро: в службе (запрос пришёл в сокет,
//! `socket.rs`) или в самой командной строке, если служба не запущена. Запрос и ответ: JSON
//! (`{op, …}`); разговор с пользователем (вопросы, пароль, вывод) только в `cli.rs`.

use std::path::Path;

use nakama_acp::registry::AgentRecord;
use serde_json::{Value, json};
use sync_client::companion::Enable;

use crate::core::{Core, PLUGIN};

/// Ключи настроек связи с телефоном (как `KEYS` в `plugins/agents/src/companion.ts`).
pub const AGENTS_KEY: &str = "phone.agents";
pub const PROJECTS_KEY: &str = "phone.projects";
pub const ALL_AGENTS_KEY: &str = "phone.allAgents";
pub const ALL_PROJECTS_KEY: &str = "phone.allProjects";

fn s<'a>(req: &'a Value, key: &str) -> Result<&'a str, String> {
    req.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("нет поля {key}"))
}

fn opt(req: &Value, key: &str) -> Option<String> {
    req.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn flag(req: &Value, key: &str) -> bool {
    req.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn msg(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn sync_err(e: sync_client::Error) -> String {
    e.message
}

/// Записи агентов для вывода: без отпечатка (его видит только одобрение).
fn agents_json(core: &Core) -> Value {
    let chosen = string_list(core, AGENTS_KEY);
    let all = core
        .settings
        .get(ALL_AGENTS_KEY)
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut list: Vec<Value> = core
        .agents
        .agents(PLUGIN)
        .into_iter()
        .map(|a| {
            let id = a.record.id.clone();
            json!({
                "id": id,
                "name": a.record.name,
                "command": a.record.command,
                "args": a.record.args,
                "envFile": a.record.env_file,
                "source": a.record.source,
                "program": a.program,
                "approved": a.approved,
                "fingerprint": a.fingerprint,
                "phone": chosen.contains(&id) || (all && a.approved),
            })
        })
        .collect();
    let program = core.hermes.program().info();
    if program.approved && program.path.is_some() {
        let id = "hermes-local".to_string();
        list.push(json!({
            "id": id,
            "name": "Hermes",
            "command": program.path,
            "args": [],
            "envFile": "",
            "source": "hermes",
            "program": program.path,
            "approved": true,
            "phone": chosen.contains(&id) || all,
        }));
    }
    Value::Array(list)
}

fn string_list(core: &Core, key: &str) -> Vec<String> {
    core.settings
        .get(key)
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_default()
}

fn projects(core: &Core) -> Vec<Value> {
    match core.settings.get(PROJECTS_KEY) {
        Some(Value::Array(list)) => list,
        _ => Vec::new(),
    }
}

/// Изменить настройки и сообщить логике (служба) или записать сразу (без службы).
fn set_settings(core: &Core, pairs: &[(&str, Value)]) -> Result<(), String> {
    for (k, v) in pairs {
        core.settings.set(k, Some(v.clone()));
    }
    let keys: Vec<&str> = pairs.iter().map(|(k, _)| *k).collect();
    core.settings_changed(&keys);
    core.settings.flush().map(|_| ())
}

fn account(core: &Core) -> Result<sync_client::store::Account, String> {
    core.manager
        .accounts()
        .map_err(sync_err)?
        .into_iter()
        .next()
        .ok_or_else(|| {
            "нет подключения к серверу синхронизации: nakama-host connect <адрес> <код>".to_string()
        })
}

/// Папка проекта: абсолютный путь существующего каталога (без `..` и ссылок).
fn project_dir(path: &str) -> Result<String, String> {
    let p = Path::new(path);
    let full = std::fs::canonicalize(p).map_err(|e| format!("{path}: {e}"))?;
    if !full.is_dir() {
        return Err(format!("{path}: не папка"));
    }
    full.to_str()
        .map(str::to_string)
        .ok_or_else(|| format!("{path}: путь не UTF-8"))
}

pub fn status(core: &Core) -> Result<Value, String> {
    let accounts = core.manager.accounts().map_err(sync_err)?;
    let phone = core.manager.companion_status(PLUGIN).map_err(sync_err)?;
    let device = phone
        .as_ref()
        .and_then(|_| core.manager.companion_device(PLUGIN).ok());
    Ok(json!({
        "data": core.data.display().to_string(),
        "name": core.host_name(),
        "accounts": accounts,
        "phone": phone,
        "device": device,
        "agents": agents_json(core),
        "allAgents": core.settings.get(ALL_AGENTS_KEY).unwrap_or(Value::Bool(false)),
        "projects": projects(core),
        "allProjects": core.settings.get(ALL_PROJECTS_KEY).unwrap_or(Value::Bool(false)),
        "hermes": core.hermes.program().info(),
    }))
}

/// Выполнить операцию `req.op`.
pub fn op(core: &Core, req: &Value) -> Result<Value, String> {
    match s(req, "op")? {
        "status" => status(core),
        "connect" => {
            let name = opt(req, "name").unwrap_or_else(crate::core::machine_name);
            let a = core
                .manager
                .connect(s(req, "url")?, s(req, "code")?, &name)
                .map_err(sync_err)?;
            Ok(json!(a))
        }
        "vaults" => {
            let a = account(core)?;
            Ok(json!(core.manager.remote_vaults(&a.id).map_err(sync_err)?))
        }
        "phone_enable" => {
            let a = account(core)?;
            let vault = opt(req, "vault");
            let name = opt(req, "new");
            let id = match &vault {
                Some(v) => {
                    let vaults = core.manager.remote_vaults(&a.id).map_err(sync_err)?;
                    let found = vaults
                        .iter()
                        .find(|x| &x.id == v)
                        .or_else(|| vaults.iter().find(|x| &x.name == v))
                        .ok_or_else(|| format!("нет хранилища «{v}» на сервере"))?;
                    if found.encryption.is_none() {
                        return Err(format!(
                            "хранилище «{}» без шифрования: связь с телефоном только через шифрованное",
                            found.name
                        ));
                    }
                    Some(found.id.clone())
                }
                None => None,
            };
            if id.is_none() && name.is_none() {
                return Err("не выбрано хранилище: --vault <имя> или --new <имя>".into());
            }
            let st = core
                .manager
                .companion_enable(
                    PLUGIN,
                    Enable {
                        account: a.id,
                        vault: id,
                        name,
                        passphrase: s(req, "passphrase")?.to_string(),
                        host: true,
                    },
                )
                .map_err(sync_err)?;
            core.js.event("phone", Value::Null);
            Ok(json!(st))
        }
        "phone_disable" => {
            core.live
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(PLUGIN);
            core.manager.companion_disable(PLUGIN).map_err(sync_err)?;
            core.js.event("phone", Value::Null);
            Ok(Value::Null)
        }
        "agents_list" => Ok(agents_json(core)),
        "agents_add" => {
            let args = req
                .get("args")
                .cloned()
                .map(serde_json::from_value::<Vec<String>>)
                .transpose()
                .map_err(msg)?
                .unwrap_or_default();
            let info = core
                .agents
                .save(
                    PLUGIN,
                    AgentRecord {
                        id: String::new(),
                        name: s(req, "name")?.to_string(),
                        command: s(req, "command")?.to_string(),
                        args,
                        env_file: opt(req, "envFile").unwrap_or_default(),
                        source: None,
                    },
                )
                .map_err(msg)?;
            core.js.event("agents", Value::Null);
            Ok(json!(info))
        }
        "agents_approve" => {
            core.agents
                .approve(PLUGIN, s(req, "id")?, s(req, "fingerprint")?)
                .map_err(msg)?;
            core.js.event("agents", Value::Null);
            Ok(Value::Null)
        }
        "agents_remove" => {
            let id = s(req, "id")?;
            core.agents.remove(PLUGIN, id).map_err(msg)?;
            let rest: Vec<String> = string_list(core, AGENTS_KEY)
                .into_iter()
                .filter(|a| a != id)
                .collect();
            set_settings(core, &[(AGENTS_KEY, json!(rest))])?;
            core.js.event("agents", Value::Null);
            Ok(Value::Null)
        }
        "agents_phone" => {
            let id = s(req, "id")?;
            let known = agents_json(core);
            if !known
                .as_array()
                .is_some_and(|l| l.iter().any(|a| a["id"] == id))
            {
                return Err(format!("нет агента {id}: nakama-host agents list"));
            }
            let mut list: Vec<String> = string_list(core, AGENTS_KEY)
                .into_iter()
                .filter(|a| a != id)
                .collect();
            if flag(req, "on") {
                list.push(id.to_string());
            }
            set_settings(core, &[(AGENTS_KEY, json!(list))])?;
            Ok(Value::Null)
        }
        "agents_all" => {
            set_settings(core, &[(ALL_AGENTS_KEY, json!(flag(req, "on")))])?;
            Ok(Value::Null)
        }
        "catalog" => Ok(json!(core.agents.catalog(PLUGIN, flag(req, "refresh")))),
        "install" => {
            let info = core
                .agents
                .install(
                    PLUGIN,
                    s(req, "id")?,
                    s(req, "tag")?,
                    opt(req, "envFile"),
                    &|p| {
                        if let Ok(v) = serde_json::to_value(p) {
                            log::info!("установка: {v}");
                        }
                    },
                )
                .map_err(msg)?;
            core.js.event("agents", Value::Null);
            Ok(json!(info))
        }
        "projects_list" => Ok(json!({
            "projects": projects(core),
            "all": core.settings.get(ALL_PROJECTS_KEY).unwrap_or(Value::Bool(false)),
        })),
        "projects_add" => {
            let path = project_dir(s(req, "path")?)?;
            let name = opt(req, "name").unwrap_or_else(|| {
                Path::new(&path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&path)
                    .to_string()
            });
            let mut list: Vec<Value> = projects(core)
                .into_iter()
                .filter(|p| p["path"] != path.as_str())
                .collect();
            let project = json!({ "path": path, "name": name, "folders": [path] });
            list.push(project.clone());
            set_settings(core, &[(PROJECTS_KEY, Value::Array(list))])?;
            Ok(project)
        }
        "projects_remove" => {
            let want = s(req, "path")?;
            let full = project_dir(want).unwrap_or_else(|_| want.to_string());
            let before = projects(core);
            let list: Vec<Value> = before
                .iter()
                .filter(|p| p["path"] != want && p["path"] != full.as_str())
                .cloned()
                .collect();
            if list.len() == before.len() {
                return Err(format!("нет проекта {want}: nakama-host projects list"));
            }
            set_settings(core, &[(PROJECTS_KEY, Value::Array(list))])?;
            Ok(Value::Null)
        }
        "projects_all" => {
            set_settings(core, &[(ALL_PROJECTS_KEY, json!(flag(req, "on")))])?;
            Ok(Value::Null)
        }
        "hermes_status" => Ok(json!(core.hermes.program().info())),
        "hermes_set_program" => Ok(json!(
            core.hermes
                .program()
                .set(s(req, "program")?.to_string())
                .map_err(msg)?
        )),
        "hermes_approve" => {
            core.hermes
                .program()
                .approve(s(req, "fingerprint")?)
                .map_err(msg)?;
            core.js.event("agents", Value::Null);
            Ok(Value::Null)
        }
        other => Err(format!("неизвестная операция {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn core() -> (tempfile::TempDir, std::sync::Arc<Core>) {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(&tmp.path().join("data"), false).unwrap();
        (tmp, core)
    }

    #[test]
    fn agents_and_projects_for_the_phone() {
        let (tmp, core) = core();
        let info = op(
            &core,
            &json!({"op": "agents_add", "name": "Alpha", "command": "sh", "args": ["-c", "true"]}),
        )
        .unwrap();
        let id = info["record"]["id"]
            .as_str()
            .map(str::to_string)
            .or_else(|| info["id"].as_str().map(str::to_string))
            .unwrap();
        let list = op(&core, &json!({"op": "agents_list"})).unwrap();
        assert_eq!(list[0]["approved"], false);
        assert_eq!(list[0]["phone"], false);
        let fp = list[0]["fingerprint"].as_str().unwrap().to_string();
        op(
            &core,
            &json!({"op": "agents_approve", "id": id, "fingerprint": fp}),
        )
        .unwrap();
        assert!(
            op(
                &core,
                &json!({"op": "agents_phone", "id": "nope", "on": true})
            )
            .is_err()
        );
        op(&core, &json!({"op": "agents_phone", "id": id, "on": true})).unwrap();
        let list = op(&core, &json!({"op": "agents_list"})).unwrap();
        assert_eq!(
            (list[0]["approved"].clone(), list[0]["phone"].clone()),
            (json!(true), json!(true))
        );

        let dir = tmp.path().join("work");
        std::fs::create_dir(&dir).unwrap();
        let p = op(
            &core,
            &json!({"op": "projects_add", "path": dir.to_str().unwrap()}),
        )
        .unwrap();
        assert_eq!(p["name"], "work");
        // Повтор той же папки не дублирует проект.
        op(
            &core,
            &json!({"op": "projects_add", "path": dir.to_str().unwrap(), "name": "Работа"}),
        )
        .unwrap();
        assert!(
            op(
                &core,
                &json!({"op": "projects_add", "path": "/no/such/dir"})
            )
            .is_err()
        );
        op(&core, &json!({"op": "projects_all", "on": true})).unwrap();

        // Записано в файл настроек сразу (служба не запущена), в формате окна.
        let text =
            std::fs::read_to_string(tmp.path().join("data/settings/plugins/agents.json")).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        let path = std::fs::canonicalize(&dir)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(v["phone.agents"], json!([id]));
        assert_eq!(
            v["phone.projects"],
            json!([{"path": path, "name": "Работа", "folders": [path]}])
        );
        assert_eq!(v["phone.allProjects"], true);

        op(&core, &json!({"op": "projects_remove", "path": path})).unwrap();
        assert!(op(&core, &json!({"op": "projects_remove", "path": path})).is_err());
        op(&core, &json!({"op": "agents_remove", "id": id})).unwrap();
        let v: Value = serde_json::from_str(
            &std::fs::read_to_string(tmp.path().join("data/settings/plugins/agents.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            (v["phone.agents"].clone(), v["phone.projects"].clone()),
            (json!([]), json!([]))
        );
    }

    #[test]
    fn phone_needs_connection_and_vault() {
        let (_tmp, core) = core();
        let e = op(
            &core,
            &json!({"op": "phone_enable", "vault": "x", "passphrase": "p"}),
        )
        .unwrap_err();
        assert!(e.contains("connect"), "{e}");
        let st = op(&core, &json!({"op": "status"})).unwrap();
        assert_eq!(st["phone"], Value::Null);
        assert_eq!(st["accounts"], json!([]));
    }
}
