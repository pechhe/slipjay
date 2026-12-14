//! The Git command line, run with an environment that cannot redirect it to another repository.

use crate::support::{Fail, Outcome};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const REDIRECTING: [&str; 9] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
];

pub struct Git {
    pub dir: PathBuf,
    env: Vec<(String, String)>,
}

pub struct Run {
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Run {
    pub fn ok(&self) -> bool {
        self.status == 0
    }
}

impl Git {
    pub fn at(dir: &Path) -> Git {
        Git { dir: dir.to_path_buf(), env: Vec::new() }
    }

    pub fn with_env(mut self, key: &str, value: &str) -> Git {
        self.env.push((key.to_string(), value.to_string()));
        self
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new("git");
        command.arg("-C").arg(&self.dir).args(args);
        for key in REDIRECTING {
            command.env_remove(key);
        }
        command.env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C");
        for (key, value) in &self.env {
            command.env(key, value);
        }
        command.stdin(Stdio::null());
        command
    }

    pub fn run(&self, args: &[&str]) -> Outcome<Run> {
        let output: Output = self.command(args).output().map_err(|e| Fail::new("GIT_UNAVAILABLE", format!("cannot run git: {e}")))?;
        Ok(Run {
            status: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }

    /// Runs git and returns trimmed stdout, or a `GIT_FAILED` refusal naming the command.
    pub fn ok(&self, args: &[&str]) -> Outcome<String> {
        let run = self.run(args)?;
        if run.ok() {
            Ok(run.stdout.trim_end().to_string())
        } else {
            Err(Fail::new("GIT_FAILED", format!("git {} failed in {}: {}", args.join(" "), self.dir.display(), run.stderr.trim())))
        }
    }

    pub fn rev(&self, revision: &str) -> Outcome<String> {
        self.ok(&["rev-parse", "--verify", "--quiet", &format!("{revision}^{{commit}}")])
    }

    pub fn try_rev(&self, revision: &str) -> Outcome<Option<String>> {
        let run = self.run(&["rev-parse", "--verify", "--quiet", &format!("{revision}^{{commit}}")])?;
        Ok(if run.ok() { Some(run.stdout.trim().to_string()) } else { None })
    }

    pub fn is_ancestor(&self, ancestor: &str, descendant: &str) -> Outcome<bool> {
        let run = self.run(&["merge-base", "--is-ancestor", ancestor, descendant])?;
        match run.status {
            0 => Ok(true),
            1 => Ok(false),
            _ => Err(Fail::new("GIT_FAILED", format!("merge-base --is-ancestor failed: {}", run.stderr.trim()))),
        }
    }

    /// The tip of `branch` on `url`, or `None` when the branch does not exist there.
    pub fn remote_tip(&self, url: &str, reference: &str) -> Outcome<Option<String>> {
        let out = self.ok(&["ls-remote", "--", url, reference])?;
        Ok(out.lines().find_map(|line| line.split_once('\t').filter(|(_, name)| *name == reference).map(|(sha, _)| sha.to_string())))
    }

    /// A file's content at a commit, or `None` when the commit does not have it.
    pub fn show_file(&self, commit: &str, path: &str) -> Outcome<Option<String>> {
        let run = self.run(&["cat-file", "blob", &format!("{commit}:{path}")])?;
        Ok(if run.ok() { Some(run.stdout) } else { None })
    }
}

pub fn is_sha(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Entries of `git status --porcelain=v1 -z --untracked-files=all --ignored=matching`.
pub struct StatusEntry {
    pub code: String,
    pub path: String,
}

pub fn status(git: &Git) -> Outcome<Vec<StatusEntry>> {
    let run = git.run(&["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"])?;
    if !run.ok() {
        return Err(Fail::new("GIT_FAILED", format!("git status failed in {}: {}", git.dir.display(), run.stderr.trim())));
    }
    let mut entries = Vec::new();
    let mut fields = run.stdout.split('\0').filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        if field.len() < 4 {
            continue;
        }
        let code = field[..2].to_string();
        let path = field[3..].to_string();
        if code.starts_with('R') || code.starts_with('C') {
            fields.next(); // the rename's source path
        }
        entries.push(StatusEntry { code, path });
    }
    Ok(entries)
}

/// Matches a repository-relative path against `generatedPaths` patterns: `*` within one segment,
/// `**` across segments, and a match covers everything below it.
pub fn generated_match(patterns: &[String], path: &str) -> bool {
    let segments: Vec<&str> = path.trim_end_matches('/').split('/').collect();
    patterns.iter().any(|pattern| {
        let pattern: Vec<&str> = pattern.trim_matches('/').split('/').filter(|s| !s.is_empty()).collect();
        !pattern.is_empty() && prefix_match(&pattern, &segments)
    })
}

fn prefix_match(pattern: &[&str], path: &[&str]) -> bool {
    match pattern.split_first() {
        None => true,
        Some((&"**", rest)) => (0..=path.len()).any(|skip| prefix_match(rest, &path[skip..])),
        Some((head, rest)) => path.split_first().is_some_and(|(segment, tail)| segment_match(head, segment) && prefix_match(rest, tail)),
    }
}

fn segment_match(pattern: &str, segment: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == segment,
        Some((before, after)) => {
            segment.len() >= before.len()
                && segment.starts_with(before)
                && (0..=segment.len() - before.len()).any(|i| segment_match(after, &segment[before.len() + i..]))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::generated_match;

    #[test]
    fn generated_patterns_cover_paths_below_them() {
        let patterns = vec![".build".to_string(), "apps/*/dist".to_string(), "**/cache".to_string()];
        assert!(generated_match(&patterns, ".build/cargo/debug/x"));
        assert!(generated_match(&patterns, "apps/web/dist/index.js"));
        assert!(generated_match(&patterns, "a/b/cache/file"));
        assert!(!generated_match(&patterns, "apps/web/src/index.js"));
        assert!(!generated_match(&patterns, ".builder"));
        assert!(!generated_match(&patterns, "notes.txt"));
    }
}
