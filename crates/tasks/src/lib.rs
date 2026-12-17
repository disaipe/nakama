//! Очередь задач агентов nakama (docs/plans/agent-queue.md), сторона Rust без Tauri.
//!
//! - [`events`]: формат строк `T*.events.jsonl` (разбор на стороне диспетчера:
//!   `plugins/agents/src/queue/events.ts`) и дозапись одной строкой.
//! - [`store`]: чтение `.nakama/tasks/` (frontmatter и разделы `T*.md`, события, следующий id,
//!   граф зависимостей). Файлы задач сервер только читает.
//! - [`mcp`]: MCP-сервер `nakama-tasks` по stdio (JSON-RPC, кадр в строке), наборы `worker` и
//!   `planner`. Запускается агентом по записи `mcpServers` в сессии как подкоманда своего
//!   бинарника: `nakama mcp-tasks …` (окно) или `nakama-host mcp-tasks …` (хост), см. [`cli_main`].

pub mod events;
pub mod mcp;
pub mod store;

#[cfg(test)]
mod tests;

use std::path::PathBuf;

/// Имя сервера в `mcpServers` и префикс инструментов у Claude Code (`mcp__nakama-tasks__…`).
pub const SERVER_NAME: &str = "nakama-tasks";

/// Справка подкоманды (`mcp-tasks --help`).
pub const HELP: &str = "\
mcp-tasks: MCP-сервер очереди задач nakama (stdio). Запускается агентом по записи mcpServers
сессии задачи, вручную не нужен.

Использование: mcp-tasks --project <папка> --task <T17> --attempt <N> --tools worker|planner

  --project <папка>     папка проекта (в ней .nakama/tasks/)
  --task <id>           задача сессии (T<номер>)
  --attempt <N>         номер попытки (диспетчер отбрасывает события прошлых попыток)
  --tools <набор>       worker: task_show, task_comment, task_complete, task_block;
                        planner: task_show, task_comment, task_create, task_link, task_list

Сервер не правит T*.md: он дописывает события в .nakama/tasks/<id>.events.jsonl.
";

/// Набор инструментов сессии.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolSet {
    Worker,
    Planner,
}

/// Параметры сервера одной сессии задачи.
#[derive(Debug, Clone)]
pub struct Config {
    pub project: PathBuf,
    pub task: String,
    pub attempt: u32,
    pub tools: ToolSet,
}

impl Config {
    /// Разбор аргументов после имени подкоманды. `Ok(None)`: запрошена справка.
    pub fn parse(args: &[String]) -> Result<Option<Config>, String> {
        let (mut project, mut task, mut attempt, mut tools) = (None, None, None, None);
        let mut it = args.iter();
        while let Some(a) = it.next() {
            let (flag, inline) = match a.split_once('=') {
                Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
                _ => (a.as_str(), None),
            };
            if matches!(flag, "-h" | "--help") {
                return Ok(None);
            }
            let mut value = || {
                inline
                    .clone()
                    .or_else(|| it.next().cloned())
                    .ok_or_else(|| format!("{flag}: нет значения"))
            };
            match flag {
                "--project" => project = Some(value()?),
                "--task" => task = Some(value()?),
                "--attempt" => attempt = Some(value()?),
                "--tools" => tools = Some(value()?),
                _ => return Err(format!("неизвестный аргумент: {a}")),
            }
        }
        let project = PathBuf::from(project.ok_or("нет --project")?);
        if !project.is_absolute() {
            return Err("--project: нужен абсолютный путь".into());
        }
        let task = task.ok_or("нет --task")?;
        if !store::valid_id(&task) {
            return Err(format!("--task: ожидается T<номер>, получено {task}"));
        }
        let attempt: u32 = attempt
            .ok_or("нет --attempt")?
            .parse()
            .ok()
            .filter(|n| *n > 0)
            .ok_or("--attempt: ожидается номер попытки от 1")?;
        let tools = match tools.as_deref() {
            Some("worker") | None => ToolSet::Worker,
            Some("planner") => ToolSet::Planner,
            Some(t) => {
                return Err(format!(
                    "--tools: ожидается worker или planner, получено {t}"
                ));
            }
        };
        Ok(Some(Config {
            project,
            task,
            attempt,
            tools,
        }))
    }
}

/// Точка входа подкоманды `mcp-tasks` (аргументы после её имени); возвращает код выхода.
/// Stdout занят протоколом: справка и ошибки идут в stderr.
pub fn cli_main(args: &[String]) -> i32 {
    let cfg = match Config::parse(args) {
        Ok(Some(c)) => c,
        Ok(None) => {
            eprint!("{HELP}");
            return 0;
        }
        Err(e) => {
            eprintln!("mcp-tasks: {e}");
            return 2;
        }
    };
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    match mcp::serve(&cfg, stdin.lock(), stdout.lock()) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("mcp-tasks: {e}");
            1
        }
    }
}
