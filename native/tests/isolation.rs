//! Both binaries refuse before any side effect unless their state is explicit and disposable.

mod support;

use slipjay_native::json::Json;
use std::fs;
use std::path::Path;
use std::process::Command;
use support::{CLIENT, RUNNER, Sandbox};

fn bare(sandbox: &Sandbox, program: &str, args: &[&str], env: &[(&str, &Path)]) -> (i32, Json) {
    let mut command = Command::new(program);
    sandbox.apply_env(&mut command);
    command.args(args);
    for (key, value) in env {
        command.env(key, value);
    }
    Sandbox::finish(command, None)
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

#[test]
fn missing_live_or_unproven_roots_fail_closed_before_side_effects() {
    let sandbox = Sandbox::new();
    let before = entries(&sandbox.dir);
    for program in [CLIENT, RUNNER] {
        let (code, json) = bare(&sandbox, program, &["status", "--spec", "x", "--operation", "x"], &[]);
        assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_REQUIRED")), "{}", json.dump());
        let (code, json) = bare(&sandbox, program, &["init", "--state-root", "relative/root"], &[]);
        assert_eq!((code, json.str("code")), (1, Some("PATH_NOT_ABSOLUTE")), "{}", json.dump());
        for live in [".slipjay/native", ".slipway/native", ".pi/workspaces/native"] {
            let root = sandbox.home.join(live);
            let (code, json) = bare(&sandbox, program, &["init", "--state-root", &root.to_string_lossy()], &[]);
            assert_eq!((code, json.str("code")), (1, Some("LIVE_STATE_REFUSED")), "{live}: {}", json.dump());
            assert!(!root.exists());
        }
        // A root containing HOME, or the live namespace, is refused too.
        let (code, json) = bare(&sandbox, program, &["init", "--state-root", &sandbox.dir.to_string_lossy()], &[]);
        assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_UNSAFE")), "{}", json.dump());
        // An existing directory nobody initialised is not proof of isolation.
        let plain = sandbox.dir.join("plain");
        fs::create_dir_all(plain.join("something")).unwrap();
        let (code, json) =
            bare(&sandbox, program, &["status", "--spec", "x", "--operation", "x", "--state-root", &plain.to_string_lossy()], &[]);
        assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_UNINITIALISED")), "{}", json.dump());
        let (code, json) = bare(&sandbox, program, &["init", "--state-root", &plain.to_string_lossy()], &[]);
        assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_UNSAFE")), "{}", json.dump());
        fs::remove_dir_all(&plain).unwrap();
    }
    assert_eq!(entries(&sandbox.dir), before, "no refusal created anything");
    assert!(!sandbox.home.join(".slipjay").exists());
    sandbox.assert_isolated();
}

#[test]
fn a_root_is_bound_to_its_binary_and_may_come_from_the_environment() {
    let sandbox = Sandbox::new();
    let (code, _) = bare(&sandbox, CLIENT, &["init"], &[("SLIPJAY_NATIVE_STATE_ROOT", &sandbox.client_root)]);
    assert_eq!(code, 0);
    let (code, json) = bare(&sandbox, RUNNER, &["drain", "--state-root", &sandbox.client_root.to_string_lossy()], &[]);
    assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_UNSAFE")), "a client root is not a runner root: {}", json.dump());
    let (code, _) = bare(&sandbox, RUNNER, &["init"], &[("SLIPJAY_NATIVE_RUNNER_ROOT", &sandbox.runner_root)]);
    assert_eq!(code, 0);
    let (code, json) = bare(&sandbox, RUNNER, &["drain"], &[("SLIPJAY_NATIVE_RUNNER_ROOT", &sandbox.runner_root)]);
    assert_eq!(code, 0, "{}", json.dump());
    let (code, json) =
        bare(&sandbox, CLIENT, &["status", "--spec", "SJ-none", "--state-root", &sandbox.runner_root.to_string_lossy()], &[]);
    assert_eq!((code, json.str("code")), (1, Some("STATE_ROOT_UNSAFE")), "{}", json.dump());
    sandbox.assert_isolated();
}

#[test]
fn remote_and_repository_must_be_local_and_disposable() {
    let sandbox = Sandbox::ready();
    for url in ["https://github.com/pechhe/slipjay", "git@github.com:pechhe/slipjay.git", "ssh://peach-live/srv/repo.git"] {
        let (code, json) =
            sandbox.runner(&["register", "--name", "live", "--url", url, "--committer-name", "x", "--committer-email", "x@y"]);
        assert_eq!((code, json.str("code")), (1, Some("REMOTE_NOT_LOCAL")), "{url}: {}", json.dump());
    }
    // A primary checkout whose remote is not local refuses before fetching or creating anything.
    sandbox.git(&sandbox.primary, &["remote", "set-url", "origin", "https://github.com/pechhe/slipjay"]);
    let author = sandbox.claim("author", Some(std::process::id()));
    sandbox.refused_client(
        &["start", "--spec", "SJ-remote", "--repo", &sandbox.primary.to_string_lossy()],
        Some(&author.input),
        "REMOTE_NOT_LOCAL",
    );
    assert!(!sandbox.client_root.join("specs").exists());
    assert!(!sandbox.client_root.join("worktrees").exists());
    // A repository inside a live namespace is refused.
    let live_repo = sandbox.home.join(".slipjay/workspaces/repo");
    sandbox.refused_client(
        &["start", "--spec", "SJ-live", "--repo", &live_repo.to_string_lossy()],
        Some(&author.input),
        "LIVE_STATE_REFUSED",
    );
    sandbox.git(&sandbox.primary, &["remote", "set-url", "origin", &sandbox.remote.to_string_lossy()]);
    sandbox.assert_isolated();
}
