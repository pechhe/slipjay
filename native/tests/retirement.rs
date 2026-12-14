//! Reclaiming delivered work, and everything that must keep a worktree.

mod support;

use slipjay_native::json::Json;
use std::fs;
use std::path::PathBuf;
use support::{Claim, Sandbox, path_of};

struct Delivered {
    started: Json,
    worktree: PathBuf,
    author: Claim,
}

fn deliver(sandbox: &Sandbox, spec: &str) -> Delivered {
    let author = sandbox.claim(&format!("{spec}-author"), Some(std::process::id()));
    let started = sandbox.start(spec, &author);
    let worktree = path_of(&started, "worktree");
    sandbox.write(&worktree.join(format!("{spec}.txt")), "delivered\n");
    sandbox.commit_all(&worktree, &format!("Deliver {spec}"));
    let auth = Sandbox::auth(&started, &author.credential);
    sandbox.land(spec, &auth, &["--no-wait"]);
    sandbox.drain();
    let (code, result) = sandbox.land(spec, &auth, &[]);
    assert_eq!((code, result.str("outcome")), (0, Some("published")), "{}", result.dump());
    Delivered { started, worktree, author }
}

fn release(sandbox: &Sandbox, spec: &str, receipt: &Json, credential: &str) {
    let mut input = Sandbox::auth(receipt, credential);
    input.set("settlementRef", "t3:closed-epoch-settled");
    sandbox.ok_client(&["claims", "release", "--spec", spec], Some(&input));
}

fn blockers(refusal: &Json) -> Vec<String> {
    refusal
        .get("detail")
        .and_then(|d| d.array("blockers"))
        .map(|b| b.iter().map(|x| x.str("kind").unwrap().to_string()).collect())
        .unwrap_or_default()
}

#[test]
fn releasing_the_last_claim_on_delivered_work_reclaims_its_worktree_and_branch_only() {
    let sandbox = Sandbox::ready();
    // Foreign work in the same repository: a worktree and a branch SlipJay does not manage.
    let foreign = sandbox.dir.join("foreign-worktree");
    sandbox.git(&sandbox.primary, &["worktree", "add", "-q", "-b", "someone/else", &foreign.to_string_lossy()]);
    sandbox.write(&foreign.join("theirs.txt"), "not ours\n");
    sandbox.git(&sandbox.primary, &["branch", "slipjay-lookalike"]);

    let delivered = deliver(&sandbox, "SJ-done");
    // A reviewer still holds the worktree.
    let reviewer = sandbox.claim("reviewer", Some(std::process::id()));
    let mut review_input = reviewer.input.clone();
    review_input.set("role", "review");
    let review = sandbox.ok_client(&["claims", "acquire", "--spec", "SJ-done"], Some(&review_input));
    release(&sandbox, "SJ-done", &delivered.started, &delivered.author.credential);
    let refusal = sandbox.refused_client(&["retire", "--spec", "SJ-done"], None, "CLAIM_RETAINED");
    assert_eq!(refusal.get("detail").unwrap().array("claims").unwrap()[0].str("role"), Some("review"));
    assert!(delivered.worktree.exists());

    // Generated output the repository declares disposable does not keep it.
    sandbox.write(&delivered.worktree.join(".build/cache/output.bin"), "rebuildable\n");
    release(&sandbox, "SJ-done", &review, &reviewer.credential);
    let retired = sandbox.ok_client(&["retire", "--spec", "SJ-done"], None);
    assert_eq!(retired.bool("retired"), Some(true));
    assert!(!delivered.worktree.exists());
    assert!(sandbox.git_output(&sandbox.primary, &["rev-parse", "--verify", "refs/heads/slipjay-native/SJ-done"]).status.code() != Some(0));
    assert!(!sandbox.git(&sandbox.primary, &["worktree", "list"]).contains("SJ-done"));
    assert_eq!(sandbox.ok_client(&["status", "--spec", "SJ-done"], None).str("custody"), Some("retired"));
    assert_eq!(sandbox.ok_client(&["retire", "--spec", "SJ-done"], None).bool("already"), Some(true));

    assert_eq!(fs::read_to_string(foreign.join("theirs.txt")).unwrap(), "not ours\n");
    assert!(sandbox.git(&sandbox.primary, &["worktree", "list"]).contains("foreign-worktree"));
    sandbox.git(&sandbox.primary, &["rev-parse", "--verify", "refs/heads/someone/else"]);
    sandbox.git(&sandbox.primary, &["rev-parse", "--verify", "refs/heads/slipjay-lookalike"]);
    sandbox.assert_isolated();
}

#[test]
fn unique_files_unpublished_changes_and_commits_keep_the_worktree() {
    let sandbox = Sandbox::ready();
    let delivered = deliver(&sandbox, "SJ-keep");
    release(&sandbox, "SJ-keep", &delivered.started, &delivered.author.credential);
    let worktree = &delivered.worktree;

    sandbox.write(&worktree.join("untracked-note.txt"), "only copy\n");
    let refusal = sandbox.refused_client(&["retire", "--spec", "SJ-keep"], None, "RETIREMENT_REFUSED");
    assert_eq!(blockers(&refusal), ["unique-files"]);
    fs::remove_file(worktree.join("untracked-note.txt")).unwrap();

    // An ignored file the repository does not declare as generated is still unique.
    sandbox.write(&worktree.join("session.log"), "ignored but irreplaceable\n");
    assert_eq!(blockers(&sandbox.refused_client(&["retire", "--spec", "SJ-keep"], None, "RETIREMENT_REFUSED")), ["unique-files"]);
    fs::remove_file(worktree.join("session.log")).unwrap();

    sandbox.write(&worktree.join("shared.txt"), "unstaged edit\n");
    assert_eq!(blockers(&sandbox.refused_client(&["retire", "--spec", "SJ-keep"], None, "RETIREMENT_REFUSED")), ["unpublished-changes"]);
    sandbox.git(worktree, &["add", "shared.txt"]);
    assert_eq!(blockers(&sandbox.refused_client(&["retire", "--spec", "SJ-keep"], None, "RETIREMENT_REFUSED")), ["unpublished-changes"]);
    sandbox.git(worktree, &["commit", "-qm", "Unpublished follow-up"]);
    assert_eq!(blockers(&sandbox.refused_client(&["retire", "--spec", "SJ-keep"], None, "RETIREMENT_REFUSED")), ["unpublished-commits"]);
    assert_eq!(fs::read_to_string(worktree.join("shared.txt")).unwrap(), "unstaged edit\n");
    sandbox.assert_isolated();
}

#[test]
fn undelivered_or_foreign_worktrees_are_never_retired() {
    let sandbox = Sandbox::ready();
    // Undelivered work, even with every claim released.
    let author = sandbox.claim("author", Some(std::process::id()));
    let started = sandbox.start("SJ-draft", &author);
    let draft = path_of(&started, "worktree");
    sandbox.write(&draft.join("draft.txt"), "draft\n");
    sandbox.commit_all(&draft, "Draft");
    release(&sandbox, "SJ-draft", &started, &author.credential);
    assert_eq!(blockers(&sandbox.refused_client(&["retire", "--spec", "SJ-draft"], None, "RETIREMENT_REFUSED")), ["undelivered"]);

    // A delivered Spec whose managed path now holds someone else's worktree.
    let delivered = deliver(&sandbox, "SJ-swapped");
    release(&sandbox, "SJ-swapped", &delivered.started, &delivered.author.credential);
    sandbox.git(&sandbox.primary, &["worktree", "remove", &delivered.worktree.to_string_lossy()]);
    sandbox.git(&sandbox.primary, &["worktree", "add", "-q", "-b", "foreign/owner", &delivered.worktree.to_string_lossy()]);
    sandbox.write(&delivered.worktree.join("foreign.txt"), "foreign\n");
    sandbox.refused_client(&["retire", "--spec", "SJ-swapped"], None, "WORKTREE_UNVERIFIED");
    assert_eq!(fs::read_to_string(delivered.worktree.join("foreign.txt")).unwrap(), "foreign\n");
    sandbox.git(&sandbox.primary, &["rev-parse", "--verify", "refs/heads/foreign/owner"]);
    sandbox.git(&sandbox.primary, &["rev-parse", "--verify", "refs/heads/slipjay-native/SJ-swapped"]);
    sandbox.assert_isolated();
}

#[test]
fn an_interrupted_retirement_finishes_on_the_next_attempt() {
    let sandbox = Sandbox::ready();
    let delivered = deliver(&sandbox, "SJ-halfway");
    release(&sandbox, "SJ-halfway", &delivered.started, &delivered.author.credential);
    let mut command = sandbox.client_command(&["retire", "--spec", "SJ-halfway"]);
    command.env("SLIPJAY_NATIVE_FAULT", "retire-after-fence");
    assert_eq!(command.output().unwrap().status.code(), Some(86));
    let status = sandbox.ok_client(&["status", "--spec", "SJ-halfway"], None);
    assert_eq!(status.str("custody"), Some("retiring"));
    // A fenced worktree admits no new owner.
    let late = sandbox.claim("late", Some(std::process::id()));
    sandbox.refused_client(
        &["start", "--spec", "SJ-halfway", "--repo", &sandbox.primary.to_string_lossy()],
        Some(&late.input),
        "CLAIM_RETIRING",
    );
    assert_eq!(sandbox.ok_client(&["retire", "--spec", "SJ-halfway"], None).bool("retired"), Some(true));
    assert!(!delivered.worktree.exists());
    sandbox.assert_isolated();
}
