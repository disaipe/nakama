//! Процесс ACP-агента и JSON-RPC по stdio (решение 3 плана `docs/plans/agent-chat.md`).
//!
//! Процесс живёт в ядре, пока соединение не закрыли (выключение плагина, `disconnect`, выход из
//! nakama): перезагрузка окна его не рвёт, окно подключается заново и получает новый `Sink`.
//! Свои потоки на процесс (чтение stdout, хвост stderr, ожидание выхода), без tokio.
//! Процесс запускается своей группой: закрытие убивает и его потомков (`pi-acp` → `pi`).
//! Падение или убийство nakama: агент получает SIGTERM от ОС (`PR_SET_PDEATHSIG`), даже если
//! сам не следит за концом stdin; запускает его один долгоживущий поток (`spawn_guarded`).
//!
//! В окно уходят сообщения `{kind: "status" | "event" | "request" | "reply", …}`. `reply`: метка
//! ответа агента на запрос окна (`ticket` из `agents_request`), идёт в том же канале после всех
//! уведомлений, пришедших до ответа. Ответ `invoke` и канал окна доставляются разными путями, и
//! ответ может обогнать хвост уведомлений (повтор истории `session/load`): окно ждёт метку. Запросы агента к клиенту
//! из списка (`AGENT_REQUESTS`) ждут ответа плагина, прочие сразу получают `-32601`.
//! Текст сообщений в журнал не пишется: только метод, итог, длительность и id сессии.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use super::{AgentError, ErrorCode, Result};

pub type Sink = Box<dyn Fn(Value) -> bool + Send>;

/// Запросы агента, которые передаются плагину (ответ: `respond`).
const AGENT_REQUESTS: &[&str] = &["session/request_permission", "elicitation/create"];
/// Длиннее строки протокола не принимаются (картинки в повторе истории бывают большими).
const MAX_LINE: usize = 64 << 20;
/// Сколько последних байт stderr держать для причины падения.
const STDERR_TAIL: usize = 4096;
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Starting,
    Connected,
    /// Процесс завершился сам или не ответил на `initialize`.
    Failed,
    /// Закрыто ядром (`disconnect`, выключение плагина).
    Closed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub agent: String,
    pub state: State,
    /// Почему не подключено (последняя ошибка, хвост stderr при падении).
    pub reason: Option<String>,
    /// Из ответа `initialize`.
    pub protocol_version: Option<Value>,
    pub agent_info: Option<Value>,
    pub capabilities: Option<Value>,
    pub auth_methods: Option<Value>,
    /// Сколько переменных прочитано из файла окружения.
    pub env_count: Option<usize>,
    /// Идёт ли ход (`session/prompt` ждёт ответа).
    pub busy: bool,
}

/// Ждущие ответа запросы: куда отдать ответ и метка окна (`reply`), если она нужна.
type Pending = HashMap<
    u64,
    (
        Sender<std::result::Result<Value, AgentError>>,
        Option<String>,
    ),
>;

pub struct Conn {
    label: String,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<Pending>,
    /// Запросы агента, ждущие ответа плагина: строковый ключ → исходный id JSON-RPC.
    asked: Mutex<HashMap<String, Value>>,
    sink: Mutex<Option<Sink>>,
    status: Mutex<Status>,
    next_id: AtomicU64,
    prompts: AtomicUsize,
    closing: AtomicBool,
    pgid: i32,
    stderr_tail: Mutex<Vec<u8>>,
}

/// Что запустить: программа, аргументы, папка, добавочное окружение.
pub struct Launch<'a> {
    pub label: String,
    pub agent: String,
    pub program: &'a Path,
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub env: Vec<(String, String)>,
}

/// Запустить процесс, который получит SIGTERM, когда nakama умрёт (`PR_SET_PDEATHSIG`).
///
/// Сигнал приходит по смерти потока, создавшего процесс, а не всего процесса nakama: агент,
/// запущенный из потока пула (пул завершает простаивающие потоки), получил бы SIGTERM посреди
/// работы. Поэтому все агенты запускает один поток, живущий до конца nakama.
pub(crate) fn spawn_guarded(mut cmd: Command) -> std::io::Result<Child> {
    use std::os::unix::process::CommandExt;
    type Job = (Command, Sender<std::io::Result<Child>>);
    static SPAWNER: std::sync::OnceLock<Mutex<Sender<Job>>> = std::sync::OnceLock::new();
    // SAFETY: в дочернем процессе до exec только async-signal-safe `prctl` и `getppid`.
    unsafe {
        let parent = libc::getpid();
        cmd.pre_exec(move || {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            // nakama умерла между fork и prctl: сигнала уже не будет.
            if libc::getppid() != parent {
                return Err(std::io::Error::other("nakama has exited"));
            }
            Ok(())
        });
    }
    let spawner = SPAWNER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("acp-spawner".into())
            .spawn(move || {
                for (mut cmd, reply) in rx {
                    let _ = reply.send(cmd.spawn());
                }
            })
            .expect("acp spawner thread");
        Mutex::new(tx)
    });
    let (reply, answer) = mpsc::channel();
    let gone = || std::io::Error::other("the agent spawner thread is gone");
    spawner
        .lock()
        .unwrap()
        .send((cmd, reply))
        .map_err(|_| gone())?;
    answer.recv().map_err(|_| gone())?
}

impl Conn {
    /// Запустить процесс и выполнить `initialize`. Ошибка: процесс убит.
    pub fn start(launch: Launch<'_>, sink: Sink) -> Result<Arc<Self>> {
        use std::os::unix::process::CommandExt;
        let env_count = (!launch.env.is_empty()).then_some(launch.env.len());
        let mut cmd = Command::new(launch.program);
        cmd.args(launch.args)
            .envs(launch.env)
            .current_dir(launch.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        let mut child: Child = spawn_guarded(cmd).map_err(|e| {
            AgentError::new(
                ErrorCode::Io,
                format!("could not start {}: {e}", launch.program.display()),
            )
        })?;
        let pid = child.id() as i32;
        let conn = Arc::new(Self {
            label: launch.label,
            stdin: Mutex::new(child.stdin.take()),
            pending: Mutex::new(HashMap::new()),
            asked: Mutex::new(HashMap::new()),
            sink: Mutex::new(Some(sink)),
            status: Mutex::new(Status {
                agent: launch.agent,
                state: State::Starting,
                reason: None,
                protocol_version: None,
                agent_info: None,
                capabilities: None,
                auth_methods: None,
                env_count,
                busy: false,
            }),
            next_id: AtomicU64::new(1),
            prompts: AtomicUsize::new(0),
            closing: AtomicBool::new(false),
            pgid: pid,
            stderr_tail: Mutex::new(Vec::new()),
        });
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let c = conn.clone();
        std::thread::spawn(move || c.read_stdout(stdout));
        let c = conn.clone();
        std::thread::spawn(move || c.read_stderr(stderr));
        let c = conn.clone();
        std::thread::spawn(move || c.wait(child));
        log::info!("acp {}: started (pid {pid})", conn.label);

        let init = json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false,
                "session": { "notices": {}, "compaction": {} },
                "auth": { "terminal": true },
                "elicitation": { "form": {} },
            },
            "clientInfo": { "name": "nakama", "version": env!("CARGO_PKG_VERSION") },
        });
        match conn.call("initialize", init, INITIALIZE_TIMEOUT, None) {
            Ok(r) => {
                let mut s = conn.status.lock().unwrap();
                if s.state == State::Starting {
                    s.state = State::Connected;
                    s.protocol_version = r.get("protocolVersion").cloned();
                    s.agent_info = r.get("agentInfo").cloned();
                    s.capabilities = r.get("agentCapabilities").cloned();
                    s.auth_methods = r.get("authMethods").cloned();
                }
                drop(s);
                conn.send_status();
                Ok(conn)
            }
            Err(e) => {
                conn.close();
                // Процесс мог упасть раньше ответа: причина с хвостом stderr у статуса.
                let reason = conn.status().reason.unwrap_or_else(|| e.message.clone());
                Err(AgentError::new(e.code, reason))
            }
        }
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    pub fn alive(&self) -> bool {
        matches!(
            self.status.lock().unwrap().state,
            State::Starting | State::Connected
        )
    }

    pub fn busy(&self) -> bool {
        self.prompts.load(Ordering::SeqCst) > 0
    }

    /// Окно перезагрузили: сообщения идут в новый канал.
    pub fn set_sink(&self, sink: Sink) {
        *self.sink.lock().unwrap() = Some(sink);
    }

    /// Метка `reply` в канал окна (`ticket` из `agents_request`).
    pub fn reply_mark(&self, ticket: &str) {
        self.emit(json!({ "kind": "reply", "ticket": ticket }));
    }

    fn emit(&self, message: Value) {
        let mut sink = self.sink.lock().unwrap();
        // Окно закрыто или перезагружено: ждём нового подключения.
        if let Some(send) = sink.as_ref()
            && !send(message)
        {
            *sink = None;
        }
    }

    fn send_status(&self) {
        let status = self.status();
        self.emit(json!({ "kind": "status", "status": status }));
    }

    fn write(&self, message: &Value) -> Result<()> {
        let mut line = serde_json::to_vec(message).expect("json");
        line.push(b'\n');
        let mut stdin = self.stdin.lock().unwrap();
        let pipe = stdin
            .as_mut()
            .ok_or_else(|| AgentError::new(ErrorCode::Disconnected, "the agent is not running"))?;
        pipe.write_all(&line)
            .and_then(|()| pipe.flush())
            .map_err(|e| {
                AgentError::new(
                    ErrorCode::Disconnected,
                    format!("the agent is not running: {e}"),
                )
            })
    }

    /// Запрос агенту и ожидание ответа. `ticket`: метка `reply` в канал окна, когда ответ придёт.
    pub fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        ticket: Option<String>,
    ) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (reply, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, (reply, ticket));
        let prompt = method == "session/prompt";
        if prompt && self.prompts.fetch_add(1, Ordering::SeqCst) == 0 {
            self.set_busy(true);
        }
        let started = Instant::now();
        let sent =
            self.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        let result = match sent {
            Err(e) => Err(e),
            Ok(()) => match rx.recv_timeout(timeout) {
                Ok(r) => r,
                Err(RecvTimeoutError::Timeout) => Err(AgentError::new(
                    ErrorCode::Timeout,
                    format!("no answer to {method} in {} s", timeout.as_secs()),
                )),
                Err(RecvTimeoutError::Disconnected) => Err(AgentError::new(
                    ErrorCode::Disconnected,
                    "the agent stopped",
                )),
            },
        };
        self.pending.lock().unwrap().remove(&id);
        if prompt && self.prompts.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.set_busy(false);
        }
        let session = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("-");
        match &result {
            Ok(_) => log::info!(
                "acp {}: {method} ok {} ms session={session}",
                self.label,
                started.elapsed().as_millis()
            ),
            Err(e) => log::info!(
                "acp {}: {method} {:?} {} ms session={session}",
                self.label,
                e.code,
                started.elapsed().as_millis()
            ),
        }
        result
    }

    /// Уведомление агенту (`session/cancel`): ответа нет.
    pub fn notify(&self, method: &str, params: Value) -> Result<()> {
        let session = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("-");
        log::info!("acp {}: {method} session={session}", self.label);
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    /// Ответ плагина на запрос агента: `{result}` или `{error: {code, message}}`.
    pub fn respond(&self, id: &str, body: Value) -> Result<()> {
        let raw = self
            .asked
            .lock()
            .unwrap()
            .remove(id)
            .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "no such agent request"))?;
        let mut message = json!({ "jsonrpc": "2.0", "id": raw });
        if let Some(error) = body.get("error") {
            let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
            let text = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("error");
            message["error"] = json!({ "code": code, "message": text });
        } else {
            message["result"] = body.get("result").cloned().unwrap_or(Value::Null);
        }
        self.write(&message)
    }

    fn set_busy(&self, busy: bool) {
        self.status.lock().unwrap().busy = busy;
        self.send_status();
    }

    /// Закрыть: группа процесса получает SIGTERM, через 2 с SIGKILL.
    pub fn close(&self) {
        if self.closing.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.stdin.lock().unwrap() = None;
        let pgid = self.pgid;
        // SAFETY: сигнал своей группе процессов, id получен при запуске.
        unsafe { libc::killpg(pgid, libc::SIGTERM) };
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            unsafe { libc::killpg(pgid, libc::SIGKILL) };
        });
    }

    fn read_stdout(self: Arc<Self>, stdout: impl Read) {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match (&mut reader)
                .take(MAX_LINE as u64 + 1)
                .read_until(b'\n', &mut buf)
            {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            if buf.len() > MAX_LINE {
                log::warn!(
                    "acp {}: line longer than {MAX_LINE} bytes dropped",
                    self.label
                );
                // Остаток слишком длинной строки дочитать и пропустить.
                let mut rest = Vec::new();
                if reader.read_until(b'\n', &mut rest).is_err() {
                    break;
                }
                continue;
            }
            let Ok(message) = serde_json::from_slice::<Value>(&buf) else {
                if buf.iter().any(|b| !b.is_ascii_whitespace()) {
                    log::warn!(
                        "acp {}: not a JSON-RPC line ({} bytes)",
                        self.label,
                        buf.len()
                    );
                }
                continue;
            };
            self.dispatch(message);
        }
    }

    fn dispatch(&self, message: Value) {
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let id = message.get("id").filter(|v| !v.is_null()).cloned();
        match (method, id) {
            // Ответ на наш запрос.
            (None, Some(id)) => {
                let Some(n) = id.as_u64() else { return };
                let Some((reply, ticket)) = self.pending.lock().unwrap().remove(&n) else {
                    return;
                };
                // Метка в канал окна до ответа: уведомления до неё уже ушли тем же каналом.
                if let Some(ticket) = ticket {
                    self.reply_mark(&ticket);
                }
                let result = match message.get("error") {
                    Some(error) => Err(AgentError::agent(error.clone())),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = reply.send(result);
            }
            // Запрос агента к клиенту.
            (Some(method), Some(id)) => {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                if AGENT_REQUESTS.contains(&method.as_str()) {
                    let key = match &id {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    self.asked.lock().unwrap().insert(key.clone(), id);
                    log::info!("acp {}: agent asks {method}", self.label);
                    self.emit(
                        json!({ "kind": "request", "id": key, "method": method, "params": params }),
                    );
                } else {
                    log::info!("acp {}: agent request {method} refused", self.label);
                    let _ = self.write(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("method not supported by the client: {method}") },
                    }));
                }
            }
            // Уведомление (`session/update` и прочие).
            (Some(method), None) => {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                self.emit(json!({ "kind": "event", "method": method, "params": params }));
            }
            (None, None) => {}
        }
    }

    fn read_stderr(self: Arc<Self>, stderr: impl Read) {
        let mut reader = BufReader::new(stderr);
        let mut chunk = [0u8; 4096];
        while let Ok(n) = reader.read(&mut chunk) {
            if n == 0 {
                break;
            }
            let mut tail = self.stderr_tail.lock().unwrap();
            tail.extend_from_slice(&chunk[..n]);
            let over = tail.len().saturating_sub(STDERR_TAIL);
            tail.drain(..over);
        }
    }

    fn wait(self: Arc<Self>, mut child: Child) {
        let code = child.wait().ok();
        // stderr дочитывается своим потоком: дать ему закончить.
        std::thread::sleep(Duration::from_millis(100));
        *self.stdin.lock().unwrap() = None;
        let closing = self.closing.load(Ordering::SeqCst);
        {
            let mut s = self.status.lock().unwrap();
            s.busy = false;
            if closing {
                s.state = State::Closed;
            } else {
                s.state = State::Failed;
                let exit = code.map_or_else(
                    || "the agent stopped".to_string(),
                    |c| format!("the agent stopped ({c})"),
                );
                let tail = String::from_utf8_lossy(&self.stderr_tail.lock().unwrap())
                    .trim()
                    .to_string();
                s.reason = Some(if tail.is_empty() {
                    exit
                } else {
                    format!("{exit}: {}", last_lines(&tail, 5))
                });
            }
        }
        log::info!(
            "acp {}: process exited ({code:?}, closing={closing})",
            self.label
        );
        // Ждущие ответа узнают сразу; запросы агента больше не ответить.
        self.pending.lock().unwrap().clear();
        self.asked.lock().unwrap().clear();
        self.prompts.store(0, Ordering::SeqCst);
        self.send_status();
    }
}

fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}
