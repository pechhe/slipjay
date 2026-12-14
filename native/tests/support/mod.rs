//! A disposable world for one behavioural test: a local bare remote, a primary clone, client and
//! runner state roots, a private HOME, and a PATH on which `jj` is a tripwire that records any call.
#![allow(dead_code)]

use slipjay_native::json::Json;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

pub const CLIENT: &str = env!("CARGO_BIN_EXE_slipjay-native");
pub const RUNNER: &str = env!("CARGO_BIN_EXE_slipjay-native-runner");

static COUNTER: AtomicUsize = AtomicUsize::new(0);

const CHECK_SCRIPT: &str = r#"#!/bin/sh
set -e
echo "$SLIPJAY_NATIVE_BASE $SLIPJAY_NATIVE_CANDIDATE" >> "$HOME/check-runs"
if [ -f FAIL ]; then echo "declared check failed: FAIL is present"; exit 1; fi
if [ -f "$HOME/advance-once" ]; then
  remote=$(cat "$HOME/advance-once")
  rm "$HOME/advance-once"
  git clone -q "$remote" "$TMPDIR/advance"
  cd "$TMPDIR/advance"
  echo "advanced while a candidate was being verified" > disjoint-advance.txt
  git add disjoint-advance.txt
  git -c user.name=Bystander -c user.email=bystander@example.invalid commit -qm "Advance integration on a disjoint path"
  git push -q origin HEAD:main
fi
echo "checks passed for $SLIPJAY_NATIVE_CANDIDATE"
"#;

fn find_on_path(name: &str) -> PathBuf {
    std::env::var_os("PATH")
        .and_then(|paths| std::env::split_paths(&paths).map(|dir| dir.join(name)).find(|p| p.is_file()))
        .unwrap_or_else(|| panic!("{name} must be on PATH for the native tests"))
}

pub struct Sandbox {
    pub dir: PathBuf,
    pub home: PathBuf,
    pub bin: PathBuf,
    pub remote: PathBuf,
    pub primary: PathBuf,
    pub client_root: PathBuf,
    pub runner_root: PathBuf,
    pub tripwire: PathBuf,
}

pub struct Claim {
    pub input: Json,
    pub credential: String,
}

pub fn random(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes)).unwrap();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl Sandbox {
    pub fn new() -> Sandbox {
        let base = fs::canonicalize(std::env::temp_dir()).unwrap();
        let dir = base.join(format!("slipjay-native-{}-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst), random(4)));
        let home = dir.join("home");
        let bin = dir.join("bin");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(find_on_path("git"), bin.join("git")).unwrap();
        let tripwire = dir.join("jj-invocations");
        let jj = bin.join("jj");
        fs::write(&jj, format!("#!/bin/sh\necho \"jj $*\" >> '{}'\nexit 127\n", tripwire.display())).unwrap();
        fs::set_permissions(&jj, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let sandbox = Sandbox {
            remote: dir.join("remote.git"),
            primary: dir.join("primary"),
            client_root: dir.join("client-root"),
            runner_root: dir.join("runner-root"),
            dir,
            home,
            bin,
            tripwire,
        };
        sandbox.seed();
        sandbox
    }

    /// A sandbox with initialised roots and the remote registered with the runner.
    pub fn ready() -> Sandbox {
        let sandbox = Sandbox::new();
        sandbox.ok_client(&["init"], None);
        sandbox.ok_runner(&["init"]);
        let url = sandbox.remote.to_string_lossy().into_owned();
        sandbox.ok_runner(&[
            "register",
            "--name",
            "proof",
            "--url",
            &url,
            "--committer-name",
            "Native Runner",
            "--committer-email",
            "runner@example.invalid",
        ]);
        sandbox
    }

    fn seed(&self) {
        let seed = self.dir.join("seed");
        self.git(&self.dir, &["init", "-q", "--bare", "-b", "main", &self.remote.to_string_lossy()]);
        self.git(&self.dir, &["init", "-q", "-b", "main", &seed.to_string_lossy()]);
        let policy = Json::object()
            .with("version", 1i64)
            .with("integrationBranch", "main")
            .with("remote", "origin")
            .with("generatedPaths", vec![Json::from(".build")])
            .with("requiredLandingVerification", vec![Json::object().with("executable", "sh").with("args", vec![Json::from("check.sh")])]);
        fs::write(seed.join("slipjay.json"), policy.dump()).unwrap();
        fs::write(seed.join("check.sh"), CHECK_SCRIPT).unwrap();
        fs::write(seed.join(".gitignore"), ".build/\n*.log\n").unwrap();
        fs::write(seed.join("shared.txt"), "line one\nline two\nline three\n").unwrap();
        self.git(&seed, &["add", "-A"]);
        self.git(&seed, &["commit", "-qm", "Seed integration"]);
        self.git(&seed, &["push", "-q", &self.remote.to_string_lossy(), "main"]);
        self.git(&self.dir, &["clone", "-q", &self.remote.to_string_lossy(), &self.primary.to_string_lossy()]);
    }

    pub fn path_env(&self) -> String {
        format!("{}:/usr/bin:/bin", self.bin.display())
    }

    pub fn apply_env(&self, command: &mut Command) {
        command
            .env_clear()
            .env("HOME", &self.home)
            .env("PATH", self.path_env())
            .env("TMPDIR", self.dir.join("tmp"))
            .env("LANG", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Spec Author")
            .env("GIT_AUTHOR_EMAIL", "author@example.invalid")
            .env("GIT_COMMITTER_NAME", "Spec Author")
            .env("GIT_COMMITTER_EMAIL", "author@example.invalid");
        fs::create_dir_all(self.dir.join("tmp")).unwrap();
    }

    pub fn git_output(&self, dir: &Path, args: &[&str]) -> Output {
        let mut command = Command::new(self.bin.join("git"));
        self.apply_env(&mut command);
        command.arg("-C").arg(dir).args(args).output().unwrap()
    }

    pub fn git(&self, dir: &Path, args: &[&str]) -> String {
        let output = self.git_output(dir, args);
        assert!(output.status.success(), "git {args:?} in {} failed: {}", dir.display(), String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim_end().to_string()
    }

    fn command(&self, program: &str, root: &Path, args: &[&str]) -> Command {
        let mut command = Command::new(program);
        self.apply_env(&mut command);
        command.args(args).arg("--state-root").arg(root);
        command
    }

    pub fn client_command(&self, args: &[&str]) -> Command {
        let mut command = self.command(CLIENT, &self.client_root, args);
        if args.first() == Some(&"land") {
            command.arg("--runner-root").arg(&self.runner_root);
        }
        command
    }

    pub fn finish(mut command: Command, stdin: Option<&Json>) -> (i32, Json) {
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = command.spawn().unwrap();
        let mut pipe = child.stdin.take().unwrap();
        if let Some(input) = stdin {
            pipe.write_all(input.dump().as_bytes()).unwrap();
        }
        drop(pipe);
        let output = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let json = Json::parse(stdout.trim())
            .unwrap_or_else(|e| panic!("not JSON ({e}): {stdout}\nstderr: {}", String::from_utf8_lossy(&output.stderr)));
        (output.status.code().unwrap_or(-1), json)
    }

    pub fn client(&self, args: &[&str], stdin: Option<&Json>) -> (i32, Json) {
        Self::finish(self.client_command(args), stdin)
    }

    pub fn ok_client(&self, args: &[&str], stdin: Option<&Json>) -> Json {
        let (code, json) = self.client(args, stdin);
        assert_eq!(code, 0, "client {args:?} failed: {}", json.dump());
        json
    }

    pub fn refused_client(&self, args: &[&str], stdin: Option<&Json>, code: &str) -> Json {
        let (status, json) = self.client(args, stdin);
        assert_eq!(status, 1, "client {args:?} should refuse with {code}: {}", json.dump());
        assert_eq!(json.str("code"), Some(code), "client {args:?}: {}", json.dump());
        json
    }

    pub fn runner(&self, args: &[&str]) -> (i32, Json) {
        Self::finish(self.command(RUNNER, &self.runner_root, args), None)
    }

    pub fn ok_runner(&self, args: &[&str]) -> Json {
        let (code, json) = self.runner(args);
        assert_eq!(code, 0, "runner {args:?} failed: {}", json.dump());
        json
    }

    pub fn drain(&self) -> Json {
        self.ok_runner(&["drain"])
    }

    /// A live process standing in for the caller's controller, killed when dropped so a failing
    /// test never leaves it holding the test's output open.
    pub fn controller(&self) -> Spawned {
        let mut sleep = Command::new("/bin/sleep");
        sleep.arg("600").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        Spawned::start(sleep)
    }

    /// Runs one runner drain with `fault` injected and returns its exit code.
    pub fn faulted_drain(&self, fault: &str) -> i32 {
        let mut runner = self.command(RUNNER, &self.runner_root, &["drain"]);
        runner.env("SLIPJAY_NATIVE_FAULT", fault).stdin(Stdio::null());
        runner.output().unwrap().status.code().unwrap_or(-1)
    }

    /// An acquisition for `owner`, controlled by process `controller` (or none: recovery-required).
    pub fn claim(&self, owner: &str, controller: Option<u32>) -> Claim {
        let credential = format!("cred-{}", random(24));
        let input = Json::object()
            .with("requestId", format!("req-{}", random(6)))
            .with("ownerId", owner)
            .with("credential", &credential)
            .with("controller", controller.map(|pid| Json::object().with("pid", i64::from(pid))))
            .with("obligationRef", format!("test:{owner}"));
        Claim { input, credential }
    }

    pub fn start(&self, spec: &str, claim: &Claim) -> Json {
        let primary = self.primary.to_string_lossy().into_owned();
        self.ok_client(&["start", "--spec", spec, "--repo", &primary], Some(&claim.input))
    }

    /// The authentication part of a request for `claim` as receipted by `receipt`.
    pub fn auth(receipt: &Json, credential: &str) -> Json {
        let claim = receipt.get("claim").unwrap_or(receipt);
        Json::object()
            .with("requestId", format!("req-{}", random(6)))
            .with("claimId", claim.str("claimId").unwrap())
            .with("generation", claim.str("generation").unwrap())
            .with("credential", credential)
    }

    pub fn land(&self, spec: &str, auth: &Json, extra: &[&str]) -> (i32, Json) {
        let mut args = vec!["land", "--spec", spec];
        args.extend_from_slice(extra);
        if !extra.contains(&"--no-wait") && !extra.contains(&"--wait-seconds") {
            args.extend_from_slice(&["--wait-seconds", "30"]);
        }
        self.client(&args, Some(auth))
    }

    pub fn write(&self, path: &Path, text: &str) {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(path, text).unwrap();
    }

    pub fn commit_all(&self, worktree: &Path, message: &str) -> String {
        self.git(worktree, &["add", "-A"]);
        self.git(worktree, &["commit", "-qm", message]);
        self.git(worktree, &["rev-parse", "HEAD"])
    }

    pub fn remote_main(&self) -> String {
        self.git(&self.remote, &["rev-parse", "refs/heads/main"])
    }

    /// Pushes an unrelated commit to integration from a separate clone.
    pub fn advance_integration(&self, file: &str, text: &str) -> String {
        let clone = self.dir.join(format!("other-{}", random(3)));
        self.git(&self.dir, &["clone", "-q", &self.remote.to_string_lossy(), &clone.to_string_lossy()]);
        self.write(&clone.join(file), text);
        self.commit_all(&clone, &format!("Independent change to {file}"));
        self.git(&clone, &["push", "-q", "origin", "HEAD:main"]);
        self.remote_main()
    }

    /// Pushes a bystander's commit with the full `message` to integration.
    pub fn advance_integration_with_message(&self, file: &str, text: &str, message: &str) -> String {
        let clone = self.dir.join(format!("other-{}", random(3)));
        self.git(&self.dir, &["clone", "-q", &self.remote.to_string_lossy(), &clone.to_string_lossy()]);
        self.write(&clone.join(file), text);
        self.commit_all(&clone, message);
        self.git(&clone, &["push", "-q", "origin", "HEAD:main"]);
        self.remote_main()
    }

    /// Appends `count` ordinary commits to integration in one `git fast-import`.
    pub fn advance_integration_by(&self, count: usize) -> String {
        let tip = self.remote_main();
        let mut stream = String::new();
        for n in 1..=count {
            let data = format!("history {n}\n");
            let message = format!("Bystander change {n}\n");
            stream.push_str(&format!(
                "commit refs/heads/main\ncommitter Bystander <bystander@example.invalid> {} +0000\n",
                1_700_000_000 + n
            ));
            stream.push_str(&format!("data {}\n{message}", message.len()));
            if n == 1 {
                stream.push_str(&format!("from {tip}\n"));
            }
            stream.push_str(&format!("M 100644 inline long-history.txt\ndata {}\n{data}\n", data.len()));
        }
        let mut command = Command::new(self.bin.join("git"));
        self.apply_env(&mut command);
        command.arg("-C").arg(&self.remote).args(["fast-import", "--quiet"]);
        command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = command.spawn().unwrap();
        child.stdin.take().unwrap().write_all(stream.as_bytes()).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "fast-import failed: {}", String::from_utf8_lossy(&output.stderr));
        let moved = self.remote_main();
        assert_eq!(self.git(&self.remote, &["rev-list", "--count", &format!("{tip}..{moved}")]), count.to_string());
        moved
    }

    /// Commits on integration whose message carries `Slipjay-Operation: <id>`.
    pub fn publications(&self, operation: &str) -> usize {
        let log = self.git(&self.remote, &["log", "--format=%B%x1e", "main"]);
        log.split('\x1e').filter(|body| body.lines().any(|l| l.trim() == format!("Slipjay-Operation: {operation}"))).count()
    }

    pub fn wait_for(&self, what: &str, mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while !condition() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The invariants every test ends with: jj never ran and the primary checkout is untouched.
    pub fn assert_isolated(&self) {
        assert!(!self.tripwire.exists(), "jj was invoked: {}", fs::read_to_string(&self.tripwire).unwrap_or_default());
        assert_eq!(self.git(&self.primary, &["status", "--porcelain", "--untracked-files=all"]), "", "the primary checkout changed");
        assert_eq!(self.git(&self.primary, &["symbolic-ref", "HEAD"]), "refs/heads/main");
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

pub fn path_of(json: &Json, key: &str) -> PathBuf {
    PathBuf::from(json.str(key).unwrap_or_else(|| panic!("{key} missing from {}", json.dump())))
}

/// A child process killed and reaped when dropped, so a failing test never leaves it running.
pub struct Spawned(Child);

impl Spawned {
    pub fn start(mut command: Command) -> Spawned {
        Spawned(command.spawn().unwrap())
    }
}

impl std::ops::Deref for Spawned {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.0
    }
}

impl std::ops::DerefMut for Spawned {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.0
    }
}

impl Drop for Spawned {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
