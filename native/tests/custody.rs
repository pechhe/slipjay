//! One writable worktree per Spec: concurrent starts, interruption and controller loss.

mod support;

use slipjay_native::json::Json;
use std::fs;
use support::{Sandbox, path_of};

#[test]
fn concurrent_starts_leave_one_owner_and_one_worktree() {
    let sandbox = Sandbox::ready();
    let primary = sandbox.primary.to_string_lossy().into_owned();
    for round in 0..4 {
        let spec = format!("SJ-race-{round}");
        let alice = sandbox.claim("alice", Some(std::process::id()));
        let bob = sandbox.claim("bob", Some(std::process::id()));
        let args = ["start", "--spec", spec.as_str(), "--repo", primary.as_str()];
        let first = std::thread::scope(|scope| {
            let a = scope.spawn(|| Sandbox::finish(sandbox.client_command(&args), Some(&alice.input)));
            let b = scope.spawn(|| Sandbox::finish(sandbox.client_command(&args), Some(&bob.input)));
            [a.join().unwrap(), b.join().unwrap()]
        });
        let winners: Vec<&Json> = first.iter().filter(|(code, _)| *code == 0).map(|(_, j)| j).collect();
        let losers: Vec<&Json> = first.iter().filter(|(code, _)| *code != 0).map(|(_, j)| j).collect();
        assert_eq!(winners.len(), 1, "exactly one start wins: {first:?}");
        assert_eq!(losers[0].str("code"), Some("CLAIM_OWNER_CONFLICT"), "{}", losers[0].dump());
        let owner = winners[0].get("claim").unwrap().str("ownerId").unwrap();
        let reported = losers[0].get("detail").unwrap().array("owners").unwrap()[0].str("ownerId").unwrap();
        assert_eq!(reported, owner, "the loser is told who owns the worktree");
        let listed = sandbox.git(&sandbox.primary, &["worktree", "list", "--porcelain"]);
        assert_eq!(listed.matches(&format!("branch refs/heads/slipjay-native/{spec}")).count(), 1);

        // The same caller retrying its start concurrently (a lost reply) resumes the one worktree.
        let again = std::thread::scope(|scope| {
            let input = if owner == "alice" { &alice.input } else { &bob.input };
            let x = scope.spawn(|| Sandbox::finish(sandbox.client_command(&args), Some(input)));
            let y = scope.spawn(|| Sandbox::finish(sandbox.client_command(&args), Some(input)));
            [x.join().unwrap(), y.join().unwrap()]
        });
        for (code, json) in &again {
            assert_eq!(*code, 0, "{}", json.dump());
            assert_eq!(json.str("worktree"), winners[0].str("worktree"));
            assert_eq!(json.get("claim"), winners[0].get("claim"));
        }
    }
    sandbox.assert_isolated();
}

#[test]
fn interruption_preserves_staged_unstaged_and_untracked_work() {
    let sandbox = Sandbox::ready();
    let author = sandbox.claim("author", Some(std::process::id()));
    let started = sandbox.start("SJ-keep", &author);
    let worktree = path_of(&started, "worktree");
    assert_eq!(started.str("base"), Some(sandbox.remote_main().as_str()), "starts from the remote integration tip");
    assert_eq!(sandbox.git(&worktree, &["rev-parse", "--abbrev-ref", "HEAD"]), "slipjay-native/SJ-keep");
    // A standard Git client sees the managed worktree.
    assert!(sandbox.git(&sandbox.primary, &["worktree", "list"]).contains(&*worktree.to_string_lossy()));

    sandbox.write(&worktree.join("staged.txt"), "staged content\n");
    sandbox.git(&worktree, &["add", "staged.txt"]);
    sandbox.write(&worktree.join("shared.txt"), "line one\nunstaged edit\nline three\n");
    sandbox.write(&worktree.join("notes/unique.txt"), "only copy of this note\n");
    let staged_before = sandbox.git(&worktree, &["diff", "--cached"]);
    let unstaged_before = sandbox.git(&worktree, &["diff"]);

    // The same request again (a lost reply) and a fresh request by the same caller both resume.
    let replayed = sandbox.start("SJ-keep", &author);
    assert_eq!(replayed, started);
    let mut fresh = author.input.clone();
    fresh.set("requestId", "req-after-restart");
    let resumed = sandbox.ok_client(&["start", "--spec", "SJ-keep", "--repo", &sandbox.primary.to_string_lossy()], Some(&fresh));
    assert_eq!(resumed.bool("resumed"), Some(true));
    assert_eq!(resumed.str("worktree"), started.str("worktree"));
    assert_eq!(resumed.get("claim"), started.get("claim"));

    assert_eq!(sandbox.git(&worktree, &["diff", "--cached"]), staged_before);
    assert_eq!(sandbox.git(&worktree, &["diff"]), unstaged_before);
    assert_eq!(fs::read_to_string(worktree.join("notes/unique.txt")).unwrap(), "only copy of this note\n");
    sandbox.assert_isolated();
}

#[test]
fn an_interrupted_start_resumes_without_a_second_worktree() {
    let sandbox = Sandbox::ready();
    let primary = sandbox.primary.to_string_lossy().into_owned();
    for (spec, point) in [("SJ-cut-record", "start-after-record"), ("SJ-cut-worktree", "start-after-worktree")] {
        let author = sandbox.claim("author", Some(std::process::id()));
        let mut command = sandbox.client_command(&["start", "--spec", spec, "--repo", &primary]);
        command.env("SLIPJAY_NATIVE_FAULT", point);
        command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap();
        std::io::Write::write_all(&mut child.stdin.take().unwrap(), author.input.dump().as_bytes()).unwrap();
        assert_eq!(child.wait_with_output().unwrap().status.code(), Some(86), "the fault interrupts {spec}");
        let status = sandbox.ok_client(&["status", "--spec", spec], None);
        assert_eq!(status.str("custody"), Some("recovery-required"), "{}", status.dump());

        let other = sandbox.claim("intruder", None);
        sandbox.refused_client(&["start", "--spec", spec, "--repo", &primary], Some(&other.input), "CLAIM_OWNER_CONFLICT");
        let resumed = sandbox.start(spec, &author);
        assert_eq!(resumed.bool("resumed"), Some(true));
        let listed = sandbox.git(&sandbox.primary, &["worktree", "list", "--porcelain"]);
        assert_eq!(listed.matches(&format!("branch refs/heads/slipjay-native/{spec}")).count(), 1);
        assert_eq!(sandbox.ok_client(&["status", "--spec", spec], None).str("custody"), Some("active"));
    }
    sandbox.assert_isolated();
}

#[test]
fn controller_loss_needs_explicit_recovery_and_stale_callers_stay_blocked() {
    let sandbox = Sandbox::ready();
    let primary = sandbox.primary.to_string_lossy().into_owned();
    let mut controller = sandbox.controller();
    let author = sandbox.claim("thread-1", Some(controller.id()));
    let started = sandbox.start("SJ-lost", &author);
    let worktree = path_of(&started, "worktree");
    assert_eq!(sandbox.ok_client(&["status", "--spec", "SJ-lost"], None).str("custody"), Some("active"));
    sandbox.write(&worktree.join("draft.txt"), "unfinished\n");

    controller.kill().unwrap();
    controller.wait().unwrap();
    let status = sandbox.ok_client(&["status", "--spec", "SJ-lost"], None);
    assert_eq!(status.str("custody"), Some("recovery-required"), "{}", status.dump());
    let claim = &status.array("claims").unwrap()[0];
    assert_eq!(claim.str("state"), Some("recovery-required"));
    assert_eq!(claim.str("reason"), Some("controller-lost"));
    assert!(claim.get("credentialHash").is_none(), "status never shows credential material");

    // A dead controller unlocks nothing: no takeover, no retirement, no submission.
    let other = sandbox.claim("thread-2", None);
    sandbox.refused_client(&["start", "--spec", "SJ-lost", "--repo", &primary], Some(&other.input), "CLAIM_OWNER_CONFLICT");
    sandbox.refused_client(&["retire", "--spec", "SJ-lost"], None, "CLAIM_RETAINED");
    let (code, refused) = sandbox.land("SJ-lost", &Sandbox::auth(&started, &author.credential), &["--no-wait"]);
    assert_eq!((code, refused.str("code")), (1, Some("CLAIM_RECOVERY_REQUIRED")), "{}", refused.dump());

    // An unrelated Spec proceeds meanwhile.
    let unrelated = sandbox.claim("thread-3", Some(std::process::id()));
    let other_spec = sandbox.start("SJ-unrelated", &unrelated);
    assert_eq!(other_spec.bool("resumed"), Some(false));

    // A wrong credential cannot recover; an acknowledged transfer with the claim's credential can.
    let successor = sandbox.controller();
    let next = Json::object()
        .with("ownerId", "thread-1-restarted")
        .with("credential", format!("cred-{}", support::random(24)))
        .with("controller", Json::object().with("pid", i64::from(successor.id())));
    let mut forged = Sandbox::auth(&started, &format!("cred-{}", support::random(24)));
    forged.set("settlementRef", "t3:handoff-ack-1");
    forged.set("next", next.clone());
    sandbox.refused_client(&["claims", "transfer", "--spec", "SJ-lost"], Some(&forged), "CLAIM_UNAUTHORIZED");
    let mut transfer = Sandbox::auth(&started, &author.credential);
    transfer.set("settlementRef", "t3:handoff-ack-1");
    transfer.set("next", next.clone());
    let transferred = sandbox.ok_client(&["claims", "transfer", "--spec", "SJ-lost"], Some(&transfer));
    // Retrying the same transfer (lost reply) returns the same successor.
    assert_eq!(sandbox.ok_client(&["claims", "transfer", "--spec", "SJ-lost"], Some(&transfer)), transferred);
    assert_eq!(sandbox.ok_client(&["status", "--spec", "SJ-lost"], None).str("custody"), Some("active"));
    assert_eq!(fs::read_to_string(worktree.join("draft.txt")).unwrap(), "unfinished\n");

    // The stale caller cannot mutate or retire its successor.
    let stale = Sandbox::auth(&started, &author.credential);
    let mut stale_release = stale.clone();
    stale_release.set("settlementRef", "t3:stale");
    sandbox.refused_client(&["claims", "release", "--spec", "SJ-lost"], Some(&stale_release), "CLAIM_ENDED");
    let mut stale_transfer = stale_release.clone();
    stale_transfer.set("next", next);
    sandbox.refused_client(&["claims", "transfer", "--spec", "SJ-lost"], Some(&stale_transfer), "CLAIM_ENDED");
    let (code, refused) = sandbox.land("SJ-lost", &stale, &["--no-wait"]);
    assert_eq!((code, refused.str("code")), (1, Some("CLAIM_ENDED")), "{}", refused.dump());
    sandbox.refused_client(&["retire", "--spec", "SJ-lost"], None, "CLAIM_RETAINED");
    assert_eq!(sandbox.ok_client(&["status", "--spec", "SJ-lost"], None).str("custody"), Some("active"));
    let mut successor = successor;
    successor.kill().unwrap();
    successor.wait().unwrap();
    sandbox.assert_isolated();
}

#[test]
fn request_ids_bind_to_their_input() {
    let sandbox = Sandbox::ready();
    let author = sandbox.claim("author", Some(std::process::id()));
    let started = sandbox.start("SJ-replay", &author);
    let mut review = sandbox.claim("reviewer", Some(std::process::id())).input;
    review.set("role", "review");
    let receipt = sandbox.ok_client(&["claims", "acquire", "--spec", "SJ-replay"], Some(&review));
    assert_eq!(
        sandbox.ok_client(&["claims", "acquire", "--spec", "SJ-replay"], Some(&review)),
        receipt,
        "a replay returns the first result"
    );
    let mut changed = review.clone();
    changed.set("ownerId", "someone-else");
    sandbox.refused_client(&["claims", "acquire", "--spec", "SJ-replay"], Some(&changed), "CLAIM_REPLAY_CONFLICT");
    let mut wrong_generation = sandbox.claim("late", None).input;
    wrong_generation.set("generation", "0000");
    sandbox.refused_client(&["claims", "acquire", "--spec", "SJ-replay"], Some(&wrong_generation), "CLAIM_GENERATION_MISMATCH");

    let mut release = Sandbox::auth(&started, &author.credential);
    release.set("settlementRef", "t3:settled");
    sandbox.ok_client(&["claims", "release", "--spec", "SJ-replay"], Some(&release));
    // An ended acquisition cannot be replayed as permission to work again.
    let primary = sandbox.primary.to_string_lossy().into_owned();
    sandbox.refused_client(&["start", "--spec", "SJ-replay", "--repo", &primary], Some(&author.input), "CLAIM_ENDED");
    sandbox.assert_isolated();
}

#[test]
fn a_live_controller_stays_live_whatever_locale_each_caller_runs_in() {
    let sandbox = Sandbox::ready();
    let primary = sandbox.primary.to_string_lossy().into_owned();
    let mut controller = sandbox.controller();
    let author = sandbox.claim("thread-locale", Some(controller.id()));
    // `ps` formats a start time in the caller's locale; neither the recording nor the checking caller's may matter.
    let in_locale = |locale: &str, args: &[&str], stdin: Option<&Json>| {
        let mut command = sandbox.client_command(args);
        command.env("LC_ALL", locale).env("LC_TIME", locale).env("LANG", locale);
        Sandbox::finish(command, stdin)
    };
    let (code, started) = in_locale("de_DE.UTF-8", &["start", "--spec", "SJ-locale", "--repo", &primary], Some(&author.input));
    assert_eq!(code, 0, "{}", started.dump());
    for locale in ["C", "fr_FR.UTF-8", "en_US.UTF-8"] {
        let (_, status) = in_locale(locale, &["status", "--spec", "SJ-locale"], None);
        assert_eq!(status.str("custody"), Some("active"), "{locale}: {}", status.dump());
    }
    controller.kill().unwrap();
    controller.wait().unwrap();
    let (_, status) = in_locale("C", &["status", "--spec", "SJ-locale"], None);
    assert_eq!(status.str("custody"), Some("recovery-required"), "{}", status.dump());
    sandbox.assert_isolated();
}
