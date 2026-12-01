//! Подключения к Hermes: этот компьютер, SSH-хост и адрес dashboard.
//!
//! **Этот компьютер**: `hermes gateway attach` (`mod.rs`, `system_attach`).
//!
//! **SSH**: так же, как этот компьютер: `ssh <alias> bash -s` выполняет на хосте
//! `hermes [-p <профиль>] gateway attach --json` (только присоединиться: gateway хоста nakama не
//! запускает и не перезапускает), `ssh -N -L` пробрасывает порт его loopback-листенера сюда, и
//! ядро подключается тем же протоколом `hermes-gateway-v1` с одноразовым тикетом. Вход: только
//! ключом или ssh-agent (`BatchMode`), alias только из `~/.ssh/config`. Процессы `ssh`
//! с `PR_SET_PDEATHSIG` из потока-хранителя.
//!
//! Старый Hermes без `gateway attach` работает как Hermes Desktop: свой `hermes serve --isolated` на
//! loopback хоста с одноразовым ключом сессии (вторая строка stdin, не argv). Его `/api/ws`:
//! прежний протокол: список сессий читается, история и создание недоступны (плашка «устарел»).
//! Процесс живёт, пока открыт stdin первого `ssh`; конец stdin останавливает `serve`.
//!
//! Файлы хоста (картинки, превью, папки) у SSH ядро читает короткими командами по тому же SSH
//! (`file_script`): REST gateway хоста без входа в dashboard их не отдаёт.
//!
//! **Адрес**: `hermes dashboard` с входом по логину и паролю: `POST /auth/password-login`
//! даёт сессию (cookie), перед каждым подключением одноразовый тикет `POST /api/auth/ws-ticket`.
//! Пароль в системном хранилище секретов, его спрашивает диалог ядра.
//!
//! У «адреса» ядро ходит к файлам хоста через тот же сервер (`Http`):
//! `/api/fs/read-data-url`, `/api/fs/read-text`, `/api/fs/list`, `/api/fs/default-cwd`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::conn::{Endpoint, PROTOCOL};
use super::{ErrorCode, HermesError, Result};
use crate::ssh::SshConfig;
use crate::sync::secrets::Secrets;

/// Подключение «этот компьютер»: есть всегда, удалить нельзя.
pub const LOCAL: &str = "local";
/// Сколько ждать запуска `hermes serve` на хосте (холодный старт на слабом хосте: десятки секунд).
const SERVE_TIMEOUT: Duration = Duration::from_secs(120);
/// Сколько ждать проброса порта.
const FORWARD_TIMEOUT: Duration = Duration::from_secs(20);
/// Срок запросов к HTTP-серверу Hermes.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
/// Сколько ждать `hermes gateway attach` на хосте (холодный запуск Python на слабом хосте).
const REMOTE_ATTACH_TIMEOUT: Duration = Duration::from_secs(75);
/// Срок команды чтения файла хоста.
const FILE_TIMEOUT: Duration = Duration::from_secs(30);
/// Сколько папок отдавать из одной.
const DIRS_MAX: usize = 5000;

// ---------- описание подключения ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Target {
    Local,
    /// Хост из `~/.ssh/config`; `program`: `hermes` на хосте (пусто: найти самому).
    Ssh {
        host: String,
        #[serde(default)]
        program: String,
    },
    /// Адрес dashboard (`https://host:9119`) и пользователь.
    Url {
        url: String,
        #[serde(default)]
        username: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSpec {
    /// Пустой при создании: id выдаёт Rust.
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub target: Target,
}

fn invalid(message: impl Into<String>) -> HermesError {
    HermesError::new(ErrorCode::Invalid, message)
}

fn plain(text: &str, max: usize) -> bool {
    text.len() <= max && !text.chars().any(char::is_control)
}

/// Адрес dashboard: `http(s)://хост[:порт][/префикс]` без запроса, якоря и пароля в адресе.
pub fn normalize_url(raw: &str) -> Result<String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| invalid("bad Hermes address"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid(
            "the Hermes address must be http(s)://host[:port] without a password",
        ));
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

impl ConnectionSpec {
    pub fn local() -> Self {
        Self {
            id: LOCAL.into(),
            name: String::new(),
            target: Target::Local,
        }
    }

    pub fn remote(&self) -> bool {
        !matches!(self.target, Target::Local)
    }

    /// Проверить и привести поля (адрес к одному виду). `hosts`: alias'ы `~/.ssh/config`.
    pub fn validate(&mut self, hosts: &[String]) -> Result<()> {
        self.name = self.name.trim().to_string();
        if self.name.is_empty() || !plain(&self.name, 80) {
            return Err(invalid("bad connection name"));
        }
        match &mut self.target {
            Target::Local => return Err(invalid("there is only one local connection")),
            Target::Ssh { host, program } => {
                *host = host.trim().to_string();
                *program = program.trim().to_string();
                if !hosts.iter().any(|h| h == host) {
                    return Err(invalid("the host is not in ~/.ssh/config"));
                }
                if !plain(program, 1024) || program.contains(['\'', '"', '`', '$', '\\']) {
                    return Err(invalid("bad program path"));
                }
            }
            Target::Url { url, username } => {
                *url = normalize_url(url)?;
                *username = username.trim().to_string();
                if username.is_empty() || !plain(username, 128) {
                    return Err(invalid("bad user name"));
                }
            }
        }
        Ok(())
    }

    /// Что одобряет пользователь: куда ходит ядро и что там запускает (имя не входит).
    pub fn fingerprint(&self) -> String {
        let text = match &self.target {
            Target::Local => "local".to_string(),
            Target::Ssh { host, program } => format!("ssh\0{host}\0{program}"),
            Target::Url { url, username } => format!("url\0{url}\0{username}"),
        };
        sync_proto::content_hash(text.as_bytes())
    }
}

// ---------- HTTP-сервер Hermes ----------

/// HTTP-сервер Hermes удалённого подключения (файлы хоста, версия).
#[derive(Clone)]
pub struct Http {
    base: String,
    /// Cookie входа в dashboard.
    cookie: String,
}

impl std::fmt::Debug for Http {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Http").field("base", &self.base).finish()
    }
}

fn client(timeout: Duration) -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client")
}

fn http_error(path: &str, status: reqwest::StatusCode, body: &str) -> HermesError {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["detail"].as_str().map(String::from))
        .unwrap_or_default();
    let code = match status.as_u16() {
        401 => ErrorCode::NotApproved,
        403 => ErrorCode::Denied,
        404 => ErrorCode::NotFound,
        _ => ErrorCode::Gateway,
    };
    let detail = if detail.is_empty() {
        String::new()
    } else {
        format!(": {}", detail.chars().take(200).collect::<String>())
    };
    HermesError::new(code, format!("{path}: HTTP {}{detail}", status.as_u16()))
}

impl Http {
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        client(HTTP_TIMEOUT)
            .request(method, format!("{}{path}", self.base))
            .header(reqwest::header::COOKIE, &self.cookie)
    }

    pub fn get_json(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let resp = self
            .request(reqwest::Method::GET, path)
            .query(query)
            .send()
            .map_err(|e| HermesError::new(ErrorCode::Disconnected, format!("{path}: {e}")))?;
        let status = resp.status();
        let body = resp
            .text()
            .map_err(|e| HermesError::new(ErrorCode::Io, format!("{path}: {e}")))?;
        if !status.is_success() {
            return Err(http_error(path, status, &body));
        }
        serde_json::from_str(&body)
            .map_err(|_| HermesError::new(ErrorCode::Gateway, format!("{path}: not JSON")))
    }
}

/// Версия Hermes по открытому `GET /api/status` (без входа); нет ответа: `None`.
pub fn server_version(base: &str) -> Option<String> {
    let resp = client(Duration::from_secs(5))
        .get(format!("{base}/api/status"))
        .send()
        .ok()?;
    let v: Value = resp.json().ok()?;
    v["version"].as_str().map(String::from)
}

// ---------- подключения ----------

/// `profile` для запросов HTTP-сервера Hermes (`None`: по умолчанию).
fn profile_query<'a>(
    path: Option<&'a str>,
    profile: Option<&'a str>,
) -> Vec<(&'static str, &'a str)> {
    path.map(|p| ("path", p))
        .into_iter()
        .chain(profile.map(|p| ("profile", p)))
        .collect()
}

/// Как ядро получает адрес и тикет gateway и ходит к файлам хоста. Файлы по умолчанию:
/// через HTTP-сервер Hermes (`get_json`, правила Hermes: папка Hermes и рабочие папки сессий).
pub trait Backend: Send + Sync {
    fn attach(&self, profile: Option<&str>) -> Result<Endpoint>;
    /// `GET` к HTTP-серверу Hermes (только удалённые подключения: файлы хоста).
    fn get_json(&self, path: &str, query: &[(&str, &str)]) -> Result<Value>;
    /// Остановить своё на хосте (`serve`, проброс); следующий `attach` запустит снова.
    fn stop(&self);

    /// Картинка на хосте как `data:image/…` (расширение уже проверено).
    fn read_image(&self, path: &str, profile: Option<&str>) -> Result<String> {
        let v = self.get_json("/api/fs/read-data-url", &profile_query(Some(path), profile))?;
        v["dataUrl"]
            .as_str()
            .filter(|u| u.starts_with("data:image/"))
            .map(String::from)
            .ok_or_else(|| HermesError::new(ErrorCode::Denied, "not an image"))
    }

    /// HTML-превью на хосте как текст (расширение уже проверено).
    fn read_html(&self, path: &str, profile: Option<&str>) -> Result<String> {
        let v = self.get_json("/api/fs/read-text", &profile_query(Some(path), profile))?;
        if v["truncated"] == true || v["binary"] == true {
            return Err(HermesError::new(
                ErrorCode::Invalid,
                "the preview is too large",
            ));
        }
        v["text"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| HermesError::new(ErrorCode::Gateway, "no text"))
    }

    /// Текстовый файл на хосте для просмотра (абсолютный путь). HTTP-сервер Hermes пускает только
    /// в свои папки и рабочие папки сессий; `roots` он проверяет сам.
    fn read_text(
        &self,
        path: &str,
        profile: Option<&str>,
        _roots: &[String],
    ) -> Result<super::media::TextFile> {
        let v = self.get_json("/api/fs/read-text", &profile_query(Some(path), profile))?;
        if v["binary"] == true {
            return Err(HermesError::new(ErrorCode::Invalid, "binary file"));
        }
        if v["truncated"] == true {
            return Err(HermesError::new(
                ErrorCode::Invalid,
                "the file is too large",
            ));
        }
        let text = v["text"]
            .as_str()
            .ok_or_else(|| HermesError::new(ErrorCode::Gateway, "no text"))?;
        Ok(super::media::TextFile {
            path: v["path"].as_str().unwrap_or(path).to_string(),
            text: text.to_string(),
        })
    }

    /// Папки внутри `path` на хосте: `{ path, dirs: [{ name, path }], error }`.
    fn list_dirs(&self, path: &str, profile: Option<&str>) -> Result<Value> {
        let v = self.get_json("/api/fs/list", &profile_query(Some(path), profile))?;
        let dirs: Vec<Value> = v["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| e["isDirectory"] == true)
            .map(|e| json!({ "name": e["name"], "path": e["path"] }))
            .collect();
        Ok(
            json!({ "path": path, "dirs": dirs, "error": v.get("error").cloned().unwrap_or(Value::Null) }),
        )
    }

    /// Рабочая папка по умолчанию на хосте.
    fn default_cwd(&self, profile: Option<&str>) -> Result<Option<String>> {
        let v = self.get_json("/api/fs/default-cwd", &profile_query(None, profile))?;
        Ok(v["cwd"].as_str().map(String::from))
    }
}

fn not_remote() -> HermesError {
    HermesError::new(
        ErrorCode::Denied,
        "this connection uses files of this computer",
    )
}

/// Этот компьютер: `attach`: `hermes gateway attach`.
pub struct LocalBackend(pub super::conn::Attach);

impl Backend for LocalBackend {
    fn attach(&self, profile: Option<&str>) -> Result<Endpoint> {
        (self.0)(profile)
    }
    fn get_json(&self, _path: &str, _query: &[(&str, &str)]) -> Result<Value> {
        Err(not_remote())
    }
    fn stop(&self) {}
}

// ---------- SSH ----------

/// 32 случайных байта в base64url: ключ сессии своего `serve`.
fn random_token() -> Result<String> {
    let mut buf = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| HermesError::new(ErrorCode::Io, format!("random: {e}")))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf))
}

/// Скрипт своего `serve` на хосте (старый Hermes; `bash -s`). Строка после скрипта: ключ сессии;
/// дальше stdin держится открытым: его конец (nakama закрыла соединение или упала) останавливает `serve`.
pub fn remote_script(program: &str) -> String {
    format!(
        concat!(
            "{find}",
            "read -r TOK; ",
            "L=$(mktemp \"${{TMPDIR:-/tmp}}/nakama-hermes.XXXXXX\") || exit 0; ",
            "HERMES_DESKTOP=1 HERMES_DASHBOARD_SESSION_TOKEN=\"$TOK\" \"$H\" serve --isolated ",
            "--host 127.0.0.1 --port 0 --skip-build </dev/null >\"$L\" 2>&1 & P=$!; ",
            "echo \"NAKAMA_PID $P\"; i=0; ",
            "while :; do p=$(grep -o 'HERMES_DASHBOARD_READY port=[0-9]*' \"$L\" | head -n 1); ",
            "if [ -n \"$p\" ]; then echo \"NAKAMA_READY ${{p##*=}}\"; break; fi; ",
            "if ! kill -0 $P 2>/dev/null; then echo \"NAKAMA_DIED $(tail -n 3 \"$L\" | tr '\\n' ' ' | cut -c1-300)\"; ",
            "rm -f \"$L\"; exit 0; fi; ",
            "i=$((i+1)); if [ $i -gt 240 ]; then echo NAKAMA_TIMEOUT; kill $P; rm -f \"$L\"; exit 0; fi; ",
            "sleep 0.5; done; ",
            "cat >/dev/null; kill $P 2>/dev/null; sleep 1; kill -9 $P 2>/dev/null; rm -f \"$L\"\n"
        ),
        find = find_hermes(program)
    )
}

/// Строка, которую печатает скрипт на хосте.
#[derive(Debug, PartialEq)]
pub enum ScriptLine {
    Ready(u16),
    NoHermes,
    Died(String),
    Timeout,
    /// Ответ `gateway attach --json` одной строкой.
    Attach(String),
    /// На хосте нет `gateway attach` (старый Hermes).
    NoAttach,
    /// `gateway attach` есть, но ничего не ответил.
    AttachFail,
    Other,
}

pub fn parse_script_line(line: &str) -> ScriptLine {
    let line = line.trim();
    if let Some(port) = line.strip_prefix("NAKAMA_READY ") {
        return port
            .trim()
            .parse()
            .map_or(ScriptLine::Other, ScriptLine::Ready);
    }
    if line == "NAKAMA_NOHERMES" {
        return ScriptLine::NoHermes;
    }
    if let Some(rest) = line.strip_prefix("NAKAMA_DIED") {
        return ScriptLine::Died(rest.trim().to_string());
    }
    if line == "NAKAMA_TIMEOUT" {
        return ScriptLine::Timeout;
    }
    if let Some(json) = line.strip_prefix("NAKAMA_ATTACH ") {
        return ScriptLine::Attach(json.to_string());
    }
    if line == "NAKAMA_NOATTACH" {
        return ScriptLine::NoAttach;
    }
    if line == "NAKAMA_ATTACHFAIL" {
        return ScriptLine::AttachFail;
    }
    ScriptLine::Other
}

/// argv `ssh` к alias'у: ключи ядра до `--`, команда после alias.
pub fn ssh_argv(
    config: &SshConfig,
    alias: &str,
    options: &[&str],
    command: &[&str],
) -> Vec<String> {
    let mut argv = config.argv(alias);
    let at = argv.iter().position(|a| a == "--").unwrap_or(argv.len());
    let mut opts: Vec<String> = [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-T",
    ]
    .iter()
    .chain(options)
    .map(|s| s.to_string())
    .collect();
    let tail = argv.split_off(at);
    argv.append(&mut opts);
    argv.extend(tail);
    argv.extend(command.iter().map(|s| s.to_string()));
    argv
}

/// Процесс `ssh`, который получит SIGTERM, если поток-хранитель (и nakama) умрёт.
fn spawn_ssh(argv: &[String], stdin: Stdio, stdout: Stdio) -> std::io::Result<Child> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .stdin(stdin)
        .stdout(stdout)
        .stderr(Stdio::piped())
        .env_remove("WEBKIT_DISABLE_COMPOSITING_MODE");
    // SAFETY: в дочернем процессе до exec только async-signal-safe prctl.
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    cmd.spawn()
}

/// Последние строки stderr `ssh` (причина отказа: ключ, хост, сеть).
fn stderr_tail(child: &mut Child) -> Arc<Mutex<Vec<String>>> {
    let lines = Arc::new(Mutex::new(Vec::new()));
    if let Some(err) = child.stderr.take() {
        let l = lines.clone();
        thread::spawn(move || {
            for line in BufReader::new(err)
                .lines()
                .map_while(std::result::Result::ok)
            {
                let mut l = l.lock().unwrap();
                l.push(line.chars().take(300).collect());
                if l.len() > 5 {
                    l.remove(0);
                }
            }
        });
    }
    lines
}

fn ssh_failed(what: &str, tail: &Mutex<Vec<String>>) -> HermesError {
    let tail = tail.lock().unwrap();
    let last = tail
        .iter()
        .rev()
        .find(|l| !l.trim().is_empty())
        .cloned()
        .unwrap_or_default();
    let detail = if last.is_empty() {
        String::new()
    } else {
        format!(": {last}")
    };
    HermesError::new(ErrorCode::Gateway, format!("{what}{detail}"))
}

fn free_port() -> Result<u16> {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| HermesError::new(ErrorCode::Io, format!("local port: {e}")))
}

/// Работающий туннель: проброс порта (и у старого Hermes свой `serve` на хосте).
struct Tunnel {
    /// Порт здесь и порт на хосте.
    port: u16,
    remote_port: u16,
    /// Ключ сессии своего `serve` (старый Hermes); у gateway `None`.
    token: Option<String>,
    alive: Arc<AtomicBool>,
    stop: mpsc::Sender<()>,
}

/// Запущенные процессы туннеля (живут в потоке-хранителе).
struct Running {
    serve: Option<Child>,
    stdin: Option<ChildStdin>,
    forward: Child,
}

impl Running {
    fn alive(&mut self) -> bool {
        self.serve
            .as_mut()
            .is_none_or(|s| matches!(s.try_wait(), Ok(None)))
            && matches!(self.forward.try_wait(), Ok(None))
    }

    fn shutdown(mut self) {
        // Конец stdin: скрипт на хосте останавливает `serve` и выходит сам.
        drop(self.stdin.take());
        let _ = self.forward.kill();
        let _ = self.forward.wait();
        if let Some(mut serve) = self.serve.take() {
            let until = Instant::now() + Duration::from_secs(5);
            while Instant::now() < until && matches!(serve.try_wait(), Ok(None)) {
                thread::sleep(Duration::from_millis(100));
            }
            let _ = serve.kill();
            let _ = serve.wait();
        }
    }
}

/// `ssh -N -L` с порта здесь на `remote_port` loopback хоста; ждёт, пока порт откроется.
fn start_forward(config: &SshConfig, host: &str, remote_port: u16) -> Result<(Child, u16)> {
    let port = free_port()?;
    let spec = format!("127.0.0.1:{port}:127.0.0.1:{remote_port}");
    let argv = ssh_argv(
        config,
        host,
        &["-N", "-o", "ExitOnForwardFailure=yes", "-L", &spec],
        &[],
    );
    let mut forward = spawn_ssh(&argv, Stdio::null(), Stdio::null())
        .map_err(|e| HermesError::new(ErrorCode::NotFound, format!("run ssh: {e}")))?;
    let forward_err = stderr_tail(&mut forward);
    let deadline = Instant::now() + FORWARD_TIMEOUT;
    loop {
        if TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300))
            .is_ok()
        {
            return Ok((forward, port));
        }
        if !matches!(forward.try_wait(), Ok(None)) || Instant::now() >= deadline {
            let _ = forward.kill();
            let _ = forward.wait();
            thread::sleep(Duration::from_millis(100));
            return Err(ssh_failed(
                &format!("ssh {host}: port forwarding failed"),
                &forward_err,
            ));
        }
        thread::sleep(Duration::from_millis(150));
    }
}

/// Старый Hermes: свой `serve` на хосте и проброс его порта.
fn start_serve(
    config: &SshConfig,
    host: &str,
    program: &str,
    token: &str,
) -> Result<(Running, u16, u16)> {
    let argv = ssh_argv(config, host, &[], &["bash", "-s"]);
    let mut serve = spawn_ssh(&argv, Stdio::piped(), Stdio::piped())
        .map_err(|e| HermesError::new(ErrorCode::NotFound, format!("run ssh: {e}")))?;
    let serve_err = stderr_tail(&mut serve);
    let mut stdin = serve.stdin.take().expect("piped stdin");
    let fail = |mut serve: Child, e: HermesError| {
        let _ = serve.kill();
        let _ = serve.wait();
        Err(e)
    };
    let script = remote_script(program);
    if let Err(e) = stdin
        .write_all(script.as_bytes())
        .and_then(|_| stdin.write_all(format!("{token}\n").as_bytes()))
        .and_then(|_| stdin.flush())
    {
        return fail(
            serve,
            ssh_failed(&format!("ssh {host} failed ({e})"), &serve_err),
        );
    }
    let stdout = serve.stdout.take().expect("piped stdout");
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout)
            .lines()
            .map_while(std::result::Result::ok)
        {
            if tx.send(parse_script_line(&line)).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + SERVE_TIMEOUT;
    let remote_port = loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(ScriptLine::Ready(p)) => break p,
            Ok(ScriptLine::NoHermes) => {
                return fail(serve, no_hermes(host));
            }
            Ok(ScriptLine::Died(tail)) => {
                return fail(
                    serve,
                    HermesError::new(
                        ErrorCode::Gateway,
                        format!("hermes serve on {host} stopped: {tail}"),
                    ),
                );
            }
            Ok(ScriptLine::Timeout) | Err(RecvTimeoutError::Timeout) => {
                return fail(
                    serve,
                    HermesError::new(
                        ErrorCode::Timeout,
                        format!("hermes serve on {host} did not start"),
                    ),
                );
            }
            Ok(_) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                // ssh вышел: нет входа по ключу, хост недоступен и т. п.
                let _ = serve.wait();
                thread::sleep(Duration::from_millis(100));
                return Err(ssh_failed(&format!("ssh {host} failed"), &serve_err));
            }
        }
    };
    match start_forward(config, host, remote_port) {
        Ok((forward, port)) => Ok((
            Running {
                serve: Some(serve),
                stdin: Some(stdin),
                forward,
            },
            port,
            remote_port,
        )),
        Err(e) => {
            drop(stdin);
            fail(serve, e)
        }
    }
}

fn no_hermes(host: &str) -> HermesError {
    HermesError::new(
        ErrorCode::NotFound,
        format!("Hermes is not installed on {host} (no hermes program)"),
    )
}

/// Ключи общего SSH-соединения для коротких команд (`attach`, файлы): одно соединение на хост
/// в `$XDG_RUNTIME_DIR/nakama-ssh` (папка только пользователя), живёт минуту после последней.
fn control_options() -> Vec<String> {
    let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").map(std::path::PathBuf::from) else {
        return Vec::new();
    };
    let dir = dir.join("nakama-ssh");
    if std::fs::create_dir_all(&dir).is_err() {
        return Vec::new();
    }
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    vec![
        "-o".into(),
        "ControlMaster=auto".into(),
        "-o".into(),
        format!("ControlPath={}/%C", dir.display()),
        "-o".into(),
        "ControlPersist=60".into(),
    ]
}

/// Короткая команда на хосте: `bash -s` со скриптом и строками ввода; ответ: stdout (не больше
/// `max` байт). ssh не смог войти: ошибка с причиной из stderr.
pub fn ssh_oneshot(
    config: &SshConfig,
    host: &str,
    script: &str,
    input: &[&str],
    timeout: Duration,
    max: usize,
) -> Result<Vec<u8>> {
    let control = control_options();
    let options: Vec<&str> = control.iter().map(String::as_str).collect();
    let argv = ssh_argv(config, host, &options, &["bash", "-s"]);
    let mut child = spawn_ssh(&argv, Stdio::piped(), Stdio::piped())
        .map_err(|e| HermesError::new(ErrorCode::NotFound, format!("run ssh: {e}")))?;
    let err = stderr_tail(&mut child);
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut text = String::from(script);
    for line in input {
        text.push_str(line);
        text.push('\n');
    }
    let _ = stdin.write_all(text.as_bytes());
    drop(stdin);
    let mut stdout = child.stdout.take().expect("piped stdout");
    let reader = thread::spawn(move || {
        let mut out = Vec::new();
        let _ = (&mut stdout).take(max as u64 + 1).read_to_end(&mut out);
        // Остаток не читаем: процесс завершится по сроку или сам.
        out
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let out = reader.join().unwrap_or_default();
    let Some(status) = status else {
        return Err(HermesError::new(
            ErrorCode::Timeout,
            format!("ssh {host}: no answer in time"),
        ));
    };
    if out.len() > max {
        return Err(HermesError::new(
            ErrorCode::Invalid,
            "the answer is too large",
        ));
    }
    if status.code() == Some(255) && out.is_empty() {
        thread::sleep(Duration::from_millis(50));
        return Err(ssh_failed(&format!("ssh {host} failed"), &err));
    }
    Ok(out)
}

/// Как найти `hermes` на хосте (как Hermes Desktop): указанная программа, PATH, PATH входа,
/// `~/.local/bin/hermes`. Нет: `NAKAMA_NOHERMES`.
fn find_hermes(program: &str) -> String {
    let program = program.replace('\'', "");
    format!(
        concat!(
            "H='{program}'; ",
            "if [ -z \"$H\" ]; then H=$(command -v hermes 2>/dev/null); ",
            "[ -n \"$H\" ] || H=$(bash -lc 'command -v hermes' 2>/dev/null </dev/null); ",
            "[ -n \"$H\" ] || H=\"$HOME/.local/bin/hermes\"; fi; ",
            "case \"$H\" in '~/'*) H=\"$HOME/${{H#??}}\";; esac; ",
            "[ -x \"$H\" ] || {{ echo NAKAMA_NOHERMES; exit 0; }}; "
        ),
        program = program
    )
}

/// Скрипт `gateway attach` на хосте: только присоединиться (без `--start`/`--recover`: gateway
/// хоста, например с ботами, nakama не запускает и не заменяет). Ответ: строка
/// `NAKAMA_ATTACH <json>`; нет такой команды (старый Hermes): `NAKAMA_NOATTACH`.
pub fn attach_script(program: &str, profile: Option<&str>) -> String {
    let profile = profile
        .filter(|p| super::valid_profile(p))
        .map(|p| format!("-p '{p}' "))
        .unwrap_or_default();
    format!(
        concat!(
            "{find}",
            "O=$(\"$H\" {profile}gateway attach --json </dev/null 2>/dev/null); ",
            "case \"$O\" in *'\"state\"'*) printf 'NAKAMA_ATTACH %s\\n' \"$(printf %s \"$O\" | tr -d '\\n')\";; ",
            "*) if \"$H\" gateway attach --help </dev/null >/dev/null 2>&1; then echo NAKAMA_ATTACHFAIL; ",
            "else echo NAKAMA_NOATTACH; fi;; esac\n"
        ),
        find = find_hermes(program),
        profile = profile
    )
}

/// Скрипт чтения файла хоста: путь: строка ввода; ответ: `NAKAMA_FILE <настоящий путь>` и
/// содержимое в base64 следующей строкой, иначе `NAKAMA_ERR <причина>`.
pub fn file_script(max: u64) -> String {
    format!(
        concat!(
            "IFS= read -r P; R=$(readlink -f -- \"$P\" 2>/dev/null); ",
            "if [ -z \"$R\" ] || [ ! -e \"$R\" ]; then echo 'NAKAMA_ERR not found'; exit 0; fi; ",
            "[ -f \"$R\" ] || {{ echo 'NAKAMA_ERR not a file'; exit 0; }}; ",
            "[ -r \"$R\" ] || {{ echo 'NAKAMA_ERR not readable'; exit 0; }}; ",
            "S=$(stat -c %s -- \"$R\"); [ \"$S\" -le {max} ] || {{ echo 'NAKAMA_ERR too large'; exit 0; }}; ",
            "printf 'NAKAMA_FILE %s\\n' \"$R\"; base64 -w0 -- \"$R\"; echo\n"
        ),
        max = max
    )
}

/// Скрипт списка папок хоста: путь: строка ввода; ответ: `NAKAMA_DIR <настоящий путь>` и имена
/// папок (и ссылок на папки) через NUL, иначе `NAKAMA_ERR <причина>`.
pub const DIRS_SCRIPT: &str = concat!(
    "IFS= read -r P; cd -- \"$P\" 2>/dev/null || { echo 'NAKAMA_ERR not a folder'; exit 0; }; ",
    "printf 'NAKAMA_DIR %s\\n' \"$(pwd -P)\"; ",
    "find . -mindepth 1 -maxdepth 1 \\( -type d -o \\( -type l -xtype d \\) \\) -printf '%f\\0' 2>/dev/null\n"
);

/// Домашняя папка на хосте: рабочая папка по умолчанию.
pub const HOME_SCRIPT: &str = "printf 'NAKAMA_HOME %s\\n' \"$HOME\"\n";

/// Ответ `file_script`: настоящий путь и байты.
pub fn parse_file_reply(out: &[u8]) -> Result<(String, Vec<u8>)> {
    let text = std::str::from_utf8(out)
        .map_err(|_| HermesError::new(ErrorCode::Gateway, "bad answer from the host"))?;
    let mut lines = text.lines();
    let head = lines.next().unwrap_or("");
    if let Some(reason) = head.strip_prefix("NAKAMA_ERR ") {
        let code = if reason == "not found" {
            ErrorCode::NotFound
        } else {
            ErrorCode::Invalid
        };
        return Err(HermesError::new(code, reason.to_string()));
    }
    let real = head
        .strip_prefix("NAKAMA_FILE ")
        .ok_or_else(|| HermesError::new(ErrorCode::Gateway, "bad answer from the host"))?;
    let data = base64::engine::general_purpose::STANDARD
        .decode(lines.next().unwrap_or("").trim())
        .map_err(|_| HermesError::new(ErrorCode::Gateway, "bad answer from the host"))?;
    Ok((real.to_string(), data))
}

/// Ответ `DIRS_SCRIPT`: `{ path, dirs: [{ name, path }], error }`, папки по имени.
pub fn parse_dirs_reply(requested: &str, out: &[u8]) -> Value {
    let (head, rest) = match out.iter().position(|&b| b == b'\n') {
        Some(i) => (&out[..i], &out[i + 1..]),
        None => (out, &[][..]),
    };
    let head = String::from_utf8_lossy(head);
    let Some(dir) = head.strip_prefix("NAKAMA_DIR ") else {
        let reason = head
            .strip_prefix("NAKAMA_ERR ")
            .unwrap_or("bad answer from the host");
        return json!({ "path": requested, "dirs": [], "error": reason });
    };
    let mut names: Vec<String> = rest
        .split(|&b| b == 0)
        .filter(|n| !n.is_empty())
        .filter_map(|n| String::from_utf8(n.to_vec()).ok())
        .take(DIRS_MAX)
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    let base = dir.trim_end_matches('/');
    let dirs: Vec<Value> = names
        .into_iter()
        .map(|n| json!({ "name": n, "path": format!("{base}/{n}") }))
        .collect();
    json!({ "path": if base.is_empty() { "/" } else { base }, "dirs": dirs, "error": null })
}

/// Путь на хосте, который можно передать строкой ввода.
fn host_path(path: &str) -> Result<&str> {
    if !path.starts_with('/') || path.len() > 4096 || path.contains(['\n', '\r', '\0']) {
        return Err(invalid("path must be absolute"));
    }
    Ok(path)
}

pub struct SshBackend {
    host: String,
    program: String,
    tunnel: Mutex<Option<Tunnel>>,
    /// На хосте нет `gateway attach` (старый Hermes): свой `serve`.
    legacy: AtomicBool,
}

impl SshBackend {
    pub fn new(host: String, program: String) -> Self {
        Self {
            host,
            program,
            tunnel: Mutex::new(None),
            legacy: AtomicBool::new(false),
        }
    }

    fn config() -> Result<SshConfig> {
        SshConfig::locate().ok_or_else(|| HermesError::new(ErrorCode::Io, "no home directory"))
    }

    fn oneshot(
        &self,
        script: &str,
        input: &[&str],
        timeout: Duration,
        max: usize,
    ) -> Result<Vec<u8>> {
        ssh_oneshot(&Self::config()?, &self.host, script, input, timeout, max)
    }

    /// Туннель к `remote_port` (gateway) или к своему `serve` (`remote_port` = `None`): прежний,
    /// если жив и ведёт туда же, иначе новый в потоке-хранителе. Ответ: порт здесь и ключ `serve`.
    fn ensure(&self, remote_port: Option<u16>) -> Result<(u16, Option<String>)> {
        let mut slot = self.tunnel.lock().unwrap();
        if let Some(t) = slot.as_ref() {
            let same = match remote_port {
                Some(p) => t.token.is_none() && t.remote_port == p,
                None => t.token.is_some(),
            };
            if t.alive.load(Ordering::SeqCst) && same {
                return Ok((t.port, t.token.clone()));
            }
            let _ = t.stop.send(());
            log::info!(
                "hermes ssh {}: tunnel is gone or moved, starting again",
                self.host
            );
        }
        *slot = None;
        let config = Self::config()?;
        let token = match remote_port {
            Some(_) => None,
            None => Some(random_token()?),
        };
        let (host, program, tok) = (self.host.clone(), self.program.clone(), token.clone());
        let (ready_tx, ready_rx) = mpsc::channel();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let alive = Arc::new(AtomicBool::new(false));
        let a = alive.clone();
        match remote_port {
            Some(p) => log::info!("hermes ssh {host}: forwarding gateway port {p}"),
            None => log::info!("hermes ssh {host}: starting hermes serve (old Hermes)"),
        }
        thread::Builder::new()
            .name("hermes-ssh".into())
            .spawn(move || {
                let started = match (remote_port, tok) {
                    (Some(p), _) => start_forward(&config, &host, p).map(|(forward, port)| {
                        let running = Running {
                            serve: None,
                            stdin: None,
                            forward,
                        };
                        (running, port, p)
                    }),
                    (None, Some(tok)) => start_serve(&config, &host, &program, &tok),
                    (None, None) => unreachable!("serve needs a key"),
                };
                let mut running = match started {
                    Ok((r, port, rport)) => {
                        a.store(true, Ordering::SeqCst);
                        let _ = ready_tx.send(Ok((port, rport)));
                        r
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                loop {
                    match stop_rx.recv_timeout(Duration::from_millis(500)) {
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => {
                            if !running.alive() {
                                log::info!("hermes ssh {host}: tunnel closed");
                                break;
                            }
                        }
                    }
                }
                a.store(false, Ordering::SeqCst);
                running.shutdown();
                log::info!("hermes ssh {host}: stopped");
            })
            .map_err(|e| HermesError::new(ErrorCode::Io, format!("thread: {e}")))?;
        let (port, rport) = ready_rx
            .recv()
            .unwrap_or_else(|_| Err(HermesError::new(ErrorCode::Io, "ssh thread failed")))?;
        log::info!("hermes ssh {}: ready on local port {port}", self.host);
        *slot = Some(Tunnel {
            port,
            remote_port: rport,
            token: token.clone(),
            alive,
            stop: stop_tx,
        });
        Ok((port, token))
    }

    /// `gateway attach` на хосте: адрес и тикет; `None`: команды нет (старый Hermes).
    fn remote_attach(&self, profile: Option<&str>) -> Result<Option<Endpoint>> {
        let out = self.oneshot(
            &attach_script(&self.program, profile),
            &[],
            REMOTE_ATTACH_TIMEOUT,
            64 * 1024,
        )?;
        let text = String::from_utf8_lossy(&out);
        let mut json = None;
        for line in text.lines() {
            match parse_script_line(line) {
                ScriptLine::NoHermes => return Err(no_hermes(&self.host)),
                ScriptLine::NoAttach => return Ok(None),
                ScriptLine::AttachFail => {
                    return Err(HermesError::new(
                        ErrorCode::Gateway,
                        format!("hermes gateway attach on {} gave no answer", self.host),
                    ));
                }
                ScriptLine::Attach(j) => json = Some(j),
                _ => {}
            }
        }
        let json = json.ok_or_else(|| {
            HermesError::new(
                ErrorCode::Gateway,
                format!("ssh {}: no answer from Hermes", self.host),
            )
        })?;
        let endpoint = super::parse_attach(json.as_bytes()).map_err(|e| {
            if e.message.starts_with("gateway absent") || e.message.contains("runtime_exited") {
                HermesError::new(
                    e.code,
                    format!(
                        "{} (start the gateway on {}: hermes gateway start)",
                        e.message, self.host
                    ),
                )
            } else {
                e
            }
        })?;
        Ok(Some(endpoint))
    }
}

/// Адрес gateway хоста → тот же путь через проброшенный порт здесь.
pub fn forwarded_url(url: &str, port: u16) -> Result<(String, u16)> {
    let mut u = reqwest::Url::parse(url)
        .map_err(|_| HermesError::new(ErrorCode::Gateway, "bad gateway address"))?;
    let host = u
        .host_str()
        .unwrap_or("")
        .trim_matches(['[', ']'])
        .to_string();
    if u.scheme() != "ws" || !matches!(host.as_str(), "127.0.0.1" | "::1" | "localhost") {
        return Err(HermesError::new(
            ErrorCode::Gateway,
            "the host's gateway is not on its loopback",
        ));
    }
    let remote = u
        .port()
        .ok_or_else(|| HermesError::new(ErrorCode::Gateway, "bad gateway address"))?;
    let _ = u.set_host(Some("127.0.0.1"));
    let _ = u.set_port(Some(port));
    Ok((u.to_string(), remote))
}

impl Backend for SshBackend {
    fn attach(&self, profile: Option<&str>) -> Result<Endpoint> {
        if !self.legacy.load(Ordering::SeqCst) {
            match self.remote_attach(profile)? {
                Some(gw) => {
                    let (_, remote_port) = forwarded_url(&gw.url, 0)?;
                    let (port, _) = self.ensure(Some(remote_port))?;
                    let (url, _) = forwarded_url(&gw.url, port)?;
                    return Ok(Endpoint {
                        url,
                        protocols: gw.protocols,
                        token_auth: false,
                        remote: false,
                        status_base: Some(format!("http://127.0.0.1:{port}")),
                    });
                }
                None => {
                    log::info!("hermes ssh {}: no gateway attach, old Hermes", self.host);
                    self.legacy.store(true, Ordering::SeqCst);
                }
            }
        }
        // Старый Hermes: один `serve` на хост обслуживает все профили (профиль ставит ядро).
        let (port, token) = self.ensure(None)?;
        let token = token.unwrap_or_default();
        Ok(Endpoint {
            url: format!("ws://127.0.0.1:{port}/api/ws?token={token}"),
            // Без подпротокола: старый `serve` его не выбирает, а клиент WebSocket тогда рвёт
            // рукопожатие; вход по ключу в адресе.
            protocols: Vec::new(),
            token_auth: true,
            remote: false,
            status_base: Some(format!("http://127.0.0.1:{port}")),
        })
    }

    fn get_json(&self, _path: &str, _query: &[(&str, &str)]) -> Result<Value> {
        Err(HermesError::new(
            ErrorCode::Invalid,
            "SSH connections read host files over SSH",
        ))
    }

    fn stop(&self) {
        if let Some(t) = self.tunnel.lock().unwrap().take() {
            let _ = t.stop.send(());
        }
        // Следующее подключение снова проверит `gateway attach` (Hermes могли обновить).
        self.legacy.store(false, Ordering::SeqCst);
    }

    fn read_image(&self, path: &str, _profile: Option<&str>) -> Result<String> {
        let max = super::attach::IMAGE_MAX_BYTES;
        let out = self.oneshot(
            &file_script(max),
            &[host_path(path)?],
            FILE_TIMEOUT,
            (max as usize) * 4 / 3 + 8192,
        )?;
        let (real, data) = parse_file_reply(&out)?;
        // Тип по настоящему пути (ссылка `x.png` на `.env` не пройдёт).
        let mime = super::media::image_mime_of(&real)
            .ok_or_else(|| HermesError::new(ErrorCode::Denied, "not an image"))?;
        Ok(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(data)
        ))
    }

    fn read_html(&self, path: &str, _profile: Option<&str>) -> Result<String> {
        let max = super::media::HTML_MAX_BYTES;
        let out = self.oneshot(
            &file_script(max),
            &[host_path(path)?],
            FILE_TIMEOUT,
            (max as usize) * 4 / 3 + 8192,
        )?;
        let (real, data) = parse_file_reply(&out)?;
        if !super::media::html_name(&real) {
            return Err(HermesError::new(ErrorCode::Denied, "not an HTML file"));
        }
        String::from_utf8(data).map_err(|_| HermesError::new(ErrorCode::Invalid, "not UTF-8 text"))
    }

    fn read_text(
        &self,
        path: &str,
        _profile: Option<&str>,
        roots: &[String],
    ) -> Result<super::media::TextFile> {
        let max = super::media::TEXT_MAX_BYTES;
        let out = self.oneshot(
            &file_script(max),
            &[host_path(path)?],
            FILE_TIMEOUT,
            (max as usize) * 4 / 3 + 8192,
        )?;
        let (real, data) = parse_file_reply(&out)?;
        // Настоящий путь (после ссылок) внутри папки сессии или проекта на хосте.
        let roots: Vec<std::path::PathBuf> = roots.iter().map(Into::into).collect();
        if !super::media::inside(std::path::Path::new(&real), &roots) {
            return Err(HermesError::new(
                ErrorCode::Denied,
                "only files inside the session or project folders",
            ));
        }
        Ok(super::media::TextFile {
            text: super::media::text_of(&data)?,
            path: real,
        })
    }

    fn list_dirs(&self, path: &str, _profile: Option<&str>) -> Result<Value> {
        let out = self.oneshot(
            DIRS_SCRIPT,
            &[host_path(path)?],
            FILE_TIMEOUT,
            4 * 1024 * 1024,
        )?;
        Ok(parse_dirs_reply(path, &out))
    }

    fn default_cwd(&self, _profile: Option<&str>) -> Result<Option<String>> {
        let out = self.oneshot(HOME_SCRIPT, &[], FILE_TIMEOUT, 8192)?;
        Ok(String::from_utf8_lossy(&out)
            .lines()
            .find_map(|l| l.strip_prefix("NAKAMA_HOME "))
            .map(str::trim)
            .filter(|h| h.starts_with('/'))
            .map(String::from))
    }
}

impl Drop for SshBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

// ---------- адрес dashboard ----------

/// Ключ пароля подключения в хранилище секретов.
pub fn secret_name(id: &str) -> String {
    format!("hermes-connection:{id}")
}

pub struct UrlBackend {
    id: String,
    url: String,
    username: String,
    secrets: Arc<dyn Secrets>,
    /// Cookie входа (в памяти, на время работы приложения).
    cookie: Mutex<Option<String>>,
}

fn sign_in_needed(message: impl Into<String>) -> HermesError {
    HermesError::new(ErrorCode::SignIn, message)
}

impl UrlBackend {
    pub fn new(id: String, url: String, username: String, secrets: Arc<dyn Secrets>) -> Self {
        Self {
            id,
            url,
            username,
            secrets,
            cookie: Mutex::new(None),
        }
    }

    /// Войти паролем: cookie сессии dashboard.
    fn login(&self, password: &str) -> Result<String> {
        let resp = client(HTTP_TIMEOUT)
            .post(format!("{}/auth/password-login", self.url))
            .json(&json!({ "provider": "basic", "username": self.username, "password": password }))
            .send()
            .map_err(|e| HermesError::new(ErrorCode::Disconnected, format!("{}: {e}", self.url)))?;
        let status = resp.status();
        let cookies: Vec<String> = resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .filter_map(|v| v.split(';').next())
            .map(|v| v.trim().to_string())
            .filter(|v| v.contains('='))
            .collect();
        let body = resp.text().unwrap_or_default();
        match status.as_u16() {
            200..=299 if !cookies.is_empty() => Ok(cookies.join("; ")),
            200..=299 => Err(HermesError::new(
                ErrorCode::Gateway,
                "Hermes accepted the password but gave no session",
            )),
            401 => Err(sign_in_needed("wrong user name or password")),
            404 => Err(HermesError::new(
                ErrorCode::Gateway,
                "this Hermes has no password sign-in (set HERMES_DASHBOARD_BASIC_AUTH_*)",
            )),
            429 => Err(HermesError::new(
                ErrorCode::Gateway,
                "too many sign-in attempts, try again in a minute",
            )),
            _ => Err(http_error("/auth/password-login", status, &body)),
        }
    }

    fn stored_password(&self) -> Result<Option<String>> {
        self.secrets
            .get(&secret_name(&self.id))
            .map_err(|e| HermesError::new(ErrorCode::Io, e))
    }

    /// Cookie сессии: прежний или новый вход сохранённым паролем.
    fn session(&self, fresh: bool) -> Result<String> {
        let mut cookie = self.cookie.lock().unwrap();
        if !fresh && let Some(c) = cookie.as_ref() {
            return Ok(c.clone());
        }
        let password = self
            .stored_password()?
            .ok_or_else(|| sign_in_needed("sign in to Hermes"))?;
        let c = self.login(&password)?;
        *cookie = Some(c.clone());
        Ok(c)
    }

    /// Вход из диалога ядра: пароль сохраняется, только если он подошёл.
    pub fn sign_in(&self, password: &str) -> Result<()> {
        let c = self.login(password)?;
        self.secrets
            .set(&secret_name(&self.id), password)
            .map_err(|e| HermesError::new(ErrorCode::Io, e))?;
        *self.cookie.lock().unwrap() = Some(c);
        Ok(())
    }

    fn ticket(&self, cookie: &str) -> std::result::Result<String, (bool, HermesError)> {
        let resp = client(HTTP_TIMEOUT)
            .post(format!("{}/api/auth/ws-ticket", self.url))
            .header(reqwest::header::COOKIE, cookie)
            .send()
            .map_err(|e| {
                (
                    false,
                    HermesError::new(ErrorCode::Disconnected, format!("{}: {e}", self.url)),
                )
            })?;
        let status = resp.status();
        let body = resp.text().unwrap_or_default();
        if status.as_u16() == 401 {
            return Err((true, sign_in_needed("the Hermes session expired")));
        }
        if !status.is_success() {
            return Err((false, http_error("/api/auth/ws-ticket", status, &body)));
        }
        serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|v| v["ticket"].as_str().map(String::from))
            .ok_or_else(|| {
                (
                    false,
                    HermesError::new(ErrorCode::Gateway, "Hermes gave no ticket"),
                )
            })
    }
}

impl Backend for UrlBackend {
    fn attach(&self, _profile: Option<&str>) -> Result<Endpoint> {
        let ticket = match self.ticket(&self.session(false)?) {
            Ok(t) => t,
            // Сессия истекла: один новый вход сохранённым паролем.
            Err((true, _)) => self.ticket(&self.session(true)?).map_err(|(_, e)| e)?,
            Err((false, e)) => return Err(e),
        };
        let ws = self
            .url
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        Ok(Endpoint {
            url: format!("{ws}/api/ws"),
            protocols: vec![PROTOCOL.into(), format!("hermes-gateway-ticket.{ticket}")],
            token_auth: false,
            remote: true,
            status_base: Some(self.url.clone()),
        })
    }

    fn get_json(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let http = |cookie: String| Http {
            base: self.url.clone(),
            cookie,
        };
        match http(self.session(false)?).get_json(path, query) {
            // Сессия истекла: один новый вход сохранённым паролем.
            Err(e) if e.code == ErrorCode::NotApproved => {
                http(self.session(true)?).get_json(path, query)
            }
            r => r,
        }
    }

    fn stop(&self) {}
}
