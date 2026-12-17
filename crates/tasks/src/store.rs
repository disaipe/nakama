//! Чтение папки задач `.nakama/tasks/`: frontmatter и разделы `T*.md`, события, следующий id,
//! граф зависимостей. Сервер задачи файлы `T*.md` не пишет (их пишет диспетчер), поэтому здесь
//! только чтение; разбор совпадает с `plugins/agents/src/queue/task.ts`.

use crate::events::{self, Body, Event};
use serde_yaml_ng::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Папка задач проекта.
pub fn tasks_dir(project: &Path) -> PathBuf {
    project.join(".nakama").join("tasks")
}

/// Id задачи: `T<номер>` (заодно защита путей: id становится именем файла).
pub fn valid_id(id: &str) -> bool {
    id.len() > 1
        && id.len() <= 12
        && id.starts_with('T')
        && id[1..].bytes().all(|b| b.is_ascii_digit())
}

fn number(id: &str) -> Option<u64> {
    valid_id(id).then(|| id[1..].parse().ok()).flatten()
}

/// Попытка из frontmatter (только то, что нужно серверу).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Attempt {
    pub n: u32,
    pub outcome: Option<String>,
    pub summary: Option<String>,
}

/// Задача, прочитанная из `T*.md`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TaskFile {
    pub id: String,
    pub title: String,
    pub status: String,
    pub role: String,
    pub kind: Option<String>,
    pub parents: Vec<String>,
    pub parent_goal: Option<String>,
    pub attempts: Vec<Attempt>,
    /// Текст после frontmatter (постановка, критерии, проверки, журнал).
    pub body: String,
}

/// Разделить текст на frontmatter (без `---`) и тело. BOM и CRLF допускаются.
pub fn split_frontmatter(text: &str) -> (Option<&str>, &str) {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Some(rest) = t
        .strip_prefix("---\n")
        .or_else(|| t.strip_prefix("---\r\n"))
    else {
        return (None, t);
    };
    let mut pos = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            return (Some(&rest[..pos]), &rest[pos + line.len()..]);
        }
        pos += line.len();
    }
    (None, t)
}

fn scalar(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
    .filter(|s| !s.trim().is_empty())
}

fn list(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Sequence(items)) => items.iter().filter_map(|i| scalar(Some(i))).collect(),
        Some(other) => scalar(Some(other)).into_iter().collect(),
        None => Vec::new(),
    }
}

/// Разобрать `T*.md`. Неразборчивый frontmatter даёт задачу только с id файла и телом.
pub fn parse_task(text: &str, file_id: &str) -> TaskFile {
    let (fm, body) = split_frontmatter(text);
    let map = fm
        .and_then(|f| serde_yaml_ng::from_str::<Value>(f).ok())
        .and_then(|v| match v {
            Value::Mapping(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default();
    let get = |k: &str| map.get(Value::String(k.into()));
    let attempts = match get("attempts") {
        Some(Value::Sequence(items)) => items
            .iter()
            .map(|a| Attempt {
                n: a.get("n").and_then(Value::as_u64).unwrap_or(0) as u32,
                outcome: scalar(a.get("outcome")),
                summary: scalar(a.get("summary")),
            })
            .collect(),
        _ => Vec::new(),
    };
    TaskFile {
        id: scalar(get("id")).unwrap_or_else(|| file_id.to_string()),
        title: scalar(get("title")).unwrap_or_default(),
        status: scalar(get("status")).unwrap_or_else(|| "backlog".into()),
        role: scalar(get("role")).unwrap_or_default(),
        kind: scalar(get("kind")),
        parents: list(get("parents")),
        parent_goal: scalar(get("parent_goal")),
        attempts,
        body: body.to_string(),
    }
}

/// Снимок папки задач: файлы `T*.md` и события всех задач.
#[derive(Debug, Default)]
pub struct Snapshot {
    pub tasks: BTreeMap<String, TaskFile>,
    /// События по задаче-автору (имя файла `T*.events.jsonl`).
    pub events: BTreeMap<String, Vec<Event>>,
}

impl Snapshot {
    pub fn load(dir: &Path) -> std::io::Result<Snapshot> {
        let mut snap = Snapshot::default();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(id) = name.strip_suffix(".events.jsonl").filter(|i| valid_id(i)) {
                snap.events
                    .insert(id.to_string(), events::read_all(&entry.path()));
            } else if let Some(id) = name.strip_suffix(".md").filter(|i| valid_id(i))
                && let Ok(text) = std::fs::read_to_string(entry.path())
            {
                snap.tasks.insert(id.to_string(), parse_task(&text, id));
            }
        }
        Ok(snap)
    }

    /// События `create` всех задач (задачи, файлы которых диспетчер ещё не создал).
    pub fn creates(&self) -> impl Iterator<Item = (&str, &Event)> {
        self.events.iter().flat_map(|(author, evs)| {
            evs.iter()
                .filter(|e| matches!(e.body, Body::Create { .. }))
                .map(move |e| (author.as_str(), e))
        })
    }

    /// Известные id: файлы задач и задачи из событий `create`.
    pub fn known_ids(&self) -> BTreeSet<String> {
        let mut ids: BTreeSet<String> = self.tasks.keys().cloned().collect();
        for (_, e) in self.creates() {
            if let Body::Create { id, .. } = &e.body {
                ids.insert(id.clone());
            }
        }
        ids
    }

    /// Следующий свободный id (по файлам и событиям `create`).
    pub fn next_id(&self) -> String {
        let max = self
            .known_ids()
            .iter()
            .filter_map(|i| number(i))
            .max()
            .unwrap_or(0);
        format!("T{}", max + 1)
    }

    /// Зависимости: задача → её родители (файлы, `create`, `link`).
    pub fn graph(&self) -> BTreeMap<String, BTreeSet<String>> {
        let mut g: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (id, t) in &self.tasks {
            g.entry(id.clone())
                .or_default()
                .extend(t.parents.iter().cloned());
        }
        for evs in self.events.values() {
            for e in evs {
                match &e.body {
                    Body::Create { id, parents, .. } => {
                        g.entry(id.clone())
                            .or_default()
                            .extend(parents.iter().cloned());
                    }
                    Body::Link { parent, child } => {
                        g.entry(child.clone()).or_default().insert(parent.clone());
                    }
                    _ => {}
                }
            }
        }
        g
    }

    /// Создаст ли связь `parent → child` цикл: `parent` уже (транзитивно) зависит от `child`.
    pub fn would_cycle(&self, parent: &str, child: &str) -> bool {
        if parent == child {
            return true;
        }
        let g = self.graph();
        let mut stack = vec![parent.to_string()];
        let mut seen = BTreeSet::new();
        while let Some(cur) = stack.pop() {
            if cur == child {
                return true;
            }
            if !seen.insert(cur.clone()) {
                continue;
            }
            if let Some(ps) = g.get(&cur) {
                stack.extend(ps.iter().cloned());
            }
        }
        false
    }
}

/// Итог последней попытки, у которой он есть.
pub fn last_summary(t: &TaskFile) -> Option<&str> {
    t.attempts.iter().rev().find_map(|a| a.summary.as_deref())
}
