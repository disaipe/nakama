//! Операции над историей: merge, rebase, cherry-pick, revert, reset; продолжить, пропустить
//! или прервать незавершённую операцию; разрешение конфликтов (взять свою или их версию,
//! отметить решённым); stash; частичное индексирование (применить патч ханков и строк).
//!
//! Конфликт — не ошибка: операция останавливается, и ответ говорит, какая (`stopped`).
//! Ошибкой остаётся то, что git сделать не дал (изменения мешают и т. п.).

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::ops::LONG_TIMEOUT;
use super::{
    ErrorCode, Exec, GitError, GitState, Operation, Result, blocking, check_name, check_oid,
    check_rel_path, ensure_git, exec, operation_in, run,
};

/// Сколько байт патча принимаем (частичное индексирование одного файла).
const MAX_PATCH: usize = 16 * 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepResult {
    /// Операция остановилась (конфликт, пустой коммит) — нужно продолжить, пропустить или прервать.
    stopped: Option<Operation>,
    /// Вывод git.
    output: String,
}

fn current_operation(path: &Path) -> Result<Option<Operation>> {
    let out = run(path, &["rev-parse", "--absolute-git-dir"])?;
    let dir = String::from_utf8_lossy(&out).trim().to_string();
    Ok(operation_in(Path::new(&dir)))
}

fn joined(stdout: &[u8], stderr: &str) -> String {
    [
        String::from_utf8_lossy(stdout).trim().to_string(),
        stderr.to_string(),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n")
}

/// Запустить шаг; git остановился посреди операции — не ошибка, а `stopped`.
fn step(path: &Path, args: &[&str]) -> Result<StepResult> {
    ensure_git()?;
    let opts = Exec {
        timeout: LONG_TIMEOUT,
        ..Exec::default()
    };
    match exec(Some(path), args, opts) {
        Ok(out) => Ok(StepResult {
            stopped: current_operation(path)?,
            output: joined(&out.stdout, &out.stderr),
        }),
        Err(e) => match current_operation(path)? {
            Some(op) if matches!(e.code, ErrorCode::Conflict | ErrorCode::Failed) => {
                Ok(StepResult {
                    stopped: Some(op),
                    output: e.stderr,
                })
            }
            _ => Err(e),
        },
    }
}

/// Ревизия от плагина: хеш или имя ветки/тега (`main`, `origin/x`, `v1.0`), существующий коммит.
fn check_rev(path: &Path, rev: &str) -> Result<()> {
    if check_oid(rev).is_err() {
        check_name(rev)?;
    }
    run(
        path,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{rev}^{{commit}}"),
        ],
    )
    .map_err(|_| GitError::new(ErrorCode::Invalid, format!("no such commit: {rev}")))?;
    Ok(())
}

/// Нет ли уже незавершённой операции (git сам откажет, но с невнятным текстом).
fn idle(path: &Path) -> Result<()> {
    match current_operation(path)? {
        None => Ok(()),
        Some(op) => Err(GitError::new(
            ErrorCode::Busy,
            format!("another operation is in progress: {op:?}"),
        )),
    }
}

fn is_merge_commit(path: &Path, oid: &str) -> Result<bool> {
    let out = run(
        path,
        &[
            "show",
            "-s",
            "--format=%P",
            &format!("{oid}^{{commit}}"),
            "--",
        ],
    )?;
    Ok(String::from_utf8_lossy(&out).split_whitespace().count() > 1)
}

// ---------- merge, rebase, cherry-pick, revert, reset ----------

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MergeOptions {
    rev: String,
    /// Всегда коммит слияния, даже если возможна перемотка.
    #[serde(default)]
    no_ff: bool,
}

pub(super) fn merge(path: &Path, o: &MergeOptions) -> Result<StepResult> {
    check_rev(path, &o.rev)?;
    idle(path)?;
    let ff = if o.no_ff { "--no-ff" } else { "--ff" };
    step(
        path,
        &["merge", "--no-edit", ff, "--end-of-options", &o.rev],
    )
}

/// Перенести текущую ветку на `onto` (неинтерактивно).
pub(super) fn rebase(path: &Path, onto: &str) -> Result<StepResult> {
    check_rev(path, onto)?;
    idle(path)?;
    step(path, &["rebase", "--end-of-options", onto])
}

/// Перенести коммит в текущую ветку; у коммита слияния — изменения относительно первого родителя.
pub(super) fn cherry_pick(path: &Path, oid: &str) -> Result<StepResult> {
    check_oid(oid)?;
    check_rev(path, oid)?;
    idle(path)?;
    if is_merge_commit(path, oid)? {
        step(path, &["cherry-pick", "-m", "1", "--end-of-options", oid])
    } else {
        step(path, &["cherry-pick", "--end-of-options", oid])
    }
}

/// Новый коммит, отменяющий `oid`.
pub(super) fn revert(path: &Path, oid: &str) -> Result<StepResult> {
    check_oid(oid)?;
    check_rev(path, oid)?;
    idle(path)?;
    if is_merge_commit(path, oid)? {
        step(
            path,
            &["revert", "--no-edit", "-m", "1", "--end-of-options", oid],
        )
    } else {
        step(path, &["revert", "--no-edit", "--end-of-options", oid])
    }
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ResetMode {
    /// Изменения остаются подготовленными.
    Soft,
    /// Изменения остаются в рабочем каталоге.
    Mixed,
    /// Изменения пропадают.
    Hard,
}

pub(super) fn reset(path: &Path, oid: &str, mode: ResetMode) -> Result<()> {
    check_oid(oid)?;
    check_rev(path, oid)?;
    let flag = match mode {
        ResetMode::Soft => "--soft",
        ResetMode::Mixed => "--mixed",
        ResetMode::Hard => "--hard",
    };
    // `--mixed` пишет «Unstaged changes after reset» в stdout с кодом 0 — это не ошибка.
    run(path, &["reset", "--quiet", flag, "--end-of-options", oid])?;
    Ok(())
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Control {
    Continue,
    Skip,
    Abort,
}

/// Продолжить, пропустить коммит или прервать незавершённую операцию.
pub(super) fn control(path: &Path, action: Control) -> Result<StepResult> {
    let Some(op) = current_operation(path)? else {
        return Err(GitError::new(
            ErrorCode::Invalid,
            "no operation in progress",
        ));
    };
    let cmd = match op {
        Operation::Merge => "merge",
        Operation::Rebase => "rebase",
        Operation::CherryPick => "cherry-pick",
        Operation::Revert => "revert",
        Operation::Bisect => {
            return Err(GitError::new(ErrorCode::Invalid, "bisect is not supported"));
        }
    };
    let flag = match (action, op) {
        (Control::Continue, _) => "--continue",
        (Control::Abort, _) => "--abort",
        (Control::Skip, Operation::Merge) => {
            return Err(GitError::new(ErrorCode::Invalid, "merge cannot be skipped"));
        }
        (Control::Skip, _) => "--skip",
    };
    step(path, &[cmd, flag])
}

// ---------- конфликты ----------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    /// Версия текущей ветки (`--ours`; при rebase — ветка, на которую переносим).
    Ours,
    /// Входящая версия (`--theirs`; при rebase — переносимый коммит).
    Theirs,
}

/// Разрешить конфликт файла одной из версий и отметить решённым. Версии нет (файл удалён
/// на этой стороне) — файл удаляется.
pub(super) fn resolve(path: &Path, file: &str, side: Side) -> Result<()> {
    check_rel_path(file)?;
    let flag = match side {
        Side::Ours => "--ours",
        Side::Theirs => "--theirs",
    };
    match run(path, &["checkout", flag, "--", file]) {
        Ok(_) => {
            run(path, &["add", "--", file])?;
        }
        Err(e)
            if e.stderr.contains("does not have our version")
                || e.stderr.contains("does not have their version") =>
        {
            run(path, &["rm", "--quiet", "--", file])?;
        }
        Err(e) => return Err(e),
    }
    Ok(())
}

/// Отметить конфликт решённым (файл правили вручную): удалён — `rm`, иначе — `add`.
pub(super) fn mark_resolved(path: &Path, file: &str) -> Result<()> {
    check_rel_path(file)?;
    if path.join(file).symlink_metadata().is_ok() {
        run(path, &["add", "--", file])?;
    } else {
        run(path, &["rm", "--quiet", "--", file])?;
    }
    Ok(())
}

// ---------- stash ----------

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    /// Номер в списке (`stash@{n}`): меняется, когда добавляют или удаляют записи.
    index: u32,
    oid: String,
    /// Время создания, секунды Unix.
    time: i64,
    /// `On main: сообщение` / `WIP on main: …`.
    message: String,
}

fn parse_stashes(out: &[u8]) -> Vec<Stash> {
    String::from_utf8_lossy(out)
        .lines()
        .filter_map(|line| {
            let mut f = line.split('\0');
            let index = f
                .next()?
                .strip_prefix("stash@{")?
                .strip_suffix('}')?
                .parse()
                .ok()?;
            Some(Stash {
                index,
                oid: f.next()?.to_string(),
                time: f.next()?.parse().ok()?,
                message: f.next()?.to_string(),
            })
        })
        .collect()
}

/// git stash без `GIT_LITERAL_PATHSPECS`: с ней `push --include-untracked` сохраняет новые файлы,
/// но не убирает их из рабочего каталога. Путей от плагина stash не получает.
pub(super) fn run_stash(path: &Path, args: &[&str]) -> Result<Vec<u8>> {
    ensure_git()?;
    let opts = Exec {
        env: vec![("GIT_LITERAL_PATHSPECS", "0".into())],
        ..Exec::default()
    };
    exec(Some(path), args, opts).map(|o| o.stdout)
}

pub(super) fn stashes(path: &Path) -> Result<Vec<Stash>> {
    Ok(parse_stashes(&run(
        path,
        &["stash", "list", "--format=%gd%x00%H%x00%ct%x00%gs"],
    )?))
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StashOptions {
    message: Option<String>,
    /// И новые (неотслеживаемые) файлы.
    #[serde(default)]
    include_untracked: bool,
    /// Подготовленное остаётся и в индексе.
    #[serde(default)]
    keep_index: bool,
}

pub(super) fn stash_push(path: &Path, o: &StashOptions) -> Result<bool> {
    let before = stashes(path)?.len();
    let mut args = vec!["stash", "push", "--quiet"];
    if o.include_untracked {
        args.push("--include-untracked");
    }
    if o.keep_index {
        args.push("--keep-index");
    }
    let message = o
        .message
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    if let Some(m) = message {
        if m.contains('\0') || m.len() > 10_000 {
            return Err(GitError::new(ErrorCode::Invalid, "invalid stash message"));
        }
        args.extend(["--message", m]);
    }
    run_stash(path, &args)?;
    // Нечего прятать — git отвечает успехом, но записи нет.
    Ok(stashes(path)?.len() != before)
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum StashAction {
    Apply,
    Pop,
    Drop,
}

/// Применить, применить и удалить или удалить запись. `oid` — защита от сдвига номеров:
/// запись `index` должна быть той, что видел пользователь.
pub(super) fn stash_do(path: &Path, index: u32, oid: &str, action: StashAction) -> Result<()> {
    check_oid(oid)?;
    let list = stashes(path)?;
    if !list.iter().any(|s| s.index == index && s.oid == oid) {
        return Err(GitError::new(
            ErrorCode::Invalid,
            "the stash list has changed",
        ));
    }
    let entry = format!("stash@{{{index}}}");
    let cmd = match action {
        StashAction::Apply => "apply",
        StashAction::Pop => "pop",
        StashAction::Drop => "drop",
    };
    let args: Vec<&str> = match action {
        StashAction::Drop => vec!["stash", cmd, "--quiet", &entry],
        // `--index` — подготовленное возвращается подготовленным.
        _ => vec!["stash", cmd, "--index", &entry],
    };
    match run_stash(path, &args) {
        // С `--index` не применяется, если индекс разошёлся, — пробуем без него.
        Err(e) if action != StashAction::Drop && e.stderr.contains("Conflicts in index") => {
            run_stash(path, &["stash", cmd, &entry])?;
            Ok(())
        }
        Err(e) => Err(e),
        Ok(_) => Ok(()),
    }
}

// ---------- частичное индексирование ----------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ApplyTarget {
    /// Подготовить (патч рабочего каталога → в индекс).
    Stage,
    /// Убрать из подготовленного (обратный патч индекса).
    Unstage,
    /// Отменить в рабочем каталоге (обратный патч).
    Discard,
}

/// `"a/x y"` с экранированием C → `a/x y`.
fn unquote(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return s.to_string();
    };
    let mut out: Vec<u8> = Vec::new();
    let b = inner.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            let c = b[i + 1];
            if (b'0'..=b'7').contains(&c) && i + 3 < b.len() {
                let oct = std::str::from_utf8(&b[i + 1..i + 4]).unwrap_or("");
                if let Ok(v) = u8::from_str_radix(oct, 8) {
                    out.push(v);
                    i += 4;
                    continue;
                }
            }
            out.push(match c {
                b'n' => b'\n',
                b't' => b'\t',
                b'r' => b'\r',
                other => other,
            });
            i += 2;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Патч ровно для одного файла `file` (и, при переименовании, `orig`).
fn check_patch(patch: &str, file: &str) -> Result<()> {
    let invalid = |why: &str| GitError::new(ErrorCode::Invalid, format!("patch: {why}"));
    if patch.len() > MAX_PATCH || patch.contains('\0') {
        return Err(invalid("too large or binary"));
    }
    if !patch.starts_with("diff --git ") {
        return Err(invalid("must start with a diff header"));
    }
    if patch
        .lines()
        .filter(|l| l.starts_with("diff --git "))
        .count()
        != 1
    {
        return Err(invalid("exactly one file"));
    }
    let names: Vec<String> = patch
        .lines()
        .take_while(|l| !l.starts_with("@@"))
        .filter_map(|l| l.strip_prefix("--- ").or_else(|| l.strip_prefix("+++ ")))
        .map(|n| unquote(n.trim_end_matches('\t')))
        .collect();
    let ok = !names.is_empty()
        && names
            .iter()
            .any(|n| n == &format!("a/{file}") || n == &format!("b/{file}"))
        && names
            .iter()
            .all(|n| n == "/dev/null" || n.starts_with("a/") || n.starts_with("b/"));
    if !ok {
        return Err(invalid("file name does not match"));
    }
    Ok(())
}

pub(super) fn apply_patch(path: &Path, file: &str, patch: &str, target: ApplyTarget) -> Result<()> {
    check_rel_path(file)?;
    check_patch(patch, file)?;
    let mut args = vec!["apply", "--recount", "--whitespace=nowarn"];
    match target {
        ApplyTarget::Stage => args.push("--cached"),
        ApplyTarget::Unstage => args.extend(["--cached", "--reverse"]),
        ApplyTarget::Discard => args.push("--reverse"),
    }
    args.push("-");
    ensure_git()?;
    exec(
        Some(path),
        &args,
        Exec {
            input: Some(patch.as_bytes()),
            ..Exec::default()
        },
    )?;
    Ok(())
}

// ---------- команды ----------

macro_rules! local {
    ($app:ident, $plugin:ident, $path:ident, $body:expr) => {
        blocking(move || {
            $app.state::<GitState>().authorize(&$plugin, &$path)?;
            let p = Path::new(&$path);
            $body(p)
        })
        .await
    };
}

#[tauri::command]
pub async fn git_merge(
    app: AppHandle,
    plugin: String,
    path: String,
    options: MergeOptions,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| merge(p, &options))
}

#[tauri::command]
pub async fn git_rebase(
    app: AppHandle,
    plugin: String,
    path: String,
    onto: String,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| rebase(p, &onto))
}

#[tauri::command]
pub async fn git_cherry_pick(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| cherry_pick(p, &oid))
}

#[tauri::command]
pub async fn git_revert(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| revert(p, &oid))
}

#[tauri::command]
pub async fn git_reset(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
    mode: ResetMode,
) -> Result<()> {
    local!(app, plugin, path, |p| reset(p, &oid, mode))
}

#[tauri::command]
pub async fn git_operation(
    app: AppHandle,
    plugin: String,
    path: String,
    action: Control,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| control(p, action))
}

#[tauri::command]
pub async fn git_resolve(
    app: AppHandle,
    plugin: String,
    path: String,
    file: String,
    side: Option<Side>,
) -> Result<()> {
    local!(app, plugin, path, |p| match side {
        Some(side) => resolve(p, &file, side),
        None => mark_resolved(p, &file),
    })
}

#[tauri::command]
pub async fn git_stashes(app: AppHandle, plugin: String, path: String) -> Result<Vec<Stash>> {
    local!(app, plugin, path, stashes)
}

#[tauri::command]
pub async fn git_stash_push(
    app: AppHandle,
    plugin: String,
    path: String,
    options: StashOptions,
) -> Result<bool> {
    local!(app, plugin, path, |p| stash_push(p, &options))
}

#[tauri::command]
pub async fn git_stash(
    app: AppHandle,
    plugin: String,
    path: String,
    index: u32,
    oid: String,
    action: StashAction,
) -> Result<()> {
    local!(app, plugin, path, |p| stash_do(p, index, &oid, action))
}

#[tauri::command]
pub async fn git_apply_patch(
    app: AppHandle,
    plugin: String,
    path: String,
    file: String,
    patch: String,
    target: ApplyTarget,
) -> Result<()> {
    local!(app, plugin, path, |p| apply_patch(p, &file, &patch, target))
}

#[cfg(test)]
mod tests {
    use super::super::tests::{git, repo_with_commit, tmp};
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn setup() -> (tempfile::TempDir, PathBuf) {
        let (d, dir) = tmp();
        repo_with_commit(&dir);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        (d, dir)
    }

    /// main: a.txt = "main"; topic: a.txt = "topic" — конфликт при слиянии.
    fn diverged(dir: &Path) {
        git(dir, &["branch", "topic"]);
        fs::write(dir.join("a.txt"), "main\n").unwrap();
        git(dir, &["commit", "-qam", "main change"]);
        git(dir, &["switch", "-q", "topic"]);
        fs::write(dir.join("a.txt"), "topic\n").unwrap();
        git(dir, &["commit", "-qam", "topic change"]);
        git(dir, &["switch", "-q", "main"]);
    }

    #[test]
    fn merge_conflict_resolve_continue() {
        let (_d, dir) = setup();
        diverged(&dir);
        let r = merge(
            &dir,
            &MergeOptions {
                rev: "topic".into(),
                no_ff: false,
            },
        )
        .unwrap();
        assert_eq!(r.stopped, Some(Operation::Merge));
        // Пока идёт merge — новые операции не начинаются.
        assert_eq!(rebase(&dir, "topic").unwrap_err().code, ErrorCode::Busy);
        assert_eq!(
            control(&dir, Control::Skip).unwrap_err().code,
            ErrorCode::Invalid
        );
        resolve(&dir, "a.txt", Side::Theirs).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "topic\n");
        let r = control(&dir, Control::Continue).unwrap();
        assert_eq!(r.stopped, None);
        assert_eq!(git(&dir, &["rev-list", "--count", "--merges", "HEAD"]), "1");
    }

    #[test]
    fn merge_abort_and_no_ff_and_bad_revs() {
        let (_d, dir) = setup();
        diverged(&dir);
        merge(
            &dir,
            &MergeOptions {
                rev: "topic".into(),
                no_ff: false,
            },
        )
        .unwrap();
        control(&dir, Control::Abort).unwrap();
        assert_eq!(current_operation(&dir).unwrap(), None);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");
        for bad in ["--abort", "no-such", "a b", "HEAD~1"] {
            assert!(
                merge(
                    &dir,
                    &MergeOptions {
                        rev: bad.into(),
                        no_ff: false
                    }
                )
                .is_err(),
                "{bad}"
            );
        }
        // no-ff: коммит слияния, даже когда возможна перемотка.
        git(&dir, &["branch", "-f", "ahead", "HEAD"]);
        git(&dir, &["switch", "-q", "ahead"]);
        fs::write(dir.join("b.txt"), "b\n").unwrap();
        git(&dir, &["add", "b.txt"]);
        git(&dir, &["commit", "-qm", "b"]);
        git(&dir, &["switch", "-q", "main"]);
        merge(
            &dir,
            &MergeOptions {
                rev: "ahead".into(),
                no_ff: true,
            },
        )
        .unwrap();
        assert_eq!(git(&dir, &["rev-list", "--count", "--merges", "HEAD"]), "1");
    }

    #[test]
    fn rebase_conflict_skip_and_ours() {
        let (_d, dir) = setup();
        diverged(&dir);
        git(&dir, &["switch", "-q", "topic"]);
        let r = rebase(&dir, "main").unwrap();
        assert_eq!(r.stopped, Some(Operation::Rebase));
        resolve(&dir, "a.txt", Side::Ours).unwrap();
        // При rebase «наша» — ветка, на которую переносим.
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");
        // Изменений не осталось — коммит пустой, его пропускаем.
        let r = control(&dir, Control::Skip).unwrap();
        assert_eq!(r.stopped, None);
        assert_eq!(
            git(&dir, &["rev-parse", "topic"]),
            git(&dir, &["rev-parse", "main"])
        );
    }

    #[test]
    fn cherry_pick_revert_reset() {
        let (_d, dir) = setup();
        git(&dir, &["branch", "side"]);
        git(&dir, &["switch", "-q", "side"]);
        fs::write(dir.join("c.txt"), "c\n").unwrap();
        git(&dir, &["add", "c.txt"]);
        git(&dir, &["commit", "-qm", "c"]);
        let c = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["switch", "-q", "main"]);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        assert_eq!(cherry_pick(&dir, &c).unwrap().stopped, None);
        assert!(dir.join("c.txt").exists());
        let picked = git(&dir, &["rev-parse", "HEAD"]);
        assert_eq!(revert(&dir, &picked).unwrap().stopped, None);
        assert!(!dir.join("c.txt").exists());
        // reset: soft — изменения подготовлены; hard — пропали.
        reset(&dir, &base, ResetMode::Soft).unwrap();
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), base);
        assert_eq!(git(&dir, &["diff", "--cached", "--name-only"]), "");
        reset(&dir, &picked, ResetMode::Mixed).unwrap();
        fs::write(dir.join("a.txt"), "changed\n").unwrap();
        reset(&dir, &base, ResetMode::Hard).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");
        assert!(reset(&dir, "--hard", ResetMode::Soft).is_err());
    }

    #[test]
    fn stash_push_list_apply_pop_drop() {
        let (_d, dir) = setup();
        assert!(
            !stash_push(&dir, &StashOptions::default()).unwrap(),
            "nothing to stash"
        );
        fs::write(dir.join("a.txt"), "two\n").unwrap();
        fs::write(dir.join("new.txt"), "n\n").unwrap();
        assert!(
            stash_push(
                &dir,
                &StashOptions {
                    message: Some("работа".into()),
                    include_untracked: true,
                    keep_index: false
                }
            )
            .unwrap()
        );
        assert!(!dir.join("new.txt").exists());
        let list = stashes(&dir).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].index, 0);
        assert!(list[0].message.ends_with("работа"), "{}", list[0].message);
        // Чужой oid — список изменился, ничего не делаем.
        let other = git(&dir, &["rev-parse", "HEAD"]);
        assert_eq!(
            stash_do(&dir, 0, &other, StashAction::Drop)
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        stash_do(&dir, 0, &list[0].oid, StashAction::Apply).unwrap();
        assert!(dir.join("new.txt").exists());
        assert_eq!(stashes(&dir).unwrap().len(), 1);
        git(&dir, &["checkout", "--", "a.txt"]);
        fs::remove_file(dir.join("new.txt")).unwrap();
        stash_do(&dir, 0, &list[0].oid, StashAction::Pop).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "two\n");
        assert!(stashes(&dir).unwrap().is_empty());
        stash_push(&dir, &StashOptions::default()).unwrap();
        let s = &stashes(&dir).unwrap()[0];
        stash_do(&dir, 0, &s.oid.clone(), StashAction::Drop).unwrap();
        assert!(stashes(&dir).unwrap().is_empty());
    }

    #[test]
    fn partial_stage_unstage_discard() {
        let (_d, dir) = setup();
        fs::write(dir.join("a.txt"), "one\n").unwrap();
        let lines: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        fs::write(dir.join("a.txt"), &lines).unwrap();
        git(&dir, &["commit", "-qam", "twenty"]);
        let changed = lines
            .replace("line 2\n", "line 2 changed\n")
            .replace("line 19\n", "line 19 changed\n");
        fs::write(dir.join("a.txt"), &changed).unwrap();
        let full = git(&dir, &["diff", "--", "a.txt"]) + "\n";
        // Только первый ханк.
        let second = full.match_indices("\n@@").nth(1).unwrap().0 + 1;
        let first_hunk = &full[..second];
        apply_patch(&dir, "a.txt", first_hunk, ApplyTarget::Stage).unwrap();
        let staged = git(&dir, &["diff", "--cached", "--", "a.txt"]);
        assert!(
            staged.contains("+line 2 changed") && !staged.contains("line 19 changed"),
            "{staged}"
        );
        apply_patch(&dir, "a.txt", first_hunk, ApplyTarget::Unstage).unwrap();
        assert_eq!(git(&dir, &["diff", "--cached", "--name-only"]), "");
        apply_patch(&dir, "a.txt", first_hunk, ApplyTarget::Discard).unwrap();
        let now = fs::read_to_string(dir.join("a.txt")).unwrap();
        assert!(
            now.contains("line 2\n") && now.contains("line 19 changed\n"),
            "{now}"
        );
        // Чужой файл, два файла, мусор — отклоняются.
        assert!(apply_patch(&dir, "b.txt", first_hunk, ApplyTarget::Stage).is_err());
        assert!(
            apply_patch(
                &dir,
                "a.txt",
                &format!("{first_hunk}{first_hunk}"),
                ApplyTarget::Stage
            )
            .is_err()
        );
        assert!(apply_patch(&dir, "a.txt", "rm -rf /", ApplyTarget::Stage).is_err());
    }

    #[test]
    fn index_lock_held_by_another_process() {
        let (_d, dir) = setup();
        fs::write(dir.join("a.txt"), "two\n").unwrap();
        // Индекс держит другой git (IDE, терминал).
        fs::write(dir.join(".git/index.lock"), "").unwrap();
        let e = stash_push(&dir, &StashOptions::default()).unwrap_err();
        assert_eq!(e.code, ErrorCode::IndexLocked, "{}", e.stderr);
        fs::remove_file(dir.join(".git/index.lock")).unwrap();
        assert!(stash_push(&dir, &StashOptions::default()).unwrap());
    }

    #[test]
    fn unquote_paths() {
        assert_eq!(unquote("a/plain"), "a/plain");
        assert_eq!(unquote("\"a/x \\\"y\\\"\""), "a/x \"y\"");
        assert_eq!(unquote("\"a/\\321\\217\""), "a/я");
        assert_eq!(unquote("\"a/tab\\there\""), "a/tab\there");
    }
}
