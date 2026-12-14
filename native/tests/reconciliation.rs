//! A publication counts only when Git proves the runner's own recorded, verified candidate is on
//! integration. Commit messages prove nothing, history length hides nothing, and evidence that
//! does not add up fails closed: no new candidate, no publication, no delivery and no retirement.

mod support;

use slipjay_native::json::Json;
use std::fs;
use std::path::PathBuf;
use support::{Sandbox, path_of};

struct Begun {
    started: Json,
    worktree: PathBuf,
    credential: String,
    auth: Json,
}

fn begin(sandbox: &Sandbox, spec: &str) -> Begun {
    let author = sandbox.claim(&format!("{spec}-author"), Some(std::process::id()));
    let started = sandbox.start(spec, &author);
    let worktree = path_of(&started, "worktree");
    let auth = Sandbox::auth(&started, &author.credential);
    Begun { started, worktree, credential: author.credential, auth }
}

fn check_runs(sandbox: &Sandbox) -> Vec<String> {
    fs::read_to_string(sandbox.home.join("check-runs")).unwrap_or_default().lines().map(str::to_string).collect()
}

/// Releases the author's claim, then shows retirement refuses because nothing was delivered.
fn retirement_refused_as_undelivered(sandbox: &Sandbox, spec: &str, begun: &Begun) {
    let mut release = Sandbox::auth(&begun.started, &begun.credential);
    release.set("settlementRef", "t3:closed-epoch-settled");
    sandbox.ok_client(&["claims", "release", "--spec", spec], Some(&release));
    let refusal = sandbox.refused_client(&["retire", "--spec", spec], None, "RETIREMENT_REFUSED");
    let kinds: Vec<&str> = refusal.get("detail").and_then(|d| d.array("blockers")).unwrap().iter().filter_map(|b| b.str("kind")).collect();
    assert!(kinds.contains(&"undelivered"), "{}", refusal.dump());
    let status = sandbox.ok_client(&["status", "--spec", spec], None);
    assert!(status.array("deliveries").is_none_or(Vec::is_empty), "{}", status.dump());
    assert!(begun.worktree.exists(), "the author's worktree is kept");
}

/// Submits again and lets the runner settle it: the outcome must be the non-terminal
/// `publication-uncertain`, which a waiting client would keep resubmitting rather than accept.
fn uncertain(sandbox: &Sandbox, spec: &str, begun: &Begun, operation: &str) -> Json {
    let (code, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    assert_eq!((code, submitted.str("operationId")), (0, Some(operation)), "{}", submitted.dump());
    sandbox.drain();
    let result = sandbox.ok_runner(&["status", "--operation", operation]);
    assert_eq!(result.str("outcome"), Some("publication-uncertain"), "{}", result.dump());
    assert_eq!(result.bool("terminal"), Some(false), "an operator can resolve it later: {}", result.dump());
    let reply = fs::read_to_string(sandbox.runner_root.join("results").join(format!("{operation}.json"))).unwrap();
    let reply = Json::parse(&reply).unwrap();
    assert_eq!((reply.bool("ok"), reply.get("published")), (Some(false), Some(&Json::Null)), "{}", reply.dump());
    result
}

fn operation_record(sandbox: &Sandbox, operation: &str) -> PathBuf {
    sandbox.runner_root.join("operations").join(operation).join("operation.json")
}

#[test]
fn an_unrelated_commit_naming_the_operation_never_counts_as_its_publication() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-forged";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("forged.txt"), "never verified\n");
    sandbox.write(&begun.worktree.join("FAIL"), "the declared check fails\n");
    let submission = sandbox.commit_all(&begun.worktree, "Work whose check fails");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();

    // A bystander's commit on integration carries every trailer the runner writes for this operation.
    let forged = sandbox.advance_integration_with_message(
        "bystander.txt",
        "unrelated\n",
        &format!(
            "Unrelated change\n\nSlipjay-Spec: {spec}\nSlipjay-Operation: {operation}\nSlipjay-Submission: {submission}\nSlipjay-Attempt: 1\n"
        ),
    );
    assert_eq!(sandbox.publications(&operation), 1, "the forged trailer is on integration");

    sandbox.drain();
    let (code, result) = sandbox.land(spec, &begun.auth, &[]);
    assert_eq!(code, 1, "{}", result.dump());
    assert_eq!(result.str("outcome"), Some("rejected"), "the trailer must not stand in for a publication: {}", result.dump());
    assert_eq!(result.bool("terminal"), Some(true));
    assert!(result.get("published").is_none_or(|p| *p == Json::Null), "{}", result.dump());
    let attempts = result.array("attempts").unwrap();
    assert_eq!(attempts.len(), 1, "{}", result.dump());
    assert_eq!(attempts[0].str("base"), Some(forged.as_str()), "verified on the real tip");
    assert_eq!(check_runs(&sandbox), vec![format!("{forged} {}", attempts[0].str("candidate").unwrap())]);
    assert_eq!(sandbox.remote_main(), forged, "nothing was published");

    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}

#[test]
fn a_corrected_submission_publishes_its_own_candidate_past_a_forged_trailer() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-past-forgery";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("real.txt"), "real\n");
    let submission = sandbox.commit_all(&begun.worktree, "Real work");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    let forged = sandbox.advance_integration_with_message(
        "bystander.txt",
        "unrelated\n",
        &format!("Unrelated change\n\nSlipjay-Operation: {operation}\nSlipjay-Submission: {submission}\n"),
    );

    sandbox.drain();
    let (code, result) = sandbox.land(spec, &begun.auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let published = result.get("published").unwrap();
    let candidate = published.str("candidate").unwrap();
    assert_ne!(candidate, forged, "the forged commit is never taken for the candidate");
    assert_eq!(published.str("base"), Some(forged.as_str()));
    assert_eq!(sandbox.remote_main(), candidate);
    assert_eq!(check_runs(&sandbox), vec![format!("{forged} {candidate}")], "the published candidate is the verified one");
    assert_eq!(sandbox.git(&sandbox.remote, &["show", &format!("{candidate}:real.txt")]), "real");
    sandbox.assert_isolated();
}

#[test]
fn a_lost_reply_reconciles_its_publication_after_a_long_history_advance() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-long";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("long.txt"), "published once\n");
    let submission = sandbox.commit_all(&begun.worktree, "Publish, then lose the record");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    let base = sandbox.remote_main();

    // The runner pushes and dies before recording it; integration then moves far past the publication.
    assert_eq!(sandbox.faulted_drain("runner-after-push"), 86);
    let candidate = sandbox.remote_main();
    assert_ne!(candidate, base);
    let tip = sandbox.advance_integration_by(600);

    sandbox.land(spec, &begun.auth, &["--no-wait"]);
    sandbox.drain();
    let (code, result) = sandbox.land(spec, &begun.auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let published = result.get("published").unwrap();
    assert_eq!(published.str("candidate"), Some(candidate.as_str()), "the original publication: {}", result.dump());
    assert_eq!(published.str("base"), Some(base.as_str()));
    assert_eq!(published.int("attempt"), Some(1));
    assert_eq!(result.array("attempts").unwrap().len(), 1, "{}", result.dump());
    assert_eq!(result.array("attempts").unwrap()[0].bool("reconciled"), Some(true));
    assert_eq!(result.str("submission"), Some(submission.as_str()));
    assert_eq!(sandbox.remote_main(), tip, "nothing published again");
    assert_eq!(sandbox.publications(&operation), 1);
    assert_eq!(check_runs(&sandbox).len(), 1, "the publication was not verified again");

    // The delivery is proven, so the released worktree retires.
    let mut release = Sandbox::auth(&begun.started, &begun.credential);
    release.set("settlementRef", "t3:closed-epoch-settled");
    sandbox.ok_client(&["claims", "release", "--spec", spec], Some(&release));
    let retired = sandbox.ok_client(&["retire", "--spec", spec], None);
    assert_eq!(retired.bool("retired"), Some(true), "{}", retired.dump());
    sandbox.assert_isolated();
}

#[test]
fn a_publication_git_cannot_prove_or_disprove_fails_closed() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-rewritten";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("rewritten.txt"), "pushed, then history was rewritten\n");
    sandbox.commit_all(&begun.worktree, "Push then lose the record");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-after-push"), 86);
    let base = sandbox.git(&sandbox.remote, &["rev-parse", "main^"]);

    // Integration is rewritten: neither the candidate nor the base it was verified on remains.
    let tree = sandbox.git(&sandbox.remote, &["rev-parse", &format!("{base}^{{tree}}")]);
    let orphan = sandbox.git(&sandbox.remote, &["commit-tree", &tree, "-m", "Rewritten history"]);
    sandbox.git(&sandbox.remote, &["update-ref", "refs/heads/main", &orphan]);

    // Landing again re-checks the same evidence; it never retries blindly.
    for _ in 0..2 {
        let result = uncertain(&sandbox, spec, &begun, &operation);
        assert_eq!(result.array("attempts").unwrap().len(), 1, "no new candidate: {}", result.dump());
        assert_eq!(sandbox.remote_main(), orphan, "no blind publication");
        assert_eq!(check_runs(&sandbox).len(), 1, "no verification on the rewritten history");
    }
    assert_eq!(sandbox.publications(&operation), 0);
    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}

#[test]
fn a_record_that_disagrees_with_the_published_commit_fails_closed() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-inconsistent";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("inconsistent.txt"), "pushed\n");
    sandbox.commit_all(&begun.worktree, "Push then lose the record");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-after-push"), 86);
    let candidate = sandbox.remote_main();

    // The durable record names the candidate but a different predecessor than the commit has.
    let other = sandbox.advance_integration("elsewhere.txt", "elsewhere\n");
    let path = operation_record(&sandbox, &operation);
    let mut record = Json::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    let mut attempts = record.array("attempts").unwrap().clone();
    assert_eq!(attempts[0].str("candidate"), Some(candidate.as_str()));
    assert_eq!(attempts[0].str("state"), Some("publishing"));
    attempts[0].set("base", other.as_str());
    record.set("attempts", attempts);
    fs::write(&path, record.dump()).unwrap();

    let result = uncertain(&sandbox, spec, &begun, &operation);
    assert!(result.str("reason").is_some_and(|r| r.contains("recorded base")), "{}", result.dump());
    assert_eq!(result.array("attempts").unwrap().len(), 1, "no new candidate: {}", result.dump());
    assert_eq!(sandbox.remote_main(), other, "no blind publication");
    assert_eq!(sandbox.publications(&operation), 1);
    assert_eq!(check_runs(&sandbox).len(), 1);
    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}

#[test]
fn a_candidate_merged_in_beside_integration_history_fails_closed() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-beside";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("beside.txt"), "pushed\n");
    sandbox.commit_all(&begun.worktree, "Push then lose the record");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-after-push"), 86);
    let candidate = sandbox.remote_main();
    let base = sandbox.git(&sandbox.remote, &["rev-parse", &format!("{candidate}^")]);

    // Integration is rewritten so the candidate is reachable only through a merge's second parent.
    let base_tree = sandbox.git(&sandbox.remote, &["rev-parse", &format!("{base}^{{tree}}")]);
    let sibling = sandbox.git(&sandbox.remote, &["commit-tree", &base_tree, "-p", &base, "-m", "Sibling of the candidate"]);
    let tree = sandbox.git(&sandbox.remote, &["rev-parse", &format!("{candidate}^{{tree}}")]);
    let merge = sandbox.git(&sandbox.remote, &["commit-tree", &tree, "-p", &sibling, "-p", &candidate, "-m", "Merge it in"]);
    sandbox.git(&sandbox.remote, &["update-ref", "refs/heads/main", &merge]);

    let result = uncertain(&sandbox, spec, &begun, &operation);
    assert!(result.str("reason").is_some_and(|r| r.contains("first-parent")), "{}", result.dump());
    assert_eq!(result.array("attempts").unwrap().len(), 1, "{}", result.dump());
    assert_eq!(sandbox.remote_main(), merge);
    assert_eq!(check_runs(&sandbox).len(), 1);
    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}

#[test]
fn a_record_naming_a_commit_the_runner_did_not_make_fails_closed() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-foreign";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("foreign.txt"), "verified, never pushed\n");
    sandbox.commit_all(&begun.worktree, "Stop before the push");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-before-push"), 86);
    let base = sandbox.remote_main();

    // A bystander's commit on the same base, and a damaged record that names it as the candidate.
    let foreign = sandbox.advance_integration("bystander.txt", "unrelated\n");
    assert_eq!(sandbox.git(&sandbox.remote, &["rev-parse", &format!("{foreign}^")]), base);
    let path = operation_record(&sandbox, &operation);
    let mut record = Json::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    let mut attempts = record.array("attempts").unwrap().clone();
    assert_eq!((attempts[0].str("state"), attempts[0].str("base")), (Some("publishing"), Some(base.as_str())));
    attempts[0].set("candidate", foreign.as_str());
    record.set("attempts", attempts);
    fs::write(&path, record.dump()).unwrap();

    let result = uncertain(&sandbox, spec, &begun, &operation);
    assert!(result.str("reason").is_some_and(|r| r.contains("its message lacks `Slipjay-")), "{}", result.dump());
    assert_eq!(sandbox.remote_main(), foreign, "no blind publication");
    assert_eq!(check_runs(&sandbox).len(), 1);
    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}

#[test]
fn a_pushed_attempt_that_lost_its_candidate_never_pushes_anything() {
    let sandbox = Sandbox::ready();
    let spec = "SJ-no-candidate";
    let begun = begin(&sandbox, spec);
    sandbox.write(&begun.worktree.join("lost.txt"), "verified, never pushed\n");
    sandbox.commit_all(&begun.worktree, "Stop before the push");
    let (_, submitted) = sandbox.land(spec, &begun.auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-before-push"), 86);
    let base = sandbox.remote_main();

    // The record still says `publishing` on the unchanged tip, but its candidate key is gone:
    // pushing it would send an empty source, deleting integration.
    let path = operation_record(&sandbox, &operation);
    let mut record = Json::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    let mut attempts = record.array("attempts").unwrap().clone();
    assert_eq!((attempts[0].str("state"), attempts[0].str("base")), (Some("publishing"), Some(base.as_str())));
    if let Json::Object(fields) = &mut attempts[0] {
        fields.remove("candidate");
    }
    record.set("attempts", attempts);
    fs::write(&path, record.dump()).unwrap();

    let result = uncertain(&sandbox, spec, &begun, &operation);
    assert!(result.str("reason").is_some_and(|r| r.contains("records no candidate")), "{}", result.dump());
    assert_eq!(sandbox.remote_main(), base, "integration is untouched");
    assert_eq!(check_runs(&sandbox).len(), 1);
    retirement_refused_as_undelivered(&sandbox, spec, &begun);
    sandbox.assert_isolated();
}
