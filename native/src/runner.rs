//! The native runner: verifies each submission on the exact integration tip and publishes only
//! that verified candidate.
//!
//! State lives in an explicit disposable root (see `isolation`): `config.json` names the
//! registered repositories, `inbox/` receives requests, `operations/<id>/operation.json` is each
//! operation's durable record, `results/<id>.json` its outcome and `repos/` the runner's own bare
//! mirrors. One runner process holds `runner.lock`, so one runner publishes per root.
//!
//! A candidate is the submission's changes merged onto the integration tip as a single commit
//! whose parent is that tip. It publishes by a compare-and-swap push leased on the tip it was
//! verified on; when integration moved, the next attempt prepares and verifies on the new tip
//! (Decision #6144). Before every attempt the runner looks for its own earlier publication, so a
//! retried operation never publishes twice.

use crate::git::{self, Git};
use crate::isolation::{self, RootKind};
use crate::json::Json;
use crate::sha256;
use crate::support::{Fail, Lock, Outcome, fault, now_ms, path_json, read_json, try_lock, valid_id, write_json};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MAX_ATTEMPTS_PER_PASS: usize = 5;
const TRAILER_SCAN_DEPTH: &str = "500";
const DEFAULT_CHECK_TIMEOUT_SECONDS: i64 = 1800;

pub struct Runner {
    pub root: PathBuf,
    _lock: Option<Lock>,
}

struct Repo {
    name: String,
    url: String,
    mirror: PathBuf,
    committer_name: String,
    committer_email: String,
}

enum Step {
    Terminal(&'static str, Json),
    Retry(&'static str, Json),
    Again,
}

fn same_location(a: &str, b: &str) -> bool {
    match (isolation::local_remote(a), isolation::local_remote(b)) {
        (Ok(a), Ok(b)) => isolation::resolve(&a).ok() == isolation::resolve(&b).ok(),
        _ => false,
    }
}

fn plain_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && !value.contains("..")
        && !value.starts_with(['-', '/', '.'])
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
}

impl Runner {
    pub fn open(flag: Option<&str>) -> Outcome<Runner> {
        Ok(Runner { root: isolation::open_root(flag, RootKind::Runner)?, _lock: None })
    }

    /// Holds the root's runner lock for the rest of the process, or refuses when another runner has it.
    fn exclusive(&mut self) -> Outcome<()> {
        match try_lock(&self.root.join("runner.lock"))? {
            Some(lock) => {
                self._lock = Some(lock);
                Ok(())
            }
            None => Err(Fail::new("RUNNER_BUSY", format!("another runner holds {}", self.root.display()))),
        }
    }

    fn config(&self) -> Outcome<Json> {
        Ok(read_json(&self.root.join("config.json"))?.unwrap_or_else(|| Json::object().with("repos", Json::object())))
    }

    pub fn register(&mut self, name: &str, url: &str, committer_name: &str, committer_email: &str) -> Outcome<Json> {
        if !valid_id(name, 64) {
            return Err(Fail::new("REQUEST_INVALID", "repository name must be a plain identifier"));
        }
        let path = isolation::local_remote(url)?;
        let resolved = isolation::resolve(&path)?;
        if committer_name.trim().is_empty() || !committer_email.contains('@') {
            return Err(Fail::new("REQUEST_INVALID", "give a committer name and email"));
        }
        self.exclusive()?;
        let mut config = self.config()?;
        let entry =
            Json::object().with("url", path_json(&resolved)).with("committerName", committer_name).with("committerEmail", committer_email);
        if let Some(repos) = config.get_mut("repos") {
            repos.set(name, entry.clone());
        }
        write_json(&self.root.join("config.json"), &config)?;
        Ok(Json::object().with("ok", true).with("name", name).with("repository", entry))
    }

    fn repo_for(&self, url: &str) -> Outcome<Option<Repo>> {
        let config = self.config()?;
        let Some(Json::Object(repos)) = config.get("repos") else { return Ok(None) };
        Ok(repos.iter().find(|(_, entry)| entry.str("url").is_some_and(|u| same_location(u, url))).map(|(name, entry)| Repo {
            name: name.clone(),
            url: entry.str("url").unwrap_or_default().to_string(),
            mirror: self.root.join("repos").join(format!("{name}.git")),
            committer_name: entry.str("committerName").unwrap_or("SlipJay native runner").to_string(),
            committer_email: entry.str("committerEmail").unwrap_or("runner@slipjay.invalid").to_string(),
        }))
    }

    fn check_timeout(&self) -> Duration {
        let seconds =
            self.config().ok().and_then(|c| c.int("checkTimeoutSeconds")).filter(|s| *s > 0).unwrap_or(DEFAULT_CHECK_TIMEOUT_SECONDS);
        Duration::from_secs(u64::try_from(seconds).unwrap_or(1800))
    }

    /// Processes every request in the inbox once.
    pub fn drain(&mut self) -> Outcome<Json> {
        self.exclusive()?;
        self.drain_held()
    }

    fn drain_held(&mut self) -> Outcome<Json> {
        let inbox = self.root.join("inbox");
        let mut names: Vec<String> = match fs::read_dir(&inbox) {
            Ok(entries) => entries
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|n| n.ends_with(".json") && !n.starts_with('.'))
                .collect(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(Fail::new("IO_ERROR", format!("reading {}: {e}", inbox.display()))),
        };
        names.sort();
        let mut processed = Vec::new();
        for name in names {
            let path = inbox.join(&name);
            let summary = match self.process(&path) {
                Ok(result) => Json::object()
                    .with("operationId", result.get("operationId").cloned().unwrap_or(Json::Null))
                    .with("outcome", result.get("outcome").cloned().unwrap_or(Json::Null)),
                Err(failure) => {
                    let rejected = self.root.join("rejected-requests");
                    let _ = fs::create_dir_all(&rejected);
                    let _ = fs::rename(&path, rejected.join(&name));
                    Json::object().with("request", name).with("error", failure.to_json())
                }
            };
            processed.push(summary);
        }
        Ok(Json::object().with("ok", true).with("processed", processed))
    }

    /// Serves the inbox until killed, or until it has been idle for `idle_exit` when given.
    pub fn serve(&mut self, poll: Duration, idle_exit: Option<Duration>) -> Outcome<Json> {
        self.exclusive()?;
        let mut idle_since = Instant::now();
        loop {
            let pass = self.drain_held()?;
            if pass.array("processed").is_some_and(|p| !p.is_empty()) {
                idle_since = Instant::now();
            } else if idle_exit.is_some_and(|limit| idle_since.elapsed() >= limit) {
                return Ok(Json::object().with("ok", true).with("served", "idle"));
            }
            std::thread::sleep(poll);
        }
    }

    pub fn status(&self, operation: &str) -> Outcome<Json> {
        if !valid_id(operation, 64) {
            return Err(Fail::new("REQUEST_INVALID", "operation id is malformed"));
        }
        read_json(&self.operation_path(operation))?.ok_or_else(|| Fail::new("OPERATION_UNKNOWN", format!("no operation {operation}")))
    }

    fn operation_path(&self, operation: &str) -> PathBuf {
        self.root.join("operations").join(operation).join("operation.json")
    }

    fn process(&mut self, request_path: &Path) -> Outcome<Json> {
        let request = read_json(request_path)?.ok_or_else(|| Fail::new("REQUEST_INVALID", "request vanished"))?;
        let operation_id = request.str("operationId").unwrap_or_default().to_string();
        let spec = request.str("spec").unwrap_or_default().to_string();
        let submission = request.str("submission").unwrap_or_default().to_string();
        let reference = request.str("submissionRef").unwrap_or_default().to_string();
        let branch = request.str("integrationBranch").unwrap_or_default().to_string();
        let url = request.str("remote").unwrap_or_default().to_string();
        if !valid_id(&operation_id, 64)
            || !valid_id(&spec, 64)
            || !git::is_sha(&submission)
            || !plain_name(&branch)
            || reference != format!("{}/{spec}/{operation_id}", crate::client::SUBMISSION_REFS)
            || request_path.file_name().and_then(|n| n.to_str()) != Some(&format!("{operation_id}.json"))
        {
            return Err(Fail::new("REQUEST_INVALID", "the request is malformed"));
        }
        let mut identity = request.clone();
        for volatile in ["requestNonce", "submittedAt"] {
            identity.set(volatile, Json::Null);
        }
        let digest = sha256::hex(identity.dump().as_bytes());
        let nonce = request.get("requestNonce").cloned().unwrap_or(Json::Null);
        let path = self.operation_path(&operation_id);
        let mut operation = match read_json(&path)? {
            Some(existing) if existing.str("digest") != Some(digest.as_str()) => {
                return Err(Fail::new("OPERATION_CONFLICT", format!("{operation_id} was submitted before with different input")));
            }
            Some(existing) => existing,
            None => {
                let created = Json::object()
                    .with("version", 1i64)
                    .with("operationId", &operation_id)
                    .with("spec", &spec)
                    .with("remote", &url)
                    .with("integrationBranch", &branch)
                    .with("submission", &submission)
                    .with("submissionRef", &reference)
                    .with("digest", &digest)
                    .with("admittedAt", now_ms())
                    .with("attempts", Vec::<Json>::new())
                    .with("outcome", Json::Null)
                    .with("terminal", false);
                write_json(&path, &created)?;
                created
            }
        };
        if operation.bool("terminal") != Some(true) {
            operation.set("requestNonce", nonce.clone());
            let step = match self.repo_for(&url)? {
                None => Step::Terminal("unregistered", Json::from(format!("{url} is not registered with this runner"))),
                Some(repo) => {
                    operation.set("repository", repo.name.as_str());
                    self.run_operation(&repo, &mut operation)?
                }
            };
            let (outcome, terminal, reason) = match step {
                Step::Terminal(outcome, reason) => (outcome, true, reason),
                Step::Retry(outcome, reason) => (outcome, false, reason),
                Step::Again => ("base-unstable", false, Json::from("integration kept moving; land again")),
            };
            operation.set("outcome", outcome);
            operation.set("terminal", terminal);
            operation.set("reason", reason);
            operation.set("settledAt", now_ms());
            write_json(&path, &operation)?;
        }
        let result = self.result_of(&operation, nonce);
        write_json(&self.root.join("results").join(format!("{operation_id}.json")), &result)?;
        let _ = fs::remove_file(request_path);
        Ok(result)
    }

    fn result_of(&self, operation: &Json, nonce: Json) -> Json {
        let attempts = operation.array("attempts").cloned().unwrap_or_default();
        let published = attempts.iter().find(|a| a.str("state") == Some("published")).map(|a| {
            Json::object()
                .with("candidate", a.get("candidate").cloned().unwrap_or(Json::Null))
                .with("base", a.get("base").cloned().unwrap_or(Json::Null))
                .with("attempt", a.get("attempt").cloned().unwrap_or(Json::Null))
        });
        Json::object()
            .with("ok", operation.str("outcome") == Some("published"))
            .with("version", 1i64)
            .with("operationId", operation.get("operationId").cloned().unwrap_or(Json::Null))
            .with("spec", operation.get("spec").cloned().unwrap_or(Json::Null))
            .with("submission", operation.get("submission").cloned().unwrap_or(Json::Null))
            .with("submissionRef", operation.get("submissionRef").cloned().unwrap_or(Json::Null))
            .with("outcome", operation.get("outcome").cloned().unwrap_or(Json::Null))
            .with("terminal", operation.get("terminal").cloned().unwrap_or(Json::Bool(false)))
            .with("reason", operation.get("reason").cloned().unwrap_or(Json::Null))
            .with("published", published)
            .with("attempts", attempts)
            .with("requestNonce", nonce)
    }

    fn save(&self, operation: &Json) -> Outcome<()> {
        write_json(&self.operation_path(operation.str("operationId").unwrap_or_default()), operation)
    }

    fn set_attempt(&self, operation: &mut Json, attempt: Json) -> Outcome<()> {
        let number = attempt.int("attempt");
        let mut attempts = operation.array("attempts").cloned().unwrap_or_default();
        match attempts.iter_mut().find(|a| a.int("attempt") == number) {
            Some(slot) => *slot = attempt,
            None => attempts.push(attempt),
        }
        operation.set("attempts", attempts);
        self.save(operation)
    }

    fn mirror(&self, repo: &Repo) -> Outcome<Git> {
        if !repo.mirror.join("HEAD").exists() {
            fs::create_dir_all(&repo.mirror).map_err(|e| Fail::new("IO_ERROR", format!("creating {}: {e}", repo.mirror.display())))?;
            Git::at(&repo.mirror).ok(&["init", "--quiet", "--bare"])?;
        }
        Ok(Git::at(&repo.mirror)
            .with_env("GIT_COMMITTER_NAME", &repo.committer_name)
            .with_env("GIT_COMMITTER_EMAIL", &repo.committer_email))
    }

    /// The commit on integration that carries this operation's trailer, if it was published.
    fn find_publication(&self, mirror: &Git, tip: &str, operation_id: &str) -> Outcome<Option<String>> {
        let log = mirror.ok(&["log", "--first-parent", "-n", TRAILER_SCAN_DEPTH, "--format=%H%x00%B%x1e", tip])?;
        let trailer = format!("Slipjay-Operation: {operation_id}");
        Ok(log.split('\x1e').find_map(|entry| {
            let (sha, body) = entry.trim_start_matches('\n').split_once('\0')?;
            body.lines().any(|line| line.trim() == trailer).then(|| sha.to_string())
        }))
    }

    fn fetch(&self, mirror: &Git, repo: &Repo, operation: &Json) -> Outcome<String> {
        let branch = operation.str("integrationBranch").unwrap_or_default();
        let id = operation.str("operationId").unwrap_or_default();
        let reference = operation.str("submissionRef").unwrap_or_default();
        mirror.ok(&[
            "fetch",
            "--no-tags",
            "--quiet",
            "--",
            &repo.url,
            &format!("+refs/heads/{branch}:refs/integration/{branch}"),
            &format!("+{reference}:refs/submissions/{id}"),
        ])?;
        mirror.rev(&format!("refs/integration/{branch}"))
    }

    fn run_operation(&self, repo: &Repo, operation: &mut Json) -> Outcome<Step> {
        let mirror = self.mirror(repo)?;
        let branch = operation.str("integrationBranch").unwrap_or_default().to_string();
        let id = operation.str("operationId").unwrap_or_default().to_string();
        let submission = operation.str("submission").unwrap_or_default().to_string();
        self.abandon_interrupted(&mirror, operation)?;
        for _ in 0..MAX_ATTEMPTS_PER_PASS {
            let tip = match self.fetch(&mirror, repo, operation) {
                Ok(tip) => tip,
                Err(failure) => return Ok(Step::Retry("infrastructure", Json::from(failure.reason))),
            };
            // An earlier pass may have published and lost its record: reconcile before anything else.
            if let Some(published) = self.find_publication(&mirror, &tip, &id)? {
                let mut attempts = operation.array("attempts").cloned().unwrap_or_default();
                let found = attempts.iter_mut().find(|a| a.str("candidate") == Some(published.as_str()));
                match found {
                    Some(attempt) => {
                        attempt.set("state", "published");
                        attempt.set("reconciled", true);
                    }
                    None => attempts.push(
                        Json::object()
                            .with("attempt", i64::try_from(attempts.len() + 1).unwrap_or(0))
                            .with("candidate", &published)
                            .with("base", mirror.ok(&["rev-parse", &format!("{published}^")])?)
                            .with("state", "published")
                            .with("reconciled", true),
                    ),
                }
                operation.set("attempts", attempts);
                return Ok(Step::Terminal("published", Json::from("the verified candidate is on integration")));
            }
            let pending = operation.array("attempts").and_then(|a| a.iter().find(|x| x.str("state") == Some("publishing")).cloned());
            if let Some(mut attempt) = pending {
                if attempt.str("base") == Some(tip.as_str()) {
                    // Verified on this exact tip and never published: publish that same candidate.
                    match self.publish(&mirror, repo, operation, &mut attempt, &branch)? {
                        Some(step) => return Ok(step),
                        None => continue,
                    }
                }
                attempt.set("state", "base-moved");
                self.set_attempt(operation, attempt)?;
            }
            let submitted = mirror.rev(&format!("refs/submissions/{id}"))?;
            if submitted != submission {
                return Ok(Step::Terminal("rejected", Json::from("the submission ref no longer names the submitted commit")));
            }
            let number = operation.array("attempts").map_or(0, Vec::len) + 1;
            let merge = mirror.run(&["merge-tree", "--write-tree", "--name-only", "--no-messages", &tip, &submission])?;
            let mut lines = merge.stdout.lines();
            let tree = lines.next().unwrap_or_default().to_string();
            let attempt_json = |state: &str| {
                Json::object()
                    .with("attempt", i64::try_from(number).unwrap_or(0))
                    .with("base", &tip)
                    .with("state", state)
                    .with("startedAt", now_ms())
            };
            match merge.status {
                0 => {}
                1 => {
                    let paths: Vec<Json> = lines.take_while(|l| !l.is_empty()).map(Json::from).collect();
                    self.set_attempt(operation, attempt_json("conflict").with("conflicts", paths.clone()))?;
                    return Ok(Step::Terminal("conflict", Json::object().with("paths", paths)));
                }
                _ => return Ok(Step::Retry("infrastructure", Json::from(merge.stderr.trim().to_string()))),
            }
            if tree == mirror.ok(&["rev-parse", &format!("{tip}^{{tree}}")])? {
                self.set_attempt(operation, attempt_json("empty"))?;
                return Ok(Step::Terminal("empty", Json::from("the submission changes nothing on integration")));
            }
            let candidate = self.candidate(&mirror, repo, operation, &tree, &tip, number)?;
            let mut attempt = attempt_json("verifying").with("candidate", &candidate);
            self.set_attempt(operation, attempt.clone())?;
            fault("runner-during-verify");
            let (passed, checks, reason) = self.verify(&mirror, &tip, &candidate, &id, number)?;
            attempt.set("checks", checks);
            if !passed {
                attempt.set("state", "rejected");
                attempt.set("reason", reason.clone());
                self.set_attempt(operation, attempt)?;
                return Ok(Step::Terminal("rejected", reason));
            }
            attempt.set("state", "verified");
            if let Some(step) = self.publish(&mirror, repo, operation, &mut attempt, &branch)? {
                return Ok(step);
            }
        }
        Ok(Step::Again)
    }

    /// A verification a previous runner process did not finish proves nothing: record it as
    /// interrupted and remove its disposable checkout.
    fn abandon_interrupted(&self, mirror: &Git, operation: &mut Json) -> Outcome<()> {
        let id = operation.str("operationId").unwrap_or_default().to_string();
        let attempts = operation.array("attempts").cloned().unwrap_or_default();
        for mut attempt in attempts.into_iter().filter(|a| a.str("state") == Some("verifying")) {
            let checkout =
                self.root.join("operations").join(&id).join(format!("attempt-{}", attempt.int("attempt").unwrap_or(0))).join("checkout");
            let _ = mirror.run(&["worktree", "remove", "--force", &checkout.to_string_lossy()]);
            attempt.set("state", "interrupted");
            self.set_attempt(operation, attempt)?;
        }
        mirror.ok(&["worktree", "prune"]).map(|_| ())
    }

    /// Publishes a verified candidate by a push leased on its exact base. `None` means
    /// integration moved and the caller must prepare and verify again.
    fn publish(&self, mirror: &Git, repo: &Repo, operation: &mut Json, attempt: &mut Json, branch: &str) -> Outcome<Option<Step>> {
        let candidate = attempt.str("candidate").unwrap_or_default().to_string();
        let base = attempt.str("base").unwrap_or_default().to_string();
        attempt.set("state", "publishing");
        self.set_attempt(operation, attempt.clone())?;
        fault("runner-before-push");
        let push = mirror.run(&[
            "push",
            "--porcelain",
            &format!("--force-with-lease=refs/heads/{branch}:{base}"),
            "--",
            &repo.url,
            &format!("{candidate}:refs/heads/{branch}"),
        ])?;
        fault("runner-after-push");
        let tip = mirror.remote_tip(&repo.url, &format!("refs/heads/{branch}"));
        let published = push.ok() || matches!(&tip, Ok(Some(t)) if t == &candidate);
        if published {
            attempt.set("state", "published");
            attempt.set("publishedAt", now_ms());
            self.set_attempt(operation, attempt.clone())?;
            return Ok(Some(Step::Terminal("published", Json::from("published the candidate verified on its exact base"))));
        }
        match tip {
            Ok(Some(tip)) if tip != base => {
                attempt.set("state", "base-moved");
                attempt.set("movedTo", tip);
                self.set_attempt(operation, attempt.clone())?;
                Ok(None)
            }
            _ => {
                attempt.set("state", "publish-failed");
                attempt.set("reason", push.stderr.trim().to_string());
                self.set_attempt(operation, attempt.clone())?;
                Ok(Some(Step::Retry("publish-failed", Json::from(push.stderr.trim().to_string()))))
            }
        }
    }

    fn candidate(&self, mirror: &Git, repo: &Repo, operation: &Json, tree: &str, base: &str, number: usize) -> Outcome<String> {
        let submission = operation.str("submission").unwrap_or_default();
        let message = mirror.ok(&["log", "-1", "--format=%B", submission])?;
        let author = mirror.ok(&["log", "-1", "--format=%an%x00%ae%x00%ad", "--date=raw", submission])?;
        let mut fields = author.split('\0');
        let (name, email, date) = (fields.next().unwrap_or_default(), fields.next().unwrap_or_default(), fields.next().unwrap_or_default());
        let full = format!(
            "{}\n\nSlipjay-Spec: {}\nSlipjay-Operation: {}\nSlipjay-Submission: {submission}\nSlipjay-Attempt: {number}\n",
            message.trim_end(),
            operation.str("spec").unwrap_or_default(),
            operation.str("operationId").unwrap_or_default()
        );
        let authored = Git::at(&mirror.dir)
            .with_env("GIT_AUTHOR_NAME", name)
            .with_env("GIT_AUTHOR_EMAIL", email)
            .with_env("GIT_AUTHOR_DATE", date)
            .with_env("GIT_COMMITTER_NAME", &repo.committer_name)
            .with_env("GIT_COMMITTER_EMAIL", &repo.committer_email);
        authored.ok(&["commit-tree", tree, "-p", base, "-m", &full])
    }

    /// Runs the integration tip's declared checks in a disposable worktree of the candidate.
    fn verify(&self, mirror: &Git, base: &str, candidate: &str, id: &str, number: usize) -> Outcome<(bool, Json, Json)> {
        let policy = match mirror.show_file(base, "slipjay.json")? {
            Some(text) => Json::parse(&text).map_err(|e| Fail::new("POLICY_UNREADABLE", format!("slipjay.json at {base}: {e}")))?,
            None => Json::object(),
        };
        let mut commands = Vec::new();
        for entry in policy.array("requiredLandingVerification").cloned().unwrap_or_default() {
            let executable = entry.str("executable").map(str::to_string);
            // `args` is optional, but when present every element must be a string: never run an altered command.
            let args: Option<Vec<String>> = match entry.get("args") {
                None => Some(Vec::new()),
                Some(_) => entry.array("args").and_then(|a| a.iter().map(|x| x.as_str().map(str::to_string)).collect()),
            };
            match (executable, args) {
                (Some(executable), Some(args)) if !executable.is_empty() => commands.push((executable, args)),
                _ => return Ok((false, Json::Array(vec![]), Json::from("integration's requiredLandingVerification is malformed"))),
            }
        }
        if commands.is_empty() {
            return Ok((
                false,
                Json::Array(vec![]),
                Json::from("integration declares no requiredLandingVerification; refusing to publish unverified"),
            ));
        }
        let place = self.root.join("operations").join(id).join(format!("attempt-{number}"));
        let checkout = place.join("checkout");
        let scratch = place.join("tmp");
        let _ = mirror.run(&["worktree", "remove", "--force", &checkout.to_string_lossy()]);
        let _ = fs::remove_dir_all(&checkout);
        mirror.ok(&["worktree", "prune"])?;
        fs::create_dir_all(&scratch).map_err(|e| Fail::new("IO_ERROR", format!("creating {}: {e}", scratch.display())))?;
        mirror.ok(&["worktree", "add", "--quiet", "--detach", &checkout.to_string_lossy(), candidate])?;
        let timeout = self.check_timeout();
        let mut checks = Vec::new();
        let mut failure = None;
        for (index, (executable, args)) in commands.iter().enumerate() {
            let log = place.join(format!("check-{}.log", index + 1));
            let (code, elapsed) = run_check(
                executable,
                args,
                &checkout,
                &scratch,
                &log,
                timeout,
                &[
                    ("SLIPJAY_NATIVE_OPERATION", id),
                    ("SLIPJAY_NATIVE_ATTEMPT", &number.to_string()),
                    ("SLIPJAY_NATIVE_BASE", base),
                    ("SLIPJAY_NATIVE_CANDIDATE", candidate),
                ],
            )?;
            checks.push(
                Json::object()
                    .with("command", format!("{executable} {}", args.join(" ")).trim_end().to_string())
                    .with("exitCode", code.map_or(Json::Null, |c| Json::Int(i64::from(c))))
                    .with("timedOut", code.is_none())
                    .with("durationMs", i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
                    .with("log", path_json(&log)),
            );
            if code != Some(0) {
                failure = Some(format!("check {} failed: {executable} {}", index + 1, args.join(" ")));
                break;
            }
        }
        if failure.is_none() {
            let changed = Git::at(&checkout).ok(&["status", "--porcelain", "--untracked-files=no"])?;
            if !changed.is_empty() {
                failure = Some("a check changed the candidate's tracked files".to_string());
            }
        }
        let _ = mirror.run(&["worktree", "remove", "--force", &checkout.to_string_lossy()]);
        let _ = mirror.run(&["worktree", "prune"]);
        let _ = fs::remove_dir_all(&scratch);
        Ok((failure.is_none(), Json::Array(checks), failure.map_or(Json::Null, Json::from)))
    }
}

fn run_check(
    executable: &str,
    args: &[String],
    cwd: &Path,
    scratch: &Path,
    log: &Path,
    timeout: Duration,
    extra: &[(&str, &str)],
) -> Outcome<(Option<i32>, Duration)> {
    let output = File::create(log).map_err(|e| Fail::new("IO_ERROR", format!("creating {}: {e}", log.display())))?;
    let errors = output.try_clone().map_err(|e| Fail::new("IO_ERROR", e.to_string()))?;
    let mut command = Command::new(executable);
    command.args(args).current_dir(cwd).env_clear().stdin(Stdio::null()).stdout(output).stderr(errors);
    for key in ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM"] {
        if let Ok(value) = std::env::var(key) {
            command.env(key, value);
        }
    }
    command.env("TMPDIR", scratch);
    for (key, value) in extra {
        command.env(key, value);
    }
    let started = Instant::now();
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::write(log, format!("cannot start {executable}: {error}\n"));
            return Ok((Some(127), started.elapsed()));
        }
    };
    loop {
        if let Some(status) = child.try_wait().map_err(|e| Fail::new("IO_ERROR", e.to_string()))? {
            return Ok((Some(status.code().unwrap_or(-1)), started.elapsed()));
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok((None, started.elapsed()));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
