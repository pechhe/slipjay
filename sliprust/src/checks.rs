//! Runs requiredLandingVerification steps locally in sequential + parallel waves with clean
//! process-group timeouts (zero unsafe code).

use crate::config::CheckStep;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const MAX_OUTPUT_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug)]
pub struct CheckFailure {
    pub step: String,
    pub exit_code: i32,
    pub timed_out: bool,
    pub output: String,
}

/// Runs all steps in worktree. Contiguous concurrent=true steps run together in parallel
/// threads; sequential steps run one by one. Stops before the next wave if any step fails.
pub fn run_all(
    worktree: &Path,
    steps: &[CheckStep],
    default_timeout: Duration,
    base_sha: &str,
    candidate_sha: &str,
    cargo_target_dir: Option<&Path>,
) -> Result<(), CheckFailure> {
    let mut i = 0;
    while i < steps.len() {
        if !steps[i].concurrent {
            let cancel = AtomicBool::new(false);
            let step_timeout = steps[i].timeout_ms.map(Duration::from_millis).unwrap_or(default_timeout);
            run_one(worktree, &steps[i], step_timeout, base_sha, candidate_sha, cargo_target_dir, &cancel)?;
            i += 1;
            continue;
        }
        let start = i;
        while i < steps.len() && steps[i].concurrent {
            i += 1;
        }
        let wave = &steps[start..i];
        let cancel = AtomicBool::new(false);
        let results: Vec<Result<(), CheckFailure>> = thread::scope(|scope| {
            let handles: Vec<_> = wave
                .iter()
                .map(|step| {
                    let cancel_ref = &cancel;
                    let step_timeout = step.timeout_ms.map(Duration::from_millis).unwrap_or(default_timeout);
                    scope.spawn(move || {
                        let res = run_one(worktree, step, step_timeout, base_sha, candidate_sha, cargo_target_dir, cancel_ref);
                        if res.is_err() {
                            cancel_ref.store(true, Ordering::SeqCst);
                        }
                        res
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().expect("check thread panicked")).collect()
        });
        // Prefer returning the root failure (non-cancelled) over siblings killed by fast-cancel.
        let mut first_err: Option<CheckFailure> = None;
        for res in results {
            if let Err(err) = res {
                if !err.output.starts_with("cancelled after sibling check failed") {
                    return Err(err);
                }
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        if let Some(err) = first_err {
            return Err(err);
        }
    }
    Ok(())
}

fn run_one(
    worktree: &Path,
    step: &CheckStep,
    timeout: Duration,
    base_sha: &str,
    candidate_sha: &str,
    cargo_target_dir: Option<&Path>,
    cancel: &AtomicBool,
) -> Result<(), CheckFailure> {
    let mut cmd = Command::new(&step.executable);
    cmd.args(&step.args)
        .current_dir(worktree)
        .env("SLIPRUST_BASE", base_sha)
        .env("SLIPRUST_CANDIDATE", candidate_sha)
        .env("SLIPJAY_NATIVE_BASE", base_sha)
        .env("SLIPJAY_NATIVE_CANDIDATE", candidate_sha)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if let Some(target_dir) = cargo_target_dir
        && std::env::var_os("CARGO_TARGET_DIR").is_none()
    {
        cmd.env("CARGO_TARGET_DIR", target_dir);
    }

    let mut child = cmd.spawn().map_err(|e| CheckFailure {
        step: step.label(),
        exit_code: -1,
        timed_out: false,
        output: format!("failed to spawn {}: {e}", step.executable),
    })?;

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_reader = thread::spawn(move || read_tail(stdout));
    let err_reader = thread::spawn(move || read_tail(stderr));

    let started = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {
                if cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    kill_process_group(pid);
                    let _ = child.wait();
                    break 143;
                }
                if started.elapsed() >= timeout {
                    timed_out = true;
                    kill_process_group(pid);
                    let _ = child.wait();
                    break 124;
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => {
                kill_process_group(pid);
                let _ = child.wait();
                break -1;
            }
        }
    };

    let out_str = out_reader.join().unwrap_or_default();
    let err_str = err_reader.join().unwrap_or_default();
    if exit_code == 0 && !timed_out && !cancelled {
        return Ok(());
    }
    let combined = match (out_str.trim(), err_str.trim()) {
        ("", s) => s.to_string(),
        (s, "") => s.to_string(),
        (a, b) => format!("{a}\n{b}"),
    };
    let output = if cancelled {
        "cancelled after sibling check failed".to_string()
    } else if timed_out {
        format!("timed out after {}s\n{}", timeout.as_secs(), tail_str(&combined, MAX_OUTPUT_BYTES))
    } else {
        tail_str(&combined, MAX_OUTPUT_BYTES)
    };
    Err(CheckFailure { step: step.label(), exit_code, timed_out, output })
}

fn read_tail<R: Read>(reader: Option<R>) -> String {
    let Some(mut r) = reader else {
        return String::new();
    };
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    while let Ok(n) = r.read(&mut chunk) {
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_OUTPUT_BYTES * 2 {
            let drain = buf.len() - MAX_OUTPUT_BYTES;
            buf.drain(..drain);
        }
    }
    if buf.len() > MAX_OUTPUT_BYTES {
        buf.drain(..buf.len() - MAX_OUTPUT_BYTES);
    }
    String::from_utf8_lossy(&buf).into_owned()
}

fn tail_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    format!("...[truncated]...\n{}", &s[start..])
}

fn kill_process_group(pgid: u32) {
    let neg = format!("-{pgid}");
    let _ = Command::new("kill")
        .args(["-TERM", "--", &neg])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    thread::sleep(Duration::from_millis(200));
    let _ = Command::new("kill")
        .args(["-KILL", "--", &neg])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}
