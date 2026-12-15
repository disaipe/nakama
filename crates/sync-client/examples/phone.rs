//! «Телефон» из командной строки для проверки связи с телефоном (`docs/plans/agent-companion.md`)
//! без Android: второе устройство канала компаньона плагина `agents`.
//!
//! `cargo run -p sync-client --example phone -- <папка состояния>`; команды JSON по строке в stdin,
//! ответ JSON по строке в stdout (`{"ok":true,"data":…}` или `{"ok":false,"error":…}`):
//! `connect {url, code}`, `vaults`, `enable {vault | name, pass}` (name: новое хранилище), `sync`, `list {dir}`, `read {path}`,
//! `write {path, text}`, `remove {path}`, `disable`; живой канал: `listen` (слушать в фоне),
//! `live` (накопленные события с прошлого вызова), `unlisten`, `send {text}`. Секреты в памяти:
//! состояние живёт, пока жив процесс.

use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use sync_client::companion::Enable;
use sync_client::live::{LiveHandle, LiveIn};
use sync_client::secrets::Memory;
use sync_client::{Error, Manager};

const OWNER: &str = "agents";

struct Phone {
    m: Arc<Manager>,
    account: Option<String>,
    live: Option<LiveHandle>,
    /// События живого канала с прошлого `live` (время получения, мс).
    events: Arc<Mutex<Vec<Value>>>,
}

fn s<'a>(v: &'a Value, k: &str) -> Result<&'a str, Error> {
    v.get(k)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::new(sync_client::ErrorCode::Invalid, format!("нет поля {k}")))
}

impl Phone {
    fn account(&self) -> Result<&str, Error> {
        self.account
            .as_deref()
            .ok_or_else(|| Error::new(sync_client::ErrorCode::NotFound, "нет подключения"))
    }

    fn run(&mut self, cmd: &Value) -> Result<Value, Error> {
        match s(cmd, "op")? {
            "connect" => {
                let a = self
                    .m
                    .connect(s(cmd, "url")?, s(cmd, "code")?, "Телефон e2e")?;
                self.account = Some(a.id.clone());
                Ok(json!({ "account": a.id, "device": a.device_id }))
            }
            "vaults" => Ok(
                serde_json::to_value(self.m.remote_vaults(self.account()?)?).unwrap_or_default()
            ),
            "enable" => {
                let opt = |k: &str| cmd.get(k).and_then(Value::as_str).map(str::to_string);
                let st = self.m.companion_enable(
                    OWNER,
                    Enable {
                        account: self.account()?.to_string(),
                        vault: opt("vault"),
                        name: opt("name"),
                        passphrase: s(cmd, "pass")?.to_string(),
                        host: cmd.get("host").and_then(Value::as_bool).unwrap_or(false),
                    },
                )?;
                Ok(json!({ "binding": st.binding }))
            }
            "sync" => {
                let st = self.m.companion_status(OWNER)?.ok_or_else(|| {
                    Error::new(sync_client::ErrorCode::NotFound, "канал не включён")
                })?;
                let r = self.m.sync_now(&st.binding)?;
                Ok(
                    json!({ "downloaded": r.downloaded, "uploaded": r.uploaded, "deletedLocal": r.deleted_local }),
                )
            }
            "list" => Ok(json!(self.m.companion_list(
                OWNER,
                cmd.get("dir").and_then(Value::as_str).unwrap_or("")
            )?)),
            "read" => {
                let bytes = self.m.companion_read(OWNER, s(cmd, "path")?)?;
                Ok(bytes.map_or(Value::Null, |b| {
                    serde_json::from_slice(&b).unwrap_or(Value::Null)
                }))
            }
            "write" => Ok(json!(self.m.companion_write(
                OWNER,
                s(cmd, "path")?,
                s(cmd, "text")?.as_bytes()
            )?)),
            "remove" => Ok(json!(self.m.companion_remove(OWNER, s(cmd, "path")?)?)),
            "disable" => {
                self.live = None;
                self.m.companion_disable(OWNER)?;
                Ok(Value::Null)
            }
            "listen" => {
                let events = self.events.clone();
                self.live = Some(self.m.companion_live_listen(OWNER, move |ev: LiveIn| {
                    if matches!(ev, LiveIn::Ping) {
                        return;
                    }
                    let mut v = serde_json::to_value(&ev).unwrap_or_default();
                    v["at"] = json!(
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map_or(0, |d| d.as_millis() as u64)
                    );
                    events.lock().unwrap().push(v);
                }));
                Ok(Value::Null)
            }
            "live" => Ok(Value::Array(std::mem::take(
                &mut *self.events.lock().unwrap(),
            ))),
            "unlisten" => {
                self.live = None;
                Ok(Value::Null)
            }
            "send" => Ok(json!(self.m.companion_live_send(OWNER, s(cmd, "text")?)?)),
            op => Err(Error::new(
                sync_client::ErrorCode::Invalid,
                format!("неизвестная команда {op}"),
            )),
        }
    }
}

fn main() {
    let dir = std::env::args().nth(1).expect("папка состояния");
    let m = Manager::with_threads(
        Path::new(&dir),
        Box::new(Memory::default()),
        Box::new(|p: &Path| std::fs::remove_file(p)),
        Box::new(|_| {}),
        false,
    )
    .expect("состояние синхронизации");
    let mut phone = Phone {
        m,
        account: None,
        live: None,
        events: Arc::default(),
    };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(cmd) => match phone.run(&cmd) {
                Ok(data) => json!({ "ok": true, "data": data }),
                Err(e) => json!({ "ok": false, "error": e.message, "code": e.code }),
            },
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        };
        let _ = writeln!(out, "{reply}");
        let _ = out.flush();
    }
}
