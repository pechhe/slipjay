//! Failures, durable files, locks, randomness and time shared by the client and the runner.

use crate::json::Json;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// A refusal or failure with a stable machine-readable code.
#[derive(Debug, Clone)]
pub struct Fail {
    pub code: &'static str,
    pub reason: String,
    pub detail: Option<Json>,
}

impl Fail {
    pub fn new(code: &'static str, reason: impl Into<String>) -> Fail {
        Fail { code, reason: reason.into(), detail: None }
    }

    pub fn detail(mut self, detail: Json) -> Fail {
        self.detail = Some(detail);
        self
    }

    pub fn to_json(&self) -> Json {
        let mut out = Json::object().with("ok", false).with("code", self.code).with("reason", &self.reason);
        if let Some(detail) = &self.detail {
            out.set("detail", detail.clone());
        }
        out
    }
}

pub type Outcome<T> = Result<T, Fail>;

pub fn io_fail(context: &str, error: &std::io::Error) -> Fail {
    Fail::new("IO_ERROR", format!("{context}: {error}"))
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX)).unwrap_or(0)
}

/// Unpredictable hex from the operating system's generator.
pub fn random_hex(bytes: usize) -> Outcome<String> {
    use std::fmt::Write as _;
    let mut buffer = vec![0u8; bytes];
    File::open("/dev/urandom").and_then(|mut source| source.read_exact(&mut buffer)).map_err(|e| io_fail("reading /dev/urandom", &e))?;
    Ok(buffer.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    }))
}

fn sync_dir(dir: &Path) -> Outcome<()> {
    File::open(dir).and_then(|handle| handle.sync_all()).map_err(|e| io_fail(&format!("syncing {}", dir.display()), &e))
}

/// Writes a file so that a crash leaves either the old or the new content, never a partial one.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Outcome<()> {
    let dir = path.parent().ok_or_else(|| Fail::new("IO_ERROR", format!("{} has no parent", path.display())))?;
    fs::create_dir_all(dir).map_err(|e| io_fail(&format!("creating {}", dir.display()), &e))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temporary = dir.join(format!(".{name}.{}.{}.tmp", std::process::id(), random_hex(4)?));
    let written = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(io_fail(&format!("writing {}", path.display()), &error));
    }
    sync_dir(dir)
}

pub fn write_json(path: &Path, value: &Json) -> Outcome<()> {
    let mut text = value.dump();
    text.push('\n');
    write_atomic(path, text.as_bytes())
}

/// Reads a JSON file; `Ok(None)` only when it does not exist. Unreadable or malformed state is an error.
pub fn read_json(path: &Path) -> Outcome<Option<Json>> {
    match fs::read_to_string(path) {
        Ok(text) => {
            Json::parse(&text).map(Some).map_err(|e| Fail::new("STATE_UNREADABLE", format!("{} is malformed: {e}", path.display())))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Fail::new("STATE_UNREADABLE", format!("{}: {error}", path.display()))),
    }
}

/// An exclusive advisory lock held until dropped.
pub struct Lock {
    _file: File,
}

pub fn lock(path: &Path) -> Outcome<Lock> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| io_fail(&format!("creating {}", dir.display()), &e))?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|e| io_fail(&format!("opening lock {}", path.display()), &e))?;
    file.lock().map_err(|e| io_fail(&format!("locking {}", path.display()), &e))?;
    Ok(Lock { _file: file })
}

/// Takes the lock only if nobody holds it.
pub fn try_lock(path: &Path) -> Outcome<Option<Lock>> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| io_fail(&format!("creating {}", dir.display()), &e))?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|e| io_fail(&format!("opening lock {}", path.display()), &e))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(Lock { _file: file })),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(io_fail(&format!("locking {}", path.display()), &e)),
    }
}

/// Identifiers that become file names, ref components or JSON keys.
pub fn valid_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && !value.starts_with(['.', '-'])
        && !value.contains("..")
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A test-only interruption point: exit abruptly at `point` when `SLIPJAY_NATIVE_FAULT` names it.
pub fn fault(point: &str) {
    if std::env::var("SLIPJAY_NATIVE_FAULT").is_ok_and(|value| value == point) {
        eprintln!("slipjay-native: injected fault at {point}");
        std::process::exit(86);
    }
}

pub fn path_json(path: &Path) -> Json {
    Json::Str(path.to_string_lossy().into_owned())
}

pub fn join_all(base: &Path, parts: &[&str]) -> PathBuf {
    parts.iter().fold(base.to_path_buf(), |acc, part| acc.join(part))
}
