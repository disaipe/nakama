//! Операции над историей: merge, rebase, cherry-pick, revert, reset; продолжить, пропустить
//! или прервать незавершённую операцию; разрешение конфликтов (взять свою или их версию,
//! отметить решённым); stash; частичное индексирование (применить патч ханков и строк).
//!
//! Конфликт — не ошибка: операция останавливается, и ответ говорит, какая (`stopped`).
//! Ошибкой остаётся то, что git сделать не дал (изменения мешают и т. п.).

use std::collections::HashMap;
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
    /// Squash: сообщение для коммита из `SQUASH_MSG`; нет — сливать было нечего.
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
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
            message: None,
        }),
        Err(e) => match current_operation(path)? {
            Some(op) if matches!(e.code, ErrorCode::Conflict | ErrorCode::Failed) => {
                Ok(StepResult {
                    stopped: Some(op),
                    output: e.stderr,
                    message: None,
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

#[derive(Deserialize, Debug, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum MergeMode {
    /// Перемотка, когда возможно.
    #[default]
    Ff,
    /// Всегда коммит слияния.
    NoFf,
    /// Изменения ветки одним набором в индекс, без коммита и без незавершённого merge.
    Squash,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MergeOptions {
    rev: String,
    #[serde(default)]
    mode: MergeMode,
    /// Остановиться перед коммитом слияния (незавершённый merge, дальше — `operation`).
    /// При перемотке нужен `--no-ff`, иначе git просто перемотает ветку; у squash коммита и так нет.
    #[serde(default)]
    no_commit: bool,
}

pub(super) fn merge(path: &Path, o: &MergeOptions) -> Result<StepResult> {
    check_rev(path, &o.rev)?;
    idle(path)?;
    let mut args = vec!["merge", "--no-edit"];
    match (o.mode, o.no_commit) {
        (MergeMode::Squash, _) => args.push("--squash"),
        (_, true) => args.extend(["--no-ff", "--no-commit"]),
        (MergeMode::NoFf, false) => args.push("--no-ff"),
        (MergeMode::Ff, false) => args.push("--ff"),
    }
    args.extend(["--end-of-options", &o.rev]);
    if o.mode != MergeMode::Squash {
        return step(path, &args);
    }
    // Остался от брошенного squash — иначе «уже слито» вернуло бы чужое сообщение.
    let msg = squash_msg_path(path)?;
    let _ = std::fs::remove_file(&msg);
    let mut r = step(path, &args)?;
    r.message = std::fs::read_to_string(&msg)
        .ok()
        .map(|s| s.trim_end().to_string());
    Ok(r)
}

/// `SQUASH_MSG` рабочего каталога (у worktree он свой); после squash нет файла — сливать было нечего.
fn squash_msg_path(path: &Path) -> Result<std::path::PathBuf> {
    let out = run(path, &["rev-parse", "--git-path", "SQUASH_MSG"])?;
    Ok(path.join(String::from_utf8_lossy(&out).trim()))
}

/// Сколько локальных коммитов отдаём (дальше в истории пункт «Удалить коммит» не появится).
const MAX_LOCAL: &str = "1000";

/// Коммиты текущей ветки, которых нет ни в одной удалённой ветке (ещё не отправлены), — от HEAD вглубь.
pub(super) fn local_commits(path: &Path) -> Result<Vec<String>> {
    if run(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
        return Ok(Vec::new()); // ещё нет коммитов
    }
    let out = run(
        path,
        &[
            "rev-list",
            "--max-count",
            MAX_LOCAL,
            "HEAD",
            "--not",
            "--remotes",
        ],
    )?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_string)
        .collect())
}

fn rev_parse(path: &Path, rev: &str) -> Option<String> {
    run(
        path,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
    )
    .ok()
    .map(|out| String::from_utf8_lossy(&out).trim().to_string())
}

/// Убрать локальный коммит текущей ветки вместе с его изменениями, как будто его не было.
/// HEAD — `reset --keep` (незакоммиченные правки остаются; пересекаются с коммитом — `dirty`);
/// глубже — `rebase --onto <родитель> <коммит>`: более поздние коммиты пересоздаются, конфликт — `stopped`.
pub(super) fn drop_commit(path: &Path, oid: &str) -> Result<StepResult> {
    let invalid = |msg: &str| GitError::new(ErrorCode::Invalid, msg.to_string());
    check_oid(oid)?;
    check_rev(path, oid)?;
    idle(path)?;
    if run(path, &["symbolic-ref", "--quiet", "HEAD"]).is_err() {
        return Err(invalid("detached HEAD: switch to a branch first"));
    }
    let oid =
        rev_parse(path, &format!("{oid}^{{commit}}")).ok_or_else(|| invalid("no such commit"))?;
    if run(path, &["merge-base", "--is-ancestor", &oid, "HEAD"]).is_err() {
        return Err(invalid("the commit is not in the current branch"));
    }
    if is_pushed(path, &oid)? {
        return Err(invalid("the commit is already pushed"));
    }
    let parent = rev_parse(path, &format!("{oid}^"))
        .ok_or_else(|| invalid("cannot drop the root commit"))?;
    if rev_parse(path, "HEAD").as_deref() == Some(oid.as_str()) {
        run(
            path,
            &["reset", "--quiet", "--keep", "--end-of-options", &parent],
        )?;
        return Ok(StepResult {
            stopped: None,
            output: String::new(),
            message: None,
        });
    }
    // rebase выпрямил бы слияния после коммита — такое не удаляем.
    let merges = run(
        path,
        &["rev-list", "--count", "--merges", &format!("{oid}..HEAD")],
    )?;
    if String::from_utf8_lossy(&merges).trim() != "0" {
        return Err(invalid("merge commits after it: cannot drop"));
    }
    step(
        path,
        &["rebase", "--onto", &parent, "--end-of-options", &oid],
    )
}

/// Коммит уже есть в какой-нибудь удалённой ветке.
fn is_pushed(path: &Path, oid: &str) -> Result<bool> {
    let out = run(
        path,
        &[
            "for-each-ref",
            "--count=1",
            "--contains",
            oid,
            "refs/remotes",
        ],
    )?;
    Ok(!out.is_empty())
}

/// Объект коммита `raw` (вывод `cat-file commit`) с другими родителями, коммиттером и,
/// если задано, сообщением. Подпись (`gpgsig`) снимается: она относилась к прежнему содержимому;
/// у нового сообщения (UTF-8) снимается и `encoding`.
fn rewrite_commit(
    raw: &[u8],
    parents: &HashMap<String, String>,
    committer: &str,
    message: Option<&str>,
) -> Vec<u8> {
    let (head, body) = match raw.windows(2).position(|w| w == b"\n\n") {
        Some(i) => (&raw[..i], &raw[i + 2..]),
        None => (raw.strip_suffix(b"\n").unwrap_or(raw), &b""[..]),
    };
    let mut out = Vec::with_capacity(raw.len() + 64);
    // Продолжение многострочного заголовка (начинается с пробела) идёт за своим заголовком.
    let mut skipping = false;
    for line in head.split(|&b| b == b'\n') {
        if line.first() == Some(&b' ') {
            if !skipping {
                out.extend_from_slice(line);
                out.push(b'\n');
            }
            continue;
        }
        let key = line.split(|&b| b == b' ').next().unwrap_or_default();
        skipping = matches!(key, b"gpgsig" | b"gpgsig-sha256")
            || (key == b"encoding" && message.is_some());
        if skipping {
            continue;
        }
        match key {
            b"parent" => {
                let old = String::from_utf8_lossy(&line[7..]).to_string();
                let new = parents.get(&old).unwrap_or(&old);
                out.extend_from_slice(format!("parent {new}\n").as_bytes());
            }
            b"committer" => out.extend_from_slice(format!("committer {committer}\n").as_bytes()),
            _ => {
                out.extend_from_slice(line);
                out.push(b'\n');
            }
        }
    }
    out.push(b'\n');
    match message {
        Some(m) => out.extend_from_slice(m.as_bytes()),
        None => out.extend_from_slice(body),
    }
    out
}

/// Заменить сообщение неотправленного коммита текущей ветки; возвращает его новый хеш.
/// Без rebase: коммит и более поздние (по пути предков, слияния тоже) пересоздаются с теми же
/// деревьями, затем HEAD переставляется `update-ref` с проверкой прежнего значения. Деревья
/// не меняются — рабочий каталог и индекс не трогаются, незакоммиченные правки не мешают.
pub(super) fn reword_commit(path: &Path, oid: &str, message: &str) -> Result<String> {
    let invalid = |msg: &str| GitError::new(ErrorCode::Invalid, msg.to_string());
    check_oid(oid)?;
    check_rev(path, oid)?;
    idle(path)?;
    if run(path, &["symbolic-ref", "--quiet", "HEAD"]).is_err() {
        return Err(invalid("detached HEAD: switch to a branch first"));
    }
    let oid =
        rev_parse(path, &format!("{oid}^{{commit}}")).ok_or_else(|| invalid("no such commit"))?;
    let head = rev_parse(path, "HEAD").ok_or_else(|| invalid("no commits yet"))?;
    if run(path, &["merge-base", "--is-ancestor", &oid, "HEAD"]).is_err() {
        return Err(invalid("the commit is not in the current branch"));
    }
    if is_pushed(path, &oid)? {
        return Err(invalid("the commit is already pushed"));
    }
    // Как `commit --cleanup=strip`: без комментариев и пустых строк по краям.
    let cleaned = exec(
        Some(path),
        &["stripspace", "--strip-comments"],
        Exec {
            input: Some(message.as_bytes()),
            ..Exec::default()
        },
    )?;
    let message = String::from_utf8_lossy(&cleaned.stdout).to_string();
    if message.trim().is_empty() {
        return Err(invalid("empty commit message"));
    }
    let later = run(
        path,
        &[
            "rev-list",
            "--reverse",
            "--topo-order",
            "--ancestry-path",
            &format!("{oid}..HEAD"),
        ],
    )?;
    let later = String::from_utf8_lossy(&later).to_string();
    let committer = String::from_utf8_lossy(&run(path, &["var", "GIT_COMMITTER_IDENT"])?)
        .trim()
        .to_string();
    let mut map = HashMap::new();
    let mut new_oid = String::new();
    for (i, c) in std::iter::once(oid.as_str())
        .chain(later.lines())
        .enumerate()
    {
        let raw = run(path, &["cat-file", "commit", c])?;
        let first = (i == 0).then_some(message.as_str());
        let object = rewrite_commit(&raw, &map, &committer, first);
        let out = exec(
            Some(path),
            &["hash-object", "-t", "commit", "-w", "--stdin"],
            Exec {
                input: Some(&object),
                ..Exec::default()
            },
        )?;
        let created = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if i == 0 {
            new_oid = created.clone();
        }
        map.insert(c.to_string(), created);
    }
    let tip = map
        .get(&head)
        .ok_or_else(|| invalid("HEAD was not rewritten"))?;
    let reason = format!("reword: {}", &oid[..oid.len().min(12)]);
    run(path, &["update-ref", "-m", &reason, "HEAD", tip, &head])?;
    Ok(new_oid)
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
pub async fn git_local_commits(
    app: AppHandle,
    plugin: String,
    path: String,
) -> Result<Vec<String>> {
    local!(app, plugin, path, local_commits)
}

#[tauri::command]
pub async fn git_drop_commit(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
) -> Result<StepResult> {
    local!(app, plugin, path, |p| drop_commit(p, &oid))
}

#[tauri::command]
pub async fn git_reword_commit(
    app: AppHandle,
    plugin: String,
    path: String,
    oid: String,
    message: String,
) -> Result<String> {
    local!(app, plugin, path, |p| reword_commit(p, &oid, &message))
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
                ..Default::default()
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
                ..Default::default()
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
                        ..Default::default()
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
                mode: MergeMode::NoFf,
                ..Default::default()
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

    fn opts(rev: &str, mode: MergeMode, no_commit: bool) -> MergeOptions {
        MergeOptions {
            rev: rev.into(),
            mode,
            no_commit,
        }
    }

    /// `main` + ветка `ahead` с коммитом b.txt (перемотка возможна).
    fn ahead(dir: &Path) {
        git(dir, &["switch", "-q", "-c", "ahead"]);
        fs::write(dir.join("b.txt"), "b\n").unwrap();
        git(dir, &["add", "b.txt"]);
        git(dir, &["commit", "-qm", "add b"]);
        git(dir, &["switch", "-q", "main"]);
    }

    #[test]
    fn merge_squash_and_no_commit() {
        let (_d, dir) = setup();
        ahead(&dir);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        // squash: изменения в индексе, HEAD на месте, незавершённого merge нет, сообщение — из SQUASH_MSG.
        let r = merge(&dir, &opts("ahead", MergeMode::Squash, true)).unwrap();
        assert_eq!(r.stopped, None);
        assert!(r.message.as_deref().unwrap().contains("add b"), "{r:?}");
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), base);
        assert_eq!(git(&dir, &["diff", "--cached", "--name-only"]), "b.txt");
        git(&dir, &["reset", "-q", "--hard"]);
        git(&dir, &["clean", "-qfd"]);
        // no-commit при возможной перемотке: всё равно незавершённый merge, а не перемотка.
        let r = merge(&dir, &opts("ahead", MergeMode::Ff, true)).unwrap();
        assert_eq!(r.stopped, Some(Operation::Merge));
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), base);
        let r = control(&dir, Control::Continue).unwrap();
        assert_eq!(r.stopped, None);
        assert_eq!(git(&dir, &["rev-list", "--count", "--merges", "HEAD"]), "1");
        // Уже слито: squash без сообщения.
        let r = merge(&dir, &opts("ahead", MergeMode::Squash, false)).unwrap();
        assert_eq!(r.message, None);
    }

    #[test]
    fn local_commits_and_drop() {
        let (_d, dir) = setup();
        let root = git(&dir, &["rev-parse", "HEAD"]);
        for (f, text) in [("b.txt", "b"), ("c.txt", "c"), ("d.txt", "d")] {
            fs::write(dir.join(f), format!("{text}\n")).unwrap();
            git(&dir, &["add", f]);
            git(&dir, &["commit", "-qm", text]);
        }
        let d = git(&dir, &["rev-parse", "HEAD"]);
        let c = git(&dir, &["rev-parse", "HEAD~1"]);
        let b = git(&dir, &["rev-parse", "HEAD~2"]);
        // «Отправлено» до b: удалённая ветка на b.
        git(&dir, &["update-ref", "refs/remotes/origin/main", &b]);
        assert_eq!(local_commits(&dir).unwrap(), vec![d.clone(), c.clone()]);
        assert_eq!(drop_commit(&dir, &b).unwrap_err().code, ErrorCode::Invalid);
        assert_eq!(
            drop_commit(&dir, &root).unwrap_err().code,
            ErrorCode::Invalid
        );

        // HEAD с незакоммиченной правкой другого файла: коммит уходит, правка остаётся.
        fs::write(dir.join("a.txt"), "edited\n").unwrap();
        assert_eq!(drop_commit(&dir, &d).unwrap().stopped, None);
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), c);
        assert!(!dir.join("d.txt").exists());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "edited\n");

        // Правка пересекается с удаляемым HEAD — dirty, ничего не меняется.
        fs::write(dir.join("c.txt"), "mine\n").unwrap();
        assert_eq!(drop_commit(&dir, &c).unwrap_err().code, ErrorCode::Dirty);
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), c);
        git(&dir, &["checkout", "-q", "--", "."]);

        // Не HEAD: более поздние коммиты пересоздаются поверх родителя.
        fs::write(dir.join("e.txt"), "e\n").unwrap();
        git(&dir, &["add", "e.txt"]);
        git(&dir, &["commit", "-qm", "e"]);
        assert_eq!(drop_commit(&dir, &c).unwrap().stopped, None);
        assert_eq!(git(&dir, &["rev-parse", "HEAD~1"]), b);
        assert!(!dir.join("c.txt").exists());
        assert!(dir.join("e.txt").exists());

        // Не в текущей ветке и detached HEAD — нельзя.
        git(&dir, &["switch", "-q", "-c", "side", &b]);
        fs::write(dir.join("s.txt"), "s\n").unwrap();
        git(&dir, &["add", "s.txt"]);
        git(&dir, &["commit", "-qm", "s"]);
        let s = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["switch", "-q", "main"]);
        assert_eq!(drop_commit(&dir, &s).unwrap_err().code, ErrorCode::Invalid);
        git(&dir, &["switch", "-q", "--detach", "HEAD"]);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        assert_eq!(
            drop_commit(&dir, &head).unwrap_err().code,
            ErrorCode::Invalid
        );
    }

    #[test]
    fn rewrite_commit_object() {
        let raw = b"tree t\nparent p1\nparent p2\nauthor A <a@x> 1 +0000\ncommitter C <c@x> 1 +0000\nencoding koi8-r\ngpgsig -----BEGIN-----\n sig\n -----END-----\nmergetag object o\n type commit\n\nold body\n\nmore\n";
        let map = HashMap::from([("p2".to_string(), "n2".to_string())]);
        let kept = rewrite_commit(raw, &map, "N <n@x> 2 +0300", None);
        assert_eq!(
            String::from_utf8_lossy(&kept),
            "tree t\nparent p1\nparent n2\nauthor A <a@x> 1 +0000\ncommitter N <n@x> 2 +0300\nencoding koi8-r\nmergetag object o\n type commit\n\nold body\n\nmore\n"
        );
        let renamed = rewrite_commit(raw, &map, "N <n@x> 2 +0300", Some("new\n"));
        assert_eq!(
            String::from_utf8_lossy(&renamed),
            "tree t\nparent p1\nparent n2\nauthor A <a@x> 1 +0000\ncommitter N <n@x> 2 +0300\nmergetag object o\n type commit\n\nnew\n"
        );
    }

    #[test]
    fn reword_keeps_trees_and_worktree() {
        let (_d, dir) = setup();
        let root = git(&dir, &["rev-parse", "HEAD"]);
        for (f, text) in [("b.txt", "b"), ("c.txt", "c")] {
            fs::write(dir.join(f), format!("{text}\n")).unwrap();
            git(&dir, &["add", f]);
            git(&dir, &["commit", "-qm", text]);
        }
        // Слияние после изменяемого коммита сохраняется.
        git(&dir, &["switch", "-q", "-c", "side", "HEAD~1"]);
        fs::write(dir.join("s.txt"), "s\n").unwrap();
        git(&dir, &["add", "s.txt"]);
        git(&dir, &["commit", "-qm", "s"]);
        git(&dir, &["switch", "-q", "main"]);
        git(
            &dir,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
        );
        let trees = |d: &Path| git(d, &["log", "--format=%T %an %at", "HEAD"]);
        let before = trees(&dir);
        let b = git(&dir, &["rev-parse", "HEAD~2"]);
        assert_eq!(git(&dir, &["log", "-1", "--format=%s", &b]), "b");
        // Незакоммиченные правки: подготовленная и нет.
        fs::write(dir.join("a.txt"), "edited\n").unwrap();
        fs::write(dir.join("c.txt"), "staged\n").unwrap();
        git(&dir, &["add", "c.txt"]);

        let new = reword_commit(&dir, &b, "# комментарий\nНовое\n\nтело\n\n").unwrap();
        assert_ne!(new, b);
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%B", &new]),
            "Новое\n\nтело"
        );
        assert_eq!(git(&dir, &["rev-parse", "HEAD~2"]), new);
        assert_eq!(git(&dir, &["rev-parse", "HEAD^2~1"]), new);
        assert_eq!(trees(&dir), before);
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "merge side");
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "edited\n");
        assert_eq!(git(&dir, &["diff", "--cached", "--name-only"]), "c.txt");

        // Корневой коммит, пустое сообщение, отправленный коммит, не в ветке.
        let new_root = reword_commit(&dir, &root, "root").unwrap();
        assert_eq!(
            git(&dir, &["rev-list", "--max-parents=0", "HEAD"]),
            new_root
        );
        assert_eq!(
            reword_commit(&dir, &new, "  \n# x\n").unwrap_err().code,
            ErrorCode::Invalid
        );
        git(&dir, &["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
        let pushed = git(&dir, &["rev-parse", "HEAD~1"]);
        assert_eq!(
            reword_commit(&dir, &pushed, "x").unwrap_err().code,
            ErrorCode::Invalid
        );
        git(&dir, &["reset", "-q", "--hard"]);
        git(&dir, &["switch", "-q", "-c", "other", &new_root]);
        fs::write(dir.join("o.txt"), "o\n").unwrap();
        git(&dir, &["add", "o.txt"]);
        git(&dir, &["commit", "-qm", "o"]);
        let o = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["switch", "-q", "main"]);
        assert_eq!(
            reword_commit(&dir, &o, "x").unwrap_err().code,
            ErrorCode::Invalid
        );
    }

    #[test]
    fn drop_conflict_stops_rebase() {
        let (_d, dir) = setup();
        fs::write(dir.join("a.txt"), "two\n").unwrap();
        git(&dir, &["commit", "-qam", "two"]);
        let two = git(&dir, &["rev-parse", "HEAD"]);
        fs::write(dir.join("a.txt"), "three\n").unwrap();
        git(&dir, &["commit", "-qam", "three"]);
        // «three» правит ту же строку, что и удаляемый «two», — конфликт, rebase остановился.
        let r = drop_commit(&dir, &two).unwrap();
        assert_eq!(r.stopped, Some(Operation::Rebase));
        control(&dir, Control::Abort).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "three\n");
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
