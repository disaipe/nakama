//! Опись навыков агентов (`ctx.agents.skills()`, страница «Навыки» плагина agents).
//!
//! У каждого агента свои каталоги навыков: общий `~/.agents/skills` (стандарт Agent Skills:
//! pi и Codex), `~/.claude/skills` и навыки включённых плагинов Claude Code, `~/.pi/agent/skills`,
//! `~/.codex/skills`, `~/.hermes/skills` и его `skills.external_dirs`. Ядро только читает:
//! имя, описание из frontmatter `SKILL.md`, путь, ссылку (symlink); текст навыка не отдаётся,
//! его показывает страница «Файл» ядра.
//!
//! Использование: оценка. Hermes считает сам (`~/.hermes/skills/.usage.json`); у pi, Claude Code
//! и Codex: журналы сессий, где вызов инструмента упоминает `…/<навык>/SKILL.md` (чтение файла,
//! `cat` в оболочке), инструмент `Skill` Claude Code и `/skill:<имя>` pi. Список навыков в
//! системной подсказке вызовом не считается.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::registry::expand_home;

/// Глубина поиска навыков в папке (Hermes раскладывает их по категориям).
const MAX_DEPTH: usize = 4;
/// Глубина поиска журналов сессий (`~/.codex/sessions/<год>/<месяц>/<день>/…`).
const LOG_DEPTH: usize = 6;
/// Больше начала `SKILL.md` для frontmatter не читается.
const MAX_HEAD: u64 = 64 << 10;
/// Длинное описание обрезается: на странице оно в две строки, целиком в самом файле.
const MAX_DESCRIPTION: usize = 1000;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    Pi,
    Claude,
    Codex,
    Hermes,
}

/// Чей каталог.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    /// `~/.agents/skills`: общий (Agent Skills).
    Shared,
    Claude,
    /// `<плагин Claude Code>/skills`; имя навыка `<плагин>:<навык>`.
    ClaudePlugin,
    Pi,
    Codex,
    Hermes,
    /// Папка из `skills.external_dirs` Hermes.
    HermesExternal,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub kind: Kind,
    pub path: String,
    /// Агенты, которые читают навыки из этой папки.
    pub agents: Vec<Agent>,
    pub exists: bool,
    /// Плагин Claude Code (`ClaudePlugin`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    /// Имя, под которым навык видит агент: имя папки (у плагина Claude Code `<плагин>:<папка>`).
    pub name: String,
    pub description: String,
    /// Индекс в `Report::locations`.
    pub location: usize,
    /// Папка навыка как она лежит в каталоге (без разрешения ссылок).
    pub path: String,
    /// `SKILL.md` после разрешения ссылок; `None`: ссылка битая или файла нет.
    pub file: Option<String>,
    /// Папка навыка: ссылка (symlink) сюда.
    pub link: Option<String>,
    /// Подпапка каталога (категория Hermes, `.system` Codex).
    pub category: Option<String>,
    /// Выключен у агента каталога (`skills.disabled` Hermes).
    pub disabled: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub agent: Agent,
    pub skill: String,
    pub count: u64,
    /// Время последнего вызова как его записал агент (ISO 8601).
    pub last_used: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Агенты, чья папка настроек есть в домашнем каталоге.
    pub agents: Vec<Agent>,
    pub locations: Vec<Location>,
    pub skills: Vec<Skill>,
    pub usage: Vec<Usage>,
}

/// Опись навыков в домашнем каталоге `home`.
pub fn report(home: &Path) -> Report {
    let hermes = hermes_config(home);
    let mut b = Builder::default();
    b.add(
        Kind::Shared,
        home.join(".agents/skills"),
        &[Agent::Pi, Agent::Codex],
        None,
        Scan::Deep,
    );
    b.add(
        Kind::Claude,
        home.join(".claude/skills"),
        &[Agent::Claude],
        None,
        Scan::Top,
    );
    for (plugin, dir) in claude_plugins(home) {
        b.add(
            Kind::ClaudePlugin,
            dir.join("skills"),
            &[Agent::Claude],
            Some(plugin),
            Scan::Top,
        );
    }
    b.add(
        Kind::Pi,
        home.join(".pi/agent/skills"),
        &[Agent::Pi],
        None,
        Scan::Deep,
    );
    b.add(
        Kind::Codex,
        home.join(".codex/skills"),
        &[Agent::Codex],
        None,
        Scan::Deep,
    );
    b.add(
        Kind::Hermes,
        home.join(".hermes/skills"),
        &[Agent::Hermes],
        None,
        Scan::Deep,
    );
    for dir in &hermes.external_dirs {
        b.add(
            Kind::HermesExternal,
            dir.clone(),
            &[Agent::Hermes],
            None,
            Scan::Deep,
        );
    }
    let disabled: HashSet<&str> = hermes.disabled.iter().map(String::as_str).collect();
    for s in &mut b.skills {
        let kind = b.locations[s.location].kind;
        s.disabled = matches!(kind, Kind::Hermes | Kind::HermesExternal)
            && disabled.contains(s.name.as_str());
    }

    let known: HashSet<String> = b.skills.iter().map(|s| s.name.clone()).collect();
    let mut tally = Tally::new();
    for (agent, dirs) in [
        (Agent::Pi, vec![home.join(".pi/agent/sessions")]),
        (Agent::Claude, vec![home.join(".claude/projects")]),
        (
            Agent::Codex,
            vec![
                home.join(".codex/sessions"),
                home.join(".codex/archived_sessions"),
            ],
        ),
    ] {
        for dir in dirs {
            scan_logs(&dir, agent, &known, &mut tally, 0);
        }
    }
    hermes_usage(&home.join(".hermes/skills/.usage.json"), &mut tally);

    let agents = [
        (Agent::Pi, ".pi"),
        (Agent::Claude, ".claude"),
        (Agent::Codex, ".codex"),
        (Agent::Hermes, ".hermes"),
    ]
    .into_iter()
    .filter(|(_, dir)| home.join(dir).is_dir())
    .map(|(a, _)| a)
    .collect();
    Report {
        agents,
        locations: b.locations,
        skills: b.skills,
        usage: tally
            .into_iter()
            .map(|((agent, skill), (count, last_used))| Usage {
                agent,
                skill,
                count,
                last_used,
            })
            .collect(),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Scan {
    /// Только папки первого уровня (Claude Code вложенные не читает).
    Top,
    /// Папки на любой глубине до `MAX_DEPTH`; папка с `SKILL.md`: навык, внутрь не идём.
    Deep,
}

#[derive(Default)]
struct Builder {
    locations: Vec<Location>,
    skills: Vec<Skill>,
}

impl Builder {
    fn add(
        &mut self,
        kind: Kind,
        root: PathBuf,
        agents: &[Agent],
        plugin: Option<String>,
        scan: Scan,
    ) {
        let index = self.locations.len();
        self.locations.push(Location {
            kind,
            path: root.display().to_string(),
            agents: agents.to_vec(),
            exists: root.is_dir(),
            plugin: plugin.clone(),
        });
        let mut found = Vec::new();
        walk(&root, &root, 0, scan, &mut found);
        for f in found {
            let file = fs::canonicalize(f.dir.join("SKILL.md"))
                .ok()
                .filter(|p| p.is_file());
            let front = file.as_deref().map(frontmatter).unwrap_or_default();
            let base = f
                .dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let name = match &plugin {
                Some(p) => format!("{p}:{base}"),
                None => base,
            };
            let category = f
                .dir
                .parent()
                .and_then(|p| p.strip_prefix(&root).ok())
                .map(|p| p.display().to_string())
                .filter(|p| !p.is_empty());
            self.skills.push(Skill {
                name,
                description: front.description,
                location: index,
                path: f.dir.display().to_string(),
                file: file.map(|p| p.display().to_string()),
                link: f.link.map(|p| p.display().to_string()),
                category,
                disabled: false,
            });
        }
    }
}

struct Found {
    dir: PathBuf,
    link: Option<PathBuf>,
}

fn walk(root: &Path, dir: &Path, depth: usize, scan: Scan, out: &mut Vec<Found>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            continue;
        };
        // Служебные папки (`.archive`, `.hub` Hermes) пропускаются; встроенные навыки Codex: в `.system`.
        if name.starts_with('.') && !(dir == root && name == ".system") {
            continue;
        }
        let link = fs::read_link(&path).ok().map(|t| lexical(&dir.join(t)));
        match fs::metadata(&path) {
            // Ссылка в никуда: навык, который пропал (показывается как битая ссылка).
            Err(_) if link.is_some() => out.push(Found { dir: path, link }),
            Ok(m) if m.is_dir() => {
                if path.join("SKILL.md").is_file() {
                    out.push(Found { dir: path, link });
                } else if (scan == Scan::Deep || name == ".system") && depth + 1 < MAX_DEPTH {
                    walk(root, &path, depth + 1, scan, out);
                }
            }
            _ => {}
        }
    }
}

/// Путь без `.` и `..` (без обращения к диску: цель ссылки может не существовать).
fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

#[derive(Default, Debug, PartialEq)]
struct Front {
    description: String,
}

/// Описание из frontmatter `SKILL.md`. YAML с ошибкой (частое: двоеточие в описании без
/// кавычек) читается построчно.
fn frontmatter(file: &Path) -> Front {
    let mut head = String::new();
    let Ok(f) = fs::File::open(file) else {
        return Front::default();
    };
    if f.take(MAX_HEAD).read_to_string(&mut head).is_err() {
        // Обрезано посреди символа UTF-8: то, что прочиталось, не сохраняется; читаем байты.
        let Ok(bytes) = fs::read(file) else {
            return Front::default();
        };
        let n = bytes.len().min(MAX_HEAD as usize);
        head = String::from_utf8_lossy(&bytes[..n]).into_owned();
    }
    parse_front(&head)
}

fn parse_front(text: &str) -> Front {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return Front::default();
    }
    let yaml: Vec<&str> = lines.take_while(|l| l.trim_end() != "---").collect();
    let yaml = yaml.join("\n");
    let parsed = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&yaml)
        .ok()
        .and_then(|v| {
            v.get("description")
                .and_then(|d| d.as_str())
                .map(String::from)
        });
    let description = parsed.unwrap_or_else(|| {
        yaml.lines()
            .find_map(|l| l.strip_prefix("description:"))
            .map(|d| d.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
            .unwrap_or_default()
    });
    let mut description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if let Some((cut, _)) = description.char_indices().nth(MAX_DESCRIPTION) {
        description.truncate(cut);
        description.push('…');
    }
    Front { description }
}

#[derive(Default)]
struct HermesSkills {
    external_dirs: Vec<PathBuf>,
    disabled: Vec<String>,
}

#[derive(Deserialize, Default)]
struct HermesConfig {
    #[serde(default)]
    skills: Option<HermesSkillsRaw>,
}

#[derive(Deserialize, Default)]
struct HermesSkillsRaw {
    #[serde(default)]
    external_dirs: Option<Vec<String>>,
    #[serde(default)]
    disabled: Option<Vec<String>>,
}

/// `skills.external_dirs` и `skills.disabled` из `~/.hermes/config.yaml`.
fn hermes_config(home: &Path) -> HermesSkills {
    let raw = fs::read_to_string(home.join(".hermes/config.yaml"))
        .ok()
        .and_then(|t| serde_yaml_ng::from_str::<HermesConfig>(&t).ok())
        .and_then(|c| c.skills)
        .unwrap_or_default();
    HermesSkills {
        external_dirs: raw
            .external_dirs
            .unwrap_or_default()
            .iter()
            .filter_map(|d| expand_home(&expand_vars(d), Some(home)))
            .collect(),
        disabled: raw.disabled.unwrap_or_default(),
    }
}

/// `${VAR}` и `$VAR` из окружения (как у Hermes в `external_dirs`); неизвестная: пусто.
fn expand_vars(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('$') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let (name, tail) = if let Some(braced) = after.strip_prefix('{') {
            match braced.find('}') {
                Some(end) => (&braced[..end], &braced[end + 1..]),
                None => ("", after),
            }
        } else {
            let end = after
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(after.len());
            (&after[..end], &after[end..])
        };
        if name.is_empty() {
            out.push('$');
        } else {
            out.push_str(&std::env::var(name).unwrap_or_default());
        }
        rest = tail;
    }
    out.push_str(rest);
    out
}

/// Включённые плагины Claude Code уровня пользователя: имя и папка установки.
fn claude_plugins(home: &Path) -> Vec<(String, PathBuf)> {
    let read = |p: PathBuf| {
        fs::read_to_string(p)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
    };
    let (Some(installed), Some(settings)) = (
        read(home.join(".claude/plugins/installed_plugins.json")),
        read(home.join(".claude/settings.json")),
    ) else {
        return Vec::new();
    };
    let Some(plugins) = installed.get("plugins").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (key, installs) in plugins {
        let enabled = settings
            .pointer("/enabledPlugins")
            .and_then(|e| e.get(key))
            .and_then(Value::as_bool)
            == Some(true);
        if !enabled {
            continue;
        }
        let name = key.split('@').next().unwrap_or(key).to_string();
        let user = installs
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| i.get("scope").and_then(Value::as_str).unwrap_or("user") == "user");
        if let Some(path) = user
            .and_then(|i| i.get("installPath"))
            .and_then(Value::as_str)
        {
            out.push((name, PathBuf::from(path)));
        }
    }
    out.sort();
    out
}

type Tally = BTreeMap<(Agent, String), (u64, Option<String>)>;

fn bump(tally: &mut Tally, agent: Agent, skill: String, count: u64, when: Option<&str>) {
    let e = tally.entry((agent, skill)).or_insert((0, None));
    e.0 += count;
    if let Some(w) = when
        && e.1.as_deref().is_none_or(|old| w > old)
    {
        e.1 = Some(w.to_string());
    }
}

/// Журналы сессий `*.jsonl` в папке (рекурсивно).
fn scan_logs(dir: &Path, agent: Agent, known: &HashSet<String>, tally: &mut Tally, depth: usize) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else { continue };
        let path = e.path();
        if t.is_dir() && depth + 1 < LOG_DEPTH {
            scan_logs(&path, agent, known, tally, depth + 1);
        } else if t.is_file() && path.extension().is_some_and(|x| x == "jsonl") {
            scan_log(&path, agent, known, tally);
        }
    }
}

fn scan_log(path: &Path, agent: Agent, known: &HashSet<String>, tally: &mut Tally) {
    let Ok(f) = fs::File::open(path) else { return };
    let mut reader = BufReader::new(f);
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
        let text = String::from_utf8_lossy(&line);
        // Быстрый отбор до разбора JSON: в журналах в основном строки без навыков.
        let wanted = text.contains("SKILL.md")
            || text.contains("\"Skill\"")
            || text.contains("<skill name=");
        if wanted && let Ok(v) = serde_json::from_str::<Value>(&text) {
            let when = v.get("timestamp").and_then(Value::as_str);
            for skill in line_skills(agent, &v, known) {
                bump(tally, agent, skill, 1, when);
            }
        }
        line.clear();
    }
}

/// Навыки, вызванные в одной записи журнала (каждый не больше раза).
fn line_skills(agent: Agent, v: &Value, known: &HashSet<String>) -> Vec<String> {
    let mut names = Vec::new();
    match agent {
        Agent::Pi => {
            let user = v.pointer("/message/role").and_then(Value::as_str) == Some("user");
            for c in content(v) {
                match c.get("type").and_then(Value::as_str) {
                    Some("toolCall") => call_paths(c.get("arguments"), &mut names),
                    // `/skill:<имя>`: pi вставляет навык в сообщение пользователя.
                    Some("text") if user => {
                        if let Some(name) = c
                            .get("text")
                            .and_then(Value::as_str)
                            .and_then(|t| t.strip_prefix("<skill name=\""))
                            .and_then(|t| t.split('"').next())
                        {
                            names.push(name.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        Agent::Claude => {
            for c in content(v) {
                if c.get("type").and_then(Value::as_str) != Some("tool_use") {
                    continue;
                }
                let input = c.get("input");
                if c.get("name").and_then(Value::as_str) == Some("Skill") {
                    if let Some(s) = input.and_then(|i| i.get("skill")).and_then(Value::as_str) {
                        names.push(s.trim_start_matches('/').to_string());
                    }
                } else {
                    call_paths(input, &mut names);
                }
            }
        }
        Agent::Codex => {
            let payload = v.get("payload");
            let call = payload
                .and_then(|p| p.get("type"))
                .and_then(Value::as_str)
                .is_some_and(|t| t.ends_with("_call"));
            if call {
                call_paths(payload, &mut names);
            }
        }
        Agent::Hermes => {}
    }
    let mut seen = HashSet::new();
    names.retain(|n| known.contains(n) && seen.insert(n.clone()));
    names
}

fn content(v: &Value) -> impl Iterator<Item = &Value> {
    v.pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

/// Команды поиска: путь к `SKILL.md` в них не значит, что навык прочитан (`grep -r … */SKILL.md`).
const SEARCH: &[&str] = &["grep", "rg", "find", "fd", "ls", "wc", "stat", "du"];

/// Навыки, прочитанные вызовом инструмента: пути `…/<навык>/SKILL.md` в его аргументах,
/// если это не поиск по файлам.
fn call_paths(args: Option<&Value>, out: &mut Vec<String>) {
    let mut found = Vec::new();
    paths_in(args, &mut found);
    if found.is_empty() {
        return;
    }
    let mut text = Vec::new();
    strings(args, &mut text);
    let search = text.iter().any(|s| {
        s.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .any(|w| SEARCH.contains(&w))
    });
    if !search {
        out.extend(found);
    }
}

fn strings<'a>(v: Option<&'a Value>, out: &mut Vec<&'a str>) {
    match v {
        Some(Value::String(s)) => out.push(s),
        Some(Value::Array(a)) => a.iter().for_each(|x| strings(Some(x), out)),
        Some(Value::Object(o)) => o.values().for_each(|x| strings(Some(x), out)),
        _ => {}
    }
}

/// Имена навыков из путей `…/<навык>/SKILL.md` во всех строках значения.
fn paths_in(v: Option<&Value>, out: &mut Vec<String>) {
    match v {
        Some(Value::String(s)) => skill_names(s, out),
        Some(Value::Array(a)) => a.iter().for_each(|x| paths_in(Some(x), out)),
        Some(Value::Object(o)) => o.values().for_each(|x| paths_in(Some(x), out)),
        _ => {}
    }
}

fn skill_names(s: &str, out: &mut Vec<String>) {
    const TAIL: &str = "/SKILL.md";
    let mut from = 0;
    while let Some(i) = s[from..].find(TAIL) {
        let at = from + i;
        from = at + TAIL.len();
        // `SKILL.mdx` и подобное: не тот файл.
        if s[from..]
            .chars()
            .next()
            .is_some_and(|c| c.is_alphanumeric() || c == '_')
        {
            continue;
        }
        let name = s[..at].rsplit('/').next().unwrap_or("");
        let valid = !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'));
        if valid {
            out.push(name.to_string());
        }
    }
}

/// Счётчики Hermes: `{ "<навык>": { "use_count": n, "last_used_at": "…" } }`; ключ бывает
/// с категорией (`devops/yt-task`): считается вместе с навыком без неё.
fn hermes_usage(file: &Path, tally: &mut Tally) {
    let Some(map) = fs::read_to_string(file)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
    else {
        return;
    };
    for (name, stat) in map.as_object().into_iter().flatten() {
        let count = stat.get("use_count").and_then(Value::as_u64).unwrap_or(0);
        let when = stat.get("last_used_at").and_then(Value::as_str);
        let name = name.rsplit('/').next().unwrap_or(name);
        if count > 0 {
            bump(tally, Agent::Hermes, name.to_string(), count, when);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn skill(dir: &Path, description: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: x\ndescription: {description}\n---\n# Текст\n"),
        )
        .unwrap();
    }

    fn find<'a>(r: &'a Report, kind: Kind, name: &str) -> &'a Skill {
        r.skills
            .iter()
            .find(|s| s.name == name && r.locations[s.location].kind == kind)
            .unwrap_or_else(|| panic!("нет навыка {name} в {kind:?}"))
    }

    #[test]
    fn frontmatter_yaml_and_fallback() {
        let f = parse_front("---\nname: a\ndescription: >\n  Две\n  строки\n---\nтело");
        assert_eq!(f.description, "Две строки");
        // Двоеточие без кавычек: YAML не разбирается, описание всё равно читается.
        let f = parse_front("---\nname: a\ndescription: Делает: всё\nb: [\n---\n");
        assert_eq!(f.description, "Делает: всё");
        assert_eq!(parse_front("# без frontmatter").description, "");
    }

    #[test]
    fn locations_links_and_usage() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        skill(&home.join(".agents/skills/shared"), "Общий");
        skill(&home.join(".claude/skills/own"), "Свой");
        symlink(
            "../../.agents/skills/shared",
            home.join(".claude/skills/shared"),
        )
        .unwrap();
        symlink(home.join("нет"), home.join(".claude/skills/gone")).unwrap();
        // Вложенные папки Claude Code не читает.
        skill(&home.join(".claude/skills/group/nested"), "Вложенный");
        skill(&home.join(".hermes/skills/devops/deploy"), "Выкладка");
        skill(&home.join(".hermes/skills/.archive/old"), "Архив");
        skill(&home.join("ext/extra"), "Внешний");
        fs::write(
            home.join(".hermes/config.yaml"),
            "skills:\n  external_dirs:\n    - ~/ext\n  disabled:\n    - deploy\n",
        )
        .unwrap();
        skill(&home.join(".codex/skills/.system/creator"), "Встроенный");
        let plugin = home.join(".claude/plugins/cache/m/tool/1.0");
        skill(&plugin.join("skills/draw"), "Плагин");
        fs::write(
            home.join(".claude/plugins/installed_plugins.json"),
            serde_json::json!({"plugins": {
                "tool@m": [{"scope": "user", "installPath": plugin}],
                "off@m": [{"scope": "user", "installPath": home.join("off")}],
            }})
            .to_string(),
        )
        .unwrap();
        fs::write(
            home.join(".claude/settings.json"),
            r#"{"enabledPlugins": {"tool@m": true, "off@m": false}}"#,
        )
        .unwrap();

        // Журналы: pi читает файл и вызывается `/skill:`, Claude: инструмент `Skill` и `Read`,
        // Codex: `cat` в оболочке; список навыков в подсказке не в счёт.
        let pi = home.join(".pi/agent/sessions/p");
        fs::create_dir_all(&pi).unwrap();
        let lines = [
            serde_json::json!({"timestamp": "2026-01-01T00:00:00Z", "message": {"role": "assistant", "content": [
                {"type": "toolCall", "name": "read", "arguments": {"path": home.join(".agents/skills/shared/SKILL.md")}}]}}),
            serde_json::json!({"timestamp": "2026-01-02T00:00:00Z", "message": {"role": "user", "content": [
                {"type": "text", "text": "<skill name=\"shared\" location=\"x\">\n…\n</skill>"}]}}),
            serde_json::json!({"timestamp": "2026-01-03T00:00:00Z", "message": {"role": "system", "content": [
                {"type": "text", "text": "/a/shared/SKILL.md"}]}}),
        ];
        let text: Vec<String> = lines.iter().map(Value::to_string).collect();
        fs::write(pi.join("s.jsonl"), text.join("\n")).unwrap();
        let claude = home.join(".claude/projects/p");
        fs::create_dir_all(&claude).unwrap();
        let line = serde_json::json!({"timestamp": "2026-02-01T00:00:00Z", "message": {"content": [
            {"type": "tool_use", "name": "Skill", "input": {"skill": "tool:draw"}},
            {"type": "tool_use", "name": "Read", "input": {"file_path": "/x/own/SKILL.md"}}]}});
        fs::write(claude.join("s.jsonl"), line.to_string()).unwrap();
        let codex = home.join(".codex/sessions/2026/01/01");
        fs::create_dir_all(&codex).unwrap();
        let line = serde_json::json!({"timestamp": "2026-03-01T00:00:00Z", "type": "response_item",
            "payload": {"type": "function_call", "arguments": "{\"cmd\":\"cat ~/.codex/skills/.system/creator/SKILL.md\"}"}});
        let prompt = serde_json::json!({"payload": {"type": "message", "content": "~/.agents/skills/shared/SKILL.md"}});
        // Поиск по файлам навыков: не вызов.
        let search = serde_json::json!({"timestamp": "2026-03-02T00:00:00Z", "type": "response_item",
            "payload": {"type": "function_call", "arguments": "{\"cmd\":\"grep -l x ~/.agents/skills/shared/SKILL.md\"}"}});
        fs::write(
            codex.join("s.jsonl"),
            format!("{line}\n{prompt}\n{search}\n"),
        )
        .unwrap();
        fs::write(
            home.join(".hermes/skills/.usage.json"),
            r#"{"deploy": {"use_count": 4, "last_used_at": "2026-04-01T00:00:00+00:00"},
                "devops/deploy": {"use_count": 1, "last_used_at": "2026-05-01T00:00:00+00:00"},
                "extra": {"use_count": 0}}"#,
        )
        .unwrap();

        let r = report(home);
        let shared = find(&r, Kind::Shared, "shared");
        assert_eq!(shared.description, "Общий");
        let linked = find(&r, Kind::Claude, "shared");
        assert_eq!(linked.file, shared.file);
        assert_eq!(
            linked.link.as_deref(),
            Some(home.join(".agents/skills/shared").to_str().unwrap())
        );
        let gone = find(&r, Kind::Claude, "gone");
        assert!(gone.file.is_none() && gone.link.is_some());
        assert!(
            !r.skills
                .iter()
                .any(|s| s.name == "nested" || s.name == "old")
        );
        let deploy = find(&r, Kind::Hermes, "deploy");
        assert_eq!(deploy.category.as_deref(), Some("devops"));
        assert!(deploy.disabled);
        assert!(!find(&r, Kind::HermesExternal, "extra").disabled);
        assert_eq!(
            find(&r, Kind::Codex, "creator").category.as_deref(),
            Some(".system")
        );
        find(&r, Kind::ClaudePlugin, "tool:draw");
        assert!(!r.skills.iter().any(|s| s.name.starts_with("off:")));

        let usage = |agent: Agent, skill: &str| {
            r.usage
                .iter()
                .find(|u| u.agent == agent && u.skill == skill)
                .map(|u| (u.count, u.last_used.clone()))
        };
        assert_eq!(
            usage(Agent::Pi, "shared"),
            Some((2, Some("2026-01-02T00:00:00Z".into())))
        );
        assert_eq!(usage(Agent::Claude, "tool:draw").map(|u| u.0), Some(1));
        assert_eq!(usage(Agent::Claude, "own").map(|u| u.0), Some(1));
        assert_eq!(usage(Agent::Codex, "creator").map(|u| u.0), Some(1));
        assert_eq!(usage(Agent::Codex, "shared"), None);
        assert_eq!(
            usage(Agent::Hermes, "deploy"),
            Some((5, Some("2026-05-01T00:00:00+00:00".into())))
        );
        assert_eq!(usage(Agent::Hermes, "extra"), None);
    }

    #[test]
    fn skill_names_from_text() {
        let mut out = Vec::new();
        skill_names(
            "cat /a/b/SKILL.md && sed -n 1p ~/.claude/skills/*/SKILL.md; x/SKILL.mdx",
            &mut out,
        );
        assert_eq!(out, ["b"]);
    }

    #[test]
    fn vars_expand() {
        // SAFETY: тест однопоточный по этой переменной.
        unsafe { std::env::set_var("NAKAMA_SKILLS_TEST", "/v") };
        assert_eq!(
            expand_vars("${NAKAMA_SKILLS_TEST}/a/$NAKAMA_SKILLS_TEST"),
            "/v/a//v"
        );
        assert_eq!(expand_vars("a$"), "a$");
    }
}
