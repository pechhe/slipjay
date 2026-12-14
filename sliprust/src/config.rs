//! Reads slipjay.json (verification steps, lightLandingPaths, deployments) and ~/.sliprust/repos.json.

use crate::json::Json;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct CheckStep {
    pub executable: String,
    pub args: Vec<String>,
    pub concurrent: bool,
    pub stop_on_failure: bool,
    pub timeout_ms: Option<u64>,
}

impl CheckStep {
    pub fn label(&self) -> String {
        if self.args.is_empty() {
            self.executable.clone()
        } else {
            format!("{} {}", self.executable, self.args.join(" "))
        }
    }
}

#[derive(Clone, Debug)]
pub struct DeployProject {
    pub name: String,
    pub command: Option<CheckStep>,
    pub health_check: Option<CheckStep>,
    pub activate: Option<CheckStep>,
}

#[derive(Clone, Debug)]
pub struct DeployEnv {
    pub timeout_ms: Option<u64>,
    pub prebuild: Option<CheckStep>,
    pub preflight: Option<CheckStep>,
    pub migrations_verify: Option<CheckStep>,
    pub migrations_apply: Option<CheckStep>,
    pub projects: Vec<DeployProject>,
}

#[derive(Clone, Debug)]
pub struct RepoPolicy {
    pub integration_branch: String,
    pub remote: String,
    pub light_landing_paths: Vec<String>,
    pub checks: Vec<CheckStep>,
    pub raw: Json,
}

impl Default for RepoPolicy {
    fn default() -> Self {
        Self {
            integration_branch: "main".to_string(),
            remote: "origin".to_string(),
            light_landing_paths: Vec::new(),
            checks: Vec::new(),
            raw: Json::object(),
        }
    }
}

fn parse_step(item: &Json, ctx: &str) -> Result<CheckStep, String> {
    let executable = item
        .str("executable")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("{ctx} missing executable"))?
        .to_string();
    let args = match item.array("args") {
        Some(arr) => arr
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| format!("{ctx}.args must be strings"))
            })
            .collect::<Result<Vec<_>, _>>()?,
        None => Vec::new(),
    };
    let concurrent = item.bool("concurrent").unwrap_or(false);
    let stop_on_failure = item.bool("stopOnFailure").unwrap_or(false);
    let timeout_ms = item.int("timeoutMs").and_then(|v| u64::try_from(v).ok()).filter(|&v| v > 0);
    Ok(CheckStep { executable, args, concurrent, stop_on_failure, timeout_ms })
}

impl RepoPolicy {
    pub fn parse(text: &str) -> Result<Self, String> {
        let root = Json::parse(text).map_err(|e| format!("invalid slipjay.json: {e}"))?;
        let integration_branch = root
            .str("integrationBranch")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("main")
            .to_string();
        let remote = root
            .str("remote")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("origin")
            .to_string();
        let light_landing_paths = root
            .array("lightLandingPaths")
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut checks = Vec::new();
        if let Some(items) = root.array("requiredLandingVerification") {
            for (idx, item) in items.iter().enumerate() {
                checks.push(parse_step(item, &format!("requiredLandingVerification[{idx}]"))?);
            }
        }
        Ok(Self { integration_branch, remote, light_landing_paths, checks, raw: root })
    }

    pub fn deploy_env(&self, env_name: &str) -> Result<DeployEnv, String> {
        let Some(env) = self
            .raw
            .get("deployments")
            .and_then(|d| d.get("environments"))
            .and_then(|e| e.get(env_name))
        else {
            return Err(format!("slipjay.json has no deployments.environments.{env_name}"));
        };
        let timeout_ms = env.int("timeoutMs").and_then(|v| u64::try_from(v).ok()).filter(|&v| v > 0);
        let opt_step = |val: Option<&Json>, ctx: &str| -> Result<Option<CheckStep>, String> {
            match val {
                Some(v) if !v.is_null() => Ok(Some(parse_step(v, ctx)?)),
                _ => Ok(None),
            }
        };
        let prebuild = opt_step(env.get("prebuild"), "prebuild")?;
        let preflight = opt_step(env.get("preflight"), "preflight")?;
        let migrations_verify = opt_step(env.get("migrations").and_then(|m| m.get("verify")), "migrations.verify")?;
        let migrations_apply = opt_step(env.get("migrations").and_then(|m| m.get("apply")), "migrations.apply")?;
        let mut projects = Vec::new();
        if let Some(arr) = env.array("projects") {
            for (idx, p) in arr.iter().enumerate() {
                let name = p.str("name").unwrap_or("project").to_string();
                let command = opt_step(p.get("command"), &format!("projects[{idx}].command"))?;
                let health_check = opt_step(p.get("healthCheck"), &format!("projects[{idx}].healthCheck"))?;
                let activate = opt_step(p.get("activate"), &format!("projects[{idx}].activate"))?;
                projects.push(DeployProject { name, command, health_check, activate });
            }
        }
        Ok(DeployEnv { timeout_ms, prebuild, preflight, migrations_verify, migrations_apply, projects })
    }

    pub fn load_from_worktree(repo: &Path) -> Result<Self, String> {
        let path = repo.join("slipjay.json");
        if !path.is_file() {
            return Ok(Self::default());
        }
        let text = fs::read_to_string(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
        Self::parse(&text)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoEntry {
    pub name: String,
    pub url: String,
    pub branch: String,
}

pub fn default_state_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("SLIPRUST_STATE_ROOT")
        && !env_root.trim().is_empty()
    {
        return PathBuf::from(env_root);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".sliprust")
}

pub fn sanitize_name(raw: &str) -> String {
    let tail = raw.trim_end_matches('/').trim_end_matches(".git");
    let base = tail.rsplit(['/', ':']).next().unwrap_or(tail);
    let clean: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    if clean.is_empty() { "repo".to_string() } else { clean }
}

pub fn load_repos(state_root: &Path) -> Result<Vec<RepoEntry>, String> {
    let path = state_root.join("repos.json");
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    let root = Json::parse(&text).map_err(|e| format!("invalid {}: {e}", path.display()))?;
    let Some(items) = root.array("repos") else {
        return Ok(Vec::new());
    };
    let mut repos = Vec::new();
    for item in items {
        let raw_name = item.str("name").ok_or("repos.json entry missing name")?;
        let name = sanitize_name(raw_name);
        let url = item.str("url").ok_or("repos.json entry missing url")?.to_string();
        let branch = item.str("branch").unwrap_or("main").to_string();
        repos.push(RepoEntry { name, url, branch });
    }
    Ok(repos)
}

pub fn save_repos(state_root: &Path, repos: &[RepoEntry]) -> Result<(), String> {
    fs::create_dir_all(state_root).map_err(|e| format!("creating {}: {e}", state_root.display()))?;
    let items: Vec<Json> = repos
        .iter()
        .map(|r| {
            Json::object()
                .with("name", &r.name)
                .with("url", &r.url)
                .with("branch", &r.branch)
        })
        .collect();
    let doc = Json::object().with("repos", items);
    let path = state_root.join("repos.json");
    let tmp = state_root.join(format!("repos.json.tmp.{}", std::process::id()));
    fs::write(&tmp, format!("{}\n", doc.dump())).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, &path).map_err(|e| format!("renaming {} -> {}: {e}", tmp.display(), path.display()))?;
    Ok(())
}
