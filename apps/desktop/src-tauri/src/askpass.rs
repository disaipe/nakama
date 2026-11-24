//! Запросы `ssh` (пароль, passphrase ключа, подтверждение ключа сервера) — через
//! `SSH_ASKPASS`, когда у хоста включено «Запоминать пароль».
//!
//! `ssh` запускает `SSH_ASKPASS` (это сам `nakama`: `main.rs` видит `NAKAMA_ASKPASS_SOCKET`
//! и работает помощником) с текстом запроса. Помощник передаёт запрос приложению через
//! unix-сокет `<папка данных>/askpass.sock` (права 0600) с токеном сеанса; приложение
//! отвечает сохранённым секретом из системного хранилища или спрашивает пользователя в
//! диалоге ядра (событие `terminal://askpass`, ответ — `terminal_askpass_reply`).
//!
//! Секрет не попадает ни в аргументы, ни в файлы, ни в плагин: его видят только диалог
//! ядра, системное хранилище и `ssh`. Сохранённый секрет отдаётся один раз на запрос
//! сеанса: `ssh` спросил снова (секрет не подошёл) — спрашиваем пользователя.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::sync::secrets::Secrets;

pub const SOCKET_ENV: &str = "NAKAMA_ASKPASS_SOCKET";
pub const TOKEN_ENV: &str = "NAKAMA_ASKPASS_TOKEN";
/// Сколько ждать ответа пользователя.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Что спрашивает `ssh`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// Пароль или passphrase — можно запомнить.
    Secret,
    /// Одноразовый код и прочие вопросы — вводится, не запоминается.
    Code,
    /// «Are you sure you want to continue connecting (yes/no/[fingerprint])?»
    Confirm,
}

pub fn kind_of(prompt: &str) -> Kind {
    let p = prompt.to_lowercase();
    if p.contains("(yes/no") {
        Kind::Confirm
    } else if p.contains("password") || p.contains("passphrase") {
        Kind::Secret
    } else {
        Kind::Code
    }
}

/// Событие для диалога ядра.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub request: String,
    pub plugin: String,
    /// Подпись хоста (alias или название своего хоста).
    pub host: String,
    pub prompt: String,
    pub kind: Kind,
}

struct Ctx {
    plugin: String,
    target: String,
    host: String,
    /// Сколько раз уже спрашивали каждый запрос в этом сеансе.
    asked: HashMap<String, u32>,
}

/// Запоминаемые хосты и имена сохранённых секретов (сами секреты — в хранилище).
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct Remembered {
    /// Хосты (`config:<alias>`, `saved:<id>`), для которых включено «Запоминать».
    #[serde(default)]
    pub targets: BTreeSet<String>,
    /// Хост → запросы, на которые сохранён ответ.
    #[serde(default)]
    pub stored: BTreeMap<String, BTreeSet<String>>,
}

/// Ответ диалога: текст и «запомнить»; `None` — отмена.
type Reply = Option<(String, bool)>;

pub type OnAsk = Box<dyn Fn(Ask) + Send + Sync>;
pub type OnStore = Box<dyn Fn(&Remembered) + Send + Sync>;

pub struct Askpass {
    socket: PathBuf,
    secrets: Box<dyn Secrets>,
    sessions: Mutex<HashMap<String, Ctx>>,
    waiting: Mutex<HashMap<String, Sender<Reply>>>,
    remembered: Mutex<Remembered>,
    on_ask: OnAsk,
    on_store: OnStore,
}

fn token() -> String {
    sync_proto::hex(&sync_proto::random_bytes::<16>())
}

/// Имя записи в хранилище: хост и текст запроса одной строкой (видно в KWallet / Seahorse).
fn secret_name(target: &str, prompt: &str) -> String {
    let prompt: String = prompt
        .trim()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    format!("ssh:{target}:{prompt}")
}

impl Askpass {
    /// Слушать сокет в отдельном потоке.
    pub fn start(
        dir: &Path,
        secrets: Box<dyn Secrets>,
        remembered: Remembered,
        on_ask: OnAsk,
        on_store: OnStore,
    ) -> std::io::Result<Arc<Self>> {
        let socket = dir.join("askpass.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket)?;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
        let me = Arc::new(Self {
            socket,
            secrets,
            sessions: Mutex::new(HashMap::new()),
            waiting: Mutex::new(HashMap::new()),
            remembered: Mutex::new(remembered),
            on_ask,
            on_store,
        });
        let server = me.clone();
        std::thread::Builder::new()
            .name("askpass".into())
            .spawn(move || {
                for conn in listener.incoming().flatten() {
                    let s = server.clone();
                    let _ = std::thread::Builder::new()
                        .name("askpass-req".into())
                        .spawn(move || s.serve(conn));
                }
            })?;
        Ok(me)
    }

    #[cfg(test)]
    pub fn remembered(&self) -> Remembered {
        self.remembered.lock().unwrap().clone()
    }

    pub fn is_remembered(&self, target: &str) -> bool {
        self.remembered.lock().unwrap().targets.contains(target)
    }

    /// Включить или выключить «Запоминать»; выключили — сохранённые секреты удаляются.
    pub fn set_remember(&self, target: &str, on: bool) -> Result<(), String> {
        let mut r = self.remembered.lock().unwrap();
        if on {
            r.targets.insert(target.to_string());
        } else {
            r.targets.remove(target);
            for prompt in r.stored.remove(target).unwrap_or_default() {
                self.secrets.delete(&secret_name(target, &prompt))?;
            }
        }
        (self.on_store)(&r);
        Ok(())
    }

    /// Хост удалён — забыть всё о нём.
    pub fn forget(&self, target: &str) {
        let _ = self.set_remember(target, false);
    }

    /// Переменные окружения `ssh` для сеанса (`None` — у хоста не включено «Запоминать»).
    pub fn env_for(&self, plugin: &str, target: &str, host: &str) -> Option<Vec<(String, String)>> {
        if !self.is_remembered(target) {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        let token = token();
        self.sessions.lock().unwrap().insert(
            token.clone(),
            Ctx {
                plugin: plugin.to_string(),
                target: target.to_string(),
                host: host.to_string(),
                asked: HashMap::new(),
            },
        );
        Some(vec![
            ("SSH_ASKPASS".into(), exe.display().to_string()),
            ("SSH_ASKPASS_REQUIRE".into(), "force".into()),
            (SOCKET_ENV.into(), self.socket.display().to_string()),
            (TOKEN_ENV.into(), token),
        ])
    }

    /// Сеанс закончился — его токен больше не принимается.
    pub fn end(&self, env: &[(String, String)]) {
        if let Some((_, t)) = env.iter().find(|(k, _)| k == TOKEN_ENV) {
            self.sessions.lock().unwrap().remove(t);
        }
    }

    /// Ответ пользователя из диалога: `None` — отмена.
    pub fn reply(&self, request: &str, answer: Option<String>, remember: bool) {
        if let Some(tx) = self.waiting.lock().unwrap().remove(request) {
            let _ = tx.send(answer.map(|a| (a, remember)));
        }
    }

    fn serve(&self, conn: UnixStream) {
        let _ = conn.set_read_timeout(Some(Duration::from_secs(5)));
        let mut line = String::new();
        if BufReader::new(&conn).read_line(&mut line).is_err() {
            return;
        }
        let Ok(req) = serde_json::from_str::<Request>(&line) else {
            return;
        };
        let answer = self.answer(&req.token, &req.prompt);
        let mut w = &conn;
        let _ = writeln!(w, "{}", serde_json::json!({ "answer": answer }));
    }

    fn answer(&self, token: &str, prompt: &str) -> Option<String> {
        let (plugin, target, host, first) = {
            let mut sessions = self.sessions.lock().unwrap();
            let ctx = sessions.get_mut(token)?;
            let n = ctx.asked.entry(prompt.to_string()).or_default();
            *n += 1;
            (
                ctx.plugin.clone(),
                ctx.target.clone(),
                ctx.host.clone(),
                *n == 1,
            )
        };
        let kind = kind_of(prompt);
        let name = secret_name(&target, prompt);
        if kind == Kind::Secret
            && first
            && let Ok(Some(saved)) = self.secrets.get(&name)
        {
            return Some(saved);
        }
        let request = token_short();
        let (tx, rx) = channel();
        self.waiting.lock().unwrap().insert(request.clone(), tx);
        (self.on_ask)(Ask {
            request: request.clone(),
            plugin,
            host,
            prompt: prompt.to_string(),
            kind,
        });
        let got = rx.recv_timeout(ANSWER_TIMEOUT).ok().flatten();
        self.waiting.lock().unwrap().remove(&request);
        let (answer, remember) = got?;
        if kind == Kind::Secret && remember {
            if let Err(e) = self.secrets.set(&name, &answer) {
                log::warn!("askpass: keyring: {e}");
                return Some(answer);
            }
            let mut r = self.remembered.lock().unwrap();
            r.stored
                .entry(target)
                .or_default()
                .insert(prompt.to_string());
            (self.on_store)(&r);
        }
        Some(answer)
    }
}

fn token_short() -> String {
    sync_proto::hex(&sync_proto::random_bytes::<8>())
}

#[derive(Deserialize)]
struct Request {
    token: String,
    prompt: String,
}

/// `nakama` запущен как `SSH_ASKPASS`: передать запрос приложению, ответ — в stdout.
/// `None` — это обычный запуск приложения.
pub fn helper() -> Option<i32> {
    let socket = std::env::var_os(SOCKET_ENV)?;
    let token = std::env::var(TOKEN_ENV).ok()?;
    let prompt = std::env::args().nth(1).unwrap_or_default();
    let run = || -> Option<String> {
        let mut conn = UnixStream::connect(&socket).ok()?;
        writeln!(
            conn,
            "{}",
            serde_json::json!({ "token": token, "prompt": prompt })
        )
        .ok()?;
        let mut line = String::new();
        BufReader::new(&conn).read_line(&mut line).ok()?;
        let v: serde_json::Value = serde_json::from_str(&line).ok()?;
        v.get("answer")?.as_str().map(str::to_string)
    };
    Some(match run() {
        Some(answer) => {
            println!("{answer}");
            0
        }
        None => 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::secrets::Memory;

    #[test]
    fn kinds() {
        assert_eq!(kind_of("user@host's password: "), Kind::Secret);
        assert_eq!(kind_of("Enter passphrase for key '/k': "), Kind::Secret);
        assert_eq!(
            kind_of("Are you sure you want to continue connecting (yes/no/[fingerprint])? "),
            Kind::Confirm
        );
        assert_eq!(kind_of("Verification code: "), Kind::Code);
    }

    /// Запрос, как его шлёт помощник.
    fn ask(socket: &Path, token: &str, prompt: &str) -> Option<String> {
        let mut conn = UnixStream::connect(socket).unwrap();
        writeln!(
            conn,
            "{}",
            serde_json::json!({ "token": token, "prompt": prompt })
        )
        .unwrap();
        let mut line = String::new();
        BufReader::new(&conn).read_line(&mut line).unwrap();
        let v: serde_json::Value = serde_json::from_str(&line).unwrap();
        v["answer"].as_str().map(str::to_string)
    }

    #[test]
    fn remembers_secret_and_asks_again_when_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let asks: Arc<Mutex<Vec<Ask>>> = Arc::default();
        let stored: Arc<Mutex<Option<Remembered>>> = Arc::default();
        let (a, s) = (asks.clone(), stored.clone());
        let ap = Askpass::start(
            dir.path(),
            Box::new(Memory::default()),
            Remembered::default(),
            Box::new(move |q| a.lock().unwrap().push(q)),
            Box::new(move |r| *s.lock().unwrap() = Some(r.clone())),
        )
        .unwrap();
        let mode = std::fs::metadata(dir.path().join("askpass.sock"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        // «Запоминать» не включено — askpass не нужен.
        assert!(ap.env_for("terminal", "config:h", "h").is_none());
        ap.set_remember("config:h", true).unwrap();
        let env = ap.env_for("terminal", "config:h", "h").unwrap();
        let token = env.iter().find(|(k, _)| k == TOKEN_ENV).unwrap().1.clone();
        let socket = dir.path().join("askpass.sock");

        // Чужой токен — отказ без диалога.
        assert_eq!(ask(&socket, "bad", "pw: "), None);

        // Первый раз — диалог; пользователь отвечает и просит запомнить.
        let answer_next = |ap: Arc<Askpass>,
                           asks: Arc<Mutex<Vec<Ask>>>,
                           n: usize,
                           value: Option<&'static str>| {
            std::thread::spawn(move || {
                for _ in 0..200 {
                    if let Some(q) = asks.lock().unwrap().get(n).cloned() {
                        ap.reply(&q.request, value.map(str::to_string), true);
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            })
        };
        let t = answer_next(ap.clone(), asks.clone(), 0, Some("s3cret"));
        assert_eq!(
            ask(&socket, &token, "u@h's password: ").as_deref(),
            Some("s3cret")
        );
        t.join().unwrap();
        assert_eq!(asks.lock().unwrap()[0].kind, Kind::Secret);
        assert_eq!(asks.lock().unwrap()[0].host, "h");
        let r = stored.lock().unwrap().clone().unwrap();
        assert!(r.stored["config:h"].contains("u@h's password: "));

        // Новый сеанс: сохранённый секрет отдаётся без диалога.
        let env2 = ap.env_for("terminal", "config:h", "h").unwrap();
        let token2 = env2.iter().find(|(k, _)| k == TOKEN_ENV).unwrap().1.clone();
        assert_eq!(
            ask(&socket, &token2, "u@h's password: ").as_deref(),
            Some("s3cret")
        );
        assert_eq!(asks.lock().unwrap().len(), 1);
        // ssh спросил снова (не подошёл) — диалог; отмена.
        let t = answer_next(ap.clone(), asks.clone(), 1, None);
        assert_eq!(ask(&socket, &token2, "u@h's password: "), None);
        t.join().unwrap();

        // Сеанс закончился — токен не принимается.
        ap.end(&env2);
        assert_eq!(ask(&socket, &token2, "u@h's password: "), None);

        // Выключили «Запоминать» — секреты удалены.
        ap.set_remember("config:h", false).unwrap();
        assert!(ap.remembered().stored.is_empty());
        assert!(
            ap.secrets
                .get(&secret_name("config:h", "u@h's password: "))
                .unwrap()
                .is_none()
        );
    }
}
