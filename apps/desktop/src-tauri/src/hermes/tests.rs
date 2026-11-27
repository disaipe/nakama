//! Тесты соединения с тестовым gateway (WebSocket-сервер на `127.0.0.1:0`) и программы.

use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::Message;
use tungstenite::handshake::server::{Request, Response};
use tungstenite::http::HeaderValue;

use super::conn::{Attach, Conn, Endpoint, Meta, Sink, State, Timing};
use super::*;

fn fast() -> Timing {
    Timing {
        heartbeat: Duration::from_millis(100),
        dead_after: Duration::from_millis(800),
        backoff: vec![Duration::from_millis(50)],
        coalesce: Duration::from_millis(200),
        handshake: Duration::from_secs(2),
        poll: Duration::from_millis(5),
    }
}

fn until(timeout: Duration, f: impl Fn() -> bool) -> bool {
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if f() {
            return true;
        }
        thread::sleep(Duration::from_millis(5));
    }
    f()
}

/// Тестовый gateway: отвечает на методы, шлёт кадры из `push`, рвёт соединение по `kick`.
#[derive(Clone, Default)]
struct Fake {
    /// Всё, что прислал клиент (по соединениям: номер, кадр).
    received: Arc<Mutex<Vec<(usize, Value)>>>,
    push: Arc<Mutex<Vec<Value>>>,
    kick: Arc<AtomicBool>,
    /// Перестать отвечать и слать (зависший gateway).
    mute: Arc<AtomicBool>,
    accepted: Arc<AtomicUsize>,
    /// Тикеты из подпротокола и был ли заголовок Origin.
    tickets: Arc<Mutex<Vec<String>>>,
    origin: Arc<AtomicBool>,
    /// Старый Hermes (0.22): не выбирает подпротокол и не знает `runtime.describe`.
    old: Arc<AtomicBool>,
}

impl Fake {
    fn start() -> (Self, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/ws", listener.local_addr().unwrap());
        let fake = Fake::default();
        let f = fake.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let f = f.clone();
                thread::spawn(move || f.serve(stream));
            }
        });
        (fake, url)
    }

    // Тип ошибки callback (`ErrorResponse`) задаёт tungstenite.
    #[allow(clippy::result_large_err)]
    fn serve(&self, stream: std::net::TcpStream) {
        let n = self.accepted.fetch_add(1, Ordering::SeqCst) + 1;
        let tickets = self.tickets.clone();
        let origin = self.origin.clone();
        let old = self.old.load(Ordering::SeqCst);
        let callback = |req: &Request, mut resp: Response| {
            if req.headers().contains_key("origin") {
                origin.store(true, Ordering::SeqCst);
            }
            let offered = req
                .headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            // Вход по ключу в адресе (свой `serve`) — без подпротоколов.
            if !offered.is_empty() {
                let mut parts = offered.split(", ");
                assert_eq!(parts.next(), Some(conn::PROTOCOL));
                tickets
                    .lock()
                    .unwrap()
                    .push(parts.next().unwrap_or("").to_string());
            }
            if !old {
                resp.headers_mut().insert(
                    "sec-websocket-protocol",
                    HeaderValue::from_static(conn::PROTOCOL),
                );
            }
            Ok(resp)
        };
        let mut ws = tungstenite::accept_hdr(stream, callback).unwrap();
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(5)))
            .unwrap();
        let send = |ws: &mut tungstenite::WebSocket<std::net::TcpStream>, v: Value| {
            ws.send(Message::text(v.to_string())).is_ok()
        };
        send(
            &mut ws,
            json!({"jsonrpc": "2.0", "method": "event", "params": {"type": "gateway.ready", "payload": {}}}),
        );
        loop {
            if self.kick.swap(false, Ordering::SeqCst) {
                return; // разрыв без закрытия, как упавший процесс
            }
            if self.mute.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            let pushed: Vec<Value> = self.push.lock().unwrap().drain(..).collect();
            for v in pushed {
                send(&mut ws, v);
            }
            let text = match ws.read() {
                Ok(Message::Text(t)) => t,
                Ok(Message::Close(_)) => return,
                Ok(_) => continue,
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue;
                }
                Err(_) => return,
            };
            let frame: Value = serde_json::from_str(&text).unwrap();
            self.received.lock().unwrap().push((n, frame.clone()));
            let Some(method) = frame["method"].as_str() else {
                continue; // ответ клиента на запрос агента
            };
            let p = &frame["params"];
            if old && method == "runtime.describe" {
                send(
                    &mut ws,
                    json!({"jsonrpc": "2.0", "id": frame["id"], "error": {"code": -32601, "message": "unknown method: runtime.describe"}}),
                );
                continue;
            }
            let result = match method {
                "client.capabilities" => json!({"server_requests": ["approval", "clarify"]}),
                "runtime.describe" => json!({
                    "capabilities": ["event-replay-v1"],
                    "session_create": {"sources": ["gui", "tui"], "parameters": ["cwd", "title", "client", "source"]},
                }),
                "session.create" => json!({"session_id": "s1", "running": false}),
                "session.resume" if p["session_id"] == "gone" => {
                    send(
                        &mut ws,
                        json!({"jsonrpc": "2.0", "id": frame["id"], "error": {"code": 4001, "message": "not_found", "data": {"reason": "not_found"}}}),
                    );
                    continue;
                }
                "session.resume" => json!({"session_id": p["session_id"]}),
                "gateway.ping" => json!({"ok": true}),
                "session.info" => continue, // не отвечает: запрос висит
                "prompt.submit" => {
                    send(
                        &mut ws,
                        json!({"jsonrpc": "2.0", "id": frame["id"], "result": {"admission_id": "a1", "status": "queued"}}),
                    );
                    for (t, payload) in [
                        ("message.delta", json!({"text": "При"})),
                        ("message.delta", json!({"text": "вет"})),
                        (
                            "message.complete",
                            json!({"content": "Привет", "outcome": "completed"}),
                        ),
                    ] {
                        send(
                            &mut ws,
                            json!({"jsonrpc": "2.0", "method": "event", "params": {"type": t, "session_id": p["session_id"], "seq": 1, "payload": payload}}),
                        );
                    }
                    continue;
                }
                _ => json!({}),
            };
            send(
                &mut ws,
                json!({"jsonrpc": "2.0", "id": frame["id"], "result": result}),
            );
        }
    }

    fn methods(&self, conn_no: usize) -> Vec<String> {
        self.received
            .lock()
            .unwrap()
            .iter()
            .filter(|(n, f)| *n == conn_no && f["method"] != "gateway.ping")
            .filter_map(|(_, f)| f["method"].as_str().map(String::from))
            .collect()
    }

    fn find(&self, pred: impl Fn(&Value) -> bool) -> Option<Value> {
        self.received
            .lock()
            .unwrap()
            .iter()
            .map(|(_, f)| f)
            .find(|f| pred(f))
            .cloned()
    }
}

/// `attach` тестового gateway: каждый раз новый тикет; `fail_first` — первые попытки с ошибкой.
fn fake_attach(url: String, calls: Arc<AtomicUsize>, fail_first: usize) -> Attach {
    Arc::new(move |_profile| {
        let n = calls.fetch_add(1, Ordering::SeqCst);
        if n < fail_first {
            return Err(HermesError::new(
                ErrorCode::Gateway,
                "gateway starting: not ready",
            ));
        }
        Ok(Endpoint::local(
            url.clone(),
            vec![conn::PROTOCOL.into(), format!("hermes-gateway-ticket.t{n}")],
        ))
    })
}

fn collector() -> (Sink, Arc<Mutex<Vec<Value>>>) {
    let got = Arc::new(Mutex::new(Vec::new()));
    let g = got.clone();
    (
        Box::new(move |v| {
            g.lock().unwrap().push(v);
            true
        }),
        got,
    )
}

/// Тестовый gateway, соединение, события окна и число запусков attach.
type Started = (Fake, Arc<Conn>, Arc<Mutex<Vec<Value>>>, Arc<AtomicUsize>);

fn start(fail_first: usize) -> Started {
    let (fake, url) = Fake::start();
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Conn::start(
        "test".into(),
        None,
        fake_attach(url, calls.clone(), fail_first),
        fast(),
        Meta::default(),
    )
    .unwrap();
    let (sink, got) = collector();
    c.set_sink(sink);
    (fake, c, got, calls)
}

fn connected(c: &Conn) -> bool {
    c.status().state == State::Connected
}

fn events(got: &Mutex<Vec<Value>>, kind: &str) -> Vec<Value> {
    got.lock()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "event" && m["event"]["type"] == kind)
        .cloned()
        .collect()
}

#[test]
fn connects_with_ticket_and_reports_capabilities() {
    let (fake, c, got, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    assert_eq!(c.status().capabilities, ["event-replay-v1"]);
    assert_eq!(
        fake.methods(1)[..2],
        ["client.capabilities", "runtime.describe"]
    );
    assert_eq!(*fake.tickets.lock().unwrap(), ["hermes-gateway-ticket.t0"]);
    assert!(!fake.origin.load(Ordering::SeqCst), "no Origin header");
    let statuses: Vec<String> = got
        .lock()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "status")
        .map(|m| m["status"]["state"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(statuses.last().map(String::as_str), Some("connected"));
    c.stop();
}

#[test]
fn profile_connection_puts_its_profile_into_requests() {
    let (fake, url) = Fake::start();
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Conn::start(
        "test/work".into(),
        Some("work".into()),
        fake_attach(url, calls, 0),
        fast(),
        Meta::default(),
    )
    .unwrap();
    assert!(until(Duration::from_secs(3), || connected(&c)));
    let t = Duration::from_secs(2);
    c.request("session.list", json!({"scope": "stored"}), t)
        .unwrap();
    c.request("session.create", json!({"cwd": "/tmp"}), t)
        .unwrap();
    c.request(
        "session.mutate",
        json!({"session_id": "s1", "operation": "rename", "payload": {"title": "x"}}),
        t,
    )
    .unwrap();
    let list = fake.find(|f| f["method"] == "session.list").unwrap();
    assert_eq!(list["params"]["profile"], "work");
    let create = fake.find(|f| f["method"] == "session.create").unwrap();
    assert_eq!(create["params"]["profile"], "work");
    // session.mutate профиль не принимает — сессия находится по id.
    let mutate = fake.find(|f| f["method"] == "session.mutate").unwrap();
    assert!(mutate["params"].get("profile").is_none());

    // Повторная подписка после разрыва — тоже в профиле соединения.
    fake.kick.store(true, Ordering::SeqCst);
    assert!(until(Duration::from_secs(3), || fake
        .find(|f| f["method"] == "session.resume")
        .is_some()));
    let resume = fake.find(|f| f["method"] == "session.resume").unwrap();
    assert_eq!(resume["params"]["profile"], "work");
    c.stop();
}

#[test]
fn requests_pass_policy_and_events_reach_the_window() {
    let (fake, c, got, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    let t = Duration::from_secs(2);
    let created = c
        .request("session.create", json!({"cwd": "/tmp", "title": "x"}), t)
        .unwrap();
    assert_eq!(created["session_id"], "s1");
    let sent = fake.find(|f| f["method"] == "session.create").unwrap();
    assert_eq!(sent["params"]["source"], "gui");
    assert_eq!(sent["params"]["client"]["name"], policy::CLIENT_NAME);

    let denied = c
        .request("shell.exec", json!({"command": "id"}), t)
        .unwrap_err();
    assert_eq!(denied.code, ErrorCode::Denied);
    let invalid = c
        .request("session.create", json!({"yolo": true}), t)
        .unwrap_err();
    assert_eq!(invalid.code, ErrorCode::Invalid);
    assert!(fake.find(|f| f["method"] == "shell.exec").is_none());

    let r = c
        .request(
            "prompt.submit",
            json!({"session_id": "s1", "text": "hi", "input_id": "i1"}),
            t,
        )
        .unwrap();
    assert_eq!(r["status"], "queued");
    assert!(until(Duration::from_secs(2), || !events(
        &got,
        "message.complete"
    )
    .is_empty()));
    let deltas: Vec<Value> = events(&got, "message.delta")
        .iter()
        .map(|e| e["event"]["payload"]["text"].clone())
        .collect();
    assert_eq!(deltas, [json!("При"), json!("вет")]);
    assert_eq!(
        events(&got, "message.complete")[0]["event"]["session_id"],
        "s1"
    );
    c.stop();
}

#[test]
fn gateway_errors_carry_the_reason() {
    let (_fake, c, _, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    let e = c
        .request(
            "session.resume",
            json!({"session_id": "gone"}),
            Duration::from_secs(2),
        )
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::Gateway);
    assert_eq!(e.message, "not_found");
    assert_eq!(e.gateway.unwrap()["code"], 4001);
    c.stop();
}

#[test]
fn noisy_change_events_are_coalesced() {
    let (fake, c, got, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    fake.push.lock().unwrap().extend((0..30).map(|_| {
        json!({"jsonrpc": "2.0", "method": "event", "params": {"type": "sessions.changed", "payload": {}}})
    }));
    // Первое сразу, остальные — одним после окна склейки.
    assert!(until(Duration::from_secs(2), || events(
        &got,
        "sessions.changed"
    )
    .len()
        == 2));
    thread::sleep(Duration::from_millis(400));
    assert_eq!(events(&got, "sessions.changed").len(), 2);
    c.stop();
}

#[test]
fn agent_requests_go_to_the_window_or_are_refused() {
    let (fake, c, got, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    fake.push.lock().unwrap().extend([
        json!({"jsonrpc": "2.0", "id": "srq-1", "method": "approval", "params": {"command": "rm -rf build"}}),
        json!({"jsonrpc": "2.0", "id": "srq-2", "method": "preview.read", "params": {}}),
    ]);
    assert!(until(Duration::from_secs(2), || got
        .lock()
        .unwrap()
        .iter()
        .any(|m| m["kind"] == "request" && m["id"] == "srq-1")));
    assert!(until(Duration::from_secs(2), || fake
        .find(|f| f["id"] == "srq-2" && f["error"]["code"] == -32601)
        .is_some()));
    assert!(!got.lock().unwrap().iter().any(|m| m["id"] == "srq-2"));

    c.respond(json!("srq-1"), json!({"result": {"choice": "once"}}))
        .unwrap();
    assert!(until(Duration::from_secs(2), || fake
        .find(|f| f["id"] == "srq-1" && f["result"]["choice"] == "once")
        .is_some()));
    // Отозванный gateway вопрос — тоже нечему отвечать.
    fake.push.lock().unwrap().extend([
        json!({"jsonrpc": "2.0", "id": "srq-3", "method": "clarify", "params": {}}),
        json!({"jsonrpc": "2.0", "method": "event", "params": {"type": "request.cancel", "payload": {"id": "srq-3", "method": "clarify"}}}),
    ]);
    assert!(until(Duration::from_secs(2), || !events(
        &got,
        "request.cancel"
    )
    .is_empty()));
    assert_eq!(
        c.respond(json!("srq-3"), json!({"result": {}}))
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    // Повторный ответ на тот же запрос — уже нечему.
    let again = c
        .respond(json!("srq-1"), json!({"result": {}}))
        .unwrap_err();
    assert_eq!(again.code, ErrorCode::NotFound);
    c.stop();
}

#[test]
fn reconnects_with_a_new_ticket_and_resumes_sessions() {
    let (fake, c, got, calls) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    let t = Duration::from_secs(5);
    c.request("session.create", json!({}), t).unwrap();
    c.request("session.resume", json!({"session_id": "s2"}), t)
        .unwrap();
    c.request("session.detach", json!({"session_id": "s2"}), t)
        .unwrap();
    // Запрос без ответа в момент разрыва: исход неизвестен.
    let c2 = c.clone();
    let hanging = thread::spawn(move || c2.request("session.info", json!({"session_id": "s1"}), t));
    assert!(until(Duration::from_secs(2), || fake
        .find(|f| f["method"] == "session.info")
        .is_some()));
    fake.kick.store(true, Ordering::SeqCst);
    assert_eq!(
        hanging.join().unwrap().unwrap_err().code,
        ErrorCode::Disconnected
    );

    assert!(until(Duration::from_secs(3), || connected(&c)
        && calls.load(Ordering::SeqCst) == 2));
    assert_eq!(c.status().resumed, ["s1"]);
    let tickets = fake.tickets.lock().unwrap().clone();
    assert_eq!(tickets.len(), 2);
    assert_ne!(tickets[0], tickets[1]);
    let resumed = fake
        .received
        .lock()
        .unwrap()
        .iter()
        .find(|(n, f)| *n == 2 && f["method"] == "session.resume")
        .map(|(_, f)| f.clone())
        .unwrap();
    assert_eq!(
        resumed["params"],
        json!({"session_id": "s1", "omit_messages": true})
    );
    assert!(
        got.lock()
            .unwrap()
            .iter()
            .any(|m| m["status"]["state"] == "reconnecting")
    );
    c.stop();
}

#[test]
fn silent_gateway_is_dropped_and_reconnected() {
    let (fake, c, _, calls) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    fake.mute.store(true, Ordering::SeqCst);
    assert!(until(Duration::from_secs(3), || c.status().state
        == State::Reconnecting));
    fake.mute.store(false, Ordering::SeqCst);
    assert!(until(Duration::from_secs(3), || connected(&c)
        && calls.load(Ordering::SeqCst) >= 2));
    c.stop();
}

#[test]
fn requests_wait_for_the_connection() {
    let (_fake, c, _, calls) = start(2);
    let r = c
        .request("session.list", json!({}), Duration::from_secs(3))
        .unwrap();
    assert_eq!(r, json!({}));
    assert!(calls.load(Ordering::SeqCst) >= 3);
    c.stop();
}

#[test]
fn stop_closes_and_fails_later_requests() {
    let (_fake, c, got, _) = start(0);
    assert!(until(Duration::from_secs(3), || connected(&c)));
    c.stop();
    assert!(until(Duration::from_secs(2), || c.status().state == State::Closed));
    assert!(c.finished());
    let e = c
        .request("session.list", json!({}), Duration::from_millis(300))
        .unwrap_err();
    assert!(matches!(
        e.code,
        ErrorCode::Disconnected | ErrorCode::Timeout
    ));
    assert!(
        got.lock()
            .unwrap()
            .iter()
            .any(|m| m["status"]["state"] == "closed")
    );
}

#[test]
fn unapproved_program_fails_without_retries() {
    let calls = Arc::new(AtomicUsize::new(0));
    let n = calls.clone();
    let attach: Attach = Arc::new(move |_| {
        n.fetch_add(1, Ordering::SeqCst);
        Err(HermesError::new(ErrorCode::NotApproved, "not approved"))
    });
    let c = Conn::start("test".into(), None, attach, fast(), Meta::default()).unwrap();
    assert!(until(Duration::from_secs(2), || c.status().state == State::Failed));
    thread::sleep(Duration::from_millis(200));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(c.finished());
}

// ---------- программа ----------

fn script(dir: &Path, name: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    fs::write(&p, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    p
}

#[test]
fn program_is_found_in_path_then_local_bin() {
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    let home = tmp.path().join("home");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    let path_var = format!("relative:{}", bin.display());
    assert_eq!(resolve("", Some(&path_var), Some(&home)), None);
    let local = script(&home.join(".local/bin"), "hermes");
    assert_eq!(
        resolve("", Some(&path_var), Some(&home)),
        Some(local.clone())
    );
    let in_path = script(&bin, "hermes");
    assert_eq!(resolve("", Some(&path_var), Some(&home)), Some(in_path));
    assert_eq!(
        resolve("~/.local/bin/hermes", None, Some(&home)),
        Some(local.clone())
    );
    assert_eq!(
        resolve(&local.display().to_string(), None, None),
        Some(local)
    );
    // Своё имя без `/` — только из PATH, без запасного пути.
    assert_eq!(resolve("other", Some(&path_var), Some(&home)), None);
    fs::write(bin.join("noexec"), "").unwrap();
    assert_eq!(resolve("noexec", Some(&path_var), Some(&home)), None);
}

#[test]
fn approval_is_bound_to_the_shown_path() {
    let tmp = tempfile::tempdir().unwrap();
    let a = script(tmp.path(), "hermes-a");
    let b = script(tmp.path(), "hermes-b");
    let file = tmp.path().join("hermes.json");
    let program = Program::load(file.clone());
    let info = program.set(a.display().to_string()).unwrap();
    assert!(!info.approved);
    assert_eq!(
        program.launchable().unwrap_err().code,
        ErrorCode::NotApproved
    );
    let fp = info.fingerprint.unwrap();
    program.set(b.display().to_string()).unwrap();
    // Путь поменялся после показа — одобрять нечего.
    assert_eq!(
        program.approve(&fp).unwrap_err().code,
        ErrorCode::NotApproved
    );
    program.set(a.display().to_string()).unwrap();
    program.approve(&fp).unwrap();
    assert_eq!(program.launchable().unwrap(), a);
    // Сохранено на диск.
    let again = Program::load(file);
    assert!(again.info().approved);
    assert!(program.set("bad\npath".into()).is_err());
}

#[test]
fn attach_output_is_parsed_without_leaking_details() {
    let ok = parse_attach(
        br#"{"state":"ready","url":"ws://127.0.0.1:1/api/ws","protocols":["hermes-gateway-v1","hermes-gateway-ticket.x"],"ticket":"x"}"#,
    )
    .unwrap();
    assert_eq!(ok.protocols.len(), 2);
    assert!(!format!("{ok:?}").contains("ticket"));
    let e = parse_attach(
        br#"{"state":"refused","reason_code":"gateway_other_session","detail":"line one\nline two"}"#,
    )
    .unwrap_err();
    assert_eq!(
        e.message,
        "gateway refused: gateway_other_session: line one"
    );
    assert_eq!(parse_attach(b"oops").unwrap_err().code, ErrorCode::Gateway);
}

#[test]
fn profile_names_are_checked() {
    assert!(valid_profile("work"));
    assert!(valid_profile("my_profile-2"));
    assert!(!valid_profile(""));
    assert!(!valid_profile("-p"));
    assert!(!valid_profile("a b"));
    assert!(!valid_profile("../x"));
}

#[test]
fn state_reuses_live_connections_and_disconnects_per_plugin() {
    let (_fake, url) = Fake::start();
    let tmp = tempfile::tempdir().unwrap();
    let program = Arc::new(Program::load(tmp.path().join("hermes.json")));
    let exe = script(tmp.path(), "hermes");
    let fp = program
        .set(exe.display().to_string())
        .unwrap()
        .fingerprint
        .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let state = HermesState::new(
        program.clone(),
        fake_attach(url, calls.clone(), 0),
        Arc::new(crate::sync::secrets::Memory::default()),
        fast(),
    );

    let (sink, _) = collector();
    let e = state.connect("p", LOCAL, None, sink).unwrap_err();
    assert_eq!(e.code, ErrorCode::NotApproved);
    program.approve(&fp).unwrap();
    let (sink, _) = collector();
    state.connect("p", LOCAL, None, sink).unwrap();
    let (sink, second) = collector();
    state.connect("p", LOCAL, None, sink).unwrap();
    assert!(until(Duration::from_secs(3), || state
        .status("p", LOCAL, None)
        .is_some_and(|s| s.state == State::Connected)));
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "one socket per plugin and profile"
    );
    assert!(second.lock().unwrap().iter().any(|m| m["kind"] == "status"));
    assert!(
        state
            .request("p", LOCAL, None, "session.list", Value::Null, Some(2000))
            .is_ok()
    );
    assert_eq!(
        state
            .request("other", LOCAL, None, "session.list", Value::Null, None)
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    state.disconnect("p", None);
    assert!(state.status("p", LOCAL, None).is_none());
}

/// Настоящий gateway пользователя, только чтение: `attach`, рукопожатие, `session.list`.
/// Сессий не создаёт. Запуск: `cargo test -p nakama --lib hermes::tests::live -- --ignored`.
#[test]
#[ignore]
fn live_gateway_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let program = Arc::new(Program::load(tmp.path().join("hermes.json")));
    let info = program.info();
    let fp = info.fingerprint.expect("hermes in PATH");
    program.approve(&fp).unwrap();
    let state = HermesState::new(
        program.clone(),
        system_attach(program),
        Arc::new(crate::sync::secrets::Memory::default()),
        Timing::default(),
    );
    let (sink, got) = collector();
    state.connect("live", LOCAL, None, sink).unwrap();
    assert!(until(Duration::from_secs(60), || state
        .status("live", LOCAL, None)
        .is_some_and(|s| s.state == State::Connected)));
    let status = state.status("live", LOCAL, None).unwrap();
    assert!(status.capabilities.iter().any(|c| c == "event-replay-v1"));
    let list = state
        .request(
            "live",
            LOCAL,
            None,
            "session.list",
            json!({"picker": true, "limit": 3}),
            None,
        )
        .unwrap();
    let n = list["sessions"].as_array().map_or(0, |a| a.len());
    eprintln!(
        "live: {} sessions, capabilities {:?}",
        n, status.capabilities
    );
    assert!(n > 0);
    let denied = state
        .request("live", LOCAL, None, "shell.exec", json!({}), None)
        .unwrap_err();
    assert_eq!(denied.code, ErrorCode::Denied);
    // Пустые события приходят склеенными, а не десятками.
    eprintln!("live: {} window messages", got.lock().unwrap().len());
    state.disconnect("live", None);
}

#[test]
fn old_hermes_without_describe_and_subprotocol_connects_as_outdated() {
    let (fake, url) = Fake::start();
    fake.old.store(true, Ordering::SeqCst);
    // Свой `hermes serve` по SSH: вход по ключу, подпротокол не обязателен.
    let attach: Attach = Arc::new(move |_| {
        Ok(Endpoint {
            url: format!("{url}?token=k"),
            protocols: Vec::new(),
            token_auth: true,
            remote: false,
            status_base: None,
        })
    });
    let meta = Meta {
        connection: "c1".into(),
        remote: true,
    };
    let c = Conn::start("old".into(), None, attach, fast(), meta).unwrap();
    assert!(until(Duration::from_secs(3), || connected(&c)));
    let s = c.status();
    assert!(s.outdated && s.remote);
    assert_eq!(s.connection, "c1");
    assert!(s.capabilities.is_empty());
    // Создание сессии без описания gateway — понятный отказ, остальное работает.
    let e = c
        .request("session.create", json!({}), Duration::from_secs(2))
        .unwrap_err();
    assert!(e.message.contains("update Hermes"), "{}", e.message);
    assert!(
        c.request("session.list", json!({}), Duration::from_secs(2))
            .is_ok()
    );
    c.stop();
}

#[test]
fn local_gateway_must_choose_the_subprotocol() {
    let (fake, url) = Fake::start();
    fake.old.store(true, Ordering::SeqCst);
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Conn::start(
        "x".into(),
        None,
        fake_attach(url, calls, 0),
        fast(),
        Meta::default(),
    )
    .unwrap();
    assert!(until(Duration::from_secs(2), || c
        .status()
        .reason
        .is_some_and(|r| r.contains("another protocol"))));
    c.stop();
}

#[test]
fn remote_addresses_only_for_remote_endpoints() {
    let attach: Attach = Arc::new(|_| {
        Ok(Endpoint {
            url: "ws://192.0.2.1:9/api/ws".into(),
            protocols: vec![conn::PROTOCOL.into()],
            token_auth: false,
            remote: false,
            status_base: None,
        })
    });
    let c = Conn::start("x".into(), None, attach, fast(), Meta::default()).unwrap();
    assert!(until(Duration::from_secs(2), || c
        .status()
        .reason
        .is_some_and(|r| r.contains("not on this computer"))));
    c.stop();
}

#[test]
fn connections_are_validated_approved_and_removed() {
    use backend::{ConnectionSpec, Target};
    let tmp = tempfile::tempdir().unwrap();
    let program = Program::load(tmp.path().join("hermes.json"));
    let hosts = vec!["myhost".to_string()];
    let ssh = |host: &str| ConnectionSpec {
        id: String::new(),
        name: " Pi5 ".into(),
        target: Target::Ssh {
            host: host.into(),
            program: String::new(),
        },
    };
    assert_eq!(
        program
            .save_connection(ssh("evil"), &hosts)
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    let saved = program.save_connection(ssh("myhost"), &hosts).unwrap();
    assert!(saved.id.starts_with('c'));
    assert_eq!(saved.name, "Pi5");
    assert!(!program.connection_approved(&saved));
    program
        .approve_connection(&saved.id, &saved.fingerprint())
        .unwrap();
    assert!(program.connection_approved(&saved));
    // Сменилась программа на хосте — снова нужно одобрение; имя — нет.
    let mut renamed = saved.clone();
    renamed.name = "Малина".into();
    let renamed = program.save_connection(renamed, &hosts).unwrap();
    assert!(program.connection_approved(&renamed));
    let mut other = renamed.clone();
    other.target = Target::Ssh {
        host: "myhost".into(),
        program: "/opt/hermes".into(),
    };
    let other = program.save_connection(other, &hosts).unwrap();
    assert!(!program.connection_approved(&other));
    let mut bad = other.clone();
    bad.target = Target::Ssh {
        host: "myhost".into(),
        program: "x; $(rm -rf ~)".into(),
    };
    assert!(program.save_connection(bad, &hosts).is_err());
    // Вид подключения не меняется, адрес приводится к одному виду.
    let mut url = other.clone();
    url.target = Target::Url {
        url: "https://h:9119/".into(),
        username: "admin".into(),
    };
    assert!(program.save_connection(url, &hosts).is_err());
    let u = program
        .save_connection(
            ConnectionSpec {
                id: String::new(),
                name: "Офис".into(),
                target: Target::Url {
                    url: "https://h.example:9119/".into(),
                    username: "admin".into(),
                },
            },
            &hosts,
        )
        .unwrap();
    assert_eq!(
        u.target,
        Target::Url {
            url: "https://h.example:9119".into(),
            username: "admin".into()
        }
    );
    // Переживает перезапуск; этот компьютер — всегда первым.
    let reloaded = Program::load(tmp.path().join("hermes.json"));
    let (list, _) = reloaded.connections();
    assert_eq!(list.len(), 3);
    assert_eq!(list[0].id, backend::LOCAL);
    reloaded.remove_connection(&u.id).unwrap();
    assert!(reloaded.remove_connection(backend::LOCAL).is_err());
    assert_eq!(reloaded.connections().0.len(), 2);
}

#[test]
fn urls_are_normalized_and_checked() {
    use backend::normalize_url;
    assert_eq!(
        normalize_url(" http://pi:9119/ ").unwrap(),
        "http://pi:9119"
    );
    assert_eq!(
        normalize_url("https://h.example/hermes").unwrap(),
        "https://h.example/hermes"
    );
    for bad in [
        "ftp://h",
        "https://u:p@h",
        "https://h/?x=1",
        "h:9119",
        "javascript:alert(1)",
    ] {
        assert!(normalize_url(bad).is_err(), "{bad}");
    }
}

#[test]
fn ssh_argv_keeps_options_before_the_host() {
    let config = crate::ssh::SshConfig::locate().unwrap();
    let argv = backend::ssh_argv(&config, "myhost", &["-N"], &["bash", "-s"]);
    let dashdash = argv.iter().position(|a| a == "--").unwrap();
    assert_eq!(&argv[dashdash + 1..], ["myhost", "bash", "-s"]);
    assert!(argv[..dashdash].contains(&"BatchMode=yes".to_string()));
    assert!(argv[..dashdash].contains(&"-N".to_string()));
}

#[test]
fn script_lines_are_parsed() {
    use backend::{ScriptLine, parse_script_line};
    assert_eq!(
        parse_script_line("NAKAMA_READY 4321"),
        ScriptLine::Ready(4321)
    );
    assert_eq!(parse_script_line("NAKAMA_NOHERMES"), ScriptLine::NoHermes);
    assert_eq!(
        parse_script_line("NAKAMA_DIED boom here"),
        ScriptLine::Died("boom here".into())
    );
    assert_eq!(parse_script_line("NAKAMA_PID 7"), ScriptLine::Other);
}

/// Скрипт хоста в настоящем `bash -s` с поддельным `hermes`: ключ — второй строкой stdin
/// (в окружение `serve`, не в argv), READY с портом, конец stdin останавливает `serve`.
#[test]
fn remote_script_starts_serve_and_stops_on_eof() {
    use std::io::{BufRead, Write};
    let tmp = tempfile::tempdir().unwrap();
    let marker = tmp.path().join("token");
    let fake = tmp.path().join("hermes");
    fs::write(
        &fake,
        format!(
            "#!/bin/sh\nprintf '%s' \"$HERMES_DASHBOARD_SESSION_TOKEN $*\" > {}\necho 'HERMES_DASHBOARD_READY port=4555'\nexec sleep 30\n",
            marker.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
    let mut child = std::process::Command::new("bash")
        .arg("-s")
        .env("TMPDIR", tmp.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(backend::remote_script(&fake.display().to_string()).as_bytes())
        .unwrap();
    stdin.write_all(b"secret-key\n").unwrap();
    stdin.flush().unwrap();
    let mut out = std::io::BufReader::new(child.stdout.take().unwrap());
    let mut ready = None;
    for _ in 0..5 {
        let mut line = String::new();
        if out.read_line(&mut line).unwrap() == 0 {
            break;
        }
        if let backend::ScriptLine::Ready(p) = backend::parse_script_line(&line) {
            ready = Some(p);
            break;
        }
    }
    assert_eq!(ready, Some(4555));
    let seen = fs::read_to_string(&marker).unwrap();
    assert!(
        seen.starts_with("secret-key serve --isolated --host 127.0.0.1 --port 0"),
        "{seen}"
    );
    drop(stdin);
    let started = Instant::now();
    let status = child.wait().unwrap();
    assert!(status.success());
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "serve stopped on EOF"
    );
    // Временный журнал удалён.
    assert!(fs::read_dir(tmp.path()).unwrap().flatten().all(|e| {
        !e.file_name()
            .to_string_lossy()
            .starts_with("nakama-hermes.")
    }));
}

#[test]
fn remote_script_reports_missing_hermes() {
    use std::io::Write;
    let mut child = std::process::Command::new("bash")
        .arg("-s")
        .env("HOME", "/nonexistent")
        .env("PATH", "/usr/bin:/bin")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(backend::remote_script("/nonexistent/hermes").as_bytes())
        .unwrap();
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "NAKAMA_NOHERMES"
    );
}

/// Скрипт на хосте в настоящем `bash -s` (ввод — строками после скрипта).
fn run_bash(script: &str, input: &[&str], env: &[(&str, &str)]) -> Vec<u8> {
    use std::io::Write;
    let mut cmd = std::process::Command::new("bash");
    cmd.arg("-s")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(script.as_bytes()).unwrap();
    for l in input {
        stdin.write_all(format!("{l}\n").as_bytes()).unwrap();
    }
    drop(stdin);
    child.wait_with_output().unwrap().stdout
}

fn fake_program(dir: &Path, body: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    let fake = dir.join("hermes");
    fs::write(&fake, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
    fake.display().to_string()
}

/// `gateway attach` на хосте: профиль передаётся `-p`, без `--start`/`--recover`; JSON — одной
/// строкой `NAKAMA_ATTACH`; ответ JSON разбирается как у этого компьютера.
#[test]
fn attach_script_runs_gateway_attach_without_starting() {
    let tmp = tempfile::tempdir().unwrap();
    let args = tmp.path().join("args");
    let fake = fake_program(
        tmp.path(),
        &format!(
            "printf '%s' \"$*\" > {}\nprintf '{{\\n \"state\": \"ready\", \"url\": \"ws://127.0.0.1:4777/api/ws\",\\n \"protocols\": [\"hermes-gateway-v1\", \"hermes-gateway-ticket.t1\"]}}\\n'",
            args.display()
        ),
    );
    let out = run_bash(&backend::attach_script(&fake, Some("work")), &[], &[]);
    let text = String::from_utf8(out).unwrap();
    assert_eq!(
        fs::read_to_string(&args).unwrap(),
        "-p work gateway attach --json"
    );
    let line = text.lines().next().unwrap();
    let backend::ScriptLine::Attach(json) = backend::parse_script_line(line) else {
        panic!("{text}")
    };
    let ep = super::parse_attach(json.as_bytes()).unwrap();
    assert_eq!(ep.url, "ws://127.0.0.1:4777/api/ws");
    assert_eq!(ep.protocols.len(), 2);
    // Имя профиля не из допустимых символов в команду не попадает.
    run_bash(
        &backend::attach_script(&fake, Some("x'; rm -rf ~")),
        &[],
        &[],
    );
    assert_eq!(fs::read_to_string(&args).unwrap(), "gateway attach --json");
}

/// Старый Hermes: `gateway attach` нет (ошибка argparse) — `NAKAMA_NOATTACH`; нет программы —
/// `NAKAMA_NOHERMES`.
#[test]
fn attach_script_detects_old_hermes() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = fake_program(
        tmp.path(),
        "echo \"hermes gateway: 'attach' is not a hermes gateway command\" >&2\nexit 2",
    );
    let out = run_bash(&backend::attach_script(&fake, None), &[], &[]);
    assert_eq!(
        backend::parse_script_line(String::from_utf8_lossy(&out).trim()),
        backend::ScriptLine::NoAttach
    );
    let out = run_bash(
        &backend::attach_script("/nonexistent/hermes", None),
        &[],
        &[("HOME", "/nonexistent"), ("PATH", "/usr/bin:/bin")],
    );
    assert_eq!(String::from_utf8_lossy(&out).trim(), "NAKAMA_NOHERMES");
}

#[test]
fn forwarded_url_keeps_path_and_moves_port() {
    let (url, remote) =
        backend::forwarded_url("ws://127.0.0.1:4777/api/ws?native=1", 5000).unwrap();
    assert_eq!(
        (url.as_str(), remote),
        ("ws://127.0.0.1:5000/api/ws?native=1", 4777)
    );
    assert!(backend::forwarded_url("ws://10.0.0.5:4777/api/ws", 5000).is_err());
    assert!(backend::forwarded_url("wss://127.0.0.1:4777/api/ws", 5000).is_err());
}

/// Чтение файла хоста: настоящий путь (ссылка разрешена), байты как есть, предел размера,
/// «не найдено» и «не файл».
#[test]
fn file_script_reads_real_path_and_bytes() {
    let tmp = tempfile::tempdir().unwrap();
    let real = tmp.path().join("pic.png");
    fs::write(&real, b"\x89PNG\r\n\x1a\n\x00\xffdata").unwrap();
    let link = tmp.path().join("link.png");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let out = run_bash(
        &backend::file_script(1024),
        &[&link.display().to_string()],
        &[],
    );
    let (path, data) = backend::parse_file_reply(&out).unwrap();
    assert_eq!(path, fs::canonicalize(&real).unwrap().display().to_string());
    assert_eq!(data, b"\x89PNG\r\n\x1a\n\x00\xffdata");
    let out = run_bash(
        &backend::file_script(4),
        &[&real.display().to_string()],
        &[],
    );
    assert_eq!(
        backend::parse_file_reply(&out).unwrap_err().message,
        "too large"
    );
    let out = run_bash(&backend::file_script(1024), &["/nonexistent/x.png"], &[]);
    assert_eq!(
        backend::parse_file_reply(&out).unwrap_err().code,
        ErrorCode::NotFound
    );
    let out = run_bash(
        &backend::file_script(1024),
        &[&tmp.path().display().to_string()],
        &[],
    );
    assert_eq!(
        backend::parse_file_reply(&out).unwrap_err().message,
        "not a file"
    );
}

/// Папки хоста: только каталоги и ссылки на них, по имени без учёта регистра, путь — настоящий.
#[test]
fn dirs_script_lists_only_folders() {
    let tmp = tempfile::tempdir().unwrap();
    for d in ["beta", "Alpha", ".hidden", "с пробелом"] {
        fs::create_dir(tmp.path().join(d)).unwrap();
    }
    fs::write(tmp.path().join("file.txt"), "x").unwrap();
    std::os::unix::fs::symlink(tmp.path().join("beta"), tmp.path().join("to-beta")).unwrap();
    let dir = tmp.path().display().to_string();
    let v = backend::parse_dirs_reply(&dir, &run_bash(backend::DIRS_SCRIPT, &[&dir], &[]));
    let real = fs::canonicalize(tmp.path()).unwrap().display().to_string();
    assert_eq!(v["path"], real.as_str());
    let names: Vec<&str> = v["dirs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, [".hidden", "Alpha", "beta", "to-beta", "с пробелом"]);
    assert_eq!(v["dirs"][1]["path"], format!("{real}/Alpha").as_str());
    let v = backend::parse_dirs_reply(
        "/nonexistent",
        &run_bash(backend::DIRS_SCRIPT, &["/nonexistent"], &[]),
    );
    assert_eq!(v["error"], "not a folder");
    let out = run_bash(backend::HOME_SCRIPT, &[], &[("HOME", "/home/someone")]);
    assert_eq!(
        String::from_utf8_lossy(&out).trim(),
        "NAKAMA_HOME /home/someone"
    );
}

/// Настоящий хост по SSH, только чтение: `gateway attach` (у старого Hermes — свой `serve`),
/// рукопожатие, `session.list`, `session.transcript`, файлы хоста по SSH; после `stop` своих
/// процессов на хосте нет. Запуск:
/// `NAKAMA_LIVE_SSH=myhost cargo test -p nakama --lib hermes::tests::live_ssh -- --ignored --nocapture`.
#[test]
#[ignore]
fn live_ssh_read_only() {
    let host = std::env::var("NAKAMA_LIVE_SSH").expect("NAKAMA_LIVE_SSH=<alias>");
    let backend = Arc::new(backend::SshBackend::new(host.clone(), String::new()));
    let b = backend.clone();
    let attach: Attach = Arc::new(move |p| b.attach(p));
    let meta = Meta {
        connection: "live".into(),
        remote: true,
    };
    let started = Instant::now();
    let c = Conn::start("live-ssh".into(), None, attach, Timing::default(), meta).unwrap();
    assert!(
        until(Duration::from_secs(150), || connected(&c)),
        "{:?}",
        c.status().reason
    );
    let s = c.status();
    eprintln!(
        "live ssh: connected in {:?}, version {:?}, outdated {}",
        started.elapsed(),
        s.version,
        s.outdated
    );
    let list = c
        .request("session.list", json!({"limit": 3}), Duration::from_secs(30))
        .unwrap();
    let sessions = list["sessions"].as_array().cloned().unwrap_or_default();
    eprintln!("live ssh: {} sessions", sessions.len());
    if let Some(id) = sessions
        .first()
        .and_then(|s| s["session_id"].as_str().or(s["id"].as_str()))
    {
        let t = c.request(
            "session.transcript",
            json!({"session_id": id, "limit": 5}),
            Duration::from_secs(30),
        );
        eprintln!(
            "live ssh: session.transcript {}",
            match &t {
                Ok(v) => format!("{} rows", v["rows"].as_array().map_or(0, |a| a.len())),
                Err(e) => e.message.clone(),
            }
        );
    }
    let cwd = backend.default_cwd(None).unwrap().unwrap();
    eprintln!("live ssh: default cwd {cwd}");
    let dirs = backend.list_dirs(&cwd, None).unwrap();
    eprintln!(
        "live ssh: {} folders in cwd",
        dirs["dirs"].as_array().map_or(0, |a| a.len())
    );
    c.stop();
    backend.stop();
    thread::sleep(Duration::from_secs(3));
    let left = std::process::Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            &host,
            "pgrep -fc 'serve --isolated --host 127.0.0.1 --port 0 --skip-build' || true",
        ])
        .output()
        .unwrap();
    eprintln!(
        "live ssh: serve processes left: {}",
        String::from_utf8_lossy(&left.stdout).trim()
    );
}
