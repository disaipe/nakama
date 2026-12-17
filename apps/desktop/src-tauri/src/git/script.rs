//! Worktree командой проекта: у некоторых проектов свой способ создать рабочий каталог
//! (`bin/wt new <имя>`: каталог в `.worktrees/`, своя база, зависимости, адрес), и обычный
//! `git worktree add` там не годится. Это единственное место, где argv приходит от
//! плагина, поэтому запуск только после одобрения пользователя: ядро показывает команду и
//! репозиторий, согласие запоминается отпечатком (репозиторий + шаблон команды) в
//! `<app_data_dir>/git-scripts.json`. Изменилась команда: снова спросить.
//!
//! В шаблоне аргументов подставляются `{name}` (имя нового worktree) и `{base}` (хеш
//! коммита, от которого он начинается). Программа с `/` в имени ищется от корня
//! репозитория (`bin/wt`), без `/`: в `PATH`. Команда печатает путь нового worktree
//! последней непустой строкой stdout; ядро проверяет, что это worktree этого репозитория.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::{
    ErrorCode, GitError, GitState, Result, blocking, canonical, check_oid, read_in_thread,
    sync_watches, worktrees,
};
use crate::files::write_atomic;

/// Создание worktree с базой и зависимостями идёт минуты (`bin/wt new`: около полутора).
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_ARGS: usize = 64;
const MAX_ARG: usize = 1000;
/// Сколько stderr команды отдавать плагину при ошибке (конец вывода).
const MAX_STDERR: usize = 8000;

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Script {
    /// Шаблон: программа и аргументы с `{name}` и `{base}`.
    argv: Vec<String>,
    name: String,
    base: String,
}

/// Одобренные команды: отпечатки (репозиторий + шаблон).
pub(super) struct Approved {
    file: PathBuf,
    set: Mutex<BTreeSet<String>>,
}

impl Approved {
    pub(super) fn load(file: PathBuf) -> Self {
        let set = fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self {
            file,
            set: Mutex::new(set),
        }
    }

    fn has(&self, fp: &str) -> bool {
        self.set.lock().unwrap().contains(fp)
    }

    fn insert(&self, fp: String) -> Result<()> {
        let mut set = self.set.lock().unwrap();
        set.insert(fp);
        let text = serde_json::to_string_pretty(&*set).expect("scripts serialize");
        write_atomic(&self.file, text.as_bytes())
            .map_err(|e| GitError::new(ErrorCode::Io, format!("save approvals: {e:?}")))
    }
}

/// Отпечаток одобрения: репозиторий и шаблон команды (не подставленные значения).
fn fingerprint(repo: &Path, argv: &[String]) -> String {
    let data = serde_json::json!([repo, argv]);
    sync_proto::content_hash(data.to_string().as_bytes())
}

fn invalid(message: impl Into<String>) -> GitError {
    GitError::new(ErrorCode::Invalid, message)
}

fn check_template(argv: &[String]) -> Result<()> {
    let Some(program) = argv.first() else {
        return Err(invalid("empty worktree command"));
    };
    if argv.len() > MAX_ARGS
        || argv
            .iter()
            .any(|a| a.len() > MAX_ARG || a.contains('\0') || a.contains('\n'))
    {
        return Err(invalid("invalid worktree command"));
    }
    if program.trim().is_empty() || program.starts_with('-') || program.contains(['{', '}']) {
        return Err(invalid(format!("invalid program: {program:?}")));
    }
    Ok(())
}

/// Имя worktree для подстановки: латиница, цифры, `.`, `_`, `-`, не с `-` и `.`.
fn check_script_name(name: &str) -> Result<()> {
    let ok = !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['-', '.'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if ok {
        Ok(())
    } else {
        Err(invalid(format!("invalid worktree name: {name:?}")))
    }
}

/// Программа для запуска: с `/` от корня репозитория (или абсолютная), иначе имя из `PATH`.
fn program_path(repo: &Path, program: &str) -> PathBuf {
    let p = Path::new(program);
    if p.is_absolute() || !program.contains('/') {
        p.to_path_buf()
    } else {
        repo.join(p)
    }
}

/// argv после подстановки `{name}` и `{base}`.
pub(super) fn command(repo: &Path, s: &Script) -> Result<(PathBuf, Vec<String>)> {
    check_template(&s.argv)?;
    check_script_name(&s.name)?;
    check_oid(&s.base)?;
    let args = s.argv[1..]
        .iter()
        .map(|a| a.replace("{name}", &s.name).replace("{base}", &s.base))
        .collect();
    Ok((program_path(repo, &s.argv[0]), args))
}

/// Путь из вывода команды: последняя непустая строка stdout (относительный: от репозитория).
fn path_from_stdout(repo: &Path, stdout: &[u8]) -> Result<PathBuf> {
    let text = String::from_utf8_lossy(stdout);
    let Some(last) = text.lines().map(str::trim).rfind(|l| !l.is_empty()) else {
        return Err(GitError::new(
            ErrorCode::Failed,
            "the worktree command printed no path",
        ));
    };
    let p = Path::new(last);
    Ok(if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo.join(p)
    })
}

/// Последние `MAX_STDERR` байт вывода (по границе символа).
fn tail(text: &str) -> String {
    if text.len() <= MAX_STDERR {
        return text.to_string();
    }
    let mut start = text.len() - MAX_STDERR;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// Запустить команду в корне репозитория; stdout целиком. Ошибка: код не 0 или таймаут.
fn run(repo: &Path, program: &Path, args: &[String], timeout: Duration) -> Result<Vec<u8>> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(repo)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Настройка отрисовки окна приложения (`main.rs`) команде не нужна.
        .env_remove("WEBKIT_DISABLE_COMPOSITING_MODE");
    // Своя группа процессов: при таймауте останавливаются и дочерние (docker, composer).
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let shown = program.display().to_string();
    let mut child = cmd.spawn().map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::NotFound
        } else {
            ErrorCode::Io
        };
        GitError::new(code, format!("{shown}: {e}"))
    })?;
    let stdout = child.stdout.take().map(read_in_thread);
    let stderr = child.stderr.take().map(read_in_thread);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= timeout => {
                #[cfg(unix)]
                if let Ok(pid) = i32::try_from(child.id()) {
                    // SAFETY: kill(2) с отрицательным pid: сигнал группе, созданной для команды.
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                }
                let _ = child.kill();
                let _ = child.wait();
                log::warn!("worktree command {shown}: timeout");
                return Err(GitError::new(
                    ErrorCode::Timeout,
                    format!("{shown} did not finish in {}s", timeout.as_secs()),
                ));
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(GitError::new(ErrorCode::Io, format!("wait {shown}: {e}"))),
        }
    };
    let out = stdout.and_then(|t| t.join().ok()).unwrap_or_default();
    let err = stderr.and_then(|t| t.join().ok()).unwrap_or_default();
    let err = String::from_utf8_lossy(&err);
    let ms = started.elapsed().as_millis();
    if status.success() {
        log::info!("worktree command {shown}: done, {ms} ms");
        return Ok(out);
    }
    let code = status
        .code()
        .map_or_else(|| "signal".to_string(), |c| c.to_string());
    let last = err
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("");
    log::warn!("worktree command {shown}: exit {code}, {ms} ms: {last}");
    Err(GitError {
        code: ErrorCode::Failed,
        message: format!("{shown}: exit {code}: {last}"),
        stderr: tail(&err),
    })
}

/// Создать worktree командой и вернуть его путь (проверенный: связанный worktree `repo`).
pub(super) fn add(repo: &Path, s: &Script, timeout: Duration) -> Result<String> {
    let (program, args) = command(repo, s)?;
    let out = run(repo, &program, &args, timeout)?;
    let printed = path_from_stdout(repo, &out)?;
    let real = canonical(&printed).map_err(|_| {
        GitError::new(
            ErrorCode::Failed,
            format!(
                "the worktree command printed a missing path: {}",
                printed.display()
            ),
        )
    })?;
    let list = worktrees(repo)?;
    match list.iter().position(|w| w.path == real) {
        Some(i) if i > 0 => Ok(real.display().to_string()),
        _ => Err(GitError::new(
            ErrorCode::Failed,
            format!(
                "the worktree command printed a path that is not a worktree of this repository: {}",
                real.display()
            ),
        )),
    }
}

// ---------- команды ----------

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScriptInfo {
    /// Что запустится (программа уже с путём от репозитория), для диалога одобрения.
    program: String,
    args: Vec<String>,
    fingerprint: String,
    approved: bool,
}

fn state_scope(app: &AppHandle, plugin: &str, repo: &str) -> Result<PathBuf> {
    app.state::<GitState>().authorize(plugin, repo)
}

/// Команда для диалога одобрения: шаблон как есть (без подстановок) и его отпечаток.
#[tauri::command]
pub async fn git_worktree_script_info(
    app: AppHandle,
    plugin: String,
    repo: String,
    argv: Vec<String>,
) -> Result<ScriptInfo> {
    blocking(move || {
        let main = state_scope(&app, &plugin, &repo)?;
        check_template(&argv)?;
        let fp = fingerprint(&main, &argv);
        let approved = app.state::<GitState>().scripts.has(&fp);
        Ok(ScriptInfo {
            program: program_path(&main, &argv[0]).display().to_string(),
            args: argv[1..].to_vec(),
            fingerprint: fp,
            approved,
        })
    })
    .await
}

/// Одобрить именно ту команду, которую видел пользователь (`fingerprint` из `info`).
#[tauri::command]
pub async fn git_worktree_script_approve(
    app: AppHandle,
    plugin: String,
    repo: String,
    argv: Vec<String>,
    fingerprint: String,
) -> Result<()> {
    blocking(move || {
        let main = state_scope(&app, &plugin, &repo)?;
        check_template(&argv)?;
        if self::fingerprint(&main, &argv) != fingerprint {
            return Err(GitError::new(
                ErrorCode::NotApproved,
                "the command changed since it was shown",
            ));
        }
        app.state::<GitState>().scripts.insert(fingerprint)
    })
    .await
}

/// Новый worktree командой проекта; не одобрена: `not_approved` (окно спросит пользователя).
#[tauri::command]
pub async fn git_worktree_script_run(
    app: AppHandle,
    plugin: String,
    repo: String,
    script: Script,
) -> Result<String> {
    blocking(move || {
        let main = state_scope(&app, &plugin, &repo)?;
        check_template(&script.argv)?;
        if !app
            .state::<GitState>()
            .scripts
            .has(&fingerprint(&main, &script.argv))
        {
            return Err(GitError::new(
                ErrorCode::NotApproved,
                "the worktree command is not approved",
            ));
        }
        let path = add(&main, &script, SCRIPT_TIMEOUT)?;
        sync_watches(&app);
        Ok(path)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn s(argv: &[&str], name: &str, base: &str) -> Script {
        Script {
            argv: argv.iter().map(|a| a.to_string()).collect(),
            name: name.into(),
            base: base.into(),
        }
    }

    fn setup() -> (tempfile::TempDir, PathBuf, String) {
        let (d, root) = tmp();
        let dir = root.join("proj");
        fs::create_dir(&dir).unwrap();
        repo_with_commit(&dir);
        let dir = dir.canonicalize().unwrap();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        (d, dir, head)
    }

    /// Скрипт проекта, как `bin/wt new`: worktree в `.worktrees/<имя>`, путь последней строкой.
    fn write_script(dir: &Path, body: &str) {
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let f = bin.join("wt");
        fs::write(&f, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&f, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn substitutes_name_and_base_and_resolves_program() {
        let (_d, dir, head) = setup();
        let (program, args) = command(
            &dir,
            &s(
                &["bin/wt", "new", "{name}", "--base", "{base}"],
                "goal-T1",
                &head,
            ),
        )
        .unwrap();
        assert_eq!(program, dir.join("bin/wt"));
        assert_eq!(args, ["new", "goal-T1", "--base", head.as_str()]);
        assert_eq!(
            command(&dir, &s(&["wt"], "x", &head)).unwrap().0,
            PathBuf::from("wt")
        );
        // Имя и коммит не превращаются в опции или пути.
        for (argv, name, base) in [
            (vec![], "x", head.as_str()),
            (vec!["bin/wt", "{name}"], "-rf", head.as_str()),
            (vec!["bin/wt", "{name}"], "../x", head.as_str()),
            (vec!["bin/wt", "{name}"], "a b", head.as_str()),
            (vec!["bin/wt", "{base}"], "x", "--all"),
            (vec!["-x"], "x", head.as_str()),
            (vec!["{name}"], "x", head.as_str()),
        ] {
            assert!(
                command(&dir, &s(&argv, name, base)).is_err(),
                "{argv:?} {name} {base}"
            );
        }
    }

    #[test]
    fn approval_is_bound_to_repo_and_template() {
        let a = fingerprint(Path::new("/r"), &["bin/wt".into(), "new".into()]);
        assert_ne!(
            a,
            fingerprint(Path::new("/r2"), &["bin/wt".into(), "new".into()])
        );
        assert_ne!(
            a,
            fingerprint(Path::new("/r"), &["bin/wt".into(), "rm".into()])
        );
        let (d, _) = tmp();
        let file = d.path().join("git-scripts.json");
        let ok = Approved::load(file.clone());
        assert!(!ok.has(&a));
        ok.insert(a.clone()).unwrap();
        assert!(Approved::load(file).has(&a));
    }

    #[test]
    fn creates_worktree_and_checks_the_printed_path() {
        let (_d, dir, head) = setup();
        write_script(
            &dir,
            r#"echo "creating $2" >&2
git worktree add -q -b "$2" ".worktrees/$2" "$4" >&2
echo "$PWD/.worktrees/$2""#,
        );
        let argv = ["bin/wt", "new", "{name}", "--base", "{base}"];
        let p = add(&dir, &s(&argv, "goal-T1", &head), SCRIPT_TIMEOUT).unwrap();
        assert_eq!(PathBuf::from(&p), dir.join(".worktrees/goal-T1"));
        assert_eq!(git(Path::new(&p), &["branch", "--show-current"]), "goal-T1");

        // Не worktree этого репозитория (просто каталог) и основной каталог: ошибка.
        write_script(&dir, "mkdir -p elsewhere; echo elsewhere");
        let e = add(&dir, &s(&["bin/wt"], "x", &head), SCRIPT_TIMEOUT).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed, "{}", e.message);
        write_script(&dir, "pwd");
        let e = add(&dir, &s(&["bin/wt"], "x", &head), SCRIPT_TIMEOUT).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed, "{}", e.message);

        // Ненулевой код: stderr в ошибке.
        write_script(&dir, "echo 'bin/wt: база уже есть' >&2; exit 3");
        let e = add(&dir, &s(&["bin/wt"], "x", &head), SCRIPT_TIMEOUT).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed);
        assert!(e.message.contains("exit 3"), "{}", e.message);
        assert!(e.stderr.contains("база уже есть"), "{}", e.stderr);

        // Таймаут останавливает команду.
        write_script(&dir, "sleep 30");
        let e = add(
            &dir,
            &s(&["bin/wt"], "x", &head),
            Duration::from_millis(200),
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Timeout);

        // Нет программы.
        let e = add(&dir, &s(&["bin/none"], "x", &head), SCRIPT_TIMEOUT).unwrap_err();
        assert_eq!(e.code, ErrorCode::NotFound);
    }
}
