//! События агента: строки `.nakama/tasks/T17.events.jsonl` (раздел плана «Формат событий»).
//! У файла один автор (MCP-сервер задачи), диспетчер только читает и помнит `events_applied`.
//! Строка пишется одним `write` в режиме дозаписи, с `\n` в конце: незаконченную строку
//! диспетчер не читает.

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;

/// Версия формата строки (`v`).
pub const VERSION: u32 = 1;

/// Вид причины ожидания (`task_block`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockKind {
    Question,
    Permission,
    Login,
    Other,
}

/// Вердикт проверяющего (роль reviewer) в `complete`: принять или вернуть на доработку.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Accept,
    ChangesRequested,
}

impl Verdict {
    pub fn parse(s: &str) -> Option<Verdict> {
        Some(match s {
            "accept" => Verdict::Accept,
            "changes_requested" => Verdict::ChangesRequested,
            _ => return None,
        })
    }
}

impl BlockKind {
    pub fn parse(s: &str) -> Option<BlockKind> {
        Some(match s {
            "question" => BlockKind::Question,
            "permission" => BlockKind::Permission,
            "login" => BlockKind::Login,
            "other" => BlockKind::Other,
            _ => return None,
        })
    }
}

/// Тело события; поле `type` строки.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Body {
    Comment {
        text: String,
    },
    Complete {
        summary: String,
        changed_files: Vec<String>,
        checks_run: Vec<String>,
        /// Только у проверяющего; нет поля: обычный исход.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        verdict: Option<Verdict>,
    },
    Block {
        reason: String,
        kind: BlockKind,
    },
    Create {
        id: String,
        title: String,
        body: String,
        role: String,
        parents: Vec<String>,
        acceptance: Vec<String>,
        checks: Vec<String>,
    },
    Link {
        parent: String,
        child: String,
    },
}

/// Строка журнала событий.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub v: u32,
    pub ts: String,
    pub task: String,
    pub attempt: u32,
    #[serde(flatten)]
    pub body: Body,
}

impl Event {
    pub fn new(task: &str, attempt: u32, body: Body) -> Event {
        Event {
            v: VERSION,
            ts: now_utc(),
            task: task.to_string(),
            attempt,
            body,
        }
    }

    /// Строка файла без `\n`.
    pub fn to_line(&self) -> String {
        serde_json::to_string(self).expect("событие сериализуется")
    }

    /// Разбор строки; битая строка, другая версия или неизвестный вид: `None` (как в events.ts).
    pub fn parse(line: &str) -> Option<Event> {
        let e: Event = serde_json::from_str(line.trim_end_matches('\r')).ok()?;
        (e.v == VERSION).then_some(e)
    }
}

/// Файл событий задачи.
pub fn events_path(tasks_dir: &Path, task: &str) -> std::path::PathBuf {
    tasks_dir.join(format!("{task}.events.jsonl"))
}

/// Дописать событие одной строкой. Если предыдущая запись оборвалась без `\n` (упал процесс),
/// новая строка начинается с новой строки, чтобы не склеиться с обрывком.
pub fn append(path: &Path, event: &Event) -> std::io::Result<()> {
    let needs_nl = match std::fs::read(path) {
        Ok(b) => b.last().is_some_and(|c| *c != b'\n'),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e),
    };
    let mut line = String::new();
    if needs_nl {
        line.push('\n');
    }
    line.push_str(&event.to_line());
    line.push('\n');
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    f.write_all(line.as_bytes())?;
    f.flush()
}

/// Все разобранные события файла (только законченные строки).
pub fn read_all(path: &Path) -> Vec<Event> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let full = text.rfind('\n').map_or("", |i| &text[..i]);
    full.split('\n').filter_map(Event::parse).collect()
}

/// Текущее время UTC в RFC 3339 (`2026-12-10T19:21:00Z`).
pub fn now_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    format_utc(secs)
}

/// Секунды Unix в RFC 3339 UTC (алгоритм civil_from_days).
pub fn format_utc(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}
