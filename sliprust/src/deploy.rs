//! Simple single-branch deployment runner (sliprust deploy).
//!
//! Checks out the requested commit (default origin/<branch>) into a clean scratch worktree,
//! runs the deployment pipeline declared in slipjay.json under deployments.environments.<env>,
//! and updates refs/tags/deployed/<env> on origin to record the exact deployed SHA.

use crate::checks;
use crate::config::{CheckStep, RepoPolicy};
use crate::git;
use crate::json::Json;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct DeployOptions {
    pub repo: PathBuf,
    pub remote: String,
    pub branch: String,
    pub env_name: String,
    pub commit: Option<String>,
    pub tag_name: Option<String>,
    pub state_root: PathBuf,
    pub dry_run: bool,
}

pub fn run(opts: &DeployOptions) -> Result<Json, String> {
    let started = Instant::now();
    let repo_canon = fs::canonicalize(&opts.repo).unwrap_or_else(|_| opts.repo.clone());
    git::ok(Some(&repo_canon), &["fetch", "--no-tags", "--quiet", &opts.remote, &opts.branch])?;
    let target_sha = match &opts.commit {
        Some(c) => git::ok(Some(&repo_canon), &["rev-parse", c])?,
        None => git::ok(Some(&repo_canon), &["rev-parse", "FETCH_HEAD"])?,
    };

    let cfg_text = git::ok(Some(&repo_canon), &["show", &format!("{target_sha}:slipjay.json")])?;
    let policy = RepoPolicy::parse(&cfg_text)?;
    let env_cfg = policy.deploy_env(&opts.env_name)?;
    let default_timeout = Duration::from_millis(env_cfg.timeout_ms.unwrap_or(1_800_000));

    let mut steps: Vec<(String, CheckStep)> = Vec::new();
    if let Some(s) = env_cfg.prebuild {
        steps.push(("prebuild".to_string(), s));
    }
    if let Some(s) = env_cfg.preflight {
        steps.push(("preflight".to_string(), s));
    }
    if let Some(s) = env_cfg.migrations_verify {
        steps.push(("migrations.verify".to_string(), s));
    }
    if let Some(s) = env_cfg.migrations_apply {
        steps.push(("migrations.apply".to_string(), s));
    }
    for p in env_cfg.projects {
        if let Some(s) = p.command {
            steps.push((format!("{}.deploy", p.name), s));
        }
        if let Some(s) = p.health_check {
            steps.push((format!("{}.health", p.name), s));
        }
        if let Some(s) = p.activate {
            steps.push((format!("{}.activate", p.name), s));
        }
    }

    let tag = opts.tag_name.clone().unwrap_or_else(|| format!("deployed/{}", opts.env_name));
    if opts.dry_run {
        let plan: Vec<Json> = steps
            .iter()
            .map(|(phase, s)| Json::object().with("phase", phase).with("command", s.label()))
            .collect();
        return Ok(Json::object()
            .with("ok", true)
            .with("dryRun", true)
            .with("env", &opts.env_name)
            .with("commit", &target_sha)
            .with("tag", &tag)
            .with("steps", plan));
    }

    let deploy_wt = opts.state_root.join("deploy-work").join(&opts.env_name);
    if deploy_wt.exists() {
        let _ = git::run(Some(&repo_canon), &["worktree", "remove", "--force", &deploy_wt.to_string_lossy()]);
        let _ = fs::remove_dir_all(&deploy_wt);
    }
    if let Some(parent) = deploy_wt.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("creating {}: {e}", parent.display()))?;
    }
    git::ok(
        Some(&repo_canon),
        &["worktree", "add", "--detach", "--force", &deploy_wt.to_string_lossy(), &target_sha],
    )?;

    let mut executed = Vec::new();
    let run_res: Result<(), String> = (|| {
        for (phase, step) in &steps {
            let timeout = step.timeout_ms.map(Duration::from_millis).unwrap_or(default_timeout);
            checks::run_all(&deploy_wt, std::slice::from_ref(step), timeout, &target_sha, &target_sha, None)
                .map_err(|f| format!("deploy phase '{phase}' ({}) failed (exit {}): {}", f.step, f.exit_code, f.output))?;
            executed.push(Json::from(phase.as_str()));
        }
        Ok(())
    })();

    let _ = git::run(Some(&repo_canon), &["worktree", "remove", "--force", &deploy_wt.to_string_lossy()]);
    let _ = fs::remove_dir_all(&deploy_wt);
    let _ = git::run(Some(&repo_canon), &["worktree", "prune"]);

    run_res?;

    // Record exact deployed commit on origin via lightweight tag deployed/<env>.
    git::ok(Some(&repo_canon), &["tag", "-f", &tag, &target_sha])?;
    git::ok(Some(&repo_canon), &["push", "-f", &opts.remote, &format!("refs/tags/{tag}:refs/tags/{tag}")])?;

    Ok(Json::object()
        .with("ok", true)
        .with("env", &opts.env_name)
        .with("commit", &target_sha)
        .with("tag", &tag)
        .with("executed", executed)
        .with("durationMs", started.elapsed().as_millis() as u64))
}
