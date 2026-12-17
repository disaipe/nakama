//! Работа плагинов с git-репозиториями только с теми, которые пользователь сам
//! выбрал в системном диалоге, и с их worktree.
//!
//! Репозитории хранятся по плагинам в `<app_data_dir>/git-repos.json`: путь основного
//! рабочего каталога (main worktree). Связанные worktree отдельно не хранятся:
//! доступ к ним даёт сам репозиторий: путь пускается, если git перечисляет его в
//! `worktree list` одного из репозиториев плагина.
//!
//! Бэкенд: системный `git`. Плагин не передаёт аргументы командной строки: каждая
//! команда здесь собирает argv сама, от плагина приходят только данные (пути).
//! Исключение: команда worktree проекта (`git/script.rs`), только после одобрения пользователя.
//! Вывод машинный (`--porcelain`, `-z`), сообщения git на английском
//! (`LC_MESSAGES=C`), чтобы по ним можно было распознать ошибку. Запросы пароля в
//! терминале отключены (`GIT_TERMINAL_PROMPT=0`), чтение не берёт необязательные
//! блокировки (`GIT_OPTIONAL_LOCKS=0`) и не мешает git, запущенному в терминале.
//!
//! Изменения отслеживаются в общем каталоге git (`--git-common-dir`) каждого
//! репозитория: ссылки, индекс, состояние merge/rebase, список worktree. Изменения
//! файлов рабочего каталога сюда не входят.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use notify_debouncer_full::{
    DebounceEventResult, Debouncer, RecommendedCache, new_debouncer,
    notify::{EventKind, RecommendedWatcher, RecursiveMode, event::ModifyKind},
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_dialog::DialogExt;

use crate::files::write_atomic;

mod branches;
mod edit;
mod ops;
mod remotes;
mod script;
mod sequence;
mod worktrees;
pub use branches::*;
pub use edit::*;
pub use ops::*;
pub use remotes::*;
pub use script::*;
pub use sequence::*;
pub use worktrees::*;

/// Событие для фронтенда: в репозитории изменились ссылки, индекс или состояние.
pub const CHANGED_EVENT: &str = "git://changed";

/// Нужен `worktree list --porcelain -z` (git 2.36).
const MIN_VERSION: (u32, u32) = (2, 36);
/// Предел для локальных операций чтения.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

// ---------- ошибки ----------

#[derive(Debug, Serialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Репозиторий не выбран пользователем (и не его worktree).
    Denied,
    /// Каталог не является рабочим каталогом git-репозитория.
    NotRepo,
    /// `git` не найден или слишком старый.
    NotInstalled,
    /// Недопустимые данные от плагина.
    Invalid,
    /// git не уложился в отведённое время и был остановлен.
    Timeout,
    /// git завершился с ошибкой; подробности в `stderr`.
    Failed,
    Io,
    /// Операция отменена пользователем.
    Cancelled,
    /// Сетевая операция в этом репозитории уже идёт.
    Busy,
    /// Сервер не принял ключ или пароль (нужен ssh-agent или credential helper).
    Auth,
    /// У ветки нет отслеживаемой ветки на сервере.
    NoUpstream,
    /// Push отклонён: на сервере есть коммиты, которых нет локально.
    Rejected,
    /// Pull `--ff-only` невозможен: ветки разошлись.
    Diverged,
    /// Конфликт слияния или rebase: нужно разрешить вручную.
    Conflict,
    /// Изменения в рабочем каталоге мешают переключению.
    Dirty,
    /// Ветка не слита: удаление только принудительно.
    NotMerged,
    /// Ветка или тег с таким именем уже есть.
    Exists,
    /// Worktree заблокирован: сначала разблокировать.
    Locked,
    /// Ветка уже выбрана в другом рабочем каталоге.
    CheckedOut,
    /// Индекс занят другим процессом git (IDE, терминал): повторить позже.
    IndexLocked,
    /// Файл изменился на диске после чтения (правка в просмотре изменений).
    Changed,
    /// Файла нет.
    NotFound,
    /// Файл слишком большой для правки.
    TooLarge,
    /// Двоичный файл или не UTF-8: правка невозможна.
    Binary,
    /// Команда worktree проекта не одобрена пользователем (`script.rs`).
    NotApproved,
}

#[derive(Debug, Serialize)]
pub struct GitError {
    code: ErrorCode,
    message: String,
    /// Вывод git в stderr (если git запускался).
    stderr: String,
}

impl GitError {
    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            stderr: String::new(),
        }
    }
}

type Result<T> = std::result::Result<T, GitError>;

// ---------- запуск git ----------

/// Версия `git` в PATH, проверяется один раз за запуск приложения.
fn ensure_git() -> Result<()> {
    static CHECKED: OnceLock<std::result::Result<(), String>> = OnceLock::new();
    CHECKED
        .get_or_init(|| {
            let out = run_raw(None, &["--version"], READ_TIMEOUT).map_err(|e| e.message)?;
            let text = String::from_utf8_lossy(&out);
            match parse_version(&text) {
                Some(v) if v >= MIN_VERSION => Ok(()),
                Some((major, minor)) => Err(format!(
                    "git {major}.{minor} is too old, {}.{} or newer is required",
                    MIN_VERSION.0, MIN_VERSION.1
                )),
                None => Err(format!(
                    "unexpected `git --version` output: {}",
                    text.trim()
                )),
            }
        })
        .clone()
        .map_err(|message| GitError::new(ErrorCode::NotInstalled, message))
}

/// `git version 2.55.0`, `git version 2.39.3 (Apple Git-145)` → (major, minor).
fn parse_version(text: &str) -> Option<(u32, u32)> {
    let rest = text.trim().strip_prefix("git version ")?;
    let mut parts = rest.split(|c: char| !c.is_ascii_digit());
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// git в каталоге `cwd`; stdout целиком. Ошибка: код выхода не 0 или таймаут.
fn run(cwd: &Path, args: &[&str]) -> Result<Vec<u8>> {
    ensure_git()?;
    run_raw(Some(cwd), args, READ_TIMEOUT)
}

fn run_raw(cwd: Option<&Path>, args: &[&str], timeout: Duration) -> Result<Vec<u8>> {
    run_accepting(cwd, args, timeout, &[0])
}

/// Как `run_raw`, но успехом считаются и другие коды выхода (`diff --no-index`: 1, если файлы различаются).
fn run_accepting(
    cwd: Option<&Path>,
    args: &[&str],
    timeout: Duration,
    ok: &[i32],
) -> Result<Vec<u8>> {
    let opts = Exec {
        timeout,
        ok,
        ..Exec::default()
    };
    exec(cwd, args, opts).map(|o| o.stdout)
}

/// Параметры запуска git сверх аргументов.
pub(crate) struct Exec<'a> {
    pub timeout: Duration,
    /// Коды выхода, которые считаются успехом.
    pub ok: &'a [i32],
    /// Данные для stdin (сообщение коммита, список путей); иначе stdin пуст.
    pub input: Option<&'a [u8]>,
    /// Дополнительные переменные окружения.
    pub env: Vec<(&'static str, String)>,
    /// Поднятый флаг: git останавливается, ошибка `cancelled`.
    pub cancel: Option<&'a AtomicBool>,
    /// Строки stderr по мере появления (прогресс `--progress`, разделённый `\r`).
    pub progress: Option<&'a mut dyn FnMut(&str)>,
}

impl Default for Exec<'_> {
    fn default() -> Self {
        Self {
            timeout: READ_TIMEOUT,
            ok: &[0],
            input: None,
            env: Vec::new(),
            cancel: None,
            progress: None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Output {
    pub stdout: Vec<u8>,
    /// stderr без промежуточных строк прогресса (после `\r` остаётся последняя).
    pub stderr: String,
}

/// Строки прогресса git перезаписывают друг друга через `\r`, оставляем последнюю.
fn settle_progress(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw)
        .split('\n')
        .map(|l| l.trim_end_matches('\r').rsplit('\r').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

pub(crate) fn exec(cwd: Option<&Path>, args: &[&str], mut opts: Exec) -> Result<Output> {
    let mut cmd = Command::new("git");
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Пути буквально: `:(top)`, `*` и прочая магия pathspec из путей плагина не работает.
        .env("GIT_LITERAL_PATHSPECS", "1")
        // Редактор не откроется: окна терминала нет, git ждал бы его вечно.
        .env("GIT_EDITOR", ":")
        .env("GIT_SEQUENCE_EDITOR", ":")
        .stdin(if opts.input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    set_message_locale(&mut cmd);
    // Своя группа процессов: при отмене и таймауте останавливаются и дочерние (ssh, хуки).
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            GitError::new(ErrorCode::NotInstalled, "git is not found in PATH")
        } else {
            GitError::new(ErrorCode::Io, format!("run git: {e}"))
        }
    })?;
    if let (Some(input), Some(mut stdin)) = (opts.input, child.stdin.take()) {
        let data = input.to_vec();
        // Пишем в отдельном потоке: git может читать stdin не сразу.
        thread::spawn(move || {
            let _ = std::io::Write::write_all(&mut stdin, &data);
        });
    }
    // Читаем оба потока сразу: иначе git встанет на заполненном буфере канала.
    let stdout = child.stdout.take().map(read_in_thread);
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let stderr = child.stderr.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut all = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                all.extend_from_slice(&buf[..n]);
                let _ = tx.send(buf[..n].to_vec());
            }
            all
        })
    });

    let started = Instant::now();
    let deadline = started + opts.timeout;
    // В журнал только операция и каталог: аргументы могут содержать текст пользователя.
    let what = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .or(args.first())
        .copied()
        .unwrap_or("");
    let place = cwd.map(|p| p.display().to_string()).unwrap_or_default();
    let mut partial = String::new();
    let mut feed = |chunk: &[u8], progress: &mut Option<&mut dyn FnMut(&str)>| {
        let Some(progress) = progress.as_mut() else {
            return;
        };
        partial.push_str(&String::from_utf8_lossy(chunk));
        while let Some(i) = partial.find(['\r', '\n']) {
            let line = partial[..i].trim().to_string();
            partial.drain(..=i);
            if !line.is_empty() {
                progress(&line);
            }
        }
    };
    let stop = |child: &mut std::process::Child| {
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(child.id()) {
            // SAFETY: kill(2) с отрицательным pid: сигнал группе, созданной для этого git.
            unsafe { libc::kill(-pid, libc::SIGKILL) };
        }
        let _ = child.kill();
        let _ = child.wait();
    };
    let status = loop {
        while let Ok(chunk) = rx.try_recv() {
            feed(&chunk, &mut opts.progress);
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if opts.cancel.is_some_and(|c| c.load(Ordering::Relaxed)) => {
                stop(&mut child);
                log::info!("git {what} in {place}: cancelled");
                return Err(GitError::new(
                    ErrorCode::Cancelled,
                    format!("git {what} was cancelled"),
                ));
            }
            Ok(None) if Instant::now() >= deadline => {
                stop(&mut child);
                log::warn!(
                    "git {what} in {place}: timeout after {}s",
                    opts.timeout.as_secs()
                );
                // Потоки чтения не ждём: дочерние процессы git (ssh) могут держать каналы.
                return Err(GitError::new(
                    ErrorCode::Timeout,
                    format!("git {what} did not finish in {}s", opts.timeout.as_secs()),
                ));
            }
            Ok(None) => thread::sleep(Duration::from_millis(5)),
            Err(e) => return Err(GitError::new(ErrorCode::Io, format!("wait git: {e}"))),
        }
    };
    let stdout = stdout.and_then(|t| t.join().ok()).unwrap_or_default();
    let stderr = stderr.and_then(|t| t.join().ok()).unwrap_or_default();
    while let Ok(chunk) = rx.try_recv() {
        feed(&chunk, &mut opts.progress);
    }
    let stderr = settle_progress(&stderr);
    let ms = started.elapsed().as_millis();
    let code = status
        .code()
        .map_or_else(|| "signal".to_string(), |c| c.to_string());
    if status.code().is_some_and(|c| opts.ok.contains(&c)) {
        log::info!("git {what} in {place}: exit {code}, {ms} ms");
        return Ok(Output { stdout, stderr });
    }
    let last = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");
    log::warn!("git {what} in {place}: exit {code}, {ms} ms: {last}");
    Err(GitError {
        code: classify_error(&stderr),
        message: format!("git {what}: {}", first_error_line(&stderr)),
        stderr,
    })
}

/// Строка, объясняющая ошибку: `fatal:`/`error:`/`hint:` важнее строк прогресса.
fn first_error_line(stderr: &str) -> &str {
    stderr
        .lines()
        .find(|l| l.starts_with("fatal:") || l.starts_with("error:") || l.contains("[rejected]"))
        .or_else(|| stderr.lines().find(|l| !l.trim().is_empty()))
        .unwrap_or("")
}

/// Код ошибки по тексту git (сообщения на английском, `LC_MESSAGES=C`).
fn classify_error(stderr: &str) -> ErrorCode {
    let has = |s: &str| stderr.contains(s);
    if has("not a git repository") {
        ErrorCode::NotRepo
    } else if has("Permission denied (publickey")
        || has("Authentication failed")
        || has("could not read Username")
        || has("could not read Password")
        || has("terminal prompts disabled")
        || has("Host key verification failed")
        || has("HTTP Basic: Access denied")
    {
        ErrorCode::Auth
    } else if has("has no upstream branch") || has("There is no tracking information") {
        ErrorCode::NoUpstream
    } else if has("[rejected]")
        || has("non-fast-forward")
        || has("fetch first")
        || has("stale info")
    {
        ErrorCode::Rejected
    } else if has("index.lock': File exists") || has("index.lock\": File exists") {
        ErrorCode::IndexLocked
    } else if has("is already used by worktree") || has("is already checked out at") {
        ErrorCode::CheckedOut
    } else if has("cannot remove a locked working tree") || has("cannot move a locked working tree")
    {
        ErrorCode::Locked
    } else if has("would be overwritten by")
        || has("Please commit your changes or stash them")
        || has("contains modified or untracked files")
        // rebase с изменениями в рабочем каталоге; reset --keep, когда правки пересекаются с коммитом.
        || has("cannot rebase: You have unstaged changes")
        || has("cannot rebase: Your index contains uncommitted changes")
        || has("not uptodate. Cannot merge")
    {
        ErrorCode::Dirty
    } else if has("is not fully merged") {
        ErrorCode::NotMerged
    } else if has("already exists") {
        ErrorCode::Exists
    } else if has("CONFLICT") || has("Merge conflict") || has("could not apply") {
        ErrorCode::Conflict
    } else if has("Not possible to fast-forward")
        || has("have diverged")
        || has("divergent branches")
    {
        ErrorCode::Diverged
    } else {
        ErrorCode::Failed
    }
}

fn read_in_thread(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = pipe.read_to_end(&mut buf);
        buf
    })
}

/// Сообщения git на английском (их разбираем), остальная локаль как у пользователя:
/// хуки репозитория должны работать с его кодировкой. `LC_ALL` перекрыл бы
/// `LC_MESSAGES`, поэтому его значение переносим в `LANG`.
fn set_message_locale(cmd: &mut Command) {
    if let Some(all) = std::env::var_os("LC_ALL") {
        cmd.env_remove("LC_ALL");
        if !all.is_empty() {
            cmd.env("LANG", all);
        }
    }
    cmd.env("LC_MESSAGES", "C").env_remove("LANGUAGE");
}

fn lines(out: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(out)
        .lines()
        .map(str::to_string)
        .collect()
}

// ---------- поиск репозитория ----------

#[derive(Debug)]
struct Discovered {
    /// Рабочий каталог (для bare: `None`).
    toplevel: Option<PathBuf>,
    /// Общий каталог git (`.git` основного рабочего каталога).
    common_dir: PathBuf,
}

/// Что за репозиторий в каталоге `path` (каталог может быть и вложенным).
fn discover(path: &Path) -> Result<Discovered> {
    let out = lines(&run(
        path,
        &["rev-parse", "--is-bare-repository", "--git-common-dir"],
    )?);
    let [bare, common] = out.as_slice() else {
        return Err(GitError::new(
            ErrorCode::Io,
            "unexpected `git rev-parse` output",
        ));
    };
    let common_dir = canonical(&path.join(common))?;
    if bare == "true" {
        return Ok(Discovered {
            toplevel: None,
            common_dir,
        });
    }
    let out = lines(&run(path, &["rev-parse", "--show-toplevel"])?);
    let toplevel = out
        .first()
        .ok_or_else(|| GitError::new(ErrorCode::Io, "unexpected `git rev-parse` output"))?;
    Ok(Discovered {
        toplevel: Some(canonical(Path::new(toplevel))?),
        common_dir,
    })
}

fn canonical(path: &Path) -> Result<PathBuf> {
    path.canonicalize().map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::NotRepo
        } else {
            ErrorCode::Io
        };
        GitError::new(code, format!("{}: {e}", path.display()))
    })
}

#[derive(Debug, PartialEq, Default)]
struct WorktreeEntry {
    path: PathBuf,
    head: Option<String>,
    /// Полное имя ветки (`refs/heads/main`).
    branch: Option<String>,
    bare: bool,
    detached: bool,
    /// Причина блокировки (`""`: без причины).
    locked: Option<String>,
    /// Почему git предлагает удалить запись (каталога нет и т. п.).
    prunable: Option<String>,
}

/// `git worktree list --porcelain -z`: атрибуты через NUL, записи через пустой атрибут.
fn parse_worktrees(out: &[u8]) -> Vec<WorktreeEntry> {
    let mut list = Vec::new();
    let mut current: Option<WorktreeEntry> = None;
    for attr in out.split(|&b| b == 0) {
        let attr = String::from_utf8_lossy(attr);
        if let Some(path) = attr.strip_prefix("worktree ") {
            list.extend(current.take());
            current = Some(WorktreeEntry {
                path: PathBuf::from(path),
                ..Default::default()
            });
            continue;
        }
        if attr.is_empty() {
            list.extend(current.take());
            continue;
        }
        let Some(w) = current.as_mut() else { continue };
        let (key, value) = attr.split_once(' ').unwrap_or((&attr, ""));
        match key {
            "HEAD" => w.head = Some(value.to_string()),
            "branch" => w.branch = Some(value.to_string()),
            "bare" => w.bare = true,
            "detached" => w.detached = true,
            "locked" => w.locked = Some(value.to_string()),
            "prunable" => w.prunable = Some(value.to_string()),
            _ => {}
        }
    }
    list.extend(current);
    list
}

fn list_worktrees(repo: &Path) -> Result<Vec<WorktreeEntry>> {
    Ok(parse_worktrees(&run(
        repo,
        &["worktree", "list", "--porcelain", "-z"],
    )?))
}

/// Рабочие каталоги репозитория с настоящими путями: первый основной.
/// Отсутствующие на диске пропускаются.
fn worktrees(repo: &Path) -> Result<Vec<WorktreeEntry>> {
    Ok(list_worktrees(repo)?
        .into_iter()
        .filter_map(|w| {
            let path = w.path.canonicalize().ok()?;
            Some(WorktreeEntry { path, ..w })
        })
        .collect())
}

/// Путь, который запоминаем при добавлении: основной рабочий каталог репозитория.
/// Если основной bare (схема «bare + worktree»), запоминаем выбранный worktree.
fn repo_root(picked: &Path) -> Result<PathBuf> {
    let found = discover(picked)?;
    let Some(toplevel) = found.toplevel else {
        return Err(GitError::new(
            ErrorCode::NotRepo,
            format!(
                "bare repository is not supported, pick its worktree: {}",
                picked.display()
            ),
        ));
    };
    match worktrees(&toplevel)?.into_iter().next() {
        Some(main) if !main.bare => Ok(main.path),
        _ => Ok(toplevel),
    }
}

/// Репозиторий из `repos`, которому принадлежит рабочий каталог `path`
/// (сам репозиторий или его связанный worktree). Вложенные каталоги не пускаются.
fn authorize(repos: &[PathBuf], path: &Path) -> Result<PathBuf> {
    let denied = || {
        GitError::new(
            ErrorCode::Denied,
            format!("repository is not added: {}", path.display()),
        )
    };
    if !path.is_absolute() {
        return Err(GitError::new(
            ErrorCode::Invalid,
            format!("path must be absolute: {}", path.display()),
        ));
    }
    if repos.iter().any(|r| r == path) {
        return Ok(path.to_path_buf());
    }
    let real = path.canonicalize().map_err(|_| denied())?;
    for repo in repos {
        if *repo == real {
            return Ok(repo.clone());
        }
        // Репозитория может не быть на диске; тогда и его worktree недоступны.
        let Ok(list) = worktrees(repo) else { continue };
        if list.iter().any(|w| !w.bare && w.path == real) {
            return Ok(repo.clone());
        }
    }
    Err(denied())
}

// ---------- состояние ----------

#[derive(Default, Serialize, Deserialize)]
struct Repos(BTreeMap<String, Vec<PathBuf>>);

impl Repos {
    fn of(&self, plugin: &str) -> Vec<PathBuf> {
        self.0.get(plugin).cloned().unwrap_or_default()
    }
}

pub struct GitState {
    repos: Mutex<Repos>,
    store: PathBuf,
    /// Что за чем стоит для событий наблюдателя.
    targets: Mutex<Targets>,
    watcher: Mutex<Option<Watcher>>,
    /// Пересчёт наблюдаемых каталогов уже запланирован.
    resync: AtomicBool,
    /// Каталоги для новых worktree, выбранные пользователем в системном диалоге (до перезапуска).
    picked_bases: Mutex<Vec<PathBuf>>,
    /// Одобренные пользователем команды worktree проектов (`script.rs`).
    scripts: script::Approved,
}

struct Watcher {
    debouncer: Debouncer<RecommendedWatcher, RecommendedCache>,
    /// Путь → наблюдается рекурсивно.
    watched: BTreeMap<PathBuf, bool>,
}

impl GitState {
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<Self, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let store = dir.join("git-repos.json");
        let repos = match fs::read_to_string(&store) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                log::warn!("{}: {e}; starting with no repositories", store.display());
                Repos::default()
            }),
            Err(_) => Repos::default(),
        };
        Ok(Self {
            repos: Mutex::new(repos),
            store,
            targets: Mutex::new(Targets::default()),
            watcher: Mutex::new(None),
            resync: AtomicBool::new(false),
            picked_bases: Mutex::new(Vec::new()),
            scripts: script::Approved::load(dir.join("git-scripts.json")),
        })
    }

    fn save(&self, repos: &Repos) -> Result<()> {
        let text = serde_json::to_string_pretty(repos).expect("repos serialize");
        write_atomic(&self.store, text.as_bytes())
            .map_err(|e| GitError::new(ErrorCode::Io, format!("save repositories: {e:?}")))
    }

    fn authorize(&self, plugin: &str, path: &str) -> Result<PathBuf> {
        let repos = self.repos.lock().unwrap().of(plugin);
        authorize(&repos, Path::new(path))
    }
}

/// Тяжёлая работа (запуск git) вне потока команд.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| GitError::new(ErrorCode::Io, e.to_string()))?
}

// ---------- команды: репозитории ----------

#[derive(Serialize)]
pub struct RepoInfo {
    path: String,
    name: String,
    exists: bool,
}

fn repo_info(path: &Path) -> RepoInfo {
    RepoInfo {
        path: path.display().to_string(),
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string()),
        exists: path.is_dir(),
    }
}

/// Версия установленного git (`2.55.0`).
#[tauri::command]
pub async fn git_version() -> Result<String> {
    blocking(|| {
        ensure_git()?;
        let out = run_raw(None, &["--version"], READ_TIMEOUT)?;
        let text = String::from_utf8_lossy(&out);
        Ok(text
            .trim()
            .strip_prefix("git version ")
            .unwrap_or(text.trim())
            .to_string())
    })
    .await
}

#[tauri::command]
pub fn git_repos(state: State<GitState>, plugin: String) -> Vec<RepoInfo> {
    state
        .repos
        .lock()
        .unwrap()
        .of(&plugin)
        .iter()
        .map(|p| repo_info(p))
        .collect()
}

/// Системный диалог выбора каталога. Выбран подкаталог или связанный worktree:
/// запоминается основной рабочий каталог репозитория. `None`: диалог закрыт.
#[tauri::command]
pub async fn git_add_repo(
    app: AppHandle,
    plugin: String,
    title: Option<String>,
) -> Result<Option<RepoInfo>> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    // Команда async: выполняется не в главном потоке, блокирующий диалог здесь допустим.
    let Some(picked) = dialog.blocking_pick_folder() else {
        return Ok(None);
    };
    let picked = picked
        .into_path()
        .map_err(|e| GitError::new(ErrorCode::Io, format!("picked folder: {e}")))?;
    let handle = app.clone();
    blocking(move || {
        let root = repo_root(&canonical(&picked)?)?;
        let state = handle.state::<GitState>();
        {
            let mut repos = state.repos.lock().unwrap();
            let list = repos.0.entry(plugin).or_default();
            if !list.contains(&root) {
                list.push(root.clone());
                state.save(&repos)?;
            }
        }
        sync_watches(&handle);
        Ok(Some(repo_info(&root)))
    })
    .await
}

/// Открыть рабочий каталог (репозиторий из списка или его worktree) в файловом менеджере.
#[tauri::command]
pub async fn git_reveal(app: AppHandle, plugin: String, path: String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        app.opener()
            .open_path(&path, None::<&str>)
            .map_err(|e| GitError::new(ErrorCode::Io, e.to_string()))
    })
    .await
}

/// Убирает репозиторий из списка плагина. Файлы на диске не трогает.
#[tauri::command]
pub async fn git_remove_repo(app: AppHandle, plugin: String, repo: String) -> Result<()> {
    blocking(move || {
        let state = app.state::<GitState>();
        {
            let mut repos = state.repos.lock().unwrap();
            if let Some(list) = repos.0.get_mut(&plugin) {
                list.retain(|p| p != Path::new(&repo));
                if list.is_empty() {
                    repos.0.remove(&plugin);
                }
            }
            state.save(&repos)?;
        }
        sync_watches(&app);
        Ok(())
    })
    .await
}

// ---------- команды: состояние рабочего каталога ----------

#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    /// `None`: в ветке ещё нет коммитов.
    oid: Option<String>,
    /// `None`: detached HEAD.
    branch: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Upstream {
    /// `origin/main`.
    name: String,
    ahead: u32,
    behind: u32,
    /// Ветки на удалённом репозитории больше нет.
    gone: bool,
}

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum Operation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    /// Рабочий каталог, о котором ответ.
    path: String,
    /// Репозиторий из списка плагина, которому он принадлежит.
    repo: String,
    head: Head,
    upstream: Option<Upstream>,
    /// Незавершённая операция (merge, rebase…), `None`: нет.
    operation: Option<Operation>,
}

/// Заголовки `git status --porcelain=v2 --branch -z`.
fn parse_branch(out: &[u8]) -> (Head, Option<Upstream>) {
    let mut head = Head::default();
    let mut upstream: Option<Upstream> = None;
    let mut ab: Option<(u32, u32)> = None;
    for entry in out.split(|&b| b == 0) {
        let entry = String::from_utf8_lossy(entry);
        // Заголовки идут первыми; дальше файлы, среди которых может быть путь «# …».
        let Some(header) = entry.strip_prefix("# ") else {
            break;
        };
        if let Some(oid) = header.strip_prefix("branch.oid ") {
            head.oid = (oid != "(initial)").then(|| oid.to_string());
        } else if let Some(name) = header.strip_prefix("branch.head ") {
            head.branch = (name != "(detached)").then(|| name.to_string());
        } else if let Some(name) = header.strip_prefix("branch.upstream ") {
            upstream = Some(Upstream {
                name: name.to_string(),
                ahead: 0,
                behind: 0,
                gone: true,
            });
        } else if let Some(rest) = header.strip_prefix("branch.ab ") {
            let mut it = rest.split(' ');
            let ahead = it.next().and_then(|s| s.strip_prefix('+')?.parse().ok());
            let behind = it.next().and_then(|s| s.strip_prefix('-')?.parse().ok());
            if let (Some(a), Some(b)) = (ahead, behind) {
                ab = Some((a, b));
            }
        }
    }
    // `branch.ab` есть, только если ветка на удалённом репозитории существует.
    if let (Some(up), Some((ahead, behind))) = (upstream.as_mut(), ab) {
        up.ahead = ahead;
        up.behind = behind;
        up.gone = false;
    }
    (head, upstream)
}

/// Незавершённая операция: по служебным файлам в каталоге git рабочего каталога.
fn operation_in(git_dir: &Path) -> Option<Operation> {
    let has = |name: &str| git_dir.join(name).exists();
    if has("rebase-merge") || has("rebase-apply") {
        Some(Operation::Rebase)
    } else if has("MERGE_HEAD") {
        Some(Operation::Merge)
    } else if has("CHERRY_PICK_HEAD") {
        Some(Operation::CherryPick)
    } else if has("REVERT_HEAD") {
        Some(Operation::Revert)
    } else if has("BISECT_LOG") {
        Some(Operation::Bisect)
    } else {
        None
    }
}

fn info(repo: PathBuf, path: &Path) -> Result<Info> {
    let out = run(
        path,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=no",
            "--ignore-submodules=all",
        ],
    )?;
    info_from(repo, path, &out)
}

/// `Info` по выводу `status --porcelain=v2 --branch` (заголовки) и каталогу git.
fn info_from(repo: PathBuf, path: &Path, status_out: &[u8]) -> Result<Info> {
    let (head, upstream) = parse_branch(status_out);
    let git_dir = lines(&run(path, &["rev-parse", "--absolute-git-dir"])?);
    let operation = git_dir.first().and_then(|dir| operation_in(Path::new(dir)));
    Ok(Info {
        path: path.display().to_string(),
        repo: repo.display().to_string(),
        head,
        upstream,
        operation,
    })
}

/// Ветка, upstream и незавершённая операция рабочего каталога `path`
/// (репозиторий из списка или его worktree).
#[tauri::command]
pub async fn git_info(app: AppHandle, plugin: String, path: String) -> Result<Info> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        info(repo, Path::new(&path))
    })
    .await
}

// ---------- команды: изменённые файлы ----------

/// Больше записей статуса не отдаём: неигнорируемый каталог сборки или зависимостей
/// не должен класть интерфейс. Признак: `truncated`.
const MAX_STATUS_ENTRIES: usize = 20_000;

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    /// Изменён, добавлен, удалён, сменился тип.
    Changed,
    /// Переименован или скопирован (в индексе); старый путь в `orig_path`.
    Renamed,
    /// Конфликт слияния.
    Unmerged,
    /// Новый файл, не добавленный в git.
    Untracked,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    /// Путь относительно рабочего каталога, разделитель `/`.
    path: String,
    orig_path: Option<String>,
    /// Состояние в индексе (`X` из porcelain v2): `.`, `M`, `T`, `A`, `D`, `R`, `C`, `U`.
    index: String,
    /// Состояние в рабочем каталоге (`Y`).
    worktree: String,
    kind: EntryKind,
    /// Запись: подмодуль.
    submodule: bool,
}

#[derive(Serialize, Debug)]
pub struct Status {
    files: Vec<FileStatus>,
    /// Записей больше `MAX_STATUS_ENTRIES`, показаны первые.
    truncated: bool,
}

/// Записи `git status --porcelain=v2 -z` (без заголовков `#`).
fn parse_status(out: &[u8], limit: usize) -> (Vec<FileStatus>, bool) {
    let mut files = Vec::new();
    let mut fields = out.split(|&b| b == 0).map(String::from_utf8_lossy);
    while let Some(entry) = fields.next() {
        if entry.is_empty() {
            continue;
        }
        if files.len() == limit {
            return (files, true);
        }
        let mut it = entry.splitn(2, ' ');
        let (kind, rest) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        // Число полей до пути: `1`: 7, `2`: 8, `u`: 9 (после типа записи).
        let (skip, kind) = match kind {
            "1" => (7, EntryKind::Changed),
            "2" => (8, EntryKind::Renamed),
            "u" => (9, EntryKind::Unmerged),
            "?" => {
                files.push(FileStatus {
                    path: rest.to_string(),
                    orig_path: None,
                    index: "?".into(),
                    worktree: "?".into(),
                    kind: EntryKind::Untracked,
                    submodule: false,
                });
                continue;
            }
            _ => continue,
        };
        let parts: Vec<&str> = rest.splitn(skip + 1, ' ').collect();
        if parts.len() != skip + 1 {
            continue;
        }
        let xy: Vec<char> = parts[0].chars().collect();
        let orig_path = if kind == EntryKind::Renamed {
            fields.next().map(|p| p.into_owned())
        } else {
            None
        };
        files.push(FileStatus {
            path: parts[skip].to_string(),
            orig_path,
            index: xy.first().copied().unwrap_or('.').to_string(),
            worktree: xy.get(1).copied().unwrap_or('.').to_string(),
            kind,
            submodule: parts[1].starts_with('S'),
        });
    }
    (files, false)
}

fn status(path: &Path) -> Result<Status> {
    let out = run(
        path,
        &["status", "--porcelain=v2", "-z", "--untracked-files=all"],
    )?;
    let (files, truncated) = parse_status(&out, MAX_STATUS_ENTRIES);
    Ok(Status { files, truncated })
}

/// Изменённые, подготовленные, новые и конфликтные файлы рабочего каталога.
#[tauri::command]
pub async fn git_status(app: AppHandle, plugin: String, path: String) -> Result<Status> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        status(Path::new(&path))
    })
    .await
}

#[derive(Serialize, Debug)]
pub struct TreeState {
    info: Info,
    status: Status,
}

/// `info` и `status` одним `git status`: заголовки ветки и записи файлов в одном выводе.
fn tree_state(repo: PathBuf, path: &Path) -> Result<TreeState> {
    let out = run(
        path,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ],
    )?;
    let (files, truncated) = parse_status(&out, MAX_STATUS_ENTRIES);
    Ok(TreeState {
        info: info_from(repo, path, &out)?,
        status: Status { files, truncated },
    })
}

/// Ветка, upstream, операция и изменённые файлы рабочего каталога (`git_info` и `git_status` разом).
#[tauri::command]
pub async fn git_tree_state(app: AppHandle, plugin: String, path: String) -> Result<TreeState> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        tree_state(repo, Path::new(&path))
    })
    .await
}

// ---------- команды: worktree ----------

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    path: String,
    head: Option<String>,
    /// Короткое имя ветки (`main`); `None`: detached HEAD или bare.
    branch: Option<String>,
    detached: bool,
    bare: bool,
    locked: Option<String>,
    prunable: Option<String>,
    /// Основной рабочий каталог (первый в списке git).
    main: bool,
    exists: bool,
}

fn worktree_list(repo: &Path) -> Result<Vec<Worktree>> {
    Ok(list_worktrees(repo)?
        .into_iter()
        .enumerate()
        .map(|(i, w)| {
            let real = w.path.canonicalize().ok();
            Worktree {
                exists: real.is_some(),
                path: real.unwrap_or(w.path).display().to_string(),
                head: w.head,
                branch: w
                    .branch
                    .map(|b| b.strip_prefix("refs/heads/").unwrap_or(&b).to_string()),
                detached: w.detached,
                bare: w.bare,
                locked: w.locked,
                prunable: w.prunable,
                main: i == 0,
            }
        })
        .collect())
}

/// Рабочие каталоги репозитория: основной и связанные.
#[tauri::command]
pub async fn git_worktrees(app: AppHandle, plugin: String, repo: String) -> Result<Vec<Worktree>> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &repo)?;
        worktree_list(&repo)
    })
    .await
}

// ---------- команды: история ----------

/// Больше коммитов за один запрос не отдаём; дальше следующей порцией (`skip`).
const MAX_LOG_LIMIT: usize = 2_000;

/// Хеш коммита (полный или сокращённый, не короче 4 знаков).
fn check_oid(oid: &str) -> Result<()> {
    if (4..=64).contains(&oid.len()) && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("not a commit hash: {oid:?}"),
        ))
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    oid: String,
    parents: Vec<String>,
    author: String,
    author_email: String,
    /// Время автора, секунды Unix.
    author_time: i64,
    subject: String,
}

/// Поля коммита через `\x1f`, коммиты через `\x1e` (в тексте коммитов их не бывает).
const LOG_FORMAT: &str = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s";

fn parse_log(out: &[u8]) -> Vec<Commit> {
    String::from_utf8_lossy(out)
        .split('\x1e')
        .filter_map(|rec| {
            let mut f = rec.trim_end_matches('\n').split('\x1f');
            let oid = f.next()?.to_string();
            if oid.is_empty() {
                return None;
            }
            Some(Commit {
                oid,
                parents: f.next()?.split_whitespace().map(str::to_string).collect(),
                author: f.next()?.to_string(),
                author_email: f.next()?.to_string(),
                author_time: f.next()?.parse().unwrap_or(0),
                subject: f.next().unwrap_or("").to_string(),
            })
        })
        .collect()
}

#[derive(Deserialize, Debug, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogQuery {
    /// Все ветки, теги и удалённые ветки; иначе только HEAD рабочего каталога.
    #[serde(default)]
    all: bool,
    /// Ещё коммиты, которые надо показать (HEAD других worktree): только хеши.
    #[serde(default)]
    include: Vec<String>,
    /// Только эти ветки (`refs/heads/x`, `refs/remotes/origin/x`) вместо HEAD.
    #[serde(default)]
    refs: Vec<String>,
    #[serde(default)]
    skip: usize,
    limit: Option<usize>,
    /// Поиск по сообщению (без учёта регистра).
    grep: Option<String>,
    /// Поиск по автору (имя или почта).
    author: Option<String>,
    /// Поиск везде сразу: сообщение, автор и начало хеша (вместо `grep`/`author`).
    text: Option<String>,
}

/// Полное имя ветки для `log`: локальная или удалённая, не опция и без спецсимволов ревизий.
fn check_branch_ref(name: &str) -> Result<()> {
    let rest = name
        .strip_prefix("refs/heads/")
        .or_else(|| name.strip_prefix("refs/remotes/"));
    let ok = rest.is_some_and(|r| {
        !r.is_empty()
            && !r.starts_with('-')
            && !r.contains("..")
            && !r
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\@{".contains(c))
    });
    if ok {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("not a branch ref: {name:?}"),
        ))
    }
}

fn log(path: &Path, q: &LogQuery) -> Result<Vec<Commit>> {
    match q.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) => search(path, q, text),
        None => log_once(path, q),
    }
}

/// Поиск по сообщению, автору и хешу. git объединяет `--grep` и `--author` через «и»,
/// поэтому два запроса; совпадение по хешу первым, остальные от новых к старым.
fn search(path: &Path, q: &LogQuery, text: &str) -> Result<Vec<Commit>> {
    let limit = q.limit.unwrap_or(500).clamp(1, MAX_LOG_LIMIT);
    let base = LogQuery {
        text: None,
        grep: None,
        author: None,
        skip: 0,
        limit: Some(limit),
        ..q.clone()
    };
    let by_message = log_once(
        path,
        &LogQuery {
            grep: Some(text.to_string()),
            ..base.clone()
        },
    )?;
    let by_author = log_once(
        path,
        &LogQuery {
            author: Some(text.to_string()),
            ..base
        },
    )?;
    let by_hash = if check_oid(text).is_ok() {
        find_commit(path, text)?
    } else {
        None
    };
    let mut found: Vec<Commit> = by_message.into_iter().chain(by_author).collect();
    // Стабильная сортировка: при равном времени порядок git.
    found.sort_by_key(|c| std::cmp::Reverse(c.author_time));
    let mut seen = BTreeSet::new();
    Ok(by_hash
        .into_iter()
        .chain(found)
        .filter(|c| seen.insert(c.oid.clone()))
        .take(limit)
        .collect())
}

/// Коммит по хешу или его началу; `None`: такого нет.
fn find_commit(path: &Path, oid: &str) -> Result<Option<Commit>> {
    check_oid(oid)?;
    let rev = format!("{oid}^{{commit}}");
    match run(path, &["log", "-1", LOG_FORMAT, &rev, "--"]) {
        Ok(out) => Ok(parse_log(&out).into_iter().next()),
        Err(e) if e.code == ErrorCode::Failed => Ok(None),
        Err(e) => Err(e),
    }
}

fn log_once(path: &Path, q: &LogQuery) -> Result<Vec<Commit>> {
    for oid in &q.include {
        check_oid(oid)?;
    }
    for r in &q.refs {
        check_branch_ref(r)?;
    }
    let skip = format!("--skip={}", q.skip);
    let limit = format!(
        "--max-count={}",
        q.limit.unwrap_or(500).clamp(1, MAX_LOG_LIMIT)
    );
    let mut args: Vec<String> = vec![
        "log".into(),
        "--topo-order".into(),
        LOG_FORMAT.into(),
        skip,
        limit,
    ];
    // Значение поиска: часть того же аргумента, поэтому не может стать опцией git.
    if let Some(grep) = q.grep.as_deref().filter(|s| !s.is_empty()) {
        args.extend([
            "--regexp-ignore-case".into(),
            "--fixed-strings".into(),
            format!("--grep={grep}"),
        ]);
    }
    if let Some(author) = q.author.as_deref().filter(|s| !s.is_empty()) {
        args.extend([
            "--regexp-ignore-case".into(),
            "--fixed-strings".into(),
            format!("--author={author}"),
        ]);
    }
    if q.all {
        // Не `--all`: служебные ссылки (stash, notes) в истории не нужны.
        args.extend(["--branches".into(), "--tags".into(), "--remotes".into()]);
    }
    if q.refs.is_empty() || q.all {
        args.push("HEAD".into());
    } else {
        args.extend(q.refs.iter().cloned());
    }
    args.extend(q.include.iter().cloned());
    // Пути не принимаем: `--` отделяет ревизии от путей.
    args.push("--".into());
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    match run(path, &argv) {
        Ok(out) => Ok(parse_log(&out)),
        // В ветке ещё нет коммитов: история пуста, а не ошибка.
        Err(e)
            if e.stderr.contains("does not have any commits yet")
                || e.stderr.contains("bad revision 'HEAD'") =>
        {
            Ok(Vec::new())
        }
        Err(e) => Err(e),
    }
}

/// Коммиты для истории (topo-порядок, порциями).
#[tauri::command]
pub async fn git_log(
    app: AppHandle,
    plugin: String,
    path: String,
    query: LogQuery,
) -> Result<Vec<Commit>> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        log(Path::new(&path), &query)
    })
    .await
}

/// Один коммит по хешу или его началу; `None`: такого нет.
#[tauri::command]
pub async fn git_find_commit(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
) -> Result<Option<Commit>> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        find_commit(Path::new(&path), &oid)
    })
    .await
}

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum RefKind {
    Branch,
    Remote,
    Tag,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitRef {
    /// Полное имя (`refs/heads/main`).
    name: String,
    /// Короткое имя (`main`, `origin/main`, `v1.0`).
    short: String,
    kind: RefKind,
    /// Коммит, на который указывает ссылка (у аннотированного тега: коммит тега).
    oid: String,
    /// Тег с сообщением (`git tag -a`).
    annotated: bool,
    /// Первая строка сообщения аннотированного тега.
    message: Option<String>,
    /// Отслеживаемая ветка локальной ветки (`origin/main`).
    upstream: Option<String>,
}

/// Поля ссылки через `\x1f`; тема тега последней (в ней может быть что угодно, кроме перевода строки).
const REFS_FORMAT: &str = "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(objecttype)%1f%(symref)%1f%(upstream:short)%1f%(contents:subject)";

fn parse_refs(out: &[u8]) -> Vec<GitRef> {
    String::from_utf8_lossy(out)
        .lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.splitn(7, '\x1f').collect();
            let [name, oid, peeled, kind_of, symref, upstream, subject] = f.as_slice() else {
                return None;
            };
            // `origin/HEAD` это псевдоним, а не ветка.
            if !symref.is_empty() {
                return None;
            }
            let (kind, short) = [
                ("refs/heads/", RefKind::Branch),
                ("refs/remotes/", RefKind::Remote),
                ("refs/tags/", RefKind::Tag),
            ]
            .into_iter()
            .find_map(|(prefix, kind)| name.strip_prefix(prefix).map(|s| (kind, s)))?;
            let annotated = *kind_of == "tag";
            Some(GitRef {
                name: name.to_string(),
                short: short.to_string(),
                kind,
                oid: if peeled.is_empty() { oid } else { peeled }.to_string(),
                annotated,
                message: (annotated && !subject.is_empty()).then(|| subject.to_string()),
                upstream: (!upstream.is_empty()).then(|| upstream.to_string()),
            })
        })
        .collect()
}

/// Ветки, удалённые ветки и теги.
#[tauri::command]
pub async fn git_refs(app: AppHandle, plugin: String, path: String) -> Result<Vec<GitRef>> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        let out = run(
            Path::new(&path),
            &[
                "for-each-ref",
                REFS_FORMAT,
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
        )?;
        Ok(parse_refs(&out))
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    /// `A`, `M`, `D`, `R`, `C`, `T`.
    status: String,
    path: String,
    orig_path: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    oid: String,
    parents: Vec<String>,
    author: String,
    author_email: String,
    author_time: i64,
    committer: String,
    committer_email: String,
    commit_time: i64,
    /// Сообщение целиком.
    message: String,
    /// Изменённые файлы относительно первого родителя.
    files: Vec<CommitFile>,
}

/// `diff-tree --name-status -z`: буква (у переименований с процентом), затем один или два пути.
fn parse_name_status(out: &[u8]) -> Vec<CommitFile> {
    let mut fields = out
        .split(|&b| b == 0)
        .map(|f| String::from_utf8_lossy(f).into_owned());
    let mut files = Vec::new();
    while let Some(code) = fields.next() {
        let Some(status) = code.chars().next() else {
            continue;
        };
        let Some(first) = fields.next() else { break };
        let (path, orig_path) = if matches!(status, 'R' | 'C') {
            match fields.next() {
                Some(second) => (second, Some(first)),
                None => break,
            }
        } else {
            (first, None)
        };
        files.push(CommitFile {
            status: status.to_string(),
            path,
            orig_path,
        });
    }
    files
}

fn commit_details(path: &Path, oid: &str) -> Result<CommitDetails> {
    check_oid(oid)?;
    let rev = format!("{oid}^{{commit}}");
    let out = run(
        path,
        &[
            "show",
            "-s",
            "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B",
            &rev,
            "--",
        ],
    )?;
    let text = String::from_utf8_lossy(&out);
    let f: Vec<&str> = text.splitn(9, '\x1f').collect();
    let [oid, parents, an, ae, at, cn, ce, ct, message] = f.as_slice() else {
        return Err(GitError::new(ErrorCode::Io, "unexpected `git show` output"));
    };
    let parents: Vec<String> = parents.split_whitespace().map(str::to_string).collect();
    let mut args = vec![
        "diff-tree",
        "-r",
        "-z",
        "-M",
        "--name-status",
        "--no-commit-id",
    ];
    match parents.first() {
        Some(first) => args.extend([first.as_str(), *oid]),
        None => args.extend(["--root", *oid]),
    }
    let files = parse_name_status(&run(path, &args)?);
    Ok(CommitDetails {
        oid: oid.to_string(),
        parents,
        author: an.to_string(),
        author_email: ae.to_string(),
        author_time: at.parse().unwrap_or(0),
        committer: cn.to_string(),
        committer_email: ce.to_string(),
        commit_time: ct.parse().unwrap_or(0),
        message: message.trim_end().to_string(),
        files,
    })
}

/// Автор, коммитер, полное сообщение и изменённые файлы коммита.
#[tauri::command]
pub async fn git_commit(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
) -> Result<CommitDetails> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        commit_details(Path::new(&path), &oid)
    })
    .await
}

// ---------- команды: diff ----------

/// Больше не отдаём: дальше diff обрезается по границе строки (`truncated`).
const MAX_DIFF_BYTES: usize = 8 << 20;
/// «Весь файл»: столько строк контекста.
const MAX_CONTEXT: u32 = 1_000_000;

/// Путь внутри рабочего каталога: относительный, без `..` и `.`.
fn check_rel_path(p: &str) -> Result<()> {
    let path = Path::new(p);
    let ok = !p.is_empty()
        && !p.contains('\0')
        && path
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)));
    if ok {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("not a path inside the repository: {p:?}"),
        ))
    }
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DiffKind {
    /// Рабочий каталог против индекса (не подготовленные изменения).
    Worktree,
    /// Индекс против HEAD (подготовленные).
    Staged,
    /// Новый файл, которого нет в индексе.
    Untracked,
    /// Коммит против первого родителя.
    Commit,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiffQuery {
    kind: DiffKind,
    /// Файл (путь от корня рабочего каталога).
    file: String,
    /// Прежний путь переименованного файла.
    orig_path: Option<String>,
    /// Коммит (`kind = commit`).
    oid: Option<String>,
    /// Строк контекста вокруг изменений; по умолчанию 3.
    context: Option<u32>,
    #[serde(default)]
    ignore_whitespace: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiffText {
    /// Unified diff (`git diff`), разбирает плагин.
    text: String,
    truncated: bool,
}

/// Первые `max` байт по границе строки.
fn cut_diff(mut out: Vec<u8>, max: usize) -> (Vec<u8>, bool) {
    if out.len() <= max {
        return (out, false);
    }
    let end = out[..max]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |i| i + 1);
    out.truncate(end);
    (out, true)
}

fn diff_args(q: &DiffQuery, parent: Option<&str>) -> Result<Vec<String>> {
    check_rel_path(&q.file)?;
    if let Some(orig) = &q.orig_path {
        check_rel_path(orig)?;
    }
    let context = q.context.unwrap_or(3).min(MAX_CONTEXT);
    let mut args: Vec<String> = Vec::new();
    match q.kind {
        DiffKind::Commit => {
            let oid = q.oid.as_deref().unwrap_or("");
            check_oid(oid)?;
            match parent {
                Some(p) => args.extend(["diff".into(), p.to_string(), oid.to_string()]),
                // Первый коммит: против пустого дерева.
                None => args.extend([
                    "diff-tree".into(),
                    "-p".into(),
                    "--root".into(),
                    "--no-commit-id".into(),
                    oid.to_string(),
                ]),
            }
        }
        DiffKind::Worktree => args.push("diff".into()),
        DiffKind::Staged => args.extend(["diff".into(), "--cached".into()]),
        DiffKind::Untracked => args.extend(["diff".into(), "--no-index".into()]),
    }
    // Вид diff не зависит от настроек пользователя: цвет, внешние программы, префиксы путей.
    args.extend([
        "--no-color".into(),
        "--no-ext-diff".into(),
        "--src-prefix=a/".into(),
        "--dst-prefix=b/".into(),
        format!("-U{context}"),
    ]);
    if q.kind != DiffKind::Untracked {
        args.push("-M".into());
    }
    if q.ignore_whitespace {
        args.push("--ignore-all-space".into());
    }
    args.push("--".into());
    if q.kind == DiffKind::Untracked {
        args.push("/dev/null".into());
        args.push(q.file.clone());
    } else {
        if let Some(orig) = &q.orig_path {
            args.push(orig.clone());
        }
        args.push(q.file.clone());
    }
    Ok(args)
}

fn diff(path: &Path, q: &DiffQuery) -> Result<DiffText> {
    let parent = if q.kind == DiffKind::Commit {
        let oid = q.oid.as_deref().unwrap_or("");
        check_oid(oid)?;
        let rev = format!("{oid}^{{commit}}");
        let out = run(path, &["show", "-s", "--format=%P", &rev, "--"])?;
        String::from_utf8_lossy(&out)
            .split_whitespace()
            .next()
            .map(str::to_string)
    } else {
        None
    };
    let args = diff_args(q, parent.as_deref())?;
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    ensure_git()?;
    // `--no-index` выходит с кодом 1, когда файлы различаются; это не ошибка.
    let ok: &[i32] = if q.kind == DiffKind::Untracked {
        &[0, 1]
    } else {
        &[0]
    };
    let out = run_accepting(Some(path), &argv, READ_TIMEOUT, ok)?;
    let (out, truncated) = cut_diff(out, MAX_DIFF_BYTES);
    Ok(DiffText {
        text: String::from_utf8_lossy(&out).into_owned(),
        truncated,
    })
}

/// Изменения одного файла: рабочий каталог, индекс, новый файл или коммит.
#[tauri::command]
pub async fn git_diff(
    app: AppHandle,
    plugin: String,
    path: String,
    query: DiffQuery,
) -> Result<DiffText> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        diff(Path::new(&path), &query)
    })
    .await
}

// ---------- наблюдение ----------
//
// Две части. Общий каталог git каждого репозитория рекурсивно: ссылки, индекс,
// состояние merge/rebase, список worktree. Рабочие каталоги: только папки, где есть
// отслеживаемые или новые неигнорируемые файлы (`ls-files -co --exclude-standard`),
// каждая без вложенных: игнорируемые `node_modules`, `target` и подобные не
// наблюдаются вовсе. Появилась или пропала папка: набор пересчитывается.

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    /// HEAD, ветки, теги, удалённые ветки.
    Refs,
    /// Индекс (подготовленные изменения).
    Index,
    /// Начало или конец merge, rebase, cherry-pick, revert, bisect.
    State,
    /// Добавлен или удалён worktree.
    Worktrees,
    /// Изменились файлы рабочего каталога (какого: в `worktrees` события).
    Files,
}

const STATE_FILES: &[&str] = &[
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
];
const REF_FILES: &[&str] = &["HEAD", "ORIG_HEAD", "FETCH_HEAD", "packed-refs"];

/// Что изменилось по пути внутри общего каталога git; `None`: не интересно
/// (объекты, журналы, блокировки).
fn classify(rel: &Path) -> Option<ChangeKind> {
    let parts: Vec<&str> = rel.iter().filter_map(|s| s.to_str()).collect();
    if parts.last().is_some_and(|p| p.ends_with(".lock")) {
        return None;
    }
    // Каталог git связанного worktree: worktrees/<имя>/…
    let parts = match parts.as_slice() {
        ["worktrees"] | ["worktrees", _] => return Some(ChangeKind::Worktrees),
        ["worktrees", _, rest @ ..] => rest.to_vec(),
        _ => parts,
    };
    match parts.as_slice() {
        ["refs", ..] => Some(ChangeKind::Refs),
        [name] if REF_FILES.contains(name) => Some(ChangeKind::Refs),
        ["index"] => Some(ChangeKind::Index),
        [name, ..] if STATE_FILES.contains(name) => Some(ChangeKind::State),
        _ => None,
    }
}

/// Владельцы наблюдаемых путей.
#[derive(Default, Debug)]
struct Targets {
    /// Общий каталог git → репозитории.
    commons: BTreeMap<PathBuf, BTreeSet<PathBuf>>,
    /// Папка рабочего каталога → (репозиторий, рабочий каталог).
    dirs: BTreeMap<PathBuf, BTreeSet<(PathBuf, PathBuf)>>,
}

/// Что означает изменение пути: (репозиторий, вид, рабочий каталог для `Files`).
type Hit = (PathBuf, ChangeKind, Option<PathBuf>);

impl Targets {
    fn route(&self, path: &Path) -> Vec<Hit> {
        let mut hits = Vec::new();
        for (common, repos) in &self.commons {
            if let Some(kind) = path.strip_prefix(common).ok().and_then(classify) {
                hits.extend(repos.iter().map(|r| (r.clone(), kind, None)));
            }
        }
        if path.file_name().is_some_and(|n| n == ".git") {
            return hits;
        }
        // Событие внутри наблюдаемой папки (или о ней самой: удалена).
        let owners = path
            .parent()
            .and_then(|p| self.dirs.get(p))
            .into_iter()
            .chain(self.dirs.get(path));
        for set in owners {
            for (repo, tree) in set {
                hits.push((repo.clone(), ChangeKind::Files, Some(tree.clone())));
            }
        }
        hits
    }
}

/// Больше папок, где только новые (неотслеживаемые) файлы, не наблюдаем: неигнорируемый
/// каталог сборки или зависимостей стоил бы тысяч дескрипторов inotify и пересчёта набора
/// на каждую его новую папку. Обычно таких папок единицы.
const MAX_UNTRACKED_DIRS: usize = 500;

/// Папки рабочего каталога с отслеживаемыми или новыми неигнорируемыми файлами.
fn tree_dirs(worktree: &Path) -> Result<BTreeSet<PathBuf>> {
    let out = run(
        worktree,
        &[
            "ls-files",
            "-z",
            "-t",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
    )?;
    Ok(collect_dirs(worktree, &out, MAX_UNTRACKED_DIRS))
}

/// Папки из вывода `ls-files -z -t`: все папки отслеживаемых файлов и, если их не больше
/// `limit`, папки, где только новые файлы (тег `?`). Больше: только отслеживаемые, новые
/// файлы и папки сверху видны по событиям в отслеживаемой папке-родителе.
fn collect_dirs(worktree: &Path, out: &[u8], limit: usize) -> BTreeSet<PathBuf> {
    let mut tracked = BTreeSet::from([worktree.to_path_buf()]);
    let mut untracked = BTreeSet::new();
    for entry in out.split(|&b| b == 0).filter(|f| !f.is_empty()) {
        let entry = String::from_utf8_lossy(entry);
        // `<тег> <путь>`: `?` новый файл, остальные теги: отслеживаемый.
        let Some(rel) = entry.get(2..) else { continue };
        let dirs = if entry.starts_with('?') {
            &mut untracked
        } else {
            &mut tracked
        };
        for dir in Path::new(rel).ancestors().skip(1) {
            if dir.as_os_str().is_empty() || !dirs.insert(worktree.join(dir)) {
                break;
            }
        }
    }
    untracked.retain(|d| !tracked.contains(d));
    if untracked.len() > limit {
        log::warn!(
            "git watch {}: {} folders with only untracked files, watching tracked folders only (add them to .gitignore)",
            worktree.display(),
            untracked.len()
        );
    } else {
        tracked.append(&mut untracked);
    }
    tracked
}

/// Какие из путей git игнорирует (`check-ignore`), по рабочим каталогам. Ошибка git:
/// игнорируемых нет (лишнее обновление лучше пропущенного).
fn ignored_paths(by_tree: &BTreeMap<PathBuf, BTreeSet<PathBuf>>) -> BTreeSet<PathBuf> {
    let mut ignored = BTreeSet::new();
    for (tree, paths) in by_tree {
        let mut input = Vec::new();
        for rel in paths.iter().filter_map(|p| p.strip_prefix(tree).ok()) {
            if !rel.as_os_str().is_empty() {
                input.extend_from_slice(rel.to_string_lossy().as_bytes());
                input.push(0);
            }
        }
        if input.is_empty() {
            continue;
        }
        let opts = Exec {
            // 1: ни один путь не игнорируется.
            ok: &[0, 1],
            input: Some(&input),
            // `check-ignore` не принимает литеральные пути (`literal` в спецификаторе): fatal.
            env: vec![("GIT_LITERAL_PATHSPECS", "0".into())],
            ..Exec::default()
        };
        match exec(Some(tree), &["check-ignore", "--stdin", "-z"], opts) {
            Ok(out) => ignored.extend(
                out.stdout
                    .split(|&b| b == 0)
                    .filter(|p| !p.is_empty())
                    .map(|p| tree.join(String::from_utf8_lossy(p).as_ref())),
            ),
            Err(e) => log::warn!("git watch {}: {}", tree.display(), e.message),
        }
    }
    ignored
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ChangedPayload {
    plugin_id: String,
    /// Репозиторий из списка плагина.
    repo: String,
    what: Vec<ChangeKind>,
    /// Рабочие каталоги, где изменились файлы (для `files`).
    worktrees: Vec<String>,
}

/// Событие наблюдателя после разбора: (репозиторий, вид, рабочий каталог, путь для
/// проверки игнорирования, структурное: папка появилась или пропала).
type RoutedEvent = (PathBuf, ChangeKind, Option<PathBuf>, Option<PathBuf>, bool);

#[derive(Default)]
struct RepoChange {
    what: BTreeSet<ChangeKind>,
    worktrees: BTreeSet<PathBuf>,
}

pub fn start_watcher<R: Runtime>(app: &AppHandle<R>) -> std::result::Result<(), String> {
    let handle = app.clone();
    let debouncer = new_debouncer(
        Duration::from_millis(300),
        None,
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let state = handle.state::<GitState>();
            let mut hits: Vec<RoutedEvent> = Vec::new();
            {
                let targets = state.targets.lock().unwrap();
                for event in events
                    .iter()
                    .filter(|e| !matches!(e.kind, EventKind::Access(_)))
                {
                    // Папки появляются и пропадают: набор наблюдаемых надо пересчитать.
                    let structural = matches!(
                        event.kind,
                        EventKind::Create(_)
                            | EventKind::Remove(_)
                            | EventKind::Modify(ModifyKind::Name(_))
                    );
                    for path in &event.paths {
                        // Сама наблюдаемая папка не игнорируется: проверять нечего.
                        let check = !targets.dirs.contains_key(path);
                        for (repo, kind, tree) in targets.route(path) {
                            let check = (check && tree.is_some()).then(|| path.clone());
                            hits.push((repo, kind, tree, check, structural));
                        }
                    }
                }
            }
            // Игнорируемые файлы в наблюдаемых папках (кэш, сессии, логи рядом с
            // отслеживаемым `.gitignore`): ни обновления, ни пересчёта набора.
            let mut by_tree: BTreeMap<PathBuf, BTreeSet<PathBuf>> = BTreeMap::new();
            for (_, _, tree, check, _) in &hits {
                if let (Some(tree), Some(path)) = (tree, check) {
                    by_tree
                        .entry(tree.clone())
                        .or_default()
                        .insert(path.clone());
                }
            }
            let ignored = ignored_paths(&by_tree);
            let mut changed: BTreeMap<PathBuf, RepoChange> = BTreeMap::new();
            let mut resync = false;
            for (repo, kind, tree, check, structural) in hits {
                if check.is_some_and(|p| ignored.contains(&p)) {
                    continue;
                }
                let entry = changed.entry(repo).or_default();
                entry.what.insert(kind);
                entry.worktrees.extend(tree);
                resync |=
                    kind == ChangeKind::Worktrees || (kind == ChangeKind::Files && structural);
            }
            if resync {
                schedule_sync(&handle);
            }
            if changed.is_empty() {
                return;
            }
            let repos = state.repos.lock().unwrap();
            for (plugin, list) in &repos.0 {
                for repo in list {
                    if let Some(change) = changed.get(repo) {
                        let _ = handle.emit(
                            CHANGED_EVENT,
                            ChangedPayload {
                                plugin_id: plugin.clone(),
                                repo: repo.display().to_string(),
                                what: change.what.iter().copied().collect(),
                                worktrees: change
                                    .worktrees
                                    .iter()
                                    .map(|p| p.display().to_string())
                                    .collect(),
                            },
                        );
                    }
                }
            }
        },
    )
    .map_err(|e| format!("watcher: {e}"))?;
    *app.state::<GitState>().watcher.lock().unwrap() = Some(Watcher {
        debouncer,
        watched: BTreeMap::new(),
    });
    // Поиск каталогов запускает git: не задерживаем открытие окна.
    schedule_sync(app);
    Ok(())
}

/// Пересчитать наблюдаемые каталоги в фоне; повторные запросы до начала пересчёта склеиваются.
fn schedule_sync<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<GitState>();
    if state.resync.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || sync_watches(&handle));
}

/// Наблюдатель следит ровно за общими каталогами git и папками рабочих каталогов
/// всех репозиториев плагинов.
fn sync_watches<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<GitState>();
    state.resync.store(false, Ordering::SeqCst);
    let all: BTreeSet<PathBuf> = state
        .repos
        .lock()
        .unwrap()
        .0
        .values()
        .flatten()
        .cloned()
        .collect();
    let mut targets = Targets::default();
    for repo in all {
        // Репозитория нет на диске: попробуем при следующей синхронизации.
        let found = match discover(&repo) {
            Ok(found) => found,
            Err(e) => {
                log::warn!("git watch {}: {}", repo.display(), e.message);
                continue;
            }
        };
        targets
            .commons
            .entry(found.common_dir)
            .or_default()
            .insert(repo.clone());
        for tree in worktrees(&repo)
            .unwrap_or_default()
            .into_iter()
            .filter(|w| !w.bare)
        {
            match tree_dirs(&tree.path) {
                Ok(dirs) => {
                    for dir in dirs {
                        targets
                            .dirs
                            .entry(dir)
                            .or_default()
                            .insert((repo.clone(), tree.path.clone()));
                    }
                }
                Err(e) => log::warn!("git watch {}: {}", tree.path.display(), e.message),
            }
        }
    }
    let wanted: BTreeMap<PathBuf, bool> = targets
        .commons
        .keys()
        .map(|p| (p.clone(), true))
        .chain(targets.dirs.keys().map(|p| (p.clone(), false)))
        .collect();
    *state.targets.lock().unwrap() = targets;

    let mut guard = state.watcher.lock().unwrap();
    let Some(w) = guard.as_mut() else { return };
    let stale: Vec<PathBuf> = w
        .watched
        .iter()
        .filter(|(p, rec)| wanted.get(*p) != Some(rec))
        .map(|(p, _)| p.clone())
        .collect();
    for path in stale {
        let _ = w.debouncer.unwatch(&path);
        w.watched.remove(&path);
    }
    for (path, recursive) in wanted {
        if w.watched.contains_key(&path) {
            continue;
        }
        let mode = if recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        match w.debouncer.watch(&path, mode) {
            Ok(()) => {
                w.watched.insert(path, recursive);
            }
            Err(e) => log::warn!("git watch {}: {e}", path.display()),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// git для подготовки фикстур: без настроек пользователя, с фиксированным автором.
    pub(crate) fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// Репозиторий с одним коммитом в ветке `main`.
    pub(crate) fn repo_with_commit(dir: &Path) {
        git(dir, &["init", "-q", "-b", "main"]);
        fs::write(dir.join("a.txt"), "one\n").unwrap();
        git(dir, &["add", "a.txt"]);
        git(dir, &["commit", "-q", "-m", "first"]);
    }

    pub(crate) fn tmp() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().canonicalize().unwrap();
        (d, p)
    }

    #[test]
    fn version_is_parsed() {
        assert_eq!(parse_version("git version 2.55.0\n"), Some((2, 55)));
        assert_eq!(
            parse_version("git version 2.39.3 (Apple Git-145)"),
            Some((2, 39))
        );
        assert_eq!(parse_version("git version 2.45.windows.1"), Some((2, 45)));
        assert_eq!(parse_version("hg 6.0"), None);
    }

    #[test]
    fn branch_headers_are_parsed() {
        let out = b"# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\x001 .M N... 100644 100644 100644 x y # branch.head evil\0";
        let (head, up) = parse_branch(out);
        assert_eq!(
            head,
            Head {
                oid: Some("abc123".into()),
                branch: Some("main".into())
            }
        );
        assert_eq!(
            up,
            Some(Upstream {
                name: "origin/main".into(),
                ahead: 2,
                behind: 1,
                gone: false
            })
        );

        let (head, up) = parse_branch(b"# branch.oid (initial)\0# branch.head main\0");
        assert_eq!(head.oid, None);
        assert_eq!(up, None);

        let (head, _) = parse_branch(b"# branch.oid abc\0# branch.head (detached)\0");
        assert_eq!(head.branch, None);

        let (_, up) =
            parse_branch(b"# branch.oid abc\0# branch.head x\0# branch.upstream origin/x\0");
        assert!(up.unwrap().gone);
    }

    #[test]
    fn worktree_list_is_parsed() {
        let out = b"worktree /r/main\0HEAD abc\0branch refs/heads/main\0\0worktree /r/wt\0HEAD def\0detached\0locked moved to usb\0\0worktree /r/gone\0HEAD 123\0branch refs/heads/x\0prunable gitdir file points to non-existent location\0\0worktree /r/bare\0bare\0\0";
        assert_eq!(
            parse_worktrees(out),
            vec![
                WorktreeEntry {
                    path: "/r/main".into(),
                    head: Some("abc".into()),
                    branch: Some("refs/heads/main".into()),
                    ..Default::default()
                },
                WorktreeEntry {
                    path: "/r/wt".into(),
                    head: Some("def".into()),
                    detached: true,
                    locked: Some("moved to usb".into()),
                    ..Default::default()
                },
                WorktreeEntry {
                    path: "/r/gone".into(),
                    head: Some("123".into()),
                    branch: Some("refs/heads/x".into()),
                    prunable: Some("gitdir file points to non-existent location".into()),
                    ..Default::default()
                },
                WorktreeEntry {
                    path: "/r/bare".into(),
                    bare: true,
                    ..Default::default()
                },
            ]
        );
    }

    #[test]
    fn status_entries_are_parsed() {
        let h = "0000000000000000000000000000000000000000";
        let out = format!(
            "1 .M N... 100644 100644 100644 {h} {h} file with spaces.txt\0\
             1 A. N... 000000 100644 100644 {h} {h} new.txt\0\
             2 R. N... 100644 100644 100644 {h} {h} R100 dir/новый.txt\0dir/old.txt\0\
             u UU N... 100644 100644 100644 100644 {h} {h} {h} conflict.txt\0\
             1 .M SC.. 160000 160000 160000 {h} {h} sub\0\
             ? untracked/a b.txt\0"
        );
        let (files, truncated) = parse_status(out.as_bytes(), 100);
        assert!(!truncated);
        let brief: Vec<_> = files
            .iter()
            .map(|f| {
                (
                    f.path.as_str(),
                    f.orig_path.as_deref(),
                    f.index.as_str(),
                    f.worktree.as_str(),
                    f.kind,
                    f.submodule,
                )
            })
            .collect();
        assert_eq!(
            brief,
            vec![
                (
                    "file with spaces.txt",
                    None,
                    ".",
                    "M",
                    EntryKind::Changed,
                    false
                ),
                ("new.txt", None, "A", ".", EntryKind::Changed, false),
                (
                    "dir/новый.txt",
                    Some("dir/old.txt"),
                    "R",
                    ".",
                    EntryKind::Renamed,
                    false
                ),
                ("conflict.txt", None, "U", "U", EntryKind::Unmerged, false),
                ("sub", None, ".", "M", EntryKind::Changed, true),
                (
                    "untracked/a b.txt",
                    None,
                    "?",
                    "?",
                    EntryKind::Untracked,
                    false
                ),
            ]
        );
        let (files, truncated) = parse_status(out.as_bytes(), 2);
        assert_eq!((files.len(), truncated), (2, true));
        // Ровно предел: не обрезано.
        let (files, truncated) = parse_status(out.as_bytes(), 6);
        assert_eq!((files.len(), truncated), (6, false));
    }

    #[test]
    fn status_of_real_repo() {
        let (_d, root) = tmp();
        repo_with_commit(&root);
        fs::write(root.join("a.txt"), "changed\n").unwrap();
        fs::create_dir(root.join("new dir")).unwrap();
        fs::write(root.join("new dir/n.txt"), "n\n").unwrap();
        fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        fs::create_dir(root.join("ignored")).unwrap();
        fs::write(root.join("ignored/x.txt"), "x\n").unwrap();
        git(&root, &["mv", "a.txt", "b.txt"]);
        fs::write(root.join("b.txt"), "changed again\n").unwrap();
        let st = status(&root).unwrap();
        let paths: Vec<_> = st.files.iter().map(|f| (f.path.as_str(), f.kind)).collect();
        assert_eq!(
            paths,
            vec![
                ("b.txt", EntryKind::Renamed),
                (".gitignore", EntryKind::Untracked),
                ("new dir/n.txt", EntryKind::Untracked),
            ]
        );
        assert_eq!(st.files[0].orig_path.as_deref(), Some("a.txt"));
        assert_eq!(
            (st.files[0].index.as_str(), st.files[0].worktree.as_str()),
            ("R", "M")
        );
    }

    #[test]
    fn worktree_list_marks_main_and_missing() {
        let (_d, root) = tmp();
        let main = root.join("main");
        fs::create_dir(&main).unwrap();
        repo_with_commit(&main);
        git(&main, &["worktree", "add", "-q", "-b", "wt", "../wt"]);
        git(&main, &["worktree", "add", "-q", "--detach", "../gone"]);
        git(&main, &["worktree", "lock", "--reason", "usb", "../wt"]);
        fs::remove_dir_all(root.join("gone")).unwrap();
        // Связанные worktree git перечисляет по имени служебного каталога.
        let list = worktree_list(&main).unwrap();
        let brief: Vec<_> = list
            .iter()
            .map(|w| {
                (
                    w.path.rsplit('/').next().unwrap().to_string(),
                    w.branch.clone(),
                    w.main,
                    w.exists,
                    w.detached,
                    w.locked.clone(),
                    w.prunable.is_some(),
                )
            })
            .collect();
        assert_eq!(
            brief,
            vec![
                (
                    "main".into(),
                    Some("main".into()),
                    true,
                    true,
                    false,
                    None,
                    false
                ),
                ("gone".into(), None, false, false, true, None, true),
                (
                    "wt".into(),
                    Some("wt".into()),
                    false,
                    true,
                    false,
                    Some("usb".into()),
                    false
                ),
            ]
        );
    }

    #[test]
    fn tree_dirs_skip_ignored() {
        let (_d, root) = tmp();
        repo_with_commit(&root);
        for dir in ["src/deep", "node_modules/pkg", "empty", "new"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        fs::write(root.join("src/deep/a.rs"), "").unwrap();
        fs::write(root.join("node_modules/pkg/i.js"), "").unwrap();
        fs::write(root.join("new/n.txt"), "").unwrap();
        let dirs = tree_dirs(&root).unwrap();
        let rel: Vec<_> = dirs
            .iter()
            .map(|d| d.strip_prefix(&root).unwrap().display().to_string())
            .collect();
        assert_eq!(rel, vec!["", "new", "src", "src/deep"]);
    }

    #[test]
    fn untracked_dirs_over_limit_are_not_watched() {
        let root = Path::new("/r");
        let out = b"H src/a.rs\0? new/x\0? build/a/1\0? build/b/2\0? src/n.rs\0";
        let rel = |limit| -> Vec<String> {
            collect_dirs(root, out, limit)
                .iter()
                .map(|d| d.strip_prefix(root).unwrap().display().to_string())
                .collect()
        };
        assert_eq!(
            rel(10),
            vec!["", "build", "build/a", "build/b", "new", "src"]
        );
        // Новых папок 4 (`src` отслеживается): больше предела, только отслеживаемые.
        assert_eq!(rel(3), vec!["", "src"]);
    }

    #[test]
    fn ignored_paths_are_found() {
        let (_d, root) = tmp();
        repo_with_commit(&root);
        fs::create_dir_all(root.join("cache")).unwrap();
        fs::write(root.join("cache/.gitignore"), "*\n!.gitignore\n").unwrap();
        git(&root, &["add", "cache/.gitignore"]);
        let paths = BTreeMap::from([(
            root.clone(),
            BTreeSet::from([
                root.join("cache/session-1"),
                root.join("cache/.gitignore"),
                root.join("a.txt"),
                root.clone(),
            ]),
        )]);
        assert_eq!(
            ignored_paths(&paths),
            BTreeSet::from([root.join("cache/session-1")])
        );
        // Ничего не игнорируется: код выхода 1, не ошибка.
        let none = BTreeMap::from([(root.clone(), BTreeSet::from([root.join("a.txt")]))]);
        assert!(ignored_paths(&none).is_empty());
    }

    #[test]
    fn tree_state_matches_info_and_status() {
        let (_d, root) = tmp();
        repo_with_commit(&root);
        fs::write(root.join("a.txt"), "two\n").unwrap();
        fs::write(root.join("new.txt"), "").unwrap();
        let both = tree_state(root.clone(), &root).unwrap();
        let info = info(root.clone(), &root).unwrap();
        let status = status(&root).unwrap();
        assert_eq!(
            serde_json::to_value(&both.info).unwrap(),
            serde_json::to_value(&info).unwrap()
        );
        assert_eq!(both.status.files, status.files);
        assert_eq!(both.status.files.len(), 2);
    }

    #[test]
    fn events_are_routed() {
        let repo = PathBuf::from("/r/main");
        let wt = PathBuf::from("/r/wt");
        let mut t = Targets::default();
        t.commons
            .entry("/r/main/.git".into())
            .or_default()
            .insert(repo.clone());
        for (dir, tree) in [("/r/main", &repo), ("/r/main/src", &repo), ("/r/wt", &wt)] {
            t.dirs
                .entry(dir.into())
                .or_default()
                .insert((repo.clone(), tree.clone()));
        }
        let r = |p: &str| t.route(Path::new(p));
        assert_eq!(
            r("/r/main/.git/refs/heads/x"),
            vec![(repo.clone(), ChangeKind::Refs, None)]
        );
        assert_eq!(r("/r/main/.git/objects/ab/cd"), vec![]);
        assert_eq!(
            r("/r/main/src/a.rs"),
            vec![(repo.clone(), ChangeKind::Files, Some(repo.clone()))]
        );
        assert_eq!(
            r("/r/wt/b.txt"),
            vec![(repo.clone(), ChangeKind::Files, Some(wt.clone()))]
        );
        // Папка удалена: событие о ней самой и о её родителе, один и тот же владелец.
        assert_eq!(
            r("/r/main/src"),
            vec![
                (repo.clone(), ChangeKind::Files, Some(repo.clone())),
                (repo.clone(), ChangeKind::Files, Some(repo.clone())),
            ]
        );
        // Файл .git связанного worktree и вложенные игнорируемые папки не изменения файлов.
        assert_eq!(r("/r/wt/.git"), vec![]);
        assert_eq!(r("/r/main/node_modules/x/y.js"), vec![]);
    }

    #[test]
    fn oids_are_checked() {
        for good in ["abcd", "ABCDEF0123", &"a".repeat(40), &"0".repeat(64)] {
            assert!(check_oid(good).is_ok(), "{good}");
        }
        for bad in ["", "abc", "--all", "HEAD", "main", "abcd^", &"a".repeat(65)] {
            assert_eq!(
                check_oid(bad).unwrap_err().code,
                ErrorCode::Invalid,
                "{bad}"
            );
        }
    }

    #[test]
    fn history_of_real_repo() {
        let (_d, root) = tmp();
        repo_with_commit(&root);
        git(&root, &["checkout", "-q", "-b", "feature"]);
        fs::write(root.join("f.txt"), "f\n").unwrap();
        git(&root, &["add", "f.txt"]);
        git(&root, &["commit", "-q", "-m", "Feature: add F"]);
        git(&root, &["checkout", "-q", "main"]);
        fs::write(root.join("m.txt"), "m\n").unwrap();
        git(&root, &["add", "m.txt"]);
        git(&root, &["commit", "-q", "-m", "main work"]);
        git(
            &root,
            &["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"],
        );
        git(&root, &["tag", "light"]);
        git(&root, &["tag", "-a", "v1.0", "-m", "Release one", "HEAD~1"]);
        git(&root, &["checkout", "-q", "-b", "other", "HEAD~1"]);
        fs::write(root.join("o.txt"), "o\n").unwrap();
        git(&root, &["add", "o.txt"]);
        git(&root, &["commit", "-q", "-m", "other line"]);
        git(&root, &["checkout", "-q", "main"]);

        let all = log(
            &root,
            &LogQuery {
                all: true,
                ..Default::default()
            },
        )
        .unwrap();
        let subjects: Vec<_> = all.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects.len(), 5, "{subjects:?}");
        assert!(subjects.contains(&"other line"));
        let merge = all.iter().find(|c| c.subject == "Merge feature").unwrap();
        assert_eq!(merge.parents.len(), 2);
        assert_eq!(
            (merge.author.as_str(), merge.author_email.as_str()),
            ("Test", "test@example.com")
        );
        assert!(merge.author_time > 1_600_000_000);
        // topo-порядок: дети раньше родителей.
        let pos = |s: &str| subjects.iter().position(|x| *x == s).unwrap();
        assert!(
            pos("Merge feature") < pos("main work") && pos("Merge feature") < pos("Feature: add F")
        );
        assert!(pos("main work") < pos("first") && pos("Feature: add F") < pos("first"));

        let current = log(&root, &LogQuery::default()).unwrap();
        assert_eq!(current.len(), 4);
        let page = log(
            &root,
            &LogQuery {
                all: true,
                skip: 1,
                limit: Some(2),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            page.iter().map(|c| &c.oid).collect::<Vec<_>>(),
            all[1..3].iter().map(|c| &c.oid).collect::<Vec<_>>()
        );
        let found = log(
            &root,
            &LogQuery {
                grep: Some("FEATURE".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            found.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(),
            vec!["Merge feature", "Feature: add F"]
        );
        // Регулярное выражение не интерпретируется: точка это точка.
        assert!(
            log(
                &root,
                &LogQuery {
                    grep: Some("m.in".into()),
                    ..Default::default()
                }
            )
            .unwrap()
            .is_empty()
        );
        assert_eq!(
            log(
                &root,
                &LogQuery {
                    author: Some("example.com".into()),
                    ..Default::default()
                }
            )
            .unwrap()
            .len(),
            4
        );
        // Значение поиска не становится опцией git.
        assert!(
            log(
                &root,
                &LogQuery {
                    grep: Some("--all".into()),
                    ..Default::default()
                }
            )
            .unwrap()
            .is_empty()
        );
        assert_eq!(
            log(
                &root,
                &LogQuery {
                    include: vec!["--all".into()],
                    ..Default::default()
                }
            )
            .unwrap_err()
            .code,
            ErrorCode::Invalid
        );
        // HEAD другого worktree добавляется к истории текущей ветки.
        let other = all.iter().find(|c| c.subject == "other line").unwrap();
        let with = log(
            &root,
            &LogQuery {
                include: vec![other.oid.clone()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(with.len(), 5);

        let out = run(
            &root,
            &[
                "for-each-ref",
                REFS_FORMAT,
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
        )
        .unwrap();
        let refs = parse_refs(&out);
        let brief: Vec<_> = refs
            .iter()
            .map(|r| (r.short.as_str(), r.kind, r.annotated, r.message.as_deref()))
            .collect();
        assert_eq!(
            brief,
            vec![
                ("feature", RefKind::Branch, false, None),
                ("main", RefKind::Branch, false, None),
                ("other", RefKind::Branch, false, None),
                ("light", RefKind::Tag, false, None),
                ("v1.0", RefKind::Tag, true, Some("Release one")),
            ]
        );
        let v1 = refs.iter().find(|r| r.short == "v1.0").unwrap();
        assert_eq!(
            v1.oid,
            all.iter().find(|c| c.subject == "main work").unwrap().oid,
            "annotated tag points to its commit"
        );

        let d = commit_details(&root, &merge.oid[..10]).unwrap();
        assert_eq!(d.oid, merge.oid);
        assert_eq!(d.message, "Merge feature");
        assert_eq!(
            d.files,
            vec![CommitFile {
                status: "A".into(),
                path: "f.txt".into(),
                orig_path: None
            }]
        );
        let first = all.iter().find(|c| c.subject == "first").unwrap();
        assert_eq!(
            commit_details(&root, &first.oid).unwrap().files.len(),
            1,
            "root commit lists its files"
        );
        assert_eq!(
            commit_details(&root, "--all").unwrap_err().code,
            ErrorCode::Invalid
        );

        let empty = root.join("empty");
        fs::create_dir(&empty).unwrap();
        git(&empty, &["init", "-q", "-b", "main"]);
        assert!(
            log(
                &empty,
                &LogQuery {
                    all: true,
                    ..Default::default()
                }
            )
            .unwrap()
            .is_empty()
        );
    }

    #[test]
    fn name_status_is_parsed() {
        let out = b"M\0a.txt\0R087\0old name.txt\0new name.txt\0D\0gone.txt\0";
        assert_eq!(
            parse_name_status(out),
            vec![
                CommitFile {
                    status: "M".into(),
                    path: "a.txt".into(),
                    orig_path: None
                },
                CommitFile {
                    status: "R".into(),
                    path: "new name.txt".into(),
                    orig_path: Some("old name.txt".into())
                },
                CommitFile {
                    status: "D".into(),
                    path: "gone.txt".into(),
                    orig_path: None
                },
            ]
        );
    }

    #[test]
    fn changes_are_classified() {
        let c = |p: &str| classify(Path::new(p));
        assert_eq!(c("HEAD"), Some(ChangeKind::Refs));
        assert_eq!(c("packed-refs"), Some(ChangeKind::Refs));
        assert_eq!(c("refs/heads/feature/x"), Some(ChangeKind::Refs));
        assert_eq!(c("refs/tags/v1"), Some(ChangeKind::Refs));
        assert_eq!(c("index"), Some(ChangeKind::Index));
        assert_eq!(c("MERGE_HEAD"), Some(ChangeKind::State));
        assert_eq!(c("rebase-merge/done"), Some(ChangeKind::State));
        assert_eq!(c("worktrees"), Some(ChangeKind::Worktrees));
        assert_eq!(c("worktrees/wt"), Some(ChangeKind::Worktrees));
        assert_eq!(c("worktrees/wt/HEAD"), Some(ChangeKind::Refs));
        assert_eq!(c("worktrees/wt/index"), Some(ChangeKind::Index));
        assert_eq!(c("worktrees/wt/MERGE_HEAD"), Some(ChangeKind::State));
        assert_eq!(c("index.lock"), None);
        assert_eq!(c("refs/heads/main.lock"), None);
        assert_eq!(c("objects/ab/cdef"), None);
        assert_eq!(c("logs/HEAD"), None);
        assert_eq!(c("config"), None);
    }

    #[test]
    fn repo_root_is_main_worktree() {
        let (_d, root) = tmp();
        let main = root.join("main");
        fs::create_dir(&main).unwrap();
        repo_with_commit(&main);
        fs::create_dir(main.join("sub")).unwrap();
        git(&main, &["worktree", "add", "-q", "-b", "wt", "../wt"]);

        assert_eq!(repo_root(&main).unwrap(), main);
        assert_eq!(repo_root(&main.join("sub")).unwrap(), main);
        assert_eq!(repo_root(&root.join("wt")).unwrap(), main);

        let plain = root.join("plain");
        fs::create_dir(&plain).unwrap();
        assert_eq!(repo_root(&plain).unwrap_err().code, ErrorCode::NotRepo);

        let bare = root.join("bare.git");
        git(&root, &["init", "-q", "--bare", "bare.git"]);
        assert_eq!(repo_root(&bare).unwrap_err().code, ErrorCode::NotRepo);
    }

    #[test]
    fn only_added_repos_and_their_worktrees_are_allowed() {
        let (_d, root) = tmp();
        let main = root.join("main");
        let other = root.join("other");
        for dir in [&main, &other] {
            fs::create_dir(dir).unwrap();
            repo_with_commit(dir);
        }
        fs::create_dir(main.join("sub")).unwrap();
        git(&main, &["worktree", "add", "-q", "-b", "wt", "../wt"]);
        let repos = vec![main.clone()];

        assert_eq!(authorize(&repos, &main).unwrap(), main);
        assert_eq!(authorize(&repos, &root.join("wt")).unwrap(), main);
        for denied in [other.clone(), main.join("sub"), root.join("missing")] {
            assert_eq!(
                authorize(&repos, &denied).unwrap_err().code,
                ErrorCode::Denied,
                "{}",
                denied.display()
            );
        }
        assert_eq!(
            authorize(&repos, Path::new("main")).unwrap_err().code,
            ErrorCode::Invalid
        );

        // Symlink на worktree приводится к настоящему пути.
        std::os::unix::fs::symlink(root.join("wt"), root.join("link")).unwrap();
        assert_eq!(authorize(&repos, &root.join("link")).unwrap(), main);
    }

    #[test]
    fn info_reports_branch_upstream_and_operation() {
        let (_d, root) = tmp();
        let remote = root.join("remote.git");
        git(&root, &["init", "-q", "--bare", "-b", "main", "remote.git"]);
        let main = root.join("main");
        fs::create_dir(&main).unwrap();
        repo_with_commit(&main);
        git(
            &main,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&main, &["push", "-q", "-u", "origin", "main"]);
        fs::write(main.join("a.txt"), "two\n").unwrap();
        git(&main, &["commit", "-q", "-am", "second"]);

        let i = info(main.clone(), &main).unwrap();
        assert_eq!(i.head.branch.as_deref(), Some("main"));
        assert_eq!(i.head.oid.as_deref().map(str::len), Some(40));
        let up = i.upstream.unwrap();
        assert_eq!(
            (up.name.as_str(), up.ahead, up.behind, up.gone),
            ("origin/main", 1, 0, false)
        );
        assert_eq!(i.operation, None);

        // Конфликт слияния в связанном worktree.
        git(
            &main,
            &["worktree", "add", "-q", "-b", "side", "../wt", "HEAD~1"],
        );
        let wt = root.join("wt");
        fs::write(wt.join("a.txt"), "side\n").unwrap();
        git(&wt, &["commit", "-q", "-am", "side"]);
        let merge = Command::new("git")
            .current_dir(&wt)
            .args(["merge", "-q", "main"])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .unwrap();
        assert!(!merge.status.success(), "merge must conflict");
        let i = info(main.clone(), &wt).unwrap();
        assert_eq!(i.head.branch.as_deref(), Some("side"));
        assert_eq!(i.upstream, None);
        assert_eq!(i.operation, Some(Operation::Merge));
        assert_eq!(info(main.clone(), &main).unwrap().operation, None);

        // Detached HEAD и ветка без коммитов.
        git(&main, &["checkout", "-q", "--detach"]);
        assert_eq!(info(main.clone(), &main).unwrap().head.branch, None);
        let empty = root.join("empty");
        fs::create_dir(&empty).unwrap();
        git(&empty, &["init", "-q", "-b", "main"]);
        let i = info(empty.clone(), &empty).unwrap();
        assert_eq!((i.head.oid, i.head.branch.as_deref()), (None, Some("main")));
    }

    #[test]
    fn git_errors_are_classified() {
        let (_d, root) = tmp();
        let e = run(&root, &["status"]).unwrap_err();
        assert_eq!(e.code, ErrorCode::NotRepo);
        assert!(!e.stderr.is_empty());
    }

    fn q(kind: DiffKind, file: &str) -> DiffQuery {
        DiffQuery {
            kind,
            file: file.into(),
            orig_path: None,
            oid: None,
            context: None,
            ignore_whitespace: false,
        }
    }

    #[test]
    fn rel_paths_stay_inside_the_worktree() {
        for ok in ["a.txt", "dir/b c.md", "пример/файл.rs"] {
            assert!(check_rel_path(ok).is_ok(), "{ok}");
        }
        for bad in ["", "/etc/passwd", "../x", "a/../../x", "./a", "a\0b"] {
            assert!(check_rel_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cut_diff_keeps_whole_lines() {
        assert_eq!(
            cut_diff(b"ab\ncd\n".to_vec(), 10),
            (b"ab\ncd\n".to_vec(), false)
        );
        assert_eq!(
            cut_diff(b"ab\ncd\nef\n".to_vec(), 7),
            (b"ab\ncd\n".to_vec(), true)
        );
    }

    #[test]
    fn diff_worktree_staged_untracked_and_commits() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        // Первый коммит: против пустого дерева.
        let first = git(&dir, &["rev-parse", "HEAD"]);
        let mut c = q(DiffKind::Commit, "a.txt");
        c.oid = Some(first.clone());
        let t = diff(&dir, &c).unwrap().text;
        assert!(t.contains("new file mode") && t.contains("+one"), "{t}");

        fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        let t = diff(&dir, &q(DiffKind::Worktree, "a.txt")).unwrap();
        assert!(
            t.text.contains("--- a/a.txt") && t.text.contains("+two") && !t.truncated,
            "{}",
            t.text
        );
        assert!(
            diff(&dir, &q(DiffKind::Staged, "a.txt"))
                .unwrap()
                .text
                .is_empty()
        );

        git(&dir, &["add", "a.txt"]);
        assert!(
            diff(&dir, &q(DiffKind::Staged, "a.txt"))
                .unwrap()
                .text
                .contains("+two")
        );
        git(&dir, &["commit", "-q", "-m", "second"]);
        let mut c = q(DiffKind::Commit, "a.txt");
        c.oid = Some(git(&dir, &["rev-parse", "HEAD"]));
        let t = diff(&dir, &c).unwrap().text;
        assert!(t.contains(" one\n+two"), "{t}");

        // Новый файл: `--no-index` выходит с кодом 1, это не ошибка.
        fs::write(dir.join("new file.txt"), "hello\n").unwrap();
        let t = diff(&dir, &q(DiffKind::Untracked, "new file.txt"))
            .unwrap()
            .text;
        assert!(t.contains("+hello"), "{t}");

        // Только пробелы: с `ignore_whitespace` изменений нет.
        fs::write(dir.join("a.txt"), "one  \ntwo\n").unwrap();
        let mut w = q(DiffKind::Worktree, "a.txt");
        assert!(!diff(&dir, &w).unwrap().text.is_empty());
        w.ignore_whitespace = true;
        assert!(diff(&dir, &w).unwrap().text.is_empty());

        // Переименование в индексе: одним файлом.
        git(&dir, &["checkout", "-q", "--", "a.txt"]);
        git(&dir, &["mv", "a.txt", "b.txt"]);
        let mut r = q(DiffKind::Staged, "b.txt");
        r.orig_path = Some("a.txt".into());
        let t = diff(&dir, &r).unwrap().text;
        assert!(
            t.contains("rename from a.txt") && t.contains("rename to b.txt"),
            "{t}"
        );
    }

    #[test]
    fn diff_rejects_paths_outside_and_options() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        for file in ["../secret", "/etc/passwd"] {
            let e = diff(&dir, &q(DiffKind::Untracked, file)).unwrap_err();
            assert_eq!(e.code, ErrorCode::Invalid);
        }
        let mut c = q(DiffKind::Commit, "a.txt");
        c.oid = Some("--output=/tmp/x".into());
        assert_eq!(diff(&dir, &c).unwrap_err().code, ErrorCode::Invalid);
        // Магия pathspec не работает: `:(top)*` это обычное (несуществующее) имя.
        fs::write(dir.join("a.txt"), "changed\n").unwrap();
        assert!(
            diff(&dir, &q(DiffKind::Worktree, ":(glob)*"))
                .unwrap()
                .text
                .is_empty()
        );
    }

    #[test]
    fn log_only_selected_branches() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        git(&dir, &["switch", "-q", "-c", "side"]);
        fs::write(dir.join("s.txt"), "s\n").unwrap();
        git(&dir, &["add", "s.txt"]);
        git(&dir, &["commit", "-q", "-m", "side work"]);
        git(&dir, &["switch", "-q", "main"]);
        let q = |refs: &[&str]| LogQuery {
            refs: refs.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        };
        let subjects = |c: Vec<Commit>| c.into_iter().map(|c| c.subject).collect::<Vec<_>>();
        assert_eq!(subjects(log(&dir, &q(&[])).unwrap()), vec!["first"]);
        assert_eq!(
            subjects(log(&dir, &q(&["refs/heads/side"])).unwrap()),
            vec!["side work", "first"]
        );
        for bad in [
            "side",
            "refs/tags/x",
            "refs/heads/--all",
            "refs/heads/a..b",
            "refs/heads/x@{1}",
            "HEAD",
        ] {
            assert_eq!(
                log(&dir, &q(&[bad])).unwrap_err().code,
                ErrorCode::Invalid,
                "{bad}"
            );
        }
    }

    #[test]
    fn search_everywhere_message_author_hash() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        let first = git(&dir, &["rev-parse", "HEAD"]);
        fs::write(dir.join("b.txt"), "b\n").unwrap();
        git(&dir, &["add", "b.txt"]);
        // Автор «Alice»: совпадение по автору, «test» в сообщении другого коммита: по сообщению.
        let out = Command::new("git")
            .current_dir(&dir)
            .args([
                "commit",
                "-q",
                "-m",
                "about tests",
                "--author=Alice <alice@example.com>",
            ])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_COMMITTER_NAME", "C")
            .env("GIT_COMMITTER_EMAIL", "c@example.com")
            .output()
            .unwrap();
        assert!(out.status.success());
        let q = |text: &str| LogQuery {
            text: Some(text.into()),
            ..Default::default()
        };
        let subjects = |c: Vec<Commit>| c.into_iter().map(|c| c.subject).collect::<Vec<_>>();
        assert_eq!(
            subjects(log(&dir, &q("alice")).unwrap()),
            vec!["about tests"]
        );
        // «test» в сообщении одного и в почте автора (test@example.com) другого: оба, без повторов.
        assert_eq!(
            subjects(log(&dir, &q("TEST")).unwrap()),
            vec!["about tests", "first"]
        );
        // Начало хеша: совпадение первым.
        let found = log(&dir, &q(&first[..8])).unwrap();
        assert_eq!(found.first().map(|c| c.oid.clone()), Some(first.clone()));
        assert!(log(&dir, &q("nothing-like-this")).unwrap().is_empty());
    }
}
