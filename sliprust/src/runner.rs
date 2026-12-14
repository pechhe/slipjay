//! Serialized local merge-queue runner.
//!
//! For each configured repository:
//! 1. Hold a single per-repo advisory lock (File::try_lock).
//! 2. Poll refs/sliprust/queue/* in FIFO order (by monotonic timestamp ID).
//! 3. Fetch latest integration branch + queued commit into a persistent mirror.
//! 4. Rebase the queued commit onto latest integration in a disposable scratch worktree.
//! 5. Load slipjay.json from the integration branch and run local checks.
//! 6. Atomically push to integration with --force-with-lease=refs/heads/<branch>:<base_sha>.
//!    If integration moved while checks ran, retry against the new tip.
//! 7. Publish result JSON to refs/sliprust/result/<id> and delete refs/sliprust/queue/<id>.

use crate::checks;
use crate::config::{RepoEntry, RepoPolicy};
use crate::git;
use crate::json::Json;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_ADVANCE_RETRIES: usize = 3;
const RESULT_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug)]
pub struct RunnerOptions {
    pub state_root: PathBuf,
    pub check_timeout: Duration,
    pub prune_results: bool,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn is_safe_branch(branch: &str) -> bool {
    if branch.is_empty()
        || branch.len() > 128
        || branch.starts_with('-')
        || branch.starts_with('/')
        || branch.starts_with('.')
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch.ends_with(".lock")
        || branch.contains("..")
        || branch.contains("//")
        || branch.contains("@{")
        || branch.contains("/.")
    {
        return false;
    }
    branch
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '.'))
}

pub fn format_queue_ref(id: &str, target_branch: &str, default_branch: &str) -> String {
    if target_branch == default_branch {
        format!("refs/sliprust/queue/{id}")
    } else {
        format!("refs/sliprust/queue/{id}--into/{target_branch}")
    }
}

/// Parses refs/sliprust/queue/<id> or refs/sliprust/queue/<id>--into/<branch> into (id, target_branch).
pub fn parse_queue_ref(full_ref: &str, default_branch: &str) -> Option<(String, String)> {
    let rest = full_ref.strip_prefix("refs/sliprust/queue/")?;
    if let Some((id, target)) = rest.split_once("--into/") {
        if is_safe_id(id) && is_safe_branch(target) {
            return Some((id.to_string(), target.to_string()));
        }
        return None;
    }
    if is_safe_id(rest) {
        Some((rest.to_string(), default_branch.to_string()))
    } else {
        None
    }
}

pub fn generate_queue_id() -> Result<String, String> {
    let mut bytes = [0u8; 4];
    let mut f = fs::File::open("/dev/urandom").map_err(|e| format!("opening /dev/urandom: {e}"))?;
    std::io::Read::read_exact(&mut f, &mut bytes).map_err(|e| format!("reading /dev/urandom: {e}"))?;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    // 13-digit zero-padded epoch ms ensures lexicographic sort == chronological FIFO order.
    Ok(format!("{:013}-{hex}", now_ms()))
}

/// Processes all currently queued items for repo (in FIFO order). Returns the number of items handled.
pub fn drain_repo(repo: &RepoEntry, opts: &RunnerOptions) -> Result<usize, String> {
    fs::create_dir_all(opts.state_root.join("locks")).map_err(|e| format!("creating locks dir: {e}"))?;
    let lock_path = opts.state_root.join("locks").join(format!("{}.lock", repo.name));
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("opening lock {}: {e}", lock_path.display()))?;
    if lock_file.try_lock().is_err() {
        return Ok(0);
    }

    let queued = git::ls_remote(None, &repo.url, "refs/sliprust/queue/*")?;
    let mut handled = 0;
    for (queued_sha, full_ref) in queued {
        let Some((id, target_branch)) = parse_queue_ref(&full_ref, &repo.branch) else {
            continue;
        };
        process_item(repo, &id, &full_ref, &target_branch, &queued_sha, opts)?;
        handled += 1;
    }

    if opts.prune_results && handled > 0 {
        let _ = prune_old_results(repo, opts);
    }
    Ok(handled)
}

fn ensure_mirror(repo: &RepoEntry, opts: &RunnerOptions) -> Result<PathBuf, String> {
    let mirrors = opts.state_root.join("mirrors");
    fs::create_dir_all(&mirrors).map_err(|e| format!("creating mirrors dir: {e}"))?;
    let mirror = mirrors.join(format!("{}.git", repo.name));
    if !mirror.join("HEAD").is_file() {
        let _ = fs::remove_dir_all(&mirror);
        git::ok(None, &["init", "--bare", "--quiet", &mirror.to_string_lossy()])?;
    }
    Ok(mirror)
}

fn process_item(
    repo: &RepoEntry,
    id: &str,
    queue_ref: &str,
    target_branch: &str,
    queued_sha: &str,
    opts: &RunnerOptions,
) -> Result<(), String> {
    let started = Instant::now();
    let mirror = ensure_mirror(repo, opts)?;

    // If a prior run already published the result ref and crashed before deleting the queue ref,
    // just delete the stale queue ref and move on.
    let existing = git::ls_remote(None, &repo.url, &format!("refs/sliprust/result/{id}"))?;
    if !existing.is_empty() {
        let _ = git::run(Some(&mirror), &["push", &repo.url, &format!(":{queue_ref}")]);
        clear_inflight(&opts.state_root, &repo.name);
        return Ok(());
    }

    let policy_branch = &repo.branch;
    let mut attempt = 0usize;

    loop {
        attempt += 1;
        let policy_refspec = format!("+refs/heads/{policy_branch}:refs/remotes/origin/{policy_branch}");
        let queue_refspec = format!("+{queue_ref}:{queue_ref}");
        git::ok(Some(&mirror), &["fetch", "--no-tags", "--quiet", &repo.url, &policy_refspec, &queue_refspec])?;
        let policy_sha = git::ok(Some(&mirror), &["rev-parse", &format!("refs/remotes/origin/{policy_branch}")])?;

        let base_sha = if target_branch == policy_branch {
            policy_sha.clone()
        } else {
            let target_refspec = format!("+refs/heads/{target_branch}:refs/remotes/origin/{target_branch}");
            let fetched = git::run(Some(&mirror), &["fetch", "--no-tags", "--quiet", &repo.url, &target_refspec])?;
            if !fetched.ok() {
                let res = Json::object()
                    .with("ok", false)
                    .with("outcome", "failed")
                    .with("id", id)
                    .with("branch", target_branch)
                    .with("reason", format!("target branch '{target_branch}' could not be fetched: {}", fetched.combined()))
                    .with("durationMs", started.elapsed().as_millis() as u64);
                git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
                clear_inflight(&opts.state_root, &repo.name);
                return Ok(());
            }
            git::ok(Some(&mirror), &["rev-parse", &format!("refs/remotes/origin/{target_branch}")])?
        };

        // Crash-after-push recovery: if we recorded an inflight candidate for this exact id and
        // it is now on origin/<target_branch>, publish the result without re-landing!
        if let Some(prev_candidate) = load_inflight(&opts.state_root, &repo.name, id)
            && git::is_ancestor(&mirror, &prev_candidate, &base_sha).unwrap_or(false)
        {
            let res = Json::object()
                .with("ok", true)
                .with("outcome", "published")
                .with("id", id)
                .with("branch", target_branch)
                .with("landedSha", &prev_candidate)
                .with("baseSha", &base_sha)
                .with("recovered", true)
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        // Already an ancestor of target branch? No-op success.
        if git::is_ancestor(&mirror, queued_sha, &base_sha)? {
            let res = Json::object()
                .with("ok", true)
                .with("outcome", "published")
                .with("id", id)
                .with("branch", target_branch)
                .with("landedSha", &base_sha)
                .with("baseSha", &base_sha)
                .with("alreadyLanded", true)
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        // Load slipjay.json strictly from the trusted default integration branch (never from a group branch or candidate).
        let policy = match git::run(Some(&mirror), &["show", &format!("{policy_sha}:slipjay.json")])? {
            out if out.ok() => RepoPolicy::parse(&out.stdout)?,
            _ => RepoPolicy::default(),
        };

        let worktree = prepare_warm_worktree(&mirror, &opts.state_root, &repo.name, queued_sha)?;

        let rebase = git::run(
            Some(&worktree),
            &[
                "-c", "user.name=sliprust",
                "-c", "user.email=sliprust@localhost",
                "rebase",
                &base_sha,
            ],
        )?;
        if !rebase.ok() {
            let conflicts = git::run(Some(&worktree), &["diff", "--name-only", "--diff-filter=U"])
                .map(|o| o.stdout.trim().to_string())
                .unwrap_or_default();
            let _ = git::run(Some(&worktree), &["rebase", "--abort"]);
            let res = Json::object()
                .with("ok", false)
                .with("outcome", "conflict")
                .with("id", id)
                .with("branch", target_branch)
                .with("baseSha", &base_sha)
                .with("conflicts", conflicts)
                .with("reason", rebase.combined())
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        let candidate_sha = git::ok(Some(&worktree), &["rev-parse", "HEAD"])?;
        if candidate_sha == base_sha {
            let res = Json::object()
                .with("ok", true)
                .with("outcome", "published")
                .with("id", id)
                .with("branch", target_branch)
                .with("landedSha", &base_sha)
                .with("baseSha", &base_sha)
                .with("alreadyLanded", true)
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        // Light landing path bypass (e.g. docs-only edits when configured in slipjay.json).
        let is_light = is_light_landing(&worktree, &base_sha, &candidate_sha, &policy.light_landing_paths)?;
        let cargo_target = opts.state_root.join("cargo-target").join(&repo.name);
        if !is_light
            && let Err(failure) = checks::run_all(
                &worktree,
                &policy.checks,
                opts.check_timeout,
                &base_sha,
                &candidate_sha,
                Some(&cargo_target),
            )
        {
            let res = Json::object()
                .with("ok", false)
                .with("outcome", "failed")
                .with("id", id)
                .with("branch", target_branch)
                .with("baseSha", &base_sha)
                .with("candidateSha", &candidate_sha)
                .with("failedStep", failure.step)
                .with("exitCode", failure.exit_code)
                .with("timedOut", failure.timed_out)
                .with("output", failure.output)
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        // Persist inflight candidate before push so a crash right after push reconciles cleanly.
        save_inflight(&opts.state_root, &repo.name, id, &candidate_sha)?;

        // Compare-and-swap push: succeeds ONLY if remote target branch is still at base_sha.
        let lease = format!("--force-with-lease=refs/heads/{target_branch}:{base_sha}");
        let push = git::run(
            Some(&worktree),
            &["push", &repo.url, &lease, &format!("{candidate_sha}:refs/heads/{target_branch}")],
        )?;

        if push.ok() {
            let res = Json::object()
                .with("ok", true)
                .with("outcome", "published")
                .with("id", id)
                .with("branch", target_branch)
                .with("landedSha", &candidate_sha)
                .with("baseSha", &base_sha)
                .with("lightLanding", is_light)
                .with("attempts", attempt)
                .with("durationMs", started.elapsed().as_millis() as u64);
            git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
            clear_inflight(&opts.state_root, &repo.name);
            return Ok(());
        }

        // If remote target branch moved during verification, retry cleanly up to MAX_ADVANCE_RETRIES.
        if attempt < MAX_ADVANCE_RETRIES {
            clear_inflight(&opts.state_root, &repo.name);
            continue;
        }

        let res = Json::object()
            .with("ok", false)
            .with("outcome", "push_failed")
            .with("id", id)
            .with("branch", target_branch)
            .with("baseSha", &base_sha)
            .with("candidateSha", &candidate_sha)
            .with("attempts", attempt)
            .with("reason", push.combined())
            .with("durationMs", started.elapsed().as_millis() as u64);
        git::push_result_and_dequeue(&mirror, &repo.url, id, &res.dump(), Some(queue_ref))?;
        clear_inflight(&opts.state_root, &repo.name);
        return Ok(());
    }
}

/// Keeps one warm scratch worktree per repo across runs so gitignored dependency caches
/// (node_modules, .svelte-kit, .build) stay hot while tracked & untracked files are reset cleanly.
fn prepare_warm_worktree(mirror: &Path, state_root: &Path, name: &str, commit: &str) -> Result<PathBuf, String> {
    let work_dir = state_root.join("work");
    fs::create_dir_all(&work_dir).map_err(|e| format!("creating work dir: {e}"))?;
    let worktree = work_dir.join(name);
    if worktree.join(".git").exists() {
        let _ = git::run(Some(&worktree), &["rebase", "--abort"]);
        let _ = git::run(Some(&worktree), &["merge", "--abort"]);
        if git::run(Some(&worktree), &["checkout", "--detach", "--force", commit])
            .is_ok_and(|o| o.ok())
            && git::run(Some(&worktree), &["reset", "--hard", commit]).is_ok_and(|o| o.ok())
            && git::run(Some(&worktree), &["clean", "-fd"]).is_ok_and(|o| o.ok())
        {
            return Ok(worktree);
        }
    }
    let _ = git::run(Some(mirror), &["worktree", "remove", "--force", &worktree.to_string_lossy()]);
    let _ = fs::remove_dir_all(&worktree);
    let _ = git::run(Some(mirror), &["worktree", "prune"]);
    git::ok(
        Some(mirror),
        &["worktree", "add", "--detach", "--force", &worktree.to_string_lossy(), commit],
    )?;
    Ok(worktree)
}

fn is_light_landing(worktree: &Path, base: &str, candidate: &str, prefixes: &[String]) -> Result<bool, String> {
    if prefixes.is_empty() {
        return Ok(false);
    }
    let diff = git::ok(Some(worktree), &["diff", "--name-only", &format!("{base}..{candidate}")])?;
    let files: Vec<&str> = diff.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if files.is_empty() {
        return Ok(false);
    }
    Ok(files.iter().all(|f| {
        prefixes.iter().any(|p| {
            let trimmed = p.trim_end_matches('/');
            *f == trimmed || f.starts_with(&format!("{trimmed}/"))
        })
    }))
}

fn inflight_path(state_root: &Path, name: &str) -> PathBuf {
    state_root.join("inflight").join(format!("{name}.json"))
}

fn save_inflight(state_root: &Path, name: &str, id: &str, candidate_sha: &str) -> Result<(), String> {
    let dir = state_root.join("inflight");
    fs::create_dir_all(&dir).map_err(|e| format!("creating inflight dir: {e}"))?;
    let path = inflight_path(state_root, name);
    let doc = Json::object().with("id", id).with("candidateSha", candidate_sha);
    fs::write(&path, format!("{}\n", doc.dump())).map_err(|e| format!("writing {}: {e}", path.display()))
}

fn load_inflight(state_root: &Path, name: &str, id: &str) -> Option<String> {
    let text = fs::read_to_string(inflight_path(state_root, name)).ok()?;
    let doc = Json::parse(&text).ok()?;
    if doc.str("id") == Some(id) {
        doc.str("candidateSha").map(str::to_string)
    } else {
        None
    }
}

fn clear_inflight(state_root: &Path, name: &str) {
    let _ = fs::remove_file(inflight_path(state_root, name));
}

fn prune_old_results(repo: &RepoEntry, opts: &RunnerOptions) -> Result<(), String> {
    let cutoff = now_ms().saturating_sub(RESULT_RETENTION_MS);
    let results = git::ls_remote(None, &repo.url, "refs/sliprust/result/*")?;
    let mut to_delete = Vec::new();
    for (_, full_ref) in results {
        let Some(id) = full_ref.strip_prefix("refs/sliprust/result/") else {
            continue;
        };
        let Some((ts_str, _)) = id.split_once('-') else {
            continue;
        };
        if let Ok(ts) = ts_str.parse::<u64>()
            && ts < cutoff
        {
            to_delete.push(format!(":{full_ref}"));
        }
    }
    if to_delete.is_empty() {
        return Ok(());
    }
    let mirror = ensure_mirror(repo, opts)?;
    let mut args = vec!["push", &repo.url];
    for d in &to_delete {
        args.push(d);
    }
    let _ = git::run(Some(&mirror), &args);
    Ok(())
}
