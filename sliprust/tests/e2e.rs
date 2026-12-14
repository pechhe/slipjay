use sliprust::config::RepoEntry;
use sliprust::json::Json;
use sliprust::runner::{self, RunnerOptions};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

const BIN: &str = env!("CARGO_BIN_EXE_sliprust");
static SEQ: AtomicUsize = AtomicUsize::new(0);

struct World {
    dir: PathBuf,
    remote: PathBuf,
    state_root: PathBuf,
}

impl World {
    fn new(slipjay_json: Option<&str>) -> Self {
        let id = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("sliprust-e2e-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let remote = dir.join("remote.git");
        let seed = dir.join("seed");
        let state_root = dir.join("state");
        fs::create_dir_all(&dir).unwrap();

        git(&dir, &["init", "--bare", "-b", "main", &remote.to_string_lossy()]);
        git(&dir, &["clone", &remote.to_string_lossy(), &seed.to_string_lossy()]);
        fs::write(seed.join("README.md"), "hello\n").unwrap();
        if let Some(cfg) = slipjay_json {
            fs::write(seed.join("slipjay.json"), cfg).unwrap();
        }
        commit_all(&seed, "Initial commit");
        git(&seed, &["push", "origin", "main"]);
        let _ = fs::remove_dir_all(&seed);

        Self { dir, remote, state_root }
    }

    fn clone_worktree(&self, name: &str) -> PathBuf {
        let dst = self.dir.join(name);
        git(&self.dir, &["clone", &self.remote.to_string_lossy(), &dst.to_string_lossy()]);
        dst
    }

    fn repo_entry(&self) -> RepoEntry {
        RepoEntry {
            name: "test-repo".to_string(),
            url: self.remote.to_string_lossy().into_owned(),
            branch: "main".to_string(),
        }
    }

    fn runner_opts(&self, timeout_secs: u64) -> RunnerOptions {
        RunnerOptions {
            state_root: self.state_root.clone(),
            check_timeout: Duration::from_secs(timeout_secs),
            prune_results: true,
        }
    }

    fn cli(&self, args: &[&str]) -> (i32, Json) {
        let out = Command::new(BIN)
            .args(args)
            .env("SLIPRUST_STATE_ROOT", &self.state_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .unwrap();
        let code = out.status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        let raw = if !stdout.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        let parsed = Json::parse(raw).unwrap_or_else(|e| {
            panic!("cli {args:?} (exit {code}) returned non-JSON: {e}\nstdout={stdout}\nstderr={stderr}")
        });
        (code, parsed)
    }

    fn remote_tip(&self) -> String {
        git(&self.remote, &["rev-parse", "refs/heads/main"])
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} failed in {}:\nstdout: {}\nstderr: {}",
        dir.display(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit_all(dir: &Path, msg: &str) -> String {
    git(dir, &["add", "-A"]);
    git(
        dir,
        &[
            "-c", "user.name=Test Author",
            "-c", "user.email=author@example.invalid",
            "commit",
            "-qm",
            msg,
        ],
    );
    git(dir, &["rev-parse", "HEAD"])
}

fn write_exec(path: &Path, content: &str) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn happy_path_and_concurrent_check_waves_land_cleanly() {
    let cfg = r#"{
      "version": 1,
      "integrationBranch": "main",
      "remote": "origin",
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "test -f README.md"], "stopOnFailure": true },
        { "executable": "sh", "args": ["-c", "test -f a.txt && echo check1-ok"], "concurrent": true },
        { "executable": "sh", "args": ["-c", "test -n \"$SLIPRUST_BASE\" && test -n \"$SLIPRUST_CANDIDATE\""], "concurrent": true }
      ]
    }"#;
    let w = World::new(Some(cfg));
    let wt = w.clone_worktree("agent-a");
    fs::write(wt.join("a.txt"), "feature A\n").unwrap();
    commit_all(&wt, "Add feature A");

    let (code, queued) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    assert_eq!(code, 0, "{}", queued.dump());
    assert_eq!(queued.str("outcome"), Some("queued"));
    let id = queued.str("id").unwrap().to_string();

    // Queue lists our item before drain.
    let (qcode, qlist) = w.cli(&["queue", "--repo", &wt.to_string_lossy()]);
    assert_eq!(qcode, 0);
    assert_eq!(qlist.array("queued").unwrap().len(), 1);

    // Run runner --once via CLI after registering repo.
    let (acode, _) = w.cli(&["repo", "add", &w.remote.to_string_lossy(), "--name", "demo"]);
    assert_eq!(acode, 0);
    let (rcode, run_out) = w.cli(&["runner", "--once"]);
    assert_eq!(rcode, 0, "{}", run_out.dump());
    assert_eq!(run_out.int("handled"), Some(1));

    // Status reports published with exact remote main tip, and queue is empty.
    let (scode, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(scode, 0, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("published"));
    assert_eq!(status.str("landedSha"), Some(w.remote_tip().as_str()));

    let (_, qlist2) = w.cli(&["queue", "--repo", &wt.to_string_lossy()]);
    assert_eq!(qlist2.array("queued").unwrap().len(), 0);
}

#[test]
fn two_concurrent_agents_serialize_rebase_and_both_land_linearly() {
    let cfg = r#"{
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "test -f README.md"] }
      ]
    }"#;
    let w = World::new(Some(cfg));
    let wt_a = w.clone_worktree("agent-a");
    let wt_b = w.clone_worktree("agent-b");

    fs::write(wt_a.join("alpha.txt"), "alpha\n").unwrap();
    commit_all(&wt_a, "Add alpha");
    fs::write(wt_b.join("beta.txt"), "beta\n").unwrap();
    commit_all(&wt_b, "Add beta");

    let (_, qa) = w.cli(&["land", "--repo", &wt_a.to_string_lossy(), "--no-wait"]);
    std::thread::sleep(Duration::from_millis(5));
    let (_, qb) = w.cli(&["land", "--repo", &wt_b.to_string_lossy(), "--no-wait"]);
    let id_a = qa.str("id").unwrap().to_string();
    let id_b = qb.str("id").unwrap().to_string();

    let handled = runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();
    assert_eq!(handled, 2);

    let (ca, sa) = w.cli(&["status", &id_a, "--repo", &wt_a.to_string_lossy()]);
    let (cb, sb) = w.cli(&["status", &id_b, "--repo", &wt_b.to_string_lossy()]);
    assert_eq!((ca, sa.str("outcome")), (0, Some("published")), "{}", sa.dump());
    assert_eq!((cb, sb.str("outcome")), (0, Some("published")), "{}", sb.dump());

    // Final main has BOTH alpha.txt and beta.txt with linear history!
    let check = w.clone_worktree("verify");
    assert_eq!(fs::read_to_string(check.join("alpha.txt")).unwrap(), "alpha\n");
    assert_eq!(fs::read_to_string(check.join("beta.txt")).unwrap(), "beta\n");
    let count = git(&check, &["rev-list", "--count", "HEAD"]);
    assert_eq!(count, "3");
}

#[test]
fn merge_conflict_is_rejected_cleanly_without_breaking_main() {
    let w = World::new(None);
    let wt_a = w.clone_worktree("agent-a");
    let wt_b = w.clone_worktree("agent-b");

    fs::write(wt_a.join("README.md"), "version A\n").unwrap();
    commit_all(&wt_a, "Edit README to A");
    fs::write(wt_b.join("README.md"), "version B\n").unwrap();
    commit_all(&wt_b, "Edit README to B");

    let (_, qa) = w.cli(&["land", "--repo", &wt_a.to_string_lossy(), "--no-wait"]);
    std::thread::sleep(Duration::from_millis(5));
    let (_, qb) = w.cli(&["land", "--repo", &wt_b.to_string_lossy(), "--no-wait"]);
    let id_a = qa.str("id").unwrap().to_string();
    let id_b = qb.str("id").unwrap().to_string();

    runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();

    let (ca, sa) = w.cli(&["status", &id_a, "--repo", &wt_a.to_string_lossy()]);
    let (cb, sb) = w.cli(&["status", &id_b, "--repo", &wt_b.to_string_lossy()]);
    assert_eq!((ca, sa.str("outcome")), (0, Some("published")));
    assert_eq!((cb, sb.str("outcome")), (1, Some("conflict")), "{}", sb.dump());
    assert!(sb.str("conflicts").unwrap_or("").contains("README.md"));

    // Main still has version A untouched.
    let verify = w.clone_worktree("verify");
    assert_eq!(fs::read_to_string(verify.join("README.md")).unwrap(), "version A\n");
}

#[test]
fn failing_check_and_tampered_slipjay_json_are_both_refused() {
    let cfg = r#"{
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "test ! -f BAD || (echo 'BAD file forbidden' >&2; exit 7)"] }
      ]
    }"#;
    let w = World::new(Some(cfg));
    let wt = w.clone_worktree("agent-bad");
    let before_tip = w.remote_tip();

    // Candidate introduces BAD AND tries to weaken slipjay.json to remove checks!
    fs::write(wt.join("BAD"), "oops\n").unwrap();
    fs::write(wt.join("slipjay.json"), r#"{"requiredLandingVerification":[]}"#).unwrap();
    commit_all(&wt, "Sneaky commit that weakens checks");

    let (_, q) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    let id = q.str("id").unwrap().to_string();

    runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();

    let (code, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(code, 1, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("failed"));
    assert_eq!(status.int("exitCode"), Some(7));
    assert!(status.str("output").unwrap_or("").contains("BAD file forbidden"));
    assert_eq!(w.remote_tip(), before_tip, "main must not move on failed check");
}

#[test]
fn concurrent_external_push_during_checks_triggers_clean_retry_and_lands() {
    let w = World::new(None);
    let advance_flag = w.dir.join("advance-once");
    fs::write(&advance_flag, "1").unwrap();
    let check_script = w.dir.join("check-with-advance.sh");
    write_exec(
        &check_script,
        &format!(
            "#!/bin/sh\nset -e\nif [ -f '{}' ]; then\n  rm '{}'\n  git clone -q '{}' '{}/ext'\n  cd '{}/ext'\n  echo ext > ext.txt\n  git add ext.txt\n  git -c user.name=Ext -c user.email=ext@example.invalid commit -qm 'External advance'\n  git push -q origin HEAD:main\nfi\nexit 0\n",
            advance_flag.display(),
            advance_flag.display(),
            w.remote.display(),
            w.dir.display(),
            w.dir.display(),
        ),
    );

    // Commit slipjay.json pointing to check_script on main.
    let setup = w.clone_worktree("setup");
    let cfg = format!(
        r#"{{"requiredLandingVerification":[{{"executable":"{}"}}]}}"#,
        check_script.display()
    );
    fs::write(setup.join("slipjay.json"), cfg).unwrap();
    commit_all(&setup, "Configure advancing check");
    git(&setup, &["push", "origin", "main"]);

    let wt = w.clone_worktree("agent-retry");
    fs::write(wt.join("mine.txt"), "mine\n").unwrap();
    commit_all(&wt, "Add mine.txt");

    let (_, q) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    let id = q.str("id").unwrap().to_string();

    runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();

    let (code, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(code, 0, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("published"));
    assert_eq!(status.int("attempts"), Some(2), "should have retried once after external push");

    let verify = w.clone_worktree("verify-retry");
    assert!(verify.join("ext.txt").is_file(), "external commit must be preserved");
    assert!(verify.join("mine.txt").is_file(), "agent commit must also be landed");
}

#[test]
fn check_timeout_kills_process_group_and_reports_timeout() {
    let cfg = r#"{
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "sleep 30 & wait"] }
      ]
    }"#;
    let w = World::new(Some(cfg));
    let wt = w.clone_worktree("agent-timeout");
    fs::write(wt.join("slow.txt"), "slow\n").unwrap();
    commit_all(&wt, "Slow check");

    let (_, q) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    let id = q.str("id").unwrap().to_string();

    runner::drain_repo(&w.repo_entry(), &w.runner_opts(1)).unwrap();

    let (code, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(code, 1, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("failed"));
    assert_eq!(status.bool("timedOut"), Some(true));
    assert_eq!(status.int("exitCode"), Some(124));
}

#[test]
fn dirty_worktree_refused_and_crash_after_push_recovers_idempotently() {
    let w = World::new(None);
    let wt = w.clone_worktree("agent-dirty");
    fs::write(wt.join("untracked.txt"), "dirty\n").unwrap();
    let (code, err) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    assert_eq!(code, 1);
    assert!(err.str("error").unwrap_or("").contains("uncommitted"));

    // Clean commit, land normally, then simulate crash-after-push by leaving queue ref + inflight file.
    let sha = commit_all(&wt, "Clean commit");
    let id = runner::generate_queue_id().unwrap();
    git(&wt, &["push", "origin", &format!("{sha}:refs/sliprust/queue/{id}")]);
    git(&wt, &["push", "origin", &format!("{sha}:refs/heads/main")]);
    fs::create_dir_all(w.state_root.join("inflight")).unwrap();
    fs::write(
        w.state_root.join("inflight/test-repo.json"),
        format!("{{\"id\":\"{id}\",\"candidateSha\":\"{sha}\"}}\n"),
    )
    .unwrap();

    runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();

    let (scode, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(scode, 0, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("published"));
    assert_eq!(status.bool("recovered"), Some(true));
    assert_eq!(status.str("landedSha"), Some(sha.as_str()));
}

#[test]
fn blocking_land_waits_for_live_runner_and_concurrent_wave_fast_cancels() {
    // 1. Live background runner + blocking `sliprust land` (no --no-wait)!
    let w = World::new(None);
    let wt = w.clone_worktree("agent-live");
    fs::write(wt.join("live.txt"), "live
").unwrap();
    commit_all(&wt, "Live blocking land");

    let mut daemon = Command::new(BIN)
        .args([
            "runner",
            "--state-root",
            &w.state_root.to_string_lossy(),
            "--poll-ms",
            "100",
            "--repo",
            &w.remote.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let (code, landed) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--timeout", "15"]);
    let _ = daemon.kill();
    let _ = daemon.wait();
    assert_eq!(code, 0, "{}", landed.dump());
    assert_eq!(landed.str("outcome"), Some("published"));
    assert_eq!(landed.str("landedSha"), Some(w.remote_tip().as_str()));

    // 2. Concurrent wave fast-cancels a 30s sibling immediately when another check fails!
    let cfg = r#"{
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "echo fast-boom >&2; exit 3"], "concurrent": true },
        { "executable": "sh", "args": ["-c", "sleep 30"], "concurrent": true }
      ]
    }"#;
    let w2 = World::new(Some(cfg));
    let wt2 = w2.clone_worktree("agent-cancel");
    fs::write(wt2.join("c.txt"), "c
").unwrap();
    commit_all(&wt2, "Fast cancel test");
    let (_, q) = w2.cli(&["land", "--repo", &wt2.to_string_lossy(), "--no-wait"]);
    let id = q.str("id").unwrap().to_string();

    let started = std::time::Instant::now();
    runner::drain_repo(&w2.repo_entry(), &w2.runner_opts(30)).unwrap();
    assert!(started.elapsed() < Duration::from_secs(5), "concurrent sibling was not fast-cancelled!");

    let (scode, status) = w2.cli(&["status", &id, "--repo", &wt2.to_string_lossy()]);
    assert_eq!(scode, 1, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("failed"));
    assert_eq!(status.int("exitCode"), Some(3));
    assert!(status.str("output").unwrap_or("").contains("fast-boom"));
}

#[test]
fn light_landing_paths_warm_cache_gc_and_deploy_tag_work_end_to_end() {
    let cfg = r#"{
      "lightLandingPaths": ["docs/"],
      "requiredLandingVerification": [
        { "executable": "sh", "args": ["-c", "echo should-not-run-on-docs >&2; exit 9"] }
      ],
      "deployments": {
        "version": 1,
        "environments": {
          "production": {
            "preflight": { "executable": "sh", "args": ["-c", "test -f docs/note.md"] },
            "projects": [
              { "name": "app", "command": { "executable": "sh", "args": ["-c", "echo deployed-ok"] } }
            ]
          }
        }
      }
    }"#;
    let w = World::new(Some(cfg));
    let wt = w.clone_worktree("agent-docs");
    fs::create_dir_all(wt.join("docs")).unwrap();
    fs::write(wt.join("docs/note.md"), "hello docs
").unwrap();
    commit_all(&wt, "Docs only change");

    // 1. Docs-only change skips the failing heavy check via lightLandingPaths!
    let (_, q) = w.cli(&["land", "--repo", &wt.to_string_lossy(), "--no-wait"]);
    let id = q.str("id").unwrap().to_string();
    runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();
    let (scode, status) = w.cli(&["status", &id, "--repo", &wt.to_string_lossy()]);
    assert_eq!(scode, 0, "{}", status.dump());
    assert_eq!(status.str("outcome"), Some("published"));
    assert_eq!(status.bool("lightLanding"), Some(true));

    // 2. Deploy runs preflight + project command and pushes deployed/production tag to remote!
    let (dcode, deploy_out) = w.cli(&["deploy", "--repo", &wt.to_string_lossy(), "--env", "production"]);
    assert_eq!(dcode, 0, "{}", deploy_out.dump());
    let tip = w.remote_tip();
    assert_eq!(deploy_out.str("commit"), Some(tip.as_str()));
    assert_eq!(git(&w.remote, &["rev-parse", "refs/tags/deployed/production"]), tip);

    // 3. GC removes a clean already-merged secondary worktree and keeps an unmerged one!
    let merged_wt = w.dir.join("wt-merged");
    let unmerged_wt = w.dir.join("wt-unmerged");
    git(&wt, &["fetch", "origin", "main"]);
    git(&wt, &["worktree", "add", "-b", "done-branch", &merged_wt.to_string_lossy(), "origin/main"]);
    git(&wt, &["worktree", "add", "-b", "wip-branch", &unmerged_wt.to_string_lossy(), "origin/main"]);
    fs::write(unmerged_wt.join("wip.txt"), "not merged yet
").unwrap();
    commit_all(&unmerged_wt, "WIP commit");

    let (gcode, gc_out) = w.cli(&["gc", "--repo", &wt.to_string_lossy()]);
    assert_eq!(gcode, 0, "{}", gc_out.dump());
    assert!(!merged_wt.exists(), "clean merged worktree must be removed by gc");
    assert!(unmerged_wt.exists(), "unmerged worktree must be preserved by gc");
}

#[test]
fn group_branch_land_into_and_promote_to_main() {
    let w = World::new(Some(
        r#"{
  "version": 1,
  "integrationBranch": "main",
  "remote": "origin",
  "requiredLandingVerification": [
    { "executable": "sh", "args": ["-c", "test ! -f forbidden.txt"] }
  ]
}"#,
    ));

    // Group lead creates group/arc-1 on origin.
    let group_wt = w.clone_worktree("group-lead");
    git(&group_wt, &["checkout", "-b", "group/arc-1"]);
    git(&group_wt, &["push", "origin", "group/arc-1"]);

    // Two child specs branch from group/arc-1 and land via --into group/arc-1.
    let spec1 = w.clone_worktree("spec-1");
    git(&spec1, &["fetch", "origin", "group/arc-1"]);
    git(&spec1, &["checkout", "-b", "spec-1", "origin/group/arc-1"]);
    fs::write(spec1.join("spec1.txt"), "from spec 1\n").unwrap();
    commit_all(&spec1, "Spec 1");

    let spec2 = w.clone_worktree("spec-2");
    git(&spec2, &["fetch", "origin", "group/arc-1"]);
    git(&spec2, &["checkout", "-b", "spec-2", "origin/group/arc-1"]);
    fs::write(spec2.join("spec2.txt"), "from spec 2\n").unwrap();
    commit_all(&spec2, "Spec 2");

    // A third spec tries to violate main's policy while landing into group/arc-1 — must still fail!
    let bad_spec = w.clone_worktree("spec-bad");
    git(&bad_spec, &["fetch", "origin", "group/arc-1"]);
    git(&bad_spec, &["checkout", "-b", "spec-bad", "origin/group/arc-1"]);
    fs::write(bad_spec.join("forbidden.txt"), "nope\n").unwrap();
    commit_all(&bad_spec, "Bad spec");

    let (c1, q1) = w.cli(&["land", "--repo", &spec1.to_string_lossy(), "--into", "group/arc-1", "--no-wait"]);
    assert_eq!(c1, 0, "{}", q1.dump());
    assert_eq!(q1.str("branch"), Some("group/arc-1"));
    let id1 = q1.str("id").unwrap().to_string();

    let (c2, q2) = w.cli(&["land", "--repo", &spec2.to_string_lossy(), "--into", "group/arc-1", "--no-wait"]);
    assert_eq!(c2, 0, "{}", q2.dump());
    let id2 = q2.str("id").unwrap().to_string();

    let (cb, qb) = w.cli(&["land", "--repo", &bad_spec.to_string_lossy(), "--into", "group/arc-1", "--no-wait"]);
    assert_eq!(cb, 0, "{}", qb.dump());
    let idb = qb.str("id").unwrap().to_string();

    // Status sees queued --into items before runner runs.
    let (sc, st) = w.cli(&["status", &id1, "--repo", &spec1.to_string_lossy()]);
    assert_eq!(sc, 0, "{}", st.dump());
    assert_eq!(st.str("outcome"), Some("queued"));
    assert_eq!(st.str("branch"), Some("group/arc-1"));

    // Runner lands spec1 + spec2 onto group/arc-1, rejects bad_spec, without touching main.
    let main_before = w.remote_tip();
    let handled = runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap();
    assert_eq!(handled, 3);
    assert_eq!(main_before, w.remote_tip(), "landing --into group/arc-1 must not touch main");

    let (_, r1) = w.cli(&["status", &id1, "--repo", &spec1.to_string_lossy()]);
    let (_, r2) = w.cli(&["status", &id2, "--repo", &spec2.to_string_lossy()]);
    let (rcb, rb) = w.cli(&["status", &idb, "--repo", &bad_spec.to_string_lossy()]);
    assert_eq!(r1.str("outcome"), Some("published"));
    assert_eq!(r1.str("branch"), Some("group/arc-1"));
    assert_eq!(r2.str("outcome"), Some("published"));
    assert_eq!(r2.str("branch"), Some("group/arc-1"));
    assert_ne!(rcb, 0);
    assert_eq!(rb.str("outcome"), Some("failed"));

    // Group lead pulls both specs and lands the whole group onto main.
    git(&group_wt, &["pull", "--ff-only", "origin", "group/arc-1"]);
    assert!(group_wt.join("spec1.txt").is_file());
    assert!(group_wt.join("spec2.txt").is_file());

    let (cg, qg) = w.cli(&["land", "--repo", &group_wt.to_string_lossy(), "--no-wait"]);
    assert_eq!(cg, 0, "{}", qg.dump());
    let idg = qg.str("id").unwrap().to_string();

    assert_eq!(runner::drain_repo(&w.repo_entry(), &w.runner_opts(30)).unwrap(), 1);
    let (_, rg) = w.cli(&["status", &idg, "--repo", &group_wt.to_string_lossy()]);
    assert_eq!(rg.str("outcome"), Some("published"));
    assert_eq!(rg.str("branch"), Some("main"));

    let files = git(&w.remote, &["ls-tree", "--name-only", "refs/heads/main"]);
    assert!(files.contains("spec1.txt"), "{files}");
    assert!(files.contains("spec2.txt"), "{files}");
    assert!(!files.contains("forbidden.txt"), "{files}");
}
