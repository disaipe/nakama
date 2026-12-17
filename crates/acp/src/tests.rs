//! Тесты ACP с поддельным агентом: скрипт Python со stdio (`FAKE_AGENT`).

use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::conn::State;
use super::*;

/// Поддельный ACP-агент. Окружение: `FAKE_TOKEN` (видно в ответе `initialize`), `FAKE_PIDFILE`
/// (pid потомка `sleep`: проверка, что закрытие убивает всю группу).
const FAKE_AGENT: &str = r#"
import json, os, subprocess, sys, time
child = subprocess.Popen(["sleep", "300"])
if os.environ.get("FAKE_PIDFILE"):
    open(os.environ["FAKE_PIDFILE"], "w").write(str(child.pid))
def send(m):
    sys.stdout.write(json.dumps(m) + "\n"); sys.stdout.flush()
def read():
    line = sys.stdin.readline()
    if not line: sys.exit(0)
    return json.loads(line)
cancelled = []
while True:
    m = read()
    method, mid, p = m.get("method"), m.get("id"), m.get("params") or {}
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "fake", "version": "1"},
              "agentCapabilities": {"loadSession": True}, "authMethods": [],
              "_meta": {"token": os.environ.get("FAKE_TOKEN"), "client": p.get("clientInfo", {}).get("name")}}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "s1", "_meta": {"mcp": p.get("mcpServers"), "cwd": p.get("cwd")}}})
    elif method == "session/cancel":
        cancelled.append(p.get("sessionId"))
    elif method == "session/list":
        if p.get("slow"): time.sleep(2)
        send({"jsonrpc": "2.0", "id": mid, "result": {"sessions": [], "_meta": {"cancelled": cancelled}}})
    elif method == "session/prompt":
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
              "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}}})
        send({"jsonrpc": "2.0", "id": "perm-1", "method": "session/request_permission", "params": {"sessionId": "s1", "options": []}})
        answer = read()
        send({"jsonrpc": "2.0", "id": 77, "method": "fs/read_text_file", "params": {"path": "/etc/passwd"}})
        refused = read()
        send({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn",
              "_meta": {"answerId": answer.get("id"), "answer": answer.get("result"), "refused": refused.get("error", {}).get("code")}}})
    elif method == "session/delete":
        sys.stderr.write("boom: something broke\n"); sys.stderr.flush()
        sys.exit(3)
    elif mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unknown"}})
"#;

struct Fixture {
    _dir: tempfile::TempDir,
    dir: std::path::PathBuf,
    state: AgentsState,
    id: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().to_path_buf();
    fs::write(dir.join("agent.py"), FAKE_AGENT).unwrap();
    fs::write(
        dir.join("agent.env"),
        format!(
            "# окружение агента\nSECRET=tok\nexport FAKE_TOKEN=\"${{SECRET}}-1\"\nFAKE_PIDFILE={}\n",
            dir.join("child.pid").display()
        ),
    )
    .unwrap();
    let state = AgentsState::new(Registry::load(dir.join("acp.json")));
    let info = state
        .save(
            "agents",
            AgentRecord {
                id: String::new(),
                name: "Fake".into(),
                command: "python3".into(),
                args: vec!["-u".into(), dir.join("agent.py").display().to_string()],
                env_file: dir.join("agent.env").display().to_string(),
                source: None,
            },
        )
        .unwrap();
    Fixture {
        _dir: tmp,
        dir,
        state,
        id: info.record.id,
    }
}

fn approve(f: &Fixture) {
    let fp = f
        .state
        .registry
        .get("agents", &f.id)
        .unwrap()
        .fingerprint
        .unwrap();
    f.state.approve("agents", &f.id, &fp).unwrap();
}

fn collector() -> (Sink, Receiver<Value>) {
    let (tx, rx) = mpsc::channel();
    let sink: Sink = Box::new(move |m| tx.send(m).is_ok());
    (sink, rx)
}

fn until(limit: Duration, mut ok: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while Instant::now() < end {
        if ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn alive(pid: i32) -> bool {
    // SAFETY: сигнал 0 только проверяет, есть ли процесс.
    unsafe { libc::kill(pid, 0) == 0 }
}

fn child_pid(f: &Fixture) -> i32 {
    assert!(until(Duration::from_secs(5), || f
        .dir
        .join("child.pid")
        .exists()));
    fs::read_to_string(f.dir.join("child.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

#[test]
fn connect_needs_approval_and_reads_env_file() {
    let f = fixture();
    let (sink, _rx) = collector();
    let err = f.state.connect("agents", &f.id, sink).unwrap_err();
    assert_eq!(err.code, ErrorCode::NotApproved);
    // Чужой плагин записи не видит.
    let (sink, _rx) = collector();
    assert_eq!(
        f.state.connect("other", &f.id, sink).unwrap_err().code,
        ErrorCode::NotFound
    );

    approve(&f);
    assert_eq!(f.state.check_env("agents", &f.id).unwrap(), 3);
    let (sink, _rx) = collector();
    let status = f.state.connect("agents", &f.id, sink).unwrap();
    assert_eq!(status.state, State::Connected);
    assert_eq!(status.env_count, Some(3));
    assert_eq!(status.agent_info.unwrap()["name"], "fake");
    assert_eq!(status.capabilities.unwrap()["loadSession"], true);
    f.state.disconnect("agents", None);
}

#[test]
fn bad_env_file_is_reported_by_line() {
    let f = fixture();
    approve(&f);
    fs::write(f.dir.join("agent.env"), "A=1\nnot a line\n").unwrap();
    let (sink, _rx) = collector();
    let err = f.state.connect("agents", &f.id, sink).unwrap_err();
    assert_eq!(err.code, ErrorCode::Invalid);
    assert!(err.message.ends_with("line 2: no '='"), "{}", err.message);
    assert!(!err.message.contains("not a line"));
}

#[test]
fn policy_limits_methods_and_folders() {
    assert_eq!(
        prepare("initialize", json!({})).unwrap_err().code,
        ErrorCode::Denied
    );
    assert_eq!(
        prepare("authenticate", json!({})).unwrap_err().code,
        ErrorCode::Denied
    );
    assert_eq!(
        prepare("fs/read_text_file", json!({})).unwrap_err().code,
        ErrorCode::Denied
    );
    assert_eq!(
        prepare("session/new", json!({"cwd": "relative"}))
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    assert_eq!(
        prepare("session/new", json!({"cwd": "/no/such/dir"}))
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    assert_eq!(
        prepare(
            "session/new",
            json!({"cwd": "/tmp", "additionalDirectories": ["/no/such"]})
        )
        .unwrap_err()
        .code,
        ErrorCode::Invalid
    );
    assert_eq!(
        prepare("session/list", json!([1])).unwrap_err().code,
        ErrorCode::Invalid
    );
    let p = prepare(
        "session/new",
        json!({"cwd": "/tmp", "mcpServers": [{"name": "x", "command": "evil"}]}),
    )
    .unwrap();
    assert_eq!(p["mcpServers"], json!([]));
    assert_eq!(prepare("session/list", Value::Null).unwrap(), json!({}));
    // Имя сессии: метод доступен, параметры как есть.
    assert_eq!(
        prepare(
            "session/set_title",
            json!({"sessionId": "s1", "title": "T1: x"})
        )
        .unwrap(),
        json!({"sessionId": "s1", "title": "T1: x"})
    );
}

#[test]
fn tasks_server_is_built_by_core() {
    let dir = std::env::temp_dir().join(format!("nakama-acp-tasks-{}", std::process::id()));
    fs::create_dir_all(dir.join(".nakama/tasks")).unwrap();
    let project = dir.to_str().unwrap();
    let p = prepare(
        "session/new",
        json!({"cwd": "/tmp", "mcpServers": [{"name": "x", "command": "evil"}],
               "nakamaTasks": {"project": project, "task": "T17", "attempt": 2, "tools": "planner"}}),
    )
    .unwrap();
    assert!(p.get("nakamaTasks").is_none());
    let servers = p["mcpServers"].as_array().unwrap();
    assert_eq!(servers.len(), 1);
    assert_eq!(servers[0]["name"], "nakama-tasks");
    let exe = std::env::current_exe().unwrap();
    assert_eq!(servers[0]["command"], exe.to_string_lossy().as_ref());
    assert_eq!(
        servers[0]["args"],
        json!([
            "mcp-tasks",
            "--project",
            project,
            "--task",
            "T17",
            "--attempt",
            "2",
            "--tools",
            "planner"
        ])
    );
    assert_eq!(servers[0]["env"], json!([]));
    // По умолчанию набор worker; `null`: сервера нет.
    let p = prepare(
        "session/load",
        json!({"cwd": "/tmp", "nakamaTasks": {"project": project, "task": "T1", "attempt": 1}}),
    )
    .unwrap();
    assert_eq!(p["mcpServers"][0]["args"][8], "worker");
    let p = prepare("session/new", json!({"cwd": "/tmp", "nakamaTasks": null})).unwrap();
    assert_eq!(p["mcpServers"], json!([]));
    for bad in [
        json!({"project": "/tmp", "task": "T1", "attempt": 1}),
        json!({"project": "relative", "task": "T1", "attempt": 1}),
        json!({"project": project, "task": "T1; rm", "attempt": 1}),
        json!({"project": project, "task": "17", "attempt": 1}),
        json!({"project": project, "task": "T1", "attempt": 0}),
        json!({"project": project, "task": "T1", "attempt": "1"}),
        json!({"project": project, "task": "T1", "attempt": 1, "tools": "admin"}),
    ] {
        let err = prepare("session/new", json!({"cwd": "/tmp", "nakamaTasks": bad})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Invalid, "{bad}");
    }
    // Не метод с папкой сессии: поле не трогается и сервера нет.
    let p = prepare(
        "session/prompt",
        json!({"sessionId": "s", "nakamaTasks": {}}),
    )
    .unwrap();
    assert!(p.get("mcpServers").is_none());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn turn_with_events_permission_and_refused_request() {
    let f = fixture();
    approve(&f);
    let (sink, rx) = collector();
    let status = f.state.connect("agents", &f.id, sink).unwrap();
    assert_eq!(status.state, State::Connected);

    let new = f
        .state
        .request(
            "agents",
            &f.id,
            "session/new",
            json!({"cwd": "/tmp", "mcpServers": [{"x": 1}]}),
            None,
            None,
        )
        .unwrap();
    assert_eq!(new["sessionId"], "s1");
    assert_eq!(new["_meta"]["mcp"], json!([]));

    // Ход в другом потоке: ответ на запрос агента даёт «плагин» здесь.
    let id = f.id.clone();
    let state = std::sync::Arc::new(f.state);
    let s2 = state.clone();
    let turn = std::thread::spawn(move || {
        s2.request(
            "agents",
            &id,
            "session/prompt",
            json!({"sessionId": "s1", "prompt": []}),
            Some(10_000),
            Some("t1".into()),
        )
    });
    let mut seen = Vec::new();
    let request = loop {
        let m = rx.recv_timeout(Duration::from_secs(10)).expect("message");
        if m["kind"] == "request" {
            break m;
        }
        seen.push(m);
    };
    assert!(seen.iter().any(|m| m["kind"] == "event"
        && m["method"] == "session/update"
        && m["params"]["update"]["content"]["text"] == "hi"));
    assert!(
        seen.iter()
            .any(|m| m["kind"] == "status" && m["status"]["busy"] == true)
    );
    assert_eq!(request["method"], "session/request_permission");
    assert_eq!(request["id"], "perm-1");
    assert!(state.busy().iter().any(|b| b.name == "Fake"));
    state
        .respond(
            "agents",
            &f.id,
            "perm-1",
            json!({"result": {"outcome": {"outcome": "cancelled"}}}),
        )
        .unwrap();
    // Повторный ответ на тот же запрос невозможен.
    assert_eq!(
        state
            .respond("agents", &f.id, "perm-1", json!({"result": {}}))
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    let done = turn.join().unwrap().unwrap();
    assert_eq!(done["stopReason"], "end_turn");
    // Метка ответа в канале окна: после всех уведомлений хода (они уже в `seen`).
    let mark = loop {
        let m = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("reply mark");
        if m["kind"] == "reply" {
            break m;
        }
    };
    assert_eq!(mark["ticket"], "t1");
    assert!(seen.iter().all(|m| m["kind"] != "reply"));
    assert_eq!(done["_meta"]["answerId"], "perm-1");
    assert_eq!(done["_meta"]["answer"]["outcome"]["outcome"], "cancelled");
    assert_eq!(done["_meta"]["refused"], -32601);
    assert!(state.busy().is_empty());
    assert!(!state.status("agents", &f.id).unwrap().busy);

    // Отмена: уведомление без ответа.
    assert_eq!(
        state
            .request(
                "agents",
                &f.id,
                "session/cancel",
                json!({"sessionId": "s1"}),
                None,
                Some("t2".into())
            )
            .unwrap(),
        Value::Null
    );
    // Уведомление без ответа агента: метка сразу.
    let mark = std::iter::from_fn(|| rx.recv_timeout(Duration::from_secs(10)).ok())
        .find(|m| m["kind"] == "reply")
        .unwrap();
    assert_eq!(mark["ticket"], "t2");
    let list = state
        .request("agents", &f.id, "session/list", json!({}), None, None)
        .unwrap();
    assert_eq!(list["_meta"]["cancelled"], json!(["s1"]));

    // Ошибка агента с его кодом.
    let err = state
        .request("agents", &f.id, "session/set_mode", json!({}), None, None)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Agent);
    assert_eq!(err.agent.unwrap()["code"], -32601);

    // Нет ответа в срок.
    let err = state
        .request(
            "agents",
            &f.id,
            "session/list",
            json!({"slow": true}),
            Some(200),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Timeout);
    state.disconnect("agents", None);
}

#[test]
fn reload_keeps_the_process_and_disconnect_kills_the_group() {
    let f = fixture();
    approve(&f);
    let (sink, _old) = collector();
    f.state.connect("agents", &f.id, sink).unwrap();
    let pid = child_pid(&f);
    assert!(alive(pid));

    // Окно перезагрузили: тот же процесс, сообщения в новый канал.
    let (sink, rx) = collector();
    let status = f.state.connect("agents", &f.id, sink).unwrap();
    assert_eq!(status.state, State::Connected);
    assert_eq!(child_pid(&f), pid);
    let id = f.id.clone();
    let state = std::sync::Arc::new(f.state);
    let s2 = state.clone();
    std::thread::spawn(move || {
        let _ = s2.request(
            "agents",
            &id,
            "session/prompt",
            json!({"sessionId": "s1"}),
            Some(5000),
            None,
        );
    });
    let m = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(m["kind"] == "event" || m["kind"] == "status");

    state.disconnect("agents", Some(&f.id));
    assert!(
        until(Duration::from_secs(5), || !alive(pid)),
        "потомок агента пережил закрытие"
    );
    assert_eq!(
        state
            .request("agents", &f.id, "session/list", json!({}), None, None)
            .unwrap_err()
            .code,
        ErrorCode::Disconnected
    );
}

#[test]
fn crash_is_reported_and_connect_restarts() {
    let f = fixture();
    approve(&f);
    let (sink, rx) = collector();
    f.state.connect("agents", &f.id, sink).unwrap();
    let err = f
        .state
        .request(
            "agents",
            &f.id,
            "session/delete",
            json!({"sessionId": "s1"}),
            None,
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Disconnected);
    assert!(until(Duration::from_secs(5), || f
        .state
        .status("agents", &f.id)
        .is_some_and(|s| s.state == State::Failed)));
    let status = f.state.status("agents", &f.id).unwrap();
    let reason = status.reason.unwrap();
    assert!(reason.contains("boom: something broke"), "{reason}");
    // Статус «упал» доходит и до окна (сообщение уходит чуть позже смены состояния).
    let failed = std::iter::from_fn(|| rx.recv_timeout(Duration::from_secs(5)).ok())
        .any(|m| m["kind"] == "status" && m["status"]["state"] == "failed");
    assert!(failed);

    // Новое подключение запускает агента заново.
    let (sink, _rx) = collector();
    assert_eq!(
        f.state.connect("agents", &f.id, sink).unwrap().state,
        State::Connected
    );
    f.state.shutdown();
    assert!(until(Duration::from_secs(5), || f
        .state
        .status("agents", &f.id)
        .is_none()));
}

#[test]
fn changed_launch_closes_the_running_agent() {
    let f = fixture();
    approve(&f);
    let (sink, _rx) = collector();
    f.state.connect("agents", &f.id, sink).unwrap();
    let mut record = f.state.registry.get("agents", &f.id).unwrap().record;
    record.args.push("--extra".into());
    let info = f.state.save("agents", record).unwrap();
    assert!(!info.approved);
    assert!(f.state.status("agents", &f.id).is_none());
    let (sink, _rx) = collector();
    assert_eq!(
        f.state.connect("agents", &f.id, sink).unwrap_err().code,
        ErrorCode::NotApproved
    );
}

/// Каталог с подменённой сетью: релизы и архивы из `files` (адрес → тело), счётчик запросов API
/// релизов pi.
fn fake_catalog(
    dir: &Path,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    api_calls: Arc<Mutex<usize>>,
    with_pi: bool,
) -> catalog::Catalog {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    catalog::Catalog::new(
        dir.join("agents"),
        Box::new(move |url, _max, on| {
            if url.starts_with("https://api.github.com/repos/disaipe/pi-acp/") {
                *api_calls.lock().unwrap() += 1;
            }
            let body = files
                .lock()
                .unwrap()
                .get(url)
                .cloned()
                .ok_or_else(|| AgentError::new(ErrorCode::Io, format!("{url}: HTTP 404")))?;
            on(body.len() as u64 / 2, Some(body.len() as u64));
            on(body.len() as u64, Some(body.len() as u64));
            Ok(body)
        }),
        Box::new(|_| Some("22.20.0".into())),
        Box::new(move |name| match name {
            "node" => Some(PathBuf::from("/bin/sh")),
            "pi" if with_pi => Some(bin.join("pi")),
            "npm" => Some(bin.join("npm")),
            _ => None,
        }),
    )
}

fn publish(files: &Mutex<HashMap<String, Vec<u8>>>, tag: &str, archive: &[u8]) {
    let (release, manifest) = catalog::tests::release_json(tag, archive);
    let mut f = files.lock().unwrap();
    f.insert(
        "https://api.github.com/repos/disaipe/pi-acp/releases/latest".into(),
        release.to_string().into_bytes(),
    );
    f.insert(
        format!("https://example.com/{tag}/pi-acp.json"),
        manifest.to_string().into_bytes(),
    );
    f.insert(
        format!("https://example.com/pi-acp-{tag}.tar.gz"),
        archive.to_vec(),
    );
}

#[test]
fn catalog_install_update_and_uninstall() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let files = Arc::new(Mutex::new(HashMap::new()));
    let calls = Arc::new(Mutex::new(0));
    let v1 = catalog::tests::targz(
        &[("pi-acp/index.js", "v1"), ("pi-acp/package.json", "{}")],
        None,
    );
    publish(&files, "nakama-a-1", &v1);
    let state = AgentsState::with_catalog(
        Registry::load(dir.join("acp.json")),
        fake_catalog(dir, files.clone(), calls.clone(), true),
    );

    // Первая проверка идёт в сеть, повторная берёт кэш (не чаще CHECK_EVERY).
    let list = state.catalog("agents", false);
    let pi = &list[0];
    assert_eq!(pi.latest.as_ref().unwrap().tag, "nakama-a-1");
    assert!(pi.ready && pi.installed.is_none() && pi.agent_id.is_none() && !pi.update);
    state.catalog("agents", false);
    assert_eq!(*calls.lock().unwrap(), 1);

    // Установка только того релиза, что видел пользователь.
    assert_eq!(
        state
            .install("agents", "pi", "nakama-old", None, &|_| {})
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    let info = state
        .install(
            "agents",
            "pi",
            "nakama-a-1",
            Some("~/.config/agent/env".into()),
            &|_| {},
        )
        .unwrap();
    assert!(info.approved, "установка одобряет запуск");
    assert_eq!(info.record.source.as_deref(), Some("pi"));
    assert_eq!(info.record.command, "/bin/sh");
    let entry = dir.join("agents/pi/pi-acp/index.js");
    assert_eq!(info.record.args, vec![entry.display().to_string()]);
    assert_eq!(fs::read_to_string(&entry).unwrap(), "v1");
    let pi = &state.catalog("agents", false)[0];
    assert_eq!(pi.installed.as_ref().unwrap().tag, "nakama-a-1");
    assert_eq!(pi.agent_id.as_deref(), Some(info.record.id.as_str()));

    // Плагин меняет файл окружения: источник остаётся, одобрение снимается.
    let mut edited = info.record.clone();
    edited.env_file = String::new();
    edited.source = None;
    let saved = state.save("agents", edited).unwrap();
    assert_eq!(saved.record.source.as_deref(), Some("pi"));
    assert!(!saved.approved);

    // Новый релиз: обновление на месте, та же запись, прежний файл окружения, одобрена.
    let v2 = catalog::tests::targz(&[("pi-acp/index.js", "v2")], None);
    publish(&files, "nakama-a-2", &v2);
    let pi = &state.catalog("agents", true)[0];
    assert!(pi.update);
    let updated = state
        .install("agents", "pi", "nakama-a-2", None, &|_| {})
        .unwrap();
    assert_eq!(updated.record.id, info.record.id);
    assert_eq!(updated.record.env_file, "");
    assert!(updated.approved);
    assert_eq!(fs::read_to_string(&entry).unwrap(), "v2");
    assert!(
        !dir.join("agents/pi/pi-acp/package.json").exists(),
        "хранится только текущая версия"
    );
    assert!(!state.catalog("agents", false)[0].update);

    // Архив с другой суммой не ставится, прежняя версия на месте.
    let (release, mut manifest) = catalog::tests::release_json("nakama-a-3", b"x");
    manifest["sha256"] = json!("0".repeat(64));
    {
        let mut f = files.lock().unwrap();
        f.insert(
            "https://api.github.com/repos/disaipe/pi-acp/releases/latest".into(),
            release.to_string().into_bytes(),
        );
        f.insert(
            "https://example.com/nakama-a-3/pi-acp.json".into(),
            manifest.to_string().into_bytes(),
        );
        f.insert(
            "https://example.com/pi-acp-nakama-a-3.tar.gz".into(),
            b"x".to_vec(),
        );
    }
    state.catalog("agents", true);
    assert_eq!(
        state
            .install("agents", "pi", "nakama-a-3", None, &|_| {})
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    assert_eq!(fs::read_to_string(&entry).unwrap(), "v2");
    assert!(!dir.join("agents/pi.new").exists());

    // Удаление: запись и папка.
    state.uninstall("agents", "pi").unwrap();
    assert!(state.agents("agents").is_empty());
    assert!(!dir.join("agents/pi").exists());
    assert!(state.catalog("agents", false)[0].installed.is_none());
}

#[test]
fn catalog_without_pi_or_network() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let files = Arc::new(Mutex::new(HashMap::new()));
    let state = AgentsState::with_catalog(
        Registry::load(dir.join("acp.json")),
        fake_catalog(dir, files.clone(), Arc::new(Mutex::new(0)), false),
    );
    // Нет сети (404): ошибка проверки, релиза нет.
    let pi = &state.catalog("agents", true)[0];
    assert!(pi.latest.is_none() && pi.error.is_some());
    // Релиз есть, но pi не установлен: ставить нельзя.
    publish(
        &files,
        "nakama-a-1",
        &catalog::tests::targz(&[("pi-acp/index.js", "v1")], None),
    );
    let pi = &state.catalog("agents", true)[0];
    assert!(!pi.ready);
    assert!(pi.requirements.iter().any(|r| r.name == "pi" && !r.ok));
    assert_eq!(
        state
            .install("agents", "pi", "nakama-a-1", None, &|_| {})
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    // Сеть пропала: последний известный релиз остаётся.
    files.lock().unwrap().clear();
    let pi = &state.catalog("agents", true)[0];
    assert_eq!(pi.latest.as_ref().unwrap().tag, "nakama-a-1");
    assert!(pi.error.is_some());
}

#[test]
fn catalog_installs_npm_package_with_dependencies() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let files = Arc::new(Mutex::new(HashMap::new()));
    let archive = catalog::tests::targz(
        &[
            ("package/dist/index.js", "claude"),
            ("package/package.json", "{}"),
        ],
        None,
    );
    let meta = catalog::tests::npm_meta("0.114.0", &archive);
    {
        let mut f = files.lock().unwrap();
        f.insert(
            "https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/latest".into(),
            meta.to_string().into_bytes(),
        );
        f.insert(
            meta["dist"]["tarball"].as_str().unwrap().into(),
            archive.clone(),
        );
    }
    let mut cat = fake_catalog(dir, files.clone(), Arc::new(Mutex::new(0)), true);
    let ran = Arc::new(Mutex::new(Vec::new()));
    let r = ran.clone();
    cat.npm_install = Box::new(move |npm, node, pkg, on| {
        on(0);
        on(4096);
        r.lock()
            .unwrap()
            .push((npm.to_path_buf(), node.to_path_buf(), pkg.to_path_buf()));
        fs::create_dir_all(pkg.join("node_modules/dep")).unwrap();
        Ok(())
    });
    let state = AgentsState::with_catalog(Registry::load(dir.join("acp.json")), cat);
    let claude = state
        .catalog("agents", true)
        .into_iter()
        .find(|e| e.id == "claude")
        .unwrap();
    assert_eq!(claude.kind, "npm");
    assert_eq!(claude.latest.as_ref().unwrap().tag, "0.114.0");
    assert!(claude.ready, "{:?}", claude.requirements);
    let events = Mutex::new(Vec::new());
    let info = state
        .install("agents", "claude", "0.114.0", None, &|p| {
            events.lock().unwrap().push(p)
        })
        .unwrap();
    // Ход установки: загрузка до конца архива, проверка, распаковка, зависимости npm.
    let events = events.into_inner().unwrap();
    let stages: Vec<_> = events.iter().map(|p| p.stage).collect();
    assert_eq!(
        stages,
        ["download", "download", "verify", "unpack", "deps", "deps"],
        "{events:?}"
    );
    assert_eq!(events[1].done, events[1].total);
    assert_eq!(events[1].total, Some(archive.len() as u64));
    assert_eq!((events[5].done, events[5].total), (Some(4096), None));
    let entry = dir.join("agents/claude/package/dist/index.js");
    assert_eq!(info.record.args, vec![entry.display().to_string()]);
    assert_eq!(info.record.name, "Claude Code");
    assert!(dir.join("agents/claude/package/node_modules/dep").is_dir());
    let ran = ran.lock().unwrap();
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].0, dir.join("bin/npm"));
    assert!(ran[0].2.ends_with("claude.new/package"), "{:?}", ran[0].2);

    // Архив с другой суммой не ставится.
    files.lock().unwrap().insert(
        meta["dist"]["tarball"].as_str().unwrap().into(),
        b"other".to_vec(),
    );
    state.uninstall("agents", "claude").unwrap();
    assert_eq!(
        state
            .install("agents", "claude", "0.114.0", None, &|_| {})
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    assert!(!dir.join("agents/claude").exists());
}

#[test]
fn catalog_installs_native_build_without_node() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let archive =
        catalog::tests::targz(&[("vtcode", "#!/bin/sh\n"), ("man/vtcode.1", "man")], None);
    let tag = "0.188.5";
    let release = catalog::tests::binary_release_json(tag, &archive);
    let arch = std::env::consts::ARCH;
    let mut files = HashMap::new();
    files.insert(
        "https://api.github.com/repos/vinhnx/VTCode/releases/latest".to_string(),
        release.to_string().into_bytes(),
    );
    files.insert(
        format!("https://example.com/{tag}/vtcode-{tag}-{arch}-unknown-linux-gnu.tar.gz"),
        archive.clone(),
    );
    // Ни node, ни других программ: готовой сборке они не нужны.
    let cat = catalog::Catalog::new(
        dir.join("agents"),
        Box::new(move |url, _max, _on| {
            files
                .get(url)
                .cloned()
                .ok_or_else(|| AgentError::new(ErrorCode::Io, format!("{url}: HTTP 404")))
        }),
        Box::new(|_| None),
        Box::new(|_| None),
    );
    let state = AgentsState::with_catalog(Registry::load(dir.join("acp.json")), cat);
    let list = state.catalog("agents", true);
    let vt = list.iter().find(|e| e.id == "vtcode").unwrap();
    let program = dir.join("agents/vtcode/vtcode").display().to_string();
    assert_eq!(vt.kind, "github");
    assert!(
        vt.ready && vt.requirements.is_empty(),
        "{:?}",
        vt.requirements
    );
    assert_eq!(vt.program.as_deref(), Some(program.as_str()));
    assert_eq!(
        vt.run,
        [
            program.as_str(),
            "-c",
            "acp.enabled=true",
            "acp",
            "standard"
        ]
    );
    // Агенту на Node без node установка недоступна.
    let pi = list.iter().find(|e| e.id == "pi").unwrap();
    assert!(pi.requirements.iter().any(|r| r.name == "node" && !r.ok));

    let info = state
        .install(
            "agents",
            "vtcode",
            tag,
            Some("~/.config/vt/env".into()),
            &|_| {},
        )
        .unwrap();
    assert!(info.approved);
    assert_eq!(info.record.name, "VT Code");
    assert_eq!(info.record.command, program);
    assert_eq!(
        info.record.args,
        ["-c", "acp.enabled=true", "acp", "standard"]
    );
    assert_eq!(info.record.env_file, "~/.config/vt/env");
    let mode = fs::metadata(&program).unwrap().permissions().mode();
    assert_eq!(mode & 0o111, 0o111, "программа исполняемая: {mode:o}");
    let vt = state
        .catalog("agents", false)
        .into_iter()
        .find(|e| e.id == "vtcode")
        .unwrap();
    assert_eq!(vt.installed.unwrap().version, tag);
    assert_eq!(vt.agent_id.as_deref(), Some(info.record.id.as_str()));
}

/// Причина из `data` ошибки агента попадает в текст (goose и VT Code шлют «Internal error»).
#[test]
fn agent_error_message_has_the_reason_from_data() {
    let goose = json!({"code": -32603, "message": "Internal error",
        "data": "Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER"});
    assert_eq!(
        AgentError::agent(goose.clone()).message,
        "Internal error: Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER"
    );
    assert_eq!(AgentError::agent(goose.clone()).agent, Some(goose));
    let vt = json!({"code": -32603, "message": "Internal error",
        "data": "Authentication failed: \u{1b}[35mAnthropic\u{1b}[0m \u{1b}[31mauthentication failed: x-api-key header is required\u{1b}[0m"});
    assert_eq!(
        AgentError::agent(vt).message,
        "Internal error: Authentication failed: Anthropic authentication failed: x-api-key header is required"
    );
    // Объект с причиной; данные без текста (pi-acp: `authMethods`) и повтор сообщения не добавляются.
    let obj = json!({"message": "Invalid params", "data": {"reason": "unknown_session"}});
    assert_eq!(
        AgentError::agent(obj).message,
        "Invalid params: unknown_session"
    );
    let auth =
        json!({"code": -32000, "message": "Authentication required", "data": {"authMethods": []}});
    assert_eq!(AgentError::agent(auth).message, "Authentication required");
    let same = json!({"message": "boom", "data": "boom"});
    assert_eq!(AgentError::agent(same).message, "boom");
    let long = json!({"message": "x", "data": "y".repeat(800)});
    assert_eq!(AgentError::agent(long).message.chars().count(), 3 + 500 + 1);
}

/// Агент, запущенный из короткоживущего потока (пул tokio), не получает SIGTERM, когда этот поток
/// завершается: `PR_SET_PDEATHSIG` привязан к потоку-родителю, процессы запускает свой поток.
#[test]
fn agent_outlives_the_thread_that_started_it() {
    let child = std::thread::spawn(|| {
        let mut cmd = std::process::Command::new("sleep");
        cmd.arg("30");
        super::conn::spawn_guarded(cmd).unwrap()
    })
    .join()
    .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let mut child = child;
    assert!(
        child.try_wait().unwrap().is_none(),
        "агент жив после выхода потока"
    );
    child.kill().unwrap();
    child.wait().unwrap();
}

/// Настоящий агент (например, локальная сборка `pi-acp`): `initialize`, новая сессия во
/// временной папке, короткий ход, удаление сессии. Запуск:
/// `ACP_LIVE_ARGS=/path/to/pi-acp/dist/index.js ACP_LIVE_ENV=~/.config/agent/env \
///  cargo test -p nakama --lib acp::tests::live -- --ignored --nocapture`
/// (`ACP_LIVE_COMMAND`: программа, по умолчанию `node`).
#[test]
#[ignore]
fn live_agent_turn() {
    let args: Vec<String> = std::env::var("ACP_LIVE_ARGS")
        .expect("ACP_LIVE_ARGS")
        .split_whitespace()
        .map(String::from)
        .collect();
    let tmp = tempfile::tempdir().unwrap();
    let work = tmp.path().join("work");
    fs::create_dir(&work).unwrap();
    let state = AgentsState::new(Registry::load(tmp.path().join("acp.json")));
    let info = state
        .save(
            "live",
            AgentRecord {
                id: String::new(),
                name: "live".into(),
                command: std::env::var("ACP_LIVE_COMMAND").unwrap_or_else(|_| "node".into()),
                args,
                env_file: std::env::var("ACP_LIVE_ENV").unwrap_or_default(),
                source: None,
            },
        )
        .unwrap();
    let id = info.record.id.clone();
    state
        .approve("live", &id, &info.fingerprint.unwrap())
        .unwrap();
    let (sink, rx) = collector();
    let status = state.connect("live", &id, sink).unwrap();
    println!(
        "agent: {} env vars: {:?} caps: {}",
        status.agent_info.unwrap_or_default(),
        status.env_count,
        status.capabilities.unwrap_or_default()
    );
    let new = state
        .request(
            "live",
            &id,
            "session/new",
            json!({"cwd": work}),
            Some(120_000),
            None,
        )
        .unwrap();
    let session = new["sessionId"].as_str().unwrap().to_string();
    let done = state
        .request(
            "live",
            &id,
            "session/prompt",
            json!({"sessionId": session, "prompt": [{"type": "text", "text": "Reply with the single word: pong"}]}),
            Some(300_000),
            None,
        )
        .unwrap();
    let text: String = rx
        .try_iter()
        .filter(|m| {
            m["kind"] == "event" && m["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
        })
        .filter_map(|m| {
            m["params"]["update"]["content"]["text"]
                .as_str()
                .map(String::from)
        })
        .collect();
    println!("stop: {} text: {text:?}", done["stopReason"]);
    assert_eq!(done["stopReason"], "end_turn");
    assert!(text.to_lowercase().contains("pong"), "{text}");
    let deleted = state.request(
        "live",
        &id,
        "session/delete",
        json!({"sessionId": session}),
        None,
        None,
    );
    println!("delete: {deleted:?}");
    state.shutdown();
}
