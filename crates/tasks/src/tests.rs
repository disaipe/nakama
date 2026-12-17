//! Тесты формата событий, чтения задач и разговора с сервером по stdio (JSON-RPC в строке).

use crate::events::{self, BlockKind, Body, Event};
use crate::store::{self, Snapshot};
use crate::{Config, ToolSet, mcp};
use serde_json::{Value, json};
use std::path::Path;

const GOAL: &str = "---\nid: T1\ntitle: Goal\nstatus: running\nrole: planner\nkind: goal\n---\n\n## Постановка\n\nexport history\n";

const PARENT: &str = "\u{feff}---\r\nid: T2\r\ntitle: Parent\r\nstatus: done   # comment\r\nrole: coder\r\nparent_goal: T1\r\nattempts:\r\n  - n: 1\r\n    outcome: complete\r\n    summary: parser ready\r\n---\r\n\r\n## Постановка\r\n\r\nparser\r\n";

const CHILD: &str = "---\nid: T3\ntitle: Export CSV\nstatus: running\nrole: coder\nparents: [T2]\nparent_goal: T1\nattempts:\n  - n: 1\n    agent: claude-code\n---\n\n## Постановка\n\nWrite the CSV export.\n\n## Критерии приёмки\n\n- file has a header\n\n## Журнал\n\n- 19:05 started\n";

fn project() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    let dir = store::tasks_dir(tmp.path());
    std::fs::create_dir_all(&dir).unwrap();
    for (name, text) in [("T1.md", GOAL), ("T2.md", PARENT), ("T3.md", CHILD)] {
        std::fs::write(dir.join(name), text).unwrap();
    }
    tmp
}

fn cfg(root: &Path, task: &str, tools: ToolSet) -> Config {
    Config {
        project: root.to_path_buf(),
        task: task.into(),
        attempt: 1,
        tools,
    }
}

/// Разговор: строки запросов на вход `serve`, ответы построчно.
fn talk(cfg: &Config, requests: &[Value]) -> Vec<Value> {
    let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
    let mut out = Vec::new();
    mcp::serve(cfg, input.as_bytes(), &mut out).unwrap();
    String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn call(id: u64, name: &str, args: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}})
}

fn text(reply: &Value) -> &str {
    reply["result"]["content"][0]["text"].as_str().unwrap()
}

fn is_error(reply: &Value) -> bool {
    reply["result"]["isError"] == json!(true)
}

fn event_lines(root: &Path, task: &str) -> Vec<Value> {
    let path = events::events_path(&store::tasks_dir(root), task);
    let raw = std::fs::read_to_string(path).unwrap();
    assert!(raw.ends_with('\n'), "строка заканчивается \\n");
    raw.lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[test]
fn utc_time_format() {
    assert_eq!(events::format_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(events::format_utc(1_798_651_260), "2026-12-30T17:21:00Z");
    assert_eq!(events::format_utc(951_782_400), "2000-02-29T00:00:00Z");
}

#[test]
fn event_line_matches_plan_format() {
    let mut e = Event::new(
        "T17",
        2,
        Body::Block {
            reason: "need a token".into(),
            kind: BlockKind::Login,
        },
    );
    e.ts = "2026-12-10T19:21:00Z".into();
    let v: Value = serde_json::from_str(&e.to_line()).unwrap();
    assert_eq!(
        v,
        json!({"v": 1, "ts": "2026-12-10T19:21:00Z", "task": "T17", "attempt": 2,
            "type": "block", "reason": "need a token", "kind": "login"})
    );
    assert!(!e.to_line().contains('\n'));
    assert_eq!(Event::parse(&e.to_line()), Some(e));
    // Другая версия, неизвестный вид, битая строка: не события.
    assert!(
        Event::parse(r#"{"v":2,"ts":"x","task":"T1","attempt":1,"type":"comment","text":"a"}"#)
            .is_none()
    );
    assert!(Event::parse(r#"{"v":1,"ts":"x","task":"T1","attempt":1,"type":"dance"}"#).is_none());
    assert!(Event::parse("{\"v\":1,").is_none());
}

#[test]
fn append_starts_new_line_after_broken_tail() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("T1.events.jsonl");
    std::fs::write(&path, "{\"v\":1,\"broken").unwrap();
    let e = Event::new("T1", 1, Body::Comment { text: "hi".into() });
    events::append(&path, &e).unwrap();
    events::append(&path, &e).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<&str> = raw.split('\n').collect();
    assert_eq!(lines.len(), 4, "обрывок, две строки, пустой хвост: {raw:?}");
    assert_eq!(lines[0], "{\"v\":1,\"broken");
    assert_eq!(events::read_all(&path).len(), 2);
}

#[test]
fn reads_task_files_with_bom_crlf_and_comments() {
    let t = store::parse_task(PARENT, "T2");
    assert_eq!(t.id, "T2");
    assert_eq!(t.status, "done");
    assert_eq!(t.parent_goal.as_deref(), Some("T1"));
    assert_eq!(store::last_summary(&t), Some("parser ready"));
    assert!(t.body.contains("## Постановка"));
    let c = store::parse_task(CHILD, "T3");
    assert_eq!(c.parents, vec!["T2"]);
    assert_eq!(c.attempts.len(), 1);
    // Без frontmatter: только id файла, весь текст в теле.
    let plain = store::parse_task("just text\n", "T9");
    assert_eq!(
        (plain.id.as_str(), plain.body.as_str()),
        ("T9", "just text\n")
    );
    assert!(store::valid_id("T17") && !store::valid_id("T") && !store::valid_id("../T1"));
}

#[test]
fn worker_conversation() {
    let tmp = project();
    let c = cfg(tmp.path(), "T3", ToolSet::Worker);
    let replies = talk(
        &c,
        &[
            json!({"jsonrpc": "2.0", "id": 0, "method": "server/discover"}),
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
            call(3, "task_comment", json!({"text": "found the parser"})),
            call(4, "task_show", json!({})),
            call(5, "task_create", json!({"title": "x"})),
            call(6, "task_complete", json!({})),
            call(
                7,
                "task_complete",
                json!({"summary": "done", "changed_files": ["src/a.ts"], "checks_run": "npm test"}),
            ),
            json!({"jsonrpc": "2.0", "id": 8, "method": "ping"}),
        ],
    );
    assert_eq!(replies.len(), 9, "на уведомление ответа нет");
    assert_eq!(replies[0]["error"]["code"], -32601);
    assert_eq!(replies[1]["result"]["protocolVersion"], "2025-11-25");
    assert_eq!(replies[1]["result"]["serverInfo"]["name"], "nakama-tasks");
    let names: Vec<&str> = replies[2]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        ["task_show", "task_comment", "task_complete", "task_block"]
    );
    assert!(!is_error(&replies[3]));
    let shown = text(&replies[4]);
    assert!(shown.starts_with("# T3: Export CSV"), "{shown}");
    assert!(shown.contains("Write the CSV export.") && shown.contains("- file has a header"));
    assert!(
        shown.contains("- T2 (done): Parent. Result: parser ready"),
        "{shown}"
    );
    assert!(shown.contains("(attempt 1): found the parser"), "{shown}");
    assert_eq!(
        replies[5]["error"]["code"], -32602,
        "инструмент чужого набора"
    );
    assert!(is_error(&replies[6]) && text(&replies[6]).contains("summary is required"));
    assert!(!is_error(&replies[7]));
    assert_eq!(replies[8]["result"], json!({}));

    let lines = event_lines(tmp.path(), "T3");
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["type"], "comment");
    let done = &lines[1];
    assert_eq!(
        (&done["v"], &done["task"], &done["attempt"], &done["type"]),
        (&json!(1), &json!("T3"), &json!(1), &json!("complete"))
    );
    assert_eq!(done["changed_files"], json!(["src/a.ts"]));
    assert_eq!(done["checks_run"], json!(["npm test"]));
    assert!(done.get("verdict").is_none(), "без вердикта поля нет");
    // Файл задачи сервер не трогает.
    let md = std::fs::read_to_string(store::tasks_dir(tmp.path()).join("T3.md")).unwrap();
    assert_eq!(md, CHILD);
}

#[test]
fn reviewer_verdict() {
    let tmp = project();
    let c = cfg(tmp.path(), "T3", ToolSet::Worker);
    let r = talk(
        &c,
        &[
            call(
                1,
                "task_complete",
                json!({"summary": "x", "verdict": "maybe"}),
            ),
            call(
                2,
                "task_complete",
                json!({"summary": "IDOR in update", "verdict": "changes_requested"}),
            ),
        ],
    );
    assert!(is_error(&r[0]) && text(&r[0]).contains("verdict: expected"));
    assert!(!is_error(&r[1]));
    let lines = event_lines(tmp.path(), "T3");
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["verdict"], "changes_requested");
    let e = events::Event::parse(&lines[0].to_string()).unwrap();
    assert!(matches!(
        e.body,
        Body::Complete {
            verdict: Some(events::Verdict::ChangesRequested),
            ..
        }
    ));
}

#[test]
fn worker_block_and_bad_kind() {
    let tmp = project();
    let c = cfg(tmp.path(), "T3", ToolSet::Worker);
    let r = talk(
        &c,
        &[
            call(
                1,
                "task_block",
                json!({"reason": "which delimiter?", "kind": "maybe"}),
            ),
            call(
                2,
                "task_block",
                json!({"reason": "which delimiter?", "kind": "question"}),
            ),
        ],
    );
    assert!(is_error(&r[0]));
    assert!(!is_error(&r[1]));
    let lines = event_lines(tmp.path(), "T3");
    assert_eq!(lines.len(), 1);
    assert_eq!(
        (&lines[0]["type"], &lines[0]["kind"]),
        (&json!("block"), &json!("question"))
    );
}

#[test]
fn planner_conversation() {
    let tmp = project();
    let c = cfg(tmp.path(), "T1", ToolSet::Planner);
    let replies = talk(
        &c,
        &[
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            call(
                2,
                "task_create",
                json!({"title": "No criteria", "body": "b"}),
            ),
            call(
                3,
                "task_create",
                json!({"title": "Docs", "body": "write docs", "acceptance": ["README updated"], "parents": ["T9"]}),
            ),
            call(
                4,
                "task_create",
                json!({"title": "Docs", "body": "write docs", "acceptance": ["README updated"], "parents": ["T3"], "checks": ["npm run lint"]}),
            ),
            call(
                5,
                "task_create",
                json!({"title": "Tests", "body": "add tests", "acceptance": ["tests pass"], "role": "reviewer"}),
            ),
            call(6, "task_link", json!({"parent": "T4", "child": "T5"})),
            call(7, "task_link", json!({"parent": "T5", "child": "T3"})),
            call(8, "task_link", json!({"parent": "T5", "child": "T5"})),
            call(9, "task_list", json!({})),
            call(10, "task_complete", json!({"summary": "x"})),
        ],
    );
    let names: Vec<&str> = replies[0]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "task_show",
            "task_comment",
            "task_create",
            "task_link",
            "task_list"
        ]
    );
    assert!(is_error(&replies[1]) && text(&replies[1]).contains("acceptance"));
    assert!(is_error(&replies[2]) && text(&replies[2]).contains("unknown task T9"));
    assert_eq!(text(&replies[3]), "Created T4 (backlog).");
    assert_eq!(text(&replies[4]), "Created T5 (backlog).");
    assert!(!is_error(&replies[5]), "T5 ждёт T4");
    // T3 → T2, T4 → T3, T5 → T4: связь «T3 ждёт T5» замкнула бы круг.
    assert!(is_error(&replies[6]) && text(&replies[6]).contains("cycle"));
    assert!(is_error(&replies[7]));
    let listed: Value = serde_json::from_str(text(&replies[8])).unwrap();
    let ids: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["T2", "T3", "T4", "T5"]);
    assert_eq!(listed[0]["summary"], "parser ready");
    assert_eq!(listed[3]["parents"], json!(["T4"]));
    assert_eq!(listed[3]["role"], "reviewer");
    assert_eq!(
        replies[9]["error"]["code"], -32602,
        "у планировщика нет task_complete"
    );

    let lines = event_lines(tmp.path(), "T1");
    let kinds: Vec<&str> = lines.iter().map(|l| l["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["create", "create", "link"]);
    assert_eq!(lines[0]["id"], "T4");
    assert_eq!(lines[0]["checks"], json!(["npm run lint"]));
    assert_eq!(lines[0]["role"], "coder", "роль по умолчанию");
    let snap = Snapshot::load(&store::tasks_dir(tmp.path())).unwrap();
    assert_eq!(snap.next_id(), "T6");
}

#[test]
fn missing_task_folder_and_task() {
    let tmp = tempfile::tempdir().unwrap();
    let c = cfg(tmp.path(), "T1", ToolSet::Worker);
    let r = talk(&c, &[call(1, "task_show", json!({}))]);
    assert!(is_error(&r[0]) && text(&r[0]).contains("task folder not found"));
    let tmp = project();
    let c = cfg(tmp.path(), "T42", ToolSet::Worker);
    let r = talk(
        &c,
        &[
            call(1, "task_show", json!({})),
            json!("not an object"),
            json!({"oops": 1}),
        ],
    );
    assert!(is_error(&r[0]) && text(&r[0]).contains("T42 not found"));
    assert_eq!(r[1]["error"]["code"], -32600);
    assert_eq!(r.len(), 2, "сообщение без метода и id: молчим");
    let mut out = Vec::new();
    mcp::serve(&c, "{not json\n".as_bytes(), &mut out).unwrap();
    assert!(String::from_utf8(out).unwrap().contains("-32700"));
}

#[test]
fn parses_arguments() {
    let a = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let c = Config::parse(&a(&[
        "--project",
        "/home/u/my-project",
        "--task=T17",
        "--attempt",
        "2",
        "--tools",
        "planner",
    ]))
    .unwrap()
    .unwrap();
    assert_eq!(c.project, Path::new("/home/u/my-project"));
    assert_eq!(
        (c.task.as_str(), c.attempt, c.tools),
        ("T17", 2, ToolSet::Planner)
    );
    assert!(Config::parse(&a(&["--help"])).unwrap().is_none());
    assert!(Config::parse(&a(&["--project", "rel", "--task", "T1", "--attempt", "1"])).is_err());
    assert!(Config::parse(&a(&["--project", "/p", "--task", "../x", "--attempt", "1"])).is_err());
    assert!(Config::parse(&a(&["--project", "/p", "--task", "T1", "--attempt", "0"])).is_err());
    assert!(
        Config::parse(&a(&[
            "--project",
            "/p",
            "--task",
            "T1",
            "--attempt",
            "1",
            "--tools",
            "x"
        ]))
        .is_err()
    );
    let w = Config::parse(&a(&["--project", "/p", "--task", "T1", "--attempt", "1"]))
        .unwrap()
        .unwrap();
    assert_eq!(w.tools, ToolSet::Worker);
}
