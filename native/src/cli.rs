//! Argument parsing and the JSON reply shared by both binaries.

use crate::json::Json;
use crate::support::{Fail, Outcome};
use std::io::Read;

pub const MAX_STDIN: u64 = 64 * 1024;

pub struct Args {
    pub positional: Vec<String>,
    pub options: Vec<(String, Option<String>)>,
}

const FLAGS: [&str; 1] = ["--no-wait"];

impl Args {
    pub fn parse(raw: impl IntoIterator<Item = String>) -> Outcome<Args> {
        let mut positional = Vec::new();
        let mut options = Vec::new();
        let mut iter = raw.into_iter();
        while let Some(arg) = iter.next() {
            if let Some(stripped) = arg.strip_prefix("--") {
                if let Some((key, value)) = stripped.split_once('=') {
                    options.push((format!("--{key}"), Some(value.to_string())));
                } else if FLAGS.contains(&arg.as_str()) {
                    options.push((arg, None));
                } else {
                    let value = iter.next().ok_or_else(|| Fail::new("USAGE", format!("{arg} needs a value")))?;
                    options.push((arg, Some(value)));
                }
            } else {
                positional.push(arg);
            }
        }
        Ok(Args { positional, options })
    }

    pub fn value(&self, name: &str) -> Option<&str> {
        self.options.iter().rev().find(|(k, _)| k == name).and_then(|(_, v)| v.as_deref())
    }

    pub fn required(&self, name: &str) -> Outcome<&str> {
        self.value(name).ok_or_else(|| Fail::new("USAGE", format!("{name} is required")))
    }

    pub fn flag(&self, name: &str) -> bool {
        self.options.iter().any(|(k, _)| k == name)
    }

    pub fn command(&self) -> Vec<&str> {
        self.positional.iter().map(String::as_str).collect()
    }
}

/// Reads one JSON object from stdin, at most 64 KiB.
pub fn stdin_json() -> Outcome<Json> {
    let mut text = String::new();
    std::io::stdin()
        .take(MAX_STDIN + 1)
        .read_to_string(&mut text)
        .map_err(|e| Fail::new("REQUEST_INVALID", format!("reading stdin: {e}")))?;
    if text.len() as u64 > MAX_STDIN {
        return Err(Fail::new("REQUEST_INVALID", "stdin is larger than 64 KiB"));
    }
    match Json::parse(&text) {
        Ok(value @ Json::Object(_)) => Ok(value),
        _ => Err(Fail::new("REQUEST_INVALID", "stdin must be one JSON object")),
    }
}

/// Prints the reply and returns the process exit code: 0 for success, 1 for a refusal, 2 for usage.
pub fn reply(result: Outcome<Json>) -> i32 {
    match result {
        Ok(value) => {
            println!("{}", value.dump());
            if value.bool("ok") == Some(false) { 1 } else { 0 }
        }
        Err(failure) => {
            println!("{}", failure.to_json().dump());
            if failure.code == "USAGE" { 2 } else { 1 }
        }
    }
}
