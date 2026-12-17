//! MCP-сервер `nakama-tasks` по stdio: JSON-RPC 2.0, одно сообщение в строке.
//!
//! Методы: `initialize`, `ping`, `tools/list`, `tools/call`; уведомления (`notifications/*`)
//! без ответа; на остальные запросы `-32601` (Claude Code первым шлёт `server/discover` и ждёт
//! именно такого отказа, см. «Итоги пробы» в плане). Ошибка инструмента (нет поля, цикл,
//! неизвестный родитель) возвращается результатом с `isError: true`, чтобы модель её прочла.
//! Описания инструментов по-английски: их читает модель, а не человек.

use crate::events::{self, BlockKind, Body, Event, Verdict};
use crate::store::{self, Snapshot};
use crate::{Config, SERVER_NAME, ToolSet};
use serde_json::{Value, json};
use std::io::{BufRead, Write};

/// Версия протокола, если клиент не назвал свою.
pub const DEFAULT_PROTOCOL: &str = "2025-06-18";

/// Обслуживать запросы до конца входа (агент закрыл stdin).
pub fn serve(cfg: &Config, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(reply) = handle_line(cfg, &line) {
            output.write_all(reply.to_string().as_bytes())?;
            output.write_all(b"\n")?;
            output.flush()?;
        }
    }
    Ok(())
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// Ответ на одну строку; уведомление: `None`.
pub fn handle_line(cfg: &Config, line: &str) -> Option<Value> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return Some(error(Value::Null, -32700, "parse error")),
    };
    let Some(obj) = msg.as_object() else {
        return Some(error(Value::Null, -32600, "invalid request"));
    };
    let method = obj.get("method").and_then(Value::as_str);
    let id = obj.get("id").cloned();
    let (Some(method), Some(id)) = (method, id) else {
        // Уведомление или ответ клиента на наш запрос (мы запросов не шлём): молчим.
        return None;
    };
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => initialize(&params),
        "ping" => json!({}),
        "tools/list" => json!({"tools": tool_list(cfg.tools)}),
        "tools/call" => match call(cfg, &params) {
            Ok(r) => r,
            Err(e) => return Some(error(id, -32602, &e)),
        },
        _ => return Some(error(id, -32601, "method not found")),
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

fn initialize(params: &Value) -> Value {
    let version = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_PROTOCOL);
    json!({
        "protocolVersion": version,
        "capabilities": {"tools": {"listChanged": false}},
        "serverInfo": {"name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION")},
        "instructions": "Task queue of nakama. Call task_show first to read your task. \
            Report the outcome with the task tools: they are the only way the queue learns it.",
    })
}

fn strings_schema(description: &str) -> Value {
    json!({"type": "array", "items": {"type": "string"}, "description": description})
}

/// Инструменты набора (порядок: как в таблице плана).
pub fn tool_list(set: ToolSet) -> Vec<Value> {
    let show = json!({
        "name": "task_show",
        "description": "Show your task: statement, acceptance criteria, checks, journal, results of parent tasks and comments.",
        "inputSchema": {"type": "object", "properties": {}},
    });
    let comment = json!({
        "name": "task_comment",
        "description": "Add a note to the task journal (progress, decision, finding). Does not change the task status.",
        "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
    });
    let complete = json!({
        "name": "task_complete",
        "description": "Finish the task: the work is done and the checks were run. The task goes to review.",
        "inputSchema": {"type": "object", "properties": {
            "summary": {"type": "string", "description": "What was done, in a few sentences"},
            "changed_files": strings_schema("Paths of changed files, relative to the working folder"),
            "checks_run": strings_schema("Check commands that were run and passed"),
            "verdict": {"type": "string", "enum": ["accept", "changes_requested"],
                "description": "Reviewer only: accept, or changes_requested with specific remarks in summary"},
        }, "required": ["summary"]},
    });
    let block = json!({
        "name": "task_block",
        "description": "Stop and wait for a human: a question, a permission, a login, or another blocker.",
        "inputSchema": {"type": "object", "properties": {
            "reason": {"type": "string", "description": "What is needed from the human"},
            "kind": {"type": "string", "enum": ["question", "permission", "login", "other"]},
        }, "required": ["reason"]},
    });
    let create = json!({
        "name": "task_create",
        "description": "Create a task of the plan (status backlog, a human approves the plan). \
            The task must be self-contained: repeat every decision it depends on. Returns the new id.",
        "inputSchema": {"type": "object", "properties": {
            "title": {"type": "string"},
            "body": {"type": "string", "description": "Statement: what to do, files, decisions"},
            "role": {"type": "string", "description": "Role of the executor, default coder"},
            "parents": strings_schema("Ids of tasks that must be done first"),
            "acceptance": strings_schema("Acceptance criteria, at least one"),
            "checks": strings_schema("Check commands"),
        }, "required": ["title", "body", "acceptance"]},
    });
    let link = json!({
        "name": "task_link",
        "description": "Make child wait for parent (dependency). A cycle is refused.",
        "inputSchema": {"type": "object", "properties": {
            "parent": {"type": "string"}, "child": {"type": "string"},
        }, "required": ["parent", "child"]},
    });
    let list = json!({
        "name": "task_list",
        "description": "List the tasks of this goal: id, title, status, role, parents, last summary.",
        "inputSchema": {"type": "object", "properties": {}},
    });
    match set {
        ToolSet::Worker => vec![show, comment, complete, block],
        ToolSet::Planner => vec![show, comment, create, link, list],
    }
}

fn allowed(set: ToolSet, name: &str) -> bool {
    tool_list(set).iter().any(|t| t["name"] == name)
}

fn text_result(text: String, is_error: bool) -> Value {
    let mut r = json!({"content": [{"type": "text", "text": text}]});
    if is_error {
        r["isError"] = json!(true);
    }
    r
}

/// `tools/call`: `Err` только на неизвестный инструмент (ошибка протокола).
fn call(cfg: &Config, params: &Value) -> Result<Value, String> {
    let name = params.get("name").and_then(Value::as_str).unwrap_or("");
    if !allowed(cfg.tools, name) {
        return Err(format!("unknown tool: {name}"));
    }
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    Ok(match run_tool(cfg, name, &args) {
        Ok(text) => text_result(text, false),
        Err(e) => text_result(e, true),
    })
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn arg_list(args: &Value, key: &str) -> Result<Vec<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|i| {
                i.as_str()
                    .map(|s| s.trim().to_string())
                    .ok_or_else(|| format!("{key}: expected an array of strings"))
            })
            .filter(|r| r.as_ref().map_or(true, |s| !s.is_empty()))
            .collect(),
        // Одна строка вместо массива: модели так иногда делают.
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(vec![s.trim().to_string()]),
        Some(_) => Err(format!("{key}: expected an array of strings")),
    }
}

fn require(args: &Value, key: &str) -> Result<String, String> {
    arg_str(args, key).ok_or_else(|| format!("{key} is required"))
}

fn run_tool(cfg: &Config, name: &str, args: &Value) -> Result<String, String> {
    let dir = store::tasks_dir(&cfg.project);
    if !dir.is_dir() {
        return Err(format!("task folder not found: {}", dir.display()));
    }
    let record = |body: Body| -> Result<(), String> {
        let path = events::events_path(&dir, &cfg.task);
        events::append(&path, &Event::new(&cfg.task, cfg.attempt, body))
            .map_err(|e| format!("cannot write {}: {e}", path.display()))
    };
    let snap = || Snapshot::load(&dir).map_err(|e| format!("cannot read {}: {e}", dir.display()));
    match name {
        "task_show" => show(cfg, &snap()?),
        "task_comment" => {
            record(Body::Comment {
                text: require(args, "text")?,
            })?;
            Ok("Comment recorded.".into())
        }
        "task_complete" => {
            let verdict = match arg_str(args, "verdict") {
                None => None,
                Some(v) => Some(Verdict::parse(&v).ok_or_else(|| {
                    format!("verdict: expected accept or changes_requested, got {v}")
                })?),
            };
            record(Body::Complete {
                summary: require(args, "summary")?,
                changed_files: arg_list(args, "changed_files")?,
                checks_run: arg_list(args, "checks_run")?,
                verdict,
            })?;
            Ok("Outcome recorded: the task goes to review. Stop working on it now.".into())
        }
        "task_block" => {
            let kind = match arg_str(args, "kind") {
                None => BlockKind::Other,
                Some(k) => BlockKind::parse(&k).ok_or_else(|| {
                    format!("kind: expected question, permission, login or other, got {k}")
                })?,
            };
            record(Body::Block {
                reason: require(args, "reason")?,
                kind,
            })?;
            Ok("Recorded: the task waits for a human. End your turn now.".into())
        }
        "task_create" => {
            let title = require(args, "title")?;
            let body = require(args, "body")?;
            let acceptance = arg_list(args, "acceptance")?;
            if acceptance.is_empty() {
                return Err("acceptance: at least one acceptance criterion is required".into());
            }
            let snap = snap()?;
            let known = snap.known_ids();
            let parents = arg_list(args, "parents")?;
            if let Some(p) = parents.iter().find(|p| !known.contains(*p)) {
                return Err(format!("parents: unknown task {p}"));
            }
            let id = snap.next_id();
            record(Body::Create {
                id: id.clone(),
                title,
                body,
                role: arg_str(args, "role").unwrap_or_else(|| "coder".into()),
                parents,
                acceptance,
                checks: arg_list(args, "checks")?,
            })?;
            Ok(format!("Created {id} (backlog)."))
        }
        "task_link" => {
            let parent = require(args, "parent")?;
            let child = require(args, "child")?;
            let snap = snap()?;
            let known = snap.known_ids();
            for id in [&parent, &child] {
                if !known.contains(id) {
                    return Err(format!("unknown task {id}"));
                }
            }
            if snap.would_cycle(&parent, &child) {
                return Err(format!("{child} → {parent}: the link would make a cycle"));
            }
            record(Body::Link {
                parent: parent.clone(),
                child: child.clone(),
            })?;
            Ok(format!("{child} now waits for {parent}."))
        }
        "task_list" => Ok(list(cfg, &snap()?)),
        _ => Err(format!("unknown tool: {name}")),
    }
}

/// `task_show`: заголовок, тело файла задачи как есть, итоги родителей, комментарии.
fn show(cfg: &Config, snap: &Snapshot) -> Result<String, String> {
    let Some(t) = snap.tasks.get(&cfg.task) else {
        return Err(format!("task {} not found", cfg.task));
    };
    let mut out = format!(
        "# {}: {}\n\nstatus: {} · role: {} · attempt: {}\n\n{}",
        t.id,
        t.title,
        t.status,
        if t.role.is_empty() { "none" } else { &t.role },
        cfg.attempt,
        t.body.trim()
    );
    if !t.parents.is_empty() {
        out.push_str("\n\n## Parent tasks\n");
        for p in &t.parents {
            match snap.tasks.get(p) {
                Some(pt) => out.push_str(&format!(
                    "\n- {p} ({}): {}{}",
                    pt.status,
                    pt.title,
                    store::last_summary(pt).map_or(String::new(), |s| format!(". Result: {s}"))
                )),
                None => out.push_str(&format!("\n- {p}: not created yet")),
            }
        }
    }
    let comments: Vec<String> = snap
        .events
        .get(&cfg.task)
        .into_iter()
        .flatten()
        .filter_map(|e| match &e.body {
            Body::Comment { text } => Some(format!("- {} (attempt {}): {text}", e.ts, e.attempt)),
            _ => None,
        })
        .collect();
    if !comments.is_empty() {
        out.push_str("\n\n## Comments\n\n");
        out.push_str(&comments.join("\n"));
    }
    out.push('\n');
    Ok(out)
}

/// `task_list`: задачи цели (`parent_goal`) и ещё не созданные файлами задачи из событий.
fn list(cfg: &Config, snap: &Snapshot) -> String {
    let mut rows: Vec<Value> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for t in snap.tasks.values() {
        if t.parent_goal.as_deref() == Some(cfg.task.as_str()) {
            seen.insert(t.id.clone());
            rows.push(json!({
                "id": t.id, "title": t.title, "status": t.status, "role": t.role,
                "parents": t.parents, "summary": store::last_summary(t),
            }));
        }
    }
    for e in snap.events.get(&cfg.task).into_iter().flatten() {
        if let Body::Create {
            id,
            title,
            role,
            parents,
            ..
        } = &e.body
            && seen.insert(id.clone())
        {
            rows.push(json!({
                "id": id, "title": title, "status": "backlog", "role": role,
                "parents": parents, "summary": null,
            }));
        }
    }
    // Связи `task_link`, ещё не перенесённые диспетчером в `parents`.
    let graph = snap.graph();
    for r in &mut rows {
        if let Some(ps) = r["id"].as_str().and_then(|id| graph.get(id)) {
            r["parents"] = json!(ps);
        }
    }
    rows.sort_by_key(|r| {
        r["id"]
            .as_str()
            .and_then(|i| i[1..].parse::<u64>().ok())
            .unwrap_or(u64::MAX)
    });
    serde_json::to_string_pretty(&rows).unwrap_or_default()
}
