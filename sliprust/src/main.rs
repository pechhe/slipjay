#![forbid(unsafe_code)]

use sliprust::config::{RepoEntry, RepoPolicy, default_state_root, load_repos, sanitize_name, save_repos};
use sliprust::deploy::{self, DeployOptions};
use sliprust::gc::{self, GcOptions};
use sliprust::git;
use sliprust::json::Json;
use sliprust::runner::{self, RunnerOptions};
use std::path::PathBuf;
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match dispatch(&args) {
        Ok(code) => code,
        Err(msg) => {
            let err = Json::object().with("ok", false).with("error", msg);
            eprintln!("{}", err.dump());
            ExitCode::FAILURE
        }
    }
}

fn dispatch(args: &[String]) -> Result<ExitCode, String> {
    let Some(cmd) = args.first().map(String::as_str) else {
        print_usage();
        return Ok(ExitCode::FAILURE);
    };
    let rest = &args[1..];
    match cmd {
        "land" => cmd_land(rest),
        "status" => cmd_status(rest),
        "queue" => cmd_queue(rest),
        "runner" => cmd_runner(rest),
        "repo" => cmd_repo(rest),
        "gc" => cmd_gc(rest),
        "deploy" => cmd_deploy(rest),
        "-h" | "--help" | "help" => {
            print_usage();
            Ok(ExitCode::SUCCESS)
        }
        other => Err(format!("unknown command '{other}' (try 'sliprust --help')")),
    }
}

fn print_usage() {
    eprintln!(
        "sliprust — tiny local Git merge-queue runner\n\
         \n\
         Commands:\n\
           sliprust land [--repo DIR] [--remote NAME] [--into BRANCH] [--no-wait] [--timeout SECS]\n\
           sliprust status <ID> [--repo DIR] [--remote NAME]\n\
           sliprust queue [--repo DIR] [--remote NAME]\n\
           sliprust runner [--state-root DIR] [--once] [--poll-ms MS] [--check-timeout SECS] [--repo URL[#BRANCH]]...\n\
           sliprust repo add <URL> [--name NAME] [--branch BRANCH] [--state-root DIR]\n\
           sliprust repo list [--state-root DIR]\n\
           sliprust repo remove <NAME> [--state-root DIR]\n\
           sliprust gc [--repo DIR] [--remote NAME] [--branch BRANCH] [--prune-cache-days N] [--dry-run]\n\
           sliprust deploy [--repo DIR] [--env NAME] [--commit SHA] [--tag TAG] [--dry-run]"
    );
}

fn flag_val(args: &[String], name: &str) -> Result<Option<String>, String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let val = args.get(i + 1).ok_or_else(|| format!("{name} requires a value"))?;
            return Ok(Some(val.clone()));
        }
        i += 1;
    }
    Ok(None)
}

fn flag_vals(args: &[String], name: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let val = args.get(i + 1).ok_or_else(|| format!("{name} requires a value"))?;
            out.push(val.clone());
            i += 2;
        } else {
            i += 1;
        }
    }
    Ok(out)
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn cmd_land(args: &[String]) -> Result<ExitCode, String> {
    let repo = PathBuf::from(flag_val(args, "--repo")?.unwrap_or_else(|| ".".to_string()));
    let policy = RepoPolicy::load_from_worktree(&repo)?;
    let remote = flag_val(args, "--remote")?.unwrap_or(policy.remote);
    let default_branch = policy.integration_branch;
    let target_branch = match flag_val(args, "--into")? {
        Some(b) => b,
        None => flag_val(args, "--branch")?.unwrap_or_else(|| default_branch.clone()),
    };
    if !runner::is_safe_branch(&target_branch) {
        return Err(format!("invalid target branch '{target_branch}'"));
    }
    let no_wait = has_flag(args, "--no-wait");
    let timeout_secs: u64 = flag_val(args, "--timeout")?
        .map(|s| s.parse().map_err(|_| format!("invalid --timeout '{s}'")))
        .transpose()?
        .unwrap_or(600);

    // Refuse dirty worktrees so uncommitted edits are never silently left behind.
    let dirty = git::ok(Some(&repo), &["status", "--porcelain"])?;
    if !dirty.is_empty() {
        return Err("working tree has uncommitted changes; commit or stash before running sliprust land".to_string());
    }

    let head = git::ok(Some(&repo), &["rev-parse", "HEAD"])?;
    git::ok(Some(&repo), &["fetch", "--no-tags", "--quiet", &remote, &target_branch])?;
    let remote_tip = git::ok(Some(&repo), &["rev-parse", "FETCH_HEAD"])?;
    if git::is_ancestor(&repo, &head, &remote_tip)? {
        let out = Json::object()
            .with("ok", true)
            .with("outcome", "already_landed")
            .with("branch", &target_branch)
            .with("commit", &head)
            .with("baseSha", &remote_tip);
        println!("{}", out.dump());
        return Ok(ExitCode::SUCCESS);
    }

    let id = runner::generate_queue_id()?;
    let remote_queue_ref = runner::format_queue_ref(&id, &target_branch, &default_branch);
    git::ok(Some(&repo), &["push", &remote, &format!("{head}:{remote_queue_ref}")])?;

    if no_wait {
        let out = Json::object()
            .with("ok", true)
            .with("outcome", "queued")
            .with("id", &id)
            .with("commit", &head)
            .with("branch", &target_branch);
        println!("{}", out.dump());
        return Ok(ExitCode::SUCCESS);
    }

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        if let Some(body) = git::fetch_result(&repo, &remote, &id)? {
            println!("{body}");
            let ok = Json::parse(&body).ok().and_then(|j| j.bool("ok")).unwrap_or(false);
            return Ok(if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE });
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for sliprust result for {id} after {timeout_secs}s"));
        }
        thread::sleep(Duration::from_millis(500));
    }
}

fn cmd_status(args: &[String]) -> Result<ExitCode, String> {
    let Some(id) = args.first().filter(|a| !a.starts_with('-')) else {
        return Err("usage: sliprust status <ID> [--repo DIR] [--remote NAME]".to_string());
    };
    if !runner::is_safe_id(id) {
        return Err(format!("invalid queue id '{id}'"));
    }
    let rest = &args[1..];
    let repo = PathBuf::from(flag_val(rest, "--repo")?.unwrap_or_else(|| ".".to_string()));
    let policy = RepoPolicy::load_from_worktree(&repo)?;
    let remote = flag_val(rest, "--remote")?.unwrap_or(policy.remote);

    if let Some(body) = git::fetch_result(&repo, &remote, id)? {
        println!("{body}");
        let ok = Json::parse(&body).ok().and_then(|j| j.bool("ok")).unwrap_or(false);
        return Ok(if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE });
    }
    let queued = git::ls_remote(Some(&repo), &remote, "refs/sliprust/queue/*")?;
    if let Some((_, full_ref)) = queued
        .into_iter()
        .find(|(_, r)| runner::parse_queue_ref(r, &policy.integration_branch).is_some_and(|(parsed_id, _)| parsed_id == *id))
    {
        let (_, branch) = runner::parse_queue_ref(&full_ref, &policy.integration_branch).unwrap();
        let out = Json::object().with("ok", true).with("outcome", "queued").with("id", id).with("branch", branch);
        println!("{}", out.dump());
        return Ok(ExitCode::SUCCESS);
    }
    let out = Json::object().with("ok", false).with("outcome", "not_found").with("id", id);
    println!("{}", out.dump());
    Ok(ExitCode::FAILURE)
}

fn cmd_queue(args: &[String]) -> Result<ExitCode, String> {
    let repo = PathBuf::from(flag_val(args, "--repo")?.unwrap_or_else(|| ".".to_string()));
    let policy = RepoPolicy::load_from_worktree(&repo)?;
    let remote = flag_val(args, "--remote")?.unwrap_or(policy.remote);
    let queued = git::ls_remote(Some(&repo), &remote, "refs/sliprust/queue/*")?;
    let items: Vec<Json> = queued
        .into_iter()
        .filter_map(|(sha, r)| {
            let (id, branch) = runner::parse_queue_ref(&r, &policy.integration_branch)?;
            Some(Json::object().with("id", id).with("branch", branch).with("commit", sha))
        })
        .collect();
    println!("{}", Json::object().with("ok", true).with("queued", items).dump());
    Ok(ExitCode::SUCCESS)
}

fn cmd_runner(args: &[String]) -> Result<ExitCode, String> {
    let state_root = flag_val(args, "--state-root")?.map(PathBuf::from).unwrap_or_else(default_state_root);
    let once = has_flag(args, "--once");
    let poll_ms: u64 = flag_val(args, "--poll-ms")?
        .map(|s| s.parse().map_err(|_| format!("invalid --poll-ms '{s}'")))
        .transpose()?
        .unwrap_or(2000);
    let check_timeout_secs: u64 = flag_val(args, "--check-timeout")?
        .map(|s| s.parse().map_err(|_| format!("invalid --check-timeout '{s}'")))
        .transpose()?
        .unwrap_or(600);
    let cli_repos: Vec<RepoEntry> = flag_vals(args, "--repo")?
        .into_iter()
        .enumerate()
        .map(|(i, spec)| {
            let (url, branch) = match spec.rsplit_once('#') {
                Some((u, b)) if !b.is_empty() => (u.to_string(), b.to_string()),
                _ => (spec, "main".to_string()),
            };
            RepoEntry { name: format!("{}-{i}", sanitize_name(&url)), url, branch }
        })
        .collect();

    let opts = RunnerOptions {
        state_root: state_root.clone(),
        check_timeout: Duration::from_secs(check_timeout_secs),
        prune_results: true,
    };

    loop {
        let mut repos = load_repos(&state_root)?;
        repos.extend(cli_repos.iter().cloned());
        let mut total_handled = 0usize;
        for repo in &repos {
            match runner::drain_repo(repo, &opts) {
                Ok(n) => total_handled += n,
                Err(e) => eprintln!("sliprust runner error ({}): {e}", repo.name),
            }
        }
        if once {
            let out = Json::object().with("ok", true).with("handled", total_handled);
            println!("{}", out.dump());
            return Ok(ExitCode::SUCCESS);
        }
        if total_handled == 0 {
            thread::sleep(Duration::from_millis(poll_ms));
        }
    }
}

fn cmd_repo(args: &[String]) -> Result<ExitCode, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("usage: sliprust repo <add|list|remove> ...".to_string());
    };
    let rest = &args[1..];
    let state_root = flag_val(rest, "--state-root")?.map(PathBuf::from).unwrap_or_else(default_state_root);
    match sub {
        "add" => {
            let Some(url) = rest.first().filter(|a| !a.starts_with('-')) else {
                return Err("usage: sliprust repo add <URL> [--name NAME] [--branch BRANCH]".to_string());
            };
            let name = sanitize_name(&flag_val(rest, "--name")?.unwrap_or_else(|| url.clone()));
            let branch = flag_val(rest, "--branch")?.unwrap_or_else(|| "main".to_string());
            let mut repos = load_repos(&state_root)?;
            repos.retain(|r| r.name != name);
            repos.push(RepoEntry { name: name.clone(), url: url.clone(), branch: branch.clone() });
            save_repos(&state_root, &repos)?;
            let out = Json::object()
                .with("ok", true)
                .with("name", name)
                .with("url", url)
                .with("branch", branch);
            println!("{}", out.dump());
            Ok(ExitCode::SUCCESS)
        }
        "list" => {
            let repos = load_repos(&state_root)?;
            let items: Vec<Json> = repos
                .into_iter()
                .map(|r| Json::object().with("name", r.name).with("url", r.url).with("branch", r.branch))
                .collect();
            println!("{}", Json::object().with("ok", true).with("repos", items).dump());
            Ok(ExitCode::SUCCESS)
        }
        "remove" => {
            let Some(name) = rest.first().filter(|a| !a.starts_with('-')) else {
                return Err("usage: sliprust repo remove <NAME>".to_string());
            };
            let mut repos = load_repos(&state_root)?;
            let before = repos.len();
            repos.retain(|r| r.name != *name);
            save_repos(&state_root, &repos)?;
            println!("{}", Json::object().with("ok", true).with("removed", repos.len() < before).dump());
            Ok(ExitCode::SUCCESS)
        }
        other => Err(format!("unknown repo subcommand '{other}'")),
    }
}

fn cmd_gc(args: &[String]) -> Result<ExitCode, String> {
    let repo = PathBuf::from(flag_val(args, "--repo")?.unwrap_or_else(|| ".".to_string()));
    let policy = RepoPolicy::load_from_worktree(&repo)?;
    let remote = flag_val(args, "--remote")?.unwrap_or(policy.remote);
    let branch = flag_val(args, "--branch")?.unwrap_or(policy.integration_branch);
    let prune_cache_days = match flag_val(args, "--prune-cache-days")? {
        Some(v) if v == "none" || v == "off" => None,
        Some(v) => Some(v.parse().map_err(|_| format!("invalid --prune-cache-days '{v}'"))?),
        None => Some(2),
    };
    let dry_run = has_flag(args, "--dry-run");
    let out = gc::run(&GcOptions { repo, remote, branch, prune_cache_days, dry_run })?;
    println!("{}", out.dump());
    Ok(ExitCode::SUCCESS)
}

fn cmd_deploy(args: &[String]) -> Result<ExitCode, String> {
    let repo = PathBuf::from(flag_val(args, "--repo")?.unwrap_or_else(|| ".".to_string()));
    let policy = RepoPolicy::load_from_worktree(&repo)?;
    let remote = flag_val(args, "--remote")?.unwrap_or(policy.remote);
    let branch = flag_val(args, "--branch")?.unwrap_or(policy.integration_branch);
    let env_name = flag_val(args, "--env")?.unwrap_or_else(|| "production".to_string());
    let commit = flag_val(args, "--commit")?;
    let tag_name = flag_val(args, "--tag")?;
    let state_root = flag_val(args, "--state-root")?.map(PathBuf::from).unwrap_or_else(default_state_root);
    let dry_run = has_flag(args, "--dry-run");
    let out = deploy::run(&DeployOptions { repo, remote, branch, env_name, commit, tag_name, state_root, dry_run })?;
    println!("{}", out.dump());
    Ok(ExitCode::SUCCESS)
}
