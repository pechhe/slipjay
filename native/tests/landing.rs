//! Immutable submission, verification on the exact base, and exactly-once publication.

mod support;

use slipjay_native::json::Json;
use std::fs;
use std::process::Stdio;
use support::{Sandbox, Spawned, path_of};

fn begin(sandbox: &Sandbox, spec: &str) -> (Json, std::path::PathBuf, Json) {
    let author = sandbox.claim(&format!("{spec}-author"), Some(std::process::id()));
    let started = sandbox.start(spec, &author);
    let worktree = path_of(&started, "worktree");
    let auth = Sandbox::auth(&started, &author.credential);
    (started, worktree, auth)
}

fn published(result: &Json) -> (String, String, i64) {
    assert_eq!(result.str("outcome"), Some("published"), "{}", result.dump());
    let published = result.get("published").unwrap();
    (published.str("candidate").unwrap().to_string(), published.str("base").unwrap().to_string(), published.int("attempt").unwrap())
}

#[test]
fn a_failing_check_leaves_integration_alone_and_a_corrected_retry_lands_on_the_moved_base() {
    let sandbox = Sandbox::ready();
    let (_, worktree, auth) = begin(&sandbox, "SJ-fix");
    let before = sandbox.remote_main();
    sandbox.write(&worktree.join("feature.txt"), "feature\n");
    sandbox.write(&worktree.join("FAIL"), "make the declared check fail\n");
    let failing = sandbox.commit_all(&worktree, "Add feature (with a failing check)");

    sandbox.land("SJ-fix", &auth, &["--no-wait"]);
    sandbox.drain();
    let (code, rejected) = sandbox.land("SJ-fix", &auth, &[]);
    assert_eq!(code, 1, "{}", rejected.dump());
    assert_eq!(rejected.str("outcome"), Some("rejected"));
    assert_eq!(rejected.bool("terminal"), Some(true));
    assert_eq!(rejected.str("submission"), Some(failing.as_str()));
    let check = &rejected.array("attempts").unwrap()[0].array("checks").unwrap()[0];
    assert_eq!(check.int("exitCode"), Some(1));
    assert!(fs::read_to_string(path_of(check, "log")).unwrap().contains("declared check failed"));
    assert_eq!(sandbox.remote_main(), before, "a failed check never touches integration");
    assert_eq!(sandbox.git(&worktree, &["rev-parse", "HEAD"]), failing, "the author's work is intact");
    assert!(worktree.join("feature.txt").exists());

    // Integration moves independently; the corrected submission lands on the new tip.
    let moved = sandbox.advance_integration("elsewhere.txt", "independent\n");
    sandbox.git(&worktree, &["rm", "-q", "FAIL"]);
    let fixed = sandbox.commit_all(&worktree, "Remove the failing marker");
    sandbox.land("SJ-fix", &auth, &["--no-wait"]);
    sandbox.drain();
    let (code, result) = sandbox.land("SJ-fix", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let (candidate, base, _) = published(&result);
    assert_eq!(result.str("submission"), Some(fixed.as_str()));
    assert_eq!(base, moved, "verified and published on the moved integration tip");
    assert_eq!(sandbox.remote_main(), candidate);
    assert_eq!(sandbox.git(&sandbox.remote, &["rev-parse", &format!("{candidate}^")]), moved, "one parent: the exact base");
    assert_eq!(sandbox.git(&sandbox.remote, &["show", &format!("{candidate}:feature.txt")]), "feature");
    assert!(sandbox.git_output(&sandbox.remote, &["cat-file", "-e", &format!("{candidate}:FAIL")]).status.code() != Some(0));
    sandbox.assert_isolated();
}

#[test]
fn edits_after_submission_cannot_change_what_is_published() {
    let sandbox = Sandbox::ready();
    let (_, worktree, auth) = begin(&sandbox, "SJ-immutable");
    sandbox.write(&worktree.join("payload.txt"), "submitted version\n");
    let submitted = sandbox.commit_all(&worktree, "Submit the payload");
    let (code, submitted_reply) = sandbox.land("SJ-immutable", &auth, &["--no-wait"]);
    assert_eq!(code, 0, "{}", submitted_reply.dump());
    let operation = submitted_reply.str("operationId").unwrap().to_string();

    // Later commits and edits in the worktree, and a forced move of its branch.
    sandbox.write(&worktree.join("payload.txt"), "edited after submission\n");
    sandbox.commit_all(&worktree, "Edit after submission");
    sandbox.write(&worktree.join("payload.txt"), "uncommitted edit\n");
    let reference = format!("refs/slipjay-native/submissions/SJ-immutable/{operation}");
    assert_eq!(sandbox.git(&sandbox.remote, &["rev-parse", &reference]), submitted, "the submission is a named ref");

    sandbox.drain();
    let result = sandbox.ok_runner(&["status", "--operation", &operation]);
    assert_eq!(result.str("outcome"), Some("published"), "{}", result.dump());
    let candidate = sandbox.remote_main();
    assert_eq!(sandbox.git(&sandbox.remote, &["show", &format!("{candidate}:payload.txt")]), "submitted version");
    let message = sandbox.git(&sandbox.remote, &["log", "-1", "--format=%B", &candidate]);
    assert!(message.contains(&format!("Slipjay-Submission: {submitted}")), "{message}");
    assert!(message.contains("Slipjay-Spec: SJ-immutable"));
    // The dirty worktree refuses a further submission rather than dropping the edit.
    let (code, dirty) = sandbox.land("SJ-immutable", &auth, &["--no-wait"]);
    assert_eq!((code, dirty.str("code")), (1, Some("SUBMISSION_DIRTY")), "{}", dirty.dump());
    sandbox.assert_isolated();
}

#[test]
fn a_real_conflict_is_refused_and_leaves_the_authors_work_intact() {
    let sandbox = Sandbox::ready();
    let (_, first, first_auth) = begin(&sandbox, "SJ-first");
    let (_, second, second_auth) = begin(&sandbox, "SJ-second");
    sandbox.write(&first.join("shared.txt"), "line one\nfirst's version\nline three\n");
    sandbox.commit_all(&first, "First edits line two");
    sandbox.write(&second.join("shared.txt"), "line one\nsecond's version\nline three\n");
    sandbox.write(&second.join("second-only.txt"), "kept\n");
    let second_head = sandbox.commit_all(&second, "Second edits line two");

    sandbox.land("SJ-first", &first_auth, &["--no-wait"]);
    sandbox.drain();
    let (code, landed) = sandbox.land("SJ-first", &first_auth, &[]);
    assert_eq!(code, 0, "{}", landed.dump());
    let after_first = sandbox.remote_main();

    sandbox.land("SJ-second", &second_auth, &["--no-wait"]);
    sandbox.drain();
    let (code, conflict) = sandbox.land("SJ-second", &second_auth, &[]);
    assert_eq!(code, 1, "{}", conflict.dump());
    assert_eq!(conflict.str("outcome"), Some("conflict"));
    assert_eq!(conflict.get("reason").unwrap().array("paths").unwrap(), &vec![Json::from("shared.txt")]);
    assert_eq!(sandbox.remote_main(), after_first, "a conflict publishes nothing");
    assert_eq!(sandbox.git(&second, &["rev-parse", "HEAD"]), second_head);
    assert_eq!(sandbox.git(&second, &["status", "--porcelain"]), "");
    assert_eq!(fs::read_to_string(second.join("shared.txt")).unwrap(), "line one\nsecond's version\nline three\n");
    sandbox.assert_isolated();
}

#[test]
fn integration_moving_after_a_pass_forces_verification_on_the_exact_new_base() {
    let sandbox = Sandbox::ready();
    let (_, worktree, auth) = begin(&sandbox, "SJ-race");
    let first_base = sandbox.remote_main();
    sandbox.write(&worktree.join("race.txt"), "racing change\n");
    let submission = sandbox.commit_all(&worktree, "Race integration");
    // The declared check itself advances integration on a disjoint path once, after the candidate passed.
    sandbox.write(&sandbox.home.join("advance-once"), &sandbox.remote.to_string_lossy());

    sandbox.land("SJ-race", &auth, &["--no-wait"]);
    sandbox.drain();
    let (code, result) = sandbox.land("SJ-race", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let attempts = result.array("attempts").unwrap();
    assert_eq!(attempts.len(), 2, "{}", result.dump());
    assert_eq!(attempts[0].str("base"), Some(first_base.as_str()));
    assert_eq!(attempts[0].str("state"), Some("base-moved"), "the lease refused the stale candidate");
    assert_eq!(attempts[0].array("checks").unwrap()[0].int("exitCode"), Some(0), "the first candidate had passed");
    let moved = attempts[0].str("movedTo").unwrap().to_string();
    let (candidate, base, attempt) = published(&result);
    assert_eq!((base.as_str(), attempt), (moved.as_str(), 2));
    assert_eq!(attempts[1].str("candidate"), Some(candidate.as_str()));
    assert_ne!(attempts[0].str("candidate"), Some(candidate.as_str()));
    let runs = fs::read_to_string(sandbox.home.join("check-runs")).unwrap();
    assert!(runs.lines().any(|l| l == format!("{first_base} {}", attempts[0].str("candidate").unwrap())));
    assert!(
        runs.lines().any(|l| l == format!("{moved} {candidate}")),
        "the published candidate was itself verified on the new base: {runs}"
    );
    assert_eq!(sandbox.remote_main(), candidate);
    assert_eq!(sandbox.git(&sandbox.remote, &["rev-parse", &format!("{candidate}^")]), moved);
    assert_eq!(
        sandbox.git(&sandbox.remote, &["show", &format!("{candidate}:disjoint-advance.txt")]),
        "advanced while a candidate was being verified"
    );
    assert_eq!(result.str("submission"), Some(submission.as_str()));
    sandbox.assert_isolated();
}

#[test]
fn a_lost_reply_after_publication_publishes_exactly_once() {
    let sandbox = Sandbox::ready();

    // The client dies while waiting; the runner publishes; the client retries the same operation.
    let (_, worktree, auth) = begin(&sandbox, "SJ-ack");
    sandbox.write(&worktree.join("ack.txt"), "one\n");
    let submission = sandbox.commit_all(&worktree, "Land once");
    // A bounded wait, and a guard that kills it if the test fails first.
    let mut waiting = sandbox.client_command(&["land", "--spec", "SJ-ack", "--wait-seconds", "60"]);
    waiting.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = Spawned::start(waiting);
    std::io::Write::write_all(&mut child.stdin.take().unwrap(), auth.dump().as_bytes()).unwrap();
    let inbox = sandbox.runner_root.join("inbox");
    sandbox.wait_for("the request in the runner inbox", || {
        fs::read_dir(&inbox).is_ok_and(|entries| entries.flatten().any(|e| e.file_name().to_string_lossy().starts_with("op-")))
    });
    child.kill().unwrap();
    child.wait().unwrap();
    sandbox.drain();
    let (code, first) = sandbox.land("SJ-ack", &auth, &[]);
    assert_eq!(code, 0, "{}", first.dump());
    let operation = first.str("operationId").unwrap().to_string();
    let (code, again) = sandbox.land("SJ-ack", &auth, &[]);
    assert_eq!(code, 0);
    assert_eq!(again.str("operationId"), Some(operation.as_str()), "the retry is the same operation");
    sandbox.drain();
    assert_eq!(sandbox.publications(&operation), 1);

    // The runner publishes and dies before recording it; the retried operation reconciles.
    let (_, worktree, auth) = begin(&sandbox, "SJ-crash");
    sandbox.write(&worktree.join("crash.txt"), "two\n");
    let crash_submission = sandbox.commit_all(&worktree, "Publish then crash");
    let (_, submitted) = sandbox.land("SJ-crash", &auth, &["--no-wait"]);
    let operation = submitted.str("operationId").unwrap().to_string();
    assert_eq!(sandbox.faulted_drain("runner-after-push"), 86);
    let tip = sandbox.remote_main();
    assert_eq!(sandbox.publications(&operation), 1, "the push happened before the crash");
    sandbox.land("SJ-crash", &auth, &["--no-wait"]);
    sandbox.drain();
    let (code, result) = sandbox.land("SJ-crash", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let (candidate, base, attempt) = published(&result);
    assert_eq!(candidate, tip);
    assert_eq!(sandbox.remote_main(), tip, "no second publication");
    assert_eq!(sandbox.publications(&operation), 1);
    assert_eq!(result.str("spec"), Some("SJ-crash"));
    assert_eq!(result.str("submission"), Some(crash_submission.as_str()));
    assert_eq!(sandbox.git(&sandbox.remote, &["rev-parse", &format!("{candidate}^")]), base);
    assert_eq!(attempt, 1);
    assert!(result.str("operationId").is_some());
    assert_ne!(submission, crash_submission);
    sandbox.assert_isolated();
}

#[test]
fn a_serving_runner_answers_a_waiting_client() {
    let sandbox = Sandbox::ready();
    let mut serve = std::process::Command::new(support::RUNNER);
    sandbox.apply_env(&mut serve);
    // The idle exit is a backstop; the guard kills the server whenever the test ends.
    serve
        .args(["serve", "--poll-ms", "50", "--idle-exit-ms", "120000", "--state-root"])
        .arg(&sandbox.runner_root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut server = Spawned::start(serve);
    // Once the server holds the root, a second runner process is refused.
    sandbox.wait_for("the serving runner to hold its root", || sandbox.runner(&["drain"]).1.str("code") == Some("RUNNER_BUSY"));
    let (_, worktree, auth) = begin(&sandbox, "SJ-serve");
    sandbox.write(&worktree.join("served.txt"), "served\n");
    sandbox.commit_all(&worktree, "Served landing");
    let (code_land, result) = sandbox.land("SJ-serve", &auth, &["--wait-seconds", "60"]);
    server.kill().unwrap();
    server.wait().unwrap();
    assert_eq!(code_land, 0, "{}", result.dump());
    assert_eq!(published(&result).0, sandbox.remote_main());
    sandbox.assert_isolated();
}

#[test]
fn a_runner_interrupted_before_publishing_publishes_only_a_candidate_verified_on_the_current_tip() {
    let sandbox = Sandbox::ready();
    let interrupted_drain = |sandbox: &Sandbox| {
        let mut runner = std::process::Command::new(support::RUNNER);
        sandbox.apply_env(&mut runner);
        runner.args(["drain", "--state-root"]).arg(&sandbox.runner_root).env("SLIPJAY_NATIVE_FAULT", "runner-before-push");
        assert_eq!(runner.output().unwrap().status.code(), Some(86));
    };

    // Integration unchanged: the verified candidate itself publishes, once.
    let (_, worktree, auth) = begin(&sandbox, "SJ-still");
    sandbox.write(&worktree.join("still.txt"), "still\n");
    sandbox.commit_all(&worktree, "Interrupted before the push");
    sandbox.land("SJ-still", &auth, &["--no-wait"]);
    interrupted_drain(&sandbox);
    let base = sandbox.remote_main();
    sandbox.drain();
    let (code, result) = sandbox.land("SJ-still", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let (candidate, published_base, attempt) = published(&result);
    assert_eq!((published_base.as_str(), attempt), (base.as_str(), 1));
    assert_eq!(sandbox.remote_main(), candidate);

    // Integration moved meanwhile: the stale verification is discarded and the next attempt re-verifies.
    let (_, worktree, auth) = begin(&sandbox, "SJ-moved");
    sandbox.write(&worktree.join("moved.txt"), "moved\n");
    sandbox.commit_all(&worktree, "Interrupted, then integration moved");
    sandbox.land("SJ-moved", &auth, &["--no-wait"]);
    interrupted_drain(&sandbox);
    let moved = sandbox.advance_integration("meanwhile.txt", "meanwhile\n");
    sandbox.drain();
    let (code, result) = sandbox.land("SJ-moved", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let attempts = result.array("attempts").unwrap();
    assert_eq!(attempts[0].str("state"), Some("base-moved"));
    let (candidate, published_base, attempt) = published(&result);
    assert_eq!((published_base.as_str(), attempt), (moved.as_str(), 2));
    let runs = fs::read_to_string(sandbox.home.join("check-runs")).unwrap();
    assert!(runs.lines().any(|l| l == format!("{moved} {candidate}")), "{runs}");
    assert_eq!(sandbox.publications(result.str("operationId").unwrap()), 1);
    sandbox.assert_isolated();
}

#[test]
fn integration_without_well_formed_checks_is_never_published_to() {
    let sandbox = Sandbox::ready();
    // The runner reads the checks from the integration tip, so each policy is put there first.
    for (n, policy, reason) in [
        (1, "{}", "declares no requiredLandingVerification"),
        (2, r#"{"requiredLandingVerification":[]}"#, "declares no requiredLandingVerification"),
        (3, r#"{"requiredLandingVerification":[{"executable":"sh","args":["check.sh",123]}]}"#, "malformed"),
        (4, r#"{"requiredLandingVerification":[{"executable":"sh","args":"check.sh"}]}"#, "malformed"),
        (5, r#"{"requiredLandingVerification":[{"args":["check.sh"]}]}"#, "malformed"),
    ] {
        let tip = sandbox.advance_integration("slipjay.json", policy);
        let spec = format!("SJ-unchecked-{n}");
        let (_, worktree, auth) = begin(&sandbox, &spec);
        sandbox.write(&worktree.join(format!("unchecked-{n}.txt")), "never verified\n");
        sandbox.commit_all(&worktree, "Must not publish unverified");
        sandbox.land(&spec, &auth, &["--no-wait"]);
        sandbox.drain();
        let (code, result) = sandbox.land(&spec, &auth, &[]);
        assert_eq!(code, 1, "{}", result.dump());
        assert_eq!(result.str("outcome"), Some("rejected"), "{}", result.dump());
        assert!(result.str("reason").is_some_and(|r| r.contains(reason)), "{policy}: {}", result.dump());
        assert_eq!(sandbox.remote_main(), tip, "{policy}: integration moved");
    }
    assert!(!sandbox.home.join("check-runs").exists(), "no check may run without a well-formed declaration");
    sandbox.assert_isolated();
}

#[test]
fn a_verification_the_runner_did_not_finish_is_never_published() {
    let sandbox = Sandbox::ready();
    let (_, worktree, auth) = begin(&sandbox, "SJ-cut");
    sandbox.write(&worktree.join("cut.txt"), "cut short\n");
    sandbox.commit_all(&worktree, "Runner stops mid-verification");
    sandbox.land("SJ-cut", &auth, &["--no-wait"]);
    let mut runner = std::process::Command::new(support::RUNNER);
    sandbox.apply_env(&mut runner);
    runner.args(["drain", "--state-root"]).arg(&sandbox.runner_root).env("SLIPJAY_NATIVE_FAULT", "runner-during-verify");
    assert_eq!(runner.output().unwrap().status.code(), Some(86));
    let base = sandbox.remote_main();
    assert!(!sandbox.home.join("check-runs").exists());

    sandbox.drain();
    let (code, result) = sandbox.land("SJ-cut", &auth, &[]);
    assert_eq!(code, 0, "{}", result.dump());
    let attempts = result.array("attempts").unwrap();
    assert_eq!(attempts[0].str("state"), Some("interrupted"), "{}", result.dump());
    let (candidate, published_base, attempt) = published(&result);
    assert_eq!((published_base.as_str(), attempt), (base.as_str(), 2));
    // The published candidate is the one whose checks actually ran.
    let runs = fs::read_to_string(sandbox.home.join("check-runs")).unwrap();
    assert_eq!(runs.lines().collect::<Vec<_>>(), vec![format!("{base} {candidate}")]);
    assert_eq!(sandbox.publications(result.str("operationId").unwrap()), 1);
    sandbox.assert_isolated();
}
