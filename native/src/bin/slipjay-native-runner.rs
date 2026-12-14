//! `slipjay-native-runner`: the native Git-only runner.

use slipjay_native::cli::{Args, reply};
use slipjay_native::isolation::{RootKind, init_root};
use slipjay_native::json::Json;
use slipjay_native::runner::Runner;
use slipjay_native::support::{Fail, Outcome};
use std::time::Duration;

const USAGE: &str = "usage: slipjay-native-runner [--state-root DIR] <init | register --name N --url PATH --committer-name NAME --committer-email EMAIL | drain | serve [--poll-ms N] [--idle-exit-ms N] | status --operation ID>
The state root may also come from SLIPJAY_NATIVE_RUNNER_ROOT and must be a disposable root made by init.";

fn millis(args: &Args, name: &str) -> Outcome<Option<Duration>> {
    args.value(name)
        .map(|v| v.parse::<u64>().map(Duration::from_millis).map_err(|_| Fail::new("USAGE", format!("{name} takes a number"))))
        .transpose()
}

fn run(args: &Args) -> Outcome<Json> {
    let root = args.value("--state-root");
    match args.command().as_slice() {
        ["init"] => {
            init_root(root, RootKind::Runner).map(|path| Json::object().with("ok", true).with("root", path.to_string_lossy().into_owned()))
        }
        ["register"] => Runner::open(root)?.register(
            args.required("--name")?,
            args.required("--url")?,
            args.required("--committer-name")?,
            args.required("--committer-email")?,
        ),
        ["drain"] => Runner::open(root)?.drain(),
        ["serve"] => {
            let poll = millis(args, "--poll-ms")?.unwrap_or(Duration::from_millis(200));
            Runner::open(root)?.serve(poll, millis(args, "--idle-exit-ms")?)
        }
        ["status"] => Runner::open(root)?.status(args.required("--operation")?),
        _ => Err(Fail::new("USAGE", USAGE)),
    }
}

fn main() {
    if std::env::args().skip(1).any(|arg| arg == "--help" || arg == "-h") {
        println!("{USAGE}");
        return;
    }
    let code = match Args::parse(std::env::args().skip(1)) {
        Ok(args) => reply(run(&args)),
        Err(failure) => reply(Err(failure)),
    };
    std::process::exit(code);
}
