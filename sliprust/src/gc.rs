//! Safe worktree & build-cache garbage collector (sliprust gc).
//!
//! - Removes secondary Git worktrees that are clean, have no live process inside them, and whose
//!   HEAD is already an ancestor of origin/<branch> (covering both landed worktrees and untouched
//!   zero-commit worktrees).
//! - For older unmerged/dirty idle worktrees, optionally prunes only regenerable cache directories
//!   (node_modules, .build, .svelte-kit, target, .turbo, .vite) without touching source files.

use crate::git;
use crate::json::Json;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const CACHE_DIRS: &[&str] = &["node_modules", ".build", ".svelte-kit", "target", ".turbo", ".vite"];

#[derive(Clone, Debug)]
pub struct GcOptions {
    pub repo: PathBuf,
    pub remote: String,
    pub branch: String,
    pub prune_cache_days: Option<u64>,
    pub dry_run: bool,
}

#[derive(Clone, Debug)]
struct WorktreeEntry {
    path: PathBuf,
    branch: Option<String>,
}

pub fn run(opts: &GcOptions) -> Result<Json, String> {
    let main_canon = fs::canonicalize(&opts.repo).unwrap_or_else(|_| opts.repo.clone());
    let cwd_canon = std::env::current_dir().ok().and_then(|p| fs::canonicalize(p).ok());

    git::ok(Some(&main_canon), &["fetch", "--no-tags", "--quiet", &opts.remote, &opts.branch])?;
    let target_tip = git::ok(Some(&main_canon), &["rev-parse", "FETCH_HEAD"])?;

    let porcelain = git::ok(Some(&main_canon), &["worktree", "list", "--porcelain"])?;
    let entries = parse_worktrees(&porcelain);

    let mut removed_worktrees: Vec<Json> = Vec::new();
    let mut pruned_caches: Vec<Json> = Vec::new();
    let mut skipped: Vec<Json> = Vec::new();
    let mut bytes_freed: u64 = 0;

    for (idx, wt) in entries.iter().enumerate() {
        // Entry 0 is always the primary repository checkout — never touch it!
        if idx == 0 {
            continue;
        }
        let wt_canon = fs::canonicalize(&wt.path).unwrap_or_else(|_| wt.path.clone());
        if wt_canon == main_canon {
            continue;
        }
        if cwd_canon.as_ref().is_some_and(|c| c.starts_with(&wt_canon)) {
            skipped.push(Json::object().with("path", wt_canon.to_string_lossy().as_ref()).with("reason", "current_cwd"));
            continue;
        }
        if !wt_canon.exists() {
            if !opts.dry_run {
                let _ = git::run(Some(&main_canon), &["worktree", "prune"]);
            }
            continue;
        }
        if has_live_holder(&wt_canon) {
            skipped.push(Json::object().with("path", wt_canon.to_string_lossy().as_ref()).with("reason", "live_process"));
            continue;
        }

        let dirty = git::run(Some(&wt_canon), &["status", "--porcelain"])
            .map(|o| !o.ok() || !o.stdout.trim().is_empty())
            .unwrap_or(true);
        let head = git::ok(Some(&wt_canon), &["rev-parse", "HEAD"]).ok();
        let merged = head
            .as_deref()
            .and_then(|h| git::is_ancestor(&main_canon, h, &target_tip).ok())
            .unwrap_or(false);

        if !dirty && merged {
            let size = dir_size(&wt_canon);
            if !opts.dry_run {
                git::ok(Some(&main_canon), &["worktree", "remove", &wt_canon.to_string_lossy()])?;
                if let Some(br) = &wt.branch {
                    let _ = git::run(Some(&main_canon), &["branch", "-d", br]);
                }
            }
            bytes_freed = bytes_freed.saturating_add(size);
            removed_worktrees.push(
                Json::object()
                    .with("path", wt_canon.to_string_lossy().as_ref())
                    .with("branch", wt.branch.clone())
                    .with("bytes", size),
            );
            continue;
        }

        // Unmerged or dirty idle worktree: optionally prune heavy regenerable caches only.
        if let Some(days) = opts.prune_cache_days
            && is_older_than(&wt_canon, Duration::from_secs(days.saturating_mul(86_400)))
        {
            let mut freed_here = 0u64;
            let mut dirs_here = Vec::new();
            for name in CACHE_DIRS {
                let candidate = wt_canon.join(name);
                if candidate.is_dir() && !candidate.is_symlink() {
                    let sz = dir_size(&candidate);
                    if !opts.dry_run {
                        let _ = fs::remove_dir_all(&candidate);
                    }
                    freed_here = freed_here.saturating_add(sz);
                    dirs_here.push(Json::from(*name));
                }
            }
            if !dirs_here.is_empty() {
                bytes_freed = bytes_freed.saturating_add(freed_here);
                pruned_caches.push(
                    Json::object()
                        .with("path", wt_canon.to_string_lossy().as_ref())
                        .with("dirs", dirs_here)
                        .with("bytes", freed_here),
                );
                continue;
            }
        }

        let reason = if dirty { "dirty" } else { "unmerged" };
        skipped.push(Json::object().with("path", wt_canon.to_string_lossy().as_ref()).with("reason", reason));
    }

    Ok(Json::object()
        .with("ok", true)
        .with("dryRun", opts.dry_run)
        .with("removedWorktrees", removed_worktrees)
        .with("prunedCaches", pruned_caches)
        .with("bytesFreed", bytes_freed)
        .with("skipped", skipped))
}

fn parse_worktrees(porcelain: &str) -> Vec<WorktreeEntry> {
    let mut out = Vec::new();
    let mut cur_path: Option<PathBuf> = None;
    let mut cur_branch: Option<String> = None;
    for line in porcelain.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            if let Some(path) = cur_path.take() {
                out.push(WorktreeEntry { path, branch: cur_branch.take() });
            }
            continue;
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            cur_path = Some(PathBuf::from(p.trim()));
        } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
            cur_branch = Some(b.trim().to_string());
        }
    }
    out
}

/// Lightweight best-effort check for live own-UID processes with cwd inside dir (Linux /proc).
fn has_live_holder(dir: &Path) -> bool {
    let me = std::process::id().to_string();
    let Ok(entries) = fs::read_dir("/proc") else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == me || !name.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if let Ok(cwd) = fs::read_link(entry.path().join("cwd"))
            && cwd.starts_with(dir)
        {
            return true;
        }
    }
    false
}

fn is_older_than(path: &Path, age: Duration) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    SystemTime::now().duration_since(modified).is_ok_and(|d| d >= age)
}

fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.is_dir() {
                total = total.saturating_add(dir_size(&p));
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}
