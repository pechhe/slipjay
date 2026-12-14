//! Thin, non-interactive wrapper around the git CLI.

use std::path::Path;
use std::process::{Command, Output, Stdio};

#[derive(Clone, Debug)]
pub struct GitOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl GitOutput {
    pub fn ok(&self) -> bool {
        self.code == 0
    }

    pub fn combined(&self) -> String {
        match (self.stdout.trim(), self.stderr.trim()) {
            ("", s) => s.to_string(),
            (s, "") => s.to_string(),
            (a, b) => format!("{a}\n{b}"),
        }
    }
}

pub fn run(dir: Option<&Path>, args: &[&str]) -> Result<GitOutput, String> {
    let mut cmd = Command::new("git");
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out: Output = cmd.output().map_err(|e| format!("failed to run git {}: {e}", args.join(" ")))?;
    Ok(GitOutput {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub fn ok(dir: Option<&Path>, args: &[&str]) -> Result<String, String> {
    let out = run(dir, args)?;
    if out.ok() {
        Ok(out.stdout.trim().to_string())
    } else {
        Err(format!("git {} failed (exit {}): {}", args.join(" "), out.code, out.combined()))
    }
}

pub fn is_ancestor(dir: &Path, ancestor: &str, descendant: &str) -> Result<bool, String> {
    let out = run(Some(dir), &["merge-base", "--is-ancestor", ancestor, descendant])?;
    match out.code {
        0 => Ok(true),
        1 => Ok(false),
        _ => Err(format!("git merge-base failed: {}", out.combined())),
    }
}

pub fn ls_remote(dir: Option<&Path>, remote: &str, pattern: &str) -> Result<Vec<(String, String)>, String> {
    let out = ok(dir, &["ls-remote", remote, pattern])?;
    let mut refs = Vec::new();
    for line in out.lines().filter(|l| !l.trim().is_empty()) {
        if let Some((sha, name)) = line.split_once('\t') {
            refs.push((sha.trim().to_string(), name.trim().to_string()));
        }
    }
    refs.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(refs)
}

/// Creates a lightweight orphan commit on the empty tree whose message carries payload JSON,
/// then pushes it to refs/sliprust/result/<id> (and optionally deletes the queue ref).
pub fn push_result_and_dequeue(
    mirror: &Path,
    url: &str,
    id: &str,
    payload: &str,
    delete_queue_ref: Option<&str>,
) -> Result<(), String> {
    let empty_tree = ok(Some(mirror), &["hash-object", "-t", "tree", "-w", "--stdin"])?;
    let commit = ok(
        Some(mirror),
        &[
            "-c", "user.name=sliprust",
            "-c", "user.email=sliprust@localhost",
            "commit-tree",
            &empty_tree,
            "-m",
            payload,
        ],
    )?;
    let result_ref = format!("{commit}:refs/sliprust/result/{id}");
    if let Some(qref) = delete_queue_ref {
        let del_ref = format!(":{qref}");
        let atomic = run(Some(mirror), &["push", "--atomic", url, &result_ref, &del_ref])?;
        if atomic.ok() {
            return Ok(());
        }
        ok(Some(mirror), &["push", url, &result_ref])?;
        let _ = run(Some(mirror), &["push", url, &del_ref]);
        return Ok(());
    }
    ok(Some(mirror), &["push", url, &result_ref])?;
    Ok(())
}

/// Fetches a single result ref from remote and returns its commit message body (JSON payload).
pub fn fetch_result(repo: &Path, remote: &str, id: &str) -> Result<Option<String>, String> {
    let refspec = format!("refs/sliprust/result/{id}");
    let listed = ls_remote(Some(repo), remote, &refspec)?;
    if listed.is_empty() {
        return Ok(None);
    }
    ok(Some(repo), &["fetch", "--no-tags", "--quiet", remote, &refspec])?;
    let body = ok(Some(repo), &["log", "-1", "--format=%B", "FETCH_HEAD"])?;
    Ok(Some(body))
}
