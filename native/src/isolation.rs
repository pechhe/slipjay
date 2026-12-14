//! Proof that a process works only in explicit disposable state, before any side effect.
//!
//! Both binaries take a state root from a flag or their own environment variable. A root is
//! accepted only when it is absolute, lies outside the live and legacy SlipJay namespaces
//! (`~/.slipjay`, `~/.slipway`, `~/.pi`, any path component with those names), and carries the
//! marker that `init` wrote for the same binary. Remotes and repositories must be local paths
//! outside those namespaces too. Anything unproven fails closed.

use crate::json::Json;
use crate::support::{Fail, Outcome, read_json, write_json};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const MARKER: &str = ".slipjay-native-root.json";
const FORBIDDEN_COMPONENTS: [&str; 3] = [".slipjay", ".slipway", ".pi"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum RootKind {
    Client,
    Runner,
}

impl RootKind {
    pub fn name(self) -> &'static str {
        match self {
            RootKind::Client => "client",
            RootKind::Runner => "runner",
        }
    }

    pub fn env(self) -> &'static str {
        match self {
            RootKind::Client => "SLIPJAY_NATIVE_STATE_ROOT",
            RootKind::Runner => "SLIPJAY_NATIVE_RUNNER_ROOT",
        }
    }
}

/// Resolves `path` without requiring it to exist: the nearest existing ancestor is canonicalised.
pub fn resolve(path: &Path) -> Outcome<PathBuf> {
    if !path.is_absolute() {
        return Err(Fail::new("PATH_NOT_ABSOLUTE", format!("{} is not absolute", path.display())));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(Fail::new("PATH_UNSAFE", format!("{} contains '.' or '..'", path.display())));
    }
    let mut existing = path.to_path_buf();
    let mut rest = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else { break };
        rest.push(name.to_os_string());
        if !existing.pop() {
            break;
        }
    }
    let mut resolved =
        fs::canonicalize(&existing).map_err(|e| Fail::new("PATH_UNSAFE", format!("cannot resolve {}: {e}", existing.display())))?;
    for name in rest.iter().rev() {
        resolved.push(name);
    }
    Ok(resolved)
}

fn live_namespaces() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        let home = PathBuf::from(home);
        for name in FORBIDDEN_COMPONENTS {
            out.push(home.join(name));
            if let Ok(real) = fs::canonicalize(home.join(name)) {
                out.push(real);
            }
        }
    }
    out
}

/// Refuses a path in, or containing, live or legacy SlipJay state.
pub fn ensure_outside_live_state(path: &Path, what: &str) -> Outcome<()> {
    let resolved = resolve(path)?;
    for candidate in [path, resolved.as_path()] {
        if candidate.components().any(|c| matches!(c, Component::Normal(n) if FORBIDDEN_COMPONENTS.iter().any(|f| n == *f))) {
            return Err(Fail::new("LIVE_STATE_REFUSED", format!("{what} {} is inside a live or legacy SlipJay namespace", path.display())));
        }
    }
    for live in live_namespaces() {
        if resolved.starts_with(&live) || live.starts_with(&resolved) {
            return Err(Fail::new("LIVE_STATE_REFUSED", format!("{what} {} overlaps {}", path.display(), live.display())));
        }
    }
    Ok(())
}

fn choose_root(flag: Option<&str>, kind: RootKind) -> Outcome<PathBuf> {
    let raw = flag.map(str::to_string).or_else(|| std::env::var(kind.env()).ok().filter(|v| !v.is_empty())).ok_or_else(|| {
        Fail::new("STATE_ROOT_REQUIRED", format!("give --state-root or {} for the disposable {} state", kind.env(), kind.name()))
    })?;
    let path = PathBuf::from(&raw);
    let resolved = resolve(&path)?;
    if resolved.parent().is_none() {
        return Err(Fail::new("STATE_ROOT_UNSAFE", "the filesystem root cannot be a state root"));
    }
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty())
        && let Ok(home) = resolve(Path::new(&home))
        && home.starts_with(&resolved)
    {
        return Err(Fail::new("STATE_ROOT_UNSAFE", format!("{} contains HOME", resolved.display())));
    }
    ensure_outside_live_state(&resolved, "state root")?;
    Ok(resolved)
}

/// The root of an initialised disposable state tree of `kind`, or a refusal with no side effects.
pub fn open_root(flag: Option<&str>, kind: RootKind) -> Outcome<PathBuf> {
    let root = choose_root(flag, kind)?;
    let marker = read_json(&root.join(MARKER)).map_err(|f| Fail::new("STATE_ROOT_UNSAFE", f.reason))?;
    match marker {
        None => Err(Fail::new(
            "STATE_ROOT_UNINITIALISED",
            format!("{} has no {} marker; run init on an empty directory first", root.display(), kind.name()),
        )),
        Some(marker)
            if marker.str("kind") != Some(kind.name()) || marker.bool("disposable") != Some(true) || marker.int("version") != Some(1) =>
        {
            Err(Fail::new("STATE_ROOT_UNSAFE", format!("{} is not a disposable {} root", root.display(), kind.name())))
        }
        Some(_) => Ok(root),
    }
}

/// Initialises a new or empty directory as a disposable root. Repeating it on the same kind is a no-op.
pub fn init_root(flag: Option<&str>, kind: RootKind) -> Outcome<PathBuf> {
    let root = choose_root(flag, kind)?;
    if let Ok(existing) = open_root(Some(&root.to_string_lossy()), kind) {
        return Ok(existing);
    }
    if root.exists() {
        let mut entries = fs::read_dir(&root).map_err(|e| Fail::new("STATE_ROOT_UNSAFE", format!("{}: {e}", root.display())))?;
        if entries.next().is_some() {
            return Err(Fail::new(
                "STATE_ROOT_UNSAFE",
                format!("{} is not empty and is not a disposable {} root", root.display(), kind.name()),
            ));
        }
    }
    fs::create_dir_all(&root).map_err(|e| Fail::new("IO_ERROR", format!("creating {}: {e}", root.display())))?;
    write_json(&root.join(MARKER), &Json::object().with("kind", kind.name()).with("version", 1i64).with("disposable", true))?;
    Ok(root)
}

/// Accepts only a local filesystem remote (an absolute path or a `file://` URL) outside live state.
pub fn local_remote(url: &str) -> Outcome<PathBuf> {
    let path = if let Some(rest) = url.strip_prefix("file://") {
        PathBuf::from(rest)
    } else if url.contains("://") || (!url.starts_with('/') && url.contains(':')) {
        return Err(Fail::new("REMOTE_NOT_LOCAL", format!("{url} is not a local disposable remote")));
    } else {
        PathBuf::from(url)
    };
    if !path.is_absolute() {
        return Err(Fail::new("REMOTE_NOT_LOCAL", format!("{url} is not an absolute local path")));
    }
    ensure_outside_live_state(&path, "remote")?;
    Ok(path)
}
