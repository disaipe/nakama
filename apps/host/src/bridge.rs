//! Мост к логике JS: вызовы методов ядра от Node (`{id, cmd, args}` строкой в stdout Node),
//! ответы (`{id, ok}` / `{id, err}`) и события ядра (`{ev, data}`) строками в его stdin.
//!
//! Имена методов и аргументы те же, что у команд Tauri окна (`agents_*`, `hermes_*`,
//! `companion_*`, `sync_*`): логика плагина одинакова в окне и в хосте. Канал событий Tauri
//! (`Channel`) здесь строка `events`: сообщения приходят событием `channel` с этим id. Плагин
//! всегда `agents` (бандл свой, но имя из аргументов не доверяется). Возможностей окна (диалоги,
//! буфер обмена, «открыть программой») у хоста нет: методы отвечают `denied` из самих крейтов.

use std::sync::Arc;

use base64::Engine as _;
use nakama_hermes::backend::{ConnectionSpec, LOCAL};
use serde::Serialize;
use serde_json::{Value, json};
use sync_client::live::LiveIn;
use sync_client::{Error as SyncError, ErrorCode as SyncCode};

use crate::core::{Core, PLUGIN};
use crate::preview;

type Out = Result<Value, Value>;

fn to<T: Serialize>(v: T) -> Out {
    serde_json::to_value(v).map_err(|e| json!({ "code": "io", "message": e.to_string() }))
}

fn fail<E: Serialize>(e: E) -> Value {
    serde_json::to_value(e).unwrap_or_else(|e| json!({ "code": "io", "message": e.to_string() }))
}

fn res<T: Serialize, E: Serialize>(r: Result<T, E>) -> Out {
    r.map_err(fail).and_then(to)
}

fn invalid(message: String) -> Value {
    json!({ "code": "invalid", "message": message })
}

fn s(args: &Value, key: &str) -> Result<String, Value> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid(format!("missing argument {key}")))
}

fn opt(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn val(args: &Value, key: &str) -> Value {
    args.get(key).cloned().unwrap_or(Value::Null)
}

fn conn(args: &Value) -> String {
    opt(args, "connection").unwrap_or_else(|| LOCAL.into())
}

/// Канал событий вызова: сообщения уходят Node этого поколения событием `channel`.
fn sink(
    core: &Arc<Core>,
    generation: u64,
    args: &Value,
) -> Result<impl Fn(Value) -> bool + Send + 'static, Value> {
    let channel = s(args, "events")?;
    let js = core.js.clone();
    Ok(move |message: Value| {
        js.send_to(
            Some(generation),
            &json!({ "ev": "channel", "channel": channel, "data": message }),
        )
    })
}

/// Выполнить вызов логики. Ошибки как у команд Tauri: `{code, message, …}`.
pub fn call(core: &Arc<Core>, generation: u64, cmd: &str, args: &Value) -> Out {
    let p = PLUGIN;
    let a = &core.agents;
    let h = &core.hermes;
    let m = &core.manager;
    match cmd {
        // ---------- агенты ACP (ctx.agents) ----------
        "agents_list" => to(a.agents(p)),
        "agents_save" => {
            let record =
                serde_json::from_value(val(args, "agent")).map_err(|e| invalid(e.to_string()))?;
            res(a.save(p, record))
        }
        "agents_remove" => res(a.remove(p, &s(args, "agent")?)),
        "agents_approve" => res(a.approve(p, &s(args, "agent")?, &s(args, "fingerprint")?)),
        "agents_check_env" => res(a.check_env(p, &s(args, "agent")?)),
        "agents_connect" => {
            let send = sink(core, generation, args)?;
            res(a.connect(p, &s(args, "agent")?, Box::new(send)))
        }
        "agents_status" => to(a.status(p, &s(args, "agent")?)),
        "agents_request" => res(a.request(
            p,
            &s(args, "agent")?,
            &s(args, "method")?,
            val(args, "params"),
            args.get("timeoutMs").and_then(Value::as_u64),
            opt(args, "ticket"),
        )),
        "agents_respond" => {
            res(a.respond(p, &s(args, "agent")?, &s(args, "id")?, val(args, "body")))
        }
        "agents_disconnect" => {
            a.disconnect(p, opt(args, "agent").as_deref());
            Ok(Value::Null)
        }
        "agents_busy" => to(a.busy()),
        "agents_pick_folder" => res(a.pick_folder(opt(args, "title"))),
        "agents_pick_files" => res(a.pick_files(p, opt(args, "title"))),
        "agents_clipboard_files" => res(a.clipboard_files(p)),
        "agents_clipboard_image" => res(a.clipboard_image()),
        "agents_list_dir" => res(a.files.list_dir(p, &s(args, "path")?)),
        "agents_read_image" => res(a.files.read_image(p, &s(args, "path")?)),
        "agents_read_text" => res(a.files.read_text(p, &s(args, "path")?)),
        "agents_save_file" => res(a.files.save_file(p, &s(args, "path")?, &s(args, "data")?)),
        "agents_open_file" => res(a.open_file(p, &s(args, "path")?)),
        "agents_open_folder" => res(a.open_folder(p, &s(args, "path")?)),
        "agents_catalog" => to(a.catalog(
            p,
            args.get("refresh")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        )),
        "agents_install" => {
            let send = sink(core, generation, args)?;
            res(a.install(
                p,
                &s(args, "id")?,
                &s(args, "tag")?,
                opt(args, "envFile"),
                &|progress| {
                    if let Ok(v) = serde_json::to_value(progress) {
                        send(v);
                    }
                },
            ))
        }
        "agents_uninstall" => res(a.uninstall(p, &s(args, "id")?)),
        "agents_skills" => res(nakama_acp::skills_report()),

        // ---------- Hermes (ctx.hermes) ----------
        "hermes_program" => to(h.program().info()),
        "hermes_set_program" => res(h.program().set(s(args, "program")?)),
        "hermes_approve" => res(h.program().approve(&s(args, "fingerprint")?)),
        "hermes_connections" => to(h.connections()),
        "hermes_save_connection" => {
            let spec: ConnectionSpec = serde_json::from_value(val(args, "connection"))
                .map_err(|e| invalid(e.to_string()))?;
            res(h.save_connection(spec))
        }
        "hermes_remove_connection" => res(h.remove_connection(&s(args, "id")?)),
        "hermes_approve_connection" => {
            res(h.approve_connection(&s(args, "id")?, &s(args, "fingerprint")?))
        }
        "hermes_sign_out" => res(h.sign_out(&s(args, "connection")?)),
        "hermes_ssh_hosts" => to(nakama_hermes::ssh_hosts()),
        "hermes_connect" => {
            let send = sink(core, generation, args)?;
            res(h.connect(p, &conn(args), opt(args, "profile"), Box::new(send)))
        }
        "hermes_status" => to(h.status(p, &conn(args), opt(args, "profile"))),
        "hermes_request" => res(h.request(
            p,
            &conn(args),
            opt(args, "profile"),
            &s(args, "method")?,
            val(args, "params"),
            args.get("timeoutMs").and_then(Value::as_u64),
        )),
        "hermes_respond" => res(h.respond(
            p,
            &conn(args),
            opt(args, "profile"),
            val(args, "id"),
            val(args, "body"),
        )),
        "hermes_pick_files" => res(h.pick_files(p, opt(args, "title"))),
        "hermes_pick_folder" => res(h.pick_folder(opt(args, "title"))),
        "hermes_clipboard_files" => res(h.clipboard_files(p)),
        "hermes_clipboard_image" => res(h.clipboard_image()),
        "hermes_read_image" => res(h.read_image(
            p,
            &conn(args),
            opt(args, "profile").as_deref(),
            &s(args, "path")?,
        )),
        "hermes_read_preview" => res(h.read_preview(
            &conn(args),
            opt(args, "profile").as_deref(),
            &s(args, "path")?,
        )),
        "hermes_resolve_path" => res(h.resolve_path(
            p,
            &conn(args),
            opt(args, "profile"),
            opt(args, "session").as_deref(),
            &s(args, "path")?,
        )),
        "hermes_read_text" => res(h.read_text(
            p,
            &conn(args),
            opt(args, "profile"),
            opt(args, "session").as_deref(),
            &s(args, "path")?,
        )),
        "hermes_list_dirs" => res(h.list_dirs(
            &s(args, "connection")?,
            opt(args, "profile").as_deref(),
            &s(args, "path")?,
        )),
        "hermes_default_cwd" => {
            res(h.default_cwd(&s(args, "connection")?, opt(args, "profile").as_deref()))
        }
        "hermes_open_file" => res(h.open_file(&s(args, "path")?)),
        "hermes_open_folder" => res(h.open_folder(&s(args, "path")?)),
        "hermes_disconnect" => {
            let which = if args.get("all").and_then(Value::as_bool).unwrap_or(false) {
                None
            } else {
                Some((conn(args), opt(args, "profile")))
            };
            h.disconnect(p, which);
            Ok(Value::Null)
        }

        // ---------- синхронизация и канал компаньона (ctx.sync, ctx.companion) ----------
        "sync_device_name" => to(core.host_name()),
        "sync_accounts" => res(m.accounts()),
        "companion_status" => res(m.companion_status(p)),
        "companion_read" => {
            let path = s(args, "path")?;
            let bytes = m.companion_read(p, &path).map_err(fail)?;
            match bytes {
                None => Ok(Value::Null),
                Some(b) => String::from_utf8(b).map(Value::String).map_err(|_| {
                    fail(SyncError::new(
                        SyncCode::Invalid,
                        format!("не UTF-8: {path}"),
                    ))
                }),
            }
        }
        "companion_write" => {
            res(m.companion_write(p, &s(args, "path")?, s(args, "text")?.as_bytes()))
        }
        "companion_remove" => res(m.companion_remove(p, &s(args, "path")?)),
        "companion_list" => res(m.companion_list(p, &opt(args, "dir").unwrap_or_default())),
        "companion_sync" => res(m.companion_sync(p)),
        "companion_live_supported" => res(m.companion_live_supported(p)),
        "companion_live_send" => res(m.companion_live_send(p, &s(args, "text")?)),
        "companion_live_listen" => {
            let on = args.get("on").and_then(Value::as_bool).unwrap_or(false);
            let mut slots = core.live.lock().unwrap_or_else(|e| e.into_inner());
            slots.remove(p);
            if on {
                let js = core.js.clone();
                let handle = m.companion_live_listen(p, move |event| {
                    if matches!(event, LiveIn::Ping) {
                        return;
                    }
                    if let Ok(v) = serde_json::to_value(&event) {
                        js.send_to(
                            Some(generation),
                            &json!({ "ev": "live", "plugin": PLUGIN, "data": v }),
                        );
                    }
                });
                slots.insert(p.to_string(), handle);
            }
            Ok(Value::Null)
        }
        // Включение и выключение связи: только командной строкой (`phone enable|disable`).
        "companion_enable" | "companion_disable" => Err(fail(SyncError::new(
            SyncCode::Denied,
            "связь с телефоном включается командой nakama-host phone enable",
        ))),

        // ---------- настройки и состояние вида ----------
        "settings_load" => {
            let doc = if opt(args, "doc").as_deref() == Some("state") {
                &core.state
            } else {
                &core.settings
            };
            Ok(Value::Object(doc.all()))
        }
        "settings_set" | "state_set" => {
            let doc = if cmd == "state_set" {
                &core.state
            } else {
                &core.settings
            };
            doc.set(&s(args, "key")?, args.get("value").cloned());
            Ok(Value::Null)
        }

        // ---------- копии картинок ----------
        "media_preview" => {
            let data = base64::engine::general_purpose::STANDARD
                .decode(s(args, "data")?)
                .map_err(|e| invalid(e.to_string()))?;
            let edge = args
                .get("edge")
                .and_then(Value::as_u64)
                .map_or(preview::PREVIEW_EDGE, |e| e.clamp(16, 4096) as u32);
            preview::preview(&data, edge)
                .map_err(|e| json!({ "code": "invalid", "message": e }))
                .and_then(to)
        }

        // ---------- сведения о хосте ----------
        "host_info" => Ok(json!({
            "name": core.host_name(),
            "data": core.data.display().to_string(),
            "version": env!("CARGO_PKG_VERSION"),
        })),
        _ => Err(json!({ "code": "invalid", "message": format!("unknown method {cmd}") })),
    }
}
