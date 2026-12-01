//! Изменяющие операции: подготовка файлов, отмена изменений, коммит, fetch/pull/push.
//!
//! Как и чтение, argv собирается здесь; от плагина только данные. Пути передаются
//! git через stdin (`--pathspec-from-file=- --pathspec-file-nul`): без предела длины
//! командной строки и без риска, что путь станет опцией. Сообщение коммита тоже
//! через stdin (`-F -`), в журнал не попадает.
//!
//! Сетевые операции идут по одной на репозиторий, сообщают прогресс событием
//! `git://progress` и отменяются по `git_cancel`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use super::{
    ErrorCode, Exec, GitError, GitState, Result, blocking, check_rel_path, ensure_git, exec, run,
};

/// Событие прогресса сетевой операции.
pub const PROGRESS_EVENT: &str = "git://progress";
/// Коммит с хуками и сетевые операции могут идти долго; отменить можно раньше.
pub(super) const LONG_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Столько путей за один вызов, с запасом для «подготовить всё».
const MAX_PATHS: usize = 100_000;

// ---------- пути ----------

fn check_paths(paths: &[String]) -> Result<()> {
    if paths.is_empty() || paths.len() > MAX_PATHS {
        return Err(GitError::new(
            ErrorCode::Invalid,
            format!("expected 1..{MAX_PATHS} paths, got {}", paths.len()),
        ));
    }
    paths.iter().try_for_each(|p| check_rel_path(p))
}

/// Пути для `--pathspec-from-file=- --pathspec-file-nul`.
fn nul_list(paths: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    for p in paths {
        out.extend_from_slice(p.as_bytes());
        out.push(0);
    }
    out
}

fn run_with_paths(path: &Path, args: &[&str], paths: &[String]) -> Result<()> {
    check_paths(paths)?;
    ensure_git()?;
    let input = nul_list(paths);
    let mut argv = args.to_vec();
    argv.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    exec(
        Some(path),
        &argv,
        Exec {
            input: Some(&input),
            ..Exec::default()
        },
    )?;
    Ok(())
}

fn head_exists(path: &Path) -> bool {
    run(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok()
}

/// Подготовить к коммиту (включая удаления и новые файлы).
pub(super) fn stage(path: &Path, paths: &[String]) -> Result<()> {
    run_with_paths(path, &["add", "--all"], paths)
}

/// Убрать из подготовленного; файлы в рабочем каталоге не меняются.
pub(super) fn unstage(path: &Path, paths: &[String]) -> Result<()> {
    if head_exists(path) {
        run_with_paths(path, &["restore", "--staged"], paths)
    } else {
        // Коммитов ещё нет: восстанавливать не из чего, просто убираем из индекса.
        run_with_paths(path, &["rm", "--cached", "-r", "--quiet"], paths)
    }
}

/// Отменить не подготовленные изменения: отслеживаемые файлы к версии из индекса,
/// новые (неотслеживаемые) в корзину. Игнорируемые и подготовленные не трогаются.
pub(super) fn discard(path: &Path, paths: &[String]) -> Result<()> {
    discard_with(path, paths, |p| trash::delete(p).map_err(|e| e.to_string()))
}

/// `discard` с заменяемой корзиной: тесты не трогают корзину пользователя.
fn discard_with(
    path: &Path,
    paths: &[String],
    to_trash: impl Fn(&Path) -> std::result::Result<(), String>,
) -> Result<()> {
    check_paths(paths)?;
    ensure_git()?;
    // Какие из путей git считает новыми: только их можно отправить в корзину.
    // (`ls-files` не читает пути из stdin: берём весь список и пересекаем.)
    let out = run(path, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    let all: std::collections::HashSet<String> = out
        .split(|&b| b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    let untracked: Vec<String> = paths.iter().filter(|p| all.contains(*p)).cloned().collect();
    let tracked: Vec<String> = paths
        .iter()
        .filter(|p| !untracked.contains(p))
        .cloned()
        .collect();
    if !tracked.is_empty() {
        // `--ignore-unmatch` нет у restore: пути без изменений git просто пропустит.
        run_with_paths(path, &["restore", "--worktree"], &tracked)?;
    }
    for rel in &untracked {
        let target = path.join(rel);
        // Путь от git, но проверяем ещё раз: корзина только внутри рабочего каталога.
        let parent = target
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .ok_or_else(|| GitError::new(ErrorCode::Io, format!("no parent: {rel}")))?;
        let root = path
            .canonicalize()
            .map_err(|e| GitError::new(ErrorCode::Io, format!("{}: {e}", path.display())))?;
        if !parent.starts_with(&root) {
            return Err(GitError::new(
                ErrorCode::Invalid,
                format!("outside the worktree: {rel}"),
            ));
        }
        to_trash(&target)
            .map_err(|e| GitError::new(ErrorCode::Io, format!("move {rel} to trash: {e}")))?;
    }
    Ok(())
}

// ---------- коммит ----------

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommitOptions {
    message: String,
    #[serde(default)]
    amend: bool,
    #[serde(default)]
    signoff: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    oid: String,
    /// Вывод git и хуков (stdout и stderr).
    output: String,
}

pub(super) fn create_commit(
    path: &Path,
    o: &CommitOptions,
    cancel: Option<&AtomicBool>,
) -> Result<CommitResult> {
    if o.message.trim().is_empty() {
        return Err(GitError::new(ErrorCode::Invalid, "empty commit message"));
    }
    ensure_git()?;
    let mut args = vec!["commit", "--file=-", "--cleanup=strip"];
    if o.amend {
        args.push("--amend");
    }
    if o.signoff {
        args.push("--signoff");
    }
    let out = exec(
        Some(path),
        &args,
        Exec {
            timeout: LONG_TIMEOUT,
            input: Some(o.message.as_bytes()),
            cancel,
            ..Exec::default()
        },
    )?;
    let oid = String::from_utf8_lossy(&run(path, &["rev-parse", "HEAD"])?)
        .trim()
        .to_string();
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let output = [stdout, out.stderr]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(CommitResult { oid, output })
}

// ---------- сеть ----------

/// Имя ветки или удалённого репозитория от плагина: не опция и без спецсимволов refspec.
pub(super) fn check_name(name: &str) -> Result<()> {
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.contains("..")
        || name.ends_with(".lock")
        || name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c));
    if bad {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("invalid name: {name:?}"),
        ))
    } else {
        Ok(())
    }
}

/// Удалённые репозитории (`git remote`).
pub(super) fn remote_names(path: &Path) -> Result<Vec<String>> {
    Ok(String::from_utf8_lossy(&run(path, &["remote"])?)
        .lines()
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .collect())
}

pub(super) fn check_remote(path: &Path, remote: &str) -> Result<()> {
    check_name(remote)?;
    if remote_names(path)?.iter().any(|r| r == remote) {
        Ok(())
    } else {
        Err(GitError::new(
            ErrorCode::Invalid,
            format!("no such remote: {remote}"),
        ))
    }
}

/// ssh без вопросов (решение 3): ключ из ssh-agent; не настроен свой ssh: `BatchMode`.
fn network_env(path: &Path) -> Vec<(&'static str, String)> {
    let custom = std::env::var_os("GIT_SSH_COMMAND").is_some()
        || std::env::var_os("GIT_SSH").is_some()
        || run(path, &["config", "--get", "core.sshCommand"]).is_ok();
    if custom {
        Vec::new()
    } else {
        vec![("GIT_SSH_COMMAND", "ssh -o BatchMode=yes".to_string())]
    }
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct FetchOptions {
    remote: Option<String>,
    #[serde(default)]
    all: bool,
    #[serde(default)]
    prune: bool,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum PullMode {
    #[default]
    FfOnly,
    Rebase,
    Merge,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PullOptions {
    #[serde(default)]
    mode: PullMode,
    /// Вместе с `branch`: откуда получить; без них из отслеживаемой ветки.
    remote: Option<String>,
    /// Ветка на удалённом репозитории.
    branch: Option<String>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PushOptions {
    /// Вместе с `branch`: куда отправить; без них по настройкам ветки (`git push`).
    remote: Option<String>,
    branch: Option<String>,
    #[serde(default)]
    set_upstream: bool,
    /// Только `--force-with-lease --force-if-includes`: чужие коммиты на сервере не затираются.
    #[serde(default)]
    force_with_lease: bool,
    /// `--no-verify`: не запускать хук `pre-push`.
    #[serde(default)]
    no_verify: bool,
    /// `--follow-tags`: вместе с коммитами отправить аннотированные теги, которые на них указывают;
    /// лёгкие теги на отправляемых коммитах и вершине ветки ядро добавляет явно (`light_tags`).
    #[serde(default)]
    follow_tags: bool,
}

pub(super) fn fetch_args(path: &Path, o: &FetchOptions) -> Result<Vec<String>> {
    let mut args = vec!["fetch".to_string(), "--progress".to_string()];
    if o.prune {
        args.push("--prune".into());
    }
    match (&o.remote, o.all) {
        (_, true) => args.push("--all".into()),
        (Some(remote), false) => {
            check_remote(path, remote)?;
            args.push(remote.clone());
        }
        (None, false) => {}
    }
    Ok(args)
}

pub(super) fn pull_args(path: &Path, o: &PullOptions) -> Result<Vec<String>> {
    let mode = match o.mode {
        PullMode::FfOnly => "--ff-only",
        PullMode::Rebase => "--rebase",
        PullMode::Merge => "--no-rebase",
    };
    let mut args = ["pull", "--progress", "--no-edit", mode]
        .map(str::to_string)
        .to_vec();
    match (&o.remote, &o.branch) {
        (Some(remote), Some(branch)) => {
            check_remote(path, remote)?;
            check_name(branch)?;
            args.extend([remote.clone(), format!("refs/heads/{branch}")]);
        }
        (None, None) => {}
        _ => {
            return Err(GitError::new(
                ErrorCode::Invalid,
                "pull: remote and branch go together",
            ));
        }
    }
    Ok(args)
}

pub(super) fn push_args(path: &Path, o: &PushOptions) -> Result<Vec<String>> {
    let mut args = vec!["push".to_string(), "--progress".to_string()];
    if o.set_upstream {
        args.push("--set-upstream".into());
    }
    if o.force_with_lease {
        args.extend(["--force-with-lease".into(), "--force-if-includes".into()]);
    }
    if o.no_verify {
        args.push("--no-verify".into());
    }
    if o.follow_tags {
        args.push("--follow-tags".into());
    }
    match (&o.remote, &o.branch) {
        (Some(remote), Some(branch)) => {
            check_remote(path, remote)?;
            check_name(branch)?;
            args.extend([
                remote.clone(),
                format!("refs/heads/{branch}:refs/heads/{branch}"),
            ]);
            if o.follow_tags {
                args.extend(light_tags(path, &format!("refs/heads/{branch}"), remote)?);
            }
        }
        (None, None) => {
            // Лёгкие теги только явными refspec, а с ними нужна и явная цель ветки.
            // Её дают настройки ветки (`@{push}`); не вышло: обычный `git push`.
            if o.follow_tags
                && let Some((remote, local, dest)) = push_target(path)
            {
                let tags = light_tags(path, &local, &remote)?;
                if !tags.is_empty() {
                    args.extend([remote, format!("{local}:{dest}")]);
                    args.extend(tags);
                }
            }
        }
        _ => {
            return Err(GitError::new(
                ErrorCode::Invalid,
                "push: remote and branch go together",
            ));
        }
    }
    Ok(args)
}

/// Куда ушёл бы обычный `git push` текущей ветки: (удалённый, `refs/heads/<ветка>`, ветка там).
/// `None`: отделённый HEAD, нет upstream, `push.default` вроде `matching` или нестандартный fetch.
fn push_target(path: &Path) -> Option<(String, String, String)> {
    let text = |args: &[&str]| {
        run(path, args)
            .ok()
            .map(|o| String::from_utf8_lossy(&o).trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let local = text(&["symbolic-ref", "-q", "HEAD"])?;
    let short = local.strip_prefix("refs/heads/")?;
    let remote = text(&["for-each-ref", "--format=%(push:remotename)", "--", &local])?;
    check_name(&remote).ok()?;
    let tracking = text(&[
        "rev-parse",
        "--symbolic-full-name",
        &format!("{short}@{{push}}"),
    ])?;
    let dest = tracking.strip_prefix(&format!("refs/remotes/{remote}/"))?;
    Some((remote, local, format!("refs/heads/{dest}")))
}

/// Лёгкие теги для отправки с `local` (`--follow-tags` берёт только аннотированные):
/// на коммитах, которых ещё нет в `refs/remotes/<remote>/*`, и на вершине ветки:
/// тег, поставленный после push, тоже уйдёт. Совпадающий тег на сервере git пропустит,
/// другой (тег переставлен) отвергнет с ошибкой.
fn light_tags(path: &Path, local: &str, remote: &str) -> Result<Vec<String>> {
    let tags = String::from_utf8_lossy(&run(
        path,
        &[
            "for-each-ref",
            "--format=%(objecttype) %(objectname) %(refname)",
            "refs/tags",
        ],
    )?)
    .lines()
    .filter_map(|l| {
        let mut parts = l.splitn(3, ' ');
        match (parts.next(), parts.next(), parts.next()) {
            (Some("commit"), Some(oid), Some(name)) => Some((oid.to_string(), name.to_string())),
            _ => None,
        }
    })
    .collect::<Vec<_>>();
    if tags.is_empty() {
        return Ok(Vec::new());
    }
    let mut commits = String::from_utf8_lossy(&run(
        path,
        &["rev-list", local, "--not", &format!("--remotes={remote}")],
    )?)
    .lines()
    .map(str::to_string)
    .collect::<std::collections::BTreeSet<_>>();
    commits.insert(
        String::from_utf8_lossy(&run(path, &["rev-parse", "--verify", "-q", local])?)
            .trim()
            .to_string(),
    );
    Ok(tags
        .into_iter()
        .filter(|(oid, _)| commits.contains(oid))
        .map(|(_, name)| name)
        .collect())
}

/// Идущие операции: (плагин, id) → флаг отмены; репозиторий → id сетевой операции.
#[derive(Default)]
pub struct Ops {
    cancel: Mutex<BTreeMap<(String, String), Arc<AtomicBool>>>,
    busy: Mutex<BTreeMap<PathBuf, String>>,
}

/// Регистрация идущей операции; снимается при выходе из области видимости.
struct Running<'a> {
    ops: &'a Ops,
    key: (String, String),
    repo: Option<PathBuf>,
    flag: Arc<AtomicBool>,
}

impl Ops {
    fn start(&self, plugin: &str, op: &str, repo: Option<PathBuf>) -> Result<Running<'_>> {
        if op.is_empty() || op.len() > 100 {
            return Err(GitError::new(ErrorCode::Invalid, "bad operation id"));
        }
        if let Some(repo) = &repo {
            let mut busy = self.busy.lock().unwrap();
            if let Some(other) = busy.get(repo) {
                return Err(GitError::new(
                    ErrorCode::Busy,
                    format!("another network operation is running ({other})"),
                ));
            }
            busy.insert(repo.clone(), op.to_string());
        }
        let flag = Arc::new(AtomicBool::new(false));
        let key = (plugin.to_string(), op.to_string());
        self.cancel
            .lock()
            .unwrap()
            .insert(key.clone(), flag.clone());
        Ok(Running {
            ops: self,
            key,
            repo,
            flag,
        })
    }

    fn cancel(&self, plugin: &str, op: &str) -> bool {
        match self
            .cancel
            .lock()
            .unwrap()
            .get(&(plugin.to_string(), op.to_string()))
        {
            Some(flag) => {
                flag.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.ops.cancel.lock().unwrap().remove(&self.key);
        if let Some(repo) = &self.repo {
            self.ops.busy.lock().unwrap().remove(repo);
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    plugin_id: &'a str,
    op: &'a str,
    line: &'a str,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NetResult {
    /// Итоговый вывод git (что получено, что отправлено).
    output: String,
}

/// Сетевая операция: по одной на репозиторий, с прогрессом и отменой.
pub(super) fn network(
    app: &AppHandle,
    plugin: &str,
    op: &str,
    path: &Path,
    repo: PathBuf,
    args: Vec<String>,
) -> Result<NetResult> {
    let ops = app.state::<Ops>();
    let running = ops.start(plugin, op, Some(repo))?;
    ensure_git()?;
    // Не чаще 10 раз в секунду: git пишет прогресс на каждый процент.
    let mut last = Instant::now() - Duration::from_secs(1);
    let mut emit = |line: &str| {
        if last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = app.emit(
                PROGRESS_EVENT,
                Progress {
                    plugin_id: plugin,
                    op,
                    line,
                },
            );
        }
    };
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = exec(
        Some(path),
        &argv,
        Exec {
            timeout: LONG_TIMEOUT,
            env: network_env(path),
            cancel: Some(&running.flag),
            progress: Some(&mut emit),
            ..Exec::default()
        },
    )?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let output = [stdout, out.stderr]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(NetResult { output })
}

// ---------- команды ----------

#[tauri::command]
pub async fn git_stage(
    app: AppHandle,
    plugin: String,
    path: String,
    paths: Vec<String>,
) -> Result<()> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        stage(Path::new(&path), &paths)
    })
    .await
}

#[tauri::command]
pub async fn git_unstage(
    app: AppHandle,
    plugin: String,
    path: String,
    paths: Vec<String>,
) -> Result<()> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        unstage(Path::new(&path), &paths)
    })
    .await
}

/// Отменить изменения (плагин спрашивает подтверждение до вызова).
#[tauri::command]
pub async fn git_discard(
    app: AppHandle,
    plugin: String,
    path: String,
    paths: Vec<String>,
) -> Result<()> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        discard(Path::new(&path), &paths)
    })
    .await
}

#[tauri::command]
pub async fn git_create_commit(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    options: CommitOptions,
) -> Result<CommitResult> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        let ops = app.state::<Ops>();
        let running = ops.start(&plugin, &op, None)?;
        create_commit(Path::new(&path), &options, Some(&running.flag))
    })
    .await
}

#[tauri::command]
pub async fn git_remotes(app: AppHandle, plugin: String, path: String) -> Result<Vec<String>> {
    blocking(move || {
        app.state::<GitState>().authorize(&plugin, &path)?;
        remote_names(Path::new(&path))
    })
    .await
}

#[tauri::command]
pub async fn git_fetch(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    options: FetchOptions,
) -> Result<NetResult> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        let p = Path::new(&path);
        let args = fetch_args(p, &options)?;
        network(&app, &plugin, &op, p, repo, args)
    })
    .await
}

#[tauri::command]
pub async fn git_pull(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    options: PullOptions,
) -> Result<NetResult> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        let p = Path::new(&path);
        let args = pull_args(p, &options)?;
        network(&app, &plugin, &op, p, repo, args)
    })
    .await
}

#[tauri::command]
pub async fn git_push(
    app: AppHandle,
    plugin: String,
    path: String,
    op: String,
    options: PushOptions,
) -> Result<NetResult> {
    blocking(move || {
        let repo = app.state::<GitState>().authorize(&plugin, &path)?;
        let p = Path::new(&path);
        let args = push_args(p, &options)?;
        network(&app, &plugin, &op, p, repo, args)
    })
    .await
}

/// Отменить операцию плагина; `false`: она уже закончилась.
#[tauri::command]
pub fn git_cancel(app: AppHandle, plugin: String, op: String) -> bool {
    app.state::<Ops>().cancel(&plugin, &op)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;
    use std::fs;

    fn status_lines(dir: &Path) -> String {
        git(dir, &["status", "--porcelain"])
    }

    #[test]
    fn stage_unstage_and_discard() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        fs::write(dir.join("a.txt"), "changed\n").unwrap();
        fs::write(dir.join("new file.txt"), "new\n").unwrap();
        fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(dir.join("ignored.txt"), "keep\n").unwrap();

        stage(&dir, &["a.txt".into(), "new file.txt".into()]).unwrap();
        let s = status_lines(&dir);
        assert!(
            s.contains("M  a.txt") && s.contains("A  \"new file.txt\""),
            "{s}"
        );
        unstage(&dir, &["a.txt".into(), "new file.txt".into()]).unwrap();
        let s = status_lines(&dir);
        // Вывод обрезан по краям: " M a.txt" в начале стало "M a.txt" (одна буква: не подготовлено).
        assert!(
            s.contains("M a.txt") && s.contains("?? \"new file.txt\""),
            "{s}"
        );

        // Магия pathspec не работает: `*` это обычное имя, ничего не подготовлено.
        assert!(stage(&dir, &["*".into()]).is_err());
        assert!(stage(&dir, &["../x".into()]).is_err());

        let trashed = std::cell::RefCell::new(Vec::new());
        let fake_trash = |p: &Path| {
            trashed.borrow_mut().push(p.to_path_buf());
            fs::remove_file(p).map_err(|e| e.to_string())
        };
        discard_with(&dir, &["a.txt".into(), "new file.txt".into()], fake_trash).unwrap();
        assert_eq!(*trashed.borrow(), vec![dir.join("new file.txt")]);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");
        assert!(!dir.join("new file.txt").exists());
        // Игнорируемый файл в корзину не уходит, даже если путь передан.
        discard_with(&dir, &["ignored.txt".into()], fake_trash).unwrap_or(());
        assert!(dir.join("ignored.txt").exists());
    }

    #[test]
    fn unstage_without_commits() {
        let (_d, dir) = tmp();
        git(&dir, &["init", "-q", "-b", "main"]);
        fs::write(dir.join("x.txt"), "x\n").unwrap();
        stage(&dir, &["x.txt".into()]).unwrap();
        unstage(&dir, &["x.txt".into()]).unwrap();
        assert_eq!(status_lines(&dir), "?? x.txt");
    }

    #[test]
    fn commit_message_via_stdin_and_amend() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        // Автор в настройках репозитория: не зависеть от настроек того, кто запускает тесты.
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        fs::write(dir.join("a.txt"), "two\n").unwrap();
        stage(&dir, &["a.txt".into()]).unwrap();
        let msg = "--amend is text\n\nТело сообщения; `rm -rf`: просто текст.";
        let r = create_commit(
            &dir,
            &CommitOptions {
                message: msg.into(),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), r.oid);
        assert_eq!(git(&dir, &["log", "-1", "--format=%B"]), msg);
        let count = git(&dir, &["rev-list", "--count", "HEAD"]);
        let r2 = create_commit(
            &dir,
            &CommitOptions {
                message: "reworded".into(),
                amend: true,
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert_ne!(r.oid, r2.oid);
        assert_eq!(git(&dir, &["rev-list", "--count", "HEAD"]), count);
        assert!(
            create_commit(
                &dir,
                &CommitOptions {
                    message: "  \n".into(),
                    ..Default::default()
                },
                None
            )
            .is_err()
        );
        // Нечего коммитить: ошибка git, а не зависание в редакторе.
        let e = create_commit(
            &dir,
            &CommitOptions {
                message: "x".into(),
                ..Default::default()
            },
            None,
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed);
    }

    #[test]
    fn names_and_args() {
        for bad in ["", "-f", "a..b", "a b", "x:y", "refs*", "a.lock"] {
            assert!(check_name(bad).is_err(), "{bad}");
        }
        for ok in ["main", "feature/x-1", "origin", "релиз"] {
            assert!(check_name(ok).is_ok(), "{ok}");
        }
        assert_eq!(
            pull_args(
                Path::new("."),
                &PullOptions {
                    mode: PullMode::Rebase,
                    ..Default::default()
                }
            )
            .unwrap()[3],
            "--rebase"
        );
    }

    /// Репозиторий-клон с bare-«сервером»: push, отклонённый push, pull ff-only и расхождение.
    #[test]
    fn push_pull_fetch_against_bare_remote() {
        let (_d, root) = tmp();
        let server = root.join("server.git");
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                server.to_str().unwrap(),
            ],
        );
        let a = root.join("a");
        let b = root.join("b");
        fs::create_dir(&a).unwrap();
        repo_with_commit(&a);
        git(&a, &["config", "user.name", "Test"]);
        git(&a, &["config", "user.email", "test@example.com"]);
        git(&a, &["remote", "add", "origin", server.to_str().unwrap()]);
        let run_net = |dir: &Path, args: Vec<String>| {
            let argv: Vec<&str> = args.iter().map(String::as_str).collect();
            exec(
                Some(dir),
                &argv,
                Exec {
                    env: network_env(dir),
                    ..Exec::default()
                },
            )
        };
        // Нет upstream → no_upstream; с set_upstream отправлено.
        let e = run_net(&a, push_args(&a, &PushOptions::default()).unwrap()).unwrap_err();
        assert_eq!(e.code, ErrorCode::NoUpstream, "{}", e.stderr);
        let o = PushOptions {
            remote: Some("origin".into()),
            branch: Some("main".into()),
            set_upstream: true,
            ..Default::default()
        };
        run_net(&a, push_args(&a, &o).unwrap()).unwrap();
        assert!(
            push_args(
                &a,
                &PushOptions {
                    remote: Some("nope".into()),
                    branch: Some("main".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );

        git(
            &root,
            &["clone", "-q", server.to_str().unwrap(), b.to_str().unwrap()],
        );
        git(&b, &["config", "user.name", "Test"]);
        git(&b, &["config", "user.email", "test@example.com"]);
        // b отправляет коммит; push из a без pull отклоняется.
        fs::write(b.join("b.txt"), "b\n").unwrap();
        git(&b, &["add", "b.txt"]);
        git(&b, &["commit", "-q", "-m", "from b"]);
        git(&b, &["push", "-q"]);
        fs::write(a.join("a2.txt"), "a\n").unwrap();
        git(&a, &["add", "a2.txt"]);
        git(&a, &["commit", "-q", "-m", "from a"]);
        let e = run_net(&a, push_args(&a, &PushOptions::default()).unwrap()).unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected, "{}", e.stderr);
        // fetch, затем pull --ff-only невозможен (ветки разошлись), --rebase проходит.
        run_net(
            &a,
            fetch_args(
                &a,
                &FetchOptions {
                    prune: true,
                    ..Default::default()
                },
            )
            .unwrap(),
        )
        .unwrap();
        let e = run_net(&a, pull_args(&a, &PullOptions::default()).unwrap()).unwrap_err();
        assert_eq!(e.code, ErrorCode::Diverged, "{}", e.stderr);
        run_net(
            &a,
            pull_args(
                &a,
                &PullOptions {
                    mode: PullMode::Rebase,
                    ..Default::default()
                },
            )
            .unwrap(),
        )
        .unwrap();
        run_net(&a, push_args(&a, &PushOptions::default()).unwrap()).unwrap();
        assert_eq!(
            git(&a, &["rev-parse", "HEAD"]),
            git(&server, &["rev-parse", "main"])
        );
    }

    /// `--no-verify` обходит отказ хука `pre-push`, `--follow-tags` отправляет аннотированный тег коммита.
    #[test]
    fn push_no_verify_and_follow_tags() {
        let (_d, root) = tmp();
        let server = root.join("server.git");
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                server.to_str().unwrap(),
            ],
        );
        let a = root.join("a");
        fs::create_dir(&a).unwrap();
        repo_with_commit(&a);
        git(&a, &["config", "user.name", "Test"]);
        git(&a, &["config", "user.email", "test@example.com"]);
        git(&a, &["remote", "add", "origin", server.to_str().unwrap()]);
        let hook = a.join(".git/hooks/pre-push");
        fs::write(&hook, "#!/bin/sh\necho blocked by hook >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let run_net = |args: Vec<String>| {
            let argv: Vec<&str> = args.iter().map(String::as_str).collect();
            exec(
                Some(&a),
                &argv,
                Exec {
                    env: network_env(&a),
                    ..Exec::default()
                },
            )
        };
        let to = |no_verify: bool, follow_tags: bool| PushOptions {
            remote: Some("origin".into()),
            branch: Some("main".into()),
            set_upstream: true,
            no_verify,
            follow_tags,
            ..Default::default()
        };
        assert!(run_net(push_args(&a, &to(false, false)).unwrap()).is_err());
        run_net(push_args(&a, &to(true, false)).unwrap()).unwrap();
        assert_eq!(
            git(&a, &["rev-parse", "HEAD"]),
            git(&server, &["rev-parse", "main"])
        );

        fs::write(a.join("t.txt"), "t\n").unwrap();
        git(&a, &["add", "t.txt"]);
        git(&a, &["commit", "-q", "-m", "tagged"]);
        git(&a, &["tag", "-a", "v1", "-m", "v1"]);
        run_net(push_args(&a, &to(true, true)).unwrap()).unwrap();
        assert_eq!(
            git(&a, &["rev-parse", "v1^{commit}"]),
            git(&server, &["rev-parse", "v1^{commit}"])
        );
        let args = push_args(&a, &to(true, true)).unwrap();
        assert!(
            args.contains(&"--no-verify".to_string())
                && args.contains(&"--follow-tags".to_string())
        );
    }

    /// «С тегами» отправляет и лёгкие теги: на новых коммитах и на вершине ветки (тег после push),
    /// в том числе обычным push по upstream; старый лёгкий тег на уже отправленном коммите нет.
    #[test]
    fn push_follow_tags_sends_lightweight_tags() {
        let (_d, root) = tmp();
        let server = root.join("server.git");
        let s = server.to_str().unwrap();
        git(&root, &["init", "-q", "--bare", "-b", "main", s]);
        let a = root.join("a");
        fs::create_dir(&a).unwrap();
        repo_with_commit(&a);
        git(&a, &["config", "user.name", "Test"]);
        git(&a, &["config", "user.email", "test@example.com"]);
        git(&a, &["remote", "add", "origin", s]);
        let commit = |name: &str| {
            fs::write(a.join(name), "x\n").unwrap();
            git(&a, &["add", name]);
            git(&a, &["commit", "-q", "-m", name]);
        };
        let run_net = |args: Vec<String>| {
            let argv: Vec<&str> = args.iter().map(String::as_str).collect();
            exec(
                Some(&a),
                &argv,
                Exec {
                    env: network_env(&a),
                    ..Exec::default()
                },
            )
            .unwrap();
        };
        let on_server = |tag: &str| !git(&server, &["tag", "-l", tag]).is_empty();
        let follow = |remote: Option<&str>| PushOptions {
            remote: remote.map(Into::into),
            branch: remote.map(|_| "main".into()),
            set_upstream: remote.is_some(),
            follow_tags: true,
            ..Default::default()
        };

        // Публикация ветки: лёгкий тег на новом коммите уходит.
        git(&a, &["tag", "old"]);
        commit("b.txt");
        git(&a, &["tag", "v1"]);
        run_net(push_args(&a, &follow(Some("origin"))).unwrap());
        assert!(on_server("v1") && on_server("old"));

        // Тег поставлен после push, коммитов нет: обычный push по upstream его отправит.
        git(&a, &["tag", "v1.1"]);
        run_net(push_args(&a, &follow(None)).unwrap());
        assert!(on_server("v1.1"));

        // Новый коммит с тегом; лёгкий тег на старом отправленном коммите остаётся локальным.
        git(&a, &["tag", "stale", "HEAD~1"]);
        commit("c.txt");
        git(&a, &["tag", "v2"]);
        let args = push_args(&a, &follow(None)).unwrap();
        assert!(args.contains(&"refs/heads/main:refs/heads/main".to_string()));
        run_net(args);
        assert!(on_server("v2") && !on_server("stale"));
        assert_eq!(
            git(&a, &["rev-parse", "HEAD"]),
            git(&server, &["rev-parse", "main"])
        );

        // Без флажка и без лёгких тегов: прежний обычный `git push`.
        assert_eq!(
            push_args(&a, &PushOptions::default()).unwrap(),
            ["push", "--progress"]
        );
        git(&a, &["tag", "-d", "stale"]);
        assert_eq!(
            push_args(&a, &follow(None)).unwrap(),
            [
                "push",
                "--progress",
                "--follow-tags",
                "origin",
                "refs/heads/main:refs/heads/main",
                "refs/tags/v2"
            ]
        );
    }

    /// Отмена останавливает и дочерние процессы git (ssh), не только сам git.
    #[test]
    fn cancel_kills_ssh_child() {
        let (_d, dir) = tmp();
        repo_with_commit(&dir);
        let marker = format!("nakama-test-sleep-{}", std::process::id());
        git(&dir, &["remote", "add", "origin", "ssh://slow.invalid/x"]);
        let ssh = format!("sh -c 'exec -a {marker} sleep 30'");
        git(&dir, &["config", "core.sshCommand", &ssh]);
        let flag = AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(500));
                flag.store(true, Ordering::Relaxed);
            });
            let e = exec(
                Some(&dir),
                &["fetch"],
                Exec {
                    cancel: Some(&flag),
                    ..Exec::default()
                },
            )
            .unwrap_err();
            assert_eq!(e.code, ErrorCode::Cancelled);
        });
        std::thread::sleep(Duration::from_millis(200));
        let left = std::process::Command::new("pgrep")
            .args(["-f", &marker])
            .output()
            .unwrap();
        assert!(
            left.stdout.is_empty(),
            "left: {}",
            String::from_utf8_lossy(&left.stdout)
        );
    }

    #[test]
    fn cancel_and_busy() {
        let ops = Ops::default();
        let repo = PathBuf::from("/r");
        let r1 = ops.start("p", "op1", Some(repo.clone())).unwrap();
        assert_eq!(
            ops.start("p", "op2", Some(repo.clone()))
                .err()
                .unwrap()
                .code,
            ErrorCode::Busy
        );
        assert!(ops.cancel("p", "op1"));
        assert!(r1.flag.load(Ordering::Relaxed));
        assert!(!ops.cancel("other", "op1"));
        drop(r1);
        assert!(!ops.cancel("p", "op1"));
        assert!(ops.start("p", "op2", Some(repo)).is_ok());
    }
}
