//! The native client: one Git worktree per Spec, its claims, submission and retirement.
//!
//! State lives in an explicit disposable root (see `isolation`):
//! `specs/<spec>.json` is the Spec's authority record, `worktrees/<spec>` its managed worktree,
//! and `locks/` the per-Spec and per-repository locks. Every transition is written atomically
//! before the Git step it authorises, so an interrupted command resumes rather than repeats.

use crate::custody::{self, ACTIVE, RECOVERY_REQUIRED};
use crate::git::{self, Git};
use crate::isolation::{self, RootKind};
use crate::json::Json;
use crate::sha256;
use crate::support::{Fail, Outcome, fault, lock, now_ms, path_json, random_hex, read_json, valid_id, write_json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const INTEGRATION_REFS: &str = "refs/slipjay-native/integration";
pub const SUBMISSION_REFS: &str = "refs/slipjay-native/submissions";

pub struct Client {
    pub root: PathBuf,
}

struct Repository {
    primary: PathBuf,
    remote: String,
    url: String,
    branch: String,
}

fn spec_id(spec: &str) -> Outcome<()> {
    if valid_id(spec, 64) { Ok(()) } else { Err(Fail::new("SPEC_INVALID", "spec must be 1-64 letters, digits, '.', '_' or '-'")) }
}

fn ref_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && !value.starts_with(['-', '/', '.'])
        && !value.ends_with(['/', '.'])
        && !value.contains("..")
        && !value.contains("//")
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
}

/// Reads the repository's committed policy (`slipjay.json` at `revision`), if any.
fn policy(git: &Git, revision: &str) -> Outcome<Json> {
    match git.show_file(revision, "slipjay.json")? {
        None => Ok(Json::object()),
        Some(text) => Json::parse(&text).map_err(|e| Fail::new("POLICY_UNREADABLE", format!("slipjay.json at {revision}: {e}"))),
    }
}

fn generated_paths(policy: &Json) -> Vec<String> {
    policy.array("generatedPaths").map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn repository(primary: &Path) -> Outcome<Repository> {
    isolation::ensure_outside_live_state(primary, "repository")?;
    let resolved = fs::canonicalize(primary).map_err(|e| Fail::new("REPOSITORY_INVALID", format!("{}: {e}", primary.display())))?;
    let git = Git::at(&resolved);
    let top = git.ok(&["rev-parse", "--show-toplevel"])?;
    let dirs = git.ok(&["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])?;
    let mut lines = dirs.lines();
    let (git_dir, common) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
    if fs::canonicalize(&top).ok().as_deref() != Some(resolved.as_path()) || fs::canonicalize(git_dir).ok() != fs::canonicalize(common).ok()
    {
        return Err(Fail::new("REPOSITORY_INVALID", format!("{} is not a primary checkout's top level", resolved.display())));
    }
    let policy = policy(&git, "HEAD")?;
    let remote = policy.str("remote").unwrap_or("origin").to_string();
    let branch = policy.str("integrationBranch").unwrap_or("main").to_string();
    if !ref_component(&remote) || !ref_component(&branch) {
        return Err(Fail::new("POLICY_UNREADABLE", "remote or integrationBranch is not a plain name"));
    }
    let url = git.ok(&["remote", "get-url", &remote])?;
    isolation::local_remote(&url)?;
    Ok(Repository { primary: resolved, remote, url, branch })
}

/// Fetches the integration tip into SlipJay's own ref namespace and returns it.
fn fetch_integration(git: &Git, url: &str, branch: &str) -> Outcome<String> {
    let local = format!("{INTEGRATION_REFS}/{branch}");
    git.ok(&["fetch", "--no-tags", "--quiet", "--", url, &format!("+refs/heads/{branch}:{local}")])?;
    git.rev(&local)
}

/// True when `path` is registered as a worktree of `git` with `branch` checked out.
fn registered(git: &Git, path: &Path, branch: &str) -> Outcome<bool> {
    let list = git.ok(&["worktree", "list", "--porcelain"])?;
    let wanted = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    Ok(list.split("\n\n").any(|block| {
        let mut lines = block.lines();
        let Some(listed) = lines.next().and_then(|l| l.strip_prefix("worktree ")) else { return false };
        let listed = fs::canonicalize(listed).unwrap_or_else(|_| PathBuf::from(listed));
        listed == wanted && block.lines().any(|l| l == format!("branch refs/heads/{branch}"))
    }))
}

fn branch_tip(git: &Git, branch: &str) -> Outcome<Option<String>> {
    git.try_rev(&format!("refs/heads/{branch}"))
}

fn claims_of(record: &Json) -> Vec<Json> {
    record.array("claims").cloned().unwrap_or_default()
}

fn str_of(record: &Json, key: &str) -> String {
    record.str(key).unwrap_or_default().to_string()
}

fn remember(record: &mut Json, request: &str, operation: &str, digest: &str, result: &Json) {
    if record.get("requests").is_none() {
        record.set("requests", Json::object());
    }
    if let Some(requests) = record.get_mut("requests") {
        requests.set(request, Json::object().with("operation", operation).with("digest", digest).with("result", result.clone()));
    }
}

fn custody_summary(claims: &[Json]) -> &'static str {
    let states: Vec<&str> = claims.iter().map(|c| custody::effective(c).0).collect();
    if states.contains(&RECOVERY_REQUIRED) {
        RECOVERY_REQUIRED
    } else if states.contains(&ACTIVE) {
        ACTIVE
    } else {
        "unclaimed"
    }
}

impl Client {
    pub fn open(flag: Option<&str>) -> Outcome<Client> {
        Ok(Client { root: isolation::open_root(flag, RootKind::Client)? })
    }

    fn record_path(&self, spec: &str) -> PathBuf {
        self.root.join("specs").join(format!("{spec}.json"))
    }

    fn spec_lock(&self, spec: &str) -> Outcome<crate::support::Lock> {
        lock(&self.root.join("locks").join(format!("spec-{spec}.lock")))
    }

    fn repo_lock(&self, primary: &Path) -> Outcome<crate::support::Lock> {
        let key = &sha256::hex(primary.to_string_lossy().as_bytes())[..16];
        lock(&self.root.join("locks").join(format!("repo-{key}.lock")))
    }

    fn read(&self, spec: &str) -> Outcome<Option<Json>> {
        read_json(&self.record_path(spec))
    }

    fn write(&self, spec: &str, record: &Json) -> Outcome<()> {
        write_json(&self.record_path(spec), record)
    }

    fn existing(&self, spec: &str) -> Outcome<Json> {
        self.read(spec)?.ok_or_else(|| Fail::new("SPEC_UNKNOWN", format!("no worktree record for {spec}")))
    }

    fn start_result(record: &Json, claim: &Json, resumed: bool) -> Json {
        Json::object()
            .with("ok", true)
            .with("version", 1i64)
            .with("spec", record.get("spec").cloned().unwrap_or(Json::Null))
            .with("worktree", record.get("worktree").cloned().unwrap_or(Json::Null))
            .with("branch", record.get("branch").cloned().unwrap_or(Json::Null))
            .with("base", record.get("base").cloned().unwrap_or(Json::Null))
            .with("generation", record.get("generation").cloned().unwrap_or(Json::Null))
            .with("resumed", resumed)
            .with("claim", custody::receipt(record.str("spec").unwrap_or_default(), claim))
    }

    /// Starts or resumes the Spec's worktree from the integration tip and takes its author claim.
    pub fn start(&self, spec: &str, primary: &Path, input: &Json) -> Outcome<Json> {
        spec_id(spec)?;
        let repo = repository(primary)?;
        let request = custody::request_id(input)?;
        let digest = custody::request_digest(&format!("start\n{spec}\n{}", repo.primary.display()), input);
        let _spec = self.spec_lock(spec)?;
        let previous = self.read(spec)?;
        if let Some(record) = previous.as_ref().filter(|r| r.str("state") != Some("retired")) {
            if record.str("repository") != Some(&*repo.primary.to_string_lossy()) {
                return Err(Fail::new(
                    "SPEC_REPOSITORY_CONFLICT",
                    format!("{spec} already has a worktree for {}", str_of(record, "repository")),
                ));
            }
            return self.resume(spec, &repo, record.clone(), input, &request, &digest);
        }
        if let Some(record) = &previous
            && custody::replay(record.get("requests").unwrap_or(&Json::Null), &request, &digest)?.is_some()
        {
            return Err(Fail::new("CLAIM_ENDED", "that start was for a worktree that has since retired; start with a new requestId"));
        }
        let generation = random_hex(8)?;
        let claim = custody::new_claim(input, &generation, "author")?;
        let branch = format!("slipjay-native/{spec}");
        let worktree = self.root.join("worktrees").join(spec);
        let git = Git::at(&repo.primary);
        let _repo = self.repo_lock(&repo.primary)?;
        let base = fetch_integration(&git, &repo.url, &repo.branch)?;
        if branch_tip(&git, &branch)?.is_some() {
            return Err(Fail::new("BRANCH_EXISTS", format!("branch {branch} already exists and is not managed by this root")));
        }
        if fs::symlink_metadata(&worktree).is_ok() {
            return Err(Fail::new("WORKTREE_PATH_OCCUPIED", format!("{} already exists", worktree.display())));
        }
        let mut record = Json::object()
            .with("version", 1i64)
            .with("spec", spec)
            .with("repository", path_json(&repo.primary))
            .with("remote", &repo.remote)
            .with("remoteUrl", &repo.url)
            .with("integrationBranch", &repo.branch)
            .with("branch", &branch)
            .with("worktree", path_json(&worktree))
            .with("base", &base)
            .with("generation", &generation)
            .with("state", "preparing")
            .with(
                "pendingStart",
                Json::object()
                    .with("requestId", &request)
                    .with("digest", &digest)
                    .with("claimId", claim.get("claimId").cloned().unwrap_or(Json::Null)),
            )
            .with("claims", vec![claim])
            .with("requests", previous.as_ref().and_then(|p| p.get("requests").cloned()).unwrap_or_else(Json::object))
            .with("operations", Vec::<Json>::new())
            .with("deliveries", Vec::<Json>::new())
            .with("createdAt", now_ms());
        self.write(spec, &record)?;
        fault("start-after-record");
        git.ok(&["worktree", "add", "--quiet", "-b", &branch, &worktree.to_string_lossy(), &base])?;
        fault("start-after-worktree");
        self.finish_start(spec, &mut record, &request, &digest, false)
    }

    fn finish_start(&self, spec: &str, record: &mut Json, request: &str, digest: &str, resumed: bool) -> Outcome<Json> {
        let claim_id = record.get("pendingStart").and_then(|p| p.str("claimId")).map(str::to_string);
        let claims = claims_of(record);
        let claim = claims
            .iter()
            .find(|c| c.str("claimId") == claim_id.as_deref())
            .cloned()
            .ok_or_else(|| Fail::new("STATE_UNREADABLE", "the pending start names no claim"))?;
        record.set("state", "ready");
        if let Json::Object(map) = record {
            map.remove("pendingStart");
        }
        let result = Self::start_result(record, &claim, resumed);
        remember(record, request, "start", digest, &result);
        self.write(spec, record)?;
        Ok(result)
    }

    /// Completes an interrupted preparation without disturbing anything already in place.
    fn complete_preparation(&self, repo: &Repository, record: &Json) -> Outcome<()> {
        let git = Git::at(&repo.primary);
        let _repo = self.repo_lock(&repo.primary)?;
        let worktree = PathBuf::from(str_of(record, "worktree"));
        let branch = str_of(record, "branch");
        let base = str_of(record, "base");
        if registered(&git, &worktree, &branch)? {
            return Ok(());
        }
        if fs::symlink_metadata(&worktree).is_ok() {
            return Err(Fail::new(
                "PREPARATION_UNSAFE",
                format!("{} exists but is not this Spec's worktree; recovery required", worktree.display()),
            ));
        }
        match branch_tip(&git, &branch)? {
            Some(tip) if tip == base => git.ok(&["worktree", "add", "--quiet", &worktree.to_string_lossy(), &branch]).map(|_| ()),
            Some(_) => Err(Fail::new("PREPARATION_UNSAFE", format!("{branch} moved during an interrupted start; recovery required"))),
            None => git.ok(&["worktree", "add", "--quiet", "-b", &branch, &worktree.to_string_lossy(), &base]).map(|_| ()),
        }
    }

    fn resume(&self, spec: &str, repo: &Repository, mut record: Json, input: &Json, request: &str, digest: &str) -> Outcome<Json> {
        let state = str_of(&record, "state");
        if state == "retiring" {
            return Err(Fail::new("CLAIM_RETIRING", format!("{spec}'s worktree is being retired")));
        }
        let claims = claims_of(&record);
        let pending = record.get("pendingStart").cloned();
        if let Some(result) = custody::replay(record.get("requests").unwrap_or(&Json::Null), request, digest)? {
            let claim_id = result.get("claim").and_then(|c| c.str("claimId")).unwrap_or_default();
            if claims.iter().any(|c| c.str("claimId") == Some(claim_id) && custody::ended(c)) {
                return Err(Fail::new("CLAIM_ENDED", "that start's claim has ended; start with a new requestId"));
            }
            return Ok(result);
        }
        let owner = custody::required(input, "ownerId")?;
        let hash = custody::credential_hash(input, "credential")?;
        let authors: Vec<&Json> = claims.iter().filter(|c| c.str("role") == Some("author") && !custody::ended(c)).collect();
        let mine = authors
            .iter()
            .find(|c| c.str("ownerId") == Some(owner.as_str()) && sha256::constant_time_eq(c.str("credentialHash").unwrap_or(""), &hash));
        if let Some(claim) = mine {
            if state == "preparing" {
                self.complete_preparation(repo, &record)?;
                let pending_digest = pending.as_ref().and_then(|p| p.str("digest")).unwrap_or_default().to_string();
                let pending_request = pending.as_ref().and_then(|p| p.str("requestId")).unwrap_or_default().to_string();
                let result = self.finish_start(spec, &mut record, &pending_request, &pending_digest, true)?;
                if pending_request != request {
                    remember(&mut record, request, "start", digest, &result);
                    self.write(spec, &record)?;
                }
                return Ok(result);
            }
            self.verify_worktree(&record)?;
            let result = Self::start_result(&record, claim, true);
            remember(&mut record, request, "start", digest, &result);
            self.write(spec, &record)?;
            return Ok(result);
        }
        if !authors.is_empty() {
            let owners: Vec<Json> = authors.iter().map(|c| custody::public(c)).collect();
            return Err(Fail::new(
                "CLAIM_OWNER_CONFLICT",
                format!("{spec} is owned by {}", authors[0].str("ownerId").unwrap_or("another caller")),
            )
            .detail(Json::object().with("owners", owners)));
        }
        if state != "ready" {
            return Err(Fail::new("PREPARATION_UNSAFE", format!("{spec} is {state} with no author claim; recovery required")));
        }
        self.verify_worktree(&record)?;
        let claim = custody::new_claim(input, &str_of(&record, "generation"), "author")?;
        let mut claims = claims;
        claims.push(claim.clone());
        record.set("claims", claims);
        let result = Self::start_result(&record, &claim, true);
        remember(&mut record, request, "start", digest, &result);
        self.write(spec, &record)?;
        Ok(result)
    }

    fn verify_worktree(&self, record: &Json) -> Outcome<()> {
        let git = Git::at(Path::new(&str_of(record, "repository")));
        let worktree = PathBuf::from(str_of(record, "worktree"));
        if !worktree.starts_with(self.root.join("worktrees")) || !registered(&git, &worktree, &str_of(record, "branch"))? {
            return Err(Fail::new(
                "WORKTREE_UNVERIFIED",
                format!("{} is not registered with its branch; recovery required", worktree.display()),
            ));
        }
        Ok(())
    }

    pub fn status(&self, spec: &str) -> Outcome<Json> {
        spec_id(spec)?;
        let record = self.existing(spec)?;
        let claims = claims_of(&record);
        let present = fs::symlink_metadata(str_of(&record, "worktree")).is_ok();
        let custody_state = match record.str("state") {
            Some("retiring") => "retiring",
            Some("retired") => "retired",
            Some("preparing") => RECOVERY_REQUIRED,
            _ => custody_summary(&claims),
        };
        Ok(Json::object()
            .with("ok", true)
            .with("version", 1i64)
            .with("spec", spec)
            .with("state", record.get("state").cloned().unwrap_or(Json::Null))
            .with("custody", custody_state)
            .with("worktree", record.get("worktree").cloned().unwrap_or(Json::Null))
            .with("worktreePresent", present)
            .with("branch", record.get("branch").cloned().unwrap_or(Json::Null))
            .with("base", record.get("base").cloned().unwrap_or(Json::Null))
            .with("generation", record.get("generation").cloned().unwrap_or(Json::Null))
            .with("claims", claims.iter().map(custody::public).collect::<Vec<_>>())
            .with("operations", record.get("operations").cloned().unwrap_or(Json::Array(vec![])))
            .with("deliveries", record.get("deliveries").cloned().unwrap_or(Json::Array(vec![]))))
    }

    /// Adds a further claim (a review or pin) on a prepared worktree.
    pub fn acquire(&self, spec: &str, input: &Json) -> Outcome<Json> {
        spec_id(spec)?;
        let request = custody::request_id(input)?;
        let digest = custody::request_digest(&format!("acquire\n{spec}"), input);
        let _spec = self.spec_lock(spec)?;
        let mut record = self.existing(spec)?;
        if let Some(result) = custody::replay(record.get("requests").unwrap_or(&Json::Null), &request, &digest)? {
            return Ok(result);
        }
        if record.str("state") != Some("ready") {
            return Err(Fail::new("CLAIM_CHECKOUT_UNAVAILABLE", format!("{spec} is {}", str_of(&record, "state"))));
        }
        if let Some(asserted) = custody::optional(input, "generation")?
            && Some(asserted.as_str()) != record.str("generation")
        {
            return Err(Fail::new("CLAIM_GENERATION_MISMATCH", "the worktree has another generation"));
        }
        self.verify_worktree(&record)?;
        let claim = custody::new_claim(input, &str_of(&record, "generation"), "review")?;
        let mut claims = claims_of(&record);
        claims.push(claim.clone());
        record.set("claims", claims);
        let result = custody::receipt(spec, &claim).with("ok", true).with("version", 1i64);
        remember(&mut record, &request, "acquire", &digest, &result);
        self.write(spec, &record)?;
        Ok(result)
    }

    /// Ends a claim with evidence that its obligations settled.
    pub fn release(&self, spec: &str, input: &Json) -> Outcome<Json> {
        self.end_claim(spec, input, false)
    }

    /// Ends a claim by an acknowledged handoff to a successor with a new credential.
    pub fn transfer(&self, spec: &str, input: &Json) -> Outcome<Json> {
        self.end_claim(spec, input, true)
    }

    fn end_claim(&self, spec: &str, input: &Json, transfer: bool) -> Outcome<Json> {
        spec_id(spec)?;
        let operation = if transfer { "transfer" } else { "release" };
        let request = custody::request_id(input)?;
        let digest = custody::request_digest(&format!("{operation}\n{spec}"), input);
        let _spec = self.spec_lock(spec)?;
        let mut record = self.existing(spec)?;
        if let Some(result) = custody::replay(record.get("requests").unwrap_or(&Json::Null), &request, &digest)? {
            return Ok(result);
        }
        let mut claims = claims_of(&record);
        let index = custody::authenticate(&claims, &str_of(&record, "generation"), input)?;
        let settlement = custody::required(input, "settlementRef")?;
        let now = now_ms();
        let mut result = Json::object()
            .with("ok", true)
            .with("version", 1i64)
            .with("spec", spec)
            .with("claimId", claims[index].get("claimId").cloned().unwrap_or(Json::Null))
            .with("generation", record.get("generation").cloned().unwrap_or(Json::Null));
        if transfer {
            let next = input.get("next").ok_or_else(|| Fail::new("CLAIM_REQUEST_INVALID", "transfer needs next"))?;
            let role = claims[index].str("role").unwrap_or("author").to_string();
            let successor = custody::new_claim(&next.clone().with("role", role), &str_of(&record, "generation"), "author")?;
            if successor.str("credentialHash") == claims[index].str("credentialHash") {
                return Err(Fail::new("CLAIM_REQUEST_INVALID", "the successor needs a new credential"));
            }
            claims[index].set("state", custody::TRANSFERRED);
            claims[index].set("successorClaimId", successor.get("claimId").cloned().unwrap_or(Json::Null));
            result.set("transferred", true);
            result.set("claim", custody::receipt(spec, &successor));
            claims.push(successor);
        } else {
            claims[index].set("state", custody::RELEASED);
            result.set("released", true);
        }
        claims[index].set("settlementRef", settlement);
        claims[index].set("endedAt", now);
        record.set("claims", claims);
        remember(&mut record, &request, operation, &digest, &result);
        self.write(spec, &record)?;
        Ok(result)
    }

    /// Submits the worktree's commit to the runner as an immutable named source and, unless
    /// `wait` is zero, waits for its outcome. Retrying with the same submission reuses the
    /// operation, so a lost reply never publishes twice.
    pub fn land(&self, spec: &str, input: &Json, runner_root: Option<&str>, commit: &str, wait: Duration) -> Outcome<Json> {
        spec_id(spec)?;
        let runner = isolation::open_root(runner_root, RootKind::Runner)?;
        let (operation_id, nonce) = {
            let _spec = self.spec_lock(spec)?;
            let mut record = self.existing(spec)?;
            if record.str("state") != Some("ready") {
                return Err(Fail::new("CLAIM_CHECKOUT_UNAVAILABLE", format!("{spec} is {}", str_of(&record, "state"))));
            }
            let claims = claims_of(&record);
            let index = custody::authenticate(&claims, &str_of(&record, "generation"), input)?;
            if let (RECOVERY_REQUIRED, reason) = custody::effective(&claims[index]) {
                return Err(Fail::new(
                    "CLAIM_RECOVERY_REQUIRED",
                    format!("the claim is recovery-required ({}); transfer it first", reason.unwrap_or("unknown")),
                ));
            }
            self.verify_worktree(&record)?;
            let worktree = Git::at(Path::new(&str_of(&record, "worktree")));
            let submission = worktree.rev(commit).map_err(|_| Fail::new("SUBMISSION_INVALID", format!("{commit} is not a commit")))?;
            let dirty: Vec<String> = git::status(&worktree)?.into_iter().filter(|e| e.code != "!!").map(|e| e.path).collect();
            if !dirty.is_empty() {
                return Err(Fail::new("SUBMISSION_DIRTY", "commit or remove uncommitted changes and untracked files before submitting")
                    .detail(Json::object().with("paths", dirty.into_iter().take(20).map(Json::from).collect::<Vec<_>>())));
            }
            let mut operations = record.array("operations").cloned().unwrap_or_default();
            let existing = operations.iter().position(|o| o.str("submission") == Some(submission.as_str()));
            if let Some(found) = existing.and_then(|i| operations[i].get("result")).filter(|r| r.bool("terminal") == Some(true)) {
                return Ok(found.clone());
            }
            let operation_id = match existing {
                Some(i) => str_of(&operations[i], "operationId"),
                None => {
                    let id = format!("op-{}", random_hex(10)?);
                    operations.push(
                        Json::object()
                            .with("operationId", &id)
                            .with("submission", &submission)
                            .with("claimId", claims[index].get("claimId").cloned().unwrap_or(Json::Null))
                            .with("submittedAt", now_ms())
                            .with("result", Json::Null),
                    );
                    record.set("operations", operations);
                    self.write(spec, &record)?;
                    id
                }
            };
            if let Some(result) =
                read_json(&runner.join("results").join(format!("{operation_id}.json")))?.filter(|r| r.bool("terminal") == Some(true))
            {
                drop(_spec);
                return self.record_result(spec, &operation_id, result);
            }
            let url = str_of(&record, "remoteUrl");
            isolation::local_remote(&url)?;
            let reference = format!("{SUBMISSION_REFS}/{spec}/{operation_id}");
            match worktree.remote_tip(&url, &reference)? {
                None => {
                    worktree.ok(&[
                        "push",
                        "--quiet",
                        &format!("--force-with-lease={reference}:"),
                        "--",
                        &url,
                        &format!("{submission}:{reference}"),
                    ])?;
                }
                Some(existing) if existing == submission => {}
                Some(_) => return Err(Fail::new("SUBMISSION_REF_CONFLICT", format!("{reference} names another commit"))),
            }
            let nonce = random_hex(8)?;
            let request = Json::object()
                .with("version", 1i64)
                .with("operationId", &operation_id)
                .with("spec", spec)
                .with("remote", &url)
                .with("integrationBranch", record.get("integrationBranch").cloned().unwrap_or(Json::Null))
                .with("submission", &submission)
                .with("submissionRef", &reference)
                .with("requestNonce", &nonce)
                .with("submittedAt", now_ms());
            write_json(&runner.join("inbox").join(format!("{operation_id}.json")), &request)?;
            fault("land-after-submit");
            (operation_id, nonce)
        };
        if wait.is_zero() {
            return Ok(Json::object()
                .with("ok", true)
                .with("operationId", &operation_id)
                .with("outcome", "submitted")
                .with("terminal", false));
        }
        let deadline = Instant::now() + wait;
        let result_path = runner.join("results").join(format!("{operation_id}.json"));
        loop {
            if let Some(result) = read_json(&result_path)?
                && (result.bool("terminal") == Some(true) || result.str("requestNonce") == Some(nonce.as_str()))
            {
                return self.record_result(spec, &operation_id, result);
            }
            if Instant::now() >= deadline {
                return Err(Fail::new("LANDING_PENDING", format!("{operation_id} has no outcome yet; run land again to follow it"))
                    .detail(Json::object().with("operationId", &operation_id)));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn record_result(&self, spec: &str, operation_id: &str, result: Json) -> Outcome<Json> {
        let _spec = self.spec_lock(spec)?;
        let mut record = self.existing(spec)?;
        let mut operations = record.array("operations").cloned().unwrap_or_default();
        if let Some(operation) = operations.iter_mut().find(|o| o.str("operationId") == Some(operation_id)) {
            operation.set("result", result.clone());
        }
        record.set("operations", operations);
        if result.str("outcome") == Some("published") {
            let mut deliveries = record.array("deliveries").cloned().unwrap_or_default();
            if !deliveries.iter().any(|d| d.str("operationId") == Some(operation_id)) {
                let published = result.get("published").cloned().unwrap_or(Json::Null);
                deliveries.push(
                    Json::object()
                        .with("operationId", operation_id)
                        .with("submission", result.get("submission").cloned().unwrap_or(Json::Null))
                        .with("candidate", published.get("candidate").cloned().unwrap_or(Json::Null))
                        .with("base", published.get("base").cloned().unwrap_or(Json::Null))
                        .with("attempt", published.get("attempt").cloned().unwrap_or(Json::Null)),
                );
                record.set("deliveries", deliveries);
            }
        }
        self.write(spec, &record)?;
        Ok(result)
    }

    /// What keeps the worktree: content, unpublished commits or unproven delivery.
    fn retirement_blockers(&self, record: &Json) -> Outcome<Vec<Json>> {
        let repository = Git::at(Path::new(&str_of(record, "repository")));
        let worktree_path = PathBuf::from(str_of(record, "worktree"));
        let branch = str_of(record, "branch");
        self.verify_worktree(record)?;
        let integration = fetch_integration(&repository, &str_of(record, "remoteUrl"), &str_of(record, "integrationBranch"))?;
        let generated = generated_paths(&policy(&repository, &integration)?);
        let worktree = Git::at(&worktree_path);
        let mut blockers = Vec::new();
        let blocker = |kind: &str, detail: Json| Json::object().with("kind", kind).with("detail", detail);
        for entry in git::status(&worktree)? {
            match entry.code.as_str() {
                "!!" if git::generated_match(&generated, &entry.path) => {}
                "!!" | "??" => blockers.push(blocker("unique-files", Json::from(entry.path))),
                _ => blockers.push(blocker("unpublished-changes", Json::from(entry.path))),
            }
        }
        let tip = branch_tip(&repository, &branch)?.unwrap_or_default();
        let deliveries = record.array("deliveries").cloned().unwrap_or_default();
        match deliveries.iter().find(|d| d.str("submission") == Some(tip.as_str())) {
            None if deliveries.is_empty() => blockers.push(blocker("undelivered", Json::from(tip))),
            None => blockers.push(blocker("unpublished-commits", Json::from(tip))),
            Some(delivery) => {
                let candidate = delivery.str("candidate").unwrap_or_default();
                if !git::is_sha(candidate) || !repository.is_ancestor(candidate, &integration).unwrap_or(false) {
                    blockers.push(blocker("delivery-unproven", Json::from(candidate)));
                }
            }
        }
        Ok(blockers)
    }

    /// Reclaims a delivered, unclaimed worktree and its branch. Any live or recovery-required
    /// claim, unique file, unpublished change or commit, or unproven delivery keeps it.
    pub fn retire(&self, spec: &str) -> Outcome<Json> {
        spec_id(spec)?;
        let _spec = self.spec_lock(spec)?;
        let mut record = self.existing(spec)?;
        let state = str_of(&record, "state");
        if state == "retired" {
            return Ok(Json::object().with("ok", true).with("spec", spec).with("retired", true).with("already", true));
        }
        if state == "preparing" {
            return Err(Fail::new("RETIREMENT_REFUSED", format!("{spec}'s start was interrupted; resume it first")));
        }
        let claims = claims_of(&record);
        let held: Vec<Json> = claims.iter().filter(|c| !custody::ended(c)).map(custody::public).collect();
        if !held.is_empty() {
            return Err(Fail::new("CLAIM_RETAINED", format!("{spec} still has {} unreleased claim(s)", held.len()))
                .detail(Json::object().with("claims", held)));
        }
        let repository = Git::at(Path::new(&str_of(&record, "repository")));
        let worktree = PathBuf::from(str_of(&record, "worktree"));
        let branch = str_of(&record, "branch");
        let present = registered(&repository, &worktree, &branch)?;
        if present {
            let blockers = self.retirement_blockers(&record)?;
            if !blockers.is_empty() {
                if state == "retiring" {
                    record.set("state", "ready");
                    self.write(spec, &record)?;
                }
                return Err(Fail::new("RETIREMENT_REFUSED", format!("{spec}'s worktree holds work that is not safely delivered"))
                    .detail(Json::object().with("blockers", blockers)));
            }
        } else if state != "retiring" || fs::symlink_metadata(&worktree).is_ok() {
            return Err(Fail::new(
                "WORKTREE_UNVERIFIED",
                format!("{} is not registered with its branch; recovery required", worktree.display()),
            ));
        }
        let tip = branch_tip(&repository, &branch)?;
        let delivered: Vec<String> = record
            .array("deliveries")
            .map(|d| d.iter().filter_map(|x| x.str("submission").map(str::to_string)).collect())
            .unwrap_or_default();
        if let Some(tip) = &tip
            && !delivered.contains(tip)
        {
            return Err(Fail::new("RETIREMENT_REFUSED", format!("{branch} holds undelivered commit {tip}")));
        }
        record.set("state", "retiring");
        record.set("retirement", Json::object().with("startedAt", now_ms()).with("pid", i64::from(std::process::id())));
        self.write(spec, &record)?;
        fault("retire-after-fence");
        let _repo = self.repo_lock(Path::new(&str_of(&record, "repository")))?;
        if present {
            // Without --force Git itself refuses a worktree that gained changes or untracked files.
            if let Err(failure) = repository.ok(&["worktree", "remove", &worktree.to_string_lossy()]) {
                record.set("state", "ready");
                self.write(spec, &record)?;
                return Err(Fail::new("WORKING_COPY_CHANGED", failure.reason));
            }
        }
        if let Some(tip) = tip {
            repository.ok(&["update-ref", "-d", &format!("refs/heads/{branch}"), &tip])?;
        }
        repository.ok(&["worktree", "prune"])?;
        record.set("state", "retired");
        record.set("retiredAt", now_ms());
        self.write(spec, &record)?;
        Ok(Json::object()
            .with("ok", true)
            .with("spec", spec)
            .with("retired", true)
            .with("worktree", path_json(&worktree))
            .with("branch", branch))
    }
}
