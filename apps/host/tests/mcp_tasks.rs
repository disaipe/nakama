//! Подкоманда `nakama-host mcp-tasks`: настоящий процесс, разговор по stdio (JSON-RPC в строке).

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[test]
fn mcp_tasks_over_stdio() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join(".nakama").join("tasks");
    std::fs::create_dir_all(&dir).unwrap();
    let task = "---\nid: T1\ntitle: Export CSV\nstatus: running\nrole: coder\n---\n\n## Постановка\n\nWrite the export.\n";
    std::fs::write(dir.join("T1.md"), task).unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_nakama-host"))
        .args(["mcp-tasks", "--project"])
        .arg(tmp.path())
        .args(["--task", "T1", "--attempt", "2", "--tools", "worker"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut ask = |msg: Value| -> Value {
        writeln!(stdin, "{msg}").unwrap();
        stdin.flush().unwrap();
        serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap()
    };

    let init = ask(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}));
    assert_eq!(init["result"]["serverInfo"]["name"], "nakama-tasks");
    let show = ask(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "task_show", "arguments": {}}}));
    let text = show["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        text.contains("Write the export.") && text.contains("attempt: 2"),
        "{text}"
    );
    let done = ask(json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": {"name": "task_complete", "arguments": {"summary": "export ready"}}}));
    assert!(done["result"]["isError"].is_null(), "{done}");
    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success());

    let events = std::fs::read_to_string(dir.join("T1.events.jsonl")).unwrap();
    let e: Value = serde_json::from_str(events.trim_end()).unwrap();
    assert_eq!(
        (&e["task"], &e["attempt"], &e["type"]),
        (&json!("T1"), &json!(2), &json!("complete"))
    );
    assert_eq!(std::fs::read_to_string(dir.join("T1.md")).unwrap(), task);
}

#[test]
fn mcp_tasks_bad_arguments() {
    let out = Command::new(env!("CARGO_BIN_EXE_nakama-host"))
        .args(["mcp-tasks", "--task", "T1"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty(), "stdout занят протоколом");
    assert!(String::from_utf8_lossy(&out.stderr).contains("--project"));
}
