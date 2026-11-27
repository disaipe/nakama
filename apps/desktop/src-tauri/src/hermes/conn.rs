//! Одно соединение с gateway Hermes: поток со своим WebSocket.
//!
//! Поток подключается (`attach` → WebSocket с одноразовым тикетом в подпротоколе), объявляет,
//! что отвечает на запросы агента (`client.capabilities`), читает `runtime.describe`, заново
//! подписывается на сессии плагина (`session.resume`) и дальше пересылает: запросы плагина —
//! в gateway, ответы — плагину, события и запросы агента — в `Sink` окна. Разрыв — новое
//! подключение с паузой (`Timing::backoff`); запросы, ждущие ответа, получают `disconnected`
//! (исход неизвестен — gateway сам не выполнит повтор с тем же `input_id` дважды). Запросы,
//! пришедшие без соединения, ждут его до своего срока.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use super::policy::{self, CreateContract, Subscription};
use super::{ErrorCode, HermesError, Result};

/// Подпротокол, который gateway должен выбрать при рукопожатии.
pub const PROTOCOL: &str = "hermes-gateway-v1";

/// Куда подключаться: результат `hermes gateway attach` или подключения к хосту (`backend.rs`).
/// `protocols` и `url` (`?token=`) содержат тикет или ключ — в журнал и окно не попадают
/// (`Debug` их скрывает).
pub struct Endpoint {
    pub url: String,
    pub protocols: Vec<String>,
    /// Вход по ключу сессии (`?token=`, свой `hermes serve`): старый Hermes не возвращает
    /// подпротокол в ответе — тогда это допустимо.
    pub token_auth: bool,
    /// Адрес не на этом компьютере (подключение «адрес»): разрешены другие хосты и `wss://`.
    pub remote: bool,
    /// HTTP-сервер Hermes для открытого `GET /api/status` (версия).
    pub status_base: Option<String>,
}

impl Endpoint {
    /// Локальный gateway (`hermes gateway attach`); версию у него не спрашиваем — она та же,
    /// что у программы этого компьютера.
    pub fn local(url: String, protocols: Vec<String>) -> Self {
        Self {
            url,
            protocols,
            token_auth: false,
            remote: false,
            status_base: None,
        }
    }
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let url = self.url.split('?').next().unwrap_or("");
        f.debug_struct("Endpoint").field("url", &url).finish()
    }
}

/// Чьё это соединение: подключение (`backend.rs`) и удалённое ли оно.
#[derive(Debug, Clone)]
pub struct Meta {
    pub connection: String,
    pub remote: bool,
}

impl Default for Meta {
    fn default() -> Self {
        Self {
            connection: super::backend::LOCAL.into(),
            remote: false,
        }
    }
}

/// Получить адрес и тикет для профиля (`None` — профиль по умолчанию).
pub type Attach = Arc<dyn Fn(Option<&str>) -> Result<Endpoint> + Send + Sync>;

/// Получатель сообщений окна; `false` — окно ушло (получатель забывается).
pub type Sink = Box<dyn Fn(Value) -> bool + Send>;

#[derive(Clone)]
pub struct Timing {
    /// Как часто слать `gateway.ping`.
    pub heartbeat: Duration,
    /// Ничего не пришло дольше — соединение считается потерянным.
    pub dead_after: Duration,
    /// Паузы перед повторными подключениями (последняя — для всех следующих).
    pub backoff: Vec<Duration>,
    /// Окно склейки пустых `sessions.changed` и подобных.
    pub coalesce: Duration,
    /// Сколько ждать рукопожатия и первых ответов gateway.
    pub handshake: Duration,
    /// Шаг опроса сокета (задержка исходящих запросов).
    pub poll: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            heartbeat: Duration::from_secs(15),
            dead_after: Duration::from_secs(45),
            backoff: [1, 2, 5, 10, 30].map(Duration::from_secs).to_vec(),
            coalesce: Duration::from_millis(500),
            handshake: Duration::from_secs(15),
            poll: Duration::from_millis(20),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Connecting,
    Connected,
    Reconnecting,
    /// Подключение невозможно без действия пользователя (нет программы, не одобрена).
    Failed,
    /// Остановлено (`disconnect`, выключение плагина).
    Closed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Подключение (`local` — этот компьютер).
    pub connection: String,
    /// Hermes на другой машине: файлы этого компьютера ему не видны.
    pub remote: bool,
    pub profile: Option<String>,
    pub state: State,
    /// Почему не подключено (последняя ошибка).
    pub reason: Option<String>,
    /// Возможности gateway (`runtime.describe`).
    pub capabilities: Vec<String>,
    /// Сессии, на которые соединение подписалось заново после переподключения.
    pub resumed: Vec<String>,
    /// Через сколько следующая попытка.
    pub retry_in_ms: Option<u64>,
    /// Версия Hermes (`/api/status`), если он её сообщил.
    pub version: Option<String>,
    /// Hermes старше этого клиента: нет `runtime.describe` — часть функций недоступна.
    pub outdated: bool,
}

type Reply = Sender<Result<Value>>;

enum Cmd {
    Request {
        method: String,
        params: Value,
        deadline: Instant,
        reply: Reply,
    },
    Respond {
        id: Value,
        body: Value,
        reply: Sender<Result<()>>,
    },
    Stop,
}

struct Shared {
    status: Mutex<Status>,
    sink: Mutex<Option<Sink>>,
    stopped: AtomicBool,
}

impl Shared {
    fn emit(&self, message: Value) {
        let mut sink = self.sink.lock().unwrap();
        if let Some(send) = sink.as_ref()
            && !send(message)
        {
            *sink = None;
        }
    }

    fn set_status(&self, update: impl FnOnce(&mut Status)) {
        let status = {
            let mut s = self.status.lock().unwrap();
            update(&mut s);
            s.clone()
        };
        self.emit(json!({ "kind": "status", "status": status }));
    }
}

/// Соединение плагина с gateway одного профиля.
pub struct Conn {
    tx: Sender<Cmd>,
    shared: Arc<Shared>,
}

impl Conn {
    pub fn start(
        label: String,
        profile: Option<String>,
        attach: Attach,
        timing: Timing,
        meta: Meta,
    ) -> std::io::Result<Arc<Self>> {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            status: Mutex::new(Status {
                connection: meta.connection,
                remote: meta.remote,
                profile: profile.clone(),
                state: State::Connecting,
                reason: None,
                capabilities: Vec::new(),
                resumed: Vec::new(),
                retry_in_ms: None,
                version: None,
                outdated: false,
            }),
            sink: Mutex::new(None),
            stopped: AtomicBool::new(false),
        });
        let worker = Worker {
            label,
            profile,
            attach,
            timing,
            shared: shared.clone(),
            rx,
            queued: VecDeque::new(),
            subscribed: BTreeSet::new(),
            contract: CreateContract::default(),
        };
        thread::Builder::new()
            .name("hermes-gateway".into())
            .spawn(move || worker.run())?;
        Ok(Arc::new(Self { tx, shared }))
    }

    pub fn status(&self) -> Status {
        self.shared.status.lock().unwrap().clone()
    }

    /// Закончилось и не переподключается (нужен новый `start`).
    pub fn finished(&self) -> bool {
        matches!(self.status().state, State::Failed | State::Closed)
    }

    /// Новый получатель окна (прежний забывается); сразу получает текущее состояние.
    pub fn set_sink(&self, sink: Sink) {
        *self.shared.sink.lock().unwrap() = Some(sink);
        let status = self.status();
        self.shared
            .emit(json!({ "kind": "status", "status": status }));
    }

    /// Запрос плагина; ждёт ответа до `timeout` (без соединения — ждёт и его).
    pub fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        if !policy::ALLOWED.contains(&method) {
            // Отказ сразу, без очереди (подробная проверка параметров — при отправке).
            return policy::prepare(method, params, &CreateContract::default());
        }
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(Cmd::Request {
                method: method.to_string(),
                params,
                deadline: Instant::now() + timeout,
                reply,
            })
            .map_err(|_| closed())?;
        rx.recv_timeout(timeout + Duration::from_secs(1))
            .unwrap_or_else(|_| Err(timed_out()))
    }

    /// Ответ окна на запрос агента (`approval`, `clarify`, `sudo`, `secret`).
    pub fn respond(&self, id: Value, body: Value) -> Result<()> {
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(Cmd::Respond { id, body, reply })
            .map_err(|_| closed())?;
        rx.recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| Err(timed_out()))
    }

    pub fn stop(&self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        let _ = self.tx.send(Cmd::Stop);
    }
}

fn closed() -> HermesError {
    HermesError::new(ErrorCode::Disconnected, "the connection is closed")
}

fn timed_out() -> HermesError {
    HermesError::new(
        ErrorCode::Timeout,
        "no answer from Hermes in time (the outcome is unknown)",
    )
}

fn lost() -> HermesError {
    HermesError::new(
        ErrorCode::Disconnected,
        "the connection to Hermes was lost (the outcome is unknown)",
    )
}

/// Gateway не знает метода (JSON-RPC −32601): старый Hermes.
fn unknown_method(e: &HermesError) -> bool {
    e.code == ErrorCode::Gateway
        && e.gateway.as_ref().and_then(|g| g["code"].as_i64()) == Some(-32601)
}

fn gateway_error(error: &Value) -> HermesError {
    let reason = error["data"]["reason"]
        .as_str()
        .or(error["message"].as_str())
        .unwrap_or("error");
    HermesError {
        code: ErrorCode::Gateway,
        message: reason.to_string(),
        gateway: Some(error.clone()),
    }
}

// ---------- поток соединения ----------

struct Worker {
    label: String,
    profile: Option<String>,
    attach: Attach,
    timing: Timing,
    shared: Arc<Shared>,
    rx: Receiver<Cmd>,
    /// Команды, пришедшие без соединения: ждут его до своего срока.
    queued: VecDeque<Cmd>,
    /// Сессии, на которые подписан плагин (повторный `resume` после переподключения).
    subscribed: BTreeSet<String>,
    contract: CreateContract,
}

enum Exit {
    Stop,
    Lost(String),
}

impl Worker {
    fn run(mut self) {
        let mut attempt = 0usize;
        loop {
            if self.stopping() {
                break;
            }
            let reconnect = attempt > 0;
            self.shared.set_status(|s| {
                s.state = if reconnect {
                    State::Reconnecting
                } else {
                    State::Connecting
                };
                s.retry_in_ms = None;
            });
            let exit = match self.connect() {
                Ok(mut live) => {
                    attempt = 0;
                    let exit = self.serve(&mut live);
                    live.fail_pending();
                    exit
                }
                Err(e) if matches!(e.code, ErrorCode::NotFound | ErrorCode::NotApproved) => {
                    log::warn!("hermes {}: {}", self.label, e.message);
                    self.shared.set_status(|s| {
                        s.state = State::Failed;
                        s.reason = Some(e.message.clone());
                    });
                    self.drain_failed(&e);
                    return;
                }
                Err(e) => Exit::Lost(e.message),
            };
            let reason = match exit {
                Exit::Stop => break,
                Exit::Lost(reason) => reason,
            };
            let delay = self.timing.backoff[attempt.min(self.timing.backoff.len() - 1)];
            attempt += 1;
            log::info!(
                "hermes {}: disconnected ({reason}), retry in {} ms",
                self.label,
                delay.as_millis()
            );
            self.shared.set_status(|s| {
                s.state = State::Reconnecting;
                s.reason = Some(reason.clone());
                s.retry_in_ms = Some(delay.as_millis() as u64);
            });
            if !self.wait(delay) {
                break;
            }
        }
        self.shared.set_status(|s| {
            s.state = State::Closed;
            s.retry_in_ms = None;
        });
        self.drain_failed(&closed());
        log::info!("hermes {}: closed", self.label);
    }

    fn stopping(&self) -> bool {
        self.shared.stopped.load(Ordering::SeqCst)
    }

    /// Пауза перед новой попыткой: команды копятся в очереди, просроченные — отказ.
    /// `false` — пришла остановка.
    fn wait(&mut self, delay: Duration) -> bool {
        let until = Instant::now() + delay;
        loop {
            self.expire_queued();
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return !self.stopping();
            }
            match self.rx.recv_timeout(left.min(Duration::from_millis(100))) {
                Ok(Cmd::Stop) | Err(RecvTimeoutError::Disconnected) => return false,
                Ok(cmd) => self.queued.push_back(cmd),
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }

    fn expire_queued(&mut self) {
        let now = Instant::now();
        self.queued.retain(|cmd| match cmd {
            Cmd::Request {
                deadline, reply, ..
            } if *deadline <= now => {
                let _ = reply.send(Err(timed_out()));
                false
            }
            _ => true,
        });
    }

    /// Отказать всему, что ждёт (соединение больше не будет).
    fn drain_failed(&mut self, error: &HermesError) {
        let fail = |cmd: Cmd| match cmd {
            Cmd::Request { reply, .. } => {
                let _ = reply.send(Err(error.clone()));
            }
            Cmd::Respond { reply, .. } => {
                let _ = reply.send(Err(error.clone()));
            }
            Cmd::Stop => {}
        };
        self.queued.drain(..).for_each(fail);
        while let Ok(cmd) = self.rx.try_recv() {
            fail(cmd);
        }
    }

    fn connect(&mut self) -> Result<Live> {
        let endpoint = (self.attach)(self.profile.as_deref())?;
        let ws = open_socket(&endpoint, &self.timing)?;
        let mut live = Live::new(ws, &self.timing, self.label.clone());
        // Первое сообщение gateway — `gateway.ready`.
        let deadline = Instant::now() + self.timing.handshake;
        loop {
            if Instant::now() >= deadline {
                return Err(HermesError::new(
                    ErrorCode::Gateway,
                    "gateway did not say ready",
                ));
            }
            let frames = live
                .read()
                .map_err(|r| HermesError::new(ErrorCode::Gateway, r))?;
            let mut ready = false;
            for frame in frames {
                if frame["method"] == "event" && frame["params"]["type"] == "gateway.ready" {
                    ready = true;
                } else {
                    live.dispatch(frame, &self.shared, &mut self.subscribed);
                }
            }
            if ready {
                break;
            }
        }
        self.call(
            &mut live,
            "client.capabilities",
            json!({ "server_requests": true }),
        )?;
        // Старый Hermes (до канонического gateway) не знает `runtime.describe`: работаем
        // без описания, отказы отдельных методов плагин покажет сам.
        let (describe, outdated) = match self.call(&mut live, "runtime.describe", json!({})) {
            Ok(d) => (d, false),
            Err(e) if unknown_method(&e) => {
                log::info!("hermes {}: no runtime.describe (old Hermes)", self.label);
                (Value::Null, true)
            }
            Err(e) => return Err(e),
        };
        self.contract = CreateContract::from_describe(&describe);
        let version = endpoint
            .status_base
            .as_deref()
            .and_then(super::backend::server_version);
        let capabilities: Vec<String> = describe["capabilities"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let mut resumed = Vec::new();
        for id in self.subscribed.clone() {
            match self.call(
                &mut live,
                "session.resume",
                json!({ "session_id": id, "omit_messages": true }),
            ) {
                Ok(_) => resumed.push(id),
                Err(e) if e.code == ErrorCode::Gateway => {
                    // Сессию удалили или она больше не доступна: плагин узнает об этом сам.
                    log::info!("hermes {}: session not resumed: {}", self.label, e.message);
                    self.subscribed.remove(&id);
                }
                Err(e) => return Err(e),
            }
        }
        log::info!(
            "hermes {}: connected ({} sessions resumed)",
            self.label,
            resumed.len()
        );
        self.shared.set_status(|s| {
            s.state = State::Connected;
            s.reason = None;
            s.capabilities = capabilities;
            s.resumed = resumed;
            s.retry_in_ms = None;
            s.version = version;
            s.outdated = outdated;
        });
        Ok(live)
    }

    /// Свой запрос во время подключения: ответ ждём здесь, остальное — как обычно.
    fn call(&mut self, live: &mut Live, method: &str, params: Value) -> Result<Value> {
        let params = policy::bind_profile(method, params, self.profile.as_deref());
        let id = live.send_request(method, params)?;
        let deadline = Instant::now() + self.timing.handshake;
        while Instant::now() < deadline {
            let frames = live
                .read()
                .map_err(|r| HermesError::new(ErrorCode::Disconnected, r))?;
            let mut answer = None;
            for frame in frames {
                if frame.get("method").is_none() && frame["id"].as_u64() == Some(id) {
                    answer = Some(frame);
                } else {
                    live.dispatch(frame, &self.shared, &mut self.subscribed);
                }
            }
            if let Some(frame) = answer {
                return match frame.get("error") {
                    Some(error) => Err(gateway_error(error)),
                    None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
                };
            }
        }
        Err(HermesError::new(
            ErrorCode::Timeout,
            format!("gateway did not answer {method}"),
        ))
    }

    fn serve(&mut self, live: &mut Live) -> Exit {
        let queued: Vec<Cmd> = self.queued.drain(..).collect();
        for cmd in queued {
            if let Some(exit) = self.command(live, cmd) {
                return exit;
            }
        }
        loop {
            loop {
                match self.rx.try_recv() {
                    Ok(cmd) => {
                        if let Some(exit) = self.command(live, cmd) {
                            return exit;
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return Exit::Stop,
                }
            }
            match live.read() {
                Ok(frames) => {
                    for frame in frames {
                        live.dispatch(frame, &self.shared, &mut self.subscribed);
                    }
                }
                Err(reason) => return Exit::Lost(reason),
            }
            if let Err(reason) = live.tick(&self.shared) {
                return Exit::Lost(reason);
            }
        }
    }

    fn command(&mut self, live: &mut Live, cmd: Cmd) -> Option<Exit> {
        match cmd {
            Cmd::Stop => {
                live.close();
                Some(Exit::Stop)
            }
            Cmd::Request {
                method,
                params,
                deadline,
                reply,
            } => {
                if deadline <= Instant::now() {
                    let _ = reply.send(Err(timed_out()));
                    return None;
                }
                let params = match policy::prepare(&method, params, &self.contract) {
                    Ok(p) => policy::bind_profile(&method, p, self.profile.as_deref()),
                    Err(e) => {
                        let _ = reply.send(Err(e));
                        return None;
                    }
                };
                match live.send_request(&method, params.clone()) {
                    Ok(id) => {
                        live.pending.insert(
                            id,
                            Pending {
                                method,
                                params,
                                deadline,
                                started: Instant::now(),
                                reply: Some(reply),
                            },
                        );
                        None
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e.clone()));
                        Some(Exit::Lost(e.message))
                    }
                }
            }
            Cmd::Respond { id, body, reply } => {
                let key = id.to_string();
                if !live.asked.remove(&key) {
                    let _ = reply.send(Err(HermesError::new(
                        ErrorCode::NotFound,
                        "no such request from Hermes (already answered or cancelled)",
                    )));
                    return None;
                }
                let mut frame = json!({ "jsonrpc": "2.0", "id": id });
                if let Some(error) = body.get("error") {
                    frame["error"] = error.clone();
                } else {
                    frame["result"] = body.get("result").cloned().unwrap_or(json!({}));
                }
                match live.send(&frame) {
                    Ok(()) => {
                        let _ = reply.send(Ok(()));
                        None
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e.clone()));
                        Some(Exit::Lost(e.message))
                    }
                }
            }
        }
    }
}

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

/// Локальный gateway (`ws://127.0.0.1`, `ws://[::1]`, `ws://localhost`), туннель SSH на этот
/// компьютер или, у подключения «адрес», любой хост по `ws://` или `wss://`.
fn open_socket(endpoint: &Endpoint, timing: &Timing) -> Result<Socket> {
    let bad = |m: &str| HermesError::new(ErrorCode::Gateway, m);
    let mut request = endpoint
        .url
        .as_str()
        .into_client_request()
        .map_err(|_| bad("gateway address is not a WebSocket URL"))?;
    let uri = request.uri().clone();
    let host = uri
        .host()
        .unwrap_or("")
        .trim_matches(['[', ']'])
        .to_string();
    let tls = uri.scheme_str() == Some("wss");
    let local = matches!(host.as_str(), "127.0.0.1" | "::1" | "localhost");
    if endpoint.remote {
        if !matches!(uri.scheme_str(), Some("ws" | "wss")) || host.is_empty() {
            return Err(bad("gateway address is not a WebSocket URL"));
        }
    } else if uri.scheme_str() != Some("ws") || !local {
        return Err(bad("gateway is not on this computer"));
    }
    let port = uri.port_u16().unwrap_or(if tls { 443 } else { 80 });
    if !endpoint.protocols.is_empty() {
        let header = endpoint
            .protocols
            .join(", ")
            .parse()
            .map_err(|_| bad("bad gateway subprotocols"))?;
        request.headers_mut().insert(SEC_WEBSOCKET_PROTOCOL, header);
    }

    let io = |e: std::io::Error| HermesError::new(ErrorCode::Gateway, format!("connect: {e}"));
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(io)?
        .next()
        .ok_or_else(|| bad("gateway address does not resolve"))?;
    let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10)).map_err(io)?;
    stream.set_nodelay(true).map_err(io)?;
    stream
        .set_read_timeout(Some(timing.handshake))
        .map_err(io)?;
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(io)?;
    let handshake_error = |e: tungstenite::HandshakeError<_>| match e {
        tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r)) => bad(&format!(
            "gateway refused the connection (HTTP {})",
            r.status()
        )),
        tungstenite::HandshakeError::Failure(tungstenite::Error::Tls(e)) => {
            bad(&format!("TLS: {e}"))
        }
        tungstenite::HandshakeError::Failure(tungstenite::Error::Protocol(
            tungstenite::error::ProtocolError::SecWebSocketSubProtocolError(_),
        )) => bad("gateway speaks another protocol (update Hermes)"),
        _ => bad("WebSocket handshake failed"),
    };
    // Без заголовка Origin: локальный тикет gateway принимает только от «родного» клиента.
    let (ws, response) = if tls {
        tungstenite::client_tls_with_config(request, stream, None, None).map_err(handshake_error)?
    } else {
        tungstenite::client(request, MaybeTlsStream::Plain(stream)).map_err(handshake_error)?
    };
    let chosen = response
        .headers()
        .get(SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok());
    // Старый `hermes serve` при входе по ключу подпротокол не выбирает.
    if chosen != Some(PROTOCOL) && !(endpoint.token_auth && chosen.is_none()) {
        return Err(bad("gateway speaks another protocol (update Hermes)"));
    }
    let tcp = match ws.get_ref() {
        MaybeTlsStream::Plain(s) => Some(s),
        MaybeTlsStream::Rustls(s) => Some(&s.sock),
        _ => None,
    };
    if let Some(s) = tcp {
        s.set_read_timeout(Some(timing.poll)).map_err(io)?;
    }
    Ok(ws)
}

struct Pending {
    method: String,
    params: Value,
    deadline: Instant,
    started: Instant,
    /// `None` — свой запрос (`gateway.ping`).
    reply: Option<Reply>,
}

/// Живой сокет и то, что ждёт ответа.
struct Live {
    ws: Socket,
    label: String,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    /// Запросы агента, ждущие ответа окна (id как JSON-текст).
    asked: HashSet<String>,
    last_in: Instant,
    last_ping: Instant,
    /// Склейка: тип события → (когда отправлено, есть неотправленное).
    coalesced: HashMap<String, (Instant, bool)>,
    timing: Timing,
}

impl Live {
    fn new(ws: Socket, timing: &Timing, label: String) -> Self {
        let now = Instant::now();
        Self {
            ws,
            label,
            next_id: 0,
            pending: HashMap::new(),
            asked: HashSet::new(),
            last_in: now,
            last_ping: now,
            coalesced: HashMap::new(),
            timing: timing.clone(),
        }
    }

    fn send(&mut self, frame: &Value) -> Result<()> {
        self.ws
            .send(Message::text(frame.to_string()))
            .map_err(|e| HermesError::new(ErrorCode::Disconnected, format!("send: {e}")))
    }

    fn send_request(&mut self, method: &str, params: Value) -> Result<u64> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        Ok(id)
    }

    /// Кадры, пришедшие за шаг опроса (пусто — ничего). Ошибка — соединение потеряно.
    fn read(&mut self) -> std::result::Result<Vec<Value>, String> {
        // Ответ на ping WebSocket (pong) tungstenite ставит в очередь — дописать.
        match self.ws.flush() {
            Ok(()) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(e) => return Err(format!("socket: {e}")),
        }
        match self.ws.read() {
            Ok(Message::Text(text)) => {
                self.last_in = Instant::now();
                // Внутри сообщения — JSON-RPC построчно.
                Ok(text
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .filter_map(|l| {
                        serde_json::from_str(l)
                            .map_err(|e| log::warn!("hermes {}: bad frame: {e}", self.label))
                            .ok()
                    })
                    .collect())
            }
            Ok(Message::Close(_)) => Err("closed by Hermes".into()),
            Ok(_) => {
                self.last_in = Instant::now();
                Ok(Vec::new())
            }
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                Ok(Vec::new())
            }
            Err(e) => Err(format!("socket: {e}")),
        }
    }

    /// Разобрать кадр gateway: ответ, событие или запрос агента.
    fn dispatch(&mut self, frame: Value, shared: &Shared, subscribed: &mut BTreeSet<String>) {
        let Some(method) = frame.get("method").and_then(Value::as_str) else {
            return self.answer(frame, subscribed);
        };
        if method == "event" {
            let event = frame.get("params").cloned().unwrap_or(Value::Null);
            let kind = event["type"].as_str().unwrap_or("");
            if policy::COALESCED.contains(&kind) {
                let now = Instant::now();
                match self.coalesced.get_mut(kind) {
                    Some(entry) if now.duration_since(entry.0) < self.timing.coalesce => {
                        entry.1 = true;
                    }
                    _ => {
                        self.coalesced.insert(kind.to_string(), (now, false));
                        shared.emit(
                            json!({ "kind": "event", "event": { "type": kind, "payload": {} } }),
                        );
                    }
                }
            } else {
                if kind == "request.cancel"
                    && let Some(id) = event["payload"].get("id")
                {
                    // Gateway отозвал вопрос: ответ на него — уже `not_found`.
                    self.asked.remove(&id.to_string());
                }
                shared.emit(json!({ "kind": "event", "event": event }));
            }
            return;
        }
        let Some(id) = frame.get("id").cloned() else {
            return;
        };
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        if policy::WINDOW_REQUESTS.contains(&method) {
            self.asked.insert(id.to_string());
            shared.emit(json!({ "kind": "request", "id": id, "method": method, "params": params }));
        } else {
            // Агент не ждёт до своего срока: этот клиент так не умеет.
            let _ = self.send(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("{method} is not supported by nakama") },
            }));
        }
    }

    fn answer(&mut self, frame: Value, subscribed: &mut BTreeSet<String>) {
        let Some(pending) = frame["id"].as_u64().and_then(|id| self.pending.remove(&id)) else {
            return;
        };
        let Some(reply) = pending.reply else {
            return;
        };
        let ms = pending.started.elapsed().as_millis();
        let result = match frame.get("error") {
            Some(error) => {
                let e = gateway_error(error);
                log::info!(
                    "hermes {}: {} failed: {} ({ms} ms)",
                    self.label,
                    pending.method,
                    e.message
                );
                Err(e)
            }
            None => {
                let result = frame.get("result").cloned().unwrap_or(Value::Null);
                log::debug!("hermes {}: {} ({ms} ms)", self.label, pending.method);
                match policy::subscription(&pending.method, &pending.params, &result) {
                    Subscription::Add(id) => {
                        subscribed.insert(id);
                    }
                    Subscription::Remove(ids) => {
                        for id in ids {
                            subscribed.remove(&id);
                        }
                    }
                    Subscription::None => {}
                }
                Ok(result)
            }
        };
        let _ = reply.send(result);
    }

    /// Периодическое: ping, проверка живости, просроченные запросы, склеенные события.
    fn tick(&mut self, shared: &Shared) -> std::result::Result<(), String> {
        let now = Instant::now();
        if now.duration_since(self.last_in) >= self.timing.dead_after {
            return Err("Hermes stopped answering".into());
        }
        if now.duration_since(self.last_ping) >= self.timing.heartbeat {
            self.last_ping = now;
            self.next_id += 1;
            let id = self.next_id;
            self.send(
                &json!({ "jsonrpc": "2.0", "id": id, "method": "gateway.ping", "params": {} }),
            )
            .map_err(|e| e.message)?;
            self.pending.insert(
                id,
                Pending {
                    method: "gateway.ping".into(),
                    params: Value::Null,
                    deadline: now + self.timing.dead_after,
                    started: now,
                    reply: None,
                },
            );
        }
        self.pending.retain(|_, p| {
            if p.deadline > now {
                return true;
            }
            if let Some(reply) = p.reply.take() {
                let _ = reply.send(Err(timed_out()));
            }
            false
        });
        for (kind, (sent, dirty)) in self.coalesced.iter_mut() {
            if *dirty && sent.elapsed() >= self.timing.coalesce {
                *sent = now;
                *dirty = false;
                shared.emit(json!({ "kind": "event", "event": { "type": kind, "payload": {} } }));
            }
        }
        Ok(())
    }

    fn fail_pending(&mut self) {
        for (_, p) in self.pending.drain() {
            if let Some(reply) = p.reply {
                let _ = reply.send(Err(lost()));
            }
        }
        self.asked.clear();
    }

    fn close(&mut self) {
        let _ = self.ws.close(None);
        let until = Instant::now() + Duration::from_millis(300);
        // Дождаться ответного Close, чтобы gateway сразу увидел уход клиента.
        while Instant::now() < until {
            match self.ws.read() {
                Err(tungstenite::Error::Io(e))
                    if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(_) => break,
                Ok(_) => {}
            }
        }
    }
}
