//! Файл окружения агента (решение 5 плана `docs/plans/agent-chat.md`).
//!
//! Строки `KEY=VALUE`: пустые и `#` пропускаются, `export ` в начале допускается. Значение без
//! кавычек или в двойных кавычках: подстановка `${VAR}` и `$VAR` из строк выше, затем из
//! окружения nakama (нет такой переменной: пусто); в одинарных кавычках: как есть, как в bash.
//! Значения и имена переменных наружу не отдаются: плагин видит только число и ошибку со строкой.

use std::fmt;

/// Ошибка разбора: номер строки (с 1) и причина. Текста строки нет: там может быть секрет.
#[derive(Debug, Clone, PartialEq)]
pub struct ParseError {
    pub line: usize,
    pub reason: &'static str,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "line {}: {}", self.line, self.reason)
    }
}

/// Разобрать текст файла; `outer`: переменная окружения nakama по имени.
pub fn parse(
    text: &str,
    outer: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<(String, String)>, ParseError> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (n, raw) in text.lines().enumerate() {
        let err = |reason| ParseError {
            line: n + 1,
            reason,
        };
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map_or(line, str::trim_start);
        let (key, value) = line.split_once('=').ok_or_else(|| err("no '='"))?;
        let key = key.trim_end();
        if !valid_name(key) {
            return Err(err("bad variable name"));
        }
        let value = value.trim();
        let value = if let Some(inner) = quoted(value, '\'') {
            inner.to_string()
        } else if let Some(inner) = quoted(value, '"') {
            expand(inner, &out, outer)
        } else if value.starts_with(['"', '\'']) {
            return Err(err("unclosed quote"));
        } else {
            expand(value, &out, outer)
        };
        out.push((key.to_string(), value));
    }
    Ok(out)
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn quoted(value: &str, q: char) -> Option<&str> {
    (value.len() >= 2 && value.starts_with(q) && value.ends_with(q))
        .then(|| &value[1..value.len() - 1])
}

fn expand(s: &str, known: &[(String, String)], outer: &dyn Fn(&str) -> Option<String>) -> String {
    let lookup = |name: &str| {
        known
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
            .or_else(|| outer(name))
            .unwrap_or_default()
    };
    let b: Vec<char> = s.chars().collect();
    let (mut i, mut out) = (0, String::new());
    while i < b.len() {
        if b[i] == '$'
            && b.get(i + 1) == Some(&'{')
            && let Some(end) = b[i + 2..].iter().position(|&c| c == '}')
        {
            out.push_str(&lookup(&b[i + 2..i + 2 + end].iter().collect::<String>()));
            i += end + 3;
            continue;
        }
        if b[i] == '$'
            && b.get(i + 1)
                .is_some_and(|c| c.is_ascii_alphabetic() || *c == '_')
        {
            let mut j = i + 1;
            while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == '_') {
                j += 1;
            }
            out.push_str(&lookup(&b[i + 1..j].iter().collect::<String>()));
            i = j;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outer(name: &str) -> Option<String> {
        (name == "HOME").then(|| "/home/u".to_string())
    }

    #[test]
    fn forms_of_lines() {
        let text = "# комментарий\n\nexport A=1\nB=\"two words\"\nC='${A} as is'\nD=$A-${B}\nE=${HOME}/x\nF=$MISSING.\nG=\n";
        let got = parse(text, &outer).unwrap();
        let get = |k: &str| got.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("A"), Some("1"));
        assert_eq!(get("B"), Some("two words"));
        assert_eq!(get("C"), Some("${A} as is"));
        assert_eq!(get("D"), Some("1-two words"));
        assert_eq!(get("E"), Some("/home/u/x"));
        assert_eq!(get("F"), Some("."));
        assert_eq!(get("G"), Some(""));
    }

    #[test]
    fn token_from_other_variable() {
        // Как в `~/.config/claude-code/env`: вторая переменная ссылается на первую.
        let text =
            "CLAUDE_CODE_OAUTH_TOKEN=abc\nANTHROPIC_OAUTH_TOKEN=\"${CLAUDE_CODE_OAUTH_TOKEN}\"\n";
        let got = parse(text, &outer).unwrap();
        assert_eq!(got[1], ("ANTHROPIC_OAUTH_TOKEN".into(), "abc".into()));
    }

    #[test]
    fn errors_name_the_line_without_text() {
        assert_eq!(
            parse("A=1\njunk\n", &outer).unwrap_err(),
            ParseError {
                line: 2,
                reason: "no '='"
            }
        );
        assert_eq!(
            parse("1A=x", &outer).unwrap_err().reason,
            "bad variable name"
        );
        assert_eq!(
            parse("A=\"open", &outer).unwrap_err().reason,
            "unclosed quote"
        );
        assert_eq!(
            parse("A=\"open", &outer).unwrap_err().to_string(),
            "line 1: unclosed quote"
        );
    }
}
