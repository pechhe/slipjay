//! Controller identity: which process holds a claim. Identity is diagnostic only. A controller that
//! is gone, replaced or unknown makes custody visibly recovery-required; it never releases it.

use crate::json::Json;
use std::process::{Command, Stdio};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Controller {
    pub platform: String,
    pub pid: i64,
    pub boot: String,
    pub start: String,
}

impl Controller {
    pub fn to_json(&self) -> Json {
        Json::object().with("platform", &self.platform).with("pid", self.pid).with("boot", &self.boot).with("start", &self.start)
    }

    pub fn from_json(value: &Json) -> Option<Controller> {
        Some(Controller {
            platform: value.str("platform")?.to_string(),
            pid: value.int("pid")?,
            boot: value.str("boot")?.to_string(),
            start: value.str("start")?.to_string(),
        })
    }
}

/// The identity of a live, non-zombie process, or `None` when it cannot be read.
pub fn identify(pid: i64) -> Option<Controller> {
    if pid <= 0 {
        return None;
    }
    if cfg!(target_os = "linux") { linux(pid) } else { ps_based(pid) }
}

/// True only when the same process (same boot, same start) still runs.
pub fn alive(recorded: &Controller) -> bool {
    identify(recorded.pid).is_some_and(|current| &current == recorded)
}

fn linux(pid: i64) -> Option<Controller> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_name = &stat[stat.rfind(')')? + 2..];
    let fields: Vec<&str> = after_name.split_whitespace().collect();
    if fields.first() == Some(&"Z") || fields.first() == Some(&"X") {
        return None;
    }
    let start = fields.get(19)?.to_string(); // field 22 of /proc/<pid>/stat
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?.trim().to_string();
    Some(Controller { platform: "linux".into(), pid, boot, start })
}

fn capture(program: &str, args: &[&str]) -> Option<String> {
    // `ps -o lstart=` formats the start time in the caller's locale; the recorded identity must not depend on it.
    let output = Command::new(program)
        .args(args)
        .env_remove("LANG")
        .env_remove("LC_TIME")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string()).filter(|s| !s.is_empty())
}

fn ps_based(pid: i64) -> Option<Controller> {
    let pid_text = pid.to_string();
    let state = capture("/bin/ps", &["-o", "stat=", "-p", &pid_text])?;
    if state.starts_with('Z') {
        return None;
    }
    let start = capture("/bin/ps", &["-o", "lstart=", "-p", &pid_text])?;
    let boot = capture("/usr/sbin/sysctl", &["-n", "kern.boottime"]).unwrap_or_else(|| "unknown".into());
    Some(Controller { platform: std::env::consts::OS.into(), pid, boot, start })
}
