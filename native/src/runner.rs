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
//! (Decision #6144).
//!
//! Before every attempt the runner reconciles from its own durable record, never from commit
//! messages: an attempt is written as `publishing` (operation, submission, candidate, base,
//! attempt) before its push, and it counts as published only when Git proves that exact candidate
//! is on integration's first-parent history, however far integration has moved since, with the
//! recorded parent and trailers. A push whose base integration still contains, without the
//! candidate, has provably not landed: the next attempt verifies on the new tip. Anything else
//! fails closed as `publication-uncertain`: no new candidate, no publication, no delivery.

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
const DEFAULT_CHECK_TIMEOUT_SECONDS: i64 = 1800;
/// Attempt states whose candidate was verified and pushed, or may have been.
const PUSHED: [&str; 3] = ["publishing", "publish-failed", "published"];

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

/// What the operation's durable record and integration together prove.
enum Reconciled {
    /// No push is unsettled: prepare and verify a new attempt on the tip.
    Fresh,
    /// The recorded, verified candidate is on integration.
    Published,
    /// The pushed candidate was verified on this exact tip and is not on it: push it again.
    Republish(Json),
    /// The evidence does not add up; nothing may be retried, published or delivered.
    Uncertain(String),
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

    /// Settles every push this operation recorded against integration's actual history.
    fn reconcile(&self, mirror: &Git, operation: &mut Json, tip: &str) -> Outcome<Reconciled> {
        let attempts = operation.array("attempts").cloned().unwrap_or_default();
        let label = |a: &Json| format!("attempt {} ({})", a.int("attempt").unwrap_or(0), a.str("state").unwrap_or("unknown"));
        let pushed = |a: &Json| PUSHED.contains(&a.str("state").unwrap_or_default());
        let mut numbers = std::collections::BTreeSet::new();
        if !attempts.iter().all(|a| a.int("attempt").is_some_and(|n| numbers.insert(n))) {
            return Ok(Reconciled::Uncertain("the record does not number its attempts uniquely".to_string()));
        }
        // Before anything is recognised, pushed again or ruled out, every attempt that pushed, or
        // may have, must still describe exactly the candidate this runner bound when it passed.
        for attempt in attempts.iter().filter(|a| pushed(a)) {
            if let Some(problem) = self.unverified(mirror, operation, attempt)? {
                return Ok(Reconciled::Uncertain(format!("{} {problem}", label(attempt))));
            }
        }
        // Only this runner makes candidates, so any of them on integration must be a verified push.
        let mut landed = Vec::new();
        for (index, attempt) in attempts.iter().enumerate() {
            // A conflict or empty attempt has no candidate.
            let Some(candidate) = attempt.get("candidate") else { continue };
            match candidate.as_str().filter(|c| git::is_sha(c)) {
                None => return Ok(Reconciled::Uncertain(format!("{} records a malformed candidate", label(attempt)))),
                // Integration was just fetched, so a candidate missing from the mirror is not on it.
                Some(candidate) => {
                    if mirror.try_rev(candidate)?.as_deref() == Some(candidate) && mirror.is_ancestor(candidate, tip)? {
                        landed.push(index);
                    }
                }
            }
        }
        match landed.as_slice() {
            [] => {}
            [index] => {
                let mut attempt = attempts[*index].clone();
                if !pushed(&attempt) {
                    return Ok(Reconciled::Uncertain(format!(
                        "{}'s candidate is on integration but was never pushed as verified",
                        label(&attempt)
                    )));
                }
                if let Some(problem) = self.beside_first_parent(mirror, &attempt, tip)? {
                    return Ok(Reconciled::Uncertain(format!("{}'s candidate is on integration, but {problem}", label(&attempt))));
                }
                if attempt.str("state") != Some("published") {
                    attempt.set("state", "published");
                    attempt.set("reconciled", true);
                    self.set_attempt(operation, attempt)?;
                }
                return Ok(Reconciled::Published);
            }
            _ => return Ok(Reconciled::Uncertain("more than one candidate of this operation is on integration".to_string())),
        }
        let unsettled: Vec<&Json> = attempts.iter().filter(|a| pushed(a)).collect();
        let attempt = match unsettled.as_slice() {
            [] => return Ok(Reconciled::Fresh),
            [attempt] => (*attempt).clone(),
            _ => return Ok(Reconciled::Uncertain("more than one attempt has an unsettled push".to_string())),
        };
        if attempt.str("state") == Some("published") {
            return Ok(Reconciled::Uncertain(format!("{} is no longer on integration", label(&attempt))));
        }
        let base = attempt.str("base").filter(|b| git::is_sha(b)).unwrap_or_default().to_string();
        if base == tip {
            return Ok(Reconciled::Republish(attempt));
        }
        let moved_on = !base.is_empty() && mirror.try_rev(&base)?.as_deref() == Some(base.as_str()) && mirror.is_ancestor(&base, tip)?;
        if !moved_on {
            return Ok(Reconciled::Uncertain(format!(
                "integration no longer contains the base {} was verified on, so its push can be neither proven nor ruled out",
                label(&attempt)
            )));
        }
        // Integration grew from the base without the candidate: the push provably did not land.
        let mut attempt = attempt;
        attempt.set("state", "base-moved");
        attempt.set("movedTo", tip);
        self.set_attempt(operation, attempt)?;
        Ok(Reconciled::Fresh)
    }

    /// The mirror ref that binds an attempt to the exact candidate whose checks passed. It is
    /// written once, before the attempt may push, and never moves.
    fn binding(operation: &Json, attempt: i64) -> String {
        format!("refs/slipjay-verified/{}/attempt-{attempt}", operation.str("operationId").unwrap_or_default())
    }

    /// Why an attempt's record is not exactly the intent this runner verified, if it is not: its
    /// candidate must be the one bound to its attempt number when its checks passed, that
    /// commit's one parent must be the recorded base, and its tree must be the merge of that base
    /// with the operation's submission. Git proves each; commit messages prove nothing.
    fn unverified(&self, mirror: &Git, operation: &Json, attempt: &Json) -> Outcome<Option<String>> {
        let Some(candidate) = attempt.get("candidate") else { return Ok(Some("records no candidate".to_string())) };
        let Some(candidate) = candidate.as_str().filter(|c| git::is_sha(c)) else {
            return Ok(Some("records a malformed candidate".to_string()));
        };
        let Some(base) = attempt.str("base").filter(|b| git::is_sha(b)) else { return Ok(Some("records no exact base".to_string())) };
        if mirror.try_rev(candidate)?.as_deref() != Some(candidate) {
            return Ok(Some(format!("names candidate {candidate}, which is missing from the mirror")));
        }
        let bound = mirror.try_rev(&Self::binding(operation, attempt.int("attempt").unwrap_or(0)))?;
        if bound.as_deref() != Some(candidate) {
            return Ok(Some(format!(
                "names candidate {candidate}, but the candidate bound when its checks passed is {}",
                bound.as_deref().unwrap_or("none")
            )));
        }
        let parents = mirror.ok(&["rev-list", "--parents", "-n", "1", candidate])?;
        if parents.split_whitespace().skip(1).collect::<Vec<_>>() != [base] {
            return Ok(Some(format!("names candidate {candidate}, whose parents are not the recorded base {base}")));
        }
        let submission = operation.str("submission").filter(|s| git::is_sha(s)).unwrap_or_default();
        let merge = mirror.run(&["merge-tree", "--write-tree", "--no-messages", base, submission])?;
        let merged = merge.stdout.lines().next().unwrap_or_default();
        if !merge.ok() || merged != mirror.ok(&["rev-parse", &format!("{candidate}^{{tree}}")])? {
            return Ok(Some(format!("names candidate {candidate}, which is not the merge of base {base} and submission {submission}")));
        }
        Ok(None)
    }

    /// Why a verified candidate found on integration is not its publication, if it is not: it must
    /// be on integration's first-parent history, not merged in beside it.
    fn beside_first_parent(&self, mirror: &Git, attempt: &Json, tip: &str) -> Outcome<Option<String>> {
        let candidate = attempt.str("candidate").unwrap_or_default();
        if candidate != tip {
            // The oldest first-parent commit after the candidate must have it as first parent.
            let after = mirror.ok(&["rev-list", "--first-parent", &format!("{candidate}..{tip}")])?;
            let oldest = after.lines().last().unwrap_or_default();
            if oldest.is_empty() || mirror.ok(&["rev-parse", &format!("{oldest}^1")])? != candidate {
                return Ok(Some("it was merged in beside integration's first-parent history".to_string()));
            }
        }
        Ok(None)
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
            // An earlier pass may have pushed and lost its record: settle that before anything else.
            let reconciled = self.reconcile(&mirror, operation, &tip).unwrap_or_else(|failure| {
                Reconciled::Uncertain(format!("the recorded publication could not be checked: {}", failure.reason))
            });
            match reconciled {
                Reconciled::Published => {
                    return Ok(Step::Terminal("published", Json::from("the recorded verified candidate is on integration")));
                }
                Reconciled::Uncertain(reason) => return Ok(Step::Retry("publication-uncertain", Json::from(reason))),
                Reconciled::Republish(mut attempt) => match self.publish(&mirror, repo, operation, &mut attempt, &branch)? {
                    Some(step) => return Ok(step),
                    None => continue,
                },
                Reconciled::Fresh => {}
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
            // Bind the attempt to this exact candidate before it may push; an existing binding refuses.
            let binding = Self::binding(operation, i64::try_from(number).unwrap_or(0));
            mirror.ok(&["update-ref", "-m", "verified", &binding, &candidate, ""])?;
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
        // An empty or malformed side of the refspec would push something else, or delete the branch.
        if !git::is_sha(&candidate) || !git::is_sha(&base) {
            return Ok(Some(Step::Retry("publication-uncertain", Json::from("the attempt to publish names no exact candidate and base"))));
        }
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
        // A failed push may still have landed, and integration may have moved on past it: keep the
        // attempt pushed and let reconciliation against a fresh fetch prove which.
        attempt.set("state", "publish-failed");
        attempt.set("reason", push.stderr.trim().to_string());
        self.set_attempt(operation, attempt.clone())?;
        match tip {
            Ok(Some(tip)) if tip != base => Ok(None),
            _ => Ok(Some(Step::Retry("publish-failed", Json::from(push.stderr.trim().to_string())))),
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
