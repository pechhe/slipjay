//! `slipjay-native`: the native Git-only client.

use slipjay_native::cli::{Args, reply, stdin_json};
use slipjay_native::client::Client;
use slipjay_native::isolation::{RootKind, init_root};
use slipjay_native::json::Json;
use slipjay_native::support::{Fail, Outcome};
use std::path::Path;
use std::time::Duration;

const USAGE: &str = "usage: slipjay-native [--state-root DIR] <init | start --spec S --repo DIR | status --spec S | claims acquire|release|transfer --spec S | land --spec S [--runner-root DIR] [--commit REV] [--no-wait | --wait-seconds N] | retire --spec S>
Claim and land requests are JSON objects on stdin. The state root may also come from SLIPJAY_NATIVE_STATE_ROOT,
and the runner root from SLIPJAY_NATIVE_RUNNER_ROOT; both must be disposable roots made by init.";

fn run(args: &Args) -> Outcome<Json> {
    let root = args.value("--state-root");
    let spec = || args.required("--spec");
    match args.command().as_slice() {
        ["init"] => {
            init_root(root, RootKind::Client).map(|path| Json::object().with("ok", true).with("root", path.to_string_lossy().into_owned()))
        }
        ["start"] => Client::open(root)?.start(spec()?, Path::new(args.required("--repo")?), &stdin_json()?),
        ["status"] => Client::open(root)?.status(spec()?),
        ["claims", "acquire"] => Client::open(root)?.acquire(spec()?, &stdin_json()?),
        ["claims", "release"] => Client::open(root)?.release(spec()?, &stdin_json()?),
        ["claims", "transfer"] => Client::open(root)?.transfer(spec()?, &stdin_json()?),
        ["land"] => {
            let client = Client::open(root)?;
            let wait = if args.flag("--no-wait") {
                Duration::ZERO
            } else {
                let seconds = args
                    .value("--wait-seconds")
                    .map_or(Ok(600), str::parse::<u64>)
                    .map_err(|_| Fail::new("USAGE", "--wait-seconds takes a number"))?;
                Duration::from_secs(seconds)
            };
            client.land(spec()?, &stdin_json()?, args.value("--runner-root"), args.value("--commit").unwrap_or("HEAD"), wait)
        }
        ["retire"] => Client::open(root)?.retire(spec()?),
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
